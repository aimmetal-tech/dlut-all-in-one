import asyncio
import json

import pytest

from app.modules.agent.runtime import (
    ApprovalDecision,
    AsyncAgentRuntime,
    AuthChallenge,
    AuthExpiredError,
    AuthGrant,
    AuthRegistry,
    AuthRequirement,
    HumanResponse,
    InMemoryCheckpointStore,
    InterruptKind,
    MockModel,
    Session,
    Tool,
    ToolContext,
    ToolExecutor,
    ToolRegistry,
    ToolSpec,
)
from app.modules.agent.runtime.model import text, use

AUTH = AuthRequirement("fake", "daily")
SECRET = "cookie-secret-123"


class FakeAuth:
    name = "fake"

    def __init__(self, signed_in=False):
        self.signed_in = signed_in
        self.invalidated = 0

    async def check(self, session, requirement):
        return AuthGrant("fake", subject=session.user_id, credential=SECRET) if self.signed_in else None

    async def begin(self, session, requirement):
        grant = await self.check(session, requirement)
        return grant or AuthChallenge("fake", "school_login", "需要登录", "请先登录大工")

    async def advance(self, session, requirement, action, data):
        self.signed_in = True
        return await self.begin(session, requirement)

    async def invalidate(self, session, requirement):
        self.invalidated += 1
        self.signed_in = False


class Read(Tool):
    def __init__(self, expire_once=False):
        self.calls = []
        self.expire_once = expire_once

    @property
    def spec(self):
        return ToolSpec(
            "read_things",
            "read",
            {"type": "object", "additionalProperties": False, "properties": {}},
            label="查询",
            auth=AUTH,
        )

    async def execute(self, arguments, ctx: ToolContext):
        if self.expire_once:
            self.expire_once = False
            raise AuthExpiredError
        self.calls.append(arguments)
        return {"items": ["a"], "who": ctx.auth.subject}


class Write(Tool):
    def __init__(self):
        self.calls = []

    @property
    def spec(self):
        return ToolSpec(
            "write_things",
            "write",
            {
                "type": "object",
                "additionalProperties": False,
                "required": ["place", "day"],
                "properties": {
                    "place": {"type": "string", "minLength": 1},
                    "day": {"type": "string", "format": "date"},
                },
            },
            label="提交",
            auth=AUTH,
            requires_approval=True,
            risk_level="write",
        )

    async def execute(self, arguments, ctx):
        self.calls.append((arguments, ctx.dry_run))
        return {"saved": not ctx.dry_run, **arguments}


def build(tools, script, *, signed_in=False, dry_run=False):
    auth = AuthRegistry()
    provider = FakeAuth(signed_in)
    auth.register(provider)
    registry = ToolRegistry()
    registry.register(*tools)
    model = MockModel(script)
    store = InMemoryCheckpointStore()
    runtime = AsyncAgentRuntime(model, ToolExecutor(registry, auth, dry_run=dry_run), store, "system")
    return runtime, model, store, provider


async def collect(stream):
    return [event async for event in stream]


S = Session("u1", "c1", 3)


async def test_auth_then_approval_edit_without_leaking_credentials():
    write = Write()
    runtime, model, store, _auth = build(
        [write],
        [[use("t1", "write_things", place="北京", day="2026-12-20")], [text("已提交")]],
    )
    events = await collect(runtime.run(S, "帮我报备去北京", []))
    interrupt = events[-1]["interrupt"]
    assert interrupt["kind"] == "auth" and not write.calls

    events = await collect(
        runtime.resume(S, HumanResponse(interrupt["id"], InterruptKind.AUTH, "retry"))
    )
    approval = events[-1]["interrupt"]
    assert approval["kind"] == "approval" and approval["payload"]["dryRun"] is False
    assert {f["name"] for f in approval["payload"]["fields"]} == {"place", "day"}
    assert not write.calls

    events = await collect(
        runtime.resume(
            S,
            HumanResponse(
                approval["id"],
                InterruptKind.APPROVAL,
                ApprovalDecision.EDIT,
                {"arguments": {"place": "上海", "day": "2026-12-21"}},
            ),
        )
    )
    assert events[-1]["type"] == "done" and events[-1]["answer"] == "已提交"
    assert write.calls == [({"place": "上海", "day": "2026-12-21"}, False)]
    assert await store.load("u1", "c1") is None
    blob = json.dumps(model.calls, ensure_ascii=False) + json.dumps(
        [r for r in store.rows.values()], default=str
    )
    assert SECRET not in blob


async def test_reject_returns_rejected_observation_and_never_executes():
    write = Write()
    runtime, model, _, _ = build(
        [write],
        [[use("t1", "write_things", place="北京", day="2026-12-20")], [text("已取消")]],
        signed_in=True,
    )
    events = await collect(runtime.run(S, "报备", []))
    approval = events[-1]["interrupt"]
    events = await collect(
        runtime.resume(
            S, HumanResponse(approval["id"], InterruptKind.APPROVAL, "reject", {"reason": "改主意"})
        )
    )
    assert events[-1]["type"] == "done" and not write.calls
    result = json.loads(model.calls[-1]["messages"][-1]["content"][0]["content"])
    assert result["rejected"] is True


async def test_concurrent_resume_executes_approved_tool_once():
    write = Write()
    runtime, _, _, _ = build(
        [write],
        [[use("t1", "write_things", place="北京", day="2026-12-20")], [text("已提交")]],
        signed_in=True,
    )
    events = await collect(runtime.run(S, "报备", []))
    approval = events[-1]["interrupt"]
    response = HumanResponse(approval["id"], InterruptKind.APPROVAL, "approve")
    replies = await asyncio.gather(*(collect(runtime.resume(S, response)) for _ in range(2)))
    assert {reply[-1]["type"] for reply in replies} == {"done", "error"}
    assert len(write.calls) == 1


async def test_invalid_edit_keeps_interrupt_and_bad_arguments_are_rejected():
    write = Write()
    runtime, _, store, _ = build(
        [write],
        [[use("t1", "write_things", place="北京", day="2026-12-20")], [text("ok")]],
        signed_in=True,
    )
    approval = (await collect(runtime.run(S, "x", [])))[-1]["interrupt"]
    events = await collect(
        runtime.resume(
            S,
            HumanResponse(
                approval["id"],
                InterruptKind.APPROVAL,
                "edit",
                {"arguments": {"place": "A", "day": "bad"}},
            ),
        )
    )
    assert events[-1]["type"] == "error" and not write.calls
    assert (await store.load("u1", "c1")).pending.interrupt.id == approval["id"]


async def test_schema_failure_is_observation_not_interrupt():
    write = Write()
    runtime, model, _, _ = build(
        [write],
        [[use("t1", "write_things", place="北京", day="明天")], [text("请提供日期")]],
        signed_in=True,
    )
    events = await collect(runtime.run(S, "x", []))
    assert events[-1]["type"] == "done" and not write.calls
    assert "参数校验失败" in model.calls[-1]["messages"][-1]["content"][0]["content"]


async def test_mid_flight_expiry_reauthenticates_then_completes():
    read = Read(expire_once=True)
    runtime, _, _, auth = build([read], [[use("t1", "read_things")], [text("查到了")]], signed_in=True)
    events = await collect(runtime.run(S, "查", []))
    interrupt = events[-1]["interrupt"]
    assert interrupt["kind"] == "auth" and auth.invalidated == 1
    events = await collect(
        runtime.resume(S, HumanResponse(interrupt["id"], InterruptKind.AUTH, "retry"))
    )
    assert events[-1]["type"] == "done" and len(read.calls) == 1


async def test_cancelled_login_and_stale_or_foreign_resume():
    read = Read()
    runtime, _model, _, _ = build([read], [[use("t1", "read_things")], [text("未登录")]])
    interrupt = (await collect(runtime.run(S, "查", [])))[-1]["interrupt"]
    wrong = await collect(runtime.resume(S, HumanResponse("nope", InterruptKind.AUTH, "retry")))
    assert wrong[-1]["reason"] == "mismatch"
    stale = await collect(
        runtime.resume(
            Session("u1", "c1", 9), HumanResponse(interrupt["id"], InterruptKind.AUTH, "retry")
        )
    )
    assert stale[-1]["reason"] == "expired"
    other = await collect(
        runtime.resume(
            Session("u2", "c1", 3), HumanResponse(interrupt["id"], InterruptKind.AUTH, "retry")
        )
    )
    assert other[-1]["reason"] == "expired"
    events = await collect(
        runtime.resume(S, HumanResponse(interrupt["id"], InterruptKind.AUTH, "cancel"))
    )
    assert events[-1]["type"] == "done" and not read.calls


async def test_multi_tool_batch_resumes_in_order():
    read, write = Read(), Write()
    runtime, _, _, _ = build(
        [read, write],
        [
            [use("a", "read_things"), use("b", "write_things", place="A", day="2026-12-20")],
            [text("完成")],
        ],
        signed_in=True,
        dry_run=True,
    )
    events = await collect(runtime.run(S, "x", []))
    approval = events[-1]["interrupt"]
    assert len(read.calls) == 1 and approval["payload"]["dryRun"] is True
    events = await collect(
        runtime.resume(S, HumanResponse(approval["id"], InterruptKind.APPROVAL, "approve"))
    )
    assert events[-1]["type"] == "done"
    assert len(read.calls) == 1 and write.calls == [({"place": "A", "day": "2026-12-20"}, True)]
    assert [s["tool"] for s in events[-1]["steps"]] == ["read_things", "write_things"]


@pytest.mark.parametrize("kind", ["unknown_tool"])
async def test_unknown_tool_is_observation(kind):
    runtime, _model, _, _ = build([Read()], [[use("t", "nope")], [text("无此工具")]], signed_in=True)
    events = await collect(runtime.run(S, "x", []))
    assert events[-1]["type"] == "done"
