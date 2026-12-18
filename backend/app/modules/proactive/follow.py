"""Apply an explicitly authorized web chat command within its own conversation."""

import json
import re
from datetime import date

from sqlalchemy import select, text, update

from app.api.access import now_ms
from app.modules.notices.bm25 import normalize

from . import actions, learning
from .service import DEFAULTS, read_policy, today

CONTROL = re.compile(r"^(确认|确定|确认关注|确认取消|取消|算了|撤销|撤销上一步)$")
AUTHORIZATION = {
    "add": r"关注|订阅|提醒|记得|通知我|帮我盯|帮我留意|跟踪|盯一下|推送|(?:下次|以后|一有|有了).{0,60}告诉我",
    "edit": r"改为|改成|更改|设置|调整|提前|修改|改到",
    "pause": r"暂停|暂时别|先别|停一下",
    "resume": r"恢复|继续提醒|重新开启",
    "remove": r"取关|取消(?:这个|我的|对)?.{0,30}(?:关注|订阅|提醒|推送)|删除|不再(?:发|提醒|关注)|别再发",
    "attend": r"已(?:经)?报(?:了)?名|报名成功|会参加|确定参加",
    "ask": r"关注|订阅|提醒|推送|留意|取消|暂停|跟踪|通知我",
}
HYPOTHETICAL = re.compile(
    r"不会参加|未报名|没有报名|还没报名|是否已报名|已报名吗|(?:如何|怎么|什么是|假如|比如|举例).{0,10}(?:订阅|关注|提醒|推送)"
)
NEGATED_ADD = re.compile(r"取消|取关|不要|不用|不想|别再|是否|暂停|已关注|关注过|关注.*了吗")
VERBS = {"add": "关注", "edit": "调整", "remove": "取消关注", "pause": "暂停", "resume": "恢复"}


def _item(row):
    return {
        **read_policy(row.policy),
        "id": row.id,
        "text": row.text,
        "user": row.user,
        "once": bool(row.once_only),
        "until": row.until_day,
        "created": row.created,
        "status": row.status,
        "source": row.source,
        "locked": row.locked,
        "revision": row.revision,
    }


def _description(follow):
    parts = [
        follow["text"],
        *("包含" + item for item in follow["include"]),
        *("排除" + item for item in follow["exclude"]),
        "仅下一件" if follow["once"] else "持续关注",
        "截至 " + follow["until"] if follow["until"] else "",
        "即时提醒" if follow["instant"] else "、".join(follow["digests"]) + " 汇总",
        ("提前 " + "、".join(map(str, follow["hours"])) + " 小时") if follow["hours"] else "",
        "紧急时可在夜间提醒" if follow["urgent"] else "",
        "仅确认符合时提醒" if follow["eligibleOnly"] else "",
        "已暂停" if follow["status"] == "paused" else "",
    ]
    return " · ".join(filter(None, parts))


def _selection(items, value):
    if re.fullmatch(r"[1-9][0-9]*", value):
        index = int(value) - 1
        return items[index] if index < len(items) else None
    matched = [row for row in items if value and normalize(value) in normalize(row["text"])]
    return matched[0] if len(matched) == 1 else None


def _interest(values, prior, subject, question):
    result = {**DEFAULTS, **(prior or {}), **{key: values[key] for key in DEFAULTS if key in values}}
    result.update(
        text=subject,
        once=values.get(
            "once", bool(prior and prior["once"]) or "下次" in question or "下一次" in question
        ),
        until=values.get("until", prior["until"] if prior else ""),
    )
    if len(subject) < 2 or len(subject) > 200:
        return None
    try:
        if result["until"] and date.fromisoformat(result["until"]).isoformat() != result["until"]:
            return None
    except (TypeError, ValueError):
        return None
    if result["until"] and result["until"] < today():
        return None
    if (
        set(result["include"]) & set(result["exclude"])
        or any(not t.strip() or len(t) > 200 for t in result["include"] + result["exclude"])
        or not 1 <= len(result["digests"]) <= 6
        or any(not re.fullmatch(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]", v) for v in result["digests"])
        or len(result["hours"]) > 8
        or any(not 0 < hour <= 720 for hour in result["hours"])
    ):
        return None
    result["instant"] = bool(
        re.search(r"即时|立刻|马上|一出|第一时间|立即|直接提醒", question)
        or prior
        and prior["instant"]
        and not re.search(r"改为汇总|取消即时", question)
    )
    result["eligibleOnly"] = bool(
        re.search(r"(?:仅|只).{0,12}符合|符合.{0,8}才", question)
        or prior
        and prior["eligibleOnly"]
        and not re.search(r"不论|无论", question)
    )
    if result["urgent"] and not (
        prior and prior["urgent"] or re.search(r"夜间|半夜|安静时段|紧急例外", question)
    ):
        result["urgent"] = False
    return result


async def manage_follow(
    db, user, conversation, revision, question, values, token, active, reference=None
):
    channel = "web:" + conversation
    q = question.strip().rstrip("。！!？?")
    now = now_ms()
    model = db.models["follows"]
    async with db.transaction() as tx:
        key = {"u": user, "c": conversation}
        await tx.execute(
            text(
                "INSERT INTO conversations(user_id,id,revision) VALUES (:u,:c,0) ON CONFLICT DO NOTHING"
            ),
            key,
        )
        current = await tx.scalar(
            text("SELECT revision FROM conversations WHERE user_id=:u AND id=:c FOR UPDATE"), key
        )
        if current != revision:
            return None
        await actions.lock(tx, user)
        if not await active():
            return None
        params = {"u": user, "c": channel, "token": token, "now": now}
        existing = await tx.scalar(
            text('SELECT response FROM commands WHERE "user"=:u AND token=:token'), params
        )
        if existing is not None:
            return existing
        rows = (
            await tx.scalars(select(model).where(model.user == user).order_by(model.created, model.id))
        ).all()
        all_items = [_item(row) for row in rows]
        items = [
            item
            for item in all_items
            if item["status"] != "finished" and (not item["until"] or item["until"] >= today())
        ]
        listing = (
            "\n".join(f"{i}. {_description(item)}" for i, item in enumerate(items, 1))
            or "暂无关注事项。"
        )
        pending = json.loads(
            await tx.scalar(
                text("""
            SELECT change FROM proposals WHERE "user"=:u AND channel=:c AND expires>:now
        """),
                params,
            )
            or "{}"
        )
        control = bool(CONTROL.fullmatch(q))
        operation = values["op"]
        if not control and operation == "query":
            return listing if re.search(AUTHORIZATION["ask"], q) else None

        async def answer(message, tracked=None):
            if tracked is not None:
                await tx.execute(
                    text("""
                    INSERT INTO proposals("user",channel,change,expires) VALUES(:u,:c,:change,:expires)
                    ON CONFLICT("user",channel) DO UPDATE SET change=excluded.change,expires=excluded.expires
                """),
                    {
                        **params,
                        "change": json.dumps(tracked, ensure_ascii=False),
                        "expires": now + 300_000,
                    },
                )
            else:
                await tx.execute(text('DELETE FROM proposals WHERE "user"=:u AND channel=:c'), params)
            await tx.execute(
                text('INSERT INTO commands("user",token,response) VALUES(:u,:token,:response)'),
                {**params, "response": message},
            )
            return message

        request = (pending.get("ask", "") + " " + q).strip()

        async def ask(message):
            return await answer(message, {"ask": request[-1000:]})

        if control:
            if re.fullmatch(r"取消|算了", q):
                return await answer("已放弃本次操作。" if pending else "没有有效的待确认操作。")
            if q.startswith("撤销"):
                return await _undo(db, tx, model, user, all_items, pending.get("undo"), answer)
            command = pending.get("command")
            if not command:
                return await answer("没有待确认的关注操作。")
            operation = command["op"]
            if operation not in VERBS:
                return await answer("关注列表已变化，请重新查看。")
            if q == "确认取消" and operation != "remove" or q == "确认关注" and operation != "add":
                return await answer("确认内容不一致，请重新操作。")
            prior_id = command.get("id", pending.get("id"))
            prior_revision = command.get("revision", pending.get("revision"))
            before = next((f for f in items if f["id"] == prior_id), None)
            if (before and before["revision"]) != prior_revision or prior_id and before is None:
                return await answer("关注列表已变化，请重新查看。")
            interest = command["interest"]
            if (
                operation == "add"
                and before is None
                and any(f["text"] == interest["text"] for f in items)
            ):
                return await answer("关注列表已变化，请重新查看。")
        else:
            if (
                operation not in AUTHORIZATION
                or not re.search(AUTHORIZATION[operation], request)
                or HYPOTHETICAL.search(q)
            ):
                return None
            if operation == "add" and NEGATED_ADD.search(re.split(r"[，。；]", q)[0]):
                return None
            topic = values.get("topic", "").strip()
            target = values.get("target", topic).strip()
            if operation == "attend":
                return await _attend(db, tx, user, q, target, answer, ask)
            if operation == "ask":
                return await ask(values.get("clarification") or "想关注哪件事？")
            selected = _selection(items, target)
            relative = operation == "add" and re.search(
                r"类似|同类|这个|上面|这条|刚才|这种|第.{1,5}[条篇]", request
            )
            linked = reference if relative else None
            subject = (learning.topic_of(linked["title"]) or linked["title"]) if linked else topic
            if relative and not linked:
                return await ask("想关注哪条通知？请提供名称或编号。")
            before = (
                next((item for item in items if item["text"] == subject), None)
                if operation == "add"
                else selected
            )
            if operation != "add" and before is None:
                return await ask("请指定关注名称或编号。\n" + listing)
            subject = subject or (before["text"] if before else "")
            interest = (
                _interest(values, before, subject, request) if operation in ("add", "edit") else None
            )
            if operation in ("add", "edit") and interest is None:
                return await ask("请补充明确的关注主题和有效时间。")
            named = (
                bool(linked or subject and normalize(subject) in normalize(request))
                if operation == "add"
                else (
                    bool(
                        target
                        and normalize(target) in normalize(request)
                        and (not topic or normalize(topic) in normalize(request))
                    )
                )
            )
            if (
                not named
                or operation == "add"
                and before
                or re.search(r"如果我|假如|比如|举例|能否介绍", q)
            ):
                description = _description({**interest, "status": "active"}) if interest else target
                return await answer(
                    f"请核对{VERBS[operation]}「{description}」，5 分钟内回复确认或取消。",
                    {
                        "command": {
                            "op": operation,
                            "id": before["id"] if before else None,
                            "revision": before["revision"] if before else None,
                            "interest": interest,
                        },
                    },
                )

        if operation in ("pause", "resume"):
            if before is None:
                return await answer("关注列表已变化，请重新查看。")
            await tx.execute(
                update(model)
                .where(model.id == before["id"])
                .values(
                    status="paused" if operation == "pause" else "active",
                    revision=model.revision + 1,
                )
            )
            await tx.execute(
                db.metadata.tables["changes"].insert().values(user=user, action=operation, stamp=now)
            )
            if operation == "pause":
                await actions.invalidate(tx, user, before["id"], now)
        else:
            await actions.change(db, tx, user, before["id"] if before else "", interest)
        after = None
        filter_text = interest["text"] if interest else before["text"] if before else ""
        if operation != "remove":
            after = _item(
                await tx.scalar(select(model).where(model.user == user, model.text == filter_text))
            )
        label = _description(after) if after else filter_text
        return await answer(
            f"已{VERBS[operation]}「{label}」。可回复撤销。",
            {"undo": {"before": before, "after": after}},
        )


async def _undo(db, tx, model, user, items, undo, answer):
    if not undo:
        return await answer("没有可以撤销的关注操作。")
    before, after = undo.get("before"), undo.get("after")
    current = next((item for item in items if after and item["id"] == after["id"]), None)
    changed = after and (
        not current or any(current[field] != after[field] for field in ("revision", "status"))
    )
    if changed or before and any(item["text"] == before["text"] and item != current for item in items):
        return await answer("关注已变化，请重新查看。")
    if before:
        await actions.change(db, tx, user, after["id"] if after else "", before, before["source"])
        await tx.execute(
            update(model)
            .where(model.user == user, model.text == before["text"])
            .values(
                status=before["status"],
                locked=before["locked"],
                created=before["created"],
            )
        )
    elif after:
        await actions.change(db, tx, user, after["id"], None)
    return await answer("已撤销上一次关注操作。")


async def _attend(db, tx, user, question, target, answer, ask):
    rows = (
        (
            await tx.execute(
                text("""
        SELECT m.id,m.version,m.facts::jsonb->>'topic' AS text FROM impacts i JOIN matters m
        ON m.id=i.matter AND i.version=m.version WHERE i."user"=:u AND i.state='open'
        AND m.state='open' AND (m.ends IS NULL OR m.ends>:now) ORDER BY i.created DESC LIMIT 30
    """),
                {"u": user, "now": now_ms()},
            )
        )
        .mappings()
        .all()
    )
    selected = _selection(rows, target)
    if not selected or normalize(target) not in normalize(question):
        return await ask("请说明已经报名或确定参加的事项名称。")
    now = now_ms()
    model = db.models["impacts"]
    result = await tx.scalar(
        update(model)
        .where(
            model.user == user,
            model.matter == selected["id"],
            model.version == selected["version"],
            model.state == "open",
        )
        .values(attending=1)
        .returning(model.matter)
    )
    if not result:
        return await answer("事项已变化，请重新查看。")
    await learning.record(tx, user, selected["text"], "会参加")
    await tx.execute(
        db.metadata.tables["outcomes"]
        .insert()
        .values(
            user=user,
            matter=selected["id"],
            version=selected["version"],
            action="会参加",
            target="",
            stamp=now,
        )
    )
    return await answer("已加入日程「" + selected["text"] + "」。")
