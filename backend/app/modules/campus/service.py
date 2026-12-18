import asyncio
from uuid import uuid4
from weakref import WeakKeyDictionary

import httpx

from app.core.errors import HTTP_CODES, BusinessError, Code
from app.modules.proactive.actions import clear_school, remember_year, snapshot
from app.modules.school.errors import PROMPTS, AuthError

from .affairs import get_affairs
from .affairs_apps import get_apps, get_icon, set_favorite
from .connection import AFFAIRS, TEACHING, CampusError, SchoolConnection
from .courses import search_courses
from .profile import PROFILE, read_profile
from .program import read_program
from .timetable import get_timetable


def credit_progress(progress):
    # The official figures stay separate from credits recognized outside the plan.
    credited = progress["earned"] + progress.get("outsideEarned", 0)
    progress["credited"] = credited
    progress["percent"] = min(100, credited / progress["required"] * 100) if progress["required"] else 0
    for child in progress.get("modules", progress.get("children", [])):
        credit_progress(child)


def prepare_view(view, data):
    if view == "program":
        credit_progress(data)
    if view == "course-table":
        for course in data["courses"]:
            if not course["needsSchedule"]:
                course["status"] = "无需排课"
            elif not course["published"]:
                course["status"] = "排课未发布"
            elif course["exempt"]:
                course["status"] = "免听"
    return data


class CampusAccess:
    def __init__(self, network, transport=None):
        self.network, self.transport = network, transport
        self.connections: WeakKeyDictionary = WeakKeyDictionary()

    def current(self, jar, origin):
        return self.connections.get(jar, {}).get(origin)

    async def client(self, jar, origin, factory=SchoolConnection):
        webvpn = await self.network.off_campus()
        pool = self.connections.setdefault(jar, {})
        if (client := pool.get(origin)) is None or client.webvpn != webvpn:
            client = pool[origin] = factory(jar, origin, off_campus=webvpn, transport=self.transport)
            client.guard = str(uuid4())
        return client

    def invalidate(self, jar, origin, client):
        if client is not None and self.current(jar, origin) is client:
            self.connections[jar].pop(origin, None)


def school_error(error, version=None, read=True):
    if isinstance(error, AuthError):
        if error.reason in {"whistleExpired", "reauthenticate", "damaged", "expired"}:
            return BusinessError(Code.SCHOOL_EXPIRED, message=error.feedback(bool(version))[0])
        return BusinessError(Code.CAMPUS_UNAVAILABLE)
    status = error.status
    if read and status == 401 and version:
        return BusinessError(Code.SCHOOL_RECOVER, message=str(error), headers={"X-School-Recover": version})
    code = {401: Code.SCHOOL_REQUIRED, 403: Code.CAMPUS_DENIED, 400: Code.CAMPUS_INVALID,
            502: Code.CAMPUS_UNAVAILABLE}.get(status, HTTP_CODES.get(status, Code.CAMPUS_UNAVAILABLE))
    return BusinessError(code, message=str(error))


async def _remember(request, user_id, session, jar, client, check, profile, refresh):
    db = request.app.state.db
    session.set_profile(jar, profile)
    await check()
    number = profile["studentNumber"]
    if await remember_year(db, user_id, number):
        request.app.state.wake()
    async with db.sessions() as tx:
        policy = await tx.get(db.models["profiles"], user_id)
    if not policy or not policy.synced:
        return
    try:
        data = await get_timetable(client, refresh=refresh)
        await check()
        if await snapshot(db, user_id, number, data, revision=policy.revision):
            request.app.state.wake()
    except CampusError as exc:
        await check()
        if exc.status in (401, 403):
            await clear_school(db, user_id)
        if request.headers.get("x-assistant-sync") == "1":
            raise


async def campus_view(request, user_id, view, active, *, write=None, aid=None):
    session = request.app.state.school_accounts.account(user_id)
    access = request.app.state.campus_access
    origin = AFFAIRS if view.startswith("affairs") else TEACHING
    refresh = request.headers.get("x-campus-refresh") == "1"
    jar = client = version = None
    try:
        jar = await session.school_session(active if write is None else None)
        if not await active():
            raise BusinessError(Code.SITE_EXPIRED)
        if jar is None:
            raise BusinessError(Code.SCHOOL_REQUIRED)
        version = session.version
        cached = access.current(jar, origin)
        profile = read_profile.peek(cached, PROFILE) if view == "profile" and cached and not refresh else None
        client = cached if profile else await access.client(jar, origin)

        async def check():
            if not await active():
                raise BusinessError(Code.SITE_EXPIRED)
            if session.cas.jar is not jar or not session.version or access.current(jar, origin) is not client:
                raise CampusError("本次登录已结束。", 401)

        await check()
        query = request.query_params
        if view == "profile":
            data = profile or await read_profile(client, PROFILE, refresh)
            await check()
            await _remember(request, user_id, session, jar, client, check, data, refresh)
        elif view == "course-table":
            data = await get_timetable(client, query, refresh)
        elif view == "courses":
            data = await search_courses(client, query, refresh)
        elif view == "program":
            data = await read_program(client, "/student/for-std/program-completion-preview", refresh)
        elif view == "affairs-icon":
            data = await get_icon(client, aid)
        elif view == "affairs-apps" and write is not None:
            data = await set_favorite(client, aid, write, check)
        elif view == "affairs-apps":
            data = await get_apps(client, refresh)
        else:
            data = await get_affairs(client, query, refresh)
        await check()
        return data, version
    except (CampusError, AuthError) as exc:
        if not await active():
            raise BusinessError(Code.SITE_EXPIRED) from None
        if (
            isinstance(exc, CampusError)
            and exc.status in (401, 403)
            and client is not None
            and version == session.version
        ):
            current = access.current(jar, origin)
            if session.cas.jar is not jar or (current is not None and current is not client):
                raise BusinessError(Code.CAMPUS_UNAVAILABLE) from None
            if current is client:
                access.invalidate(jar, origin, client)
                if origin == TEACHING:
                    session.set_profile(jar, None)
                    await clear_school(request.app.state.db, user_id)
        raise school_error(exc, version if session.version == version else None, read=write is None) from None
    except (httpx.HTTPError, ValueError, TypeError, KeyError, AttributeError):
        raise BusinessError(Code.CAMPUS_UNAVAILABLE) from None


async def assistant_student(request, user_id, active, *, profile=False, timetable=False):
    session = request.app.state.school_accounts.account(user_id)
    access = request.app.state.campus_access
    login = {"unavailable": "请先在「账号管理」登录大工或重新验证。"}
    jar = client = None
    try:
        jar = await session.school_session(active)
        if not jar or not await active():
            return login
        version = session.version
        existing = access.current(jar, TEACHING)
        cached = read_profile.peek(existing, PROFILE) if existing and profile and not timetable else None
        client = existing if cached else await access.client(jar, TEACHING)
        result = {}
        tasks = {}
        async with asyncio.TaskGroup() as group:
            if profile and not cached:
                tasks["profile"] = group.create_task(_student_read(read_profile(client, PROFILE)))
            if timetable:
                tasks["timetable"] = group.create_task(_student_read(get_timetable(client)))
        for key, task in tasks.items():
            value = task.result()
            if isinstance(value, Exception):
                raise value
            result[key] = value
        if cached:
            result["profile"] = cached
        if (session.version != version or access.current(jar, TEACHING) is not client or not await active()):
            return login
        if identity := result.get("profile"):
            session.set_profile(jar, identity)
            if await remember_year(request.app.state.db, user_id, identity["studentNumber"]):
                request.app.state.wake()
        return {**result, "guard": f"{version}:{client.guard}"}
    except AuthError as exc:
        return {"unavailable": PROMPTS["whistleExpired"]} if exc.reason == "whistleExpired" else login
    except CampusError as exc:
        if exc.status in (401, 403):
            if (
                await active()
                and client is not None
                and session.cas.jar is jar
                and access.current(jar, TEACHING) is client
            ):
                access.invalidate(jar, TEACHING, client)
                session.set_profile(jar, None)
                await clear_school(request.app.state.db, user_id)
            return login
        return {"unavailable": "暂时无法读取教务信息，请稍后重试。"}
    except (httpx.HTTPError, ValueError, TypeError, KeyError, AttributeError):
        return {"unavailable": "暂时无法读取教务信息，请稍后重试。"}


async def _student_read(read):
    try:
        return await read
    except (CampusError, httpx.HTTPError, ValueError, TypeError, KeyError, AttributeError) as exc:
        return exc


def student_unchanged(request, user_id, guard):
    session = request.app.state.school_accounts.account(user_id)
    affairs = guard.startswith("affairs:")
    check = guard.removeprefix("affairs:")
    current = request.app.state.campus_access.current(session.cas.jar, AFFAIRS if affairs else TEACHING)
    return bool(session.version and current and not session.flow.get("verifyExpired")
                and check == f"{session.version}:{current.guard}")
