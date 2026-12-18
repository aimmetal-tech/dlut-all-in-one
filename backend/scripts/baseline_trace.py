"""Usage accounting and sanitized CozeLoop readback for baseline evaluations."""

import asyncio
import json
import os
from collections import Counter
from dataclasses import dataclass, field
from datetime import datetime
from time import time
from types import SimpleNamespace

import httpx

from app.modules.agent.calendar import BEIJING
from app.modules.agent.cozeloop import Trace, TraceConfig
from app.modules.agent.runtime.model import (
    USAGE_FIELDS,
    AnthropicMessagesProvider,
    ModelBudgetError,
    model_config,
)


def cost(usage, timestamp, *, peak=False):
    if any(name not in usage for name in ("input_tokens", "output_tokens")):
        return None
    at = datetime.fromtimestamp(timestamp, BEIJING)
    busy = peak or (at.weekday() < 5 and (9 <= at.hour < 12 or 14 <= at.hour < 18))
    return (
        (
            (usage["input_tokens"] + usage.get("cache_creation_input_tokens", 0))
            + usage["output_tokens"] * 4
            + usage.get("cache_read_input_tokens", 0) * 0.02
        )
        * (2 if busy else 1)
        / 1_000_000
    )


@dataclass
class Budget:
    limit: float
    reserved: float = 0
    entries: list[dict] = field(default_factory=list)

    def admit(self, needed):
        if needed + self.reserved > self.limit:
            raise ModelBudgetError("评测预算不足")
        self.reserved += needed

    def record(self, stage, usage, timestamp, upper, attempts):
        known = cost(usage, timestamp)
        # A failed request without usage can still be billable.
        self.reserved += (known - upper) if known is not None and attempts == 1 else 0
        self.entries.append(
            {
                "stage": stage,
                "usage": usage,
                "at": timestamp,
                "cny": known,
                "attempts": attempts,
                "reservedCny": round(self.reserved, 8),
            }
        )

    def summary(self):
        totals = Counter()
        charges = Counter()
        for entry in self.entries:
            totals.update(entry["usage"])
            if entry["cny"] is not None:
                charges[entry["stage"]] += entry["cny"]
        return {
            "usage": dict(totals),
            "observedCny": round(sum(charges.values()), 8),
            "byStageCny": {k: round(v, 8) for k, v in charges.items()},
            "missingUsage": sum(e["cny"] is None for e in self.entries),
            "uncertainRetryUsage": sum(e["attempts"] != 1 for e in self.entries),
            "reservedCny": round(self.reserved, 8),
            "budgetCny": self.limit,
        }


class CountedProvider(AnthropicMessagesProvider):
    def __init__(self, config, budget, stage):
        super().__init__(*config)
        self.budget, self.stage = budget, stage

    async def complete(self, system, messages, tools, *, metrics=None, max_tokens=2048, **kwargs):
        data = {} if metrics is None else metrics
        # Per-call reservation includes both HTTP attempts at peak cash rates.
        size = len(json.dumps([system, messages, tools], ensure_ascii=False).encode())
        upper = 2 * ((size + 4096) * 2 + max_tokens * 8) / 1_000_000
        self.budget.admit(upper)
        at = time()
        try:
            return await super().complete(
                system, messages, tools, metrics=data, max_tokens=max_tokens, **kwargs
            )
        finally:
            usage = {key: int(data[key]) for key in USAGE_FIELDS if key in data}
            self.budget.record(self.stage, usage, at, upper, int(data.get("attempts", 0)))


def priced_model():
    config = model_config()
    if not config or httpx.URL(config[1]).host != "api.deepseek.com" or config[2] != "deepseek-flash":
        raise SystemExit("当前计费表适用于官方 DeepSeek deepseek-flash。")
    if os.getenv("LLM_ROUTER_MODEL", "").strip() not in {"", config[2]}:
        raise SystemExit("当前计费表要求 Router 也使用 deepseek-flash。")
    return config


class EvaluationTrace(Trace):
    def __init__(self, config, identity, retry, root_input, *, publish=False):
        super().__init__(config, identity, retry, root_input)
        self.publish = publish

    async def _upload(self):
        if self.publish:
            await super()._upload()


async def read_back(config: TraceConfig, traces, *, attempts=6, exact=False):
    ids = [trace.trace_id for trace in traces]
    started = min(trace.root["started_at_micros"] for trace in traces) // 1000
    query = {
        "workspace_id": config.workspace,
        "start_time": str(started - 60_000),
        "platform_type": "cozeloop",
        "span_list_type": "all_span",
        "page_size": 200,
        "filters": {
            "filter_fields": [
                {
                    "field_name": "trace_id",
                    "field_type": "string",
                    "values": ids,
                    "query_type": "eq" if len(ids) == 1 else "in",
                },
            ]
        },
    }
    found = {trace_id: {} for trace_id in ids}
    required = {trace.trace_id: {s["span_id"] for s in trace.spans} for trace in traces}
    stages = {trace.trace_id: {s["span_name"] for s in trace.spans} for trace in traces}
    async with httpx.AsyncClient(timeout=10, follow_redirects=False, trust_env=False) as client:
        for attempt in range(attempts):
            if attempt:
                await asyncio.sleep(2**attempt)
            response = await client.post(
                str(httpx.URL(config.endpoint).copy_with(path="/v1/loop/spans/search")),
                json={**query, "end_time": str(round(time() * 1000))},
                headers={"Authorization": f"Bearer {config.token}", "Agw-Js-Conv": "str"},
            )
            body = response.json()
            if not response.is_success or body["code"] != 0:
                raise ValueError(f"Trace 查询失败 HTTP {response.status_code} / {body['code']}")
            for span in body["data"].get("spans") or []:
                if span["trace_id"] in found:
                    found[span["trace_id"]][span["span_id"]] = span["span_name"]
            if exact:
                ready = all(required[trace_id] <= set(spans) for trace_id, spans in found.items())
            else:
                ready = all(stages[trace_id] <= set(spans.values()) for trace_id, spans in found.items())
            if ready:
                break
    return {
        trace_id: {
            "spans": sorted(spans.values()),
            "complete": required[trace_id] <= set(spans),
            "stagesComplete": stages[trace_id] <= set(spans.values()),
        }
        for trace_id, spans in found.items()
    }


async def check_saved(config, path, picked):
    wanted = set(picked.split(","))
    saved = {}
    for line in path.read_text(encoding="utf-8-sig").splitlines():
        row = json.loads(line)
        if row.get("id") in wanted:
            spans = row.get("v3", row)["spans"]
            if not spans:
                raise ValueError(f"评测题没有 Trace：{row['id']}")
            for span in spans:
                saved.setdefault(span["trace_id"], []).append(span)
            wanted.remove(row["id"])
    if wanted or not saved:
        raise ValueError(f"找不到完整的待回读记录：{sorted(wanted)}")
    verified = {}
    for index, (trace_id, spans) in enumerate(saved.items()):
        if index:
            await asyncio.sleep(1.1)
        root = next(span for span in spans if span["parent_id"] == "0")
        if root["tags_string"]["environment"] != config.environment:
            raise ValueError("--run 与保存的 Trace 环境不一致")
        trace = SimpleNamespace(trace_id=trace_id, root=root, spans=spans)
        verified.update(await read_back(config, [trace], exact=True))
    return verified
