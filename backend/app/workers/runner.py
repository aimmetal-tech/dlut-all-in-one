import asyncio
import logging
import os
from pathlib import Path
from time import time

import asyncpg  # type: ignore[import-untyped]

from app.integrations.runtime import Runtime

logger = logging.getLogger("dlut.worker")
HEARTBEAT = Path(os.getenv("DLUT_HEARTBEAT", "/tmp/dlut-worker"))
RELEASE_GATE = os.getenv("DLUT_WORKER_RELEASE_GATE")


async def main():
    url = os.environ["DATABASE_URL"]
    wake = asyncio.Event()
    listener = await asyncpg.connect(url)
    runtime = Runtime(url, wake.set, worker=True)
    try:
        # Use the two-int lock space. The ledger needs the single bigint 12092161 in its own transactions.
        if not await listener.fetchval("SELECT pg_try_advisory_lock(12092161, 1)"):
            raise RuntimeError("已有后台调度器在运行。")
        await listener.add_listener("dlut_recheck", lambda *_: wake.set())
        await runtime.call("ping")

        async def run(op):
            try:
                await runtime.call(op)
            except Exception as exc:  # noqa: BLE001 - preserve independent job loops
                logger.error("job_failed task=%s kind=%s", op, type(exc).__name__)

        async def heartbeat():
            if listener.is_closed() or runtime.process.poll() is not None:
                raise RuntimeError("后台连接中断。")
            await listener.execute("SELECT 1")
            if os.getenv("DLUT_HEARTBEAT"):
                HEARTBEAT.write_text(str(int(time())))

        if RELEASE_GATE:
            marker = Path(RELEASE_GATE)
            while not marker.is_file():
                await heartbeat()
                await asyncio.sleep(2)

        async def schedule():
            while True:
                await heartbeat()
                await run("drain")
                await asyncio.sleep(60)

        async def sync():
            while True:
                await run("sync")
                await asyncio.sleep(300)

        async def recheck():
            while True:
                await wake.wait()
                wake.clear()
                await run("analyze")

        async with asyncio.TaskGroup() as group:
            group.create_task(schedule())
            group.create_task(sync())
            group.create_task(recheck())
    finally:
        await listener.close()
        await runtime.close()


if __name__ == "__main__":
    asyncio.run(main())
