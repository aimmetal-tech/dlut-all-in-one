import argparse
import asyncio
import json
from array import array
from datetime import datetime
from pathlib import Path
from time import perf_counter

from sqlalchemy import text

from app.db.database import Database
from app.modules.agent.calendar import academic_calendar, notice_scope
from app.modules.agent.harness import build_harness
from app.modules.agent.rag import rag_query
from app.modules.agent.semantic import THRESHOLD, HybridSearch
from app.modules.notices.bm25 import Query, normalize
from app.modules.notices.embedding import (
    LEGACY_VERSION,
    VERSION,
    Embedder,
    notice_model_provider,
    query_input,
)
from app.modules.notices.index import NoticeIndex
from app.modules.school.session import data_directory

from .common import SAMPLES, fingerprint, metrics, ms, ranks, report, scratch
from .replay import answer, timing

SNAPSHOT = data_directory() / "benchmarks" / "postgres-v1"
CLOCK = datetime.fromisoformat("2026-12-14T14:30:00+08:00")
ALIASES = {
    "考试周": ["期末考试", "考试安排", "校内本科考试"],
    "本科生考试": ["本科考试"],
    "本科考试": ["本科生考试"],
    "形策": ["形势与政策"],
    "补退选": ["补选", "退选"],
}


async def save_snapshot(db, path):
    async with db.sessions() as tx:
        snapshot = (
            (
                await tx.execute(
                    text("""
            SELECT (SELECT json_agg(n ORDER BY key) FROM notices n WHERE version IS NOT NULL AND NOT stale) AS docs,
                   (SELECT json_agg(p ORDER BY key,part,position) FROM passages p
                     JOIN notices USING(key,version) WHERE NOT stale) AS parts
        """)
                )
            )
            .mappings()
            .one()
        )
    data = dict(snapshot)
    version = LEGACY_VERSION if notice_model_provider() == "siliconflow" else VERSION
    if (
        not data["docs"]
        or not data["parts"]
        or any(row["model"] != version or not row["embedding"] for row in data["parts"])
    ):
        raise SystemExit("请先完成公开通知和当前嵌入模型的向量同步。")
    sha = fingerprint(data)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with path.open("x", encoding="utf-8") as output:
        json.dump({"hash": sha, "data": data}, output, ensure_ascii=False, separators=(",", ":"))
    report({"hash": sha, "articles": len(data["docs"]), "passages": len(data["parts"])})
    return True


class Probe:
    def __init__(self, embedding, version):
        self.vector = array("f", json.loads(embedding))
        self.version = version

    async def embed(self, _):
        return [self.vector]


class StubModel:
    async def complete(self, *args):
        return [{"type": "text", "text": "已核对原文。[1]"}]


async def benchmark(path, mode):
    snapshot = json.loads(path.read_text(encoding="utf-8"))
    data = snapshot["data"]
    if fingerprint(data) != snapshot["hash"]:
        raise SystemExit("公开快照校验失败。")
    embedder = Embedder.from_env() if mode == "rank" else None
    if mode == "rank" and not embedder:
        raise SystemExit("rank 需要可用的嵌入服务。")
    if embedder and any(part["model"] != embedder.version for part in data["parts"]):
        raise SystemExit("快照的向量模型与当前嵌入模型不同，请导出新快照。")
    campus = [
        sample for sample in SAMPLES["answers"] if not sample.get("parent") and not sample.get("absent")
    ]
    cases = campus[:1] if mode == "smoke" else campus + SAMPLES["software"]
    async with scratch("benchmark") as db:
        async with db.transaction() as tx:
            await tx.execute(
                text(
                    "INSERT INTO notices SELECT * FROM json_populate_recordset(NULL::notices,CAST(:data AS json))"
                ),
                {"data": json.dumps(data["docs"], ensure_ascii=False)},
            )
            await tx.execute(
                text("""
                INSERT INTO notice_versions(id,key,hash,observed,kind,silent,snapshot) OVERRIDING SYSTEM VALUE
                SELECT version,key,'sample',0,'new',1,'{}'::jsonb FROM notices
            """)
            )
            for i in range(0, len(data["parts"]), 100):
                await tx.execute(
                    text(
                        "INSERT INTO passages SELECT * FROM json_populate_recordset(NULL::passages,CAST(:data AS json))"
                    ),
                    {"data": json.dumps(data["parts"][i : i + 100], ensure_ascii=False)},
                )
        index, calendar = NoticeIndex(db), academic_calendar(CLOCK)
        latencies, passed = [], True
        for i, sample in enumerate(cases):
            question = sample["question"]
            harness = build_harness(question, [], calendar, CLOCK)
            source, terms_, groups = rag_query(harness)
            part = data["parts"][i % len(data["parts"])]
            client = None if mode == "baseline" else embedder or Probe(part["embedding"], part["model"])
            started = perf_counter()
            hits = await HybridSearch(index, harness, client, groups).search(
                Query(terms_, source=source, scope=harness.scope), []
            )
            latencies.append(ms(started))
            if mode == "rank":
                keys = [hit["key"] for hit in hits]
                result = [
                    min((n for n in ranks(keys, group) if n), default=0) for group in sample["sources"]
                ]
                report({"id": sample["id"], "ranks": result, "hits": hits})
                passed = passed and all(result)
            if mode == "smoke":
                stats, event, refs, _, _ = await answer(
                    index, StubModel(), client, question, [], "rag", now=CLOCK
                )
                passed = bool(hits and event and len(refs) == 1 and stats["calls"] == 1)
        report(
            {
                "mode": mode,
                "hash": snapshot["hash"],
                "clock": CLOCK.isoformat(),
                "count": len(latencies),
                "timing": timing(latencies),
            }
        )
        return passed


def _baseline(rows, terms_, scope):
    words = [normalize(word) for word in terms_]
    additional = list(
        dict.fromkeys(
            word.replace(key, replacement, 1)
            for word in words
            for key, aliases in ALIASES.items()
            for replacement in aliases
            if key in word
        )
    )

    def prioritize(row):
        return bool(scope and not scope.matches(row["title"]))

    def find(words, limit, recent=False):
        results = []
        for row in rows:
            hits = [word for word in words if word in row["heading"] or word in row["content"]]
            if hits:
                results.append((row, len(hits), sum(word in row["heading"] for word in hits)))
        if not recent:
            results.sort(key=lambda item: (prioritize(item[0]), -item[1], -item[2]))
        return [row for row, _, _ in results[:limit]]

    ordered = {
        row["key"]: row for row in [*find(words, 10), *find(words, 5, recent=True), *find(additional, 5)]
    }
    return [row["key"] for row in sorted(ordered.values(), key=prioritize)]


async def evaluate_notices(index):
    async with index.db.sessions() as tx:
        rows = [
            dict(row)
            for row in (
                await tx.execute(
                    text(
                        "SELECT key,title,text,attachments FROM notices WHERE NOT stale ORDER BY date DESC,key DESC"
                    )
                )
            ).mappings()
        ]
        kib = await tx.scalar(
            text("SELECT coalesce(pg_relation_size(to_regclass('notice_terms')),0)/1024")
        )
    keys = {row["key"] for row in rows}
    for row in rows:
        row["heading"] = normalize(row["title"])
        row["content"] = normalize(
            " ".join([row["text"], *(item["name"] for item in row["attachments"])])
        )
    calendar = academic_calendar(datetime.fromisoformat("2026-12-12T12:00:00+08:00"))
    saved, current, elapsed = [], [], []
    lost = important = 0
    cases = SAMPLES["exact"] + SAMPLES["paraphrase"] + SAMPLES["multi"]
    for ident, (term, targets) in enumerate(cases, 1):
        if not set(targets) <= keys:
            raise SystemExit("本机公开库缺少标注通知。")
        terms_ = term if isinstance(term, list) else [term]
        scope = notice_scope(" ".join(terms_), calendar)
        old = ranks(_baseline(rows, terms_, scope), targets)
        started = perf_counter()
        hits = await index.search(Query(terms_, scope=scope))
        elapsed.append(ms(started))
        new = ranks([hit["key"] for hit in hits], targets)
        lost += (
            sum(bool(a and not b) for a, b in zip(old, new, strict=True))
            if ident <= len(SAMPLES["exact"])
            else 0
        )
        important += bool(term in ("补退选截止时间", "退课名额释放", "CSP统一缴费截止") and not new[0])
        saved.append(old)
        current.append(new)
        report({"id": ident, "targets": targets, "v2": old, "v3": new, "hits": hits})
    before, after = metrics(saved), metrics(current)
    report(
        {
            "documents": len(rows),
            "queries": len(cases),
            "exact": len(SAMPLES["exact"]),
            "lost": lost,
            "missedRequired": important,
            "v2": before,
            "v3": after,
            "indexKiB": kib,
            "coldMs": elapsed[0],
            "warm": timing(elapsed[1:]),
        }
    )
    return (
        not lost
        and not important
        and after["recall10"] > before["recall10"]
        and after["recall20"] >= before["recall20"]
        and after["mrr"] > before["mrr"]
    )


async def evaluate_semantic(index):
    client = Embedder.from_env()
    if not client:
        raise SystemExit("请配置并启动当前嵌入服务。")
    now = datetime.fromisoformat("2026-12-13T12:00:00+08:00")
    calendar, latencies = academic_calendar(now), []
    positive, negative = [], []
    for question, *targets in SAMPLES["calibration"]:
        harness = build_harness(question, [], calendar, now)
        vector = (await client.embed([query_input(harness.query([question], []), client.version)]))[0]
        async with index.db.sessions() as tx:
            score = await tx.scalar(
                text("""
                SELECT max(1-(p.embedding <=> CAST(:vector AS vector))) FROM passages p JOIN notices n USING(key,version)
                WHERE p.model=:model AND NOT n.stale AND (CAST(:key AS text) IS NULL OR p.key=:key)
            """),
                {
                    "vector": json.dumps(list(vector)),
                    "key": targets[0] if targets else None,
                    "model": client.version,
                },
            )
        if score is None:
            raise SystemExit("缺少校准向量。")
        (positive if targets else negative).append(score)
    report({"minPositive": min(positive), "maxNegative": max(negative), "threshold": THRESHOLD})

    async def compare(term, targets, previous=None, keys=()):
        terms_ = term if isinstance(term, list) else [term]
        question = " ".join(terms_)
        rows = {key: await index.read(key) for key in {*targets, *keys}}
        if not all(rows.values()):
            raise SystemExit("本地快照缺少验收通知。")
        references = [
            {
                "key": key,
                "number": i,
                "title": rows[key]["title"],
                "date": rows[key]["date"],
                "files": [item["name"] for item in rows[key]["attachments"]],
            }
            for i, key in enumerate(keys, 1)
        ]
        harness = build_harness(
            question,
            [{"question": previous, "references": references}] if previous else [],
            calendar,
            now,
        )
        query = Query(terms_, scope=notice_scope(question, calendar))
        baseline = await index.search(query)
        hybrid = HybridSearch(index, harness, client)
        started = perf_counter()
        current = await hybrid.search(query, [])
        if hybrid.error:
            raise SystemExit("语义检索降级：" + hybrid.error)
        if hybrid.cache:
            latencies.append(ms(started))
        return {
            "v3": ranks([hit["key"] for hit in baseline], targets),
            "v4": ranks([hit["key"] for hit in current], targets),
            "semantic": sum(bool(hit["ranks"].get("semantic")) for hit in current),
            "hits": current,
            "keyword": baseline,
        }

    passed = True
    for name, cases in (
        ("original", SAMPLES["exact"] + SAMPLES["paraphrase"] + SAMPLES["multi"]),
        ("oral", SAMPLES["oral"]),
        ("follow", SAMPLES["followUps"]),
    ):
        results = []
        for ident, sample in enumerate(cases, 1):
            result = await compare(*sample)
            results.append(result)
            report({"group": name, "id": ident, **result})
        v3, v4 = (metrics([row[field] for row in results]) for field in ("v3", "v4"))
        lost = sum(
            any(a and not b for a, b in zip(row["v3"], row["v4"], strict=True)) for row in results
        )
        report({"name": name, "count": len(cases), "v3": v3, "v4": v4, "lost": lost})
        if name == "original":
            exact = len(SAMPLES["exact"])
            misses = sum(0 in row["v4"] for row in results[:exact])
            report({"exact": exact, "exactMisses": misses})
            passed = passed and not misses and v4["recall20"] >= v3["recall20"]
        elif name == "oral":
            passed = (
                passed
                and v4["recall10"] > v3["recall10"]
                and v4["mrr"] > v3["mrr"]
                and bool(results[0]["v4"][0])
            )
        else:
            passed = passed and all(row["v4"][0] for row in results)
    unrelated = [(await compare(question, []))["semantic"] for question in SAMPLES["unrelated"]]
    report({"unrelated": unrelated, "timing": timing(latencies)})
    return passed and not any(unrelated)


async def main(command, mode, snapshot):
    if command == "benchmark":
        return await benchmark(snapshot, mode)
    db = Database()
    try:
        if command == "snapshot":
            return await save_snapshot(db, snapshot)
        index = NoticeIndex(db)
        before = await index.revision()
        result = await (evaluate_notices(index) if command == "keyword" else evaluate_semantic(index))
        if before != await index.revision():
            raise SystemExit("评估期间公开通知库发生变更。")
        return result
    finally:
        await db.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("snapshot", "benchmark", "keyword", "semantic"))
    parser.add_argument(
        "mode", choices=("baseline", "compare", "rank", "smoke"), nargs="?", default="compare"
    )
    name = (
        "python-public.json" if notice_model_provider() == "siliconflow" else "python-qwen3-public.json"
    )
    parser.add_argument("--snapshot", type=Path, default=SNAPSHOT / name)
    args = parser.parse_args()
    raise SystemExit(0 if asyncio.run(main(args.command, args.mode, args.snapshot)) else 1)
