import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlencode

import httpx
import pytest

from app.core.errors import BusinessError, Code
from app.modules.campus import webvpn
from app.modules.campus.affairs_apps import get_apps, get_icon, set_favorite
from app.modules.campus.cache import CachedRead
from app.modules.campus.connection import (
    AFFAIRS,
    DOORS,
    DOORS_ENTRY,
    TEACHING,
    TEACHING_LOGIN,
    CampusError,
    SchoolConnection,
)
from app.modules.campus.courses import parse_catalog, query_parameters
from app.modules.campus.program import parse_program
from app.modules.campus.service import CampusAccess, assistant_student, campus_view, prepare_view
from app.modules.campus.timetable import ENTRY, get_timetable
from app.modules.doors.service import DoorService
from app.modules.school.cas import LOGIN
from app.modules.school.cookies import CookieJar
from app.modules.school.session import LocalSession


def test_course_query_applies_allowed_options_and_rejects_unknown_or_inverted_ranges():
    html = """<select id="semester"><option value="20">未来学期</option>
    <option selected value="12">当前学期</option></select>
    <select id="bizTypeId"><option selected value="2">本科</option></select>
    <select id="campusAssoc"><option value="4">开发区校区</option></select>"""
    catalog = parse_catalog(html, [{"id": 15, "code": "A", "nameZh": "示例学院"}])
    semester, level, query = query_parameters(
        {
            "page": "2",
            "code": " C100 ",
            "campus": "4",
            "department": "15",
            "minCredits": "0",
            "maxCredits": "2.5",
            "id": "ignored",
        },
        catalog,
    )
    assert (semester, level) == ("12", "2")
    assert parse_qs(query) == {
        "queryPage__": ["2,20"],
        "bizTypeAssoc": ["2"],
        "campusAssoc": ["4"],
        "openDepartmentAssocs": ["15"],
        "courseCodeLike": ["C100"],
        "creditsGte": ["0"],
        "creditsLte": ["2.5"],
    }
    for params in ({"minCredits": "10", "maxCredits": "2.5"}, {"campus": "bad"}, {"name": "课" * 121}):
        with pytest.raises(CampusError) as error:
            query_parameters(params, catalog)
        assert error.value.status == 400


def test_program_added_credits_preserve_official_totals_and_ignore_script():
    state = {"$name": "PASSED"}
    summary = {
        "completionSummary": {"passedCredits": 8, "takingCredits": 0},
        "requireInfo": {"credits": 10},
    }
    root = {
        **summary,
        "nameZh": "通识课程",
        "finalResultType": state,
        "courseList": [],
        "children": [
            {
                **summary,
                "nameZh": "通识类核心课程",
                "finalResultType": state,
                "courseList": [],
                "children": [],
            },
        ],
    }
    economics = {
        "code": "100000010080",
        "nameZh": "经济学原理",
        "credits": 2,
        "compulsory": False,
        "finalResultType": state,
        "terms": [],
    }
    data = {
        **summary,
        "moduleList": [root],
        "outerCourseList": [economics, economics],
        "identity": "fixture-private",
    }
    html = "<script>\nvar model = " + json.dumps(data, ensure_ascii=False) + ";\nthrow 42;\n</script>"
    plan = prepare_view("program", parse_program(html))
    target = plan["modules"][0]["children"][0]
    assert plan["earned"] == 8 and plan["credited"] == 10 and plan["percent"] == 100
    assert len(target["courses"]) == 1 and target["courses"][0]["outsidePlan"]
    assert "fixture-private" not in json.dumps(plan)


async def test_timetable_identity_and_concurrent_read_use_the_cas_connection():
    html = """<select name="allSemesters"><option value="461">未来</option><option selected value="443">当前</option></select>
    <script>var bizTypeId = 2; data['stdPersonId'] = 1234567;
      var semesters = JSON.parse('[{"id":443,"startDate":"2026-08-31","endDate":"2027-01-10"},{"id":461,"startDate":"2027-03-01","endDate":"2027-07-11"}]');
    </script>"""
    reads = []
    fixture_slot = {
        "lessonId": 1,
        "date": "2026-08-31",
        "weekIndex": 1,
        "startTime": 800,
        "endTime": 845,
        "personName": "甲",
        "personId": "fixture-private",
        "customPlace": "示例楼101",
    }

    def upstream(request):
        path = request.url.path
        reads.append(path)
        if path == TEACHING_LOGIN and not request.url.params:
            return httpx.Response(
                302,
                headers={"Location": LOGIN + "?" + urlencode({"service": TEACHING + TEACHING_LOGIN})},
            )
        if path == "/cas/login":
            return httpx.Response(
                302, headers={"Location": TEACHING + TEACHING_LOGIN + "?ticket=fixture"}
            )
        if path == TEACHING_LOGIN:
            return httpx.Response(200)
        if path == ENTRY:
            return httpx.Response(200, text=html)
        if path == ENTRY + "/get-data":
            empty = request.url.params["semesterId"] == "461"
            assert request.url.params["bizTypeId"] == "2"
            return httpx.Response(
                200,
                json={
                    "lessonIds": [] if empty else [1, 2],
                    "lessonId2Flag": {"1": "publish", "2": "noPublish"},
                    "lessons": []
                    if empty
                    else [
                        {
                            "id": i,
                            "code": f"C{i}",
                            "course": {"code": "C", "nameZh": "示例", "credits": 2},
                        }
                        for i in (1, 2)
                    ],
                    "weekIndices": [1, 2],
                    "currentWeek": 3 if empty else 1,
                    "notAttendLessonIds": [],
                    "timeTableLayoutId": 2,
                },
            )
        if path.endswith("/timetable-layout"):
            assert json.loads(request.content) == {"timeTableLayoutId": 2}
            return httpx.Response(
                200,
                json={"result": {"courseUnitList": [{"indexNo": 1, "startTime": 800, "endTime": 845}]}},
            )
        assert path.endswith("/datum") and json.loads(request.content)["stdPersonId"] == 1234567
        return httpx.Response(
            200,
            json={
                "result": {
                    "lessonList": [],
                    "scheduleList": [
                        fixture_slot,
                        {**fixture_slot, "personName": "乙"},
                        {**fixture_slot, "lessonId": 2},
                    ],
                }
            },
        )

    client = SchoolConnection(CookieJar(), TEACHING, transport=httpx.MockTransport(upstream))
    table, same = await asyncio.gather(
        get_timetable(client, {"stdPersonId": "999"}), get_timetable(client)
    )
    assert same == table and reads.count(ENTRY) == reads.count(ENTRY + "/get-data") == 1
    assert table["sessions"] == [
        {
            "courseIndex": 0,
            "date": "2026-08-31",
            "week": 1,
            "start": "08:00",
            "end": "08:45",
            "location": "示例楼101",
            "teachers": ["甲", "乙"],
        }
    ]
    assert "fixture-private" not in json.dumps(table) and "1234567" not in json.dumps(table)
    empty = await get_timetable(client, {"semester": "461"})
    assert (empty["currentSemester"], empty["currentWeek"], empty["courses"]) == ("443", None, [])
    assert reads.count("/student/ws/schedule-table/datum") == 1


async def test_cached_read_refresh_coalesces_and_preserves_lru():
    class Connection:
        pass

    calls = []
    gate = asyncio.Event()

    async def load(_, key):
        calls.append(key)
        await gate.wait()
        return len(calls)

    cache, conn = CachedRead(60, 2, load), Connection()
    tasks = [asyncio.create_task(cache(conn, "A", refresh=True)) for _ in range(2)]
    gate.set()
    assert await asyncio.gather(*tasks) == [1, 1]
    assert await cache(conn, "B") == 2
    assert await cache(conn, "A") == 1
    assert await cache(conn, "C") == 3 and cache.peek(conn, "B") is None


async def test_affairs_catalog_limits_favorites_and_icons_to_authorized_apps():
    class Campus:
        favorite = False
        writes = 0

        async def get(self, path, *_):
            if path.startswith(AFFAIRS + "/zuul/"):
                return httpx.Response(200, content=b"\x89PNGfixture"), path
            return httpx.Response(
                200, json={"code": 200, "data": [{"LABEL": "学生", "VALUE": "student"}]}
            ), path

        async def post_affairs(self, *, role=None, resource=None, body=None):
            if role == "student":
                return {"userId": "fixture-private", "authorization": {"student": ""}}
            if resource == "appManagement/getAllAppInfo":
                shared = {
                    "name": "示例",
                    "hot": 1,
                    "timeLimit": False,
                    "tbwjid": "fixture&image",
                    "yylj": "javascript:bad",
                }
                return {
                    "appList": [
                        {
                            "pkid": "group",
                            "name": "可见",
                            "list": [
                                {**shared, "pkid": "ok", "qxdm": "student"},
                                {**shared, "pkid": "hidden", "qxdm": "staff"},
                            ],
                        }
                    ],
                    "collectedAppList": [{"YYID": "ok"}] if self.favorite else [],
                }
            assert resource == "CollectAppManagement/insert" and body == {
                "yhid": "fixture-private",
                "yyid": "ok",
            }
            self.writes += 1
            self.favorite = True

    async def check():
        return None

    client = Campus()
    group = (await get_apps(client))["groups"][0]
    assert [app["id"] for app in group["apps"]] == ["ok"] and group["apps"][0]["url"] is None
    with pytest.raises(CampusError):
        await get_icon(client, "hidden")
    assert (await get_icon(client, "ok"))[1] == "image/png"
    with pytest.raises(CampusError):
        await set_favorite(client, "hidden", True, check)
    await asyncio.gather(
        set_favorite(client, "ok", True, check), set_favorite(client, "ok", True, check)
    )
    assert client.writes == 1


async def test_door_reference_is_single_use_with_mock_upstream(tmp_path):
    class Network:
        async def off_campus(self):
            return False

    writes = []

    def response(req):
        if req.url.path == DOORS_ENTRY and not req.url.params:
            return httpx.Response(
                302, headers={"Location": LOGIN + "?" + urlencode({"service": DOORS + DOORS_ENTRY})}
            )
        if req.url.path == "/cas/login":
            return httpx.Response(302, headers={"Location": DOORS + DOORS_ENTRY + "?ticket=fixture"})
        if req.url.path == DOORS_ENTRY:
            return httpx.Response(200, headers={"Set-Cookie": "shfb-token=fixture; Path=/"})
        assert req.method == "POST" and parse_qs(req.content.decode())["token"] == ["fixture"]
        if req.url.path.endswith("/user/info"):
            return httpx.Response(200, json={"success": True, "data": {"userId": "fixture"}})
        if req.url.path.endswith("listWithRoomNew"):
            return httpx.Response(
                200,
                json={
                    "success": True,
                    "data": {
                        "pageData": [
                            {
                                "deviceCode": "fixture-device",
                                "deviceName": "示例设备",
                                "attr": {"onLine": "10"},
                            }
                        ],
                        "pageInfo": {"currentPage": 1, "totalRecord": 1},
                    },
                },
            )
        writes.append(req.url.path)
        return httpx.Response(503)

    async def active():
        return True

    session = LocalSession(tmp_path / "session.json")
    jar = CookieJar()
    jar.set("CASTGC=fixture; Path=/", LOGIN)
    session._apply({"stage": "saved", "refreshAt": 4_000_000_000_000}, jar)
    session.loaded = True
    service = DoorService(CampusAccess(Network(), httpx.MockTransport(response)))
    device = (await service.request(session, active))["devices"][0]
    assert device["canOpen"] and "code" not in device
    with pytest.raises(BusinessError) as error:
        await service.request(session, active, device["id"], operation="open")
    assert error.value.code is Code.DOOR_UNKNOWN
    with pytest.raises(BusinessError) as error:
        await service.request(session, active, device["id"], operation="open")
    assert error.value.code is Code.DOOR_EXPIRED and len(writes) == 1


@pytest.mark.parametrize("assistant", [False, True])
async def test_stale_teaching_refusal_does_not_clear_recent_profile(tmp_path, monkeypatch, assistant):
    network = SimpleNamespace(off_campus=AsyncMock(return_value=False))
    access = CampusAccess(network)
    session = LocalSession(tmp_path / "session.json")
    jar = CookieJar()
    jar.set("CASTGC=fixture; Path=/", LOGIN)
    session._apply({"stage": "saved", "refreshAt": 4_000_000_000_000}, jar)
    session.loaded = True
    await access.client(jar, TEACHING)
    state = SimpleNamespace(
        campus_access=access, school_accounts=SimpleNamespace(account=lambda _: session), db=object()
    )
    request = SimpleNamespace(
        app=SimpleNamespace(state=state), headers={"x-campus-refresh": "1"}, query_params={}
    )
    active = AsyncMock(return_value=True)
    profile = {"name": "学生", "studentNumber": "20260001"}
    clear = AsyncMock()
    monkeypatch.setattr("app.modules.campus.service.clear_school", clear)

    async def rejected(*_, **__):
        network.off_campus.return_value = True
        await access.client(jar, TEACHING)
        session.set_profile(jar, profile)
        raise CampusError("旧线路已拒绝", 401)

    monkeypatch.setattr("app.modules.campus.service.get_timetable", rejected)
    if assistant:
        assert "unavailable" in await assistant_student(request, "fixture", active, timetable=True)
    else:
        monkeypatch.setattr("app.modules.campus.service.read_profile", rejected)
        with pytest.raises(BusinessError) as error:
            await campus_view(request, "fixture", "profile", active)
        assert (
            error.value.code is Code.CAMPUS_UNAVAILABLE and "X-School-Recover" not in error.value.headers
        )
    assert session.profile == profile and access.current(jar, TEACHING).webvpn
    clear.assert_not_awaited()


async def test_shared_door_read_invalidates_refused_connection_after_initiator_disconnects(
    tmp_path, monkeypatch
):
    network = SimpleNamespace(off_campus=AsyncMock(return_value=False))
    session = LocalSession(tmp_path / "session.json")
    jar = CookieJar()
    jar.set("CASTGC=fixture; Path=/", LOGIN)
    session._apply({"stage": "saved", "refreshAt": 4_000_000_000_000}, jar)
    session.loaded = True
    service = DoorService(CampusAccess(network))
    started, joined, respond = asyncio.Event(), asyncio.Event(), asyncio.Event()

    async def refused(_):
        started.set()
        await respond.wait()
        raise CampusError("门禁会话已失效", 401)

    async def active_joiner():
        joined.set()
        return True

    monkeypatch.setattr("app.modules.doors.service.DoorConnection.devices", refused)
    first = asyncio.create_task(service.request(session, AsyncMock(return_value=True)))
    await asyncio.wait_for(started.wait(), timeout=2)
    second = asyncio.create_task(service.request(session, active_joiner))
    await asyncio.wait_for(joined.wait(), timeout=2)
    first.cancel()
    with pytest.raises(asyncio.CancelledError):
        await first
    respond.set()
    with pytest.raises(BusinessError) as error:
        await second
    assert error.value.code is Code.SCHOOL_RECOVER and service.campus.current(jar, DOORS) is None


async def test_webvpn_grants_business_and_gateway_separately():
    observed = []

    def response(req):
        url = str(req.url)
        observed.append((url, req.headers.get("cookie")))
        if req.url.host == "sso.dlut.edu.cn":
            callback = req.url.params["service"]
            return httpx.Response(
                302,
                headers={"Location": callback + ("&" if "?" in callback else "?") + "ticket=fixture"},
            )
        if url == webvpn.LOGIN:
            return httpx.Response(
                302, headers={"Location": LOGIN + "?" + urlencode({"service": webvpn.LOGIN})}
            )
        if req.url.path == "/login":
            return httpx.Response(
                302,
                headers={
                    "Location": "/wengine-vpn-token-login",
                    "Set-Cookie": "gateway=fixture; Path=/; Secure",
                },
            )
        if "/auth" in req.url.path:
            return httpx.Response(
                302,
                headers={
                    "Location": webvpn.webvpn_url(
                        LOGIN + "?" + urlencode({"service": AFFAIRS + "/shiro-cas"})
                    )
                },
            )
        return httpx.Response(200, json={"code": 200, "data": {"valid": True}})

    jar = CookieJar()
    jar.set("CASTGC=fixture; Domain=dlut.edu.cn; Path=/", LOGIN)
    school = SchoolConnection(jar, AFFAIRS, off_campus=True, transport=httpx.MockTransport(response))
    assert await school.request_affairs("GET", "/xglckz/bpm/fixture") == {"valid": True}
    assert sum(cookie == "CASTGC=fixture" and url.startswith(LOGIN) for url, cookie in observed) == 2
    assert all("CASTGC=" not in (cookie or "") for url, cookie in observed if not url.startswith(LOGIN))
    assert observed[-1][1] == "gateway=fixture"
