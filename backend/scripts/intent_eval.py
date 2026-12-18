import argparse
import asyncio
import json
from collections import Counter
from pathlib import Path
from time import perf_counter

import numpy as np

from app.modules.agent.local_intent import IntentEncoder, LocalIntentClassifier
from app.modules.agent.routing import Intent, RemoteIntentClassifier
from app.modules.agent.runtime.model import ModelError, model_timeout

DATA = Path(__file__).resolve().parents[1] / "datasets" / "intent-samples.json"
RESTRICTED = {Intent.PERSONAL, Intent.ACTION, Intent.MIXED}


def row(item):
    label, question, *context = item
    history = []
    if context:
        intent, *titles = context
        history = [{"intent": intent, "references": [{"title": title} for title in titles]}]
    return Intent(label), question, history


def fit(directory, train, validation):
    encoder = IntentEncoder(directory)
    labels = list(Intent)
    targets = np.eye(len(labels), dtype=np.float32)[[labels.index(row(item)[0]) for item in train]]
    features = np.stack([encoder.features(*row(item)[1:]) for item in train])
    similarity = features @ features.T
    weights = features.T @ np.linalg.solve(similarity + np.eye(len(train)) * 0.08, targets)
    scores = np.stack([encoder.features(*row(item)[1:]) for item in validation]) @ weights
    order = np.argsort(-scores, axis=1)
    margins = scores[np.arange(len(scores)), order[:, 0]] - scores[np.arange(len(scores)), order[:, 1]]
    expected = [row(item)[0] for item in validation]

    def quality(threshold):
        actual = [
            labels[index] if margin >= threshold else Intent.CLARIFY
            for index, margin in zip(order[:, 0], margins)
        ]
        pairs = list(zip(expected, actual))
        misroute = sum(left in RESTRICTED and right == Intent.PUBLIC for left, right in pairs)
        return -misroute, sum(left == right for left, right in pairs)

    margin = max([0, *margins.tolist()], key=quality)
    np.savez(
        directory / "linear.npz", labels=[item.value for item in labels], weights=weights, margin=margin
    )


async def evaluate(classifier, items):
    confusion = Counter()
    durations = []
    attempts = 0
    limiter = asyncio.Semaphore(3)

    async def classify(item):
        nonlocal attempts
        expected, question, history = row(item)
        async with limiter:
            start = perf_counter()
            metrics = {}
            try:
                async with model_timeout(30):
                    predicted = await classifier.classify(question, history, metrics=metrics)
            except (ModelError, TimeoutError):
                predicted = "error"
            attempts += metrics.get("attempts", 0)
            durations.append((perf_counter() - start) * 1000)
            confusion[expected, predicted] += 1

    await asyncio.gather(*(classify(item) for item in items))
    return {
        "samples": len(items),
        "correct": sum(count for (left, right), count in confusion.items() if left == right),
        "restrictedSentToRag": sum(
            count
            for (left, right), count in confusion.items()
            if left in RESTRICTED and right == Intent.PUBLIC
        ),
        "publicSentToRag": confusion[Intent.PUBLIC, Intent.PUBLIC],
        "p95Ms": round(float(np.percentile(durations, 95)), 1),
        "httpAttempts": attempts,
        "confusion": {f"{left}->{right}": count for (left, right), count in confusion.items()},
    }


async def main(args):
    data = json.loads(DATA.read_text(encoding="utf-8"))
    if args.local:
        if args.fit:
            fit(args.local, data["train"], data["validation"])
        print(json.dumps({"local": await evaluate(LocalIntentClassifier(args.local), data["test"])}))
    if args.remote:
        classifier = RemoteIntentClassifier.from_env()
        if classifier is None:
            raise SystemExit("配置 LLM_ROUTER_MODEL、LLM_BASE_URL、LLM_API_KEY 后再评测远端分类")
        print(json.dumps({"remote": await evaluate(classifier, data["test"])}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="在独立模拟题上对照语义路由")
    parser.add_argument("--local", type=Path)
    parser.add_argument("--fit", action="store_true")
    parser.add_argument("--remote", action="store_true")
    args = parser.parse_args()
    if not (args.local or args.remote) or args.fit and not args.local:
        parser.error("指定 --local 或 --remote；--fit 需要 --local")
    asyncio.run(main(args))
