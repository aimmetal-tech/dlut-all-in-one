from typing import Literal

from fastapi import APIRouter, Request
from sqlalchemy import text, update
from sqlalchemy.dialects.postgresql import insert

from app.api.access import Admin, now_ms
from app.api.adapters import Input
from app.core.errors import ApiResponse, BusinessError, Code, ok

from .metrics import RULES, report
from .router import Toggle
from .schemas import Report

router = APIRouter(prefix="/admin/proactive", tags=["管理员 · 投递管理"])


class Review(Input):
    review: Literal["准确", "误判"]


@router.get("/metrics")
async def dashboard(
    request: Request, user: Admin, days: int = 30, rule: str = ""
) -> ApiResponse[Report]:
    if days not in (7, 30, 90) or rule not in set(RULES) | {"", "明确关注", "偏好建议"}:
        raise BusinessError(Code.INVALID)
    return ok(await report(request.app.state.db, days, rule))


@router.put("/reviews/{sample_id}")
async def review(request: Request, user: Admin, sample_id: int, body: Review) -> ApiResponse[None]:
    db = request.app.state.db
    m = db.models["evaluations"]
    async with db.transaction() as tx:
        if not await tx.scalar(
            update(m).where(m.id == sample_id).values(review=body.review).returning(m.id)
        ):
            raise BusinessError(Code.NOT_FOUND)
    return ok(None)


@router.put("/rules/{rule}")
async def set_rule(request: Request, user: Admin, rule: str, body: Toggle) -> ApiResponse[None]:
    if rule not in RULES:
        raise BusinessError(Code.RULE_CONFLICT)
    db = request.app.state.db
    m = db.models["rule_modes"]
    now = now_ms()
    values = {"enabled": int(body.enabled), "stamp": now}
    async with db.transaction() as tx:
        await tx.execute(
            insert(m)
            .values(rule=rule, **values)
            .on_conflict_do_update(index_elements=[m.rule], set_=values)
        )
        if not body.enabled:
            await tx.execute(
                text("""UPDATE agenda_queue SET state='cancelled',reason='规则观察',stamp=:now
                WHERE state='ready' AND EXISTS(SELECT 1 FROM impacts WHERE impacts."user"=agenda_queue."user"
                AND impacts.matter=agenda_queue.matter AND (detail::jsonb->>'rule')=:rule)"""),
                {"now": now, "rule": rule},
            )
    request.app.state.wake()
    return ok(None)


@router.post("/extractions/{version}/retry")
async def retry(request: Request, user: Admin, version: int) -> ApiResponse[None]:
    db = request.app.state.db
    m = db.models["jobs"]
    async with db.transaction() as tx:
        if not await tx.scalar(
            update(m)
            .where(m.task == "events", m.version == version, m.available.is_(None), m.lease.is_(None))
            .values(available=0, attempts=0, failure=None)
            .returning(m.id)
        ):
            raise BusinessError(Code.EXTRACTION_CHANGED)
    return ok(None)
