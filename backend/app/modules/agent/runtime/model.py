"""Anthropic Messages provider (same protocol and env vars as the Node model client)."""

from __future__ import annotations

import json
import os
from typing import Any, Protocol

import httpx


class ModelError(Exception):
    pass


class ModelBillingError(ModelError):
    """Upstream 402. Always surfaced to users as a generic internal error."""


class Model(Protocol):
    async def complete(
        self, system: str, messages: list[dict[str, Any]], tools: list[dict[str, Any]]
    ) -> list[dict[str, Any]]: ...


def model_config():
    key = os.getenv("LLM_API_KEY", "").strip()
    base = os.getenv("LLM_BASE_URL", "").strip()
    if not key or not base:
        return None
    return key, base, os.getenv("LLM_MODEL", "").strip() or "deepseek-flash"


def endpoint(base: str) -> str:
    url = httpx.URL(base)
    if url.scheme not in {"http", "https"} or url.userinfo or url.query or url.fragment:
        raise ModelError("模型服务地址无效。")
    prefix = url.path.rstrip("/").removesuffix("/v1").rstrip("/")
    if not prefix and url.host == "api.deepseek.com":
        prefix = "/anthropic"
    return str(url.copy_with(path=prefix + "/v1/messages"))


class AnthropicMessagesProvider:
    def __init__(
        self, key: str, base: str, model: str, transport: httpx.AsyncBaseTransport | None = None
    ):
        self.key, self.model = key, model
        self.url = endpoint(base)
        self.transport = transport

    @classmethod
    def from_env(cls):
        config = model_config()
        return cls(*config) if config else None

    async def complete(self, system, messages, tools):
        body = {
            "model": self.model,
            "max_tokens": 2048,
            "stream": True,
            "thinking": {"type": "disabled"},
            "system": system,
            "messages": messages,
        }
        if tools:
            body["tools"] = tools
        headers = {
            "x-api-key": self.key,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        }
        try:
            async with (
                httpx.AsyncClient(transport=self.transport, timeout=60, follow_redirects=False) as c,
                c.stream("POST", self.url, json=body, headers=headers) as response,
            ):
                if response.status_code == 402:
                    raise ModelBillingError
                if response.status_code != 200:
                    raise ModelError("模型服务响应异常")
                return await self._read(response)
        except httpx.HTTPError:
            raise ModelError("暂时无法连接模型服务") from None

    @staticmethod
    async def _read(response: httpx.Response) -> list[dict[str, Any]]:
        blocks: list[dict[str, Any]] = []
        partial: dict[int, str] = {}
        reason = None
        finished = False
        async for line in response.aiter_lines():
            if not line.startswith("data:"):
                continue
            try:
                event = json.loads(line[5:])
            except ValueError:
                raise ModelError("模型响应格式错误") from None
            kind = event.get("type")
            if kind == "error":
                raise ModelError("模型流异常")
            if kind == "content_block_start":
                block = dict(event["content_block"])
                if block["type"] == "text":
                    block.setdefault("text", "")
                if block["type"] == "tool_use":
                    block["input"] = {}
                blocks.append(block)
            elif kind == "content_block_delta":
                index, delta = event["index"], event["delta"]
                if delta.get("type") == "text_delta":
                    blocks[index]["text"] += delta.get("text", "")
                elif delta.get("type") == "input_json_delta":
                    partial[index] = partial.get(index, "") + delta.get("partial_json", "")
            elif kind == "message_delta":
                reason = event.get("delta", {}).get("stop_reason") or reason
            elif kind == "message_stop":
                finished = True
        if not finished or reason in {"max_tokens", "model_context_window_exceeded"} or not blocks:
            raise ModelError("模型输出未完成")
        for index, raw in partial.items():
            try:
                blocks[index]["input"] = json.loads(raw) if raw else {}
            except ValueError:
                raise ModelError("工具参数无效") from None
        return [b for b in blocks if b["type"] in {"text", "tool_use"}]


class MockModel:
    """Deterministic model for tests: each call pops the next scripted block list."""

    def __init__(self, script: list[list[dict[str, Any]]]):
        self.script = list(script)
        self.calls: list[dict[str, Any]] = []

    async def complete(self, system, messages, tools):
        self.calls.append(
            {"system": system, "messages": json.loads(json.dumps(messages)), "tools": tools}
        )
        if not self.script:
            raise ModelError("脚本已耗尽")
        return self.script.pop(0)


def text(value: str) -> dict[str, Any]:
    return {"type": "text", "text": value}


def use(call_id: str, name: str, **arguments) -> dict[str, Any]:
    return {"type": "tool_use", "id": call_id, "name": name, "input": arguments}
