import asyncio
import hashlib
import json
import logging
import math
import os
import random
import re
import secrets
from array import array
from dataclasses import dataclass
from time import monotonic, time

import httpx

logger = logging.getLogger("dlut.cozeloop")
LABEL = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}")
SENSITIVE = re.compile(
    r"authorization|cookie|set.cookie|password|passwd|secret|token|api[-_]?key|skey|pword|tgtinfo|"
    r"studentNumber|student_number|credential|guard",
    re.IGNORECASE,
)
TIME_ORIGIN = time() - monotonic()
tasks: set[asyncio.Task] = set()


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def _micros(at=None):
    return round((TIME_ORIGIN + (monotonic() if at is None else at)) * 1_000_000)


def sanitize(value, credentials, depth=0):
    if isinstance(value, str):
        for credential in credentials:
            if credential:
                value = value.replace(credential, "[REDACTED]")
        return value
    if value is None or type(value) in (int, bool):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, (array, bytes, bytearray)):
        return {"type": "vector", "length": len(value)}
    if depth >= 8:
        return "[TRUNCATED]"
    if isinstance(value, (list, tuple)):
        if len(value) >= 64 and all(type(item) in (int, float) for item in value):
            return {"type": "vector", "length": len(value)}
        return [sanitize(item, credentials, depth + 1) for item in value]
    if isinstance(value, dict):
        return {
            sanitize(key, credentials): "[REDACTED]"
            if SENSITIVE.fullmatch(key)
            else sanitize(item, credentials, depth + 1)
            for key, item in value.items()
            if isinstance(key, str)
        }
    return None


@dataclass(frozen=True)
class TraceConfig:
    token: str
    workspace: str
    project: str
    environment: str
    capture: bool
    credentials: tuple[str, ...]
    endpoint: str

    @classmethod
    def sampled(cls):
        if os.getenv("COZELOOP_TRACING") != "true":
            return None
        token = os.getenv("COZELOOP_API_TOKEN", "").strip()
        workspace = os.getenv("COZELOOP_WORKSPACE_ID", "").strip()
        project = os.getenv("COZELOOP_PROJECT") or "dlut-devzone-aio"
        environment = os.getenv("COZELOOP_ENVIRONMENT") or os.getenv("NODE_ENV") or "development"
        capture = os.getenv("COZELOOP_CAPTURE_CONTENT", "").strip()
        rate = os.getenv("COZELOOP_TRACING_SAMPLING_RATE", "").strip() or "1"
        credentials = tuple(
            value
            for key in ("LLM_API_KEY", "EMBEDDING_API_KEY")
            if (value := os.getenv(key, "").strip())
        )
        try:
            base = httpx.URL(os.getenv("COZELOOP_API_BASE_URL", "").strip() or "https://api.coze.cn")
        except httpx.InvalidURL:
            base = httpx.URL("")
        if (
            not token
            or token in credentials
            or capture not in ("", "true", "false")
            or any(
                not LABEL.fullmatch(value) or value in (token, *credentials)
                for value in (project, environment)
            )
            or not re.fullmatch(r"[1-9][0-9]{0,18}", workspace)
            or not re.fullmatch(r"0(?:\.[0-9]+)?|1(?:\.0+)?", rate)
            or not base.host
            or base.userinfo
            or base.query
            or base.fragment
            or base.path != "/"
            or not (
                base.scheme == "https"
                or base.scheme == "http"
                and base.host in ("localhost", "127.0.0.1", "::1")
            )
        ):
            logger.warning("CozeLoop 配置无效，已跳过本轮追踪。")
            return None
        if float(rate) <= random.random():
            return None
        endpoint = str(base.copy_with(path="/v1/loop/traces/ingest"))
        return cls(
            token, workspace, project, environment, capture == "true", (token, *credentials), endpoint
        )


class Trace:
    def __init__(self, config: TraceConfig, identity: list, retry: bool, root_input: dict):
        self.config = config
        self.trace_id = secrets.token_hex(16)
        thread = hashlib.sha256(
            _json([config.project, config.environment, "web", *identity]).encode()
        ).hexdigest()
        self.tags = {
            "thread_id": thread,
            "project": config.project,
            "environment": config.environment,
            "channel": "web",
        }
        self.spans: list[dict] = []
        self.root = self.start("agent.chat", "agent")
        self.root["tags_bool"]["retry"] = retry
        self.root_input = root_input
        self.first_visible: int | None = None
        self.private = False

    def start(self, name, kind, *, parent=None, round_number=None):
        span = {
            "trace_id": self.trace_id,
            "span_id": secrets.token_hex(8),
            "parent_id": parent["span_id"]
            if parent
            else self.spans[0]["span_id"]
            if self.spans
            else "0",
            "span_name": name,
            "span_type": kind,
            "started_at_micros": _micros(),
            "duration_micros": 0,
            "status_code": 0,
            "tags_string": dict(self.tags),
            "tags_long": {"round": round_number} if round_number is not None else {},
            "tags_bool": {},
            "input": {},
            "output": {},
        }
        self.spans.append(span)
        return span

    def close(self, span, error=None):
        span["duration_micros"] = _micros() - span["started_at_micros"]
        if error:
            span["status_code"] = 1
            span["tags_string"]["error"] = error

    def model_usage(self, span, metrics):
        tags = span["tags_long"]
        tags.update(
            (key, value)
            for key, value in metrics.items()
            if key in ("attempts", "retry_succeeded") or key.startswith("failure_")
        )
        if (first := metrics.get("first_token_at")) is not None:
            at = _micros(first)
            tags["start_time_first_resp"] = at
            tags["latency_first_resp"] = at - span["started_at_micros"]
            tags["first_token_ms"] = round(tags["latency_first_resp"] / 1000)
            span["tags_bool"]["stream"] = True
        if "input_tokens" in metrics and "output_tokens" in metrics:
            used = int(metrics["input_tokens"])
            for source, target in (
                ("cache_read_input_tokens", "input_cached_tokens"),
                ("cache_creation_input_tokens", "input_creation_cached_tokens"),
            ):
                if source in metrics:
                    tags[target] = int(metrics[source])
                    used += tags[target]
            tags["input_tokens"] = used
            tags["output_tokens"] = int(metrics["output_tokens"])
            tags["tokens"] = used + tags["output_tokens"]

    def content(self, span, value, *, output=False):
        if self.config.capture and not self.private:
            key = "output" if output else "input"
            if output:
                span[key]["content"] = sanitize(value, self.config.credentials)
            else:
                span[key] = sanitize(value, self.config.credentials)

    def visible(self):
        if self.first_visible is None:
            self.first_visible = round((_micros() - self.root["started_at_micros"]) / 1000)

    def finish(self, delivery, answer="", sources=()):
        reason = "answered" if delivery == "saved" else delivery
        self.root["tags_string"].update(reason=reason, delivery=delivery)
        self.root["output"].update(reason=reason, delivery=delivery, citations=list(sources))
        if self.first_visible is not None:
            self.root["tags_long"]["first_visible_ms"] = self.first_visible
            self.root["output"]["first_visible_ms"] = self.first_visible
        if self.config.capture and not self.private:
            self.root["tags_bool"]["capture_content"] = True
            self.content(self.root, self.root_input)
            self.root["output"]["answer"] = sanitize(answer, self.config.credentials)
        if self.private:
            for span in self.spans:
                span["input"] = {}
                span["output"].pop("content", None)
        self.close(self.root, None if delivery == "saved" else delivery)
        task = asyncio.create_task(self._upload())
        tasks.add(task)
        task.add_done_callback(tasks.discard)

    async def _upload(self):
        config = self.config
        try:
            async with (
                asyncio.timeout(3),
                httpx.AsyncClient(follow_redirects=False, trust_env=False) as client,
            ):
                for start in range(0, len(self.spans), 100):
                    batch = [
                        {
                            **span,
                            "workspace_id": config.workspace,
                            "service_name": config.project,
                            "method": "",
                            "input": _json(span["input"]),
                            "output": _json(span["output"]),
                            "latency_first_resp": span["tags_long"].get("latency_first_resp"),
                        }
                        for span in self.spans[start : start + 100]
                    ]
                    response = await client.post(
                        config.endpoint,
                        json={"spans": batch},
                        headers={
                            "Authorization": f"Bearer {config.token}",
                            "Agw-Js-Conv": "str",
                        },
                    )
                    if not response.is_success or response.json().get("code") != 0:
                        raise ValueError
        except (httpx.HTTPError, TimeoutError, ValueError, AttributeError):
            logger.warning("CozeLoop 追踪上报失败。")
