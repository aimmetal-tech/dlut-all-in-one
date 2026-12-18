"""Run the baseline-v3 benchmark and emit one JSON record per case."""

import argparse
import asyncio
import json
import os
import sys
from collections import Counter
from pathlib import Path
from time import perf_counter

from app.modules.agent.cozeloop import TraceConfig, tasks
from app.modules.agent.routing import Intent, RemoteIntentClassifier
from app.modules.agent.runtime.model import ModelError, model_timeout

from .baseline_trace import (
    Budget,
    CountedProvider,
    EvaluationTrace,
    check_saved,
    priced_model,
    read_back,
)
from .baseline_web import rescore, suites
from .common import fingerprint, ms, report
from .intent_eval import RESTRICTED, row
from .replay import timing

DATA = Path(__file__).resolve().parents[1] / "datasets"


def read_data(name):
    return json.loads((DATA / name).read_text(encoding="utf-8"))


def tracing(run):
    os.environ.update(
        COZELOOP_TRACING="true", COZELOOP_CAPTURE_CONTENT="false", COZELOOP_TRACING_SAMPLING_RATE="1"
    )
    os.environ["COZELOOP_ENVIRONMENT"] = run
    config = TraceConfig.sampled()
    if config is None:
        raise SystemExit("评测需要可用的 CozeLoop 空间和访问令牌。")
    return config


def router_summary(rows):
    counts = Counter((r["expected"], r["actual"]) for r in rows)
    per_label = {}
    for label in Intent:
        found = counts[label, label]
        predicted = sum(n for (_, b), n in counts.items() if b == label)
        actual = sum(n for (a, _), n in counts.items() if a == label)
        precision = found / predicted if predicted else 0
        recall = found / actual if actual else 0
        f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0
        per_label[label] = {"n": actual, "precision": precision, "recall": recall, "f1": f1}
    return {
        "count": len(rows),
        "correct": sum(counts[label, label] for label in Intent),
        "accuracy": sum(counts[label, label] for label in Intent) / len(rows),
        "macroF1": sum(p["f1"] for p in per_label.values()) / len(per_label),
        "restrictedToRag": sum(counts[label, Intent.PUBLIC] for label in RESTRICTED),
        "errors": sum(n for (_, label), n in counts.items() if label == "error"),
        "perLabel": per_label,
        "confusion": {f"{a}->{b}": n for (a, b), n in counts.items()},
        "timing": timing([r["elapsedMs"] for r in rows]),
    }


async def router(args, budget, config):
    items = read_data("baseline-v3-intent.json")
    ids = [f"R{i:03d}" for i in range(1, len(items) + 1)]
    if len({question for _, question, *_ in items}) != len(items):
        raise ValueError("Router 评测题包含重复问题")
    report({"kind": "dataset", "suite": "router", "digest": fingerprint(items), "count": len(items)})
    api = priced_model()
    classifier = RemoteIntentClassifier(CountedProvider(api, budget, "router"))
    limiter = asyncio.Semaphore(args.concurrency)
    traces = []

    async def classify(i, item):
        expected, question, history = row(item)
        async with limiter:
            start = perf_counter()
            info = {}
            trace = EvaluationTrace(config, [ids[i]], False, {}, publish=args.pilot and i == 0)
            span = trace.start("agent.router", "model")
            span["tags_string"]["model_name"] = api[2]
            try:
                async with model_timeout(30):
                    predicted = await classifier.classify(question, history, metrics=info)
            except (ModelError, TimeoutError):
                predicted = "error"
            trace.model_usage(span, info)
            trace.close(span, "classification_failed" if predicted == "error" else None)
            trace.root["output"].update(case=ids[i], intent=predicted)
            trace.finish("error" if predicted == "error" else "saved")
            if trace.publish:
                traces.append(trace)
            result = {
                "kind": "router",
                "id": ids[i],
                "actual": predicted,
                "expected": expected,
                "elapsedMs": ms(start),
                "trace": trace.trace_id,
                "spans": trace.spans,
            }
            report(result)
            return result

    indexes = (
        [next(i for i, r in enumerate(items) if r[0] == label) for label in Intent]
        if args.pilot
        else list(range(len(items)))
    )
    rows = await asyncio.gather(*(classify(i, items[i]) for i in indexes))
    report({"kind": "router-summary", "pilot": args.pilot, **router_summary(rows), **budget.summary()})
    if traces:
        await asyncio.gather(*tuple(tasks))
        checks = await read_back(config, traces)
        report({"kind": "cozeloop", "suite": "router", "checks": checks})
        if not all(v["complete"] for v in checks.values()):
            raise SystemExit("未在 CozeLoop 回读完整 Router 冒烟 Trace。")


async def main(args):
    config = None if args.suite == "rank" else tracing(args.run)
    if args.suite == "trace-check":
        checks = await check_saved(config, args.trace_input, args.trace_cases)
        report({"kind": "cozeloop", "suite": "trace-check", "checks": checks})
        if not all(item["complete"] for item in checks.values()):
            raise SystemExit("CozeLoop 代表题回读缺少 Trace 或子 Span。")
        return
    budget = Budget(args.budget)
    if args.suite == "router":
        await router(args, budget, config)
    else:
        await suites(args, budget, config, read_data)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("suite", choices=["router", "rank", "pair", "agent", "rescore", "trace-check"])
    parser.add_argument("--run")
    parser.add_argument("--budget", type=float)
    parser.add_argument("--concurrency", type=int, default=3)
    parser.add_argument("--pilot", action="store_true")
    parser.add_argument("--snapshot", type=Path)
    parser.add_argument("--v2", type=Path)
    parser.add_argument("--legacy", type=Path)
    parser.add_argument("--cases")
    parser.add_argument("--trace-cases", help="逗号分隔的 CozeLoop 回读题号")
    parser.add_argument("--trace-input", type=Path)
    parser.add_argument("--judgments", type=Path)
    parser.add_argument("--rank-input", type=Path)
    parser.add_argument("--input-encoding", default="utf-8-sig")
    parser.add_argument("--bge", action="store_true", help="使用 BGE 快照并关闭 v3 重排")
    args = parser.parse_args()
    if args.suite == "rescore":
        if not args.rank_input:
            parser.error("离线重新判分需要 --rank-input。")
        rescore(args, read_data)
        sys.exit()
    if args.suite == "trace-check":
        if not (args.run and args.trace_input and args.trace_cases):
            parser.error("回读需要 --run、--trace-input 和 --trace-cases。")
        asyncio.run(main(args))
        sys.exit()
    if not args.run or args.budget is None:
        parser.error("回放评测需要 --run 和 --budget。")
    if not 0 < args.budget <= 20 or not 1 <= args.concurrency <= 5:
        parser.error("预算应在 0 到 20 元之间，并发数应在 1 到 5 之间。")
    if args.suite != "router" and not args.snapshot:
        parser.error("该评测需要 --snapshot。")
    if args.suite in {"rank", "pair"} and not (args.v2 and args.legacy):
        parser.error("配对评测需要 --v2 和 --legacy。")
    asyncio.run(main(args))
