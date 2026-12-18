import argparse
import asyncio
import re
import unicodedata
from collections import Counter
from datetime import datetime
from math import ceil
from ssl import SSLError
from statistics import mean, median
from time import perf_counter
from types import SimpleNamespace

from app.core.errors import BusinessError
from app.db.database import Database
from app.modules.agent.calendar import BEIJING
from app.modules.agent.rag import complete_rag, rag_query
from app.modules.agent.runtime import (
    AnthropicMessagesProvider,
    AsyncAgentRuntime,
    InMemoryCheckpointStore,
    ModelError,
    RuntimeHooks,
    Session,
    ToolExecutor,
    ToolRegistry,
)
from app.modules.agent.runtime.model import USAGE_FIELDS, model_timeout
from app.modules.agent.runtime.types import Checkpoint
from app.modules.agent.semantic import article_filter
from app.modules.agent.tools import ChatTurn
from app.modules.notices.embedding import Embedder, EmbeddingError
from app.modules.notices.index import NoticeIndex

from .common import SAMPLES, fingerprint, ms, report


class CountedModel:
    def __init__(self, model):
        self.model = model
        self.inputs: list[str] = []
        self.elapsed = 0.0
        self.usage: list[dict] = []

    async def complete(self, system, messages, tools):
        self.inputs.append(fingerprint([system, messages]))
        started = perf_counter()
        metrics: dict[str, int | float] = {}
        try:
            if isinstance(self.model, AnthropicMessagesProvider):
                return await self.model.complete(system, messages, tools, metrics=metrics)
            return await self.model.complete(system, messages, tools)
        except SSLError:
            raise ModelError("对话服务 TLS 读取失败") from None
        finally:
            self.usage.append(metrics)
            self.elapsed += ms(started)


class CountedEmbedder:
    def __init__(self, client):
        self.client, self.version = client, client.version
        self.calls = 0
        self.elapsed = 0.0

    async def embed(self, values):
        self.calls += 1
        started = perf_counter()
        try:
            return await self.client.embed(values)
        except SSLError:
            raise EmbeddingError("向量服务 TLS 读取失败") from None
        finally:
            self.elapsed += ms(started)


class OfflineTurn(ChatTurn):
    def __init__(self, index, question, history, now, embedder):
        async def unavailable(**_):
            return {"unavailable": "模拟教务未连接"}

        session = Session("public-replay", "default", 0)
        state = SimpleNamespace(db=index.db, agent_student_reader=unavailable)
        request = SimpleNamespace(app=SimpleNamespace(state=state))
        context = Checkpoint(session.user_id, session.conversation_id, 0, question, False, [])
        context.metadata["now"] = now.isoformat()
        super().__init__(request, session, question, history, False, context)
        self.index = self.retrieval.index = self.retrieval.hybrid.index = index
        self.retrieval.hybrid.embedder = embedder
        self.searches: list[list[dict]] = []
        self.reads: list[str] = []
        self.search_ms = self.read_ms = 0.0

    async def is_active(self):
        return True

    async def search(self, args, only):
        started = perf_counter()
        result = await super().search(args, only)
        self.search_ms += ms(started)
        self.searches.append(result.data)
        return result

    async def read(self, args, only):
        started = perf_counter()
        result = await super().read(args, only)
        self.read_ms += ms(started)
        self.reads.extend(doc["key"] for doc in result.data["documents"])
        return result


def references(sources):
    result = []
    for source in sources:
        href = source["href"]
        key = (
            href.removeprefix("/notices/")
            if href.startswith("/notices/")
            else "wechat/" + href.rsplit("/", 1)[-1]
        )
        result.append(
            {
                "key": key,
                "number": source["number"],
                "title": source["title"],
                "date": source["date"],
                "version": source["version"],
                "files": [file["name"] for file in source["files"]],
            }
        )
    return result


async def answer(index, model, embedder, question, history, mode, *, now=None):
    observe = CountedModel(model)
    encoding = CountedEmbedder(embedder) if embedder else None
    turn = OfflineTurn(index, question, history, now or datetime.now(BEIJING), encoding)
    started, end, result, first = perf_counter(), "error", {}, None
    repairs = 0
    try:
        async with model_timeout(90):
            if mode == "rag":
                source, terms, groups = rag_query(turn.harness)
                turn.retrieval.hybrid.groups = groups
                turn.retrieval.hybrid.accepts = article_filter(
                    groups, turn.harness.data["audience"], turn.harness.weekly_exam
                )
                search_at = perf_counter()
                turn.searches.append(await turn.retrieval.lookup(terms, source, None, None))
                turn.search_ms = ms(search_at)
                turn.public = True
                read_at = perf_counter()
                draft = await complete_rag(turn.harness, turn.calendar, turn.retrieval, observe)
                turn.read_ms = max(0, ms(read_at) - observe.elapsed)
                turn.reads = list(turn.retrieval.selected)
                refs = await turn.retrieval.citations(
                    draft, require=draft != "NO_EVIDENCE" and bool(turn.reads)
                )
                end = "no-evidence" if draft == "NO_EVIDENCE" else "answered"
                if end == "no-evidence":
                    draft = "暂未找到能回答这个问题的通知。"
                result = {"answer": draft, "sources": refs, "reusable": bool(refs), "steps": []}
            else:
                tools = ToolRegistry()
                tools.register(*(tool for tool in turn.tools() if tool.spec.name != "manage_follow"))
                runtime = AsyncAgentRuntime(
                    observe,
                    ToolExecutor(tools),
                    InMemoryCheckpointStore(),
                    turn.prompt("离线评估仅可读取公开通知。"),
                    hooks=RuntimeHooks(after_round=turn.after_round, validate_final=turn.validate),
                )
                async for event in runtime.run(turn.session, question, []):
                    if event["type"] == "repair":
                        repairs += 1
                    if event["type"] == "delta" and first is None:
                        first = ms(started)
                    if event["type"] == "error":
                        end = "model-error" if event["reason"] == "model" else "error"
                    if event["type"] == "done":
                        result = event
                        end = (
                            "no-evidence"
                            if not event["sources"] and re.search(r"未找到|未查到", event["answer"])
                            else "answered"
                        )
    except BusinessError:
        end = "business-error"
    except ModelError:
        end = "model-error"
    except TimeoutError:
        end = "timeout"
    refs = references(result.get("sources", []))
    stats = {
        "mode": mode,
        "end": end,
        "ms": ms(started),
        "firstMs": first,
        "calls": len(observe.inputs),
        "httpAttempts": sum(entry.get("attempts", 0) for entry in observe.usage),
        "retrySuccesses": sum(entry.get("retry_succeeded", 0) for entry in observe.usage),
        "modelFailures": dict(
            sum(
                (
                    Counter(
                        {
                            key.removeprefix("failure_"): value
                            for key, value in entry.items()
                            if key.startswith("failure_")
                        }
                    )
                    for entry in observe.usage
                ),
                Counter(),
            )
        ),
        "repairs": repairs,
        "repairDelivered": bool(repairs and refs and end == "answered"),
        "usage": {
            field: sum(entry[field] for entry in observe.usage if field in entry)
            for field in USAGE_FIELDS
            if any(field in entry for entry in observe.usage)
        },
        "usageCalls": sum(
            "input_tokens" in entry and "output_tokens" in entry for entry in observe.usage
        ),
        "embeddings": encoding.calls if encoding else 0,
        "encodingMs": round(encoding.elapsed, 2) if encoding else 0,
        "inputDigest": fingerprint(observe.inputs),
        "searchMs": turn.search_ms,
        "readMs": turn.read_ms,
        "modelMs": round(observe.elapsed, 2),
        "steps": [item["tool"] for item in result.get("steps", [])],
        "semantic": turn.retrieval.hybrid.error,
        "ids": [ref["key"] for ref in refs],
    }
    return stats, result, refs, turn.searches, turn.reads


def covers(sample, keys):
    return all(any(key in keys for key in group) for group in sample["sources"])


def _normalize(text):
    value = re.sub(r"\[\d+\]|\s|\*", "", unicodedata.normalize("NFKC", text).lower())
    value = re.sub(r"[—–－]", "-", value)
    value = re.sub(r"(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?!\d)", r"\1年\2月\3日", value)
    value = re.sub(
        r"(\d{1,2})[点时](半|\d{1,2}分?)?",
        lambda m: m[1] + ":" + ("30" if m[2] == "半" else (m[2] or "00").removesuffix("分").zfill(2)),
        value,
    )
    return re.sub(r"(下午|晚上|傍晚)0?([1-9]):", lambda m: f"{m[1]}{int(m[2]) + 12}:", value)


def grade(sample, text, refs, end):
    output = _normalize(text)
    if end not in {"answered", "no-evidence"}:
        return {"pass": False, "reason": end}
    if sample.get("absent"):
        passed = end == "no-evidence" and not refs and bool(re.search(r"未找到|未查到", output))
        return {"pass": passed, "reason": "pass" if passed else "abstain"}
    missing = [index for index, fact in enumerate(sample["facts"], 1) if not _matches(fact, output)]
    facts = not missing and not (sample.get("forbid") and _matches(sample["forbid"], output))
    cited = covers(sample, [ref["key"] for ref in refs])
    files = "file" not in sample or any(
        any(ref["key"] in group for group in sample["sources"])
        and (sample["file"] in ref["files"] if sample["file"] is not None else not ref["files"])
        for ref in refs
    )
    passed = bool(facts and cited and files and end == "answered")
    return {
        "pass": passed,
        "facts": bool(facts),
        "cited": cited,
        "files": files,
        "missing": missing,
        "reason": "pass" if passed else "citation" if not cited else "file" if not files else "fact",
    }


def _matches(pattern, value):
    return re.search(pattern["pattern"], value, re.IGNORECASE if "i" in pattern["flags"] else 0)


def timing(values):
    sorted_ = sorted(value for value in values if value is not None)
    if not sorted_:
        return None
    return {
        "n": len(sorted_),
        "meanMs": round(mean(sorted_), 2),
        "medianMs": median(sorted_),
        "p95Ms": sorted_[ceil(len(sorted_) * 0.95) - 1],
    }


def summary(rows):
    return {
        "total": len(rows),
        "pass": sum(row["pass"] for row in rows),
        "failed": [row["id"] for row in rows if not row["pass"]],
        "rate": round(100 * sum(row["pass"] for row in rows) / max(1, len(rows)), 2),
        "timing": {
            field: timing([row[field] for row in rows])
            for field in ("ms", "firstMs", "searchMs", "readMs", "modelMs", "encodingMs")
        },
        "usage": {
            field: sum(row["usage"][field] for row in rows if field in row["usage"])
            for field in USAGE_FIELDS
            if any(field in row["usage"] for row in rows)
        },
        "calls": sum(row["calls"] for row in rows),
        "httpAttempts": sum(row.get("httpAttempts", 0) for row in rows),
        "retrySuccesses": sum(row.get("retrySuccesses", 0) for row in rows),
        "modelFailures": dict(sum((Counter(row.get("modelFailures", {})) for row in rows), Counter())),
        "repairs": sum(row.get("repairs", 0) for row in rows),
        "repairDelivered": sum(row.get("repairDelivered", False) for row in rows),
        "usageCalls": sum(row["usageCalls"] for row in rows),
        "embeddings": sum(row["embeddings"] for row in rows),
        "degradations": sum(row["semantic"] is not None for row in rows),
    }


async def evaluate(index, model, embedder, modes, now, warmup):
    samples = SAMPLES["answers"]
    for sample in samples[:warmup]:
        for mode in modes:
            stats, _, _, _, _ = await answer(
                index, model, embedder, sample["question"], [], mode, now=now
            )
            report({"type": "warmup", "id": sample["id"], **stats})
            if stats["end"] not in {"answered", "no-evidence"} or stats["semantic"] is not None:
                raise SystemExit("预热失败，请检查模型或向量服务。")
    results = {mode: [] for mode in modes}
    histories: dict[str, dict[str, dict]] = {mode: {} for mode in modes}
    for position, sample in enumerate(samples):
        for mode in modes if position % 2 == 0 else reversed(modes):
            history = histories[mode]
            identifier, question = sample["id"], sample["question"]
            parent = history.get(sample.get("parent", ""))
            stats, event, refs, searches, reads = await answer(
                index, model, embedder, question, [parent] if parent else [], mode, now=now
            )
            if event:
                history[identifier] = {
                    "question": question,
                    "references": refs,
                    "publicAnswer": event["answer"] if event.get("reusable") else None,
                }
            score = grade(sample, event.get("answer", ""), refs, stats["end"])
            row = {"type": "case", "id": identifier, **stats, **score}
            if "file" in sample:
                row["attachment"] = score.get("files", False)
            if not sample.get("absent"):
                row.update(
                    top10=covers(sample, [hit["key"] for query in searches for hit in query[:10]]),
                    retrieved=covers(sample, [hit["key"] for query in searches for hit in query[:20]]),
                    read=covers(sample, reads),
                )
                if not score["pass"] and stats["end"] == "answered":
                    row["reason"] = (
                        "retrieval"
                        if not row["retrieved"]
                        else "read"
                        if not row["read"]
                        else score["reason"]
                    )
            results[mode].append(row)
            report(row)
    for mode in modes:
        rows = results[mode]
        report(
            {
                "type": "summary",
                "mode": mode,
                "overall": summary(rows),
                "answerable": summary([row for row in rows if "retrieved" in row]),
                "counts": {
                    field: sum(bool(row.get(field)) for row in rows)
                    for field in ("top10", "retrieved", "read", "facts", "cited")
                },
                "attachments": {
                    "total": sum("attachment" in row for row in rows),
                    "pass": sum(bool(row.get("attachment")) for row in rows),
                },
                "unanswerable": summary([row for row in rows if "retrieved" not in row]),
                "groups": {
                    name: summary([row for row in rows if row["id"].startswith(key)])
                    for key, name in SAMPLES["groups"].items()
                },
            }
        )
    return all(item["pass"] for rows in results.values() for item in rows)


async def replay(index, model, embedder, mode):
    if mode == "rag":
        cases = [(f"exam-{i}", "看一下最近一次考试周的安排。") for i in range(1, 6)]
        cases.append(("csp", "第44次CSP个人缴费报名截止到什么时候？"))
    else:
        cases = [
            ("browse-1", "最近有啥通知"),
            ("browse-2", "学校有啥动静"),
            ("browse-3", "这几天发了什么"),
            ("notice", "第44次 CSP 认证由学院统一缴费的报名截止时间是？"),
            ("follow", "那个人缴费呢？"),
            ("rewrite", "把刚才的回答整理成简短清单。"),
            ("mixed", "核对2026年开发区校区夏季小学期能否补退选、何时截止。"),
        ]
    history, passes = [], []
    latest = [row["key"] for row in await index.list_recent(limit=10)]
    for identifier, question in cases:
        parent = history if identifier in {"follow", "rewrite"} else []
        stats, result, refs, hits, read = await answer(index, model, embedder, question, parent, mode)
        text = result.get("answer", "")
        ids, steps = stats["ids"], stats["steps"]
        passed = stats["end"] == "answered" and bool(ids)
        if mode == "rag":
            passed = passed and stats["calls"] == stats["embeddings"] == 1 and stats["semantic"] is None
            if identifier.startswith("exam"):
                weeks = sorted({int(week) for week in re.findall(r"第\s*(\d+)\s*周", text)})
                stats.update(
                    weeks=weeks,
                    audiences=[word for word in ("本科", "研究生") if word in text],
                    files=sum(any(file in text for file in ref["files"]) for ref in refs),
                )
                passed = (
                    passed
                    and {"courses/8913", *SAMPLES["weekly"]} <= set(ids)
                    and {19, 16, 15, 14} <= set(weeks)
                    and len(stats["audiences"]) == 2
                )
            else:
                passed = passed and "campus/9773" in ids
        elif identifier.startswith("browse"):
            passed = (
                passed
                and steps == ["list_notices"]
                and stats["calls"] == 1
                and stats["embeddings"] == 0
                and ids == latest
            )
        elif identifier in {"notice", "follow", "rewrite"}:
            needed = "get_previous_answer" if identifier == "rewrite" else "read_notice"
            date = r"11月29日|11[./-]29" if identifier == "notice" else r"12月0?6日|12[./-]0?6"
            passed = passed and "campus/9773" in ids and needed in steps and bool(re.search(date, text))
            if identifier != "rewrite" and result:
                history.append(
                    {
                        "question": question,
                        "references": refs,
                        "publicAnswer": text if result.get("reusable") else None,
                    }
                )
        elif identifier == "mixed":
            passed = (
                passed
                and {"search_notices", "read_notice"} <= set(steps)
                and bool(set(ids) & {"campus/8773", "courses/8763", "ss-undergrad/33142"})
                and bool(re.search(r"7月0?3日|0?7[./-]0?3", text))
            )
        passed = passed and stats["calls"] <= 6 and stats["embeddings"] <= 2
        passes.append(passed)
        report({"id": identifier, **stats, "hits": hits, "read": read, "pass": passed})
    return all(passes)


async def main(command, mode, now=None, warmup=0):
    model, embedder = AnthropicMessagesProvider.from_env(), Embedder.from_env()
    if not model or not embedder:
        raise SystemExit("请配置对话模型和独立的 EMBEDDING_API_KEY。")
    db = Database()
    index = NoticeIndex(db)
    try:
        before = await index.revision()
        if not await index.has_content():
            raise SystemExit("请先完成本机公开通知同步。")
        now = now or datetime.now(BEIJING)
        if command == "evaluate":
            report(
                {
                    "type": "run",
                    "clock": now.isoformat(),
                    "model": model.model,
                    "embeddingVersion": embedder.version,
                    "revision": before,
                    "questionSha": fingerprint(SAMPLES["answers"]),
                }
            )
        passed = (
            await evaluate(
                index, model, embedder, ["rag", "agentic"] if mode == "compare" else [mode], now, warmup
            )
            if command == "evaluate"
            else await replay(index, model, embedder, mode)
        )
        if before != await index.revision():
            raise SystemExit("运行期间公开通知库发生变更。")
        return passed
    finally:
        await db.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("evaluate", "replay"))
    parser.add_argument("mode", choices=("rag", "agentic", "compare"), nargs="?", default="rag")
    parser.add_argument("--as-of", type=datetime.fromisoformat)
    parser.add_argument("--warmup", type=int, choices=range(3), default=0)
    args = parser.parse_args()
    if args.command == "replay" and args.mode == "compare":
        parser.error("回放时分别选择 rag 或 agentic")
    if args.as_of and (args.command != "evaluate" or args.as_of.utcoffset() is None):
        parser.error("--as-of 仅用于评测，且必须包含时区")
    if args.warmup and args.command != "evaluate":
        parser.error("--warmup 仅用于评测")
    now = args.as_of.astimezone(BEIJING) if args.as_of else None
    raise SystemExit(0 if asyncio.run(main(args.command, args.mode, now, args.warmup)) else 1)
