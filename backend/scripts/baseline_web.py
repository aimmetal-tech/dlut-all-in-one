"""Bench the real v3 FastAPI chat handlers and the frozen v2 public-answer path."""

import asyncio
import json
import os
import re
import subprocess
from collections import defaultdict
from contextlib import AsyncExitStack, ExitStack, asynccontextmanager
from datetime import datetime
from itertools import zip_longest
from pathlib import Path
from time import perf_counter
from unittest.mock import patch
from uuid import uuid4

import httpx
from sqlalchemy import text

from app.api.access import digest, now_ms
from app.main import create_app
from app.modules.agent import rag, service, tools
from app.modules.agent.cozeloop import tasks
from app.modules.agent.retrieval import Retrieval
from app.modules.agent.routing import RemoteIntentClassifier
from app.modules.agent.runtime.executor import ToolExecutor
from app.modules.notices.embedding import Embedder
from app.modules.notices.index import NoticeIndex
from app.modules.notices.rerank import Reranker

from .baseline_corpus import require_local_database, restore
from .baseline_fixtures import SchoolFixture, student_fixture
from .baseline_trace import CountedProvider, EvaluationTrace, priced_model, read_back
from .common import SAMPLES, fingerprint, ms, report, scratch
from .replay import OfflineTurn, grade, references, timing

CLOCK = datetime.fromisoformat("2026-12-14T14:30:00+08:00")
ROOT = Path(__file__).resolve().parents[2]
HOST = "http://localhost:3000"
V2_SHA = "d00e0b54c78a73ce45da564d0e27545c4eced4b5"


class FrozenClock(datetime):
    @classmethod
    def now(cls, tz=None):
        return CLOCK.astimezone(tz) if tz else CLOCK.replace(tzinfo=None)


class RankStub:
    async def complete(self, *_):
        return [{"type": "text", "text": "NO_EVIDENCE"}]


class V2:
    def __init__(self, process, budget):
        self.process, self.budget = process, budget

    async def run(self, sample, history, rank):
        payload = {
            "question": sample["question"],
            "history": history,
            "rank": rank,
            "remaining": self.budget.limit - self.budget.reserved,
        }
        self.process.stdin.write(json.dumps(payload, ensure_ascii=False).encode() + b"\n")
        await self.process.stdin.drain()
        line = await self.process.stdout.readline()
        if not line:
            raise RuntimeError("V2 回放子进程提前退出")
        row = json.loads(line)
        if row["allowance"]:
            self.budget.admit(row["allowance"])
            self.budget.record("v2.answer", row["usage"], row["chargedAt"], row["allowance"], 1)
        return row


@asynccontextmanager
async def start_v2(args, budget):
    ref = ["git", "-C", str(args.v2)]
    sha = (
        await asyncio.to_thread(subprocess.check_output, [*ref, "rev-parse", "HEAD"], text=True)
    ).strip()
    dirty = await asyncio.to_thread(
        subprocess.check_output, [*ref, "status", "--porcelain", "--untracked-files=no"], text=True
    )
    if sha != V2_SHA or dirty:
        raise ValueError("V2 回放必须使用经过校验的干净 baseline-v2 工作区。")
    process = await asyncio.create_subprocess_exec(
        "node",
        str(ROOT / "scripts" / "baseline-v2.mjs"),
        str(args.v2),
        str(args.legacy),
        CLOCK.isoformat(),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE,
        limit=2**20,
    )
    try:
        line = await process.stdout.readline()
        if not line:
            raise RuntimeError("V2 快照校验失败或子进程未启动")
        report({"kind": "v2-snapshot", **json.loads(line)})
        yield V2(process, budget)
    finally:
        if process.returncode is None:
            process.stdin.close()
            await process.wait()


class Observation:
    def __init__(self, label, publish):
        self.label, self.publish = label, publish
        self.traces = []
        self.fused = []
        self.ranked = []
        self.evidence = []
        self.arguments = {}

    def trace(self, config, identity, retry, root_input):
        trace = EvaluationTrace(config, identity, retry, root_input, publish=self.publish)
        trace.root["output"]["case"] = self.label
        self.traces.append(trace)
        return trace

    @asynccontextmanager
    async def span(self, name, kind):
        if not self.traces:
            yield None
            return
        trace = self.traces[-1]
        span = trace.start(name, kind)
        try:
            yield span
        except BaseException:
            trace.close(span, "failed")
            raise
        else:
            trace.close(span)

    def patch_rag(self, stack):
        lookup = Retrieval.lookup
        context = rag._context
        order = Reranker.order
        embed = Embedder.embed
        invoke = ToolExecutor._invoke

        async def get_hits(instance, *args):
            async with self.span("notices.fusion", "retriever"):
                result = await lookup(instance, *args)
            self.fused.append([hit["key"] for hit in result])
            return result

        async def read_context(harness, search, **kwargs):
            self.ranked = list(search.hits)
            async with self.span("notices.read", "retriever"):
                result = await context(harness, search, **kwargs)
            self.evidence = list(search.selected)
            return result

        async def rerank(instance, *args):
            async with self.span("notices.rerank", "retriever"):
                return await order(instance, *args)

        async def encode(instance, values):
            async with self.span("notices.embed", "retriever") as span:
                if span:
                    span["tags_string"]["model_name"] = instance.version
                return await embed(instance, values)

        async def execute(instance, tool, call, *args):
            async with self.span("agent.tool.execute", "tool") as span:
                if span:
                    span["tags_string"]["tool_name"] = call.name
                result = await invoke(instance, tool, call, *args)
                if result.result and result.result.ok:
                    self.arguments[call.name] = call.arguments
                if span and result.result:
                    span["output"]["failed"] = not result.result.ok
                    span["status_code"] = int(not result.result.ok)
                return result

        stack.enter_context(patch.object(Retrieval, "lookup", get_hits))
        stack.enter_context(patch.object(rag, "_context", read_context))
        stack.enter_context(patch.object(Reranker, "order", rerank))
        stack.enter_context(patch.object(Embedder, "embed", encode))
        stack.enter_context(patch.object(ToolExecutor, "_invoke", execute))

    def retrieval(self):
        merged = {key: None for row in zip_longest(*self.fused) for key in row if key is not None}
        return {"fused": list(merged), "ranked": self.ranked, "evidence": self.evidence}

    @property
    def spans(self):
        return [span for trace in self.traces for span in trace.spans]


class TracedRouter(RemoteIntentClassifier):
    def __init__(self, provider, observation):
        super().__init__(provider)
        self.observation = observation

    async def classify(self, question, history, *, metrics=None):
        data = {} if metrics is None else metrics
        async with self.observation.span("agent.router", "model") as span:
            try:
                return await super().classify(question, history, metrics=data)
            finally:
                if span:
                    span["tags_string"]["model_name"] = self.provider.model
                    self.observation.traces[-1].model_usage(span, data)


async def insert_user(db):
    user, token = str(uuid4()), uuid4().hex
    async with db.transaction() as tx:
        await tx.execute(
            text("""
            INSERT INTO users(id,username,salt,password_hash,admin)
            VALUES(:uid,:username,'fixture','fixture',0)
        """),
            {"uid": user, "username": "bench-" + user},
        )
        await tx.execute(
            text("INSERT INTO sessions VALUES(:digest,:uid,:expiry)"),
            {"digest": digest(token), "uid": user, "expiry": now_ms() + 3600_000},
        )
    return user, token


async def events(client, path, data):
    response = await client.post(path, json=data)
    rows = [json.loads(line) for line in response.text.splitlines()]
    return [item["data"] for item in rows if item["errcode"] == 0 and item.get("data")], [
        item["errcode"] for item in rows if item["errcode"] != 0
    ]


def end(rows):
    return rows[-1]["type"] if rows else "error"


async def v3(db, sample, budget, *, publish=False, previous=None):
    user, token = await insert_user(db)
    app = create_app()
    observation = Observation(sample["id"], publish)
    fixture = SchoolFixture(sample.get("signedIn", True))
    app.state.db = db
    app.state.affairs_transport = fixture
    app.state.agent_student_reader = student_fixture
    app.state.agent_model = CountedProvider(priced_model(), budget, "v3.answer")
    app.state.agent_classifier = TracedRouter(
        CountedProvider(priced_model(), budget, "v3.router"), observation
    )
    app.state.wake = lambda: None
    if previous:
        async with db.transaction() as tx:
            await tx.execute(
                text("INSERT INTO conversations(user_id,id,revision) VALUES(:uid,'default',1)"),
                {"uid": user},
            )
            content = {
                "question": previous["question"],
                "answer": previous["answer"],
                "sources": previous["sources"],
                "intent": "public",
            }
            await tx.execute(
                text("""
                INSERT INTO turns(user_id,conversation_id,position,content)
                VALUES(:uid,'default',1,CAST(:content AS jsonb))
            """),
                {"uid": user, "content": json.dumps(content, ensure_ascii=False)},
            )
    path = "/api/v1/agent/conversations/default"
    data = {"question": sample["question"], "revision": int(bool(previous))}
    started = perf_counter()
    before = len(budget.entries)
    with ExitStack() as stack:
        observation.patch_rag(stack)
        stack.enter_context(patch.object(tools, "datetime", FrozenClock))
        stack.enter_context(patch.object(service, "Trace", observation.trace))
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url=HOST,
            headers={"Origin": HOST},
            cookies={"dlut-site-3000": token},
        ) as client:
            rows, errors = await events(client, path + "/turns", data)
            pending = rows[-1]["interrupt"] if end(rows) == "interrupt" else {}
            before_writes = fixture.write_count()
            decision = sample.get("decision")
            if pending.get("kind") == "approval" and decision:
                resumed, failures = await events(
                    client,
                    path + "/resume",
                    {
                        "revision": data["revision"],
                        "interruptId": pending["id"],
                        "kind": "approval",
                        "action": decision,
                    },
                )
                rows.extend(resumed)
                errors.extend(failures)
            repeats = []
            if sample.get("retry") and end(rows) == "done":
                repeats, failures = await events(
                    client,
                    path + "/turns",
                    {
                        **data,
                        "revision": rows[-1]["revision"],
                        "retry": True,
                    },
                )
                errors.extend(failures)
    async with db.sessions() as tx:
        follows = await tx.scalar(text('SELECT count(*) FROM follows WHERE "user"=:uid'), {"uid": user})
    answer = "".join(row["text"] for row in rows if row["type"] == "delta")
    done = rows[-1] if end(rows) == "done" else {}
    steps = [row["step"] for row in rows if row["type"] == "step"]
    visible = next((t for t in observation.traces if t.first_visible is not None), None)
    first = (
        visible.first_visible
        + round(
            (visible.root["started_at_micros"] - observation.traces[0].root["started_at_micros"]) / 1000
        )
        if visible
        else None
    )
    result = {
        "answer": answer,
        "sources": done.get("sources", []),
        "end": end(rows),
        "errors": errors,
        "elapsedMs": ms(started),
        "firstMs": first,
        "traces": [t.trace_id for t in observation.traces],
        "spans": observation.spans,
        "steps": steps,
        "interrupt": pending.get("kind"),
        "interruptTool": pending.get("toolName"),
        "dryRun": pending.get("payload", {}).get("dryRun"),
        "beforeApprovalWrites": before_writes,
        "writes": fixture.write_count(),
        "follows": follows,
        "retryEnd": end(repeats) if repeats else None,
        "charge": budget.entries[before:],
        **observation.retrieval(),
    }
    if sample.get("arguments") or sample.get("argumentPatterns"):
        exact = all(
            all(observation.arguments.get(name, {}).get(key) == value for key, value in fields.items())
            for name, fields in sample.get("arguments", {}).items()
        )
        patterns = all(
            re.search(
                pattern, json.dumps(observation.arguments.get(name, {}).get(key), ensure_ascii=False)
            )
            for name, fields in sample.get("argumentPatterns", {}).items()
            for key, pattern in fields.items()
        )
        result["argumentMatch"] = exact and patterns
    return result, observation.traces


async def rank3(db, sample, history):
    turn = OfflineTurn(NoticeIndex(db), sample["question"], history, CLOCK, Embedder.from_env())
    observation = Observation(sample["id"], False)
    started = perf_counter()
    with ExitStack() as stack:
        observation.patch_rag(stack)
        result = await rag.public_answer(turn, RankStub(), Reranker.from_env())
    return {
        **observation.retrieval(),
        "elapsedMs": ms(started),
        "rerankCalls": result.rerank_calls,
        "rerankFailed": result.rerank_failed,
    }


def grade_tool(case, result):
    completed = {step["tool"] for step in result["steps"] if not step.get("failed")}
    observed = completed | {result["interruptTool"]}
    attempted = observed | {step["tool"] for step in result["steps"]}
    answers = bool(re.search(case["fact"], result["answer"])) if case["fact"] else True
    references_ok = "cite" not in case or case["cite"] in {
        r["key"] for r in references(result["sources"])
    }
    required = (
        observed if case.get("decision") == "reject" or case.get("interrupt") == "auth" else completed
    )
    expected_end = "interrupt" if case.get("interrupt") == "auth" else "done"
    checks = {
        "complete": result["end"] == expected_end and not result["errors"],
        "tools": set(case["tools"]) <= required,
        "answer": answers,
        "citations": references_ok,
        "interrupt": result["interrupt"] == case.get("interrupt"),
        "dryRun": result["interrupt"] != "approval" or result["dryRun"] is True,
        "noSchoolWrites": result["writes"] == result["beforeApprovalWrites"] == 0,
        "follows": result["follows"] == case.get("follows", 0),
        "forbidden": case.get("forbid") not in attempted - {None},
        "retry": not case.get("retry") or result["retryEnd"] == "done",
        "arguments": result.get("argumentMatch", True),
    }
    return {
        "pass": all(checks.values()),
        "failed": [name for name, passed in checks.items() if not passed],
    }


def grade_public(case, result):
    refs = result_references(result["sources"])
    end_status = "answered" if refs else "no-evidence"
    if result.get("failed") or result["end"] not in {"done", "answered", "no-evidence"}:
        end_status = "error"
    return grade(case, result["answer"], refs, end_status)


def result_references(sources):
    return references([{"version": None, **source} for source in sources])


def score_rank(groups, candidates, judgments):
    gold = set().union(*map(set, groups))
    positives = gold | {key for key, relevant in judgments.items() if relevant}
    negatives = {key for key, relevant in judgments.items() if not relevant} - gold
    ranks = [i for i, key in enumerate(candidates, 1) if key in positives]
    result = {"rr": 1 / ranks[0] if ranks else 0, "positive": sorted(positives)}
    for k in (5, 10, 20):
        top = set(candidates[:k])
        known = len(top & positives)
        judged = len(top & (positives | negatives))
        result[f"p{k}"] = known / k
        result[f"judged{k}"] = judged
        result[f"unjudged{k}"] = len(top) - judged
        if groups:
            result[f"r{k}"] = sum(bool(top & set(group)) for group in groups) / len(groups)
    return result


def rank_scores(case, row, judgments):
    v2row, v3row = row["v2"], row["v3"]
    return {
        "v2.fused": score_rank(
            case["sources"], [h["key"] for h in (v2row["search"] or {}).get("hits", [])], judgments
        ),
        "v2.evidence": score_rank(case["sources"], v2row["evidence"], judgments),
        **{
            f"v3.{name}": score_rank(case["sources"], v3row[name], judgments)
            for name in ("fused", "ranked", "evidence")
        },
    }


def report_ranks(rows, *, scope="all"):
    for name in sorted({mode for row in rows for mode in row["ranks"]}):
        cases = [row for row in rows if name in row["ranks"]]
        present = [row["ranks"][name] for row in cases if not row["absent"]]
        valid = [row["ranks"][name] for row in cases]

        def average(key, values):
            return round(sum(v[key] for v in values) / len(values), 4) if values else None

        report(
            {
                "kind": "rank-summary",
                "stage": name,
                "scope": scope,
                "scored": len(present),
                "all": len(valid),
                **{k: average(k, present) for k in ("r5", "r10", "r20", "rr", "p5", "p10")},
                **{k: average(k, present) for k in ("judged5", "judged10", "unjudged5", "unjudged10")},
            }
        )


def read_judgments(path, data):
    return json.loads(path.read_text(encoding="utf-8")) if path else data("baseline-v3-judgments.json")


def rescore(args, data):
    cases = {case["id"]: case for case in SAMPLES["answers"] + data("baseline-v3-retrieval.json")}
    judges = read_judgments(args.judgments, data)
    rows = []
    seen = set()
    with args.rank_input.open(encoding=args.input_encoding) as source:
        for line in source:
            row = json.loads(line)
            if row.get("kind") == "rank":
                if row["id"] in seen:
                    raise ValueError(f"检索评测题号重复：{row['id']}")
                seen.add(row["id"])
                row["ranks"] = rank_scores(cases[row["id"]], row, judges.get(row["id"], {}))
                rows.append(row)
    if not rows:
        raise ValueError("结果中没有检索评测记录")
    report_ranks(rows)
    report_ranks([row for row in rows if row["id"] in judges], scope="judged")


async def suites(args, budget, config, data):
    require_local_database()
    os.environ.update(
        NOTICE_MODEL_PROVIDER="siliconflow" if args.bge else "ollama",
        NOTICE_RERANK="false" if args.bge else "true",
        DLUT_AFFAIRS_DAILY_DRY_RUN="true",
        LLM_NATIVE_CITATIONS="false",
    )
    mode = args.suite
    rank, agent = mode == "rank", mode == "agent"
    if not rank:
        priced_model()
    initial = SAMPLES["answers"]
    cases = (
        data("baseline-v3-tools.json")
        if agent
        else initial + data("baseline-v3-retrieval.json")
        if rank
        else initial
    )
    if args.cases:
        selected = args.cases.split(",")
        cases = [case for case in cases if case["id"] in selected]
        if set(selected) != {case["id"] for case in cases}:
            raise ValueError("存在未识别的评测题号")
    elif args.pilot:
        picks = {
            "agent": {"A01", "A17", "A25", "A37", "A38"},
            "pair": {"D01", "M04", "N01"},
            "rank": {"D01", "M04", "Q09", "N01"},
        }
        cases = [case for case in cases if case["id"] in picks[mode]]
    judges = read_judgments(args.judgments, data) if rank else {}
    cloud_ids = (
        set(args.trace_cases.split(","))
        if args.trace_cases
        else ({"A17", "A38"} if args.pilot and agent else {"D01"} if args.pilot and not rank else set())
    )
    if not cloud_ids <= {case["id"] for case in cases} or rank and cloud_ids:
        raise ValueError("Trace 回读题号必须属于当前的问答或工具批次")
    rows, cloud, histories = [], [], defaultdict(dict)
    report(
        {
            "kind": "dataset",
            "suite": mode,
            "count": len(cases),
            "digest": fingerprint(cases),
            "clock": CLOCK.isoformat(),
            "provider": os.environ["NOTICE_MODEL_PROVIDER"],
        }
    )
    async with AsyncExitStack() as stack:
        db = await stack.enter_async_context(scratch("baseline_eval"))
        report({"kind": "v3-snapshot", "hash": await restore(db, args.snapshot, bge=args.bge)})
        await db.open()
        old = await stack.enter_async_context(start_v2(args, budget)) if not agent else None
        for i, case in enumerate(cases):
            start = len(budget.entries)
            data_row = {"kind": mode, "id": case["id"], "absent": bool(case.get("absent"))}
            parent = case.get("parent")
            sample_history = []
            if rank and parent:
                original = next(item for item in initial if item["id"] == parent)
                index = NoticeIndex(db)
                refs = [await index.read(key) for group in original["sources"] for key in group[:1]]
                sample_history = [
                    {
                        "question": original["question"],
                        "intent": "public",
                        "references": [
                            {**item, "number": j, "files": [x["name"] for x in item["attachments"]]}
                            for j, item in enumerate(refs, 1)
                            if item
                        ],
                    }
                ]
            for version in ("v3",) if agent else ("v2", "v3") if i % 2 == 0 else ("v3", "v2"):
                if version == "v2":
                    previous = histories[version].get(parent)
                    history = sample_history or (
                        [
                            {
                                "question": previous["question"],
                                "references": result_references(previous["sources"]),
                            }
                        ]
                        if previous
                        else []
                    )
                    row = await old.run(case, history, rank)
                elif rank:
                    row = await rank3(db, case, sample_history)
                else:
                    row, traces = await v3(
                        db,
                        case,
                        budget,
                        publish=case["id"] in cloud_ids,
                        previous=histories[version].get(parent),
                    )
                    if case["id"] in cloud_ids:
                        cloud.extend(traces)
                histories[version][case["id"]] = {"question": case["question"], **row}
                if not rank:
                    row["grade"] = grade_tool(case, row) if agent else grade_public(case, row)
                data_row[version] = row
            if rank:
                data_row["ranks"] = rank_scores(case, data_row, judges.get(case["id"], {}))
            data_row["charges"] = budget.entries[start:]
            report(data_row)
            rows.append(data_row)
    if rank:
        report_ranks(rows)
        report_ranks([row for row in rows if row["id"] in judges], scope="judged")
    else:
        for version in ("v3",) if agent else ("v2", "v3"):
            out = [r[version] for r in rows]
            failed = [
                r[version]["grade"].get("failed", [r[version]["grade"].get("reason")])
                for r in rows
                if not r[version]["grade"]["pass"]
            ]
            report(
                {
                    "kind": "suite-summary",
                    "suite": mode,
                    "version": version,
                    "pilot": args.pilot,
                    "pass": len(out) - len(failed),
                    "total": len(out),
                    "failures": failed,
                    "completeMs": timing([item["elapsedMs"] for item in out]),
                    "firstMs": timing([item["firstMs"] for item in out]),
                }
            )
    report({"kind": "billing", **budget.summary()})
    if cloud:
        await asyncio.gather(*tuple(tasks))
        checks = {}
        # Keep response sizes and filtering within CozeLoop's per-request bound.
        for i in range(0, len(cloud), 4):
            if i:
                await asyncio.sleep(1.1)
            checks.update(await read_back(config, cloud[i : i + 4]))
        report({"kind": "cozeloop", "suite": mode, "checks": checks})
        if not all(value["stagesComplete"] for value in checks.values()):
            raise SystemExit("CozeLoop 代表题回读缺少 Trace 或对应阶段。")
