import json
import logging
import re

from sqlalchemy import text

from app.api.access import now_ms
from app.modules.notices.bm25 import normalize

from .actions import cancel
from .dates import DAY, HOUR, beijing, local_time
from .facts import FactError, follow_match, preference, schedule
from .impact import assess_impact, intervals, valid_school
from .ledger import Ledger, current_matter, encode, expire, fingerprint, matter
from .service import DEFAULTS, read_policy

logger = logging.getLogger("dlut.worker")


def quiet(now, expires, urgent):
    start = local_time(beijing(now), "00:00")
    hour = (now - start) / HOUR
    if 8 <= hour < 22:
        return now
    morning = start + 8 * HOUR + (DAY if hour >= 22 else 0)
    if expires is not None and morning >= expires:
        return now if urgent else None
    return morning


def _digest(now, times):
    return min(
        value if value >= now else value + DAY for value in (local_time(beijing(now), t) for t in times)
    )


async def _enabled(tx, rule):
    return rule == "明确关注" or bool(
        await tx.scalar(text("SELECT enabled FROM rule_modes WHERE rule=:rule"), {"rule": rule})
    )


async def _profile(tx, user):
    row = (
        (await tx.execute(text('SELECT * FROM profiles WHERE "user"=:user'), {"user": user}))
        .mappings()
        .first()
    )
    if not row:
        return {
            "level": "",
            "major": "",
            "preferences": "",
            "campus": "",
            "synced": False,
            "updated": 0,
            "revision": 0,
            "year": None,
            "term": None,
        }
    return {**row, "term": json.loads(row["term"]) if row["term"] else None}


async def _allowed(tx, user, item, now):
    rows = (
        await tx.execute(
            text("""
        SELECT * FROM follows f WHERE f."user"=:user AND f.status='active' AND (f.until_day='' OR f.until_day>=:today)
        AND (f.locked IS NULL OR f.locked=:id)
        AND NOT EXISTS(SELECT 1 FROM outcomes o WHERE o."user"=f."user" AND o.matter=:id
          AND o.action='不相关' AND o.target=f.id)
        ORDER BY f.created,f.id
    """),
            {"user": user, "today": beijing(now), "id": item["id"]},
        )
    ).mappings()
    deadlines, _, _ = schedule(item["facts"])
    return [
        {**row, **read_policy(row["policy"])}
        for row in rows
        if (
            row["locked"] == item["id"]
            or item["observed"] >= row["created"]
            and not item["silent"]
            or item["ends"] is not None
            and item["ends"] > now
            and (
                not re.search(r"报名|缴费|提交|申请", row["text"])
                or not deadlines
                or any(d > now for d in deadlines)
            )
        )
    ]


async def _enqueue(tx, user, item, detail, follows, now):
    eligible = (
        [f for f in follows if not f["eligibleOnly"] or detail["eligibility"] == "满足"]
        if (detail["rule"] == "明确关注")
        else [DEFAULTS]
    )
    observed = not await _enabled(tx, detail["rule"])
    reason = ""
    if not eligible or detail["level"] == "不确定" and detail["rule"] != "明确关注":
        reason = "资料不足"
    elif observed:
        reason = "规则观察"
    deadlines, events, _ = schedule(item["facts"])
    end = next((d for d in deadlines if d > now), None) or min(
        (event["at"] for event in events if event["at"] > now),
        default=item["ends"],
    )
    urgent = any(f["urgent"] for f in eligible)
    initial = min((_digest(now, f["digests"]) for f in eligible), default=now)
    starts = [
        t["at"]
        for a in item["facts"]["actions"]
        for t in a["times"]
        if t["kind"] == "开始" and t["at"] is not None
    ]
    registration = re.search(
        r"报名|申请开放|抢报|选课开始",
        item["facts"]["topic"] + " " + " ".join(a["text"] for a in item["facts"]["actions"]),
    )
    opening = None
    if registration:
        opening = (
            min(starts)
            if starts
            else (
                now
                if re.search(r"即日起|报名已开放|现可报名|开始报名", item["notice"]["text"])
                else None
            )
        )
    first = (
        now
        if (
            detail["priority"] >= 2
            or not eligible
            or any(f["instant"] for f in eligible)
            or opening is not None
            and opening <= now
            or end is not None
            and (initial >= end or end - now <= DAY)
        )
        else initial
    )
    params = {
        "user": user,
        "matter": item["id"],
        "version": item["version"],
        "rule": detail["rule"],
        "level": detail["level"],
        "reason": " · ".join(detail["codes"]) or detail["rule"],
        "mode": "观察" if observed else reason or "站内",
        "planned": quiet(first, end, urgent) or first,
        "deadline": end,
        "now": now,
    }
    await tx.execute(
        text("""
        INSERT INTO evaluations("user",matter,version,rule,level,reason,mode,planned,deadline,stamp)
        VALUES(:user,:matter,:version,:rule,:level,:reason,:mode,:planned,:deadline,:now)
        ON CONFLICT("user",matter,version,rule) DO UPDATE SET level=excluded.level,reason=excluded.reason,mode=excluded.mode
        WHERE evaluations.mode<>excluded.mode OR evaluations.level<>excluded.level
    """),
        params,
    )
    plans = [(detail["why"], first, end)]
    if opening is not None and opening > now and opening != first and (end is None or opening < end):
        if opening < first:
            plans[0] = ("报名开放", opening, end)
        else:
            plans.append(("报名开放", opening, end))
    if (
        (advance := detail["advance"])
        and advance > now
        and advance != first
        and (end is None or advance < end)
    ):
        plans.append(("提前处理", advance, end))
    for deadline in deadlines:
        for hour in sorted({h for follow in eligible for h in follow["hours"]}):
            at = deadline - hour * HOUR
            if at > now and at != first:
                plans.append((f"截止前 {hour} 小时", at, deadline))
    for purpose, at, expires in plans:
        available = quiet(at, expires, urgent)
        why = reason or ("安静时段内截止" if available is None else "")
        await tx.execute(
            text("""
            INSERT INTO agenda_queue(id,"user",matter,version,purpose,planned,available,expires,state,reason,stamp)
            VALUES(:id,:user,:matter,:version,:purpose,:planned,:available,:expires,:state,:reason,:now)
            ON CONFLICT(id) DO UPDATE SET state=excluded.state,reason=excluded.reason,planned=excluded.planned,
              available=excluded.available,stamp=excluded.stamp
            WHERE (agenda_queue.state='skipped' AND agenda_queue.reason IN ('资料不足','规则观察','仅站内','QQ 未启用')
              AND excluded.state='ready') OR (agenda_queue.state='cancelled' AND agenda_queue.reason IN
                ('关注已变化','不相关','画像变化','事项变更','已关闭此类','规则观察','已解绑','推送已暂停'))
        """),
            {
                **params,
                "id": fingerprint([user, item["id"], item["version"], purpose, expires]),
                "purpose": purpose,
                "planned": at,
                "available": at if available is None else available,
                "expires": expires,
                "state": "skipped" if why else "ready",
                "reason": why,
            },
        )


def _details(item, assessment, matches, preferred, scheduled, reopen, now):
    facts = item["facts"]
    exam = facts["category"] == "考试" and "课程匹配" in assessment["codes"]
    reason = (
        ["你关注了" + "、".join(f"「{f['text']}」" for f in matches)]
        if matches
        else (["匹配偏好「" + preferred + "」"] if preferred else [])
    )
    reason.extend(assessment["codes"])
    if reopen:
        reason.append("已确认的日程发生变化" if scheduled else "已办事项要求重新办理")
        if assessment["level"] == "仅建议":
            assessment["level"] = "相关"
    conflict = any("冲突" in code for code in assessment["codes"])
    rule = (
        "明确关注"
        if matches
        else "日程变更"
        if scheduled
        else "本人考试"
        if exam
        else "偏好建议"
        if assessment["level"] == "仅建议"
        else "本人义务"
        if "原文明确要求办理" in assessment["codes"]
        else "课表冲突"
        if conflict
        else "课程与年级"
    )
    summary = " · ".join(
        action["text"]
        for action in facts["actions"]
        if not action["times"]
        or any(
            t["kind"] != "原定"
            and (
                t["at"] is None
                or t.get("end", t["at"]) > now
                or t["kind"] == "开始"
                and (item["ends"] is None or item["ends"] > now)
            )
            for t in action["times"]
        )
    )[:240]
    direction = (
        "请核对本人考场和考试时间"
        if exam
        else "请按新安排更新日程"
        if item["change"] == "事项变更"
        else "请先核对适用条件，再按对应方式提交"
        if re.search(r"报名|申请", facts["topic"] + summary)
        else "请提前准备并提交材料"
        if re.search(r"材料|提交|上传", summary)
        else "请核对缴费方式和截止时间"
        if "缴费" in summary
        else "请核对以下安排"
    )
    advice = [
        "取消原安排，请核对最新通知。"
        if item["change"] == "安排取消"
        else direction + "。" + summary
        if summary
        else "请查看原文和所列附件，核对办理要求。"
    ]
    if assessment["eligibility"] == "信息不足":
        advice.append(
            "请先核实资格。"
            + "、".join(code for code in assessment["codes"] if re.search(r"待核实|待更新", code))
        )
    if conflict:
        advice.append("与已知日程冲突，建议尽早联系通知中的负责部门。")
    priority = (
        3
        if exam or assessment["level"] == "必办"
        else 2
        if item["change"] in ("事项变更", "安排取消")
        else int(bool(matches))
    )
    return {
        **assessment,
        "rule": rule,
        "summary": summary,
        "advice": "\n".join(advice),
        "matches": matches,
        "why": "需要重新办理" if reopen and not scheduled else item["change"],
        "reason": " · ".join(reason),
        "priority": priority,
    }


class Proactive:
    def __init__(self, index, model=None):
        self.db, self.model = index.db, model
        self.ledger = Ledger(index, model)

    async def _users(self):
        async with self.db.sessions() as tx:
            return list(
                await tx.scalars(
                    text(
                        'SELECT "user" FROM profiles UNION SELECT "user" FROM follows UNION SELECT "user" FROM impacts'
                    )
                )
            )

    async def _reviews(self, user, item, now):
        async with self.db.sessions() as tx:
            follows = await _allowed(tx, user, item, now)
        results = []
        for follow in follows:
            params = {
                "u": user,
                "id": follow["id"],
                "r": follow["revision"],
                "m": item["id"],
                "v": item["version"],
            }
            async with self.db.sessions() as tx:
                cached = await tx.scalar(
                    text("""
                    SELECT result FROM reviews WHERE "user"=:u AND concern=:id AND revision=:r AND matter=:m AND version=:v
                """),
                    params,
                )
            try:
                verdict = (
                    json.loads(cached)
                    if cached
                    else await follow_match(follow, item["notice"], item["facts"], self.model)
                )
            except (FactError, ValueError):
                logger.warning(
                    "notice_follow_review_failed key=%s version=%d", item["key"], item["version"]
                )
                continue
            if not cached:
                async with self.db.transaction() as tx:
                    await tx.execute(
                        text("""
                        INSERT INTO reviews("user",concern,revision,matter,version,result)
                        SELECT :u,:id,:r,:m,:v,:result WHERE EXISTS(
                          SELECT 1 FROM follows WHERE "user"=:u AND id=:id AND revision=:r)
                        ON CONFLICT DO NOTHING
                    """),
                        {**params, "result": encode(verdict)},
                    )
            if verdict["match"]:
                results.append(
                    ({**verdict, "id": follow["id"], "text": follow["text"]}, follow["revision"])
                )
        return results

    async def _assess(self, user, item, now):
        params = {
            "user": user,
            "id": item["id"],
            "version": item["version"],
            "category": item["facts"]["category"],
            "now": now,
        }
        async with self.db.sessions() as tx:
            if not await current_matter(tx, item["id"]) or await tx.scalar(
                text('SELECT 1 FROM muted WHERE "user"=:user AND category=:category'), params
            ):
                return
        reviews = await self._reviews(user, item, now)
        async with self.db.transaction() as tx:
            if not await tx.scalar(
                text(
                    "SELECT 1 FROM matters WHERE id=:id AND version=:version AND state='open' FOR UPDATE"
                ),
                params,
            ):
                return
            if not await current_matter(tx, item["id"]) or await tx.scalar(
                text('SELECT 1 FROM muted WHERE "user"=:user AND category=:category'), params
            ):
                return
            row = (
                (
                    await tx.execute(
                        text('SELECT * FROM impacts WHERE "user"=:user AND matter=:id FOR UPDATE'),
                        params,
                    )
                )
                .mappings()
                .first()
            )
            prior = {**row, "detail": json.loads(row["detail"])} if row else {}
            scheduled = bool(
                prior.get("attending")
                and (
                    item["change"] == "安排取消"
                    or item["change"] == "事项变更"
                    and re.search(
                        r"更换|调整|改为|更改|变更|延期",
                        item["notice"]["title"] + " " + item["notice"]["text"],
                    )
                )
            )
            changes = " ".join(
                a["text"] + " " + " ".join(t["raw"] for t in a["times"])
                for a in item["facts"]["actions"]
            )
            needs_action = prior.get("version") != item["version"] and (
                scheduled or re.search(r"重新提交|重新报名|重新确认|须重新|务必重新", changes)
            )
            if prior.get("state") == "已处理" and not needs_action:
                return
            allowed = await _allowed(tx, user, item, now)
            valid = {(follow["id"], follow["revision"], follow["text"]): follow for follow in allowed}
            matches = [
                found for found, version in reviews if (found["id"], version, found["text"]) in valid
            ]
            active = [
                valid[found["id"], version, found["text"]]
                for found, version in reviews
                if found in matches
            ]
            profile = await _profile(tx, user)
            preferred = "" if item["silent"] else preference(profile, item["facts"], normalize)
            rejected = await tx.scalar(
                text("""
                SELECT 1 FROM outcomes WHERE "user"=:user AND matter=:id AND action='不相关' AND target=''
            """),
                params,
            )
            events = await tx.scalars(
                text("""
                SELECT m.facts FROM impacts i JOIN matters m ON i.matter=m.id AND i.version=m.version
                WHERE i."user"=:user AND m.id<>:id AND m.state='open'
                AND (attending=1 OR (m.facts::jsonb->>'category'='考试' AND i.detail::jsonb->>'level'='必办' AND i.state='open'))
            """),
                params,
            )
            calendar = [slot for value in events for slot in intervals(json.loads(value))]
            assessment = assess_impact(
                profile, item["facts"], now, bool(matches), bool(prior.get("attending")), calendar
            )
            old = prior.get("detail", {})
            personal = (
                assessment["level"] in ("必办", "相关")
                or old.get("school")
                and assessment["level"] == "不确定"
            )
            reopen = bool(
                needs_action
                and prior.get("state") == "已处理"
                and (prior.get("attending") or old.get("matches"))
                or prior.get("state") == "open"
                and prior["version"] == item["version"]
                and old.get("why") == "需要重新办理"
            )
            if (
                assessment["level"] == "无关"
                or not matches
                and (not personal and not preferred or rejected or item["silent"])
                and not reopen
            ):
                if prior.get("state") == "open":
                    await cancel(tx, user, item["id"], "关注已变化", now)
                    await tx.execute(
                        text("UPDATE impacts SET state='hidden' WHERE \"user\"=:user AND matter=:id"),
                        params,
                    )
                return
            detail = _details(item, assessment, matches, preferred, scheduled, reopen, now)
            if prior and prior["version"] != item["version"]:
                await cancel(tx, user, item["id"], "事项变更", now)
            if prior and old.get("eligibility") != detail["eligibility"]:
                await cancel(tx, user, item["id"], "画像变化", now)
            await tx.execute(
                text("""
                INSERT INTO impacts("user",matter,version,detail,state,created) VALUES(:user,:id,:version,:detail,'open',:now)
                ON CONFLICT("user",matter) DO UPDATE SET version=excluded.version,detail=excluded.detail,state='open',
                  snooze=CASE WHEN impacts.version=excluded.version THEN impacts.snooze END,
                  seen=CASE WHEN impacts.version=excluded.version THEN impacts.seen END
            """),
                {**params, "detail": encode(detail)},
            )
            for follow in active:
                if follow["once_only"] and (
                    not follow["eligibleOnly"] or detail["eligibility"] == "满足"
                ):
                    await tx.execute(
                        text("UPDATE follows SET locked=:id WHERE id=:follow AND locked IS NULL"),
                        {**params, "follow": follow["id"]},
                    )
            await _enqueue(tx, user, item, detail, active, now)

    async def _check(self, users, now, key=None):
        async with self.db.sessions() as tx:
            rows = (
                (
                    await tx.execute(
                        text("""
                SELECT * FROM matters WHERE state='open' AND (CAST(:key AS text) IS NULL OR id IN(
                  SELECT matter FROM matter_sources WHERE key=:key))
                ORDER BY silent,observed,ends,id
            """),
                        {"key": key},
                    )
                )
                .mappings()
                .all()
            )
        for row in rows:
            item = matter(row)
            for user in users:
                await self._assess(user, item, now)

    async def event(self, job):
        if self.model is None:
            return
        now = now_ms()
        users = await self._users()
        if users:
            start, terms = await self.ledger.matching(now)
            await self.ledger.consume(job, now, start, terms)
            async with self.db.transaction() as tx:
                await expire(tx, now)
            await self._check(users, now, job.key)

    async def recheck(self):
        now = now_ms()
        async with self.db.transaction() as tx:
            await expire(tx, now)
        if self.model is None or not (users := await self._users()):
            return
        start, terms = await self.ledger.matching(now)

        async def consume(job):
            await self.ledger.consume(job, now, start, terms)

        await self.ledger.recheck(now, consume)
        await self._check(users, now)

    async def publish(self, now=None):
        now = now_ms() if now is None else now
        async with self.db.transaction() as tx:
            await tx.execute(text("SELECT pg_advisory_xact_lock(12092160)"))
            await expire(tx, now)
            rows = (
                (
                    await tx.execute(
                        text("""
                SELECT q.*,i.detail,i.state AS impact_state,i.version AS impact_version,m.facts,m.notice,
                  m.ends,m.silent,m.observed,m.state AS matter_state
                FROM agenda_queue q JOIN impacts i ON i."user"=q."user" AND i.matter=q.matter JOIN matters m ON m.id=q.matter
                WHERE q.state='ready' AND q.available<=:now AND (i.snooze IS NULL OR i.snooze<=:now)
                ORDER BY i.detail::jsonb->>'priority' DESC,q.expires IS NULL,q.expires,q.available,q.id
                FOR UPDATE OF i SKIP LOCKED
            """),
                        {"now": now},
                    )
                )
                .mappings()
                .all()
            )
            published: dict[str, set[str]] = {}
            for row in rows:
                user, matter_id = row["user"], row["matter"]
                selected = published.setdefault(user, set())
                if len(selected) >= 3 and matter_id not in selected:
                    continue
                params = {
                    "id": row["id"],
                    "now": now,
                    "user": user,
                    "matter": matter_id,
                    "version": row["version"],
                }
                state, reason = "cancelled", "事项失效"
                if (
                    row["matter_state"] == row["impact_state"] == "open"
                    and row["impact_version"] == row["version"]
                ):
                    if not await current_matter(tx, matter_id):
                        continue
                    detail = json.loads(row["detail"])
                    profile = await _profile(tx, user)
                    item = matter({**row, "id": matter_id})
                    matches = {match["id"] for match in detail["matches"]}
                    following = [
                        f
                        for f in await _allowed(tx, user, item, now)
                        if f["id"] in matches
                        and (not f["eligibleOnly"] or detail["eligibility"] == "满足")
                    ]
                    if (
                        detail["profileVersion"] != profile["revision"]
                        or (
                            detail.get("school")
                            and not valid_school(profile, now)
                            and detail["eligibility"] == "满足"
                        )
                        or detail["rule"] != "明确关注"
                        and detail["eligibility"] != "满足"
                    ):
                        reason = "画像变化"
                    elif (
                        not await _enabled(tx, detail["rule"])
                        or detail["rule"] == "明确关注"
                        and not following
                    ):
                        reason = "关注已变化"
                    else:
                        at = quiet(now, row["expires"], any(f["urgent"] for f in following))
                        if at is None or matter_id in selected:
                            state, reason = "skipped", "安静时段内截止" if at is None else "合并同一事项"
                        elif at > now:
                            await tx.execute(
                                text("UPDATE agenda_queue SET available=:at WHERE id=:id"),
                                {**params, "at": at},
                            )
                            continue
                        else:
                            await tx.execute(
                                text("""
                                UPDATE impacts SET seen=NULL,snooze=NULL WHERE "user"=:user AND matter=:matter AND version=:version
                            """),
                                params,
                            )
                            state, reason = "published", "站内提醒"
                            selected.add(matter_id)
                await tx.execute(
                    text("UPDATE agenda_queue SET state=:state,reason=:reason,stamp=:now WHERE id=:id"),
                    {**params, "state": state, "reason": reason},
                )
            return {user: ids for user, ids in published.items() if ids}
