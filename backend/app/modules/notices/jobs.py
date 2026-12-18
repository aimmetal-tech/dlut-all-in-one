"""PostgreSQL leases for workers and on-demand rechecks."""

import json
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from time import time
from typing import Literal
from uuid import uuid4

from sqlalchemy import text

from app.db.database import Database

Task = Literal["archive", "events", "vectors"]
LEASE_MS = 300_000
FACT_FAILURES = (
    "模型超时",
    "模型输出截断",
    "模型服务异常",
    "模型计费异常",
    "工具调用格式无效",
    "事项字段无效",
    "通知事实缺少原文依据",
    "事项缓存异常",
)
logger = logging.getLogger("dlut.worker")


class FactError(Exception):
    def __init__(self, reason: str):
        if reason not in FACT_FAILURES:
            raise ValueError("无效的事项抽取失败分类")
        self.reason = reason
        super().__init__(reason)


@dataclass(frozen=True)
class Job:
    id: int
    task: Task
    key: str
    version: int
    attempts: int
    lease: str
    failure: str | None


async def enqueue(tx, task: Task, key: str, version: int, priority: int):
    await tx.execute(
        text("""
        INSERT INTO jobs(task,key,version,priority) VALUES(:task,:key,:version,:priority)
        ON CONFLICT(task,key) DO UPDATE SET version=excluded.version,priority=excluded.priority,
          available=0,attempts=0,lease=NULL,failure=NULL,extractor=0
        WHERE jobs.version<excluded.version OR (jobs.version=excluded.version AND jobs.task<>'events')
    """),
        {"task": task, "key": key, "version": version, "priority": priority},
    )


async def _claim(db: Database, task: Task, extractor: int, only: tuple[str, int] | None) -> Job | None:
    now = int(time() * 1000)
    key, version = only if only else (None, None)
    async with db.transaction() as tx:
        row = (
            (
                await tx.execute(
                    text("""
            UPDATE jobs SET lease=:lease,available=:expires,extractor=:extractor,
              failure=CASE WHEN extractor<:extractor THEN NULL ELSE failure END,
              attempts=CASE WHEN extractor<:extractor THEN 1 ELSE attempts+1 END
            WHERE id=(SELECT id FROM jobs WHERE task=:task
              AND ((extractor=:extractor AND available<=:now)
                OR (extractor<:extractor AND (lease IS NULL OR available<=:now)))
              AND (CAST(:key AS text) IS NULL OR (key=:key AND version=:version))
              ORDER BY priority DESC,id LIMIT 1 FOR UPDATE SKIP LOCKED)
            RETURNING id,task,key,version,attempts,lease,failure
        """),
                    {
                        "task": task,
                        "lease": uuid4().hex,
                        "expires": now + LEASE_MS,
                        "now": now,
                        "extractor": extractor,
                        "key": key,
                        "version": version,
                    },
                )
            )
            .mappings()
            .first()
        )
    return Job(**row) if row else None


async def _finish(db: Database, job: Job):
    lease = {"id": job.id, "lease": job.lease}
    async with db.transaction() as tx:
        if job.task == "events" and job.failure is not None:
            deferred = await tx.scalar(
                text("""
                UPDATE jobs SET lease=NULL,attempts=attempts-1 WHERE id=:id AND lease=:lease
                AND NOT EXISTS (SELECT 1 FROM consumed c WHERE c.key=jobs.key AND c.version=jobs.version)
                RETURNING id
            """),
                lease,
            )
            if deferred is not None:
                return
        await tx.execute(text("DELETE FROM jobs WHERE id=:id AND lease=:lease"), lease)


async def _retry(db: Database, job: Job, exc: Exception, extractor: int):
    failure = exc.reason if job.task == "events" and isinstance(exc, FactError) else None
    paused = failure is not None and job.attempts >= 3
    retry_at = (
        None if paused else int(time() * 1000) + min(3_600_000, 30_000 * 2 ** min(job.attempts, 7))
    )
    async with db.transaction() as tx:
        updated = await tx.scalar(
            text("""
            UPDATE jobs SET lease=NULL,available=:at,failure=:failure
            WHERE id=:id AND lease=:lease RETURNING id
        """),
            {"at": retry_at, "failure": failure, "id": job.id, "lease": job.lease},
        )
    if updated is None:
        return
    if failure:
        logger.warning(
            "%s",
            json.dumps(
                {
                    "event": "notice_extraction_failed",
                    "key": job.key,
                    "version": job.version,
                    "extractor": extractor,
                    "attempt": job.attempts,
                    "reason": failure,
                    "paused": paused,
                    "retryAt": retry_at,
                },
                ensure_ascii=False,
                separators=(",", ":"),
            ),
        )
    else:
        logger.warning("notice_job_failed task=%s key=%s attempt=%d", job.task, job.key, job.attempts)


async def drain(
    db: Database,
    task: Task,
    run: Callable[[Job], Awaitable[None]],
    *,
    extractor: int = 0,
    only: tuple[str, int] | None = None,
):
    while job := await _claim(db, task, extractor, only):
        try:
            await run(job)
        except Exception as exc:  # noqa: BLE001 - preserve the queue without logging upstream content
            await _retry(db, job, exc, extractor)
        else:
            await _finish(db, job)
        if only:
            return
