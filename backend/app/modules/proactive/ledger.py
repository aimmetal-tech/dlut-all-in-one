import hashlib
import json
import re
from datetime import UTC, datetime

from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from app.api.access import now_ms
from app.modules.agent.calendar import academic_calendar
from app.modules.notices.bm25 import normalize
from app.modules.notices.jobs import FactError, Job, drain, enqueue

from .dates import DAY, beijing, parse_time
from .facts import EXTRACTOR, extract_facts, schedule

AMENDMENT = re.compile(r"延期|延长|补充|更正|调整|变更|原定|撤销|撤回|取消|重新提交|改为")
MARKERS = (
    r"第[一二三四五六七八九十百\d]+[次届轮场批周期]",
    r"\d{4}年(?:春|夏|秋|冬)?",
    r"\d{4}-\d{4}学年(?:第[一二三]学期)?",
    r"(?:开发区|盘锦|主)校区",
)


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def fingerprint(value):
    return hashlib.sha256(encode(value).encode()).hexdigest()


def matter(row):
    return {**row, "facts": json.loads(row["facts"]), "notice": json.loads(row["notice"])}


def _name(topic):
    value = re.sub(
        r"关于|的?通知|补充|延期|延长|更正|调整|变更|取消|撤销|撤回|[《》“”()]", "", normalize(topic)
    )
    return re.sub(r"(?:截止)?时间的?$", "", value)


def _related(prior, notice, facts):
    left = normalize(prior["notice"]["title"] + " " + prior["facts"]["topic"])
    right = normalize(notice["title"] + " " + facts["topic"])
    old, new = prior["facts"], facts
    if old["category"] != new["category"] and not AMENDMENT.search(right):
        return False
    for pattern in MARKERS:
        a, b = set(re.findall(pattern, left)), set(re.findall(pattern, right))
        if a and b and not a & b:
            return False
    if old["courses"] and new["courses"] and not set(old["courses"]) & set(new["courses"]):
        return False
    pattern = r"主办(?:单位|方)?[：:][^，。\s]+"
    a, b = (
        set(re.findall(pattern, " ".join(quote["text"] for quote in f["evidence"]))) for f in (old, new)
    )
    if a and b and not a & b:
        return False
    name = _name(old["topic"])
    if notice["key"] == prior["key"]:
        return name == _name(new["topic"])
    stored = prior["notice"]
    if (
        notice["date"] == stored["date"]
        and normalize(old["topic"]) == normalize(new["topic"])
        and (normalize(notice["text"]) == normalize(stored["text"]))
    ):
        return True
    if stored["url"] in notice["text"] or f"《{stored['title']}》" in notice["text"]:
        return True
    if not AMENDMENT.search(right + " " + " ".join(item["text"] for item in new["actions"])):
        return False
    anchored = re.search(r"第[一二三四五六七八九十百\d]+[次届轮场批周期]|\d{4}年|[a-z]{2,}\d+", name)
    return name == _name(new["topic"]) and (bool(anchored) or len(name) >= 6 and bool(a and b))


def _combine(prior, current, notice):
    if not AMENDMENT.search(
        notice["title"] + " " + " ".join(item["text"] for item in current["actions"])
    ):
        return current
    changed = {time["kind"] for action in current["actions"] for time in action["times"]}
    carried = []
    for action in prior["actions"]:
        remaining = [time for time in action["times"] if time["kind"] not in changed]
        if (
            remaining
            or not action["times"]
            and all(item["text"] != action["text"] for item in current["actions"])
        ):
            carried.append({**action, "times": remaining})
    return {
        **current,
        "actions": [*current["actions"], *carried],
        "courses": current["courses"] or prior["courses"],
        "audience": current["audience"] or prior["audience"],
        "evidence": [*current["evidence"], *prior["evidence"]],
    }


def _material(facts):
    return [
        _name(facts["topic"]),
        facts["category"],
        facts["audience"],
        facts["courses"],
        [(normalize(item["text"]), item["times"]) for item in facts["actions"]],
        [
            normalize(e["text"])
            for e in facts["evidence"]
            if re.search(r"地点|考场|教室|改为|重新提交", e["text"])
        ],
    ]


async def _close(tx, matter_id, state, now):
    params = {"id": matter_id, "state": state, "now": now}
    await tx.execute(text("UPDATE matters SET state=:state WHERE id=:id"), params)
    await tx.execute(
        text("""WITH closed AS (
        UPDATE impacts SET state=:state WHERE matter=:id AND state='open' RETURNING "user",matter,version
    ) INSERT INTO outcomes("user",matter,version,action,target,stamp)
      SELECT "user",matter,version,:state,'',:now FROM closed"""),
        params,
    )
    await tx.execute(
        text("UPDATE follows SET status='finished' WHERE locked=:id AND once_only=1"), params
    )
    await tx.execute(
        text("""
        UPDATE agenda_queue SET state='cancelled',reason=:state,stamp=:now WHERE matter=:id AND state='ready'
    """),
        params,
    )


async def expire(tx, now):
    for matter_id in await tx.scalars(
        text("SELECT id FROM matters WHERE state='open' AND ends<=:now FOR UPDATE"), {"now": now}
    ):
        await _close(tx, matter_id, "已过期", now)
    await tx.execute(
        text("UPDATE follows SET status='finished' WHERE until_day<>'' AND until_day<:day"),
        {"day": beijing(now)},
    )
    await tx.execute(
        text("""
        UPDATE agenda_queue SET state='expired',reason='已过期',stamp=:now WHERE state='ready' AND expires<=:now
    """),
        {"now": now},
    )


async def current_matter(tx, matter_id):
    return bool(
        await tx.scalar(
            text("""
        SELECT count(*)>0 AND bool_and(n.key IS NOT NULL AND NOT n.stale)
        FROM matter_sources s LEFT JOIN notices n USING(key,version) WHERE s.matter=:id AND s.current=1
    """),
            {"id": matter_id},
        )
    )


async def _apply(tx, version, notice, facts, now):
    key = version["key"]
    affected = set(
        await tx.scalars(
            text("SELECT matter FROM matter_sources WHERE key=:key AND current=1"), {"key": key}
        )
    )
    candidates = {
        row["id"]: matter(row)
        for row in (
            await tx.execute(
                text("""
            SELECT * FROM matters WHERE state='open' OR key=:key OR (state='已过期' AND ends>=:cutoff)
        """),
                {"key": key, "cutoff": now - 30 * DAY},
            )
        ).mappings()
    }
    await tx.execute(text("UPDATE matter_sources SET current=0 WHERE key=:key"), {"key": key})
    assigned: set[str] = set()
    if notice:
        for i, item in enumerate(facts):
            links = [prior["id"] for prior in candidates.values() if _related(prior, notice, item)]
            direct = [matter_id for matter_id in links if matter_id in affected]
            links = direct or links
            matter_id = (
                links[0]
                if len(links) == 1 and links[0] not in assigned
                else fingerprint([key, version["id"], i])
            )
            assigned.add(matter_id)
            await tx.execute(
                text("""
                INSERT INTO matter_sources(matter,key,version,facts,notice,current)
                VALUES(:id,:key,:version,:facts,:notice,1)
            """),
                {
                    "id": matter_id,
                    "key": key,
                    "version": version["id"],
                    "facts": encode(item),
                    "notice": encode(notice),
                },
            )
    for matter_id in sorted(affected | assigned):
        sources = [
            matter(row)
            for row in (
                await tx.execute(
                    text("""
            SELECT * FROM matter_sources WHERE matter=:id AND current=1 ORDER BY notice::jsonb->>'date',version
        """),
                    {"id": matter_id},
                )
            ).mappings()
        ]
        if not sources:
            await _close(tx, matter_id, "已撤回", now)
            continue
        latest = sources[-1]
        combined = sources[0]["facts"]
        for other in sources[1:]:
            combined = _combine(combined, other["facts"], other["notice"])
        title = latest["notice"]["title"]
        cancelled = re.search(r"撤回|撤销", title)
        called_off = re.search(r"取消(?:举办|本次|原定|考试|活动)|关于取消", title)
        if called_off:
            combined = {**combined, "actions": [{"text": title, "times": []}]}
        prior = candidates.get(matter_id)
        same = bool(
            prior
            and prior["state"] == "open"
            and _material(prior["facts"]) == _material(combined)
            and not cancelled
        )
        reason = (
            "安排取消"
            if called_off
            else "首次发现"
            if not prior
            else prior["change"]
            if same
            else "已撤回"
            if cancelled
            else "事项变更"
        )
        _, _, ends = schedule(combined)
        await tx.execute(
            text("""
            INSERT INTO matters(id,version,key,facts,notice,state,observed,silent,change,ends)
            VALUES(:id,:version,:key,:facts,:notice,'open',:observed,:silent,:reason,:ends)
            ON CONFLICT(id) DO UPDATE SET version=excluded.version,key=excluded.key,facts=excluded.facts,
              notice=excluded.notice,state=excluded.state,observed=excluded.observed,silent=excluded.silent,
              change=excluded.change,ends=excluded.ends
        """),
            {
                "id": matter_id,
                "version": prior["version"] if same and prior else version["id"],
                "key": latest["key"],
                "facts": encode(combined),
                "notice": encode(latest["notice"]),
                "ends": ends,
                "observed": prior["observed"] if same and prior else version["observed"],
                "silent": prior["silent"] if same and prior else version["silent"],
                "reason": reason,
            },
        )
        if cancelled:
            await _close(tx, matter_id, "已撤回", now)
        elif prior and not same:
            await tx.execute(
                text("""
                UPDATE agenda_queue SET state='cancelled',reason='事项变更',stamp=:now WHERE matter=:id AND state='ready'
            """),
                {"id": matter_id, "now": now},
            )


class Ledger:
    def __init__(self, index, model):
        self.index, self.db, self.model = index, index.db, model

    async def consume(self, job: Job, now: int, start: str, terms: list[str]):
        params = {"key": job.key, "version": job.version, "extractor": EXTRACTOR}
        async with self.db.sessions() as tx:
            row = (
                (
                    await tx.execute(
                        text("""
                SELECT id,key,hash,observed,kind,silent FROM notice_versions v
                WHERE key=:key AND id=:version AND id=(SELECT max(id) FROM notice_versions WHERE key=:key)
                AND NOT EXISTS(SELECT 1 FROM consumed c WHERE c.key=v.key AND c.version=v.id)
            """),
                        params,
                    )
                )
                .mappings()
                .first()
            )
            if not row:
                return
            version = dict(row)
        article = await self.index.read(job.key)
        if version["kind"] != "withdrawn" and (
            not article or not await self.index.current(job.key, job.version)
        ):
            return
        facts = []
        if article:
            if version["silent"] and not _historical(article, start, terms, now):
                return
            evidence = await self.index.evidence(job.key, job.version, [])
            if evidence:
                article["text"] += "\n" + evidence
            facts = await self._facts(version, article)
        async with self.db.transaction() as tx:
            await tx.execute(text("SELECT pg_advisory_xact_lock(12092161)"))
            if article and not await tx.scalar(
                text(
                    "SELECT 1 FROM notices WHERE key=:key AND version=:version AND NOT stale FOR UPDATE"
                ),
                params,
            ):
                return
            if not await tx.scalar(
                text("SELECT 1 FROM jobs WHERE id=:id AND lease=:lease FOR UPDATE"),
                {"id": job.id, "lease": job.lease},
            ):
                return
            current = await tx.scalar(text("SELECT max(id) FROM notice_versions WHERE key=:key"), params)
            if current != job.version or await tx.scalar(
                text("SELECT 1 FROM consumed WHERE key=:key AND version=:version"), params
            ):
                return
            await _apply(tx, version, article, facts, now)
            await tx.execute(
                text("UPDATE notice_versions SET analyzed=:now WHERE id=:version"),
                {**params, "now": now_ms()},
            )
            await tx.execute(
                text("""
                INSERT INTO consumed(key,version) VALUES(:key,:version)
                ON CONFLICT(key) DO UPDATE SET version=excluded.version
            """),
                params,
            )

    async def _facts(self, version, article):
        params = {
            "key": version["key"],
            "hash": f"{version['hash']}:{version['id']}",
            "extractor": EXTRACTOR,
        }
        try:
            async with self.db.sessions() as tx:
                old = await tx.scalar(
                    text("""
                    SELECT facts FROM notice_facts WHERE key=:key AND hash=:hash AND extractor=:extractor
                """),
                    params,
                )
            if old is not None:
                result = json.loads(old)
                if not isinstance(result, list):
                    raise ValueError
                return result
            result = await extract_facts(article, self.model)
            async with self.db.transaction() as tx:
                await tx.execute(
                    text("""
                    INSERT INTO notice_facts(key,hash,extractor,facts) VALUES(:key,:hash,:extractor,:facts)
                    ON CONFLICT DO NOTHING
                """),
                    {**params, "facts": encode(result)},
                )
            return result
        except FactError:
            raise
        except (DBAPIError, ValueError, TypeError):
            raise FactError("事项缓存异常") from None

    async def matching(self, now):
        current = academic_calendar(datetime.fromtimestamp(now / 1000, UTC)).current
        start = current.start.isoformat() if current else beijing(now - 90 * DAY)
        async with self.db.sessions() as tx:
            values = await tx.scalars(text("SELECT text FROM follows WHERE status='active'"))
            terms = [
                part
                for value in values
                for part in re.findall(r"[a-z]+\d*|[\u4e00-\u9fa5]{2,}", normalize(value))
            ]
        return start, terms

    async def recheck(self, now, handle):
        async with self.db.sessions() as tx:
            versions = (
                await tx.execute(
                    text("""
                SELECT v.key,v.id,v.silent FROM notice_versions v LEFT JOIN notices n ON n.key=v.key
                LEFT JOIN jobs j ON j.key=v.key AND j.version=v.id AND j.task='events'
                WHERE v.id=(SELECT max(id) FROM notice_versions WHERE key=v.key)
                  AND (v.kind='withdrawn' OR NOT n.stale)
                  AND NOT EXISTS(SELECT 1 FROM consumed c WHERE c.key=v.key AND c.version=v.id)
                  AND (j.id IS NULL OR j.extractor<:extractor OR j.available<=:now)
                ORDER BY v.silent,v.id
            """),
                    {"extractor": EXTRACTOR, "now": now},
                )
            ).all()
        for key, version, silent in versions:
            async with self.db.transaction() as tx:
                await enqueue(tx, "events", key, version, 0 if silent else 10)
            await drain(self.db, "events", handle, extractor=EXTRACTOR, only=(key, version))


def _historical(article, start, terms, now):
    if article["date"] >= start or any(
        term in normalize(article["title"] + article["text"]) for term in terms
    ):
        return True
    return any(
        time["at"] and time["at"] >= now
        for value in re.findall(r"(?:\d{4}[年./-])?\d{1,2}[月./-]\d{1,2}日?", article["text"])
        for time in parse_time(value, "截止", article["date"])
    )
