from __future__ import annotations

import re
from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Any, Literal

from .auth import AuthGrant, AuthRequirement
from .types import Session


@dataclass(frozen=True, slots=True)
class ToolSpec:
    name: str
    description: str
    input_schema: dict[str, Any]
    label: str = ""
    auth: AuthRequirement | None = None
    requires_approval: bool = False
    risk_level: Literal["read", "write"] = "read"

    def anthropic(self) -> dict[str, Any]:
        return {"name": self.name, "description": self.description, "input_schema": self.input_schema}


@dataclass(slots=True)
class ToolContext:
    session: Session
    auth: AuthGrant | None = None
    dry_run: bool = True
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class ToolOutput:
    data: Any
    count: int | None = None
    direct_answer: str | None = None


class Tool(ABC):
    @property
    @abstractmethod
    def spec(self) -> ToolSpec: ...

    @abstractmethod
    async def execute(self, arguments: dict[str, Any], ctx: ToolContext) -> Any: ...

    def approval_fields(self, arguments: dict[str, Any]) -> list[dict[str, Any]]:
        """Rows for the approval card: name, label, value, editable."""
        props = self.spec.input_schema.get("properties", {})
        return [
            {
                "name": key,
                "label": props.get(key, {}).get("title", key),
                "value": value,
                "editable": bool(props.get(key, {}).get("x-editable", True)),
            }
            for key, value in arguments.items()
        ]

    def approval_summary(self, arguments: dict[str, Any]) -> str:
        return f"即将执行「{self.spec.label or self.spec.name}」，请核对以下内容。"


_TYPES = {
    "string": lambda v: isinstance(v, str),
    "integer": lambda v: isinstance(v, int) and not isinstance(v, bool),
    "number": lambda v: isinstance(v, (int, float)) and not isinstance(v, bool),
    "boolean": lambda v: isinstance(v, bool),
    "object": lambda v: isinstance(v, dict),
    "array": lambda v: isinstance(v, list),
}


def _format_ok(kind: str, value: str) -> bool:
    try:
        if kind == "date":
            return bool(re.fullmatch(r"\d{4}-\d{2}-\d{2}", value)) and bool(date.fromisoformat(value))
        if kind == "date-time":
            return bool(re.fullmatch(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?", value)) and bool(
                datetime.fromisoformat(value)
            )
    except ValueError:
        return False
    return True


def validate_arguments(schema: dict[str, Any], value: Any, path: str = "$") -> list[str]:
    errors: list[str] = []
    expected = schema.get("type")
    if isinstance(expected, str) and expected in _TYPES and not _TYPES[expected](value):
        return [f"{path}: 期望类型 {expected}"]
    if "enum" in schema and value not in schema["enum"]:
        errors.append(f"{path}: 取值不在允许范围 {schema['enum']}")
    if isinstance(value, str):
        if (n := schema.get("minLength")) is not None and len(value.strip()) < n:
            errors.append(f"{path}: 长度不足 {n}")
        if (n := schema.get("maxLength")) is not None and len(value) > n:
            errors.append(f"{path}: 长度超过 {n}")
        if "format" in schema and not _format_ok(schema["format"], value):
            errors.append(f"{path}: 格式应为 {schema['format']}")
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if (n := schema.get("minimum")) is not None and value < n:
            errors.append(f"{path}: 不能小于 {n}")
        if (n := schema.get("maximum")) is not None and value > n:
            errors.append(f"{path}: 不能大于 {n}")
    if isinstance(value, dict):
        props = schema.get("properties", {})
        for key in schema.get("required", []):
            if value.get(key) in (None, ""):
                errors.append(f"{path}.{key}: 缺少必填参数")
        if schema.get("additionalProperties") is False:
            errors.extend(f"{path}.{key}: 未知参数" for key in value if key not in props)
        for key, sub in props.items():
            if key in value and value[key] is not None:
                errors.extend(validate_arguments(sub, value[key], f"{path}.{key}"))
    if isinstance(value, list):
        if (maximum := schema.get("maxItems")) is not None and len(value) > maximum:
            errors.append(f"{path}: 最多包含 {maximum} 项")
        if (minimum := schema.get("minItems")) is not None and len(value) < minimum:
            errors.append(f"{path}: 至少包含 {minimum} 项")
        if "items" in schema:
            for index, item in enumerate(value):
                errors.extend(validate_arguments(schema["items"], item, f"{path}[{index}]"))
    return errors


class ToolRegistry:
    def __init__(self) -> None:
        self._tools: dict[str, Tool] = {}

    def register(self, *tools: Tool) -> None:
        for tool in tools:
            self._tools[tool.spec.name] = tool

    def get(self, name: str) -> Tool | None:
        return self._tools.get(name)

    def anthropic(self) -> list[dict[str, Any]]:
        return [t.spec.anthropic() for t in self._tools.values()]

    def label(self, name: str) -> str:
        tool = self._tools.get(name)
        return (tool.spec.label if tool else "") or name
