"""A single adapter instance owns the in-memory school connections for an API process."""

import asyncio
import base64
import json
import os
import subprocess
import threading
from contextlib import suppress
from pathlib import Path
from uuid import uuid4

from fastapi import Request
from starlette.responses import StreamingResponse

from app.api.access import origin
from app.core.errors import HTTP_CODES, BusinessError, Code

ENGINE = Path(__file__).resolve().parents[2] / "runtime" / "engine.mjs"
OUTGOING = {
    "content-type",
    "content-disposition",
    "location",
    "x-account-version",
    "x-school-recover",
    "x-site-session",
    "x-accel-buffering",
}


class Runtime:
    def __init__(self, url: str, wake, worker=False):
        self.loop = asyncio.get_running_loop()
        self.wake = wake
        self.process = subprocess.Popen(
            ["node", str(ENGINE), "worker" if worker else "api"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            env={**os.environ, "DATABASE_URL": url},
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        self.pending: dict[str, asyncio.Queue] = {}
        self.lock = asyncio.Lock()
        self.reader = threading.Thread(target=self._read, daemon=True)
        self.reader.start()

    def _deliver(self, message):
        if message.get("wake"):
            self.wake()
        elif q := self.pending.get(message["id"]):
            q.put_nowait(message)

    def _read(self):
        assert self.process.stdout
        try:
            for line in self.process.stdout:
                self.loop.call_soon_threadsafe(self._deliver, json.loads(line))
        finally:
            with suppress(RuntimeError):
                self.loop.call_soon_threadsafe(self._stop)

    def _stop(self):
        for q in self.pending.values():
            q.put_nowait({"failed": True})

    async def close(self):
        if self.process.stdin:
            self.process.stdin.close()
        try:
            await asyncio.to_thread(self.process.wait, 5)
        except subprocess.TimeoutExpired:
            self.process.kill()
            await asyncio.to_thread(self.process.wait)
        await asyncio.to_thread(self.reader.join, 2)

    async def send(self, value):
        async with self.lock:
            pipe = self.process.stdin
            if not pipe or pipe.closed or self.process.poll() is not None:
                raise BusinessError(Code.UNAVAILABLE)
            line = json.dumps(value, ensure_ascii=True, separators=(",", ":")).encode() + b"\n"

            def write():
                pipe.write(line)
                pipe.flush()

            try:
                await asyncio.to_thread(write)
            except OSError:
                raise BusinessError(Code.UNAVAILABLE) from None

    async def frames(self, op, **kwargs):
        frame_id = uuid4().hex
        q: asyncio.Queue = asyncio.Queue()
        self.pending[frame_id] = q
        finished = False
        try:
            await self.send(dict(id=frame_id, op=op, **kwargs))
            while not finished:
                msg = await q.get()
                if msg.get("failed"):
                    raise BusinessError(Code.UPSTREAM)
                finished = msg.get("end")
                yield msg
                if "chunk" in msg:
                    await self.send({"ack": frame_id})
        finally:
            self.pending.pop(frame_id, None)
            if not finished and self.process.poll() is None:
                with suppress(BusinessError):
                    await asyncio.shield(self.send({"cancel": frame_id}))

    async def call(self, op, **kwargs):
        async for msg in self.frames(op, **kwargs):
            if msg.get("end"):
                return msg.get("data")


def classify(op, status, headers):
    if headers.get("x-site-session") == "expired":
        return Code.SITE_EXPIRED
    if "x-school-recover" in headers:
        return Code.SCHOOL_RECOVER
    if op == "school":
        reason = headers.get("x-auth-reason")
        if reason in {"whistleExpired", "reauthenticate", "damaged", "expired"}:
            return Code.SCHOOL_EXPIRED
        if reason in {"captcha", "smsCaptcha", "sms", "webCaptchaRequired"}:
            return Code.CAPTCHA
        if reason == "credentials":
            return Code.SCHOOL_CREDENTIALS
        if status == 400:
            return Code.SCHOOL_STEP
        if status == 502:
            return Code.SCHOOL_UNAVAILABLE
    if op in {"campus", "doors"}:
        if status == 401:
            return Code.SCHOOL_REQUIRED
        if status == 403:
            return Code.CAMPUS_DENIED
        if status == 409 and op == "doors":
            return (
                Code.DOOR_EXPIRED if headers.get("x-door-state") == "expired" else Code.DOOR_UNAVAILABLE
            )
        if status == 502:
            return Code.CAMPUS_UNAVAILABLE
        if status == 400:
            return Code.CAMPUS_INVALID
    if op == "chat" and status in (409, 503):
        return Code.CONVERSATION_CONFLICT if status == 409 else Code.MODEL_DISABLED
    if op in {"article", "groups", "file"}:
        if status == 404:
            return Code.NOTICE_MISSING
        return Code.ATTACHMENT if op == "file" else Code.NOTICE_READ
    return HTTP_CODES.get(status, Code.INTERNAL)


async def invoke(
    request: Request, op: str, *, method="GET", body=None, args=None, query="", stream=None
):
    host = request.headers["host"]
    name = origin(request)
    headers = {
        "host": host,
        "cookie": name + "=" + request.cookies.get(name, ""),
        "origin": "http://" + host,
    }
    for h in ["x-site-user", "x-campus-refresh", "x-assistant-sync"]:
        if h in request.headers:
            headers[h] = request.headers[h]
    payload = {} if body is None else {"body": body}
    if body is not None:
        headers["content-type"] = "application/json"
    source = request.app.state.runtime.frames(
        op, headers=headers, args=args or {}, query=query, method=method, **payload
    )
    first = await anext(source)
    meta = first["headers"]
    status = first["status"]
    public = {k: v for k, v in meta.items() if k in OUTGOING}
    if first.get("end"):
        await source.aclose()
        result = first["data"]
        if op == "school" and isinstance(result, dict) and result.get("error") and result.get("relogin"):
            raise BusinessError(
                Code.SCHOOL_EXPIRED, message=result.pop("error"), data=result, headers=public
            )
        if status >= 400:
            code = classify(op, status, meta)
            if op == "doors" and method == "POST" and status == 502:
                code = Code.DOOR_UNKNOWN
            info = dict(result) if isinstance(result, dict) else {}
            message = info.pop("error", None)
            raise BusinessError(code, message=message, data=info or None, headers=public)
        return result, public

    async def raw():
        try:
            async for msg in source:
                if "chunk" in msg:
                    yield base64.b64decode(msg["chunk"])
        finally:
            await source.aclose()

    return StreamingResponse(stream(raw()) if stream else raw(), status_code=status, headers=public)
