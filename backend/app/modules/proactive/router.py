from datetime import date
from typing import Literal

from fastapi import APIRouter, Request
from pydantic import Field, model_validator
from sqlalchemy import delete, text
from sqlalchemy.dialects.postgresql import insert

from app.api.access import CurrentUser, now_ms
from app.api.adapters import Input
from app.core.errors import ApiResponse, BusinessError, Code, ok

from . import actions, schemas
from . import inbox as mailbox
from . import learning as signals
from . import service as svc

router = APIRouter(prefix="/proactive", tags=["主动助手"])


class Toggle(Input):
    enabled: bool


class Binding(Input):
    qq: str = Field(pattern=r"^[1-9][0-9]{4,11}$")


class Preferences(Input):
    level: str = Field(max_length=200)
    major: str = Field(max_length=200)
    preferences: str = Field(max_length=200)
    campus: str = Field(default="", max_length=200)


class Policy(Input):
    include: list[str] = Field(default_factory=list)
    exclude: list[str] = Field(default_factory=list)
    digests: list[str] = Field(default=["09:00", "18:00"], min_length=1, max_length=6)
    hours: list[int] = Field(default=[24], max_length=8)
    urgent: bool = False
    qq: bool = True
    instant: bool = False
    eligibleOnly: bool = False

    @model_validator(mode="after")
    def check_policy(self):
        import re

        if (
            set(self.include) & set(self.exclude)
            or any(not t.strip() or len(t) > 200 for t in self.include + self.exclude)
            or any(not 0 < h <= 720 for h in self.hours)
            or any(not re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", t) for t in self.digests)
        ):
            raise ValueError("关注条件无效")
        return self


class Interest(Input):
    text: str = Field(min_length=2, max_length=200)
    once: bool
    until: str = Field(default="", pattern=r"^([0-9]{4}-[0-9]{2}-[0-9]{2})?$")
    policy: Policy = Field(default_factory=Policy)

    def to_record(self):
        try:
            if self.until:
                date.fromisoformat(self.until)
        except ValueError:
            raise BusinessError(Code.INVALID) from None
        if (self.until and self.until < svc.today()) or len(self.text.strip()) < 2:
            raise BusinessError(Code.INVALID)
        return dict(text=self.text.strip(), once=self.once, until=self.until, **self.policy.model_dump())


class Signal(Input):
    topic: str = Field(max_length=40)


class Suggestion(Signal):
    accept: bool


class Outcome(Input):
    version: int = Field(ge=1, le=9007199254740991)
    operation: Literal["已处理", "已读", "不相关", "稍后", "会参加", "取消参加", "关闭此类"]
    target: str = ""


class Confirmation(Input):
    confirm: Literal[True]


@router.get("/unread")
async def unread(request: Request, user: CurrentUser) -> ApiResponse[schemas.QueueCount]:
    async with request.app.state.db.sessions() as tx:
        count = await tx.scalar(
            text("""SELECT count(*) FROM impacts i JOIN matters m
            ON m.id=i.matter AND m.version=i.version WHERE i."user"=:uid AND i.state='open'
            AND m.state='open' AND (m.ends IS NULL OR m.ends>:now)
            AND ((i.seen IS NULL AND i.snooze IS NULL) OR i.snooze<=:now)"""),
            {"uid": user.id, "now": now_ms()},
        )
    return ok({"unread": count})


@router.get("/inbox")
async def inbox(request: Request, user: CurrentUser) -> ApiResponse[schemas.Inbox]:
    db = request.app.state.db
    return ok(await mailbox.read(db, user.id))


@router.get("/history")
async def history(request: Request, user: CurrentUser) -> ApiResponse[list[schemas.History]]:
    return ok(await mailbox.history(request.app.state.db, user.id))


@router.get("/bindings/qq")
async def binding(request: Request, user: CurrentUser) -> ApiResponse[schemas.BindingSettings]:
    return ok(await svc.binding(request.app.state.db, user.id))


@router.post("/bindings/qq", status_code=201)
async def bind(
    request: Request, user: CurrentUser, body: Binding
) -> ApiResponse[schemas.BindingSettings]:
    await svc.bind(request.app.state.db, user.id, body.qq)
    request.app.state.wake()
    return await binding(request, user)


@router.patch("/bindings/qq")
async def toggle(
    request: Request, user: CurrentUser, body: Toggle
) -> ApiResponse[schemas.BindingSettings]:
    await svc.update_binding(request.app.state.db, user.id, body.enabled)
    request.app.state.wake()
    return await binding(request, user)


@router.delete("/bindings/qq")
async def unlink(request: Request, user: CurrentUser) -> ApiResponse[schemas.BindingSettings]:
    await svc.update_binding(request.app.state.db, user.id, None)
    return await binding(request, user)


@router.get("/preferences")
async def preferences(request: Request, user: CurrentUser) -> ApiResponse[schemas.Profile]:
    return ok(await svc.preferences(request.app.state.db, user.id))


@router.put("/preferences")
async def save_preferences(request: Request, user: CurrentUser, body: Preferences) -> ApiResponse[None]:
    db = request.app.state.db
    m = db.models["profiles"]
    values = {k: v.strip() for k, v in body.model_dump().items()}
    async with db.transaction() as tx:
        await tx.execute(
            insert(m)
            .values(user=user.id, **values)
            .on_conflict_do_update(index_elements=[m.user], set_={**values, "revision": m.revision + 1})
        )
    request.app.state.wake()
    return ok(None)


@router.put("/preferences/learning")
async def learning(request: Request, user: CurrentUser, body: Toggle) -> ApiResponse[None]:
    await signals.toggle(request.app.state.db, user.id, body.enabled)
    request.app.state.wake()
    return ok(None)


@router.put("/preferences/school")
async def school(request: Request, user: CurrentUser, body: Toggle) -> ApiResponse[None]:
    await actions.consent(request.app.state.db, user.id, body.enabled)
    request.app.state.wake()
    return ok(None)


@router.delete("/muted/{category}")
async def unmute(request: Request, user: CurrentUser, category: str) -> ApiResponse[None]:
    db = request.app.state.db
    m = db.models["muted"]
    async with db.transaction() as tx:
        await tx.execute(delete(m).where(m.user == user.id, m.category == category))
    request.app.state.wake()
    return ok(None)


@router.delete("/memory")
async def clear(request: Request, user: CurrentUser, body: Confirmation) -> ApiResponse[None]:
    await actions.clear(request.app.state.db, user.id)
    request.app.state.wake()
    return ok(None)


@router.post("/signals")
async def signal(request: Request, user: CurrentUser, body: Signal) -> ApiResponse[None]:
    async with request.app.state.db.transaction() as tx:
        await signals.record(tx, user.id, body.topic, "搜索")
    return ok(None)


@router.get("/suggestions")
async def suggestions(request: Request, user: CurrentUser) -> ApiResponse[list[schemas.SuggestionItem]]:
    return ok(await signals.suggestions(request.app.state.db, user.id))


@router.post("/suggestions/responses")
async def respond(request: Request, user: CurrentUser, body: Suggestion) -> ApiResponse[None]:
    await actions.suggestion(request.app.state.db, user.id, body.topic, body.accept)
    request.app.state.wake()
    return ok(None)


@router.get("/follows")
async def follows(request: Request, user: CurrentUser) -> ApiResponse[list[schemas.Follow]]:
    return ok(await svc.follows(request.app.state.db, user.id))


@router.post("/follows", status_code=201)
async def add(request: Request, user: CurrentUser, body: Interest) -> ApiResponse[None]:
    await actions.edit(request.app.state.db, user.id, "", body.to_record())
    request.app.state.wake()
    return ok(None)


@router.put("/follows/{follow_id}")
async def edit(request: Request, user: CurrentUser, follow_id: str, body: Interest) -> ApiResponse[None]:
    await actions.edit(request.app.state.db, user.id, follow_id, body.to_record())
    request.app.state.wake()
    return ok(None)


@router.patch("/follows/{follow_id}")
async def pause(request: Request, user: CurrentUser, follow_id: str, body: Toggle) -> ApiResponse[None]:
    await actions.pause(request.app.state.db, user.id, follow_id, body.enabled)
    request.app.state.wake()
    return ok(None)


@router.delete("/follows/{follow_id}")
async def remove(request: Request, user: CurrentUser, follow_id: str) -> ApiResponse[None]:
    await actions.edit(request.app.state.db, user.id, follow_id, None)
    request.app.state.wake()
    return ok(None)


@router.post("/inbox/{matter_id}/outcomes")
async def outcome(
    request: Request, user: CurrentUser, matter_id: str, body: Outcome
) -> ApiResponse[None]:
    await actions.outcome(request.app.state.db, user.id, matter_id, **body.model_dump())
    if body.operation != "已读":
        request.app.state.wake()
    return ok(None)
