import base64
import binascii
import hmac
import json
import math
import re
from datetime import UTC, datetime, timedelta
from email.utils import format_datetime
from random import SystemRandom
from time import monotonic, time
from urllib.parse import quote, urlencode
from uuid import uuid4

import httpx
from Crypto.Cipher import PKCS1_v1_5
from Crypto.PublicKey import RSA

from app.api.access import now_ms

from .cookies import CookieJar
from .errors import AuthError

ENDPOINT = "https://service.m.dlut.edu.cn/whistlenew/index.php"
SIGN_ALPHABET = (
    "MFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBAK6MFlsZVUZkfIqXK34Yp9feL+RQBwc5SpFDV7UlTyTk+H/1dp6rQ+R8jtv4"
    "JIODGZO4B0C/dVjSKdbiQKMGskcCAwEAAQ=="
)
PASSWORD_KEY = RSA.import_key(
    base64.b64decode(
        "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC56WdUBaNlw4hSWqmccMHk/1u1L4KGch60ewyB0TdLD80hNfuoP8ddXv"
        "+Ql5de5fmMrlHoX9+fSlCsO7J0/fcDl2GjpgpgBT1wdEPBis4sGmAGzAJ+prIJxjXVmpJFl3ldzqzqA2LGGS/nASPZP"
        "/z9zhKDv1Z2BFj62RjNSgXIkQIDAQAB"
    )
)
COMMON = {"device_type": "android", "platform": "android", "city_id": "10"}
APP = {
    "app_version": "3.3.12",
    "equipment_type": "phone",
    "os_version": "",
    "phone_type": "",
    "stu_identity": "",
}
TEXT_FIELDS = ("name", "verify", "pword", "identity", "userId")
RANDOM = SystemRandom()


def as_int(value):
    if isinstance(value, str) and re.fullmatch(r"-?[0-9]{1,17}", value.strip()):
        value = int(value)
    if type(value) is float and value.is_integer():
        value = int(value)
    return value if type(value) is int and abs(value) < 2**53 else None


def nonempty(value):
    return value if isinstance(value, str) and value.strip() else None


def finite(value):
    return type(value) in (int, float) and abs(value) < 2**53 and math.isfinite(value)


def record(value):
    return value if isinstance(value, dict) else {}


def encoded(fields):
    return urlencode(fields, quote_via=quote, safe="~")


class WhistleSigner:
    def __init__(self, wall=time, elapsed=monotonic, nonce=lambda: uuid4().hex):
        self.wall, self.elapsed, self.nonce = wall, elapsed, nonce
        self.server_time = self.server_observed = 0

    def headers(self, params):
        nonce = self.nonce()
        wall, elapsed = int(self.wall()), int(self.elapsed())
        stamp = (
            self.server_time + elapsed - self.server_observed
            if self.server_time and elapsed >= self.server_observed
            else wall
        )
        count = RANDOM.randrange(7, 13)
        specials = RANDOM.randrange(1, count + 1)
        chars = [
            RANDOM.choice("0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ")
            for _ in range(count - specials)
        ]
        chars.extend(RANDOM.choice("~;<@#:>%^") for _ in range(specials))
        RANDOM.shuffle(chars)
        salt = "".join(chars)
        key = "".join(
            SIGN_ALPHABET[ord(char) % 128] if index % 2 else char for index, char in enumerate(chars)
        )
        normalized = params.replace("+", "%20").replace("*", "%2A").replace(".", "%2E")
        signature = hmac.digest(
            key.encode(), f"{normalized}&timestamp={stamp}&nonce={nonce}".encode(), "sha256"
        ).hex()
        return {
            "nonce": nonce,
            "timestamp": str(stamp),
            "version": "0.1.0",
            "a": salt,
            "sign": signature,
            "local_timestamp": f"{self.server_time}-{elapsed}-{self.server_observed}-{wall}-{stamp}",
        }

    def update(self, value):
        if isinstance(value, str):
            value = as_int(value.strip().removeprefix("+"))
        if finite(value) and value > 0:
            self.server_time, self.server_observed = int(value // 1000), int(self.elapsed())


class WhistleClient:
    def __init__(self, transport=None, signer=None):
        self.transport = transport
        self.signer = signer or WhistleSigner()

    async def call(self, fields, *, captcha=False, jar=None, skey=None):
        query = encoded(fields)
        headers = {**self.signer.headers(query), "Accept": "application/json"}
        url = ENDPOINT + "?" + ("m=user&a=checkVerifyImageCode" if captcha else query)
        if captcha:
            headers["Content-Type"] = "application/x-www-form-urlencoded; charset=UTF-8"
        if jar is not None and (cookies := jar.header(url)):
            headers["Cookie"] = cookies
        if skey is not None:
            if not re.fullmatch(r"[\x21-\x7e]+", skey) or ";" in skey:
                raise AuthError("reauthenticate")
            headers.update(
                {"Cookie": "whistlekey=" + skey, "Accept": "application/json, text/plain, */*"}
            )
        async with httpx.AsyncClient(
            transport=self.transport, trust_env=False, timeout=20, follow_redirects=False
        ) as client:
            response = await client.request(
                "POST" if captcha else "GET",
                url,
                headers=headers,
                content=query.encode() if captcha else None,
            )
        if jar is not None:
            jar.capture(response, url)
        if not response.is_success:
            raise AuthError("whistle", unavailable=response.status_code >= 500)
        try:
            payload = response.json()
        except (ValueError, UnicodeError):
            raise AuthError("whistle", unavailable=True) from None
        if not isinstance(payload, dict):
            raise AuthError("whistle", unavailable=True)
        self.signer.update(payload.get("timestamp"))
        if as_int(payload.get("errcode")) == 10001:
            raise AuthError("whistleExpired")
        return payload


def _b64_image(value):
    if not isinstance(value, str) or len(value) > 2_000_000:
        raise AuthError("captchaImage", unavailable=True)
    try:
        body = base64.b64decode(re.sub(r"\s+", "", value.rsplit(",", 1)[-1]), validate=True)
        if body:
            return body
    except (ValueError, binascii.Error):
        pass
    raise AuthError("captchaImage", unavailable=True)


def _tickets(value):
    return isinstance(value, list) and all(isinstance(row, dict) for row in value)


def login_result(data, username):
    info = record(data.get("my_info", data))
    skey = nonempty(info.get("skey"))
    tickets = data.get("tgtinfo")
    if not skey or tickets is not None and not _tickets(tickets):
        raise AuthError("whistle", unavailable=True)
    result = {"studentNumber": nonempty(info.get("student_number")) or username, "skey": skey}
    for key in ("verify", "pword"):
        result[key] = nonempty(data.get(key)) or nonempty(info.get(key))
    result.update(
        {
            "tgtinfo": tickets,
            "name": nonempty(info.get("name")),
            "identity": nonempty(info.get("identity")),
            "userId": str(info["user_id"]) if info.get("user_id") is not None else None,
        }
    )
    expires = as_int(data.get("expires_skey") or info.get("expires_skey"))
    if expires is not None and expires >= 0:
        result["expiresSkey"] = expires
    return {key: value for key, value in result.items() if value is not None}


class WhistleLogin:
    def __init__(self, client, username, client_id, password):
        if not username.strip() or not password.strip():
            raise AuthError("missingCredentials")
        try:
            encrypted = PKCS1_v1_5.new(PASSWORD_KEY).encrypt(password.encode())
        except (ValueError, UnicodeError):
            raise AuthError("passwordLength") from None
        self.client, self.username, self.jar = client, username.strip(), CookieJar()
        self.fields = {
            "m": "user",
            "a": "userLoginCas",
            "school": "dlut",
            "student_number": self.username,
            "password": base64.b64encode(encrypted).decode(),
            "client_id": client_id,
            "device_type": "android",
            "app_version": APP["app_version"],
            "uid": "0",
            **COMMON,
            **APP,
            "verfiy_image_code": "",
            "identity": "",
        }
        self.image: bytes | None = None

    async def captcha(self):
        payload = await self.client.call(
            {
                "verfiy_image_code": "",
                "type": "1",
                "student_number": self.username,
                "school": "dlut",
                "device_type": "android",
                "uid": "0",
                **COMMON,
            },
            captcha=True,
            jar=self.jar,
        )
        self.image = _b64_image(record(payload.get("data")).get("image"))
        return self.image

    async def submit(self, code=""):
        payload = await self.client.call({**self.fields, "verfiy_image_code": code}, jar=self.jar)
        status = str(payload.get("errcode", payload.get("status", "")))
        if status == "0":
            return login_result(record(payload.get("data")), self.username)
        if status == "60061":
            if image := record(payload.get("data")).get("image"):
                self.image = _b64_image(image)
            else:
                await self.captcha()
            return None
        if status == "94003":
            raise AuthError("credentials")
        raise AuthError("whistle", unavailable=not bool(re.fullmatch(r"[0-9]+", status)))


def parse_state(value):
    if not isinstance(value, dict):
        raise AuthError("damaged")
    result = record(value.get("result"))
    saved_at = (value.get("skeySavedAt"), value.get("tgtSavedAt"))
    if (
        saved_at[0] is None
        or saved_at[1] is None
        or not all(map(finite, saved_at))
        or not nonempty(result.get("studentNumber"))
        or not nonempty(result.get("skey"))
        or any(result.get(key) is not None and not isinstance(result[key], str) for key in TEXT_FIELDS)
        or result.get("tgtinfo") is not None
        and not _tickets(result["tgtinfo"])
        or result.get("expiresSkey") is not None
        and (not finite(result["expiresSkey"]) or as_int(result["expiresSkey"]) is None)
    ):
        raise AuthError("damaged")
    return {
        "result": {key: val for key, val in result.items() if val is not None},
        "skeySavedAt": int(saved_at[0]),
        "tgtSavedAt": int(saved_at[1]),
    }


def can_refresh(result):
    return bool(
        nonempty(result.get("skey"))
        and nonempty(result.get("pword"))
        and nonempty(result.get("studentNumber"))
        and result.get("tgtinfo")
    )


def _skey_due(state):
    hours = as_int(state["result"].get("expiresSkey")) or 7
    hours = hours if hours > 0 else 7
    return state["skeySavedAt"] + hours * 1_800_000 if state["skeySavedAt"] > 0 else 0


def _cas_due(state):
    tickets = state["result"].get("tgtinfo")
    if not tickets or state["tgtSavedAt"] <= 0:
        return 0
    seconds = as_int(tickets[0].get("expires"))
    return state["tgtSavedAt"] + ((28_800 if seconds is None else seconds) // 2 + 1) * 1000


def next_refresh(state):
    skey = _skey_due(state)
    return min(skey, _cas_due(state)) if can_refresh(state["result"]) else skey


def _params(result):
    return {
        "school": "dlut",
        "device_type": "android",
        "platform": "android",
        "uid": result.get("userId") or "0",
        "city_id": "10",
        **APP,
        "student_number": result["studentNumber"],
        **{key: result[key] for key in ("identity", "verify") if nonempty(result.get(key))},
    }


async def refresh(client, state, *, force=False):
    result = dict(state["result"])
    saved = state["skeySavedAt"]
    tgt = state["tgtSavedAt"]
    if now_ms() >= _skey_due(state):
        payload = await client.call(
            {"m": "statistics", "a": "getSkeyInfo", **_params(result)}, skey=result["skey"]
        )
        data = record(payload.get("data"))
        skey = nonempty(data.get("skey"))
        if as_int(payload.get("ret")) != 0 or not skey:
            raise AuthError("verification")
        hours = as_int(data.get("expires_skey"))
        if hours and hours > 0:
            result["expiresSkey"] = hours
        result["skey"], saved = skey.strip(), now_ms()
    changed = force or (can_refresh(result) and now_ms() >= _cas_due(state))
    if changed:
        if not can_refresh(result):
            raise AuthError("reauthenticate")
        params = {
            "m": "user",
            "a": "checkCasService",
            "tgtinfo": json.dumps(result["tgtinfo"], ensure_ascii=False, separators=(",", ":")),
            "pword": result["pword"],
            "student_number": result["studentNumber"],
            **_params(result),
        }
        payload = await client.call(params, skey=result["skey"])
        data = record(payload.get("data"))
        tickets = data.get("tgtinfo")
        if as_int(data.get("code")) == 401:
            raise AuthError("reauthenticate")
        if as_int(payload.get("ret")) != 0 or not tickets or not _tickets(tickets):
            raise AuthError("verification")
        result.update(tgtinfo=tickets, pword=nonempty(data.get("pword")) or result["pword"])
        tgt = now_ms()
    return {"result": result, "skeySavedAt": saved, "tgtSavedAt": tgt}, changed


def build_jar(tickets):
    jar = CookieJar()
    now = datetime.now(UTC)
    for row in tickets or ():
        name, value = nonempty(row.get("name")), nonempty(row.get("value"))
        host = (nonempty(row.get("domain")) or "dlut.edu.cn").strip().lstrip(".")
        if (
            not name
            or not value
            or ";" in name
            or ";" in value
            or not re.fullmatch(r"[a-z0-9.-]+", host, re.IGNORECASE)
        ):
            continue
        seconds = as_int(row.get("expires")) or 28_800
        try:
            expires = format_datetime(
                now + timedelta(seconds=seconds if seconds > 0 else 28_800), usegmt=True
            )
        except (ValueError, OverflowError):
            continue
        jar.set(
            f"{name.strip()}={value.strip()}; Domain={host}; Path=/; Expires={expires}",
            "https://" + host + "/",
        )
    return jar
