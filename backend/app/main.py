import asyncio
import logging
import os
from contextlib import asynccontextmanager
from typing import Any

from fastapi import APIRouter, Depends, FastAPI, Request
from sqlalchemy import text
from starlette.responses import JSONResponse

from app.api.access import origin
from app.core.errors import HTTP_CODES, ApiResponse, BusinessError, Code, register_handlers
from app.db.database import Database
from app.integrations.runtime import Runtime
from app.modules.agent import router as agent
from app.modules.campus import router as campus
from app.modules.doors import router as doors
from app.modules.notices import router as notices
from app.modules.proactive import admin
from app.modules.proactive import router as proactive
from app.modules.qq import router as qq
from app.modules.school import router as school
from app.modules.site import router as site
from app.modules.site.service import Accounts

logger = logging.getLogger("dlut")


@asynccontextmanager
async def lifespan(app: FastAPI):
    db = Database(app.state.url)
    app.state.db = db
    try:
        await db.open()
        app.state.accounts = Accounts(db)
        tasks: set[asyncio.Task] = set()

        async def notify():
            try:
                async with db.transaction() as tx:
                    await tx.execute(text("NOTIFY dlut_recheck"))
            except Exception:  # noqa: BLE001 - unavailable is handled without disclosing upstream data
                logger.warning("worker_notification_failed")

        def wake():
            if not tasks:
                task = asyncio.create_task(notify())
                tasks.add(task)
                task.add_done_callback(tasks.discard)

        runtime = Runtime(app.state.url or os.environ["DATABASE_URL"], wake)
        app.state.runtime = runtime
        app.state.wake = wake
        try:
            await asyncio.wait_for(runtime.call("ping"), 15)
            yield
        finally:
            await runtime.close()
            if tasks:
                await asyncio.gather(*tasks)
    finally:
        await db.close()


def create_app(url: str | None = None) -> FastAPI:
    app = FastAPI(
        title="大工工具箱",
        version="1.0.0",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        redirect_slashes=False,
        lifespan=lifespan,
    )
    app.state.url = url
    register_handlers(app)

    @app.middleware("http")
    async def protect(request: Request, next_handler):
        try:
            if (
                request.url.path.startswith("/api/v1/")
                and request.method in {"POST", "PUT", "PATCH", "DELETE"}
                and (
                    request.headers.get("content-length", "0") != "0"
                    or "transfer-encoding" in request.headers
                )
                and request.headers.get("content-type", "").partition(";")[0].strip().lower()
                != "application/json"
            ):
                response = BusinessError(Code.MEDIA).response()
            else:
                response = await next_handler(request)
        except Exception as exc:  # noqa: BLE001 - public API exception boundary
            # External responses, request bodies and SQL parameters must never appear in logs.
            logger.error("request_failed kind=%s", type(exc).__name__)
            response = BusinessError(Code.INTERNAL).response()
        response.headers["cache-control"] = "private, no-store"
        response.headers["cross-origin-resource-policy"] = "same-origin"
        response.headers["x-content-type-options"] = "nosniff"
        return response

    @app.get("/api/health", include_in_schema=False)
    async def health(request: Request):
        try:
            valid = (
                request.app.state.runtime.process.poll() is None and await request.app.state.db.ready()
            )
        except Exception:  # noqa: BLE001 - unavailable is handled without disclosing upstream data
            valid = False
        return JSONResponse({"ok": valid}, status_code=200 if valid else 503)

    api = APIRouter(
        prefix="/api/v1",
        dependencies=[Depends(origin)],
        responses={
            status: {"model": ApiResponse[Any], "description": code.value.message}
            for status, code in HTTP_CODES.items()
        },
    )
    api.include_router(site.router)
    api.include_router(site.admin)
    for module in (school, campus, doors, notices, agent, proactive, admin):
        api.include_router(module.router)
    app.include_router(api)
    app.include_router(qq.router)
    return app


app = create_app()
