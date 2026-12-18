import asyncio
import hashlib
import json
import re
from time import time

from sqlalchemy import text

from app.db.database import Database

from . import bm25
from .feed import SOURCES, notice_path
from .jobs import enqueue
from .vectors import chunks, write_passages

POLL_INTERVAL_MS = 300_000
FIELDS = "key,source,title,date,url,text,attachments,version"
DAY_MS = 86_400_000
WECHAT = re.compile(r"https://mp\.weixin\.qq\.com/s/([a-zA-Z0-9_-]+)")


def _size(text_value: str) -> int:
    return len(text_value.encode("utf-16-le")) // 2


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


class NoticeIndex:
    def __init__(self, db: Database):
        self.db = db

    async def read(self, key: str):
        async with self.db.sessions() as tx:
            row = (
                (
                    await tx.execute(
                        text(f"SELECT {FIELDS} FROM notices WHERE key=:k"),
                        {"k": key},
                    )
                )
                .mappings()
                .first()
            )
        return dict(row) if row is not None else None

    async def list_recent(
        self,
        *,
        source: str | None = None,
        start: str | None = None,
        end: str | None = None,
        limit: int = 10,
    ):
        async with self.db.sessions() as tx:
            rows = (
                (
                    await tx.execute(
                        text("""
                SELECT key,source,title,date,url,attachments,version,'' AS text FROM notices
                WHERE NOT stale AND (CAST(:source AS text) IS NULL OR source=:source
                  OR (:source='software' AND source LIKE 'ss-%'))
                AND date BETWEEN :start AND :end ORDER BY date DESC,key DESC LIMIT :limit
            """),
                        {
                            "source": source,
                            "start": start or "",
                            "end": end or "9999-12-31",
                            "limit": limit,
                        },
                    )
                )
                .mappings()
                .all()
            )
        return [dict(row) for row in rows]

    async def current(self, key: str, version: int):
        async with self.db.sessions() as tx:
            return bool(
                await tx.scalar(
                    text("""
                SELECT 1 FROM notices WHERE key=:key AND version=:version AND NOT stale
            """),
                    {"key": key, "version": version},
                )
            )

    async def revision(self):
        async with self.db.sessions() as tx:
            return int(await tx.scalar(text("SELECT coalesce(max(id),0) FROM notice_versions")) or 0)

    async def evidence(self, key: str, version: int, words: list[str]):
        async with self.db.sessions() as tx:
            rows = (
                await tx.execute(
                    text("""
                SELECT p.body,p.location FROM passages p JOIN notices n USING(key,version)
                WHERE p.key=:key AND p.version=:version AND NOT n.stale AND p.part<>'body'
                ORDER BY p.part,p.position
            """),
                    {"key": key, "version": version},
                )
            ).all()
        if words:
            phrases = [phrase for word in words for phrase in (word, *bm25.PAIRS.findall(word))]
            rows = sorted(rows, key=lambda row: -sum(phrase in row.body for phrase in phrases))
        return "\n".join(row.location + "\n" + row.body for row in rows[: 4 if words else 48])

    async def has_content(self):
        async with self.db.sessions() as tx:
            return bool(await tx.scalar(text("SELECT 1 FROM notices WHERE version IS NOT NULL LIMIT 1")))

    async def wait_for_content(self, timeout: float = 15):
        try:
            async with asyncio.timeout(timeout):
                while not await self.has_content():
                    await asyncio.sleep(0.25)
                return True
        except TimeoutError:
            return False

    async def status(self):
        async with self.db.sessions() as tx:
            feeds = (await tx.execute(text("SELECT checked,archived,partial,stale FROM feeds"))).all()
            missing, stale = (
                await tx.execute(text("SELECT bool_or(version IS NULL), bool_or(stale) FROM notices"))
            ).one()
        cutoff = int(time() * 1000) - 2 * POLL_INTERVAL_MS
        return {
            "partial": len(feeds) < len(SOURCES)
            or bool(missing)
            or any(feed.archived is None or feed.partial for feed in feeds),
            "stale": bool(stale) or any(feed.stale or feed.checked < cutoff for feed in feeds),
        }

    async def search(self, query: bm25.Query):
        return await bm25.search(self.db, query)

    async def archive_due(self):
        async with self.db.sessions() as tx:
            count = await tx.scalar(
                text("SELECT count(*) FROM feeds WHERE archived>:cutoff"),
                {"cutoff": int(time() * 1000) - DAY_MS},
            )
        return count != len(SOURCES)

    async def pending(self):
        now = int(time() * 1000)
        async with self.db.sessions() as tx:
            rows = await tx.scalars(
                text("""
                SELECT key FROM notices n WHERE key NOT LIKE 'wechat/%' AND (
                  fetched IS NULL OR stale OR fetched<=:day_ago OR (fetched<=:poll_ago AND EXISTS(
                    SELECT 1 FROM agenda_queue q JOIN matter_sources s ON q.matter=s.matter AND s.current=1
                    WHERE s.key=n.key AND q.state='ready' AND q.expires BETWEEN :now AND :tomorrow)))
                ORDER BY live DESC,date DESC,key DESC
            """),
                {
                    "day_ago": now - DAY_MS,
                    "poll_ago": now - POLL_INTERVAL_MS,
                    "now": now,
                    "tomorrow": now + DAY_MS,
                },
            )
            return list(rows)

    async def mark_stale(self, key: str):
        async with self.db.transaction() as tx:
            await tx.execute(text("UPDATE notices SET stale=true WHERE key=:key"), {"key": key})

    async def save(self, key: str, body: str, files: list[dict], title: str | None = None):
        async with self.db.transaction() as tx:
            await self.save_in(tx, key, body, files, title)

    async def save_in(self, tx, key: str, body: str, files: list[dict], title: str | None = None):
        row = await tx.scalar(
            text("""
            UPDATE notices SET text=:body,attachments=CAST(:files AS jsonb),fetched=:now,stale=false,
                title=coalesce(:title,title)
            WHERE key=:key RETURNING key
        """),
            {
                "key": key,
                "body": body,
                "files": _json([{"id": file["id"], "name": file["name"]} for file in files]),
                "now": int(time() * 1000),
                "title": title,
            },
        )
        if row:
            await self._record(tx, key, files)

    async def merge(self, feeds: list[dict], archive: bool):
        seen: set[str] = set()
        for feed in feeds:
            source = feed["source"]
            notices = []
            for item in feed["notices"]:
                path = notice_path(item["url"])
                shared = WECHAT.fullmatch(item["url"])
                key = (
                    path.removeprefix("/notices/") if path else "wechat/" + shared[1] if shared else None
                )
                if key and item["source"] == source and (not path or key.startswith(source + "/")):
                    notices.append((key, item))
            partial = bool(feed.get("partial") or len(notices) != len(feed["notices"]))
            fresh = feed["status"] == "ok" and not partial and bool(notices)
            seen.update(key for key, _ in notices)
            async with self.db.transaction() as tx:
                baseline = not archive and await tx.scalar(
                    text("SELECT baseline FROM feeds WHERE source=:source FOR UPDATE"),
                    {"source": source},
                )
                live = bool(fresh and baseline)
                now = int(time() * 1000)
                for key, item in notices:
                    title = item["title"]
                    changed = await tx.scalar(
                        text("""
                        INSERT INTO notices(key,source,title,date,url,live,terms,size,listed)
                        VALUES(:key,:source,:title,:date,:url,:live,:terms,:size,:now)
                        ON CONFLICT(key) DO UPDATE SET title=excluded.title,date=excluded.date,
                          url=excluded.url,source=excluded.source,live=excluded.live,listed=excluded.listed,
                          stale=true,terms=excluded.terms,size=excluded.size
                        WHERE (notices.title<>excluded.title AND NOT (excluded.source LIKE 'ss-%'
                          AND right(excluded.title,3)='...' AND starts_with(notices.title,left(excluded.title,-3))))
                        OR notices.date<>excluded.date OR notices.url<>excluded.url OR notices.source<>excluded.source
                        RETURNING key
                    """),
                        {
                            **item,
                            "key": key,
                            "live": live,
                            "terms": bm25.terms_for(title),
                            "size": _size(title),
                            "now": now,
                        },
                    )
                    if changed and key.startswith("wechat/"):
                        await tx.execute(
                            text("UPDATE notices SET stale=false WHERE key=:key"), {"key": key}
                        )
                        await self._record(tx, key, [])
                if archive and fresh:
                    missing = await tx.scalars(
                        text("""
                        SELECT key FROM notices WHERE source=:source AND NOT(key=ANY(CAST(:seen AS text[])))
                        FOR UPDATE
                    """),
                        {"source": source, "seen": list(seen)},
                    )
                    for key in missing:
                        await self._record(tx, key, [], removed=True)
                        await tx.execute(text("DELETE FROM notices WHERE key=:key"), {"key": key})
                await tx.execute(
                    text("""
                    INSERT INTO feeds(source,checked,archived,partial,stale,baseline)
                    VALUES(:source,:now,:archived,:partial,:stale,:baseline)
                    ON CONFLICT(source) DO UPDATE SET checked=excluded.checked,
                      archived=coalesce(excluded.archived,feeds.archived),partial=excluded.partial,
                      stale=excluded.stale,baseline=feeds.baseline OR excluded.baseline
                """),
                    {
                        "source": source,
                        "now": now,
                        "archived": now if archive and fresh else None,
                        "partial": partial or feed["status"] == "unavailable",
                        "stale": feed["status"] != "ok",
                        "baseline": not archive and fresh,
                    },
                )
        return seen

    async def _remember_files(self, tx, key: str, version: int, files: list[dict], priority: int):
        added = False
        for file in files:
            if file.get("url"):
                inserted = await tx.scalar(
                    text("""
                    INSERT INTO attachments(key,version,id,name,url) VALUES(:key,:version,:id,:name,:url)
                    ON CONFLICT(key,version,id) DO NOTHING RETURNING id
                """),
                    {"key": key, "version": version, **file},
                )
                added = bool(inserted) or added
        if added:
            await enqueue(tx, "archive", key, version, priority)

    async def _record(self, tx, key: str, files: list[dict], *, removed: bool = False):
        article = dict(
            (
                await tx.execute(
                    text(f"SELECT {FIELDS} FROM notices WHERE key=:key"),
                    {"key": key},
                )
            )
            .mappings()
            .one()
        )
        # JSONB does not preserve field order. The legacy snapshot hashes id before name.
        article["attachments"] = [
            {"id": file["id"], "name": file["name"]} for file in article["attachments"]
        ]
        previous_id = article.pop("version")
        previous = (
            await tx.execute(
                text("""
            SELECT id,hash,kind,silent FROM notice_versions WHERE key=:key ORDER BY id DESC LIMIT 1
        """),
                {"key": key},
            )
        ).first()
        snapshot = _json(article)
        digest = hashlib.sha256(snapshot.encode()).hexdigest()
        if not removed and previous and previous.kind != "withdrawn" and previous.hash == digest:
            await self._remember_files(tx, key, previous.id, files, 0 if previous.silent else 10)
            return
        kind = (
            "withdrawn" if removed else "changed" if previous and previous.kind != "withdrawn" else "new"
        )
        version, silent = (
            await tx.execute(
                text("""
            INSERT INTO notice_versions(key,hash,observed,kind,silent,snapshot,listed)
            SELECT key,:hash,:now,:kind,CASE WHEN live OR :prior THEN 0 ELSE 1 END,
                CAST(:snapshot AS jsonb),coalesce(listed,:now) FROM notices WHERE key=:key
            RETURNING id,silent
        """),
                {
                    "key": key,
                    "hash": digest,
                    "now": int(time() * 1000),
                    "kind": kind,
                    "prior": bool(previous_id),
                    "snapshot": snapshot,
                },
            )
        ).one()
        priority = 0 if silent else 10
        await tx.execute(text("DELETE FROM jobs WHERE key=:key"), {"key": key})
        await enqueue(tx, "events", key, version, priority)
        if removed:
            return
        content = "\n".join(
            (article["title"], article["text"], *(file["name"] for file in article["attachments"]))
        )
        await tx.execute(
            text("""
            UPDATE notices SET version=:version,live=false,terms=:terms,size=:size,listed=NULL WHERE key=:key
        """),
            {"key": key, "version": version, "terms": bm25.terms_for(content), "size": _size(content)},
        )
        await self._remember_files(tx, key, version, files, priority)
        await write_passages(tx, key, version, "body", chunks(article))
        await enqueue(tx, "vectors", key, version, priority)
