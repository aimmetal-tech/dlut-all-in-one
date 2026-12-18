"""Runtime value types. Nothing here may carry credentials: checkpoints are serialised from these."""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any


class InterruptKind(StrEnum):
    AUTH = "auth"
    APPROVAL = "approval"


@dataclass(slots=True)
class Session:
    user_id: str
    conversation_id: str
    revision: int = 0


@dataclass(slots=True)
class ToolCall:
    id: str
    name: str
    arguments: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {"id": self.id, "name": self.name, "arguments": self.arguments}

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ToolCall:
        return cls(str(data["id"]), str(data["name"]), dict(data.get("arguments") or {}))

    def block(self) -> dict[str, Any]:
        return {"type": "tool_use", "id": self.id, "name": self.name, "input": self.arguments}


@dataclass(slots=True)
class ToolResult:
    tool_call_id: str
    tool_name: str
    ok: bool
    output: Any = None
    error: str | None = None
    rejected: bool = False
    ms: int = 0
    count: int | None = None
    direct_answer: str | None = None

    def block(self) -> dict[str, Any]:
        import json

        payload = (
            self.output
            if self.ok
            else {"error": self.error or "工具执行失败", "rejected": self.rejected}
        )
        block: dict[str, Any] = {
            "type": "tool_result",
            "tool_use_id": self.tool_call_id,
            "content": json.dumps(payload, ensure_ascii=False, default=str),
        }
        if not self.ok:
            block["is_error"] = True
        return block

    def to_dict(self) -> dict[str, Any]:
        return {
            "tool_call_id": self.tool_call_id,
            "tool_name": self.tool_name,
            "ok": self.ok,
            "output": self.output,
            "error": self.error,
            "rejected": self.rejected,
            "ms": self.ms,
            "count": self.count,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> ToolResult:
        return cls(
            str(data["tool_call_id"]),
            str(data["tool_name"]),
            bool(data["ok"]),
            data.get("output"),
            data.get("error"),
            bool(data.get("rejected", False)),
            int(data.get("ms", 0)),
            data.get("count"),
        )


@dataclass(slots=True)
class Interrupt:
    id: str
    kind: InterruptKind
    tool_call_id: str
    tool_name: str
    title: str
    message: str
    payload: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind.value,
            "toolCallId": self.tool_call_id,
            "toolName": self.tool_name,
            "title": self.title,
            "message": self.message,
            "payload": self.payload,
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Interrupt:
        return cls(
            str(data["id"]),
            InterruptKind(data["kind"]),
            str(data["toolCallId"]),
            str(data["toolName"]),
            str(data["title"]),
            str(data["message"]),
            dict(data.get("payload") or {}),
        )


@dataclass(slots=True)
class HumanResponse:
    interrupt_id: str
    kind: InterruptKind
    action: str
    data: dict[str, Any] = field(default_factory=dict)


@dataclass(slots=True)
class Pending:
    assistant: list[dict[str, Any]]
    calls: list[ToolCall]
    next_index: int
    results: list[ToolResult]
    interrupt: Interrupt

    def to_dict(self) -> dict[str, Any]:
        return {
            "assistant": self.assistant,
            "calls": [c.to_dict() for c in self.calls],
            "next_index": self.next_index,
            "results": [r.to_dict() for r in self.results],
            "interrupt": self.interrupt.to_dict(),
        }

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> Pending:
        return cls(
            list(data["assistant"]),
            [ToolCall.from_dict(c) for c in data["calls"]],
            int(data["next_index"]),
            [ToolResult.from_dict(r) for r in data.get("results") or []],
            Interrupt.from_dict(data["interrupt"]),
        )


@dataclass(slots=True)
class Checkpoint:
    user_id: str
    conversation_id: str
    revision: int
    question: str
    retry: bool
    messages: list[dict[str, Any]]
    pending: Pending | None = None
    steps: list[dict[str, Any]] = field(default_factory=list)
    round: int = 0
    metadata: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "question": self.question,
            "retry": self.retry,
            "messages": self.messages,
            "pending": self.pending.to_dict() if self.pending else None,
            "steps": self.steps,
            "round": self.round,
            "metadata": self.metadata,
        }

    @classmethod
    def from_dict(
        cls, user_id: str, conversation_id: str, revision: int, data: dict[str, Any]
    ) -> Checkpoint:
        pending = data.get("pending")
        return cls(
            user_id,
            conversation_id,
            revision,
            str(data["question"]),
            bool(data.get("retry", False)),
            list(data["messages"]),
            Pending.from_dict(pending) if pending else None,
            list(data.get("steps") or []),
            int(data.get("round", 0)),
            dict(data.get("metadata") or {}),
        )
