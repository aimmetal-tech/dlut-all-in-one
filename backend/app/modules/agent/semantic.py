import asyncio
import json
import re
from array import array
from dataclasses import replace
from datetime import date
from typing import Any

from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from app.modules.notices.bm25 import Query, Scope, literal, normalize
from app.modules.notices.embedding import Embedder, EmbeddingError, query_input
from app.modules.notices.index import NoticeIndex

from .harness import Harness, WeeklyExam

THRESHOLD = 0.61
PRIVATE_SEARCH_TEXT = re.compile(
    r"(?:学号|工号|身份证|手机号|联系电话|密码|住址|请假原因|紧急联系人)"
    r"\s*(?:是|为|[:：])\s*\S+|(?<!\d)\d{8,18}[xX]?(?!\d)"
)


def exam_in_week(value: str, published: str, start: str, end: str):
    value = re.sub(r"([0-9]{4})[-./]([0-9]{1,2})[-./]([0-9]{1,2})(?![0-9])", r"\1年\2月\3日", value)
    dates = re.findall(
        r"(考试(?:时间|日期|将于|定于|安排在)(?:为|是)?[:：\s]*)?"
        r"(?<![0-9])(?:([0-9]{4})年)?([0-9]{1,2})月([0-9]{1,2})日",
        value,
    )
    for _, year, month, day in [row for row in dates if row[0]] or dates:
        month_number = int(month)
        year_number = (
            int(year) if year else int(published[:4]) + int(published[5:7] == "12" and month_number == 1)
        )
        try:
            actual = date(year_number, month_number, int(day)).isoformat()
        except ValueError:
            continue
        if start <= actual <= end:
            return True
    return False


def article_filter(groups: list[list[str]], audience: str | None, weekly: WeeklyExam | None):
    def identifier(value):
        found = re.fullmatch(r"([0-9]{4})[-./年]([0-9]{1,2})[-./月]([0-9]{1,2})日?", value)
        if not found:
            return literal(normalize(value))
        year, month, day = found.groups()
        pattern = re.compile(rf"(?<![0-9]){year}[-./年]0?{int(month)}[-./月]0?{int(day)}(?![0-9])")
        return lambda compact, spaced: bool(pattern.search(compact) or pattern.search(spaced))

    checks = [[identifier(value) for value in group] for group in groups]

    def accepts(notice, compact, spaced):
        title = notice["title"]
        if audience == "本科生" and "研究生" in title and "本科" not in title:
            return False
        if audience == "研究生" and "本科" in title and "研究生" not in title:
            return False
        if weekly:
            if not re.search(r"考试|考场|补考|缓考", title) and weekly.label + "为考试周" not in compact:
                return False
            if weekly.label not in compact and not exam_in_week(
                spaced, notice["date"], weekly.start, weekly.end
            ):
                return False
        with_date = notice["date"] + "\n" + compact
        return all(any(match(with_date, spaced) for match in group) for group in checks)

    return accepts


async def nearest(index: NoticeIndex, digest: str, vector: array, query: Query):
    async with index.db.sessions() as tx:
        rows = (
            (
                await tx.execute(
                    text("""
            SELECT n.key,n.source,n.date,n.title,n.url,n.version,n.text,n.attachments,
              nearest.similarity,nearest.body,nearest.part,nearest.location
            FROM notices n CROSS JOIN LATERAL (
              SELECT 1-(p.embedding <=> CAST(:vector AS vector)) AS similarity,p.body,p.part,p.location
              FROM passages p WHERE p.key=n.key AND p.version=n.version AND p.model=:digest
              AND p.embedding IS NOT NULL AND NOT EXISTS(
                SELECT 1 FROM passages other WHERE other.key=p.key AND other.version=p.version
                AND other.part=p.part AND (other.model IS DISTINCT FROM :digest OR other.embedding IS NULL))
              ORDER BY p.embedding <=> CAST(:vector AS vector),p.part,p.position LIMIT 1
            ) nearest WHERE NOT n.stale AND n.date BETWEEN :start AND :end
              AND (CAST(:source AS text) IS NULL OR n.source=:source
                OR (:source='software' AND n.source LIKE 'ss-%'))
            ORDER BY nearest.similarity DESC,n.date DESC,n.key DESC
        """),
                    {
                        "vector": json.dumps(list(vector)),
                        "digest": digest,
                        "start": query.start or "",
                        "end": query.end or "9999-12-31",
                        "source": query.source,
                    },
                )
            )
            .mappings()
            .all()
        )
    if not rows:
        return None
    hits = []
    for row in rows:
        if row["similarity"] < THRESHOLD:
            break
        if query.scope and query.scope.strict and not query.scope.matches(row["title"]):
            continue
        hit = {
            key: row[key] for key in ("key", "source", "date", "title", "url", "version", "similarity")
        }
        if query.accepts:
            values = [row["title"], row["text"], *(file["name"] for file in row["attachments"])]
            if row["part"] != "body":
                values.append(row["body"])
            spaced = "\n".join(values).lower()
            if not query.accepts(hit, normalize(spaced), spaced):
                continue
        snippet = row["body"] if row["part"] == "body" else row["location"] + " " + row["body"]
        hits.append(
            {
                **hit,
                "snippet": snippet,
                "matchedTerms": [],
                "bm25": None,
                "matchType": "semantic",
                "ranks": {},
            }
        )
    if scope := query.scope:
        hits.sort(key=lambda hit: not scope.matches(hit["title"]))
    for rank, hit in enumerate(hits[:10], 1):
        hit["ranks"]["semantic"] = rank
    return hits[:10]


def fuse(
    lexical: list[dict], semantic: list[dict], latest: bool, scope: Scope | None, topic: str | None
):
    if not semantic:
        return lexical
    merged = {hit["key"]: {**hit, "rrf": 1 / (61 + i)} for i, hit in enumerate(lexical)}
    for rank, hit in enumerate(semantic, 1):
        prior = merged.get(hit["key"], hit)
        merged[hit["key"]] = {
            **prior,
            "ranks": {**prior["ranks"], "semantic": rank},
            "similarity": hit["similarity"],
            "rrf": prior.get("rrf", 0) + 1 / (60 + rank),
            "snippet": hit["snippet"],
        }
    direct = next(
        (hit["key"] for hit in lexical if hit["matchType"] == "exact" and topic in hit["matchedTerms"]),
        None,
    )

    def priority(hit):
        recent = hit["ranks"].get("latest", 4)
        if latest and recent <= 3:
            return recent
        return 4 if hit["key"] == direct else 5

    return sorted(
        merged.values(),
        key=lambda hit: (
            bool(scope and not scope.matches(hit["title"])),
            priority(hit),
            -hit["rrf"],
        ),
    )[:20]


class HybridSearch:
    def __init__(
        self,
        index: NoticeIndex,
        harness: Harness,
        embedder: Embedder | None,
        groups: list[list[str]] | None = None,
    ):
        self.index = index
        self.harness = harness
        self.embedder = embedder
        self.cache: dict[str, array] = {}
        self.error: str | None = None
        data = harness.data
        self.groups = groups if groups is not None else [[value] for value in data["identifiers"]]
        self.accepts = article_filter(
            self.groups,
            data["audience"] if data["origins"].get("audience") == "question" else None,
            harness.weekly_exam,
        )

    def local_only(self):
        self.embedder = None
        self.cache.clear()

    async def _encode(self, embedder: Embedder, value: str):
        try:
            async with asyncio.timeout(3):
                return (await embedder.embed([query_input(value, embedder.version)]))[0]
        except (TimeoutError, EmbeddingError) as exc:
            return exc

    async def search(self, query: Query, gaps: list[str]) -> list[dict[str, Any]]:
        filtered = replace(query, accepts=self.accepts)
        client = self.embedder
        if client is None or self.error or not query.terms or query.key:
            return await self.index.search(filtered)
        value = self.harness.query(query.terms, gaps)
        if PRIVATE_SEARCH_TEXT.search(value):
            return await self.index.search(filtered)
        vector = self.cache.get(value)
        if vector is None and len(self.cache) >= 2:
            return await self.index.search(filtered)
        before = await self.index.revision()
        if vector is None:
            async with asyncio.TaskGroup() as tasks:
                lexical_job = tasks.create_task(self.index.search(filtered))
                encoding_job = tasks.create_task(self._encode(client, value))
            lexical = lexical_job.result()
            encoded = encoding_job.result()
            if isinstance(encoded, (TimeoutError, EmbeddingError)):
                self.error = "timeout" if isinstance(encoded, TimeoutError) else str(encoded)
                return (
                    lexical
                    if before == await self.index.revision()
                    else await self.index.search(filtered)
                )
            vector = self.cache[value] = encoded
        else:
            lexical = await self.index.search(filtered)
        revision = await self.index.revision()
        if before != revision:
            lexical = await self.index.search(filtered)
        try:
            semantic = await nearest(self.index, client.version, vector, filtered)
        except DBAPIError as exc:
            if getattr(exc.orig, "sqlstate", None) != "57014":
                raise
            self.error = "index-error"
            semantic = None
        if revision != await self.index.revision():
            return await self.index.search(filtered)
        if semantic is None:
            self.error = self.error or "not-ready"
            return lexical
        question = self.harness.question
        topic = normalize(self.harness.data["topic"] or "")
        direct = topic if len(query.terms) > 1 and topic in normalize(question) else None
        return fuse(
            lexical,
            semantic,
            bool(re.search(r"最近|最新|近期|刚发布|考试周", question)),
            query.scope,
            direct,
        )
