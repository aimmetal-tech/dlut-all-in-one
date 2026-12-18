import asyncio
import json
from datetime import datetime
from time import perf_counter

from sqlalchemy import text

from app.modules.agent.runtime.model import use
from app.modules.notices.feed import notice_ref
from app.modules.notices.index import NoticeIndex
from app.modules.notices.jobs import drain
from app.modules.proactive import delivery
from app.modules.proactive.facts import EXTRACTOR

from .common import ms, report, scratch

SCENARIOS = [
    ("第44次 CSP 认证报名", "即日起报名", "", True),
    ("本科生选课变更", "务必确认", "2024级", True),
    ("博士研究生复试", "务必确认", "博士研究生", False),
    ("论文定稿", "务必提交", "2023级", False),
    ("第45次 CSP 认证报名", "即日起报名", "未使用过免费机会", True),
    ("创新实践报名", "自愿参加", "", False),
    ("教学班信息核对", "务必确认", "2024级", True),
]
DEADLINE = "11月17日 17:00"
CLOCK = int(datetime.fromisoformat("2026-11-17T10:00:00+08:00").timestamp() * 1000)


class SimulatedModel:
    async def complete(self, _, messages, tools, *, tool_choice):
        name = tool_choice["name"]
        data = json.loads(messages[0]["content"][0]["text"])
        title, interest = data["title"], data.get("interest")
        _, action, audience, _ = next(row for row in SCENARIOS if row[0] == title)
        if name == "matches":
            return [
                use(
                    "fixture",
                    name,
                    match=bool(interest and interest in title),
                    hit=[interest] if interest else [],
                    evidence=[title],
                    excluded=[],
                )
            ]
        return [
            use(
                "fixture",
                name,
                matters=[
                    {
                        "topic": title,
                        "category": "报名",
                        "audience": [audience] if audience else [],
                        "courses": [],
                        "actions": [{"text": action, "times": [{"kind": "截止", "raw": DEADLINE}]}],
                        "evidence": [title],
                    }
                ],
            )
        ]


def feed(rows):
    notices = []
    for number, title in rows:
        reference = notice_ref("campus", str(number))
        if reference is None:
            raise RuntimeError("场景编号无效。")
        notices.append({"title": title, "source": "campus", "date": "2026-11-17", "url": reference.url})
    return [{"source": "campus", "status": "ok", "notices": notices}]


async def main():
    async with scratch("replay") as db:
        index = NoticeIndex(db)
        engine = delivery.Proactive(index, SimulatedModel())
        async with db.transaction() as tx:
            await tx.execute(
                text("""
                INSERT INTO profiles("user",level,campus,major,preferences,year)
                VALUES('student','本科生','开发区校区','软件工程','创新实践','2024')
            """)
            )
            await tx.execute(
                text("""
                INSERT INTO follows(id,"user",text,once_only,until_day,created)
                VALUES('fixture','student','CSP',0,'',:stamp)
            """),
                {"stamp": CLOCK},
            )
        await index.merge(feed([(100, "静默基线")]), archive=False)
        started = perf_counter()
        await index.merge(
            feed([(i, title) for i, (title, *_) in enumerate(SCENARIOS, 1)]), archive=False
        )
        listed = perf_counter()
        for i, (title, action, audience, _) in enumerate(SCENARIOS, 1):
            await index.save(f"campus/{i}", f"{title}，{audience}，{action}，{DEADLINE}", [])
        ready = perf_counter()
        original = delivery.now_ms
        delivery.now_ms = lambda: CLOCK
        try:
            await drain(db, "events", engine.event, extractor=EXTRACTOR)
            await drain(db, "events", engine.event, extractor=EXTRACTOR)
        finally:
            delivery.now_ms = original
        analysis = ms(ready)
        await engine.publish(CLOCK)
        # Each digest has a maximum of three items. Drain the next batch at the same fixture time.
        await engine.publish(CLOCK)
        async with db.sessions() as tx:
            sent = list(
                await tx.scalars(
                    text("""
                SELECT m.facts::jsonb->>'topic' FROM agenda_queue q JOIN matters m ON m.id=q.matter AND m.version=q.version
                WHERE q.state='published' AND (q.expires IS NULL OR q.stamp<q.expires)
            """)
                )
            )
        expected = {title for title, _, _, included in SCENARIOS if included}
        actual = set(sent)
        missed, false, duplicates = expected - actual, actual - expected, len(sent) - len(actual)
        report(
            {
                "samples": len(SCENARIOS),
                "expected": len(expected),
                "delivered": len(sent),
                "simulatedDiscoverySeconds": 60,
                "listMs": round((listed - started) * 1000, 2),
                "readMs": round((ready - listed) * 1000, 2),
                "analysisMs": analysis,
                "beforeDeadline": round(1 - len(missed) / len(expected), 4),
                "falseAlerts": round(len(false) / max(1, len(actual)), 4),
                "missed": round(len(missed) / len(expected), 4),
                "duplicates": round(duplicates / max(1, len(sent)), 4),
                "missedTopics": sorted(missed),
                "falseTopics": sorted(false),
            }
        )
        return not missed and not false and not duplicates


if __name__ == "__main__":
    raise SystemExit(0 if asyncio.run(main()) else 1)
