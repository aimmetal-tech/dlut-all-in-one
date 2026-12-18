import asyncio
import json
from urllib.parse import parse_qs, quote, urlencode, urljoin, urlsplit

import httpx

from app.modules.school.cas import CAS_ORIGIN, LOGIN, USER_AGENT
from app.modules.school.cookies import CookieJar

from . import webvpn

TEACHING = "http://jxgl.dlut.edu.cn"
TEACHING_LOGIN = "/student/ucas-sso/login"
AFFAIRS = "http://dutxg.dlut.edu.cn"
AFFAIRS_LOGIN = "/auth?service=" + quote(AFFAIRS + "/#/", safe="")
DOORS = "http://menjin.dlut.edu.cn"
DOORS_ENTRY = "/cser/static/menjin/index.html"
ENTRIES = {TEACHING: TEACHING_LOGIN, AFFAIRS: AFFAIRS_LOGIN, DOORS: DOORS_ENTRY}
CALLBACKS = {TEACHING: TEACHING_LOGIN, AFFAIRS: "/shiro-cas", DOORS: DOORS_ENTRY}
AFFAIRS_PATHS = ("/api/", "/rcgl/api/", "/xglckz/api/", "/xglckz/bpm/")
AFFAIRS_AUTH = "智慧学工会话失效，请重新加载。"


class CampusError(Exception):
    def __init__(self, message, status=502):
        super().__init__(message)
        self.status = status


def _json(response):
    try:
        value = response.json()
    except (ValueError, UnicodeError):
        raise CampusError("学校服务返回的格式异常，请重新加载。") from None
    if not isinstance(value, dict):
        raise CampusError("学校服务返回的格式异常，请重新加载。")
    return value


class SchoolConnection:
    def __init__(self, session: CookieJar, origin: str, *, transport=None, off_campus=False):
        self.sso = session.clone()
        self.jar = CookieJar()
        self.origin = origin
        self.entry = ENTRIES[origin]
        self.transport = transport
        self.webvpn = off_campus
        self.signing_in: asyncio.Task[None] | None = None

    async def visit(self, url, *, wants_json=False, form=None, content=None, extra=None):
        origin, path = webvpn.origin_of(url), urlsplit(url).path
        cas = origin == CAS_ORIGIN
        gateway = (
            self.webvpn
            and origin == webvpn.ORIGIN
            and (path == "/login" or self.origin == DOORS and path == "/wengine-vpn/cookie")
        )
        if "\\" in url or (
            path != urlsplit(LOGIN).path if cas else not gateway and origin != self.origin
        ):
            raise CampusError("学校返回了非预期地址，已停止访问。")
        target = webvpn.webvpn_url(url) if self.webvpn and not cas and not gateway else url
        jar = self.sso if cas else self.jar
        headers = httpx.Headers(
            {
                "User-Agent": USER_AGENT,
                "Accept-Language": "zh-CN,zh;q=0.9",
                "Accept": "application/json, text/javascript, */*; q=0.01"
                if wants_json
                else "text/html,application/xhtml+xml",
            }
        )
        if wants_json:
            headers["X-Requested-With"] = "XMLHttpRequest"
        if extra:
            headers.update(extra)
        post = form is not None or content is not None
        referer = headers.get("Referer")
        if post:
            headers["Origin"] = webvpn.origin_of(target) or self.origin
            referer = referer or urljoin(self.origin, self.entry)
        if referer:
            headers["Referer"] = webvpn.webvpn_url(referer) if self.webvpn else referer
        if cookie := jar.header(target):
            headers["Cookie"] = cookie
        try:
            async with httpx.AsyncClient(
                transport=self.transport, trust_env=False, timeout=15, follow_redirects=False
            ) as client:
                response = await client.request(
                    "POST" if post else "GET", target, headers=headers, data=form, content=content
                )
        except httpx.TimeoutException:
            raise CampusError("学校服务响应超时，请稍后重试。", 504) from None
        except httpx.HTTPError:
            raise CampusError("暂时无法读取学校数据。") from None
        jar.capture(response, target)
        return response

    async def _ticket(self, location, expected):
        url = urljoin(webvpn.ORIGIN if self.webvpn else self.origin, location or "")
        if self.webvpn:
            url = webvpn.original_url(url)
        origin, path = webvpn.origin_of(expected), urlsplit(expected).path
        parts = urlsplit(url)
        callback = parse_qs(parts.query).get("service", [""])[0]
        if (
            webvpn.origin_of(url) != CAS_ORIGIN
            or parts.path != urlsplit(LOGIN).path
            or webvpn.origin_of(callback) != origin
            or urlsplit(callback).path != path
            or origin == webvpn.ORIGIN
            and callback != webvpn.LOGIN
        ):
            raise CampusError("业务系统未返回预期的统一认证入口。")
        response = await self.visit(url)
        target = urljoin(url, response.headers.get("location", ""))
        result = urlsplit(target)
        if (
            response.status_code != 302
            or webvpn.origin_of(target) != origin
            or result.path != path
            or not parse_qs(result.query).get("ticket")
        ):
            raise CampusError("统一认证已失效或需要再次验证，请重新登录。", 401)
        return target

    async def _establish(self):
        if self.webvpn:
            start = await self.visit(webvpn.LOGIN)
            target = await self._ticket(start.headers.get("location"), webvpn.LOGIN)
            gateway = await self.visit(target)
            landing = urljoin(webvpn.LOGIN, gateway.headers.get("location", ""))
            if (
                gateway.status_code != 302
                or webvpn.origin_of(landing) != webvpn.ORIGIN
                or urlsplit(landing).path != "/wengine-vpn-token-login"
            ):
                raise CampusError("学校 WebVPN 未能完成认证，请重新登录。", 401)
        initial = await self.visit(urljoin(self.origin, self.entry))
        target = await self._ticket(
            initial.headers.get("location"), self.origin + CALLBACKS[self.origin]
        )
        await self._retrieve(target, False)

    async def connect(self):
        task = self.signing_in
        if task is None or task.done() and (task.cancelled() or task.exception() is not None):
            task = self.signing_in = asyncio.create_task(self._establish())
        await asyncio.shield(task)

    async def _retrieve(self, url, wants_json):
        for _ in range(8):
            if webvpn.origin_of(url) == CAS_ORIGIN:
                self.signing_in = None
                raise CampusError("业务会话已失效，请重新加载。", 401)
            response = await self.visit(url, wants_json=wants_json)
            location = response.headers.get("location")
            if response.is_redirect and location:
                url = urljoin(webvpn.webvpn_url(url) if self.webvpn else url, location)
                if self.webvpn:
                    url = webvpn.original_url(url)
                    if webvpn.origin_of(url) == webvpn.ORIGIN:
                        raise CampusError("WebVPN 会话失效，请重新加载。", 401)
                continue
            if urlsplit(url).path == "/student/login":
                self.signing_in = None
                raise CampusError("教务会话已失效，请重新登录。", 401)
            if not response.is_success:
                status = response.status_code
                if status in (401, 403):
                    self.signing_in = None
                raise CampusError("学校服务暂时无法完成请求。", status if status in (401, 403) else 502)
            return response, url
        raise CampusError("学校服务重定向次数过多。")

    async def get(self, path, wants_json=False):
        await self.connect()
        return await self._retrieve(urljoin(self.origin, path), wants_json)

    async def query_schedule(self, resource, body):
        if self.origin != TEACHING or resource not in ("timetable-layout", "datum"):
            raise CampusError("课表仅支持教务连接。")
        await self.connect()
        response = await self.visit(
            TEACHING + "/student/ws/schedule-table/" + resource,
            wants_json=True,
            extra={
                "Content-Type": "application/json",
                "Referer": TEACHING + "/student/for-std/course-table",
            },
            content=json.dumps(body, ensure_ascii=False).encode(),
        )
        if response.status_code in (401, 403) or response.is_redirect:
            raise CampusError("教务会话已失效，请重新登录。", 401)
        if not response.is_success:
            raise CampusError("课表查询失败，请稍后再试。")
        return _json(response).get("result")

    async def post_affairs(self, *, role=None, prefix="", resource=None, body=None):
        if self.origin != AFFAIRS:
            raise CampusError("学工应用仅支持智慧学工连接。")
        await self.connect()
        if role is not None:
            if prefix not in ("", "/rcgl", "/xglckz"):
                raise CampusError("学工请求地址无效。", 400)
            response = await self.visit(
                AFFAIRS + prefix + "/tryLoginUserInfo?priority=token",
                wants_json=True,
                form={},
                extra={
                    "Content-Type": "application/x-www-form-urlencoded",
                    "Referer": AFFAIRS + prefix + "/",
                    "gatewayAppId": "ly-sm",
                    "logAppId": "ly-sm",
                    "loginUserRoleIds": role,
                },
            )
        else:
            if resource not in (
                "appManagement/getAllAppInfo",
                "CollectAppManagement/insert",
                "CollectAppManagement/delete",
            ):
                raise CampusError("学工请求地址无效。", 400)
            response = await self.visit(
                AFFAIRS + "/api/zhxg-fwgl/" + resource,
                wants_json=True,
                extra={"Content-Type": "application/json;charset=UTF-8", "Referer": AFFAIRS + "/"},
                content=json.dumps(body, ensure_ascii=False).encode(),
            )
        data = self._affairs_response(response)
        if role is not None and not (data.get("meta") or {}).get("success"):
            raise CampusError(AFFAIRS_AUTH, 401)
        if role is None and data.get("code") != 200:
            raise CampusError("智慧学工未能完成请求，请刷新应用。")
        return data.get("data")

    @staticmethod
    def _affairs_response(response):
        if response.status_code in (401, 403) or response.is_redirect:
            raise CampusError(AFFAIRS_AUTH, 401)
        if not response.is_success:
            raise CampusError("智慧学工暂时无法完成请求，请稍后重试。")
        result = _json(response)
        meta = result.get("meta")
        code = result.get("code", meta.get("statusCode") if isinstance(meta, dict) else None)
        if code in (401, 403, "401", "403"):
            raise CampusError(AFFAIRS_AUTH, 401)
        return result

    async def request_affairs(self, method, path, *, query=None, body=None, extra=None, active=None):
        if self.origin != AFFAIRS:
            raise CampusError("学工应用仅支持智慧学工连接。")
        url = urljoin(AFFAIRS, path)
        parts = urlsplit(url)
        if (
            method not in ("GET", "POST")
            or webvpn.origin_of(url) != AFFAIRS
            or not parts.path.startswith(AFFAIRS_PATHS)
            or "\\" in url
            or "%2e" in parts.path.lower()
            or "%2f" in parts.path.lower()
        ):
            raise CampusError("学工请求地址无效。", 400)
        await self.connect()
        if active is not None and not await active():
            raise CampusError(AFFAIRS_AUTH, 401)
        if query:
            url += ("&" if parts.query else "?") + urlencode(query)
        base = (
            "/rcgl/"
            if parts.path.startswith("/rcgl/")
            else "/xglckz/"
            if parts.path.startswith("/xglckz/")
            else "/"
        )
        allowed_headers = {
            name: value
            for name, value in (extra or {}).items()
            if name in {"jsbh", "loginUserId", "loginUserOrgId", "gatewayAppId"}
            and isinstance(value, str)
            and value
            and "\r" not in value
            and "\n" not in value
        }
        headers = {"Referer": AFFAIRS + base, "gatewayAppId": "ly-sm", **allowed_headers}
        content = None
        if method == "POST":
            headers["Content-Type"] = "application/json;charset=UTF-8"
            content = (
                json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()
                if body is not None
                else b""
            )
        result = self._affairs_response(
            await self.visit(url, wants_json=True, extra=headers, content=content)
        )
        meta = result.get("meta")
        if (isinstance(meta, dict) and meta.get("success") is False) or (
            "code" in result and str(result["code"]) != "200"
        ):
            reason = (
                (meta.get("message") if isinstance(meta, dict) else None)
                or result.get("msg")
                or result.get("message")
            )
            raise CampusError(
                reason if isinstance(reason, str) and reason.strip() else "智慧学工未能完成请求。"
            )
        return result.get("data", result)
