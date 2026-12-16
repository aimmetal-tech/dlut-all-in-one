import json
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from sqlalchemy import delete, select, text, update
from sqlalchemy.dialects.postgresql import insert

from app.api.access import now_ms
from app.core.errors import BusinessError, Code
from app.modules.qq.router import configured

ZONE = timezone(timedelta(hours=8))
DEFAULTS = {
    "include": [],
    "exclude": [],
    "digests": ["09:00", "18:00"],
    "hours": [24],
    "urgent": False,
    "qq": True,
    "instant": False,
    "eligibleOnly": False,
}


def today():
    return datetime.now(ZONE).date().isoformat()


async def binding(db, user):
    async with db.sessions() as tx:
        row = await tx.get(db.models["bindings"], user)
        bot = db.models["robots"]
        latest = (
            row.bot
            if row
            else await tx.scalar(select(bot.bot).order_by(bot.seen.desc(), bot.bot.desc()).limit(1))
        )
        return {
            "configured": configured(),
            "bot": latest,
            "qq": row.qq if row else None,
            "enabled": bool(row and row.enabled),
            "today": today(),
        }


async def bind(db, user, qq):
    if not configured():
        raise BusinessError(Code.QQ_DISABLED)
    async with db.transaction() as tx:
        await tx.execute(text("SELECT pg_advisory_xact_lock(hashtext(:user))"), {"user": user})
        if await tx.get(db.models["bindings"], user):
            raise BusinessError(Code.QQ_BOUND)
        robot = db.models["robots"]
        bot = await tx.scalar(select(robot.bot).order_by(robot.seen.desc(), robot.bot.desc()).limit(1))
        if not bot:
            raise BusinessError(Code.QQ_OFFLINE)
        model = db.models["bindings"]
        inserted = await tx.scalar(
            insert(model)
            .values(user=user, bot=bot, qq=qq, version=str(uuid4()), enabled=1, since=now_ms())
            .on_conflict_do_nothing()
            .returning(model.user)
        )
        if not inserted:
            raise BusinessError(Code.QQ_OCCUPIED)


async def update_binding(db, user, enabled):
    async with db.transaction() as tx:
        model = db.models["bindings"]
        now = now_ms()
        if enabled is None:
            await tx.execute(
                text(
                    "DELETE FROM incoming WHERE (bot,qq) IN "
                    '(SELECT bot,qq FROM bindings WHERE "user"=:uid)'
                ),
                {"uid": user},
            )
            await tx.execute(delete(model).where(model.user == user))
            messages = db.models["messages"]
            await tx.execute(delete(messages).where(messages.user == user))
            proposals, commands = db.models["proposals"], db.models["commands"]
            await tx.execute(delete(proposals).where(proposals.user == user, proposals.channel == "qq"))
            await tx.execute(
                delete(commands).where(commands.user == user, commands.token.startswith("qq:"))
            )
        else:
            await tx.execute(
                update(model).where(model.user == user).values(enabled=int(enabled), since=now)
            )
        if not enabled:
            q = db.models["agenda_queue"]
            await tx.execute(
                update(q)
                .where(q.user == user, q.state == "ready")
                .values(
                    state="cancelled", stamp=now, reason="已解绑" if enabled is None else "推送已暂停"
                )
            )


async def follows(db, user):
    m = db.models["follows"]
    async with db.sessions() as tx:
        rows = await tx.scalars(select(m).where(m.user == user).order_by(m.created, m.id))
        return [
            {
                **DEFAULTS,
                **json.loads(row.policy),
                "id": row.id,
                "text": row.text,
                "once": bool(row.once_only),
                "until": row.until_day,
                "created": row.created,
                "status": "finished" if row.until_day and row.until_day < today() else row.status,
                "locked": row.locked,
                "source": row.source,
                "revision": row.revision,
            }
            for row in rows
        ]


async def preferences(db, user):
    async with db.sessions() as tx:
        p = await tx.get(db.models["profiles"], user)
        learning = await tx.get(db.models["learning"], user)
        now = now_ms()
        term = json.loads(p.term) if p and p.term else None
        profile = {
            name: getattr(p, name, "") or "" for name in ("level", "major", "preferences", "campus")
        }
        fresh = bool(
            p
            and p.synced
            and p.updated
            and now - p.updated < 86400000
            and (not term or term["start"] <= today() <= term["end"])
        )
        if term:
            profile["term"] = {
                **{key: term[key] for key in ("start", "end", "semester")},
                "courses": [c["name"] for c in term["courses"]],
            }
        return {
            **profile,
            "year": p.year if p else None,
            "synced": bool(p and p.synced),
            "updated": p.updated if p else 0,
            "learning": bool(learning and learning.enabled),
            "fresh": fresh,
            "now": now,
        }
