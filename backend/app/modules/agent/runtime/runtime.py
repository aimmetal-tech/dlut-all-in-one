from __future__ import annotations

import json
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass, replace
from typing import Any

from ..native_citations import Document
from .approval import ApprovalDecision
from .auth import AuthChallenge
from .checkpoint import CheckpointStore
from .executor import Outcome, ToolExecutor, auth_interrupt
from .model import Model, ModelBudgetError, ModelError
from .tool import validate_arguments
from .types import (
    Checkpoint,
    HumanResponse,
    InterruptKind,
    Pending,
    Session,
    ToolCall,
    ToolResult,
)

Event = dict[str, Any]


@dataclass(frozen=True)
class Repair:
    reason: str
    instruction: str
    keys: tuple[str, ...] = ()


@dataclass(frozen=True)
class RuntimeHooks:
    before_model_call: Callable[[Checkpoint], Awaitable[None]] | None = None
    after_round: Callable[[Checkpoint], Awaitable[str | None]] | None = None
    validate_final: (
        Callable[[Checkpoint, str, int, list[dict] | None, list[Document]], Awaitable[Event | Repair]]
        | None
    ) = None
    before_checkpoint: Callable[[Checkpoint], None] | None = None
    before_tool_call: Callable[[str], None] | None = None
    documents: Callable[[], Awaitable[list[Document]]] | None = None


class AsyncAgentRuntime:
    """ReAct loop with two human interrupts (auth, approval) persisted as checkpoints.

    The runtime never stores the finished turn; it yields a ``done`` event and the caller
    persists it. The checkpoint exists only while a human decision is pending.
    """

    def __init__(
        self,
        model: Model,
        executor: ToolExecutor,
        store: CheckpointStore,
        system: str = "",
        max_rounds: int = 6,
        hooks: RuntimeHooks | None = None,
    ):
        self.model, self.executor, self.store = model, executor, store
        self.system, self.max_rounds = system, max_rounds
        self.hooks = hooks or RuntimeHooks()
        self.memo: dict[tuple[str, str], ToolResult] = {}

    async def run(
        self,
        session: Session,
        question: str,
        history: list[dict[str, Any]],
        *,
        retry: bool = False,
        system: str | None = None,
        starting_round: int = 0,
    ) -> AsyncIterator[Event]:
        self.memo.clear()
        messages = [*history, {"role": "user", "content": [{"type": "text", "text": question}]}]
        cp = Checkpoint(
            session.user_id,
            session.conversation_id,
            session.revision,
            question,
            retry,
            messages,
            round=starting_round,
        )
        async for event in self._loop(cp, system):
            yield event

    async def resume(
        self, session: Session, response: HumanResponse, *, system: str | None = None
    ) -> AsyncIterator[Event]:
        self.memo.clear()
        cp = await self.store.load(session.user_id, session.conversation_id)
        if cp is None or cp.pending is None or cp.revision != session.revision:
            yield {"type": "error", "reason": "expired"}
            return
        pending = cp.pending
        if response.interrupt_id != pending.interrupt.id or response.kind != pending.interrupt.kind:
            yield {"type": "error", "reason": "mismatch"}
            return
        call = pending.calls[pending.next_index]
        if response.kind is InterruptKind.APPROVAL:
            if response.action == ApprovalDecision.EDIT:
                args = response.data.get("arguments")
                tool = self.executor.registry.get(call.name)
                if (
                    not isinstance(args, dict)
                    or tool is None
                    or validate_arguments(tool.spec.input_schema, args)
                ):
                    yield {"type": "error", "reason": "invalid", "text": "请提供有效的修改内容。"}
                    return
                call = ToolCall(call.id, call.name, args)
                pending.calls[pending.next_index] = call
            elif response.action not in (ApprovalDecision.APPROVE, ApprovalDecision.REJECT):
                yield {"type": "error", "reason": "invalid", "text": "请选择有效的确认操作。"}
                return
        elif response.action not in ("retry", "cancel"):
            yield {"type": "error", "reason": "invalid", "text": "请选择有效的登录操作。"}
            return
        if not await self.store.claim(cp):
            yield {"type": "error", "reason": "expired"}
            return
        if pending.interrupt.kind is InterruptKind.AUTH:
            outcome = await self._auth(cp, session, pending, call, response)
        else:
            outcome = await self._approval(session, call, response)
        async for event in self._record(cp, pending, call, outcome):
            yield event
        if outcome.interrupt:
            return
        async for event in self._drain_then_loop(cp, pending, system):
            yield event

    async def _auth(self, cp, session, pending, call, response) -> Outcome:
        tool = self.executor.registry.get(call.name)
        if response.action == "cancel" or tool is None or tool.spec.auth is None:
            return Outcome(
                result=ToolResult(call.id, call.name, False, error="用户取消了登录。", rejected=True)
            )
        provider = self.executor.auth.get(tool.spec.auth.provider)
        if provider is None:
            return Outcome(result=ToolResult(call.id, call.name, False, error="认证提供方未注册"))
        advanced = await provider.advance(session, tool.spec.auth, response.action, response.data)
        if isinstance(advanced, AuthChallenge):
            return Outcome(interrupt=auth_interrupt(call, advanced))
        return await self.executor.execute(call, session, grant=advanced)

    async def _approval(self, session, call, response) -> Outcome:
        if response.action == ApprovalDecision.REJECT:
            reason = str(response.data.get("reason") or "用户取消了操作")
            return Outcome(
                result=ToolResult(
                    call.id, call.name, False, error=f"操作已被用户拒绝：{reason}", rejected=True
                )
            )
        return await self.executor.execute(call, session, approved=True)

    async def _record(self, cp: Checkpoint, pending: Pending, call: ToolCall, outcome: Outcome):
        if outcome.interrupt:
            pending.interrupt = outcome.interrupt
            if self.hooks.before_checkpoint:
                self.hooks.before_checkpoint(cp)
            await self.store.save(cp)
            yield {"type": "interrupt", "interrupt": outcome.interrupt.to_dict()}
            return
        result = outcome.result
        assert result is not None
        pending.results.append(result)
        pending.next_index += 1
        cp.steps.append(self._step(result))
        yield {"type": "step", "step": cp.steps[-1]}

    def _step(self, result: ToolResult) -> dict[str, Any]:
        step: dict[str, Any] = {"tool": result.tool_name, "ms": result.ms}
        if result.count is not None:
            step["count"] = result.count
        if not result.ok:
            step["failed"] = True
        return step

    async def _drain_then_loop(self, cp: Checkpoint, pending: Pending, system):
        session = Session(cp.user_id, cp.conversation_id, cp.revision)
        while pending.next_index < len(pending.calls):
            call = pending.calls[pending.next_index]
            yield {"type": "status", "text": "正在" + self.executor.registry.label(call.name) + "…"}
            outcome = await self._execute(call, session, only=len(pending.calls) == 1)
            async for event in self._record(cp, pending, call, outcome):
                yield event
            if outcome.interrupt:
                return
            if outcome.result and outcome.result.direct_answer:
                await self.store.delete(cp.user_id, cp.conversation_id)
                async for event in self._deliver(cp, outcome.result.direct_answer):
                    yield event
                return
        cp.messages.append({"role": "assistant", "content": pending.assistant})
        await self._observations(cp, pending)
        cp.pending = None
        await self.store.delete(cp.user_id, cp.conversation_id)
        async for event in self._loop(cp, system):
            yield event

    async def _loop(self, cp: Checkpoint, system: str | None) -> AsyncIterator[Event]:
        prompt = system if system is not None else self.system
        repair = None
        try:
            while cp.round < self.max_rounds:
                forced = cp.round == self.max_rounds - 1
                cp.round += 1
                yield {"type": "status", "text": "正在理解问题…" if cp.round == 1 else "正在整理回答…"}
                if self.hooks.before_model_call:
                    await self.hooks.before_model_call(cp)
                tools = [] if forced else self.executor.registry.anthropic()
                if repair:
                    tools = [spec for spec in tools if repair.keys and spec["name"] == "read_notice"]
                documents = await self.hooks.documents() if self.hooks.documents else []
                messages = cp.messages
                if documents:
                    last = messages[-1]
                    messages = [
                        *messages[:-1],
                        {**last, "content": [*last["content"], *(doc.block() for doc in documents)]},
                    ]
                blocks = await self.model.complete(prompt, messages, tools)
                calls = [
                    ToolCall(b["id"], b["name"], b["input"] or {})
                    for b in blocks
                    if b["type"] == "tool_use"
                ]
                if not calls:
                    answer = "".join(b["text"] for b in blocks if b["type"] == "text").strip()
                    if not answer:
                        raise ModelError("模型没有完成回答")
                    checked = await self._validate(
                        cp, answer, self.max_rounds - cp.round, blocks, documents
                    )
                    if isinstance(checked, Repair):
                        repair = checked
                        cp.messages.extend(
                            [
                                {"role": "assistant", "content": [{"type": "text", "text": answer}]},
                                {
                                    "role": "user",
                                    "content": [{"type": "text", "text": repair.instruction}],
                                },
                            ]
                        )
                        yield {"type": "repair", "reason": repair.reason}
                        continue
                    async for event in self._emit(cp, checked):
                        yield event
                    return
                if forced or len(calls) > 8:
                    raise ModelBudgetError("工具调用超出预算")
                if repair:
                    call = calls[0]
                    keys = call.arguments.get("keys")
                    if (
                        len(calls) != 1
                        or call.name != "read_notice"
                        or not isinstance(keys, list)
                        or not keys
                        or any(key not in repair.keys for key in keys)
                    ):
                        raise ModelError("补查工具调用超出范围")
                    repair = replace(repair, keys=())
                # Text emitted before tool calls is an unverified preamble and is not delivered.
                assistant = [b for b in blocks if b["type"] == "tool_use"]
                pending = Pending(assistant, calls, 0, [], None)  # type: ignore[arg-type]
                cp.pending = pending
                session = Session(cp.user_id, cp.conversation_id, cp.revision)
                while pending.next_index < len(calls):
                    call = calls[pending.next_index]
                    yield {
                        "type": "status",
                        "text": "正在" + self.executor.registry.label(call.name) + "…",
                    }
                    outcome = await self._execute(call, session, only=len(calls) == 1)
                    if outcome.interrupt:
                        pending.interrupt = outcome.interrupt
                        if self.hooks.before_checkpoint:
                            self.hooks.before_checkpoint(cp)
                        await self.store.save(cp)
                        yield {"type": "interrupt", "interrupt": outcome.interrupt.to_dict()}
                        return
                    assert outcome.result is not None
                    pending.results.append(outcome.result)
                    pending.next_index += 1
                    cp.steps.append(self._step(outcome.result))
                    yield {"type": "step", "step": cp.steps[-1]}
                    if outcome.result.direct_answer:
                        async for event in self._deliver(cp, outcome.result.direct_answer):
                            yield event
                            if event["type"] == "done":
                                return
                cp.messages.append({"role": "assistant", "content": assistant})
                await self._observations(cp, pending)
                cp.pending = None
            raise ModelBudgetError("推理步数超出预算")
        except ModelError as exc:
            yield {"type": "error", "reason": "model", "cause": exc}

    async def _deliver(self, cp: Checkpoint, answer: str):
        detail = await self._validate(cp, answer, 0)
        assert not isinstance(detail, Repair)
        async for event in self._emit(cp, detail):
            yield event

    async def _validate(
        self,
        cp: Checkpoint,
        answer: str,
        remaining: int,
        blocks: list[dict] | None = None,
        documents: list[Document] | None = None,
    ) -> Event | Repair:
        if self.hooks.validate_final:
            return await self.hooks.validate_final(cp, answer, remaining, blocks, documents or [])
        return {"answer": answer}

    async def _emit(self, cp: Checkpoint, detail: Event):
        yield {"type": "delta", "text": detail["answer"]}
        yield {
            **detail,
            "type": "done",
            "steps": cp.steps,
            "question": cp.question,
            "retry": cp.retry,
        }

    async def _observations(self, cp: Checkpoint, pending: Pending):
        content = [result.block() for result in pending.results]
        if self.hooks.after_round and (hint := await self.hooks.after_round(cp)):
            content.append({"type": "text", "text": hint})
        cp.messages.append({"role": "user", "content": content})

    async def _execute(self, call: ToolCall, session: Session, *, only: bool) -> Outcome:
        if self.hooks.before_tool_call:
            self.hooks.before_tool_call(call.name)
        tool = self.executor.registry.get(call.name)
        if (
            tool is None
            or tool.spec.risk_level == "write"
            or call.name in {"manage_follow", "read_notice"}
        ):
            self.memo.clear()
            return await self.executor.execute(call, session, only=only)
        key = (call.name, json.dumps([call.arguments, only], sort_keys=True, ensure_ascii=False))
        if key in self.memo:
            return Outcome(result=replace(self.memo[key], tool_call_id=call.id, ms=0))
        outcome = await self.executor.execute(call, session, only=only)
        if outcome.result and outcome.result.ok and not outcome.result.direct_answer:
            self.memo[key] = outcome.result
        return outcome
