import json
from uuid import uuid4

from sqlalchemy import delete, select, text, update
from sqlalchemy.dialects.postgresql import insert

from app.api.access import now_ms
from app.core.errors import BusinessError, Code
from app.modules.agent.student import enrollment_year

from . import learning
from .service import DEFAULTS


async def lock(tx, user):
    await tx.execute(text("SELECT pg_advisory_xact_lock(hashtext(:uid))"), {"uid": user})


async def cancel(tx, user, matter, reason, now):
    await tx.execute(
        text("""UPDATE agenda_queue SET state='cancelled',stamp=:now,reason=:reason
        WHERE "user"=:uid AND matter=:matter AND state='ready'"""),
        {"uid": user, "matter": matter, "reason": reason, "now": now},
    )


async def invalidate(tx, user, follow_id, now):
    await tx.execute(
        text("""UPDATE agenda_queue SET state='cancelled',reason='关注已变化',stamp=:now
        WHERE "user"=:uid AND state='ready' AND matter IN
        (SELECT matter FROM impacts WHERE "user"=:uid AND state='open' AND EXISTS(
            SELECT 1 FROM jsonb_array_elements(detail::jsonb->'matches') AS entries(value)
            WHERE value->>'id'=:id))"""),
        {"uid": user, "id": follow_id, "now": now},
    )


async def change(db, tx, user, follow_id, interest, source="user"):
    m = db.models["follows"]
    now = now_ms()
    existing = (
        await tx.scalar(select(m).where(m.user == user, m.id == follow_id).with_for_update())
        if follow_id
        else None
    )
    if follow_id and not existing:
        raise BusinessError(Code.FOLLOW_CHANGED)
    if interest:
        same = await tx.scalar(
            select(m).where(m.user == user, m.text == interest["text"]).with_for_update()
        )
        if existing and same and existing.id != same.id:
            raise BusinessError(Code.FOLLOW_CHANGED)
        existing = existing or same
        if existing:
            if (
                existing.text != interest["text"]
                or not interest["once"]
                or existing.status == "finished"
            ):
                existing.locked = None
            if existing.status == "finished":
                existing.status = "active"
            existing.revision += 1
            item = existing
        else:
            item = m(id=str(uuid4()), user=user, created=now, source=source)
            tx.add(item)
        item.text = interest["text"]
        item.once_only = int(interest["once"])
        item.until_day = interest["until"]
        item.policy = json.dumps(
            {key: interest.get(key, default) for key, default in DEFAULTS.items()},
            ensure_ascii=False,
            separators=(",", ":"),
        )
        action = "edit" if existing else "add"
    elif existing:
        await learning.record(tx, user, existing.text, "取消关注")
        await tx.delete(existing)
        r = db.models["reviews"]
        await tx.execute(delete(r).where(r.user == user, r.concern == follow_id))
        action = "remove"
    else:
        raise BusinessError(Code.FOLLOW_CHANGED)
    await tx.execute(db.metadata.tables["changes"].insert().values(user=user, action=action, stamp=now))
    if existing:
        await invalidate(tx, user, existing.id, now)


async def edit(db, user, follow_id, interest):
    async with db.transaction() as tx:
        await lock(tx, user)
        await change(db, tx, user, follow_id, interest)


async def pause(db, user, follow_id, enabled):
    async with db.transaction() as tx:
        await lock(tx, user)
        now = now_ms()
        m = db.models["follows"]
        if not await tx.scalar(
            update(m)
            .where(m.user == user, m.id == follow_id, m.status != "finished")
            .values(status="active" if enabled else "paused")
            .returning(m.id)
        ):
            raise BusinessError(Code.FOLLOW_CHANGED)
        await tx.execute(
            db.metadata.tables["changes"]
            .insert()
            .values(user=user, action="resume" if enabled else "pause", stamp=now)
        )
        if not enabled:
            await invalidate(tx, user, follow_id, now)


async def suggestion(db, user, topic, accept):
    async with db.transaction() as tx:
        await lock(tx, user)
        if not any(item["topic"] == topic for item in await learning.suggested(db, tx, user)):
            raise BusinessError(Code.SUGGESTION_CHANGED)
        if accept:
            await change(db, tx, user, "", {"text": topic, "once": False, "until": ""}, "suggestion")
        await learning.record(tx, user, topic, "接受" if accept else "忽略")


async def clear(db, user):
    async with db.transaction() as tx:
        await lock(tx, user)
        for key in (
            "profiles",
            "follows",
            "proposals",
            "reviews",
            "impacts",
            "outcomes",
            "muted",
            "agenda_queue",
            "commands",
            "signals",
            "learning",
            "evaluations",
            "changes",
        ):
            table = db.metadata.tables[key]
            await tx.execute(delete(table).where(table.c.user == user))


async def consent(db, user, enabled):
    async with db.transaction() as tx:
        await lock(tx, user)
        profile = db.models["profiles"]
        updated = {"synced": int(enabled), "revision": profile.revision + 1}
        if not enabled:
            updated.update(term=None, updated=0)
        await tx.execute(
            insert(profile)
            .values(user=user, synced=int(enabled))
            .on_conflict_do_update(index_elements=[profile.user], set_=updated)
        )
        if not enabled:
            await _clear_school(tx, user, keep_year=True)


async def _clear_school(tx, user, *, keep_year):
    params = {"uid": user, "keep": keep_year, "now": now_ms(), "detail": json.dumps({
        "level": "不确定", "reason": "需要刷新教务资料", "priority": 0,
        "codes": ["资料失效"], "advice": "请重新核实教务资料。",
    }, ensure_ascii=False)}
    await tx.execute(text("""
        UPDATE profiles SET year=CASE WHEN :keep THEN year END,term=NULL,updated=0,revision=revision+1
        WHERE "user"=:uid AND (term IS NOT NULL OR updated<>0 OR (NOT :keep AND year IS NOT NULL))
    """), params)
    await tx.execute(text("""WITH invalid AS (
        UPDATE impacts SET detail=(detail::jsonb || CAST(:detail AS jsonb))::text WHERE "user"=:uid
        AND (detail::jsonb->>'school'='true' OR (NOT :keep AND detail::jsonb->>'codes' LIKE '%入学年份%'))
        RETURNING matter)
        UPDATE agenda_queue SET state='cancelled',reason='画像变化',stamp=:now
        WHERE "user"=:uid AND state='ready' AND matter IN (SELECT matter FROM invalid)
    """), params)


async def clear_school(db, user, keep_year=False):
    async with db.transaction() as tx:
        await lock(tx, user)
        await _clear_school(tx, user, keep_year=keep_year)


async def remember_year(db, user, student_number):
    year = enrollment_year(student_number)
    if not year:
        return False
    async with db.transaction() as tx:
        await lock(tx, user)
        return bool(await tx.scalar(text("""
            INSERT INTO profiles("user",year) VALUES(:uid,:year)
            ON CONFLICT("user") DO UPDATE SET year=excluded.year,revision=profiles.revision+1
            WHERE profiles.year IS DISTINCT FROM excluded.year RETURNING year
        """), {"uid": user, "year": year}))


async def snapshot(db, user, student_number, timetable, *, revision=None):
    term = None
    if timetable and timetable["semester"] == timetable["currentSemester"]:
        fields = ("name", "code", "classCode", "teachers", "published", "exempt", "needsSchedule")
        term = json.dumps({
            "start": timetable["startDate"][:10], "end": timetable["endDate"][:10],
            "semester": timetable["semester"], "courses": [
                {key: course[key] for key in fields} for course in timetable["courses"]
            ],
            "sessions": timetable["sessions"], "periods": timetable["periods"],
        }, ensure_ascii=False, separators=(",", ":"))
    async with db.transaction() as tx:
        await lock(tx, user)
        return bool(await tx.scalar(text("""
            UPDATE profiles SET year=:year,term=:term,updated=:now,revision=revision+1
            WHERE "user"=:uid AND synced=1 AND (CAST(:revision AS bigint) IS NULL OR revision=:revision)
            RETURNING revision
        """), {"uid": user, "year": enrollment_year(student_number), "term": term,
               "now": now_ms(), "revision": revision}))


async def outcome(db, user, matter, version, operation, target):
    now = now_ms()
    async with db.transaction() as tx:
        await lock(tx, user)
        m, i, f, q = (
            db.models["matters"],
            db.models["impacts"],
            db.models["follows"],
            db.models["agenda_queue"],
        )
        row = await tx.scalar(
            select(m).where(m.id == matter, m.version == version, m.state == "open").with_for_update()
        )
        impact = await tx.scalar(
            select(i)
            .where(i.user == user, i.matter == matter, i.version == version, i.state == "open")
            .with_for_update()
        )
        if not row or not impact or (row.ends is not None and row.ends <= now):
            raise BusinessError(Code.MATTER_CHANGED)
        facts = json.loads(row.facts)
        if operation == "已读":
            impact.seen = impact.seen or now
            await tx.execute(
                text("""UPDATE evaluations SET seen=coalesce(seen,:now)
                WHERE "user"=:uid AND matter=:matter AND version=:v"""),
                {"now": now, "uid": user, "matter": matter, "v": version},
            )
            return
        if operation == "已处理":
            impact.state = operation
            target = ""
            await cancel(tx, user, matter, operation, now)
            await tx.execute(
                update(f)
                .where(f.user == user, f.locked == matter, f.once_only == 1)
                .values(status="finished")
            )
        elif operation == "稍后":
            planned = await tx.scalar(
                select(q)
                .where(q.user == user, q.matter == matter, q.state == "ready")
                .order_by(q.available)
                .limit(1)
                .with_for_update()
            )
            limit = planned.expires if planned and planned.expires is not None else row.ends
            timestamp = int(target) if target.isascii() and target.isdigit() and len(target) <= 16 else 0
            if (
                timestamp <= max(now, planned.available if planned else 0)
                or timestamp > 9007199254740991
                or (limit is not None and timestamp >= limit)
            ):
                raise BusinessError(Code.INVALID, message="提醒时间无效。")
            if planned:
                planned.available = timestamp
                planned.reason = "稍后提醒"
            impact.snooze = timestamp
        elif operation == "不相关":
            matches = json.loads(impact.detail)["matches"]
            if (target and not any(entry["id"] == target for entry in matches)) or (
                not target and matches
            ):
                raise BusinessError(Code.MATTER_CHANGED)
            await cancel(tx, user, matter, operation, now)
            await tx.execute(
                update(f).where(f.user == user, f.id == target, f.locked == matter).values(locked=None)
            )
            if len(matches) <= 1:
                impact.state = "hidden"
        elif operation == "关闭此类":
            target = facts["category"]
            await tx.execute(
                insert(db.models["muted"]).values(user=user, category=target).on_conflict_do_nothing()
            )
            params = {"uid": user, "category": target, "now": now}
            await tx.execute(
                text("""UPDATE agenda_queue SET state='cancelled',reason='已关闭此类',stamp=:now
                WHERE "user"=:uid AND state='ready' AND matter IN
                (SELECT id FROM matters WHERE facts::jsonb->>'category'=:category)"""),
                params,
            )
            await tx.execute(
                text("""UPDATE impacts SET state='hidden' WHERE "user"=:uid AND state='open'
                AND matter IN (SELECT id FROM matters WHERE facts::jsonb->>'category'=:category)"""),
                params,
            )
        elif operation in {"会参加", "取消参加"}:
            impact.attending = int(operation == "会参加")
        else:
            raise BusinessError(Code.INVALID)
        if operation in {"已处理", "不相关", "关闭此类", "会参加"}:
            await learning.record(tx, user, facts["topic"], operation)
        await tx.execute(
            db.metadata.tables["outcomes"]
            .insert()
            .values(
                user=user, matter=matter, version=version, action=operation, target=target, stamp=now
            )
        )
