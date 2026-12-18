import hashlib
import json
import os
import secrets
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

from app.api.access import digest, now_ms
from app.core.errors import Code
from app.db.database import Database, database_url
from app.db.migrate import ROOT, apply_legacy, migrate
from app.main import create_app
from app.modules.affairs_daily.client import MockTransport
from app.modules.agent.router import ndjson
from app.modules.agent.routing import Intent
from app.modules.agent.runtime import AnthropicMessagesProvider, MockModel
from app.modules.agent.runtime.model import text as say
from app.modules.agent.runtime.model import use
from app.modules.notices.bm25 import Query, terms_for
from app.modules.notices.embedding import DIMENSIONS, LEGACY_VERSION, MODEL, VERSION, Embedder
from app.modules.notices.index import NoticeIndex
from app.modules.notices.jobs import Job, drain
from app.modules.notices.vectors import chunks, enqueue_stale_vectors, sync_vectors, write_passages
from app.modules.proactive.delivery import Proactive
from app.modules.proactive.facts import EXTRACTOR
from app.modules.proactive.follow import manage_follow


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
    # Install the original SQL ledger and a scrypt vector produced by the old Node writer.
    pwd = "fixture-legacy-password"
    cookie, uid = secrets.token_urlsafe(32), str(uuid4())
    salt = "123ab456cd789ef00011223344556677"
    hashed = ("8945838ccfab46d9b605e57326b4777d061fbd7d7838cb95893a720237585975859"
              "86affcb8667fabde6148751574555da2bc229494a1a16e08280572bb0836e")
    engine = create_engine(database_url(database))
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql("CREATE TABLE schema_migrations(version int primary key)")
            for version in range(1, 6):
                apply_legacy(conn, version)
            conn.execute(text("INSERT INTO users VALUES(:u,'compat',:salt,:hash,1)"), {"u": uid, "salt": salt, "hash": hashed})
            conn.execute(text("INSERT INTO sessions VALUES(:digest,:u,:expires)"),
                         {"digest": digest(cookie), "u": uid, "expires": now_ms() + 3_600_000})
            conn.execute(text("INSERT INTO conversations(user_id,id,revision) VALUES(:u,'default',1)"), {"u": uid})
            turn = {"question": "模拟提问", "answer": "模拟回答", "sources": [{
                "href": "/notices/campus/123", "files": [{"name": "文件", "href": "/api/notices/campus/123?file=012"}],
            }]}
            conn.execute(text("INSERT INTO turns(user_id,conversation_id,position,content) VALUES(:u,'default',1,CAST(:content AS jsonb))"),
                         {"u": uid, "content": json.dumps(turn, ensure_ascii=False)})
    finally:
        engine.dispose()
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
    assert web.post("/api/internal/qq/outbox", json={}).status_code == 404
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
        async def school_reader(profile=False):
            assert profile
            return {"profile": {"name": "模拟姓名", "studentNumber": "2024888877"}}

        web.app.state.agent_student_reader = school_reader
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
                [use("profile", "get_student_profile"), use("b", "affairs_leave_report_submit", **report_args)],
                [say("演练完成，未真实提交。")],
                [use("c", "affairs_leave_report_back_school", djid="dj-1")],
            ]
        )
        ask1 = lines(web.post(base + "/turns", json={"question": "我要离校报备", "revision": 1}))[-1]
        assert ask1["data"]["type"] == "done" and ask1["data"]["revision"] == 2
        # 追问同时核对教务档案与日常服务，两个工具由同一模型轮次选择。
        ask2 = lines(
            web.post(base + "/turns", json={"question": "查一下我哪年入学，12月20日去北京回家", "revision": 2})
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
        assert [step["tool"] for step in done2["data"]["steps"]] == ["get_student_profile", "affairs_leave_report_submit"]
        history = web.app.state.agent_model.calls
        assert len(history[1]["tools"]) == 19
        payload = json.dumps(history[2], ensure_ascii=False)
        assert "2024" in payload and "2024888877" not in payload and "模拟姓名" not in payload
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
        if hasattr(web.app.state, "agent_student_reader"):
            del web.app.state.agent_student_reader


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
    assert web.post(base + "/bindings/qq", json={"qq": "123456"}).status_code == 404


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


async def test_partial_upgrade_and_drift(database):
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
        dsn = legacy.render_as_string(hide_password=False)
        with pytest.raises(RuntimeError, match="发布回退"):
            migrate(dsn, preserve_rollback=True)
        with db.begin() as c:
            c.exec_driver_sql("ALTER TABLE users DROP COLUMN drift")
            c.exec_driver_sql("""INSERT INTO proposals VALUES
                ('fixture','qq','{}',100), ('fixture','web','{}',100)""")
            c.exec_driver_sql("""INSERT INTO commands VALUES
                ('fixture','qq:operation','reply'), ('fixture','web:operation','reply')""")
            c.exec_driver_sql("""INSERT INTO follows
                (id,"user",text,once_only,until_day,created,policy)
                VALUES ('sample','fixture','CSP',0,'',0,'{"qq":false,"instant":true}')""")
        migrate(dsn)
        migrate(dsn, preserve_rollback=True)
        with db.connect() as c:
            assert c.scalar(text("SELECT max(version) FROM schema_migrations")) == 5
            assert c.scalar(text("SELECT version_num FROM alembic_version")) == "remove_qq"
            assert c.scalar(text("SELECT to_regclass(current_schema()||'.wiki_rules')")) is None
            assert c.scalar(text("SELECT to_regclass(current_schema()||'.wiki_sources')")) is None
            removed = ("deliveries", "messages", "incoming", "bindings", "robots")
            for table in removed:
                assert c.scalar(text("SELECT to_regclass(current_schema()||'.'||:name)"), {"name": table}) is None
            assert c.scalar(text("SELECT channel FROM proposals")) == "web:default"
            assert c.scalar(text("SELECT token FROM commands")) == "web:default:operation"
            assert c.scalar(text("SELECT policy::jsonb FROM follows")) == {"instant": True}
        with db.begin() as c:
            config = Config()
            config.set_main_option("script_location", str(ROOT))
            config.attributes["connection"] = c
            command.downgrade(config, "add_agent_checkpoints")
            c.exec_driver_sql("INSERT INTO robots VALUES ('fixture', 1)")
        migrate(dsn, preserve_rollback=True)
        candidate = Database(dsn)
        try:
            await candidate.open()
            assert await candidate.ready()
            with db.connect() as c:
                assert c.scalar(text("SELECT version_num FROM alembic_version")) == "add_agent_checkpoints"
                assert c.scalar(text("SELECT bot FROM robots")) == "fixture"
        finally:
            await candidate.close()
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
            request = json.loads(self.rfile.read(int(self.headers["content-length"])))
            assert request["tool_choice"] == {"type": "tool", "name": "classify_intent"}
            payload = json.dumps(
                {"content": [use("route", "classify_intent", intent=Intent.DIRECT)], "stop_reason": "tool_use"}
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
        monkeypatch.delenv("LLM_ROUTER_MODEL", raising=False)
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
                assert events[-1]["data"]["type"] == "done" and events[-1]["data"]["revision"] == 1, events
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


async def test_native_search_and_vector_queue(web, database):
    db = Database(database)
    index = NoticeIndex(db)
    key = "campus/978002"
    title, body = "2026年秋季学期 CCF CSP 认证报名", "报名条件和缴费说明"
    url = "https://jxyxbzzx.dlut.edu.cn/info/1389/978002.htm"
    calls = []

    def embed(request):
        assert request.url.path == "/api/embed" and "Authorization" not in request.headers
        values = json.loads(request.content)["input"]
        calls.extend(values)
        return httpx.Response(200, json={
            "model": MODEL, "embeddings": [[2] + [0] * (DIMENSIONS - 1) for _ in values],
        })

    client = Embedder("http://localhost:11434", httpx.MockTransport(embed))

    async def encode(job: Job):
        await sync_vectors(db, client, job)

    try:
        async with db.transaction() as tx:
            version = await tx.scalar(text("""
                INSERT INTO notice_versions(key,hash,observed,kind,silent,snapshot)
                VALUES(:key,'fixture',1,'new',1,'{}') RETURNING id
            """), {"key": key})
            await tx.execute(text("""
                INSERT INTO notices(key,source,title,date,url,text,terms,size,version)
                VALUES(:key,'campus',:title,'2026-12-17',:url,:body,:terms,:size,:version)
            """), {"key": key, "title": title, "url": url, "body": body, "terms": terms_for(title + body),
                   "size": len(title + body), "version": version})
            assert version is not None
            await write_passages(tx, key, version, "body", chunks({
                "key": key, "source": "campus", "title": title, "text": body, "attachments": [],
            }))
            await tx.execute(
                text("UPDATE passages SET model=:model,embedding=CAST(:unit AS vector) WHERE key=:key"),
                {"model": LEGACY_VERSION, "unit": json.dumps([0, 1] + [0] * (DIMENSIONS - 2)), "key": key},
            )
        hits = await index.search(Query(["CSP"], source="campus"))
        assert [(hit["key"], hit["ranks"]) for hit in hits] == [(key, {"relevance": 1, "latest": 1})]
        assert (await index.list_recent(source="campus", start="2026-12-17"))[0]["key"] == key
        assert await index.current(key, version)
        await enqueue_stale_vectors(db, client.version)
        await enqueue_stale_vectors(db, client.version)
        await drain(db, "vectors", encode, only=(key, version))
        assert calls == ["校区通知 · " + title + "\n" + body]
        async with db.sessions() as tx:
            row = (await tx.execute(text("""
                SELECT model,embedding <=> CAST(:unit AS vector) distance FROM passages WHERE key=:key
            """), {"key": key, "unit": json.dumps([1] + [0] * (DIMENSIONS - 1))})).one()
            assert row == (VERSION, 0.0)
            assert not await tx.scalar(text("SELECT count(*) FROM jobs WHERE key=:key"), {"key": key})
        web.app.state.agent_model = MockModel([
            [say("这是工具阶段的过渡文本"), use("search", "search_notices", terms=["CSP"])],
            [use("read", "read_notice", keys=[key])],
            [say("已公布 CSP 认证报名和缴费说明 [1]。")],
            [use("rewrite", "get_previous_answer")],
            [say("CSP 报名已公布 [1]。")],
        ])
        endpoint = "/api/v1/agent/conversations/" + str(uuid4())
        response = web.post(endpoint + "/turns", json={"question": "CSP 认证报名有什么通知", "revision": 0})
        events = [json.loads(line) for line in response.iter_lines()]
        assert events[-1]["data"]["sources"][0]["href"] == "/notices/" + key
        assert "过渡文本" not in response.text
        assert events[-1]["data"]["reusable"]
        rewrite = web.post(endpoint + "/turns", json={"question": "把上条回答改短些，简要一点", "revision": 1})
        events = [json.loads(line) for line in rewrite.iter_lines()]
        assert events[-1]["data"]["sources"][0]["href"] == "/notices/" + key

        model = MockModel([
            [use("search1", "search_notices", terms=["CCF CSP"])],
            [use("search2", "search_notices", terms=["CSP", "报名"])],
            [say("CSP 已公布报名办法，对吗？")],
            [use("repair", "read_notice", keys=[key])],
            [say("已公布 CSP 报名和缴费说明。")],
            [say("已公布 CSP 报名和缴费说明。[1]")],
        ])
        web.app.state.agent_model = model
        endpoint = "/api/v1/agent/conversations/" + str(uuid4())
        question = "2026年秋季 CSP 认证报名有什么通知"
        response = web.post(endpoint + "/turns", json={"question": question, "revision": 0})
        events = [json.loads(line)["data"] for line in response.iter_lines()]
        assert [item["text"] for item in events if item["type"] == "delta"] == [
            "已公布 CSP 报名和缴费说明。[1]"
        ]
        assert events[-1]["sources"][0]["href"] == "/notices/" + key
        assert [tool["name"] for tool in model.calls[3]["tools"]] == ["read_notice"]
        assert not model.calls[5]["tools"]
        assert len(data(web.get(endpoint))["turns"]) == 1

        model = MockModel([
            [use("candidate", "search_notices", terms=["CSP"])],
            [say("NO_EVIDENCE")],
        ])
        web.app.state.agent_model = model
        response = web.post(
            "/api/v1/agent/conversations/" + str(uuid4()) + "/turns",
            json={"question": "本学期的 CSP 有校外补报名通道吗？", "revision": 0},
        )
        events = [json.loads(line)["data"] for line in response.iter_lines()]
        assert events[-1]["type"] == "done" and events[-1]["sources"] == []
        assert len(model.calls) == 2

        web.app.state.agent_model = MockModel([[say("CLARIFY:topic")]])
        response = web.post(
            "/api/v1/agent/conversations/" + str(uuid4()) + "/turns",
            json={"question": "能帮忙查一下吗？", "revision": 0},
        )
        events = [json.loads(line)["data"] for line in response.iter_lines()]
        assert next(item["text"] for item in events if item["type"] == "delta") == "你想查哪项通知或校园事项？"
    finally:
        if hasattr(web.app.state, "agent_model"):
            del web.app.state.agent_model
        async with db.transaction() as tx:
            for table in ("jobs", "passages", "notices", "notice_versions"):
                await tx.execute(text(f"DELETE FROM {table} WHERE key=:key"), {"key": key})
        await db.close()


async def test_public_route_uses_read_only_handoff_and_saves_once(web, database, monkeypatch):
    db = Database(database)
    await db.open()
    index = NoticeIndex(db)
    first, second = "campus/9893", "campus/9913"
    fixtures = [
        (first, "开发区英语六级入场通知", "2026年12月12日，六级14:30开始入场。"),
        (second, "教学楼封楼期间开放自习教室", "2026年12月12日，封楼期间C101教室开放自习。"),
    ]
    try:
        for key, title, body in fixtures:
            await index.merge([{
                "source": "campus",
                "status": "ok",
                "notices": [{
                    "source": "campus", "title": title, "date": "2026-12-10",
                    "url": f"https://jxyxbzzx.dlut.edu.cn/info/1389/{key.split('/')[-1]}.htm",
                }],
            }], archive=False)
            await index.save(key, body, [])
        monkeypatch.setenv("LLM_API_KEY", "router-fixture-key")
        monkeypatch.setenv("LLM_BASE_URL", "https://example.invalid")
        monkeypatch.setenv("LLM_MODEL", "router-fixture-model")
        monkeypatch.delenv("LLM_ROUTER_MODEL", raising=False)
        classify = AsyncMock(return_value=[use("route", "classify_intent", intent=Intent.PUBLIC)])
        monkeypatch.setattr(AnthropicMessagesProvider, "complete", classify)
        model = MockModel([
            [say("PARTIAL_EVIDENCE\n六级14:30开始入场。[1] 暂未核实自习教室。")],
            [use("read", "read_notice", keys=[second])],
            [say("六级14:30开始入场。[1] 封楼期间C101开放自习。[2]")],
        ])
        monkeypatch.setattr(web.app.state, "agent_model", model, raising=False)
        endpoint = "/api/v1/agent/conversations/" + str(uuid4())
        question = "六级几点开始入场？同时核对封楼时哪个教室开放自习。"
        response = web.post(endpoint + "/turns", json={"question": question, "revision": 0})
        events = [json.loads(line)["data"] for line in response.iter_lines()]
        assert events[-1]["type"] == "done", response.text
        assert classify.await_args.kwargs["tool_choice"] == {"type": "tool", "name": "classify_intent"}
        assert {source["href"] for source in events[-1]["sources"]} == {"/notices/" + first, "/notices/" + second}
        assert [event["text"] for event in events if event["type"] == "delta"] == [
            "六级14:30开始入场。[1] 封楼期间C101开放自习。[2]"
        ]
        assert {tool["name"] for tool in model.calls[1]["tools"]} == {"search_notices", "read_notice"}
        assert len(data(web.get(endpoint))["turns"]) == 1

        monkeypatch.setenv("LLM_NATIVE_CITATIONS", "true")

        class NativeFixture:
            async def complete(self, system, messages, tools):
                docs = [block for block in messages[-1]["content"] if block["type"] == "document"]
                blocks = []
                for title, answer, quote in [
                    ("六级入场通知", "📅 六级14:30开始入场。", "六级14:30开始入场。"),
                    ("开放自习教室", "封楼期间C101开放自习。", "封楼期间C101教室开放自习。"),
                ]:
                    index = next(i for i, doc in enumerate(docs) if title in doc["title"])
                    source = docs[index]["source"]["data"]
                    start = source.index(quote)
                    blocks.append({
                        "type": "text", "text": answer,
                        "citations": [{
                            "type": "char_location", "document_index": index, "cited_text": quote,
                            "start_char_index": start, "end_char_index": start + len(quote),
                        }],
                    })
                return blocks

        web.app.state.agent_model = NativeFixture()
        endpoint = "/api/v1/agent/conversations/" + str(uuid4())
        response = web.post(endpoint + "/turns", json={"question": question, "revision": 0})
        events = [json.loads(line)["data"] for line in response.iter_lines()]
        done = events[-1]
        assert done["type"] == "done", response.text
        assert {source["href"] for source in done["sources"]} == {"/notices/" + first, "/notices/" + second}
        assert len(done["citationAnchors"]) == 2
        assert done["citationAnchors"][0]["offset"] == len("📅 六级14:30开始入场。") + 1
        assert data(web.get(endpoint))["turns"][0]["citationAnchors"] == done["citationAnchors"]
    finally:
        async with db.transaction() as tx:
            for table in ("jobs", "passages", "notices", "notice_versions"):
                await tx.execute(text(f"DELETE FROM {table} WHERE key IN (:first,:second)"), {"first": first, "second": second})
        await db.close()


async def test_native_follow_idempotency_and_session_isolation(web, database):
    db = Database(database)
    await db.open()
    user = "follow-fixture"

    async def active():
        return True

    async def ask(question, op, token, conversation="a", revision=0, **args):
        return await manage_follow(db, user, conversation, revision, question, {"op": op, **args}, token, active)

    try:
        assert await ask("如何关注 CSP？", "add", "hypothetical", topic="CSP") is None
        first = await ask("下次提醒我 CSP", "add", "add", topic="CSP")
        assert first.startswith("已关注")
        assert await ask("下次提醒我 CSP", "add", "add", topic="CSP") == first
        assert "没有" in await ask("撤销", "undo", "wrong", conversation="b")
        assert "已撤销" in await ask("撤销", "undo", "undo")
        assert "暂无" in await ask("我的关注", "query", "query")
        pending = await ask("下次提醒我", "add", "pending", topic="CSP")
        assert "确认或取消" in pending
        assert "没有" in await ask("确认", "confirm", "wrong_confirm", conversation="b")
        assert "已关注" in await ask("确认", "confirm", "confirmed")
        async with db.transaction() as tx:
            await tx.execute(text("UPDATE conversations SET revision=1 WHERE user_id=:user AND id='a'"), {"user": user})
        assert await ask("下次提醒我 四级", "add", "stale", topic="四级") is None
        assert "四级" not in await ask("我的关注", "query", "current", revision=1)
    finally:
        async with db.transaction() as tx:
            for table in ("proposals", "commands", "changes", "follows"):
                await tx.execute(text(f'DELETE FROM {table} WHERE "user"=:user'), {"user": user})
            await tx.execute(text("DELETE FROM conversations WHERE user_id=:user"), {"user": user})
        await db.close()


async def test_native_worker_reminders(web, database, monkeypatch):
    from datetime import UTC, datetime

    from app.modules.notices import jobs

    db = Database(database)
    index = NoticeIndex(db)
    key = "courses/978003"
    base = "https://jxyxbzzx.dlut.edu.cn/info/1156/"
    now = int(datetime(2026, 12, 17, 2, tzinfo=UTC).timestamp() * 1000)
    monkeypatch.setattr("app.modules.proactive.delivery.now_ms", lambda: now)

    class ExtractionModel:
        failed = False

        async def complete(self, system, messages, tools, *, tool_choice):
            name = tool_choice["name"]
            assert tools[0]["name"] == name
            if name == "notice_facts":
                if self.failed:
                    return []
                return [use("facts", name, matters=[{
                    "topic": "CSP 报名", "category": "报名", "audience": [], "courses": [],
                    "evidence": ["CSP 报名"], "actions": [
                        {"text": "即日起报名", "times": [{"kind": "截止", "raw": "12月18日 16:00"}]},
                    ],
                }])]
            assert name == "matches"
            return [use("match", name, match=True, hit=["CSP"], excluded=[], evidence=["CSP 报名"])]

    model = ExtractionModel()
    proactive = Proactive(index, model)

    async def reminders():
        async with db.sessions() as tx:
            row = (await tx.execute(text("""
                SELECT count(*) FILTER (WHERE state='ready'),count(*) FILTER (WHERE state='published')
                FROM agenda_queue WHERE "user"='worker-fixture'
            """))).one()
        return tuple(row)

    keys = [key, "courses/978004"]
    try:
        async with db.transaction() as tx:
            await tx.execute(text("""
                INSERT INTO follows(id,"user",text,once_only,until_day,created)
                VALUES('worker-follow','worker-fixture','CSP',1,'',0)
            """))
        async def article(number):
            return {"source": "courses", "status": "ok", "notices": [{
                "title": "CSP 报名", "date": "2026-12-17", "source": "courses", "url": base + number + ".htm",
            }]}
        await index.merge([await article("978003")], archive=False)
        await index.save(key, "即日起报名，12月18日 16:00截止", [])
        first = await index.read(key)
        await drain(db, "events", proactive.event, extractor=EXTRACTOR, only=(key, first["version"]))
        assert await reminders() == (2, 0)
        async with db.transaction() as tx:
            await tx.execute(text("""UPDATE agenda_queue SET state='skipped', reason='QQ 未启用'
                                   WHERE "user"='worker-fixture'"""))
        await proactive.recheck()
        assert await reminders() == (2, 0)
        published = await proactive.publish(now)
        assert len(published["worker-fixture"]) == 1
        assert await reminders() == (1, 1)
        assert await proactive.publish(now) == {}

        model.failed = True
        key2 = keys[1]
        await index.merge([await article("978004")], archive=False)
        await index.save(key2, "即日起报名，12月18日 16:00截止", [])
        second = await index.read(key2)
        for _ in range(3):
            await jobs.drain(db, "events", proactive.event, extractor=EXTRACTOR, only=(key2, second["version"]))
            async with db.transaction() as tx:
                await tx.execute(text("UPDATE jobs SET available=0 WHERE key=:k AND task='events' AND available IS NOT NULL"),
                                 {"k": key2})
        async with db.sessions() as tx:
            result = (await tx.execute(text("""
                SELECT attempts,available,failure FROM jobs WHERE key=:k AND task='events'
            """), {"k": key2})).one()
            assert result == (3, None, "工具调用格式无效")
    finally:
        async with db.transaction() as tx:
            for table in ("agenda_queue", "reviews", "evaluations", "impacts", "follows"):
                await tx.execute(text(f'DELETE FROM {table} WHERE "user"=\'worker-fixture\''))
            await tx.execute(text("DELETE FROM matters WHERE key=ANY(CAST(:keys AS text[]))"), {"keys": keys})
            for table in ("matter_sources", "consumed", "notice_facts", "jobs", "passages", "notices", "notice_versions"):
                await tx.execute(text(f"DELETE FROM {table} WHERE key=ANY(CAST(:keys AS text[]))"), {"keys": keys})
            await tx.execute(text("DELETE FROM feeds WHERE source='courses'"))
        await db.close()


async def test_learning_requires_opt_in_and_three_different_days(web, database, monkeypatch):
    from app.modules.proactive import learning

    db = Database(database)
    await db.open()
    user = "learning-fixture"
    today = "2026-12-14"
    monkeypatch.setattr(learning, "today", lambda: today)
    try:
        async with db.transaction() as tx:
            await learning.record(tx, user, "转专业条件", "提问")
        assert await learning.suggestions(db, user) == []
        await learning.toggle(db, user, True)
        for day in ("2026-12-14", "2026-12-14", "2026-12-15"):
            today = day
            async with db.transaction() as tx:
                await learning.record(tx, user, "转专业条件", "提问")
        assert await learning.suggestions(db, user) == []
        today = "2026-12-16"
        async with db.transaction() as tx:
            await learning.record(tx, user, "转专业报名", "搜索")
        assert await learning.suggestions(db, user) == [{"topic": "转专业", "days": 3}]
        async with db.sessions() as tx:
            assert not await tx.scalar(text('SELECT 1 FROM follows WHERE "user"=:u'), {"u": user})
        await learning.toggle(db, user, False)
        assert await learning.suggestions(db, user) == []
        async with db.sessions() as tx:
            assert not await tx.scalar(text('SELECT 1 FROM signals WHERE "user"=:u'), {"u": user})
    finally:
        await db.close()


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
        # Check the storage format consumed by previous releases.
        engine = create_engine(database_url(database))
        try:
            with engine.connect() as conn:
                row = conn.execute(text("""
                    SELECT u.username,u.salt,u.password_hash,s.expires FROM users u JOIN sessions s ON u.id=s.user_id
                    WHERE s.digest=:digest
                """), {"digest": digest(c.cookies["dlut-site-3000"])}).one()
                assert row.username == username and row.expires > now_ms()
                assert row.password_hash == hashlib.scrypt(password.encode(), salt=row.salt.encode(), n=32768, r=8, p=3,
                                                           dklen=64, maxmem=64 * 1024 * 1024).hex()
        finally:
            engine.dispose()
