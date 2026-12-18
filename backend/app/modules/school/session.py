import asyncio
import hashlib
import json
import logging
import os
import re
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from pathlib import Path
from secrets import token_hex
from time import monotonic
from typing import Any
from uuid import UUID, uuid4

import httpx

from app.api.access import now_ms

from . import whistle
from .cas import CAS_ORIGIN, LOGIN, CasClient, password_fields, trusted_url
from .cookies import CookieJar
from .errors import PROMPTS, AuthError

logger = logging.getLogger("dlut.school")
Active = Callable[[], Awaitable[bool]]


async def _active():
    return True


async def _reset_profile():
    pass


def data_directory():
    return Path(os.getenv("LOCALAPPDATA") or Path.home() / ".local" / "share") / "DLUT-DevZone-AIO"


def _iso(milliseconds):
    if milliseconds is None:
        return None
    try:
        return (
            datetime.fromtimestamp(milliseconds / 1000, UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )
    except (ValueError, OSError, OverflowError):
        return None


def _expiry_change(before, after):
    if after is None:
        return "missing"
    if before is None or float("inf") in (before, after):
        return "unknown"
    if before == after:
        return "unchanged"
    return "extended" if after > before else "shortened"


class LocalSession:
    def __init__(self, file: Path, transport=None, reset_profile=_reset_profile, *, client_id=None):
        self.file = file
        self.lock = asyncio.Lock()
        self.reset_profile = reset_profile
        self.cas = CasClient(transport)
        self.whistle = whistle.WhistleClient(transport)
        self.whistle_pending: whistle.WhistleLogin | None = None
        self.client_id = client_id or token_hex(8)
        self.flow: dict[str, Any] = {"stage": "idle"}
        self.loaded = False
        self.attempted_at = -float("inf")
        self.version: str | None = None
        self.profile: dict | None = None
        self.sequence = 0
        self.recovered: tuple[int, str, Any] | None = None

    def status(self):
        stage = self.flow["stage"]
        if self.whistle_pending:
            return {"stage": "credentials", "captcha": True}
        if self.flow.get("verifyExpired"):
            return {"stage": "saved", "error": PROMPTS["whistleExpired"], "relogin": True}
        status = {"stage": stage}
        if stage == "credentials" and self.flow.get("captcha"):
            status["webCaptcha"] = True
        if stage == "sms":
            status["resendAt"] = self.flow["resendAt"]
        return status

    def set_profile(self, jar, profile):
        if self.version and jar is self.cas.jar:
            self.profile = profile

    async def _load(self):
        try:
            raw = await asyncio.to_thread(self.file.read_bytes)
        except FileNotFoundError:
            self.loaded = True
            return
        try:
            document = json.loads(raw.decode("utf-8"))
            flow = document["flow"]
            if not isinstance(flow, dict) or flow.get("stage") not in ("saved", "sms", "device"):
                raise AuthError("damaged")
            if "refreshAt" in flow and not whistle.finite(flow["refreshAt"]):
                raise AuthError("damaged")
            if flow.get("method") == "whistle" and flow["stage"] == "saved":
                flow["whistle"] = whistle.parse_state(flow.get("whistle"))
            elif flow.get("method") not in (None, "web"):
                raise AuthError("damaged")
            if flow["stage"] in ("sms", "device"):
                trusted_url(flow["action"], LOGIN, CAS_ORIGIN)
                fields = flow["fields"]
                if not isinstance(fields, dict) or not all(
                    isinstance(fields.get(key), str) and fields[key]
                    for key in ("execution", "_eventId", "RelayState")
                ):
                    raise AuthError("damaged")
                if flow["stage"] == "sms":
                    trusted_url(flow["captcha"], LOGIN, CAS_ORIGIN)
                    if not whistle.finite(flow["resendAt"]):
                        raise AuthError("damaged")
            jar = CookieJar.deserialize(document["cookies"])
        except (AuthError, ValueError, KeyError, TypeError, AttributeError):
            raise AuthError("damaged") from None
        self._apply(flow, jar)
        self.loaded = True

    def _apply(self, flow, jar):
        self.flow, self.cas.jar = flow, jar
        self.version = str(uuid4()) if flow["stage"] == "saved" else None
        if self.version is None:
            self.profile = None

    def _write(self, flow, jar):
        self.file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        temp = self.file.with_suffix(f".json.{uuid4().hex}.tmp")
        descriptor = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as output:
                json.dump(
                    {"flow": flow, "cookies": jar.serialize()},
                    output,
                    ensure_ascii=True,
                    separators=(",", ":"),
                )
                output.flush()
                os.fsync(output.fileno())
            temp.replace(self.file)
        finally:
            temp.unlink(missing_ok=True)

    async def _persist(self, flow, jar, *, reset=False, active: Active = _active):
        if not await active():
            return False
        if reset or flow["stage"] != "saved" or not self.version:
            await self.reset_profile()
        if not await active():
            return False

        async def commit():
            if flow["stage"] in ("saved", "sms", "device"):
                await asyncio.to_thread(self._write, flow, jar)
            else:
                await asyncio.to_thread(self.file.unlink, missing_ok=True)
            self._apply(flow, jar)
            if reset:
                self.profile = None

        task = asyncio.create_task(commit())
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            # Leave memory and disk consistent before releasing the account lock.
            await asyncio.gather(task, return_exceptions=True)
            raise
        return True

    async def clear(self, active: Active = _active, *, stage="idle"):
        if await self._persist({"stage": stage}, CookieJar(), reset=True, active=active):
            self.attempted_at = -float("inf")
            self.whistle_pending = None
            self.loaded = True

    def _log(self, trigger, outcome, scheduled, duration, expiry=None):
        event = {
            "event": "school_session_refresh",
            "at": _iso(now_ms()),
            "accountRef": hashlib.sha256(os.fsencode(self.file)).hexdigest()[:12],
            "trigger": trigger,
            "result": outcome,
            "durationMs": round(duration * 1000),
            "scheduledAt": _iso(scheduled),
            "nextRefreshAt": _iso(self.flow.get("refreshAt")) if outcome == "success" else None,
        }
        if expiry is not None:
            event["ticketExpiry"] = expiry
        # The fixed event schema intentionally excludes upstream exceptions and account data.
        logger.warning("%s", json.dumps(event, separators=(",", ":")))

    async def restore(self, active: Active | None = None):
        if not self.loaded:
            await self._load()
        flow = self.flow
        if (
            flow.get("method") != "whistle"
            and flow["stage"] in ("saved", "sms", "device")
            and not self.cas.has_cookies()
        ):
            if self.version:
                self._log("local", "expired", flow.get("refreshAt"), 0)
            await self.clear(stage="expired")
        if active is None or not self.version or monotonic() - self.attempted_at < 600:
            return
        can_swap = flow.get("method") != "whistle" or whistle.can_refresh(flow["whistle"]["result"])
        planned = flow.get("refreshAt")
        if self.cas.ticket_expiry() is None and can_swap:
            trigger = "missing_ticket"
        elif planned is None:
            trigger = "unscheduled"
        elif now_ms() >= planned:
            trigger = "due"
        else:
            return
        if await active():
            await self._refresh(trigger, active)

    async def school_session(self, active: Active | None = None):
        async with self.lock:
            await self.restore(active)
            if self.flow.get("verifyExpired"):
                raise AuthError("whistleExpired")
            return self.cas.jar if self.version else None

    async def _refresh(self, trigger, active):
        previous, started = self.flow, monotonic()
        saved = previous["stage"] == "saved"
        automatic = trigger != "manual"
        self.attempted_at = started if automatic else -float("inf")
        jar = self.cas.jar.clone()
        client = CasClient(self.cas.transport, jar)
        result, expiry = "request_error", None
        try:
            if previous.get("method") == "whistle":
                forced = trigger != "due"
                state, changed = await whistle.refresh(self.whistle, previous["whistle"], force=forced)
                if changed:
                    jar = whistle.build_jar(state["result"].get("tgtinfo"))
                flow = {
                    "stage": "saved",
                    "method": "whistle",
                    "whistle": state,
                    "refreshAt": whistle.next_refresh(state),
                }
            else:
                flow = await client.authenticate()
            if saved and flow["stage"] == "saved":
                expiry = _expiry_change(self.cas.ticket_expiry(), CasClient(jar=jar).ticket_expiry())
                before, after = previous.get("refreshAt"), flow.get("refreshAt")
                if (
                    expiry != "extended"
                    and before is not None
                    and after is not None
                    and now_ms() < before < after
                ):
                    flow["refreshAt"] = before
            if not await active():
                result = "discarded"
                return
            result = "save_error"
            if not await self._persist(flow, jar, reset=not automatic, active=active):
                result = "discarded"
                return
            result = "success" if flow["stage"] == "saved" else flow["stage"]
        except AuthError as error:
            result = "cas_error"
            if previous.get("method") == "whistle" and error.feedback(True)[1] and await active():
                await self.reset_profile()
                self.profile = None
                if error.reason == "whistleExpired":
                    previous["verifyExpired"] = True
            raise
        except (TimeoutError, httpx.TimeoutException):
            result = "timeout"
            raise
        finally:
            if saved:
                self._log(trigger, result, previous.get("refreshAt"), monotonic() - started, expiry)

    async def captcha(self):
        if self.whistle_pending:
            return await self.whistle_pending.captcha()
        if self.flow["stage"] not in ("credentials", "sms"):
            raise AuthError("restart")
        client = CasClient(self.cas.transport, self.cas.jar.clone())
        data = await client.captcha(self.flow)
        if self.flow["stage"] == "sms":
            await self._persist(self.flow, client.jar)
        else:
            self.cas.jar = client.jar
        return data

    async def _complete_whistle(self, outcome, active):
        if outcome is not None:
            self.whistle_pending = None
            stamp = now_ms()
            state = {
                "result": outcome,
                "skeySavedAt": stamp,
                "tgtSavedAt": stamp if outcome.get("tgtinfo") else 0,
            }
            flow = {
                "stage": "saved",
                "method": "whistle",
                "whistle": state,
                "refreshAt": whistle.next_refresh(state),
            }
            await self._persist(flow, whistle.build_jar(outcome.get("tgtinfo")), active=active)

    async def submit(self, action, data, active: Active = _active):
        flow, stage = self.flow, self.flow["stage"]
        if action == "cancel":
            if not self.whistle_pending and stage not in ("sms", "device"):
                raise AuthError("changed")
            await self.clear(active)
            return
        if action in ("start", "restore"):
            if (
                self.whistle_pending
                or stage in ("sms", "device")
                or (action == "restore" and self.version != data["version"])
            ):
                return
            await self._refresh("restore" if action == "restore" else "manual", active)
            if stage == "saved" and self.flow["stage"] == "credentials":
                raise AuthError("expired")
            return
        if action == "captcha" or action == "credentials" and data.get("method") == "whistle":
            if action == "credentials":
                if stage == "saved":
                    raise AuthError("signedIn")
                if stage in ("sms", "device"):
                    raise AuthError("changed")
                self.whistle_pending = None
                self.whistle_pending = whistle.WhistleLogin(
                    self.whistle, data["username"], self.client_id, data["password"]
                )
            pending = self.whistle_pending
            if pending is None:
                raise AuthError("restart")
            try:
                outcome = await pending.submit(
                    data.get("code", "").strip() if action == "captcha" else ""
                )
            except (AuthError, httpx.HTTPError, TimeoutError):
                self.whistle_pending = None
                raise
            if outcome is None and action == "captcha":
                raise AuthError("captcha")
            await self._complete_whistle(outcome, active)
            return
        client = CasClient(self.cas.transport, self.cas.jar.clone())
        if action == "sendSMS" and stage == "sms":
            if flow["resendAt"] > now_ms():
                raise AuthError("smsSent")
            await client.send_sms(flow, data["code"].strip())
            await self._persist({**flow, "resendAt": now_ms() + 60_000}, client.jar, active=active)
            return
        if stage != action or "fields" not in flow:
            raise AuthError("changed")
        fields = dict(flow["fields"])
        if action == "credentials":
            username, password, code = (
                data["username"].strip(),
                data["password"],
                data.get("code", "").strip(),
            )
            if not username or not password:
                raise AuthError("missingCredentials")
            if flow.get("captcha") and not code:
                raise AuthError("webCaptchaRequired")
            if code and not flow.get("captcha"):
                raise AuthError("changed")
            fields = password_fields(fields, username, password)
            if code:
                fields["code"] = code
        elif action == "sms":
            fields["PM1"] = data["code"].strip()
        elif action == "device":
            fields["check_user_device"] = "true" if data["trust"] else "false"
        next_flow = await client.authenticate(flow["action"], fields, flow.get("resendAt", 0))
        if not await self._persist(next_flow, client.jar, active=active):
            return
        if next_flow["stage"] == "credentials":
            if stage != "credentials":
                raise AuthError("restart")
            challenge = next_flow.get("captcha") and not flow.get("captcha")
            raise AuthError(
                next_flow.get("rejection") or ("webCaptchaRequired" if challenge else "webRejected")
            )
        if next_flow["stage"] == stage and stage in ("sms", "device"):
            raise AuthError(stage)


class SchoolAccounts:
    def __init__(
        self, root: Path | None = None, transport: httpx.AsyncBaseTransport | None = None, reset=None
    ):
        self.root, self.transport, self.reset = root or data_directory(), transport, reset
        self.sessions: dict[str, LocalSession] = {}

    def account(self, user_id):
        uid = str(UUID(user_id))
        session = self.sessions.get(uid)
        if session is None:

            async def clear_profile():
                if self.reset is not None:
                    await self.reset(uid)

            session = LocalSession(
                self.root / "users" / uid / "session.json", self.transport, clear_profile
            )
            self.sessions[uid] = session
        return session

    def remove_legacy_credentials(self):
        users = self.root / "users"
        if not users.is_dir() or users.is_symlink():
            return
        for path in users.iterdir():
            if (
                path.is_symlink()
                or not path.is_dir()
                or not re.fullmatch(
                    r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", path.name, re.IGNORECASE
                )
            ):
                continue
            for file in path.iterdir():
                if re.fullmatch(r"credentials\.enc(?:\.[0-9]+\.tmp)?", file.name) and (
                    file.is_file() or file.is_symlink()
                ):
                    file.unlink(missing_ok=True)
