import asyncio
import hashlib
import re
import secrets
import uuid

from sqlalchemy import delete, func, select, text, update

from app.api.access import digest, now_ms
from app.core.errors import BusinessError, Code
from app.db.database import Database

LIFETIME = 7 * 86400
USERNAME = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U000323afA-Za-z0-9_-]{3,32}")
LOCK = text("SELECT pg_advisory_xact_lock(12092159)")


def length(value: str) -> int:
    return len(value.encode("utf-16-le")) // 2


async def derive(password: str, salt: str) -> str:
    # Existing records use the hex representation of the salt as UTF-8 input.
    key = await asyncio.to_thread(
        hashlib.scrypt,
        password.encode(),
        salt=salt.encode(),
        n=32768,
        r=8,
        p=3,
        dklen=64,
        maxmem=64 * 1024 * 1024,
    )
    return key.hex()


class Accounts:
    def __init__(self, db: Database):
        self.db = db
        self.users = db.models["users"]
        self.invites = db.models["invites"]
        self.sessions = db.models["sessions"]
        self.attempts: dict[str, tuple[int, int]] = {}
        self.hash_slots = asyncio.Semaphore(4)

    async def issue(self, issuer: str | None = None):
        code = secrets.token_urlsafe(18)
        now = now_ms()
        async with self.db.transaction() as tx:
            if issuer is None:
                await tx.execute(LOCK)
                if await tx.scalar(select(self.users.id).limit(1)):
                    raise BusinessError(Code.ADMIN_EXISTS)
                await tx.execute(delete(self.invites).where(self.invites.issuer.is_(None)))
            elif not await tx.scalar(select(self.users.admin).where(self.users.id == issuer)):
                raise BusinessError(Code.FORBIDDEN)
            tx.add(
                self.invites(
                    id=str(uuid.uuid4()),
                    digest=digest(code),
                    hint=code[-6:],
                    issuer=issuer,
                    created=now,
                    expires=now + LIFETIME * 1000,
                )
            )
        return code

    async def list_invites(self, code=None):
        async with self.db.sessions() as tx:
            rows = await tx.scalars(
                select(self.invites)
                .where(self.invites.issuer.is_not(None))
                .order_by(self.invites.created.desc())
            )
            result = []
            for row in rows:
                state = (
                    "used"
                    if row.redeemed_by
                    else "revoked"
                    if row.revoked
                    else ("expired" if row.expires <= now_ms() else "active")
                )
                result.append(
                    {
                        "id": row.id,
                        "hint": row.hint,
                        "createdAt": row.created,
                        "expiresAt": row.expires,
                        "state": state,
                    }
                )
        return {"invites": result, **({"code": code} if code else {})}

    def valid(self):
        m = self.invites
        return m.redeemed_by.is_(None), m.revoked == 0, m.expires > now_ms()

    async def revoke(self, invite_id):
        m = self.invites
        async with self.db.transaction() as tx:
            if not await tx.scalar(
                update(m)
                .where(m.id == invite_id, m.issuer.is_not(None), *self.valid())
                .values(revoked=1)
                .returning(m.id)
            ):
                raise BusinessError(Code.INVITE_CHANGED)

    async def start(self, tx, user_id):
        token, now = secrets.token_urlsafe(32), now_ms()
        await tx.execute(delete(self.sessions).where(self.sessions.expires <= now))
        tx.add(self.sessions(user_id=user_id, digest=digest(token), expires=now + LIFETIME * 1000))
        return token

    async def register(self, username: str, password: str, invite: str):
        username = username.strip()
        if not USERNAME.fullmatch(username) or not 10 <= length(password) <= 128:
            raise BusinessError(Code.INVALID)
        code = digest(invite.strip())
        async with self.db.sessions() as tx:
            if not await tx.scalar(
                select(self.invites.id).where(self.invites.digest == code, *self.valid())
            ):
                raise BusinessError(Code.INVITE_INVALID)
        salt = secrets.token_hex(16)
        async with self.hash_slots:
            hashed = await derive(password, salt)
        async with self.db.transaction() as tx:
            await tx.execute(LOCK)
            row = await tx.scalar(
                select(self.invites).where(self.invites.digest == code, *self.valid()).with_for_update()
            )
            if row is None:
                raise BusinessError(Code.INVITE_INVALID)
            if await tx.scalar(
                select(self.users.id).where(func.lower(self.users.username) == username.lower())
            ):
                raise BusinessError(Code.USER_TAKEN)
            uid = str(uuid.uuid4())
            tx.add(
                self.users(
                    id=uid,
                    username=username,
                    salt=salt,
                    password_hash=hashed,
                    admin=int(row.issuer is None),
                )
            )
            await tx.flush()
            row.redeemed_by = uid
            return await self.start(tx, uid)

    async def login(self, username: str, password: str):
        if not USERNAME.fullmatch(username.strip()) or not password or length(password) > 128:
            raise BusinessError(Code.SITE_INVALID)
        async with self.db.sessions() as tx:
            record = await tx.scalar(
                select(self.users).where(func.lower(self.users.username) == username.strip().lower())
            )
        if record is None:
            raise BusinessError(Code.SITE_INVALID)
        now = now_ms()
        attempts, until = self.attempts.get(record.id, (0, 0))
        if now >= until:
            attempts, until = 0, now + 300_000
        if attempts >= 10:
            raise BusinessError(Code.LIMITED, message="登录尝试过多，请 5 分钟后再试。")
        self.attempts[record.id] = attempts + 1, until
        async with self.hash_slots:
            hashed = await derive(password, record.salt)
        if not secrets.compare_digest(record.password_hash, hashed):
            raise BusinessError(Code.SITE_INVALID)
        self.attempts.pop(record.id, None)
        async with self.db.transaction() as tx:
            return await self.start(tx, record.id)

    async def logout(self, token: str):
        async with self.db.transaction() as tx:
            await tx.execute(delete(self.sessions).where(self.sessions.digest == digest(token)))
