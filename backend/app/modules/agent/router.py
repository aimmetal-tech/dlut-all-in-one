import json
import os
import re
from typing import Annotated, Literal

from fastapi import APIRouter, Path, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import delete, select, text
from sqlalchemy.dialects.postgresql import insert
from starlette.responses import StreamingResponse

from app.api.access import CurrentUser
from app.api.models import Input, Payload
from app.core.errors import ApiResponse, BusinessError, Code, ok
from app.modules.agent import service
from app.modules.agent.runtime import PostgresCheckpointStore
from app.modules.agent.tools import ChatTurn

router = APIRouter(prefix="/agent", tags=["智能助手"])
ConversationId = Annotated[str, Path(pattern=r"^(default|[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12})$")]
LEGACY = re.compile(r"/api/notices/([\w-]+)/([0-9]+)\?file=([a-zA-Z0-9_-]+)")


class Revision(Input):
    revision: int = Field(ge=0, le=9007199254740991)


class Question(Revision):
    question: str = Field(min_length=1, max_length=1000)
    retry: bool = False


class Resume(Revision):
    interrupt_id: str = Field(min_length=1, max_length=64, alias="interruptId")
    kind: Literal["auth", "approval"]
    action: Literal["approve", "edit", "reject", "retry", "cancel"]
    data: dict = Field(default_factory=dict)


class Summary(BaseModel):
    id: str
    title: str
    revision: int
    updatedAt: int


class Capabilities(BaseModel):
    available: bool


class CitationAnchor(BaseModel):
    offset: int = Field(ge=0, description="最终回答中的 UTF-16 偏移")
    numbers: list[int]


class SavedTurn(BaseModel, extra="allow"):
    question: str
    answer: str
    sources: list[dict]
    citationAnchors: list[CitationAnchor] | None = None


class ConversationHistory(BaseModel):
    revision: int
    turns: list[SavedTurn]
    pendingInterrupt: dict | None = None


class Event(BaseModel, extra="allow"):
    type: Literal["status", "step", "delta", "done", "error", "conflict", "interrupt"]
    citationAnchors: list[CitationAnchor] | None = None


def links(turn):
    # Old JSONB remains readable on rollback. Only translate validated local attachment references.
    for reference in turn.get("sources", []):
        for f in reference.get("files", []):
            if match := LEGACY.fullmatch(f["href"]):
                source, key, file = match.groups()
                f["href"] = f"/api/v1/notices/{source}/{key}/attachments/{file}"
    return turn


@router.get("/capabilities")
async def capabilities(user: CurrentUser) -> ApiResponse[Capabilities]:
    return ok(
        Capabilities(
            available=bool(
                os.getenv("LLM_API_KEY", "").strip() and os.getenv("LLM_BASE_URL", "").strip()
            )
        )
    )


@router.get("/conversations")
async def conversations(request: Request, user: CurrentUser) -> ApiResponse[list[Summary]]:
    async with request.app.state.db.sessions() as tx:
        rows = (
            await tx.execute(
                text("""
            SELECT c.id, c.revision, first_turn.title,
            floor(extract(epoch FROM c.updated_at)*1000)::bigint AS "updatedAt"
            FROM conversations c CROSS JOIN LATERAL (
            SELECT left(trim(content->>'question'),48) AS title FROM turns
            WHERE user_id=c.user_id AND conversation_id=c.id ORDER BY position LIMIT 1
            ) first_turn WHERE c.user_id=:uid ORDER BY c.updated_at DESC,c.id
        """),
                {"uid": user.id},
            )
        ).mappings()
        return ok([Summary.model_validate(row) for row in rows])


@router.get(
    "/conversations/{conversation_id}",
    response_model=ApiResponse[ConversationHistory],
    response_model_exclude_unset=True,
)
async def history(request: Request, user: CurrentUser, conversation_id: ConversationId) -> Payload:
    async with request.app.state.db.sessions() as tx:
        rows = (
            await tx.execute(
                text("""
            SELECT c.revision,t.content FROM conversations c LEFT JOIN turns t
            ON t.user_id=c.user_id AND t.conversation_id=c.id
            WHERE c.user_id=:uid AND c.id=:id ORDER BY t.position
        """),
                {"uid": user.id, "id": conversation_id},
            )
        ).all()
        revision = rows[0].revision if rows else 0
        data = {"revision": revision, "turns": [links(r.content) for r in rows if r.content]}
    if pending := await service.pending_interrupt(
        request.app.state.db, user.id, conversation_id, revision
    ):
        data["pendingInterrupt"] = pending
    return ok(data)


@router.delete("/conversations/{conversation_id}")
async def clear(
    request: Request, user: CurrentUser, conversation_id: ConversationId, body: Revision
) -> Payload:
    db = request.app.state.db
    c, t = db.models["conversations"], db.models["turns"]
    channel = "web:" + conversation_id
    async with db.transaction() as tx:
        await tx.execute(
            insert(c).values(user_id=user.id, id=conversation_id, revision=0).on_conflict_do_nothing()
        )
        row = await tx.scalar(
            select(c).where(c.user_id == user.id, c.id == conversation_id).with_for_update()
        )
        if not row or row.revision != body.revision:
            raise BusinessError(Code.CONVERSATION_CONFLICT)
        await tx.execute(delete(t).where(t.user_id == user.id, t.conversation_id == conversation_id))
        await tx.execute(
            text("DELETE FROM agent_checkpoints WHERE user_id=:u AND conversation_id=:c"),
            {"u": user.id, "c": conversation_id},
        )
        for table in ("proposals", "commands"):
            m = db.models[table]
            condition = (
                m.channel == channel if table == "proposals" else m.token.startswith(channel + ":")
            )
            await tx.execute(delete(m).where(m.user == user.id, condition))
        row.revision += 1
        await tx.execute(
            text("UPDATE conversations SET updated_at=clock_timestamp() WHERE user_id=:uid AND id=:id"),
            {"uid": user.id, "id": conversation_id},
        )
    return ok({"revision": row.revision, "turns": []})


def encode_event(event):
    kind = event["type"]
    if kind == "error":
        code = {
            "timeout": Code.CHAT_TIMEOUT,
            "inactive": Code.SITE_EXPIRED,
        }.get(event.get("reason"), Code.CHAT_FAILED)
        answer = BusinessError(code, message=event.get("text"), data={"type": "error"}).body
    elif kind == "conflict":
        answer = BusinessError(Code.CONVERSATION_CONFLICT, data={"type": "conflict"}).body
    else:
        answer = ok(links(event))
    return (answer.model_dump_json() + "\n").encode()


async def ndjson(raw):
    pending = b""
    try:
        async for chunk in raw:
            lines = (pending + chunk).split(b"\n")
            pending = lines.pop()
            for line in lines:
                event = json.loads(line)
                yield encode_event(event)
                if event["type"] in {"done", "error", "conflict"}:
                    return
    except (ValueError, KeyError, BusinessError):
        pass
    finally:
        await raw.aclose()
    yield encode_event({"type": "error"})


@router.post(
    "/conversations/{conversation_id}/turns",
    response_model=None,
    response_class=Response,
    responses={
        200: {
            "content": {
                "application/x-ndjson": {
                    "schema": {"type": "string"},
                    "x-item-schema": ApiResponse[Event].model_json_schema(),
                }
            },
            "description": "每行一个 ApiResponse，data.type 表示进度、步骤、正文或终止事件。",
        }
    },
)
async def ask(request: Request, user: CurrentUser, conversation_id: ConversationId, body: Question):
    if not body.question.strip():
        raise BusinessError(Code.INVALID)
    db = request.app.state.db
    if await service.pending_interrupt(db, user.id, conversation_id):
        raise BusinessError(Code.AGENT_INTERRUPTED)
    model = service.provider(request)
    turns = service.Turns(db)
    prepared = await turns.prepare(user.id, conversation_id, body.revision, body.retry)
    question = body.question.strip()
    if prepared is None or body.retry and (not prepared.last or prepared.last["question"] != question):
        raise BusinessError(Code.CONVERSATION_CONFLICT)
    if model is None:
        raise BusinessError(Code.MODEL_DISABLED)
    session = service.session_of(user.id, conversation_id, body.revision)
    turn = ChatTurn(request, session, question, prepared.history, body.retry)
    trace = service.observe(request, session, prepared, question, body.retry)
    if (
        body.retry
        and prepared.last
        and any(
            step.get("tool") == "manage_follow" and not step.get("failed")
            for step in prepared.last.get("steps", [])
        )
    ):
        events = service.repeat(prepared.last)
    else:
        events = service.run_turn(request, model, turn, trace)
    return StreamingResponse(
        service.stream_turn(request, user.id, conversation_id, body.revision, events, trace),
        media_type="application/x-ndjson",
        headers={"X-Accel-Buffering": "no"},
    )


@router.post(
    "/conversations/{conversation_id}/resume",
    response_model=None,
    response_class=Response,
    responses={
        200: {
            "content": {
                "application/x-ndjson": {
                    "schema": {"type": "string"},
                    "x-item-schema": ApiResponse[Event].model_json_schema(),
                }
            },
            "description": "处理待确认操作后继续本轮回答，格式同 turns。",
        }
    },
)
async def resume(request: Request, user: CurrentUser, conversation_id: ConversationId, body: Resume):
    model = service.provider(request)
    if not model:
        raise BusinessError(Code.MODEL_DISABLED)
    db = request.app.state.db
    store = PostgresCheckpointStore(db)
    saved = await store.load(user.id, conversation_id)
    if saved is None or saved.pending is None or saved.revision != body.revision:
        raise BusinessError(Code.INTERRUPT_EXPIRED)
    prepared = await service.Turns(db).prepare(user.id, conversation_id, body.revision, saved.retry)
    if prepared is None:
        raise BusinessError(Code.CONVERSATION_CONFLICT)
    session = service.session_of(user.id, conversation_id, body.revision)
    turn = ChatTurn(request, session, saved.question, prepared.history, saved.retry, saved)
    try:
        await turn.guard(saved)
    except BusinessError as exc:
        if exc.code is Code.SCHOOL_EXPIRED and saved.pending.interrupt.id == body.interrupt_id:
            async with db.transaction() as tx:
                await tx.execute(
                    text("""
                    DELETE FROM agent_checkpoints WHERE user_id=:u AND conversation_id=:c
                      AND revision=:r AND interrupt_id=:i AND NOT(state ? 'claimed')
                """),
                    {"u": user.id, "c": conversation_id, "r": body.revision, "i": body.interrupt_id},
                )
        raise
    trace = service.observe(request, session, prepared, saved.question, saved.retry)
    if trace:
        trace.private = True
    runtime = service.build_runtime(request, model, turn, trace)
    events = runtime.resume(session, service.human(body))
    return StreamingResponse(
        service.stream_turn(request, user.id, conversation_id, body.revision, events, trace),
        media_type="application/x-ndjson",
        headers={"X-Accel-Buffering": "no"},
    )
