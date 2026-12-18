"""Anthropic Messages provider (same protocol and env vars as the Node model client)."""

from __future__ import annotations

import asyncio
import json
import os
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from time import monotonic
from typing import Any, Protocol

import httpx


class ModelError(Exception):
    pass


class ModelBudgetError(ModelError):
    pass


class ModelBillingError(ModelError):
    """Upstream 402. Always surfaced to users as a generic internal error."""


class ModelTruncatedError(ModelError):
    """The upstream ended the message before a complete response was available."""


USAGE_FIELDS = (
    "input_tokens",
    "output_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
)
TRUNCATED = ("max_tokens", "model_context_window_exceeded")
RETRY_DELAY = 0.2
_deadline: ContextVar[float | None] = ContextVar("model_deadline", default=None)


@contextmanager
def model_deadline(deadline: float | None):
    token = _deadline.set(deadline)
    try:
        yield
    finally:
        _deadline.reset(token)


@asynccontextmanager
async def model_timeout(seconds: float):
    async with asyncio.timeout(seconds) as budget:
        with model_deadline(budget.when()):
            yield


def _object(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ModelError("模型响应格式错误")
    return value


def _parse(value: str | bytes) -> dict[str, Any]:
    try:
        return _object(json.loads(value))
    except (ValueError, UnicodeError):
        raise ModelError("模型响应格式错误") from None


async def _events(response: httpx.Response) -> AsyncIterator[dict[str, Any]]:
    data: list[str] = []
    async for line in response.aiter_lines():
        if line.startswith("data:"):
            data.append(line[5:].removeprefix(" "))
        elif not line and data:
            yield _parse("\n".join(data))
            data.clear()
    if data:
        yield _parse("\n".join(data))


class _Message:
    def __init__(
        self,
        on_text: Callable[[str], None] | None,
        metrics: dict[str, int | float] | None,
    ):
        self.on_text = on_text
        self.metrics = metrics
        self.blocks: list[dict[str, Any]] = []
        self.inputs: list[tuple[dict[str, Any], str]] = []

    def first_token(self):
        if self.metrics is not None:
            self.metrics.setdefault("first_token_at", monotonic())

    def usage(self, value: Any):
        if self.metrics is not None and isinstance(value, dict):
            for field in USAGE_FIELDS:
                n = value.get(field)
                if type(n) is int and n >= 0:
                    self.metrics[field] = n

    def emit(self, value: Any):
        if not isinstance(value, str):
            raise ModelError("模型文本无效")
        if value:
            self.first_token()
            if self.on_text:
                self.on_text(value)

    def block(self, raw: Any) -> dict[str, Any]:
        raw = _object(raw)
        kind = raw.get("type")
        if kind == "text":
            self.emit(raw.get("text"))
            block = {"type": kind, "text": raw["text"]}
            citations = raw.get("citations")
            if citations is not None:
                if not isinstance(citations, list):
                    raise ModelError("模型引用格式错误")
                block["citations"] = list(citations)
            return block
        if kind == "tool_use":
            if any(not isinstance(raw.get(k), str) or not raw[k] for k in ("id", "name")):
                raise ModelError("工具调用无效")
            self.first_token()
            return {"type": kind, "id": raw["id"], "name": raw["name"], "input": raw.get("input")}
        return {"type": kind}

    def append(self, block: dict[str, Any], partial: str = ""):
        if block["type"] in ("text", "tool_use"):
            self.blocks.append(block)
        if block["type"] == "tool_use":
            self.inputs.append((block, partial))

    def finish(self, reason: Any) -> list[dict[str, Any]]:
        if reason in TRUNCATED:
            raise ModelTruncatedError("模型输出未完成")
        expected = "tool_use" if self.inputs else "end_turn"
        ids = {block["id"] for block, _ in self.inputs}
        if reason != expected or not self.blocks or len(ids) != len(self.inputs):
            raise ModelError("模型输出未完成")
        # Validate partial JSON only after checking the upstream stop reason.
        for block, partial in self.inputs:
            block["input"] = _parse(partial) if partial else _object(block["input"])
        return self.blocks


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

    async def complete(
        self,
        system,
        messages,
        tools,
        *,
        tool_choice: dict[str, str] | None = None,
        on_text: Callable[[str], None] | None = None,
        metrics: dict[str, int | float] | None = None,
        max_tokens: int = 2048,
    ):
        body = {
            "model": self.model,
            "max_tokens": max_tokens,
            "stream": True,
            "thinking": {"type": "disabled"},
            "system": system,
            "messages": messages,
        }
        if tools:
            body["tools"] = tools
            if tool_choice:
                body["tool_choice"] = tool_choice
        headers = {
            "x-api-key": self.key,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
        }
        try:
            async with httpx.AsyncClient(
                transport=self.transport, timeout=60, follow_redirects=False, trust_env=False
            ) as client:
                result = await self._request(client, body, headers, _Message(on_text, metrics), metrics)
        except asyncio.CancelledError:
            if metrics is not None:
                metrics["failure_cancelled"] = 1
            raise
        except httpx.HTTPError:
            if metrics is not None:
                metrics["failure_transport"] = metrics.get("failure_transport", 0) + 1
            raise ModelError("暂时无法连接模型服务") from None
        if metrics is not None and metrics["attempts"] > 1:
            metrics["retry_succeeded"] = 1
        return result

    async def _request(self, client, body, headers, message, metrics):
        for attempt in (1, 2):
            if metrics is not None:
                metrics["attempts"] = attempt
            received = False
            retryable = False
            try:
                async with client.stream("POST", self.url, json=body, headers=headers) as response:
                    received = True
                    status = response.status_code
                    if status == 200:
                        return await self._response(response, message)
                    error = ModelBillingError() if status == 402 else ModelError("模型服务响应异常")
                    category = {
                        401: "auth",
                        403: "auth",
                        402: "billing",
                        503: "unavailable",
                    }.get(status, "http")
                    retryable = status == 503
            except (httpx.ConnectError, httpx.ConnectTimeout):
                error, category = ModelError("暂时无法连接模型服务"), "connect"
                retryable = not received
            except httpx.HTTPError:
                error, category = ModelError("暂时无法连接模型服务"), "transport"
            except ModelTruncatedError as exc:
                error, category = exc, "truncated"
            except ModelError as exc:
                error, category = exc, "response"
            if metrics is not None:
                key = "failure_" + category
                metrics[key] = metrics.get(key, 0) + 1
            deadline = _deadline.get()
            if (
                not retryable
                or attempt == 2
                or deadline is not None
                and asyncio.get_running_loop().time() + RETRY_DELAY >= deadline
            ):
                raise error
            await asyncio.sleep(RETRY_DELAY)
        raise AssertionError("model attempt budget exhausted")

    async def _response(self, response: httpx.Response, message: _Message) -> list[dict[str, Any]]:
        if response.headers.get("content-type", "").split(";", 1)[0] != "application/json":
            return await self._read(response, message)
        payload = _parse(await response.aread())
        message.usage(payload.get("usage"))
        content = payload.get("content")
        if not isinstance(content, list):
            raise ModelError("模型响应格式错误")
        for block in content:
            message.append(message.block(block))
        return message.finish(payload.get("stop_reason"))

    @staticmethod
    async def _read(response: httpx.Response, message: _Message) -> list[dict[str, Any]]:
        index = 0
        block: dict[str, Any] | None = None
        partial = ""
        reason = None
        started = False
        async for event in _events(response):
            kind = event.get("type")
            if kind == "error":
                raise ModelError("模型流异常")
            if kind == "message_start":
                if started or index or block is not None:
                    raise ModelError("模型消息顺序无效")
                started = True
                message.usage(_object(event.get("message")).get("usage"))
            if kind in ("content_block_start", "content_block_delta", "content_block_stop") and (
                type(event.get("index")) is not int or event["index"] != index or reason is not None
            ):
                raise ModelError("模型内容顺序无效")
            if kind == "content_block_start":
                if block is not None:
                    raise ModelError("模型内容顺序无效")
                block = message.block(event.get("content_block"))
                partial = ""
            elif kind == "content_block_delta":
                if block is None:
                    raise ModelError("模型增量顺序无效")
                delta = _object(event.get("delta"))
                if delta.get("type") == "text_delta":
                    if block["type"] != "text":
                        raise ModelError("模型文本增量无效")
                    piece = delta.get("text")
                    message.emit(piece)
                    block["text"] += piece
                elif delta.get("type") == "input_json_delta":
                    piece = delta.get("partial_json")
                    if block["type"] != "tool_use" or not isinstance(piece, str):
                        raise ModelError("工具参数无效")
                    partial += piece
                elif delta.get("type") == "citations_delta":
                    if block["type"] != "text":
                        raise ModelError("模型引用增量无效")
                    block.setdefault("citations", []).append(delta.get("citation"))
            elif kind == "content_block_stop":
                if block is None:
                    raise ModelError("模型内容顺序无效")
                message.append(block, partial)
                block = None
                index += 1
            elif kind == "message_delta":
                message.usage(event.get("usage"))
                stop = _object(event.get("delta")).get("stop_reason")
                if stop:
                    reason = stop
            elif kind == "message_stop":
                if block is not None:
                    raise ModelTruncatedError("模型输出未完成")
                return message.finish(reason)
        raise ModelTruncatedError("模型输出未完成")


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
