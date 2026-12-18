import asyncio
import logging
import os
from pathlib import Path
from time import time

import asyncpg  # type: ignore[import-untyped]

from app.db.database import Database
from app.modules.agent.runtime import AnthropicMessagesProvider
from app.modules.notices.archive import Archive
from app.modules.notices.article import ArticleReader
from app.modules.notices.embedding import Embedder
from app.modules.notices.index import NoticeIndex
from app.modules.notices.jobs import Job, Task, drain
from app.modules.notices.server import FeedReader
from app.modules.notices.sync import NoticeSync
from app.modules.notices.vectors import enqueue_stale_vectors, sync_vectors
from app.modules.proactive.delivery import Proactive
from app.modules.proactive.facts import EXTRACTOR

logger = logging.getLogger("dlut.worker")
HEARTBEAT = Path(os.getenv("DLUT_HEARTBEAT", "/tmp/dlut-worker"))
RELEASE_GATE = os.getenv("DLUT_WORKER_RELEASE_GATE")


async def main():
    url = os.environ["DATABASE_URL"]
    wake = asyncio.Event()
    listener = await asyncpg.connect(url)
    database = Database(url)
    embedder = Embedder.from_env()
    model = AnthropicMessagesProvider.from_env()
    archive = Archive(database)
    feeds, articles = FeedReader(), ArticleReader()
    notice_jobs = asyncio.Event()
    index = NoticeIndex(database)
    synchronizer = NoticeSync(index, feeds, articles, notice_jobs.set, wake.set)
    proactive = Proactive(index, model)
    try:
        # Use the two-int lock space. The ledger needs the single bigint 12092161 in its own transactions.
        if not await listener.fetchval("SELECT pg_try_advisory_lock(12092161, 1)"):
            raise RuntimeError("已有后台调度器在运行。")
        await listener.add_listener("dlut_recheck", lambda *_: wake.set())
        async def heartbeat():
            if listener.is_closed():
                raise RuntimeError("后台连接中断。")
            await listener.execute("SELECT 1")
            if os.getenv("DLUT_HEARTBEAT"):
                HEARTBEAT.write_text(str(int(time())))

        if RELEASE_GATE:
            marker = Path(RELEASE_GATE)
            while not marker.is_file():
                await heartbeat()
                await asyncio.sleep(2)

        wake.set()

        async def schedule():
            while True:
                await heartbeat()
                notice_jobs.set()
                await asyncio.sleep(60)

        async def reminders():
            while True:
                try:
                    await proactive.publish()
                except Exception as exc:  # noqa: BLE001 - keep the next scheduled check
                    logger.error("job_failed task=publish kind=%s", type(exc).__name__)
                await asyncio.sleep(60)

        async def events():
            while True:
                await notice_jobs.wait()
                notice_jobs.clear()
                try:
                    await drain(database, "events", proactive.event, extractor=EXTRACTOR)
                except Exception as exc:  # noqa: BLE001 - keep polling
                    logger.error("job_failed task=events kind=%s", type(exc).__name__)
                await asyncio.sleep(1)

        async def sync():
            while True:
                try:
                    await synchronizer.check()
                    wake.set()
                except Exception as exc:  # noqa: BLE001 - keep the next scheduled check
                    logger.error("job_failed task=sync kind=%s", type(exc).__name__)
                await asyncio.sleep(300)

        async def recheck():
            while True:
                await wake.wait()
                wake.clear()
                try:
                    await proactive.recheck()
                except Exception as exc:  # noqa: BLE001 - next recheck can retry
                    logger.error("job_failed task=recheck kind=%s", type(exc).__name__)

        async def queue(name: Task, work, *, vector_version: str | None = None):
            while True:
                try:
                    if vector_version is not None:
                        await enqueue_stale_vectors(database, vector_version)
                        vector_version = None
                    await drain(database, name, work)
                except Exception as exc:  # noqa: BLE001 - a queue failure must not block the heartbeat
                    logger.error("job_failed task=%s kind=%s", name, type(exc).__name__)
                await asyncio.sleep(60)

        async def encode(client: Embedder, job: Job):
            await sync_vectors(database, client, job)

        async with asyncio.TaskGroup() as group:
            group.create_task(schedule())
            group.create_task(reminders())
            group.create_task(sync())
            group.create_task(synchronizer.fill())
            group.create_task(synchronizer.fill())
            group.create_task(recheck())
            group.create_task(queue("archive", archive.run))
            if model:
                group.create_task(events())
            if embedder:
                group.create_task(
                    queue("vectors", lambda job: encode(embedder, job), vector_version=embedder.version)
                )
    finally:
        await synchronizer.close()
        await feeds.close()
        await articles.close()
        await listener.close()
        await database.close()


if __name__ == "__main__":
    asyncio.run(main())
