import json
import os
import secrets
import subprocess
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

from app.core.errors import Code
from app.db.database import database_url
from app.db.migrate import apply_legacy, migrate
from app.main import create_app
from app.modules.affairs_daily.client import MockTransport
from app.modules.agent.router import ndjson
from app.modules.agent.runtime import MockModel
from app.modules.agent.runtime.model import text as say
from app.modules.agent.runtime.model import use

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture(scope="module")
def database(tmp_path_factory):
    base = os.environ["TEST_DATABASE_URL"]
    root = create_engine(database_url(base))
    schema = "contract_" + uuid4().hex
    with root.begin() as conn:
        conn.exec_driver_sql(f"CREATE SCHEMA {schema}")
    url = (
        database_url(base)
        .set(drivername="postgresql", query={"options": "-csearch_path=" + schema + ",public"})
        .render_as_string(hide_password=False)
    )
    old = {k: os.environ.get(k) for k in ("DLUT_TEST_SCHEMA", "LOCALAPPDATA")}
    os.environ.update(DLUT_TEST_SCHEMA=schema, LOCALAPPDATA=str(tmp_path_factory.mktemp("contract")))
    try:
        yield url
    finally:
        for k, value in old.items():
            if value is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = value
        with root.begin() as conn:
            conn.exec_driver_sql(f"DROP SCHEMA {schema} CASCADE")
        root.dispose()


@pytest.fixture(scope="module")
def web(database):
    # Exercise the actual old writer, including scrypt, Cookies, JSONB and notification versions.
    seed = """
    import {siteStore} from "./backend/runtime/lib/site/store.ts";
    import {ConversationStore} from "./backend/runtime/lib/agent/conversation.ts";
    import {migrate} from "./scripts/migrate.mjs";
    const old=siteStore();
    await migrate(old.db);
    const cookie=await old.register("compat",process.env.TEST_PWD,await old.issue(null));
    const user=await old.user(cookie);
    await new ConversationStore(old.db).save(user.id,0,{question:"模拟提问",answer:"模拟回答",sources:[{
       href:"/notices/campus/123",files:[{name:"文件",href:"/api/notices/campus/123?file=012"}]}]},false);
    process.stdout.write(cookie);
    await old.db.close();
    """
    pwd = secrets.token_urlsafe(20)
    cookie = subprocess.check_output(
        ["node", "--input-type=module", "-e", seed],
        cwd=ROOT,
        env={**os.environ, "DATABASE_URL": database, "TEST_PWD": pwd},
    ).decode()
    migrate(database)
    with TestClient(
        create_app(database),
        base_url="http://localhost:3000",
        headers={"Origin": "http://localhost:3000"},
    ) as c:
        c.cookies.set("dlut-site-3000", cookie, domain="localhost.local", path="/")
        assert c.get("/api/v1/site/session").json()["data"]["username"] == "compat"
        assert c.delete("/api/v1/site/session").is_success
        assert (
            c.post("/api/v1/site/session", json={"username": "compat", "password": pwd}).status_code
            == 200
        )
        yield c


def data(response):
    assert response.is_success, (response.status_code, response.json().get("errcode"))
    body = response.json()
    assert set(body) == {"errcode", "errmsg", "data"}
    assert body["errcode"] == 0 and body["errmsg"] == "success"
    return body["data"]


def test_schema_and_errors(web):
    paths = web.app.openapi()["paths"]
    assert len(paths) > 40 and all(path.startswith("/api/v1/") for path in paths)
    assert "/api/v1/campus/{view}" not in paths
    assert len({item.value.number for item in Code}) == len(Code)
    assert web.get("/api/auth").status_code == 404
    assert web.patch("/api/v1/site/session").status_code == 405
    assert web.post("/api/v1/site/session", content="invalid").status_code == 415
    assert web.post("/api/internal/qq/outbox", json={}).status_code == 401
    assert web.get("/api/v1/agent/capabilities").json()["data"] == {"available": False}
    assert web.get("/api/v1/agent/conversations/invalid").status_code == 422
    assert web.get("/api/v1/notices/invalid/0").json()["errcode"] == 150001


def test_school_session_and_permissions(web):
    assert data(web.get("/api/v1/school/session")) == {"stage": "idle"}
    for path in ("campus/profile", "campus/courses", "doors/devices"):
        r = web.get("/api/v1/" + path)
        assert r.status_code == 401 and r.json()["errcode"] == 120001
    assert web.post("/api/v1/doors/devices/invalid/open", json={"confirm": False}).status_code == 422
    assert web.get("/api/v1/admin/proactive/metrics").is_success
    assert web.post("/api/v1/admin/proactive/extractions/1/retry").json()["errcode"] == 180002
    assert web.get("/api/v1/site/session", headers={"Sec-Fetch-Site": "cross-site"}).status_code == 403


def test_conversations(web):
    base = "/api/v1/agent/conversations"
    assert data(web.get(base))[0]["id"] == "default"
    previous = data(web.get(base + "/default"))
    assert (
        previous["turns"][0]["sources"][0]["files"][0]["href"]
        == "/api/v1/notices/campus/123/attachments/012"
    )
    question = {"question": "test", "revision": 1}
    assert web.post(base + "/default/turns", json=question).json()["errcode"] == 160002
    assert data(web.request("DELETE", base + "/default", json={"revision": 1})) == {
        "revision": 2,
        "turns": [],
    }
    assert web.post(base + "/default/turns", json=question).json()["errcode"] == 160001
    assert web.request("DELETE", base + "/default", json={"revision": 1}).json()["errcode"] == 160001


def test_daily_service_hitl_over_http(web):
    base = "/api/v1/agent/conversations/" + str(uuid4())
    leave = {
        "leave_type": "事假",
        "scope": "市内",
        "start": "2026-12-20 08:00",
        "end": "2026-12-21 18:00",
        "detail_address": "开发区某医院",
        "emergency_contact": "张三",
        "emergency_phone": "13900139000",
        "reason": "家中有事",
    }
    web.app.state.agent_model = MockModel(
        [[use("a", "affairs_leave_apply_submit", **leave)], [say("已取消，未办理。")]]
    )

    def lines(response):
        assert response.is_success
        return [json.loads(line) for line in response.text.splitlines()]

    try:
        # 未登录大工：真实 Node 桥返回需要登录，对话挂起。
        first = lines(web.post(base + "/turns", json={"question": "帮我请假", "revision": 0}))
        assert first[-1]["errcode"] == 0 and first[-1]["data"]["type"] == "interrupt"
        assert first[-1]["data"]["interrupt"]["kind"] == "auth"
        pending = data(web.get(base))["pendingInterrupt"]
        assert pending["question"] == "帮我请假" and pending["kind"] == "auth"
        assert (
            web.post(base + "/turns", json={"question": "请假", "revision": 0}).json()["errcode"]
            == 160005
        )
        stale = {"revision": 0, "interruptId": "x", "kind": "auth", "action": "retry"}
        assert lines(web.post(base + "/resume", json=stale))[-1]["errcode"] == 160006
        cancel = {**stale, "interruptId": pending["id"], "action": "cancel"}
        done = lines(web.post(base + "/resume", json=cancel))[-1]
        assert done["data"]["type"] == "done" and done["data"]["revision"] == 1
        history = data(web.get(base))
        assert "pendingInterrupt" not in history and history["turns"][0]["answer"] == "已取消，未办理。"
        assert [s["tool"] for s in history["turns"][0]["steps"]] == ["affairs_leave_apply_submit"]
        assert web.post(base + "/resume", json=cancel).json()["errcode"] == 160006

        # 已登录大工：多轮追问续接 -> 审批卡片 -> 修改后确认（演练模式）-> 清空对话同时清理检查点。
        web.app.state.affairs_transport = MockTransport(signed_in=True)
        report_args = {
            "fbxxid": "fb-1",
            "mode": "离校",
            "start_date": "2026-12-20",
            "end_date": "2026-12-22",
            "destination_category": "返乡",
            "region_code": "110101",
            "detail_address": "北京市某地",
            "emergency_contact": "张三",
            "emergency_phone": "13900139000",
        }
        web.app.state.agent_model = MockModel(
            [
                [say("请提供离返校日期和目的地。")],
                [use("b", "affairs_leave_report_submit", **report_args)],
                [say("演练完成，未真实提交。")],
                [use("c", "affairs_leave_report_back_school", djid="dj-1")],
            ]
        )
        ask1 = lines(web.post(base + "/turns", json={"question": "我要离校报备", "revision": 1}))[-1]
        assert ask1["data"]["type"] == "done" and ask1["data"]["revision"] == 2
        # 第二轮不含关键词，仍由上轮日常服务上下文续接。
        ask2 = lines(
            web.post(base + "/turns", json={"question": "12月20日去北京，回家", "revision": 2})
        )[-1]
        assert ask2["data"]["type"] == "interrupt" and ask2["data"]["interrupt"]["kind"] == "approval"
        appr = ask2["data"]["interrupt"]
        assert appr["payload"]["dryRun"] is True
        edited = {
            "revision": 2,
            "interruptId": appr["id"],
            "kind": "approval",
            "action": "edit",
            "data": {"arguments": {**report_args, "detail_address": "上海市某地"}},
        }
        done2 = lines(web.post(base + "/resume", json=edited))[-1]
        assert done2["data"]["type"] == "done" and done2["data"]["revision"] == 3
        # 触发新中断后直接清空对话，验证检查点也被清理。
        ask3 = lines(web.post(base + "/turns", json={"question": "帮我确认返校", "revision": 3}))[-1]
        assert ask3["data"]["type"] == "interrupt"
        assert data(web.request("DELETE", base, json={"revision": 3})) == {"revision": 4, "turns": []}
        assert "pendingInterrupt" not in data(web.get(base))
    finally:
        if hasattr(web.app.state, "agent_model"):
            del web.app.state.agent_model
        if hasattr(web.app.state, "affairs_transport"):
            del web.app.state.affairs_transport


def test_proactive(web):
    base = "/api/v1/proactive"
    assert data(web.get(base + "/unread")) == {"unread": 0}
    assert data(web.get(base + "/inbox"))["cards"] == []
    preferences = {"major": "软件工程", "level": "本科", "preferences": "", "campus": "开发区"}
    data(web.put(base + "/preferences", json=preferences))
    data(web.put(base + "/preferences/learning", json={"enabled": True}))
    assert data(web.get(base + "/preferences"))["learning"]
    data(web.post(base + "/signals", json={"topic": "选课"}))
    data(web.post(base + "/follows", json={"text": "考试安排", "once": True}))
    item = data(web.get(base + "/inbox"))["follows"][0]
    assert item["hours"] == [24]
    url = base + "/follows/" + item["id"]
    data(web.patch(url, json={"enabled": False}))
    assert data(web.get(base + "/follows"))[0]["status"] == "paused"
    data(web.delete(url))
    assert web.delete(url).json()["errcode"] == 170002
    assert web.post(base + "/bindings/qq", json={"qq": "123456"}).json()["errcode"] == 170004


async def test_ndjson():
    async def stream():
        payload = b"".join(
            (json.dumps(value, ensure_ascii=False) + "\n").encode()
            for value in [{"type": "delta", "text": "中文"}, {"type": "conflict"}]
        )
        for b in payload:
            yield bytes([b])

    rows = [json.loads(line) async for line in ndjson(stream())]
    assert [r["errcode"] for r in rows] == [0, 160001]
    assert rows[0]["data"]["text"] == "中文"


def test_partial_upgrade_and_drift(database):
    engine = create_engine(database_url(database))
    schema = "old_" + uuid4().hex
    legacy = database_url(database).set(query={"options": "-csearch_path=" + schema + ",public"})
    db = create_engine(legacy)
    try:
        with engine.begin() as c:
            c.exec_driver_sql(f"CREATE SCHEMA {schema}")
        with db.begin() as c:
            c.exec_driver_sql("CREATE TABLE schema_migrations(version integer primary key)")
            for i in range(1, 4):
                apply_legacy(c, i)
            c.exec_driver_sql("ALTER TABLE users ADD COLUMN drift int")
        with pytest.raises(RuntimeError, match="不符"):
            migrate(legacy.render_as_string(hide_password=False))
        with db.begin() as c:
            c.exec_driver_sql("ALTER TABLE users DROP COLUMN drift")
        migrate(legacy.render_as_string(hide_password=False))
        with db.connect() as c:
            assert c.scalar(text("SELECT max(version) FROM schema_migrations")) == 5
            assert c.scalar(text("SELECT version_num FROM alembic_version")) == "add_agent_checkpoints"
            assert c.scalar(text("SELECT to_regclass(current_schema()||'.wiki_rules')")) is None
            assert c.scalar(text("SELECT to_regclass(current_schema()||'.wiki_sources')")) is None
    finally:
        db.dispose()
        with engine.begin() as c:
            c.exec_driver_sql(f"DROP SCHEMA {schema} CASCADE")
        engine.dispose()


def test_inbox_actions(web, database):
    import time

    user = data(web.get("/api/v1/site/session"))["id"]
    base = "/api/v1/proactive"
    now = int(time.time() * 1000)
    engine = create_engine(database_url(database))
    notice = {
        "title": "示例通知",
        "date": "2026-12-11",
        "key": "campus/1",
        "url": "https://example.invalid/",
    }
    facts = {"topic": "考试安排", "actions": [], "evidence": [{"text": "示例"}], "category": "考试"}
    detail = {
        "why": "测试",
        "matches": [],
        "level": "相关",
        "priority": 1,
        "reason": "示例",
        "advice": "查看",
    }
    with engine.begin() as conn:
        conn.execute(
            text("""INSERT INTO matters(id,key,version,state,change,notice,facts,observed,silent)
            VALUES('m1','campus/1',1,'open','首次发现',:notice,:facts,:now,0)"""),
            {"notice": json.dumps(notice), "facts": json.dumps(facts), "now": now},
        )
        conn.execute(
            text("""INSERT INTO impacts("user",matter,version,state,detail,created)
            VALUES(:uid,'m1',1,'open',:detail,:now)"""),
            {"uid": user, "detail": json.dumps(detail), "now": now},
        )
        conn.execute(
            text("""INSERT INTO evaluations("user",matter,version,rule,level,reason,mode,stamp,planned)
            VALUES(:uid,'m1',1,'明确关注','相关','测试','站内',:now,:now)"""),
            {"uid": user, "now": now},
        )
    engine.dispose()
    assert data(web.get(base + "/unread"))["unread"] == 1
    assert data(web.get(base + "/inbox"))["cards"][0]["id"] == "m1"

    def op(action, version=1):
        return web.post(base + "/inbox/m1/outcomes", json={"version": version, "operation": action})

    assert op("已处理", 2).json()["errcode"] == 170001
    data(op("已读"))
    assert data(web.get(base + "/unread"))["unread"] == 0
    data(op("会参加"))
    assert data(web.get(base + "/inbox"))["cards"][0]["attending"]
    data(op("已处理"))
    assert data(web.get(base + "/inbox"))["cards"] == []
    assert len(data(web.get(base + "/history"))) == 2
    metrics = data(web.get("/api/v1/admin/proactive/metrics"))
    assert metrics["metrics"]["确认已处理"] == "1 件"
    data(web.put(base + "/preferences/school", json={"enabled": False}))
    assert web.request("DELETE", base + "/memory", json={"confirm": False}).status_code == 422
    data(web.request("DELETE", base + "/memory", json={"confirm": True}))
    assert data(web.get(base + "/history")) == []


def test_stream_through_fastapi(web, database, monkeypatch):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from threading import Thread

    class Model(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            assert self.path == "/v1/messages"
            self.rfile.read(int(self.headers["content-length"]))
            payload = json.dumps(
                {"content": [{"type": "text", "text": "你好！"}], "stop_reason": "end_turn"}
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    with ThreadingHTTPServer(("127.0.0.1", 0), Model) as mock:
        thread = Thread(target=mock.serve_forever, daemon=True)
        thread.start()
        monkeypatch.setenv("LLM_API_KEY", "fixture")
        monkeypatch.setenv("LLM_BASE_URL", f"http://127.0.0.1:{mock.server_port}")
        try:
            with TestClient(
                create_app(database),
                base_url="http://localhost:3000",
                headers={"Origin": "http://localhost:3000"},
            ) as c:
                c.cookies.update(web.cookies)
                endpoint = "/api/v1/agent/conversations/" + str(uuid4())
                response = c.post(endpoint + "/turns", json={"question": "你好", "revision": 0})
                assert response.status_code == 200
                assert response.headers["content-type"].startswith("application/x-ndjson")
                events = [json.loads(line) for line in response.iter_lines()]
                assert events[-1]["data"]["type"] == "done" and events[-1]["data"]["revision"] == 1
                assert all(e["errcode"] == 0 for e in events)
                assert data(c.get(endpoint))["turns"][0]["answer"]
        finally:
            mock.shutdown()
            thread.join()


def test_campus_conclusions():
    from app.modules.campus.service import prepare_view

    view = prepare_view("program", {"earned": 4, "outsideEarned": 3, "required": 6, "modules": []})
    assert (view["credited"], view["percent"], view["earned"]) == (7, 100, 4)
    courses = [
        {"needsSchedule": False, "published": False, "exempt": True},
        {"needsSchedule": True, "published": False, "exempt": True},
    ]
    assert [c["status"] for c in prepare_view("course-table", {"courses": courses})["courses"]] == [
        "无需排课",
        "排课未发布",
    ]


def test_robot_compatibility(web, database, monkeypatch):
    token = secrets.token_urlsafe(32)
    monkeypatch.setenv("DLUT_QQ_TOKEN", token)
    with TestClient(create_app(database), base_url="http://localhost:3000") as app:
        app.cookies.update(web.cookies)
        internal = "/api/internal/qq/"
        auth = {"authorization": "Bearer " + token}
        site = {"origin": "http://localhost:3000"}
        robot = {"bot": "12345678"}
        assert app.post(internal + "outbox", json=robot, headers={**auth, **site}).status_code == 400
        assert app.post(internal + "outbox", json=robot, headers=auth).json() is None
        address = "/api/v1/proactive/bindings/qq"
        binding = data(app.post(address, json={"qq": "23456789"}, headers=site))
        assert binding["bot"] == robot["bot"] and binding["enabled"]
        msg = {**robot, "qq": "23456789", "message": "1", "text": "/clear"}
        response = app.post(internal + "chat", json=msg, headers=auth).json()
        assert "已清空" in response["text"] and "errcode" not in response
        assert app.post(internal + "chat", json=msg, headers=auth).json() is None
        ack = {**robot, "id": response["id"], "message": "45", "status": "sent"}
        assert app.post(internal + "receipts", json=ack, headers=auth).json() is None
        assert not data(app.patch(address, json={"enabled": False}, headers=site))["enabled"]
        assert not data(app.delete(address, headers=site))["qq"]


def test_permissions_and_rollback_writer(web, database):
    invite = data(web.post("/api/v1/admin/invites"))["code"]
    username = "regular-user"
    password = secrets.token_urlsafe(18)
    with TestClient(
        create_app(database),
        base_url="http://localhost:3000",
        headers={"origin": "http://localhost:3000"},
    ) as c:
        data(
            c.post(
                "/api/v1/site/registrations",
                json={"username": username, "password": password, "invite": invite},
            )
        )
        assert c.get("/api/v1/admin/invites").json()["errcode"] == 100002
        assert c.get("/api/v1/admin/proactive/metrics").status_code == 403
        assert data(c.get("/api/v1/agent/conversations")) == []
        # The previous app can verify a newly created account and read its unexpired session.
        check = """
        import {siteStore} from "./backend/runtime/lib/site/store.ts";
        import assert from "node:assert/strict";
        const store=siteStore();
        const user=await store.user(process.env.TEST_COOKIE);
        assert.equal(user.username,"regular-user");
        const login=await store.login(user.username,process.env.TEST_PWD);
        assert.equal((await store.user(login)).id,user.id);
        await store.db.close();
        """
        subprocess.run(
            ["node", "--input-type=module", "-e", check],
            check=True,
            cwd=ROOT,
            env={
                **os.environ,
                "DATABASE_URL": database,
                "TEST_COOKIE": c.cookies["dlut-site-3000"],
                "TEST_PWD": password,
            },
        )
