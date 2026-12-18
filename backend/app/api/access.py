import hashlib
import re
import time
from dataclasses import dataclass
from typing import Annotated

from fastapi import Depends, Request
from sqlalchemy import select

from app.core.errors import BusinessError, Code
from app.db.database import Database


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def digest(value: str):
    return hashlib.sha256(value.encode()).hexdigest()


def origin(request: Request):
    host = request.headers.get("host", "")
    if not re.fullmatch(r"(localhost|127\.0\.0\.1)(:[0-9]+)?", host):
        raise BusinessError(Code.FORBIDDEN)
    site = request.headers.get("sec-fetch-site")
    supplied = request.headers.get("origin")
    if site and site != "same-origin":
        raise BusinessError(Code.FORBIDDEN)
    if supplied != "http://" + host and not (
        supplied is None and request.method == "GET" and site == "same-origin"
    ):
        raise BusinessError(Code.FORBIDDEN)
    return "dlut-site-" + (host.partition(":")[2] or "80")


@dataclass(frozen=True)
class User:
    id: str
    username: str
    admin: bool


async def lookup(db: Database, token: str | None):
    if not token:
        return None
    users, sessions = db.models["users"], db.models["sessions"]
    async with db.sessions() as tx:
        user = await tx.scalar(
            select(users)
            .join(sessions)
            .where(sessions.digest == digest(token), sessions.expires > now_ms())
        )
        if user:
            return User(user.id, user.username, bool(user.admin))
    return None


async def authenticated(request: Request):
    name = origin(request)
    user = await lookup(request.app.state.db, request.cookies.get(name))
    expected = request.headers.get("x-site-user")
    if not user or (expected and expected != user.id):
        raise BusinessError(Code.SITE_EXPIRED)
    return user


CurrentUser = Annotated[User, Depends(authenticated)]


async def site_active(request: Request, user_id: str):
    try:
        return (await authenticated(request)).id == user_id and not await request.is_disconnected()
    except BusinessError:
        return False


async def administrator(user: CurrentUser):
    if not user.admin:
        raise BusinessError(Code.FORBIDDEN)
    return user


Admin = Annotated[User, Depends(administrator)]
