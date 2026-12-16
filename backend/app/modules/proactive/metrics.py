from math import floor

from sqlalchemy import text

from app.api.access import now_ms

RULES = ("本人义务", "本人考试", "课表冲突", "日程变更", "课程与年级")

SAMPLES = text("""WITH results AS (
    SELECT e.id id,e."user",e.matter,e.version,e.rule,e.reason,e.level,e.mode,e.stamp,e.planned,e.deadline,e.seen,e.review,
      (m.facts::jsonb->>'topic') topic,
      min(CASE WHEN o.action='已处理' THEN o.stamp END) done,
      max(CASE WHEN o.action='不相关' THEN 1 ELSE 0 END) negative,
      max(CASE WHEN o.action='关闭此类' THEN 1 ELSE 0 END) closed
    FROM evaluations e JOIN matters m ON e.matter=m.id
    LEFT JOIN outcomes o ON e."user"=o."user" AND e.matter=o.matter AND e.version=o.version
    WHERE e.stamp BETWEEN :start AND :now AND (:rule='' OR e.rule=:rule) GROUP BY e.id,e."user",e.matter,e.version,e.rule,e.reason,e.level,e.mode,e.stamp,e.planned,e.deadline,e.seen,e.review,m.facts
  ) SELECT r.id,r.rule,r.reason,r.level,r.mode,r.stamp,r.planned,r.deadline,r.seen,r.review,r.topic,r.done,r.negative,r.closed,
      min(d.received) sent,count(d.batch) sends,count(d.batch)-count(DISTINCT q.id) duplicates,
      sum(CASE WHEN d.claimed>r.done THEN 1 ELSE 0 END) "afterDone"
    FROM results r LEFT JOIN agenda_queue q ON q."user"=r."user" AND q.matter=r.matter AND q.version=r.version
    LEFT JOIN deliveries d ON d.plan=q.id AND d.state='sent'
    GROUP BY r.id,r.rule,r.reason,r.level,r.mode,r.stamp,r.planned,r.deadline,r.seen,r.review,r.topic,r.done,r.negative,r.closed ORDER BY r.stamp DESC""")


def ratio(part, total):
    if not total:
        return "—"
    return f"{floor(part / total * 1000 + 0.5) / 10:g}% ({part}/{total})"


def delay(ms):
    return "—" if ms is None else str(floor(ms + 0.5)) + " ms"


def metrics(samples, changes, timing, now):
    def count(test):
        return sum(bool(test(s)) for s in samples)

    required = [
        s
        for s in samples
        if s.level == "必办" and s.deadline is not None and s.deadline <= now and s.mode != "观察"
    ]
    deadlines = [s for s in required if s.mode == "QQ"]
    completed = [s.done - s.sent for s in samples if s.sent and s.done and s.sent <= s.done]
    reviewed = count(lambda s: s.review)
    return {
        "发现至正文入库均时": delay(timing.capture),
        "正文入库至分析均时": delay(timing.analysis),
        "必办截止前 QQ 送达": ratio(
            sum(bool(s.sent and s.sent < s.deadline) for s in deadlines), len(deadlines)
        ),
        "抽检误报率": ratio(count(lambda s: s.review == "误判"), reviewed),
        "必办截止前触达": ratio(
            sum(any(t and t < s.deadline for t in (s.seen, s.done, s.sent)) for s in required),
            len(required),
        ),
        "办结后仍提醒": ratio(count(lambda s: s.afterDone > 0), count(lambda s: s.done)),
        "重复提醒": ratio(sum(s.duplicates for s in samples), sum(s.sends for s in samples)),
        "标记不相关": ratio(count(lambda s: s.negative), len(samples)),
        "关闭此类": ratio(count(lambda s: s.closed), len(samples)),
        "暂停占关注操作": ratio(changes.paused, changes.total),
        "平台发送成功": str(count(lambda s: s.sent)) + " 件",
        "站内已查看": str(count(lambda s: s.seen)) + " 件",
        "确认已处理": str(count(lambda s: s.done)) + " 件",
        "发送至处理均时": str(floor(sum(completed) / len(completed) / 60000 + 0.5)) + " 分钟"
        if completed
        else "—",
        "抽检准确率": ratio(count(lambda s: s.review == "准确"), reviewed),
    }


async def report(db, days, rule):
    now = now_ms()
    params = {"now": now, "start": now - days * 86400000, "rule": rule}
    async with db.sessions() as tx:
        samples = (await tx.execute(SAMPLES, params)).all()
        changes = (
            await tx.execute(
                text("""SELECT count(*) total,count(*) FILTER (WHERE action='pause') paused
            FROM changes WHERE stamp BETWEEN :start AND :now"""),
                params,
            )
        ).one()
        timing = (
            await tx.execute(
                text("""SELECT avg(observed-listed)::float AS capture,
            avg(analyzed-observed)::float AS analysis FROM notice_versions WHERE silent=0 AND
            observed BETWEEN :start AND :now AND listed IS NOT NULL"""),
                params,
            )
        ).one()
        enabled = set(await tx.scalars(text("SELECT rule FROM rule_modes WHERE enabled=1")))
        paused = (
            await tx.execute(
                text("""SELECT key,version,attempts,failure FROM jobs WHERE task='events'
            AND available IS NULL ORDER BY priority DESC,version DESC LIMIT 100""")
            )
        ).mappings()
        history = (
            await tx.execute(
                text("""SELECT q.state,q.stamp,q.reason,q.purpose,q.attempts,
            (m.facts::jsonb->>'topic') topic FROM agenda_queue q LEFT JOIN matters m ON q.matter=m.id
            WHERE q.state IN ('failed','unknown','cancelled') AND q.stamp>=:start
            AND (:rule='' OR EXISTS(SELECT 1 FROM evaluations e WHERE e."user"=q."user" AND e.matter=q.matter
            AND e.version=q.version AND e.rule=:rule)) ORDER BY q.stamp DESC LIMIT 100"""),
                params,
            )
        ).mappings()
        return {
            "rules": [{"name": name, "enabled": name in enabled} for name in RULES],
            "samples": [r._asdict() for r in samples[:100]],
            "history": [dict(r) for r in history],
            "paused": [dict(r) for r in paused],
            "metrics": metrics(samples, changes, timing, now),
        }
