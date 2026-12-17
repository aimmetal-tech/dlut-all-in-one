from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any

from .approval import ApprovalDecision
from .auth import AuthChallenge
from .checkpoint import CheckpointStore
from .executor import Outcome, ToolExecutor, auth_interrupt
from .model import Model, ModelError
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
    ):
        self.model, self.executor, self.store = model, executor, store
        self.system, self.max_rounds = system, max_rounds

    async def run(
        self,
        session: Session,
        question: str,
        history: list[dict[str, Any]],
        *,
        retry: bool = False,
        system: str | None = None,
    ) -> AsyncIterator[Event]:
        messages = [*history, {"role": "user", "content": [{"type": "text", "text": question}]}]
        cp = Checkpoint(
            session.user_id, session.conversation_id, session.revision, question, retry, messages
        )
        async for event in self._loop(cp, system):
            yield event

    async def resume(
        self, session: Session, response: HumanResponse, *, system: str | None = None
    ) -> AsyncIterator[Event]:
        cp = await self.store.load(session.user_id, session.conversation_id)
        if cp is None or cp.pending is None or cp.revision != session.revision:
            yield {"type": "error", "reason": "expired"}
            return
        pending = cp.pending
        if response.interrupt_id != pending.interrupt.id or response.kind != pending.interrupt.kind:
            yield {"type": "error", "reason": "mismatch"}
            return
        call = pending.calls[pending.next_index]
        if pending.interrupt.kind is InterruptKind.AUTH:
            outcome = await self._auth(cp, session, pending, call, response)
        else:
            outcome = await self._approval(session, pending, call, response)
        if outcome is None:
            yield {"type": "error", "reason": "invalid", "text": "请提供有效的修改内容。"}
            return
        async for event in self._record(cp, pending, call, outcome):
            yield event
        if outcome.interrupt:
            return
        async for event in self._drain_then_loop(cp, pending, system):
            yield event

    async def _auth(self, cp, session, pending, call, response) -> Outcome | None:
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

    async def _approval(self, session, pending, call, response) -> Outcome | None:
        action = response.action
        if action == ApprovalDecision.REJECT:
            reason = str(response.data.get("reason") or "用户取消了操作")
            return Outcome(
                result=ToolResult(
                    call.id, call.name, False, error=f"操作已被用户拒绝：{reason}", rejected=True
                )
            )
        if action == ApprovalDecision.EDIT:
            edited = response.data.get("arguments")
            tool = self.executor.registry.get(call.name)
            if not isinstance(edited, dict) or tool is None:
                return None
            if validate_arguments(tool.spec.input_schema, edited):
                return None
            call = ToolCall(call.id, call.name, edited)
            pending.calls[pending.next_index] = call
        elif action != ApprovalDecision.APPROVE:
            return None
        return await self.executor.execute(call, session, approved=True)

    async def _record(self, cp: Checkpoint, pending: Pending, call: ToolCall, outcome: Outcome):
        if outcome.interrupt:
            pending.interrupt = outcome.interrupt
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
        if not result.ok:
            step["failed"] = True
        return step

    async def _drain_then_loop(self, cp: Checkpoint, pending: Pending, system):
        session = Session(cp.user_id, cp.conversation_id, cp.revision)
        while pending.next_index < len(pending.calls):
            call = pending.calls[pending.next_index]
            yield {"type": "status", "text": "正在" + self.executor.registry.label(call.name) + "…"}
            outcome = await self.executor.execute(call, session)
            async for event in self._record(cp, pending, call, outcome):
                yield event
            if outcome.interrupt:
                return
        cp.messages.append({"role": "assistant", "content": pending.assistant})
        cp.messages.append({"role": "user", "content": [r.block() for r in pending.results]})
        cp.pending = None
        await self.store.delete(cp.user_id, cp.conversation_id)
        async for event in self._loop(cp, system):
            yield event

    async def _loop(self, cp: Checkpoint, system: str | None) -> AsyncIterator[Event]:
        prompt = system if system is not None else self.system
        try:
            while cp.round < self.max_rounds:
                forced = cp.round == self.max_rounds - 1
                cp.round += 1
                yield {"type": "status", "text": "正在理解问题…" if cp.round == 1 else "正在整理回答…"}
                blocks = await self.model.complete(
                    prompt, cp.messages, [] if forced else self.executor.registry.anthropic()
                )
                calls = [
                    ToolCall(b["id"], b["name"], b["input"] or {})
                    for b in blocks
                    if b["type"] == "tool_use"
                ]
                if not calls:
                    answer = "".join(b["text"] for b in blocks if b["type"] == "text").strip()
                    if not answer:
                        raise ModelError("模型没有完成回答")
                    yield {"type": "delta", "text": answer}
                    yield {
                        "type": "done",
                        "answer": answer,
                        "steps": cp.steps,
                        "question": cp.question,
                        "retry": cp.retry,
                    }
                    return
                if forced or len(calls) > 4:
                    raise ModelError("工具调用超出预算")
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
                    outcome = await self.executor.execute(call, session)
                    if outcome.interrupt:
                        pending.interrupt = outcome.interrupt
                        await self.store.save(cp)
                        yield {"type": "interrupt", "interrupt": outcome.interrupt.to_dict()}
                        return
                    assert outcome.result is not None
                    pending.results.append(outcome.result)
                    pending.next_index += 1
                    cp.steps.append(self._step(outcome.result))
                    yield {"type": "step", "step": cp.steps[-1]}
                cp.messages.append({"role": "assistant", "content": assistant})
                cp.messages.append({"role": "user", "content": [r.block() for r in pending.results]})
                cp.pending = None
            raise ModelError("推理步数超出预算")
        except ModelError as exc:
            yield {"type": "error", "reason": "model", "cause": exc}
