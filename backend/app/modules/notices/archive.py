import asyncio
import os
import re
from pathlib import Path
from time import time
from urllib.parse import quote
from uuid import uuid4

import httpx
from fastapi.responses import FileResponse, RedirectResponse, StreamingResponse
from sqlalchemy import text
from starlette.background import BackgroundTask

from app.db.database import Database

from .documents import MAX_BYTES, DocumentError, parse_isolated, public_document
from .download import AttachmentDownload, AttachmentError, checked_stream, verified_url, write_original
from .jobs import Job, enqueue
from .vectors import Passage, write_passages

DIGEST = re.compile(r"[0-9a-f]{64}")
MEDIA = "application/octet-stream"


def attachment_root():
    configured = os.getenv("ATTACHMENT_DIR")
    base = Path(os.getenv("LOCALAPPDATA") or Path.home() / ".local" / "share")
    return Path(configured) if configured else base / "DLUT-DevZone-AIO" / "attachments"


def _headers(name):
    return {
        "Content-Disposition": f"attachment; filename*=UTF-8''{quote(name, safe='')}",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
    }


class Archive:
    def __init__(
        self, database: Database, download: AttachmentDownload | None = None, root: Path | None = None
    ):
        self.db = database
        self.download = download or AttachmentDownload()
        self.root = root or attachment_root()

    def _original(self, digest) -> Path | None:
        if not isinstance(digest, str) or not DIGEST.fullmatch(digest):
            return None
        path = self.root / digest
        return path if not path.is_symlink() and path.is_file() else None

    async def fetch(self, attachment: dict, article: dict):
        url = verified_url(attachment, article["source"], article["url"])
        if not article.get("stale"):
            async with self.db.sessions() as tx:
                digest = await tx.scalar(
                    text("""
                    SELECT a.digest FROM notices n JOIN attachments a USING(key,version)
                    WHERE n.url=:url AND NOT n.stale AND a.id=:file AND a.url=:download
                      AND a.name=:name AND a.digest IS NOT NULL
                """),
                    {
                        "url": article["url"],
                        "file": attachment["id"],
                        "download": url,
                        "name": attachment["name"],
                    },
                )
            if path := self._original(digest):
                return FileResponse(path, media_type=MEDIA, headers=_headers(attachment["name"]))
        context = self.download.open(attachment, article["source"], article["url"])
        response = await context.__aenter__()
        if response is None:
            await context.__aexit__(None, None, None)
            return RedirectResponse(
                url,
                status_code=303,
                headers={
                    "Cache-Control": "private, no-store",
                    "Referrer-Policy": "no-referrer",
                },
            )
        closed = False

        async def release():
            nonlocal closed
            if not closed:
                closed = True
                await context.__aexit__(None, None, None)

        contents = checked_stream(response)
        try:
            async with asyncio.timeout(30):
                first = await anext(contents)
        except (httpx.HTTPError, TimeoutError, StopAsyncIteration):
            await release()
            raise AttachmentError("原站未返回可下载的附件") from None
        except BaseException:
            await release()
            raise

        async def body():
            try:
                yield first
                async for data in contents:
                    yield data
            finally:
                await release()

        return StreamingResponse(
            body(),
            media_type=MEDIA,
            headers=_headers(attachment["name"]),
            background=BackgroundTask(release),
        )

    async def _download(self, item: dict):
        temp = self.root / (uuid4().hex + ".part")
        try:
            async with (
                asyncio.timeout(60),
                self.download.open(item, item["source"], item["referer"]) as response,
            ):
                if response is None:
                    return None
                digest, count = await write_original(checked_stream(response), temp)
                media = response.headers.get("content-type") or MEDIA
            target = self.root / digest
            if not self._original(digest):
                await asyncio.to_thread(temp.replace, target)
            return {"digest": digest, "bytes": count, "media": media}
        finally:
            temp.unlink(missing_ok=True)

    async def _find(self, item: dict, key: str):
        verified_url(item, item["source"], item["referer"])
        async with self.db.sessions() as tx:
            cached = (
                (
                    await tx.execute(
                        text("""
                SELECT f.* FROM files f JOIN attachments a USING(digest)
                JOIN notices n USING(key,version) WHERE a.url=:url AND a.key<>:key
                ORDER BY a.checked DESC LIMIT 1
            """),
                        {"url": item["url"], "key": key},
                    )
                )
                .mappings()
                .first()
            )
        if cached and self._original(cached["digest"]):
            return dict(cached)
        await asyncio.sleep(0.5)
        return await self._download(item)

    async def _store(self, item: dict, job: Job) -> bool:
        pieces: list[Passage] = []
        state, reason, stored = "archived", "", None
        try:
            stored = await self._find(item, job.key)
            if stored is None:
                state, reason = "verification", "自动验证未通过，需在学校原站完成验证"
        except (AttachmentError, httpx.HTTPError, OSError, TimeoutError):
            state, reason = ("retry" if job.attempts < 3 else "failed"), "原站下载失败"
        if (
            stored
            and stored["bytes"] <= MAX_BYTES
            and public_document(item["title"], item["name"])
            and (path := self._original(stored["digest"]))
        ):
            try:
                pieces = await parse_isolated(item["name"], path)
                if pieces:
                    state = "indexed"
                else:
                    reason = "未发现适合检索的公开文本"
            except (DocumentError, OSError, TimeoutError, ValueError):
                reason = "解析失败，仅归档"
        now = int(time() * 1000)
        params = {
            "key": job.key,
            "version": job.version,
            "file": item["id"],
            "state": state,
            "reason": reason,
            "now": now,
            "digest": stored["digest"] if stored else None,
        }
        async with self.db.transaction() as tx:
            if not await tx.scalar(
                text("""
                SELECT 1 FROM notices WHERE key=:key AND version=:version FOR UPDATE
            """),
                params,
            ):
                return False
            if stored:
                await tx.execute(
                    text("""
                    INSERT INTO files(digest,bytes,media,created) VALUES(:digest,:bytes,:media,:now)
                    ON CONFLICT DO NOTHING
                """),
                    {**stored, "now": now},
                )
            await tx.execute(
                text("""
                UPDATE attachments SET state=:state,digest=:digest,reason=:reason,checked=:now
                WHERE key=:key AND version=:version AND id=:file
            """),
                params,
            )
            if pieces:
                await write_passages(tx, job.key, job.version, "attachment/" + item["id"], pieces)
        return state == "retry"

    async def run(self, job: Job):
        params = {"key": job.key, "version": job.version, "now": int(time() * 1000)}
        async with self.db.sessions() as tx:
            files = (
                (
                    await tx.execute(
                        text("""
                SELECT a.*,n.title,n.source,n.url AS referer FROM attachments a JOIN notices n USING(key,version)
                WHERE a.key=:key AND a.version=:version AND a.state IN ('pending','retry')
            """),
                        params,
                    )
                )
                .mappings()
                .all()
            )
        if files:
            self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        retry = False
        for file in files:
            retry = await self._store(dict(file), job) or retry
        if retry:
            raise AttachmentError("部分附件待重试")
        async with self.db.transaction() as tx:
            if not await tx.scalar(
                text("SELECT 1 FROM notices WHERE key=:key AND version=:version FOR UPDATE"), params
            ):
                return
            if not await tx.scalar(
                text("""
                SELECT 1 FROM passages WHERE key=:key AND version=:version AND part<>'body' LIMIT 1
            """),
                params,
            ):
                return
            version, silent = (
                await tx.execute(
                    text("""
                INSERT INTO notice_versions(key,hash,observed,kind,silent,snapshot,listed)
                SELECT key,hash,:now,'changed',silent,snapshot,listed FROM notice_versions WHERE id=:version
                RETURNING id,silent
            """),
                    params,
                )
            ).one()
            for table in ("notices", "attachments", "passages"):
                await tx.execute(
                    text(f"UPDATE {table} SET version=:next WHERE key=:key AND version=:version"),
                    {**params, "next": version},
                )
            for task in ("events", "vectors"):
                await enqueue(tx, task, job.key, version, 0 if silent else 10)
