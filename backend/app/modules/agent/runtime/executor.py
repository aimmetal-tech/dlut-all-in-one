from __future__ import annotations

import time
import uuid
from dataclasses import dataclass

from .approval import DefaultWriteApprovalPolicy
from .auth import AuthChallenge, AuthExpiredError, AuthGrant, AuthRegistry
from .tool import ToolContext, ToolOutput, ToolRegistry, validate_arguments
from .types import Interrupt, InterruptKind, Session, ToolCall, ToolResult


@dataclass(slots=True)
class Outcome:
    result: ToolResult | None = None
    interrupt: Interrupt | None = None


def auth_interrupt(call: ToolCall, challenge: AuthChallenge) -> Interrupt:
    return Interrupt(
        f"auth_{uuid.uuid4().hex[:12]}",
        InterruptKind.AUTH,
        call.id,
        call.name,
        challenge.title,
        challenge.prompt,
        challenge.to_dict(),
    )


class ToolExecutor:
    """lookup -> schema -> ToolAuth -> approval -> execute (with one auth-recovery retry)."""

    def __init__(
        self,
        registry: ToolRegistry,
        auth: AuthRegistry | None = None,
        policy: DefaultWriteApprovalPolicy | None = None,
        dry_run: bool = True,
    ):
        self.registry = registry
        self.auth = auth or AuthRegistry()
        self.policy = policy or DefaultWriteApprovalPolicy()
        self.dry_run = dry_run

    @staticmethod
    def _fail(call: ToolCall, error: str, **extra) -> Outcome:
        return Outcome(result=ToolResult(call.id, call.name, False, error=error, **extra))

    async def execute(
        self, call: ToolCall, session: Session, *, approved: bool = False, grant: AuthGrant | None = None,
        only: bool = False,
    ) -> Outcome:
        tool = self.registry.get(call.name)
        if tool is None:
            return self._fail(call, "未注册的工具")
        errors = validate_arguments(tool.spec.input_schema, call.arguments)
        if errors:
            return self._fail(call, "参数校验失败：" + "；".join(errors))
        requirement, provider = tool.spec.auth, None
        if requirement:
            provider = self.auth.get(requirement.provider)
            if provider is None:
                return self._fail(call, "认证提供方未注册")
            grant = grant or await provider.check(session, requirement)
            if grant is None:
                began = await provider.begin(session, requirement)
                if isinstance(began, AuthChallenge):
                    return Outcome(interrupt=auth_interrupt(call, began))
                grant = began
        if not approved and self.policy.requires_approval(tool, call.arguments):
            return Outcome(
                interrupt=Interrupt(
                    f"appr_{uuid.uuid4().hex[:12]}",
                    InterruptKind.APPROVAL,
                    call.id,
                    call.name,
                    "需要确认：" + (tool.spec.label or tool.spec.name),
                    tool.approval_summary(call.arguments),
                    self.policy.build(tool, call.arguments, dry_run=self.dry_run),
                )
            )
        return await self._invoke(tool, call, session, grant, provider, only)

    async def _invoke(self, tool, call: ToolCall, session: Session, grant, provider, only) -> Outcome:
        started = time.perf_counter()

        async def run(g):
            return await tool.execute(call.arguments, ToolContext(session, g, self.dry_run, {"only": only}))

        def done(output):
            ms = round((time.perf_counter() - started) * 1000)
            if isinstance(output, ToolOutput):
                return Outcome(result=ToolResult(
                    call.id, call.name, True, output.data, ms=ms, count=output.count,
                    direct_answer=output.direct_answer if only else None,
                ))
            return Outcome(result=ToolResult(call.id, call.name, True, output, ms=ms))

        try:
            return done(await run(grant))
        except AuthExpiredError:
            if provider is None or tool.spec.auth is None:
                return self._fail(call, "会话已失效")
            await provider.invalidate(session, tool.spec.auth)
            began = await provider.begin(session, tool.spec.auth)
            if isinstance(began, AuthChallenge):
                return Outcome(interrupt=auth_interrupt(call, began))
            try:
                return done(await run(began))
            except AuthExpiredError:
                return self._fail(call, "会话刷新后仍然失效，请重新登录大工。")
            except Exception as exc:  # noqa: BLE001 - tool errors become observations
                return self._fail(call, _message(exc))
        except Exception as exc:  # noqa: BLE001 - tool errors become observations
            return self._fail(call, _message(exc))


def _message(exc: Exception) -> str:
    # Only deliberate tool messages are shown to the model; anything else stays generic.
    return str(exc) if isinstance(exc, ToolError) else "工具执行失败，请稍后重试。"


class ToolError(Exception):
    """A user-presentable tool failure."""
