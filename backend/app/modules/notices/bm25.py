import math
import re
import unicodedata
from collections import Counter
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from itertools import pairwise
from typing import Any, Protocol

from sqlalchemy import text

from app.db.database import Database

HAN = r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0002fa1f\U00030000-\U000323af]"
PAIRS = re.compile(rf"(?=({HAN}{{2}}))")
ALIASES = {
    "考试周": ("期末考试", "考试安排", "校内本科考试"),
    "本科生考试": ("本科考试",),
    "本科考试": ("本科生考试",),
    "形策": ("形势与政策",),
    "补退选": ("补选", "退选"),
}


class Scope(Protocol):
    @property
    def strict(self) -> bool: ...

    def matches(self, title: str) -> bool: ...


@dataclass
class Query:
    terms: list[str]
    source: str | None = None
    start: str | None = None
    end: str | None = None
    key: str | None = None
    scope: Scope | None = None
    accepts: Callable[[dict[str, Any], str, str], bool] | None = None


def normalize(value: str) -> str:
    return "".join(unicodedata.normalize("NFKC", value).lower().split())


def terms_for(value: str) -> list[str]:
    compact = normalize(value)
    return list(dict.fromkeys([*compact, *(a + b for a, b in pairwise(compact))]))


def probes(phrases: Iterable[str]) -> list[str]:
    return list(dict.fromkeys(prefix for phrase in phrases if (prefix := normalize(phrase)[:2])))


def literal(term: str) -> Callable[[str, str], bool]:
    left = "(?<![a-z0-9])" if re.match("[a-z0-9]", term) else ""
    right = "(?![a-z0-9])" if re.search("[a-z0-9]$", term) else ""
    if not left and not right:
        return lambda compact, _: term in compact
    pattern = re.compile(left + re.escape(term) + right)
    return lambda compact, spaced: bool(pattern.search(compact) or pattern.search(spaced))


def parts(word: str) -> tuple[list[str], list[str]]:
    if len(re.findall(HAN, word)) < 4:
        return [], []
    value = re.sub(r"的人(?:太|很)?[多少]", " 人数 ", word.replace("本科生考试", "本科考试"))
    value = re.sub(r"[上本这下]周|第[0-9]+周|的|通知|安排|时间|公告|关于|工作|学期|截止", " ", value)
    pairs = list(dict.fromkeys(PAIRS.findall(value)))
    if len(pairs) < 2:
        return [], []
    ids = re.findall(r"(?:[0-9]{4}年)?[0-9]{1,2}月[0-9]{1,2}日|[a-z0-9]+(?:[-./_:][a-z0-9]+)*", word)
    return pairs, ids


def snippet(value: str, words: list[str]) -> str:
    body = " ".join(unicodedata.normalize("NFKC", value).split())
    if len(body) <= 160:
        return body
    compact = normalize(body)
    best, offset = 0, 0
    for word in words:
        at = compact.find(word)
        if at < 0:
            continue
        window = compact[max(0, at - 40) : at + 110]
        score = sum(w in window for w in words)
        if score > best or score == best and at < offset:
            offset, best = at, score
    position = 0
    while offset > 0 and position < len(body):
        offset -= body[position] != " "
        position += 1
    start = max(0, position - 40)
    return ("…" if start else "") + body[start : start + 160] + ("…" if start + 160 < len(body) else "")


@dataclass
class Document:
    notice: dict
    heading: str
    body: str
    names: str
    spaced: str
    excerpt: str

    @property
    def compact(self):
        return f"{self.heading}\n{self.body}\n{self.names}"

    @classmethod
    def from_row(cls, row):
        notice = dict(row)
        body = notice.pop("text")
        supplement = notice.pop("supplement")
        if supplement:
            body += "\n" + supplement
        files = [item["name"] for item in notice.pop("attachments")]
        fields = [notice["title"], body, *files]
        spaced = "\n".join(
            re.sub(
                r"(?<![a-z0-9]) | (?![a-z0-9])",
                "",
                " ".join(unicodedata.normalize("NFKC", value).lower().split()),
            )
            for value in fields
        )
        return cls(
            notice,
            normalize(fields[0]),
            normalize(body),
            "\n".join(map(normalize, files)),
            spaced,
            "\n".join(fields[1:]),
        )


@dataclass
class Candidate:
    doc: Document
    other: bool
    kind: str
    terms: list[str]
    score: float | None = None
    aliases: list[str] = field(default_factory=list)
    ranks: dict[str, int] = field(default_factory=dict)

    def hit(self) -> dict[str, Any]:
        return {
            **self.doc.notice,
            "matchedTerms": self.terms,
            "matchType": self.kind,
            "snippet": snippet(self.doc.excerpt, self.terms),
            "bm25": self.score,
            "ranks": self.ranks,
        }


FILTER = """
AND (n.terms && CAST(:seeds AS text[]) OR (n.key,n.version) IN (
  SELECT key,version FROM passages WHERE part<>'body' AND terms && CAST(:seeds AS text[])
))
"""


async def search(db: Database, query: Query) -> list[dict[str, Any]]:
    words = list(dict.fromkeys(w for raw in query.terms if (w := normalize(raw))))
    pieces = [parts(word) for word in words]
    aliases = list(
        dict.fromkeys(
            word.replace(term, variant, 1)
            for word in words
            for term, variants in ALIASES.items()
            if term in word
            for variant in variants
        )
    )
    phrases = list(dict.fromkeys([*words, *(p for pairs, ids in pieces for p in (*pairs, *ids))]))
    checks = {value: literal(value) for value in [*phrases, *aliases]}
    seeds = probes(checks)
    filtered = bool(seeds and not query.key)
    extra = FILTER if filtered else ""
    async with db.sessions() as tx:
        rows = (
            (
                await tx.execute(
                    text(f"""
            SELECT n.key,n.title,n.source,n.date,n.url,n.text,n.attachments,n.version,
              (SELECT string_agg(p.location||' '||p.body, chr(10) ORDER BY p.position)
               FROM passages p WHERE p.key=n.key AND p.version=n.version AND p.part<>'body'
               AND p.terms && CAST(:seeds AS text[])) AS supplement
            FROM notices n WHERE (CAST(:key AS text) IS NULL OR n.key=:key)
              AND (CAST(:source AS text) IS NULL OR n.source=:source
                OR (:source='software' AND n.source LIKE 'ss-%'))
              AND n.date BETWEEN :start AND :end {extra}
            ORDER BY n.date DESC,n.key DESC
        """),
                    {
                        "seeds": seeds,
                        "key": query.key,
                        "source": query.source,
                        "start": query.start or "",
                        "end": query.end or "9999-12-31",
                    },
                )
            )
            .mappings()
            .all()
        )
        if filtered:
            total, average = (
                await tx.execute(text("SELECT count(*), coalesce(avg(size),1)::float FROM notices"))
            ).one()

    documents = [Document.from_row(row) for row in rows]
    candidates: list[Candidate] = []
    if not filtered:
        for doc in documents:
            other = bool(query.scope and not query.scope.matches(doc.notice["title"]))
            if not (other and query.scope and query.scope.strict) and (
                not query.accepts or query.accepts(doc.notice, doc.compact, doc.spaced)
            ):
                candidates.append(
                    Candidate(doc, other, "latest", [], ranks={"relevance": len(candidates) + 1})
                )
                if len(candidates) <= 5:
                    candidates[-1].ranks["latest"] = len(candidates)
            if len(candidates) == 10:
                break
        return [item.hit() for item in sorted(candidates, key=lambda item: item.other)]

    frequencies: Counter[str] = Counter()
    counts_by_doc = []
    for doc in documents:
        counts = {
            phrase: count
            for phrase in phrases
            if (
                count := 5 * doc.heading.count(phrase)
                + 2 * doc.names.count(phrase)
                + doc.body.count(phrase)
            )
        }
        frequencies.update(counts.keys())
        counts_by_doc.append(counts)
    for doc, counts in zip(documents, counts_by_doc, strict=True):
        other = bool(query.scope and not query.scope.matches(doc.notice["title"]))
        compact = doc.compact
        if other and query.scope and query.scope.strict:
            continue
        if query.accepts and not query.accepts(doc.notice, compact, doc.spaced):
            continue
        present = {word for word, match in checks.items() if match(compact, doc.spaced)}
        expanded = [alias for alias in aliases if alias in present]
        exact = [word for word in words if word in present]
        partial: list[str] = []
        if not exact:
            for pairs, ids in pieces:
                matched = [pair for pair in pairs if pair in present]
                if len(matched) >= 2 and present.issuperset(ids):
                    partial.extend([*matched, *ids])
        if not (exact or partial or expanded):
            continue
        score = None
        if counts and (exact or partial):
            weight = 1.2 * (0.25 + 0.75 * len(compact) / max(average, 1))
            score = -sum(
                max(1e-6, math.log((max(total, df) - df + 0.5) / (df + 0.5)))
                * count
                * 2.2
                / (count + weight)
                for word, count in counts.items()
                if (df := frequencies[word])
            )
        candidates.append(
            Candidate(
                doc,
                other,
                "exact" if exact else "partial" if partial else "alias",
                list(dict.fromkeys([*exact, *partial, *expanded])),
                score,
                expanded,
            )
        )

    merged: dict[str, Candidate] = {}

    def take(lane: str, items: list[Candidate], limit: int):
        for rank, item in enumerate(items[:limit], 1):
            item.ranks[lane] = rank
            merged[item.doc.notice["key"]] = item

    relevant = [item for item in candidates if item.kind != "alias"]
    take(
        "relevance",
        sorted(relevant, key=lambda item: (item.other, item.kind == "partial", item.score or 0)),
        10,
    )
    take("latest", [item for item in candidates if item.kind == "exact"], 5)
    take(
        "expansion",
        sorted(
            (item for item in candidates if item.aliases),
            key=lambda item: (
                item.other,
                -len(item.aliases),
                -sum(a in item.doc.heading for a in item.aliases),
            ),
        ),
        5,
    )
    return [
        item.hit()
        for item in sorted(
            merged.values(),
            key=lambda item: (item.other, item.kind == "partial" and "expansion" not in item.ranks),
        )
    ]
