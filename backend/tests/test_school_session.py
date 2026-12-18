import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock
from urllib.parse import parse_qs, urlencode

import httpx
import pytest
from fastapi import Response

from app.core.errors import BusinessError, Code
from app.modules.campus import webvpn
from app.modules.campus.connection import AFFAIRS, SchoolConnection
from app.modules.campus.network import NetworkDetector
from app.modules.school.cas import LOGIN, SERVICE, str_enc
from app.modules.school.cookies import CookieJar
from app.modules.school.errors import AuthError
from app.modules.school.router import step
from app.modules.school.session import LocalSession
from app.modules.school.whistle import WhistleClient

PASSWORD = """<form id="loginForm" action="/cas/login">
<input type="hidden" name="execution" value="1">
<input type="hidden" name="_eventId" value="submit">
<input type="hidden" name="lt" value="fixture">
<div id="password_login_content"><input name="code"><img id="codeImage" src="/cas/image"></div></form>"""


@pytest.mark.parametrize(
    ("value", "keys", "expected"),
    [
        ("test", ("key",), "4D7757FF34F1949E"),
        ("abc", ("key",), "AC8FE983CC37A9EE"),
        ("中文", ("密钥",), "2968A95DB6B1D003"),
        ("hello world", ("key", "second", "third"), "099B80065D36349238CA3AC8F6E103115F11DF81AD7A2587"),
    ],
)
def test_cas_password_encoding(value, keys, expected):
    assert str_enc(value, *keys) == expected


async def test_status_recovers_damaged_file_and_preserves_profile_on_temporary_failure(
    tmp_path, monkeypatch
):
    path = tmp_path / "session.json"
    path.write_bytes(b"\xff")
    session = LocalSession(path)
    app = SimpleNamespace(
        state=SimpleNamespace(school_accounts=SimpleNamespace(account=lambda _: session))
    )
    request, user = SimpleNamespace(app=app), SimpleNamespace(id="fixture")
    monkeypatch.setattr("app.modules.school.router.site_active", AsyncMock(return_value=True))
    with pytest.raises(BusinessError) as error:
        await step(request, Response(), user, "status")
    assert error.value.code is Code.SCHOOL_EXPIRED
    assert error.value.body.data["relogin"] is True and path.is_file()

    jar = CookieJar()
    session._apply({"stage": "saved"}, jar)
    session.profile = {"name": "示例学生", "studentNumber": "20260001"}
    monkeypatch.setattr(
        session, "restore", AsyncMock(side_effect=AuthError("verification", unavailable=True))
    )
    with pytest.raises(BusinessError) as error:
        await step(request, Response(), user, "status")
    assert error.value.code is Code.SCHOOL_UNAVAILABLE
    assert error.value.body.data["profile"] == session.profile
    assert error.value.headers["X-Account-Version"] == session.version


async def test_cas_reuses_verified_saved_format_and_keeps_tickets_on_network_error(tmp_path):
    file = tmp_path / "users" / "fixture" / "session.json"
    calls = []

    def school(request):
        calls.append(str(request.url))
        if str(request.url) == SERVICE + "?ticket=ST-test":
            assert "castgc" not in request.headers.get("cookie", "").lower()
            return httpx.Response(200)
        if request.url.path == "/cas/image":
            return httpx.Response(200, content=b"\x89PNGfixture")
        if request.method == "POST":
            fields = parse_qs(request.content.decode())
            assert fields["code"] == ["abc"] and fields["pl"] == ["2"]
            assert fields["rsa"] == [str_enc("U😀fixture", "1", "2", "3")]
            return httpx.Response(
                302,
                headers={
                    "Location": SERVICE + "?ticket=ST-test",
                    "Set-Cookie": "CASTGC=fixture; Domain=dlut.edu.cn; Path=/; Secure",
                },
            )
        return httpx.Response(200, text=PASSWORD)

    session = LocalSession(file, httpx.MockTransport(school))
    await session.submit("start", {})
    assert session.status() == {"stage": "credentials", "webCaptcha": True}
    assert not file.exists()
    assert await session.captcha() == b"\x89PNGfixture"
    with pytest.raises(AuthError, match="请输入图形验证码"):
        await session.submit("credentials", {"username": "U", "password": "😀"})
    await session.submit("credentials", {"username": "U", "password": "😀", "code": " abc "})
    assert session.status() == {"stage": "saved"}
    saved = file.read_bytes()
    assert json.loads(saved)["cookies"]["cookies"][0]["key"] == "CASTGC"
    assert b"password" not in saved and b"ST-test" not in saved

    def failure(request):
        raise httpx.ConnectError("fixture", request=request)

    restored = LocalSession(file, httpx.MockTransport(failure))
    await restored.restore()
    assert restored.cas.jar.header(LOGIN) == "CASTGC=fixture"
    version = restored.version
    with pytest.raises(httpx.ConnectError):
        await restored.submit("start", {})
    assert restored.version == version and file.read_bytes() == saved
    await restored.clear()
    assert restored.status() == {"stage": "idle"} and not file.exists()


async def test_cas_never_posts_credentials_to_foreign_form_or_redirect(tmp_path):
    def invalid(request):
        assert request.url.host == "sso.dlut.edu.cn"
        return httpx.Response(
            200, text=PASSWORD.replace('action="/cas/login"', 'action="https://invalid.example/login"')
        )

    session = LocalSession(tmp_path / "session.json", httpx.MockTransport(invalid))
    with pytest.raises(AuthError):
        await session.submit("start", {})
    assert session.status() == {"stage": "idle"}


async def test_cas_sms_and_device_steps_survive_restart_and_require_user_response(tmp_path):
    stage = "password"
    submitted = []
    challenge = """<form id="loginForm" action="/cas/login">
    <input type="hidden" name="execution" value="fixture-step">
    <input type="hidden" name="_eventId" value="submit">
    <input type="hidden" name="RelayState" value="fixture-relay">"""

    def school(req):
        nonlocal stage
        if str(req.url).startswith(SERVICE):
            return httpx.Response(200)
        if req.url.path == "/cas/recheckcode":
            assert req.url.params["code"] == "picture-fixture"
            return httpx.Response(
                200, headers={"Set-Cookie": "recheck_mobile_error_info=success; Path=/cas"}
            )
        if req.url.path == "/cas/mobile":
            return httpx.Response(200, content=b"\x89PNGfixture")
        if req.method == "POST":
            fields = parse_qs(req.content.decode())
            submitted.append(fields)
            if "rsa" in fields:
                stage = "sms"
            elif fields.get("PM1") == ["sms-fixture"]:
                stage = "device"
            elif fields.get("check_user_device") == ["false"]:
                return httpx.Response(
                    302,
                    headers={
                        "Location": SERVICE + "?ticket=fixture",
                        "Set-Cookie": "CASTGC=saved; Path=/; Secure",
                    },
                )
        if stage == "sms":
            return httpx.Response(
                200,
                text=challenge
                + '<input name="PM1"><img id="codeImage_mobile" src="/cas/mobile"></form>',
            )
        if stage == "device":
            return httpx.Response(200, text=challenge + '<input name="check_user_device"></form>')
        return httpx.Response(
            200,
            headers={"Set-Cookie": "CAS-CHECK=fixture; Path=/cas; Secure"},
            text=PASSWORD.replace('<input name="code">', ""),
        )

    file, transport = tmp_path / "session.json", httpx.MockTransport(school)
    start = LocalSession(file, transport)
    await start.submit("start", {})
    await start.submit("credentials", {"username": "student", "password": "fixture"})
    assert start.status()["stage"] == "sms" and len(submitted) == 1
    after = LocalSession(file, transport)
    await after.restore()
    assert after.status()["stage"] == "sms"
    assert await after.captcha() == b"\x89PNGfixture"
    await after.submit("sendSMS", {"code": "picture-fixture"})
    with pytest.raises(AuthError, match="短信已发送"):
        await after.submit("sendSMS", {"code": "picture-fixture"})
    await after.submit("sms", {"code": "sms-fixture"})
    assert after.status()["stage"] == "device"
    before = LocalSession(file, transport)
    await before.restore()
    assert before.status()["stage"] == "device" and len(submitted) == 2
    await before.submit("device", {"trust": False})
    assert before.status() == {"stage": "saved"} and len(submitted) == 3


async def test_loads_previous_tough_cookie_format_and_scopes_account_files(tmp_path):
    from app.modules.school.session import SchoolAccounts

    old = {
        "flow": {"stage": "saved", "method": "web", "refreshAt": 4_000_000_000_000},
        "cookies": {
            "version": "tough-cookie@6.1.0",
            "storeType": "MemoryCookieStore",
            "rejectPublicSuffixes": True,
            "enableLooseMode": False,
            "allowSpecialUseDomain": True,
            "prefixSecurity": "silent",
            "cookies": [
                {
                    "key": "CASTGC",
                    "value": "previous-fixture",
                    "expires": "2099-12-31T00:00:00.000Z",
                    "domain": "sso.dlut.edu.cn",
                    "path": "/cas",
                    "secure": True,
                    "httpOnly": True,
                    "hostOnly": True,
                    "creation": "2026-12-12T12:00:00.000Z",
                    "lastAccessed": "2026-12-12T12:00:00.000Z",
                    "sameSite": "lax",
                },
            ],
        },
    }
    user = "00000000-0000-4000-8000-000000000001"
    accounts = SchoolAccounts(tmp_path)
    session = accounts.account(user)
    session.file.parent.mkdir(parents=True)
    session.file.write_text(json.dumps(old), encoding="utf-8")
    await session.restore()
    assert session.version and session.cas.jar.serialize() == old["cookies"]
    assert session.cas.jar.header(LOGIN) == "CASTGC=previous-fixture"
    assert session.cas.jar.header(LOGIN.replace("https:", "http:")) == ""
    assert session.cas.jar.header(SERVICE) == ""
    another = accounts.account("00000000-0000-4000-8000-000000000002")
    assert await another.school_session() is None and await session.school_session() is session.cas.jar


async def test_whistle_rebuilds_cas_cookie_and_keeps_original_after_expiry(tmp_path):
    stage = "valid"
    calls = []
    tickets = [
        {"name": "CASTGC", "value": "fixture-ticket", "domain": ".dlut.edu.cn", "expires": 28_800}
    ]

    def response(request):
        action = request.url.params["a"]
        calls.append(action)
        assert request.url.host == "service.m.dlut.edu.cn"
        assert len(request.headers["sign"]) == 64
        if action == "userLoginCas":
            assert request.url.params["password"] != "example-only"
            return httpx.Response(
                200,
                json={
                    "errcode": 0,
                    "data": {
                        "my_info": {"skey": "fixture-skey"},
                        "tgtinfo": tickets,
                        "pword": "fixture-pword",
                    },
                },
            )
        assert action == "checkCasService" and request.headers["cookie"] == "whistlekey=fixture-skey"
        if stage == "expired":
            return httpx.Response(200, json={"errcode": "10001"})
        return httpx.Response(
            200,
            json={
                "ret": 0,
                "data": {"tgtinfo": [{**tickets[0], "value": "new-fixture"}], "pword": "new-pword"},
            },
        )

    file = tmp_path / "session.json"
    mocked = httpx.MockTransport(response)
    session = LocalSession(file, mocked)
    await session.submit(
        "credentials", {"username": "1234", "password": "example-only", "method": "whistle"}
    )
    saved = LocalSession(file, mocked)
    await saved.restore()
    assert saved.cas.jar.header(LOGIN) == "CASTGC=fixture-ticket"
    await saved.submit("restore", {"version": saved.version})
    version, contents = saved.version, file.read_bytes()
    assert saved.cas.jar.header(LOGIN) == "CASTGC=new-fixture"
    stage = "expired"
    with pytest.raises(AuthError, match="会话失效"):
        await saved.submit("start", {})
    assert saved.status()["relogin"] and saved.version == version and file.read_bytes() == contents
    assert calls == ["userLoginCas", "checkCasService", "checkCasService"]


async def test_whistle_10000_is_an_ordinary_school_reply():
    client = WhistleClient(httpx.MockTransport(lambda _: httpx.Response(200, json={"errcode": 10000})))
    assert (await client.call({"a": "fixture"}))["errcode"] == 10000


async def test_network_reads_are_shared_and_webvpn_default_ports_restore():
    calls = []

    async def probe(request):
        calls.append(request.url)
        assert "cookie" not in request.headers
        await asyncio.sleep(0.01)
        return httpx.Response(200, text='<script src="serverconfig.js"></script>')

    detector = NetworkDetector(httpx.MockTransport(probe))
    assert await asyncio.gather(*[detector.off_campus() for _ in range(5)]) == [False] * 5
    assert not await detector.off_campus() and len(calls) == 1
    await detector.close()
    outside = webvpn.webvpn_url("http://dutxg.dlut.edu.cn:80/a?q=1#b").replace("/http/", "/http-80/")
    assert webvpn.original_url(outside) == "http://dutxg.dlut.edu.cn/a?q=1#b"
    assert webvpn.webvpn_url("http://name@dutxg.dlut.edu.cn/a") == "http://name@dutxg.dlut.edu.cn/a"


async def test_affairs_session_uses_tickets_only_for_school_sso_and_writes_once():
    requests = []
    target = AFFAIRS + "/shiro-cas"

    def respond(req):
        requests.append((req.method, req.url.path, req.headers.get("cookie")))
        match req.url.path:
            case "/auth":
                return httpx.Response(
                    302, headers={"Location": LOGIN + "?" + urlencode({"service": target})}
                )
            case "/cas/login":
                return httpx.Response(302, headers={"Location": target + "?ticket=fixture"})
            case "/shiro-cas":
                return httpx.Response(
                    302, headers={"Location": "/", "Set-Cookie": "business=fixture; Path=/"}
                )
            case "/":
                return httpx.Response(200)
            case _:
                return httpx.Response(302, headers={"Location": "/auth"})

    jar = CookieJar()
    jar.set("CASTGC=fixture; Domain=dlut.edu.cn; Path=/", LOGIN)
    connection = SchoolConnection(jar, AFFAIRS, transport=httpx.MockTransport(respond))
    with pytest.raises(Exception, match="智慧学工会话失效"):
        await connection.request_affairs("POST", "/rcgl/api/form", body={"data": "fixture"})
    assert requests == [
        ("GET", "/auth", None),
        ("GET", "/cas/login", "CASTGC=fixture"),
        ("GET", "/shiro-cas", None),
        ("GET", "/", "business=fixture"),
        ("POST", "/rcgl/api/form", "business=fixture"),
    ]
