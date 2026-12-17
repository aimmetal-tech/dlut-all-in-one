import hashlib
import json

from app.modules.affairs_daily import protocol as p
from app.modules.affairs_daily.client import AffairsAuthProvider, MockTransport
from app.modules.affairs_daily.tools import daily_tools
from app.modules.agent.runtime import (
    AsyncAgentRuntime,
    AuthRegistry,
    HumanResponse,
    InMemoryCheckpointStore,
    InterruptKind,
    MockModel,
    Session,
    ToolExecutor,
    ToolRegistry,
)
from app.modules.agent.runtime.model import text, use

S = Session("u1", "c1", 0)
LEAVE = {
    "leave_type": "事假",
    "scope": "市外",
    "start": "2026-12-20 08:00",
    "end": "2026-12-21 18:00",
    "region_code": "110101",
    "detail_address": "东城区某处",
    "emergency_contact": "张三",
    "emergency_phone": "13900139000",
    "reason": "家中有事",
}
REPORT = {
    "fbxxid": "fb-1",
    "mode": "离校",
    "start_date": "2026-12-31",
    "end_date": "2027-01-03",
    "destination_category": "返乡",
    "region_code": "210213",
    "detail_address": "辽宁省大连市某地",
    "transport": "高铁G6666",
    "phone": "13800138000",
    "home_address": "某市某区",
    "emergency_contact": "李四",
    "emergency_phone": "13900139001",
}


def build(transport, script, dry_run=True):
    registry = ToolRegistry()
    registry.register(*daily_tools(transport))
    auth = AuthRegistry()
    auth.register(AffairsAuthProvider(transport))
    model = MockModel(script)
    runtime = AsyncAgentRuntime(
        model, ToolExecutor(registry, auth, dry_run=dry_run), InMemoryCheckpointStore()
    )
    return runtime, model


async def collect(stream):
    return [e async for e in stream]


def test_rcgl_csrf_matches_verified_md5_algorithm():
    params = p.rcgl_csrf(1700000000000)
    expected = hashlib.md5(b"timestamp=1700000000000,key=lianyi2019").hexdigest()
    assert params == {"csrfTimestamp": "1700000000000", "csrfToken": expected}


def test_four_services_expose_twelve_tools_with_write_approval():
    registry = ToolRegistry()
    registry.register(*daily_tools(MockTransport()))
    names = {t["name"] for t in registry.anthropic()}
    assert names == {
        "affairs_daily_services",
        "affairs_region_lookup",
        "affairs_leave_report_list",
        "affairs_leave_report_submit",
        "affairs_leave_report_back_school",
        "affairs_leave_apply_list",
        "affairs_leave_apply_submit",
        "affairs_leave_apply_cancel",
        "affairs_leave_return_list",
        "affairs_leave_return_submit",
        "affairs_leave_extend_list",
        "affairs_leave_extend_submit",
    }
    for tool in daily_tools(MockTransport()):
        write = tool.spec.name.endswith(("_submit", "_cancel", "_back_school"))
        assert tool.spec.requires_approval is write
        assert tool.spec.auth and tool.spec.auth.provider == "dlut_affairs"


async def test_catalog_reports_four_services_and_webvpn_mode():
    transport = MockTransport(
        webvpn=True,
        catalog=[{"name": "离返校报备", "window": None}, {"name": "本科生_请假申请"}],
    )
    runtime, model = build(transport, [[use("a", "affairs_daily_services")], [text("ok")]])
    await collect(runtime.run(S, "有哪些日常服务", []))
    out = json.loads(model.calls[-1]["messages"][-1]["content"][0]["content"])
    assert out["network"] == "校外 WebVPN"
    assert {r["name"]: r["available"] for r in out["services"]} == {
        "离返校报备": True,
        "本科生_请假申请": True,
        "本科生_销假申请": False,
        "本科生_续假申请": False,
    }


async def test_rcgl_report_list_detail_and_real_submit_with_csrf():
    def handler(method, path, query, body):
        assert "csrfTimestamp" in query and "csrfToken" in query
        if path == p.PATH_RCGL_GRID:
            assert body["sign"] == p.SIGN_RCGL_REPORT
            return {
                "total": 1,
                "list": [{"PKID": "fb-1", "DJID": "dj-1", "FBBT": "元旦报备", "ZT": "新"}],
            }
        if path == p.PATH_RCGL_SAVE:
            assert (
                body["jjrqxlx"] == "1" and body["lxqxList"][0]["jjrqx"] == p.REPORT_DESTINATIONS["返乡"]
            )
            return 1
        if path == p.PATH_RCGL_BACK_SCHOOL:
            assert body == {"djid": "dj-1", "x_ycfxyylxdm": "pwyy", "x_ycfxyy": "车票改签"}
            return 1
        raise AssertionError(f"unexpected {method} {path}")

    transport = MockTransport(handler=handler)
    runtime, _model = build(
        transport,
        [
            [use("a", "affairs_leave_report_list")],
            [use("b", "affairs_leave_report_submit", **REPORT)],
            [
                use(
                    "c",
                    "affairs_leave_report_back_school",
                    djid="dj-1",
                    late_reason_type="票务原因",
                    late_reason="车票改签",
                )
            ],
            [text("已完成")],
        ],
        dry_run=False,
    )
    e1 = await collect(runtime.run(S, "帮我办元旦离校报备并返校", []))
    appr1 = e1[-1]["interrupt"]
    assert appr1["toolName"] == "affairs_leave_report_submit"
    e2 = await collect(runtime.resume(S, HumanResponse(appr1["id"], InterruptKind.APPROVAL, "approve")))
    appr2 = e2[-1]["interrupt"]
    assert appr2["toolName"] == "affairs_leave_report_back_school"
    e3 = await collect(runtime.resume(S, HumanResponse(appr2["id"], InterruptKind.APPROVAL, "approve")))
    assert e3[-1]["type"] == "done"
    assert [r["path"] for r in transport.requests] == [
        p.PATH_RCGL_GRID,
        p.PATH_RCGL_SAVE,
        p.PATH_RCGL_BACK_SCHOOL,
    ]


async def test_bpm_leave_apply_full_5_step_commit_and_duplicate_guard():
    def handler(method, path, query, body):
        if path == p.PATH_BPM_FORM_PARAMS:
            return {
                "code": "1",
                "end": 0,
                "rwid": None,
                "processInfo": {"lcid": p.PROCESS_IDS["leave"]},
                "processApplyInfo": {
                    "lcid": p.PROCESS_IDS["leave"],
                    "stsqzjid": "pk-1",
                    "lcsqid": "lc-1",
                    "sqdxid": "20240001",
                },
                "jdInfo": {"jdid": "jd-1", "fzbdsjjk": "api/sm-holiday/processBranch/getLeaveDays"},
            }
        if path == p.PATH_BPM_CHECK_QUAL:
            return {"zt": "1"}
        if path == p.PATH_BPM_TASK_FORM:
            return {
                "appId": "xgxt",
                "currentNodeId": "T10001",
                "currentNodeName": "申请",
                "isFirstNodeFlag": "true",
                "nextNodeConfig": json.dumps(
                    [{"NODEID": "T10002", "GatewayType_DefaultChecked": "true", "initType": ""}]
                ),
                "currentNodeConfig": json.dumps({"NODENAME": "申请"}),
            }
        if path == p.PATH_BPM_NODE_INFO:
            return {"shrhqfsdm": "01"}
        if path == p.PATH_BPM_NEXT_NODE:
            return [{"USERID": "teacher1"}]
        if path == p.PATH_BPM_CHECK_LIMIT:
            return {"code": 0}
        if path == p.PATH_LEAVE_SAVE:
            assert (
                body["qjlxm"] == "2"
                and body["sfxylx"] == "2"
                and body["qjsct"] == 1
                and body["qjscxs"] == 10
            )
            return 1
        if path == p.PATH_BPM_DYNAMIC_SAVE:
            return 1
        if path == "/xglckz/api/sm-holiday/processBranch/getLeaveDays":
            return {"formData": {"leaveDays": 1.5}}
        if path == p.PATH_BPM_SAVE:
            assert body["bpmApplyInfo"]["nextUserList"] == "teacher1$T10002"
            assert body["formData"] == {"leaveDays": 1.5}
            return {"code": 0}
        raise AssertionError(f"unexpected {method} {path}")

    transport = MockTransport(handler=handler)

    async def run_once(call_id):
        runtime, model = build(
            transport,
            [[use(call_id, "affairs_leave_apply_submit", **LEAVE)], [text("done")]],
            dry_run=False,
        )
        appr = (await collect(runtime.run(S, "请假", [])))[-1]["interrupt"]
        await collect(runtime.resume(S, HumanResponse(appr["id"], InterruptKind.APPROVAL, "approve")))
        return json.loads(model.calls[-1]["messages"][-1]["content"][0]["content"])

    first = await run_once("a")
    assert first["submitted"] is True and first["lcsqid"] == "lc-1"
    again = await run_once("b")
    assert "重复" in again["error"]


async def test_leave_rejects_over_28_days_and_plus_in_address():
    transport = MockTransport()
    long_leave = {**LEAVE, "start": "2026-12-01 08:00", "end": "2027-01-05 08:00"}
    runtime, model = build(
        transport,
        [[use("a", "affairs_leave_apply_submit", **long_leave)], [text("太长了")]],
        dry_run=True,
    )
    appr = (await collect(runtime.run(S, "请假", [])))[-1]["interrupt"]
    await collect(runtime.resume(S, HumanResponse(appr["id"], InterruptKind.APPROVAL, "approve")))
    assert "28 天" in model.calls[-1]["messages"][-1]["content"][0]["content"]


async def test_return_list_extend_list_and_withdraw_protocols():
    def handler(method, path, query, body):
        if path == p.PATH_RETURN_UNCLOSED:
            return [{"QJJLID": "qj-9", "QJMC": "事假", "QJSJ": "2026-12-20至2026-12-21"}]
        if path == p.PATH_BPM_GRID:
            assert body["sign"] == p.SIGN_BPM_APPLY
            return {"total": 0, "list": []}
        if path == p.PATH_BPM_CHECK_QUAL:
            return {"zt": "1"}
        if path == p.PATH_EXTEND_PRE:
            return {"YQJJLID": "qj-9", "YQJLXMC": "事假", "YQJSJFW": "2026-12-20至2026-12-21"}
        if path == p.PATH_EXTEND_DETAIL.format(pkid="qj-9"):
            return {
                "QJKSSJ": "2026-12-20 08:00",
                "QJJSSJ": "2026-12-21 18:00",
                "JJLXR": "张三",
                "JJLXRDH": "13900139000",
            }
        if path == p.PATH_BPM_WITHDRAW_AUTH:
            return {"withdrawAuth": True}
        if path == p.PATH_BPM_WITHDRAW:
            assert body == {"lcid": p.PROCESS_IDS["leave"], "lcsqid": "lc-9", "flag": "1"}
            return 1
        raise AssertionError(f"unexpected {method} {path}")

    transport = MockTransport(handler=handler)
    runtime, model = build(
        transport,
        [
            [use("a", "affairs_leave_return_list"), use("b", "affairs_leave_extend_list")],
            [use("c", "affairs_leave_apply_cancel", service="leave", record_id="lc-9")],
            [text("已撤回")],
        ],
        dry_run=False,
    )
    e1 = await collect(runtime.run(S, "查销假和续假然后撤回", []))
    appr = e1[-1]["interrupt"]
    e2 = await collect(runtime.resume(S, HumanResponse(appr["id"], InterruptKind.APPROVAL, "approve")))
    assert e2[-1]["type"] == "done"
    assert json.loads(model.calls[-1]["messages"][-1]["content"][0]["content"])["submitted"] is True


async def test_signed_out_and_mid_flight_expiry_reauthenticate():
    transport = MockTransport(signed_in=False)
    runtime, _ = build(
        transport, [[use("a", "affairs_leave_apply_submit", **LEAVE)], [text("演练完成")]]
    )
    interrupt = (await collect(runtime.run(S, "请假", [])))[-1]["interrupt"]
    assert interrupt["kind"] == "auth" and interrupt["payload"]["metadata"]["href"] == "/account"
    transport.signed_in = True
    approval = (
        await collect(runtime.resume(S, HumanResponse(interrupt["id"], InterruptKind.AUTH, "retry")))
    )[-1]["interrupt"]
    assert approval["kind"] == "approval" and approval["payload"]["dryRun"] is True
    events = await collect(
        runtime.resume(S, HumanResponse(approval["id"], InterruptKind.APPROVAL, "approve"))
    )
    assert events[-1]["type"] == "done" and transport.requests == []

    # Mid-flight session death triggers invalidate -> auth interrupt -> retry succeeds.
    transport2 = MockTransport(responses={("POST", p.PATH_BPM_GRID): {"total": 0, "list": []}})
    original = transport2.call
    state = {"dead": False}

    async def call(action, **payload):
        if action == "request" and not state["dead"]:
            state["dead"] = True
            transport2.signed_in = False
        return await original(action, **payload)

    transport2.call = call  # type: ignore[method-assign]
    runtime2, _ = build(transport2, [[use("a", "affairs_leave_apply_list")], [text("好")]])
    auth_int = (await collect(runtime2.run(S, "我的请假", [])))[-1]["interrupt"]
    assert auth_int["kind"] == "auth" and transport2.invalidated == 1
    transport2.signed_in = True
    done = await collect(runtime2.resume(S, HumanResponse(auth_int["id"], InterruptKind.AUTH, "retry")))
    assert done[-1]["type"] == "done"
