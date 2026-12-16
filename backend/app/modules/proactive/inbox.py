"""Read active impacts with current, per-user evidence and a bounded delivery history."""

import json

from sqlalchemy import text

from app.api.access import now_ms

from . import service as svc


async def history(db, user):
    async with db.sessions() as tx:
        rows = (
            await tx.execute(
                text("""
            SELECT q.purpose action,q.state,q.reason,q.stamp,q.planned,q.attempts,
              coalesce(m.facts::jsonb->>'topic',q.matter) topic
            FROM agenda_queue q LEFT JOIN matters m ON m.id=q.matter WHERE q."user"=:uid
            UNION ALL
            SELECT o.action,'outcome','',o.stamp,CASE WHEN o.action='稍后' THEN cast(o.target AS bigint) END,
              0,m.facts::jsonb->>'topic' FROM outcomes o JOIN matters m ON m.id=o.matter
            WHERE o."user"=:uid ORDER BY stamp DESC LIMIT 200
        """),
                {"uid": user},
            )
        ).mappings()
        return [dict(r) for r in rows]


async def items(db, user, fresh):
    now = now_ms()
    async with db.transaction() as tx:
        await tx.execute(
            text('UPDATE impacts SET snooze=NULL,seen=NULL WHERE "user"=:uid AND snooze<=:now'),
            {"uid": user, "now": now},
        )
        rows = (
            await tx.execute(
                text("""
            SELECT m.id,m.version,m.change,m.facts,m.notice,i.detail,i.seen,i.attending,
              (SELECT min(available) FROM agenda_queue WHERE "user"=i."user" AND matter=m.id AND state='ready') AS next,
              (SELECT jsonb_agg(jsonb_build_object('key',s.key,'title',s.notice::jsonb->>'title',
                      'url',s.notice::jsonb->>'url','date',s.notice::jsonb->>'date') ORDER BY s.version DESC)
               FROM matter_sources s WHERE s.matter=m.id AND s.current=1) AS sources
            FROM impacts i JOIN matters m ON m.id=i.matter AND i.version=m.version
            WHERE i."user"=:uid AND i.state='open' AND m.state='open' AND i.snooze IS NULL
              AND (m.ends IS NULL OR m.ends>:now)
            ORDER BY (i.detail::jsonb->>'priority') DESC,m.ends IS NULL,m.ends,i.created DESC
            """),
                {"uid": user, "now": now},
            )
        ).mappings()
        cards = []
        for row in rows:
            detail = json.loads(row["detail"])
            if detail.get("school") and not fresh:
                detail.update(level="不确定", reason="需要刷新教务资料", codes=["资料失效"])
            cards.append(
                {
                    **row,
                    "detail": detail,
                    "notice": json.loads(row["notice"]),
                    "facts": json.loads(row["facts"]),
                    "seen": bool(row["seen"]),
                    "attending": bool(row["attending"]),
                    "sources": row["sources"] or [],
                }
            )
        muted = (
            await tx.scalars(text('SELECT category FROM muted WHERE "user"=:uid'), {"uid": user})
        ).all()
    return {"cards": cards, "muted": list(muted)}


async def read(db, user):
    from .learning import suggestions

    profile = await svc.preferences(db, user)
    return {
        **await items(db, user, profile["fresh"]),
        **profile,
        **await svc.binding(db, user),
        "history": await history(db, user),
        "follows": await svc.follows(db, user),
        "suggestions": await suggestions(db, user),
    }
