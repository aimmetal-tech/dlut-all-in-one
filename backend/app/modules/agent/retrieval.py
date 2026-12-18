import re
from dataclasses import dataclass, replace
from urllib.parse import quote

from app.modules.notices.bm25 import Query, normalize
from app.modules.notices.embedding import Embedder
from app.modules.notices.feed import notice_from_path, notice_path
from app.modules.notices.index import NoticeIndex

from .calendar import TermScope, semester_label
from .harness import Harness
from .markdown import citation_numbers
from .runtime.executor import ToolError
from .runtime.model import ModelError
from .semantic import HybridSearch

ATTACHMENT_RULE = (
    "仅当事项、适用对象及时间均匹配，且正文明确将所问安排指向附件时，通知本身就是有效依据。"
    "此时应说明已知安排、列出附件名并引用通知，告知具体细节需查看附件。"
    "仅使用标记为已解析附件的原文片段，并注明文件名和位置。未解析的附件只提供名称。"
)


class CitationError(ModelError):
    def __init__(self, reason: str, message: str):
        super().__init__(message)
        self.reason = reason


@dataclass(frozen=True)
class _Scope:
    term: TermScope | None
    exam: bool
    week_term: str | None
    undergrad: bool
    graduate: bool

    @property
    def strict(self):
        return bool(self.exam or self.week_term or self.term and self.term.strict)

    def matches(self, title: str):
        if self.term and not self.term.matches(title):
            return False
        if self.week_term:
            weeks = re.findall(r"第[0-9]+周", normalize(title))
            if weeks and self.week_term not in weeks:
                return False
        if self.exam:
            if not self.undergrad and "本科" in title and "研究生" not in title:
                return False
            if not self.graduate and "研究生" in title and "本科" not in title:
                return False
        return True


@dataclass(frozen=True)
class Evidence:
    article: dict
    number: int
    snippet: str
    document: str = ""

    def citation(self, answer: str, question: str):
        article = self.article
        path = notice_path(article["url"])
        ref = notice_from_path(path) if path else None
        return {
            "number": self.number,
            "title": article["title"],
            "date": article["date"],
            "snippet": excerpt(article["text"], question, answer) or self.snippet,
            "href": path or article["url"],
            "version": article["version"],
            "files": [
                {
                    "name": file["name"],
                    "href": (f"/api/v1/notices/{ref.key}/attachments/{quote(file['id'], safe='')}"),
                }
                for file in article["attachments"]
            ]
            if ref
            else [],
        }


def excerpt(value: str, question: str, answer: str) -> str:
    line = answer.partition("\n")[0]
    dates = set(re.findall(r"[0-9]{1,2}月[0-9]{1,2}日", line))
    words = set(re.findall(r"(?=([^\W\d_]{2}))", question))
    phrases = set(re.findall(r"(?=([^\W\d_]{4}))", line))

    def score(text):
        return (
            sum(day in text for day in dates) * 3
            + sum(word in text for word in words)
            + sum(phrase in text for phrase in phrases)
        )

    best = max(value.split("\n"), key=score).strip()
    return best if len(best) <= 160 and score(best) else ""


def exam_groups(candidates: list[dict]):
    weekly = [hit for hit in candidates if re.search(r"第\s*[0-9]+\s*周.*本科生?考试", hit["title"])]
    central = [hit for hit in candidates if "考试周" in hit["title"] or "考试周" in hit["snippet"]]
    return weekly, central


class Retrieval:
    def __init__(self, index: NoticeIndex, harness: Harness, embedder: Embedder | None):
        self.index = index
        self.harness = harness
        self.hybrid = HybridSearch(index, harness, embedder)
        question = harness.question
        self.exam = "考试周" in question
        self.undergrad = "本科" in question or "研究生" not in question
        self.graduate = "研究生" in question or "本科" not in question
        term = harness.scope
        if (self.exam or harness.week_term) and term and not term.strict and harness.data["semester"]:
            term = None
        self.scope = _Scope(term, self.exam, harness.week_term, self.undergrad, self.graduate)
        self.hits: dict[str, dict] = {}
        self.selected: dict[str, Evidence] = {}
        self.opened: set[str] = set()
        self.preloaded: set[str] = set()
        self.expandable: set[str] = set()
        self.checked_exam_week = False
        self.use_global_period = True

    def select(self, item: dict, snippet: str, document: str = ""):
        key = item["key"]
        if key not in self.selected:
            self.selected[key] = Evidence(item, len(self.selected) + 1, snippet, document)
        return self.selected[key]

    def repair_keys(self, candidates: tuple[str, ...] = ()) -> tuple[str, ...]:
        refs = self.harness.data["references"]
        if self.harness.reference:
            refs = [self.harness.reference]
            candidates = (self.harness.reference["key"],)
        ordered = candidates or tuple(dict.fromkeys([*self.hits, *(ref["key"] for ref in refs)]))
        return tuple(
            key
            for key in ordered
            if (key not in self.opened or key in self.expandable)
            and (
                not self.use_global_period
                or not self.scope.strict
                or key not in self.hits
                or self.scope.matches(self.hits[key]["title"])
            )
        )[: min(3, 5 - len(self.opened - self.preloaded))]

    async def lookup(self, terms: list[str], source: str | None, start: str | None, end: str | None):
        weekly = self.harness.weekly_exam
        if weekly and weekly.label not in terms:
            terms = [*terms, weekly.label]
        query = Query(terms, source=source, start=start, end=end, scope=self.scope)
        reference = self.harness.reference
        if reference:
            results = await self.index.search(
                Query([], source=source, start=start, end=end, key=reference["key"], scope=self.scope)
            )
        elif self.harness.data["followUp"] and self.harness.data["number"]:
            results = []
        else:
            results = await self.hybrid.search(query, self.gaps())
        if terms == ["考试周"] and not (source or start or end):
            self.checked_exam_week = True
        if weekly:
            results.sort(
                key=lambda hit: not ("考试" in hit["title"] and weekly.label in normalize(hit["title"]))
            )
        recent = {hit["key"]: hit for hit in results}
        self.hits = {**recent, **{key: hit for key, hit in self.hits.items() if key not in recent}}
        return results

    async def read(self, keys: list[str]):
        refs = {ref["key"] for ref in self.harness.data["references"]}
        if self.harness.reference:
            refs = {self.harness.reference["key"]}
        if len(keys) > 3 or any(key not in self.hits and key not in refs for key in keys):
            raise ToolError("每次只能选择本轮候选或已指定历史引用的最多 3 篇。")
        documents = []
        for key in dict.fromkeys(keys):
            if key in self.opened and key not in self.expandable:
                documents.append({"key": key, "number": self.selected[key].number, "reused": True})
                continue
            if len(self.opened - self.preloaded) >= 5:
                break
            article = await self.index.read(key)
            version = article["version"] if article else None
            if not article or not version or not await self.index.current(key, version):
                continue
            if self.use_global_period and self.scope.strict and not self.scope.matches(article["title"]):
                continue
            hit = self.hits.get(key, {})
            if hit.get("version") and version != hit["version"]:
                continue
            body = await self.index.evidence(
                key, version, [self.harness.question, *hit.get("matchedTerms", [])]
            )
            text = article["text"][:12000]
            document_text = f"{article['title']}\n{text}" + ("\n" + body[:3000] if body else "")
            selected = self.select(article, hit.get("snippet", ""), document_text)
            if key in self.expandable:
                self.selected[key] = replace(selected, document=document_text)
                self.expandable.remove(key)
                self.preloaded.discard(key)
            self.opened.add(key)
            document = {
                "key": key,
                "number": selected.number,
                "source": article["source"],
                "title": article["title"],
                "date": article["date"],
                "snippet": selected.snippet,
                "text": text,
                "truncated": len(article["text"]) > 12000,
                "attachments": [f["name"] for f in article["attachments"]],
                "reused": False,
            }
            if body:
                document["已解析附件"] = body[:3000]
            documents.append(document)
        return {"documents": documents, "remaining": 5 - len(self.opened - self.preloaded)}

    def gaps(self) -> list[str]:
        if not self.opened:
            return []
        missing = []
        scope = self.harness.scope
        articles = [e.article for e in self.selected.values()]
        if scope and not any(scope.matches(article["title"]) for article in articles):
            missing.append("已读的都是其他学期，请换词查目标学期。")
        candidates = sorted(
            (hit for hit in self.hits.values() if not scope or scope.matches(hit["title"])),
            key=lambda hit: hit["date"],
            reverse=True,
        )
        for hit in candidates:
            if hit["key"] in self.selected or not re.search(r"更正|补充通知|延期|修订", hit["title"]):
                continue
            if any(
                article["date"] <= hit["date"]
                and any(
                    len(term) >= 2 and term in hit["title"].lower() and term in article["title"].lower()
                    for term in hit["matchedTerms"]
                )
                for article in articles
            ):
                missing.append(f"可能有更新，先核对 {hit['key']}。")
                break
        if self.exam:
            weekly, central = exam_groups(candidates)
            relevant = weekly[:3] if self.undergrad else []
            for needed, audience in ((self.undergrad, "本科"), (self.graduate, "研究生")):
                if needed and (
                    specific := next((hit for hit in central if audience in hit["title"]), None)
                ):
                    relevant.append(specific)
            if not self.checked_exam_week and ((self.undergrad and not weekly) or not central):
                missing.append("集中或分周证据缺失，请单独查“考试周”，不限制栏目和发布日期。")
            unread = [hit["key"] for hit in relevant if hit["key"] not in self.selected]
            if unread:
                missing.append("待核对的考试通知：" + "、".join(unread) + "，每次最多读3篇。")
        return missing

    def period_candidates(self) -> tuple[str, ...]:
        scope = self.harness.scope
        if not self.use_global_period or not scope or not scope.strict or not self.selected:
            return ()
        return tuple(
            hit["key"]
            for hit in self.hits.values()
            if ((term := semester_label(hit["title"])) and term.number and scope.matches(hit["title"]))
        )

    def period_evidence(self, keys: tuple[str, ...]) -> list[Evidence]:
        scope = self.harness.scope
        assert scope is not None
        evidence = []
        for item in self.selected.values():
            article = item.article
            body_term = semester_label(article["text"])
            if (
                article["key"] in self.opened
                and scope.matches(article["title"])
                and (
                    article["key"] in keys
                    or body_term
                    and body_term.number
                    and scope.matches(article["text"])
                )
            ):
                evidence.append(item)
        return evidence

    def period_gap(self, answer: str = "", numbers: set[int] | None = None):
        keys = self.period_candidates()
        if not keys:
            return None
        numbers = citation_numbers(answer) if numbers is None else numbers
        if any(not answer or item.number in numbers for item in self.period_evidence(keys)):
            return None
        return "请核对并引用当期的具体通知。可读候选：" + "、".join(keys[:3])

    async def citations(self, answer: str, *, require: bool, numbers: set[int] | None = None):
        numbers = citation_numbers(answer) if numbers is None else numbers
        indexed = {item.number: item for item in self.selected.values()}
        if require and not numbers or numbers - indexed.keys():
            raise CitationError("invalid-citation", "回答引用无效")
        result = []
        for number in sorted(numbers):
            item = indexed[number]
            key, version = item.article["key"], item.article["version"]
            if version and not await self.index.current(key, version):
                raise CitationError("stale-citation", "引用来源已更新")
            result.append(item.citation(answer, self.harness.question))
        return result
