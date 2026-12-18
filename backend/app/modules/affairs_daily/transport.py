import hashlib
from contextlib import suppress

import httpx

from app.api.access import now_ms
from app.modules.campus.affairs_apps import get_apps, student_role
from app.modules.campus.cache import CachedRead
from app.modules.campus.connection import AFFAIRS, CampusError
from app.modules.school.errors import AuthError

DAILY = {"离返校报备", "本科生_请假申请", "本科生_销假申请", "本科生_续假申请"}


async def _identity(school, _):
    role = await student_role(school)
    account = await school.post_affairs(role=role)
    identifier = account.get("userId") if isinstance(account, dict) else None
    if not isinstance(identifier, str) or not identifier:
        raise CampusError("无法获取学生身份，请重新登录。", 401)
    for suffix in ("/rcgl", "/xglckz"):
        with suppress(CampusError):
            await school.post_affairs(role=role, prefix=suffix)
    xsid = phone = ""
    with suppress(CampusError):
        info = await school.request_affairs(
            "GET",
            "/api/zhxg-fwgl/openapi/getUserInfo",
            query={"userId": identifier},
            extra={"jsbh": role},
        )
        if isinstance(info, dict) and isinstance(info.get("userPkid"), str):
            xsid = info["userPkid"]
    if not xsid:
        current = now_ms()
        token = hashlib.md5(
            f"timestamp={current},key=lianyi2019".encode(), usedforsecurity=False
        ).hexdigest()
        with suppress(CampusError):
            info = await school.request_affairs(
                "GET",
                "/rcgl/api/sm-daily-mgr/dllgdx/jjrdjxx/getStudentInfo",
                query={"csrfTimestamp": current, "csrfToken": token},
                extra={"jsbh": role},
            )
            if isinstance(info, dict):
                student, mobile = info.get("xsid"), info.get("lxdh")
                xsid = student if isinstance(student, str) else ""
                phone = mobile if isinstance(mobile, str) else ""
    return {"userId": identifier, "xsid": xsid, "role": role, "phone": phone}


identity = CachedRead(1800, 1, _identity)


class DirectAffairsTransport:
    def __init__(self, accounts, campus, user, active, guards):
        self.session = accounts.account(user)
        self.campus, self.active, self.guards = campus, active, guards

    async def call(self, action, **payload):
        session, campus = self.session, self.campus
        required = {"ok": False, "reason": "required"}
        jar = school = None
        try:
            method = payload.get("method")
            jar = await session.school_session(self.active if method != "POST" else None)
            if jar is None or not await self.active():
                return required
            if action == "invalidate":
                campus.invalidate(jar, AFFAIRS, campus.current(jar, AFFAIRS))
                return {"ok": True}
            school = await campus.client(jar, AFFAIRS)
            version = session.version
            guard = f"affairs:{version}:{school.guard}"
            if any(key.startswith("affairs:") and key != guard for key in self.guards):
                return {"ok": False, "reason": "expired"}

            async def current():
                return (
                    await self.active()
                    and session.version == version
                    and session.cas.jar is jar
                    and campus.current(jar, AFFAIRS) is school
                    and not session.flow.get("verifyExpired")
                )

            if action == "check":
                resolved = await identity(school, "identity")
                if not await current():
                    return required
                self.guards.add(guard)
                return {"ok": True, "version": version, "webvpn": school.webvpn, **resolved}
            if action == "catalog":
                directory = await get_apps(school)
                if not await current():
                    return required
                apps = [
                    {key: app[key] for key in ("id", "name", "window", "hot")}
                    for group in directory["groups"]
                    for app in group["apps"]
                    if app["name"] in DAILY
                ]
                self.guards.add(guard)
                return {"ok": True, "webvpn": school.webvpn, "apps": apps}
            path = payload.get("path")
            if action != "request" or method not in ("GET", "POST") or not isinstance(path, str):
                return {"ok": False, "reason": "invalid", "message": "无效的日常服务请求。"}
            resolved = await identity(school, "identity")
            headers = dict(payload.get("headers") or {})
            if path.startswith(("/api/", "/rcgl/api/")):
                headers.setdefault("jsbh", resolved["role"])
            if path.startswith(
                ("/xglckz/bpm/", "/xglckz/api/sm-bpm-expansion/flowSet/getNodeInfoByLcid")
            ):
                headers.setdefault("loginUserId", resolved["userId"])
                headers.setdefault("loginUserOrgId", "-1")
            query = {
                key: str(val).lower() if isinstance(val, bool) else val
                for key, val in (payload.get("query") or {}).items()
                if isinstance(val, (bool, str, int, float))
            }
            data = await school.request_affairs(
                method, path, query=query, body=payload.get("body"), extra=headers, active=current
            )
            if not await current():
                return required
            self.guards.add(guard)
            return {"ok": True, "webvpn": school.webvpn, "data": data}
        except CampusError as exc:
            if exc.status == 401:
                if jar and school:
                    campus.invalidate(jar, AFFAIRS, school)
                return {"ok": False, "reason": "expired"}
            return {"ok": False, "reason": "upstream", "message": str(exc)}
        except (
            AuthError,
            httpx.HTTPError,
            ValueError,
            OSError,
            AttributeError,
            TypeError,
            KeyError,
        ) as exc:
            if isinstance(exc, AuthError) and exc.reason in (
                "whistleExpired",
                "reauthenticate",
                "damaged",
                "expired",
            ):
                return {"ok": False, "reason": "expired"}
            return {"ok": False, "reason": "upstream", "message": "暂时无法连接智慧学工。"}
