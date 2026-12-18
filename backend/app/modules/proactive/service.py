import json
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import select

from app.api.access import now_ms

ZONE = timezone(timedelta(hours=8))
DEFAULTS: dict[str, Any] = {
    "include": [],
    "exclude": [],
    "digests": ["09:00", "18:00"],
    "hours": [24],
    "urgent": False,
    "instant": False,
    "eligibleOnly": False,
}


def today():
    return datetime.now(ZONE).date().isoformat()


def read_policy(value):
    policy = json.loads(value or '{}')
    return {key: policy.get(key, fallback) for key, fallback in DEFAULTS.items()}


async def follows(db, user):
    m = db.models["follows"]
    async with db.sessions() as tx:
        rows = await tx.scalars(select(m).where(m.user == user).order_by(m.created, m.id))
        return [
            {
                **read_policy(row.policy),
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
