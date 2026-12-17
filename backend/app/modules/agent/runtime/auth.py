"""ToolAuth contract. Grants live in memory only and never reach checkpoints or model messages."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Protocol

from .types import Session


class AuthExpiredError(Exception):
    """Raised by a tool when the upstream session died mid-flight."""


@dataclass(frozen=True, slots=True)
class AuthRequirement:
    provider: str
    scope: str = "default"


@dataclass(slots=True)
class AuthChallenge:
    provider: str
    stage: str
    title: str
    prompt: str
    actions: list[str] = field(default_factory=lambda: ["retry", "cancel"])
    metadata: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "provider": self.provider,
            "stage": self.stage,
            "title": self.title,
            "prompt": self.prompt,
            "actions": list(self.actions),
            "metadata": dict(self.metadata),
        }


@dataclass(slots=True)
class AuthGrant:
    provider: str
    scope: str = "default"
    subject: str = ""
    credential: Any = None
    metadata: dict[str, Any] = field(default_factory=dict)


class AuthProvider(Protocol):
    name: str

    async def check(self, session: Session, requirement: AuthRequirement) -> AuthGrant | None: ...

    async def begin(
        self, session: Session, requirement: AuthRequirement
    ) -> AuthGrant | AuthChallenge: ...

    async def advance(
        self, session: Session, requirement: AuthRequirement, action: str, data: dict[str, Any]
    ) -> AuthGrant | AuthChallenge: ...

    async def invalidate(self, session: Session, requirement: AuthRequirement) -> None: ...


class AuthRegistry:
    def __init__(self) -> None:
        self._providers: dict[str, AuthProvider] = {}

    def register(self, provider: AuthProvider) -> None:
        self._providers[provider.name] = provider

    def get(self, name: str) -> AuthProvider | None:
        return self._providers.get(name)
