from __future__ import annotations

from enum import StrEnum
from typing import Any

from .tool import Tool


class ApprovalDecision(StrEnum):
    APPROVE = "approve"
    EDIT = "edit"
    REJECT = "reject"


class DefaultWriteApprovalPolicy:
    """Every tool that declares requires_approval needs an explicit human decision."""

    def requires_approval(self, tool: Tool, arguments: dict[str, Any]) -> bool:
        return tool.spec.requires_approval

    def build(self, tool: Tool, arguments: dict[str, Any], *, dry_run: bool) -> dict[str, Any]:
        return {
            "tool": tool.spec.name,
            "service": tool.spec.label or tool.spec.name,
            "summary": tool.approval_summary(arguments),
            "fields": tool.approval_fields(arguments),
            "arguments": arguments,
            "riskLevel": tool.spec.risk_level,
            "dryRun": dry_run,
            "actions": [d.value for d in ApprovalDecision],
        }
