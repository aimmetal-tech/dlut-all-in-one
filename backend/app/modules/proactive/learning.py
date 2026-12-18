import re
import unicodedata
from datetime import date, timedelta

from sqlalchemy import delete, select, text
from sqlalchemy.dialects.postgresql import insert

from .service import today

TOPICS = [
    ("英语四六级报名", r"四[、和]?六级|四级|六级|\bcet[46]?\b"),
    ("CSP 认证", r"\bcsp\b|ccfcsp"),
    ("形势与政策", r"形策|形势[与和]?政策"),
    ("选课", r"选课|补退选|退课|补选|预选|正选"),
    ("奖学金", "奖学金"),
    ("助学金", "助学金"),
    ("补缓考", "补缓考|缓考|补考"),
    ("考试安排", "考试周|考试安排|考场"),
    ("保研推免", "保研|推免"),
    ("毕业设计", "毕业设计|毕设|毕业论文"),
    ("实习", "实习"),
    ("创新创业", "创新创业|大学生创新|大创"),
    ("志愿服务", "志愿者|志愿服务"),
    ("转专业", "转专业"),
]


def topic_of(value):
    value = unicodedata.normalize("NFKC", value)
    return next((name for name, p in TOPICS if re.search(p, value, re.IGNORECASE | re.ASCII)), None)


def since():
    return (date.fromisoformat(today()) - timedelta(days=29)).isoformat()


async def record(tx, user, value, action):
    topic = topic_of(value)
    if not topic:
        return
    if not await tx.scalar(
        text('SELECT enabled FROM learning WHERE "user"=:uid FOR SHARE'), {"uid": user}
    ):
        return
    await tx.execute(
        text("""INSERT INTO signals VALUES(:uid,:topic,:today,:action,1)
        ON CONFLICT("user",topic,day,action) DO UPDATE SET count=signals.count+1"""),
        {"uid": user, "topic": topic, "today": today(), "action": action},
    )
    await tx.execute(
        text('DELETE FROM signals WHERE "user"=:uid AND day<:start'), {"uid": user, "start": since()}
    )


async def toggle(db, user, enabled):
    async with db.transaction() as tx:
        m = db.models["learning"]
        await tx.execute(
            insert(m)
            .values(user=user, enabled=int(enabled))
            .on_conflict_do_update(index_elements=[m.user], set_={"enabled": int(enabled)})
        )
        if not enabled:
            signals = db.models["signals"]
            await tx.execute(delete(signals).where(signals.user == user))


async def suggested(db, tx, user):
    if not await tx.scalar(
        text('SELECT enabled FROM learning WHERE "user"=:uid FOR SHARE'), {"uid": user}
    ):
        return []
    f, m = db.models["follows"], db.models["muted"]
    interests = await tx.scalars(select(f.text).where(f.user == user))
    muted = (await tx.scalars(select(m.category).where(m.user == user))).all()
    known = {
        topic_of(t) or re.sub(r"\s", "", unicodedata.normalize("NFKC", t)).lower() for t in interests
    }
    rows = await tx.execute(
        text("""
        SELECT topic,count(DISTINCT day) FILTER (WHERE action IN ('提问','搜索','已处理','会参加')) AS days
        FROM signals WHERE "user"=:uid AND day BETWEEN :start AND :today GROUP BY topic
        HAVING count(DISTINCT day) FILTER(WHERE action IN ('提问','搜索','已处理','会参加'))>=3
        AND count(*) FILTER(WHERE action IN ('忽略','不相关','关闭此类','接受','取消关注'))=0
        ORDER BY days DESC,topic"""),
        {"uid": user, "start": since(), "today": today()},
    )
    return [
        {"topic": t, "days": days}
        for t, days in rows
        if t not in known
        and re.sub(r"\s", "", t).lower() not in known
        and not any(category in t for category in muted)
    ]


async def suggestions(db, user):
    async with db.sessions() as tx:
        return await suggested(db, tx, user)
