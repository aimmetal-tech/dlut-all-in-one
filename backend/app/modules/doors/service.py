import asyncio
from dataclasses import dataclass, field
from time import monotonic
from uuid import uuid4
from weakref import WeakKeyDictionary

import httpx

from app.core.errors import BusinessError, Code
from app.modules.campus.connection import DOORS, CampusError
from app.modules.campus.service import school_error
from app.modules.school.errors import AuthError

from .platform import DoorConnection


@dataclass
class State:
    references: dict[str, dict] = field(default_factory=dict)
    expires: float = 0
    reading: asyncio.Task | None = None
    busy: bool = False

    def publish(self, rows):
        self.expires = monotonic() + 300
        self.references = {str(uuid4()): item for item in rows}
        return {
            "devices": [
                {"id": key, **{name: value for name, value in row.items() if name != "code"}}
                for key, row in self.references.items()
            ]
        }


class DoorService:
    def __init__(self, campus):
        self.campus = campus
        self.states: WeakKeyDictionary = WeakKeyDictionary()

    async def request(self, session, active, aid=None, *, operation="read", pinned=None):
        read = operation == "read"
        jar = client = version = None
        try:
            jar = await session.school_session(active if read else None)
            if not await active():
                raise BusinessError(Code.SITE_EXPIRED)
            if jar is None:
                raise BusinessError(Code.SCHOOL_REQUIRED)
            version = session.version
            state = self.states.setdefault(jar, State())

            async def check():
                if not await active():
                    raise BusinessError(Code.SITE_EXPIRED)
                if (
                    session.cas.jar is not jar
                    or not session.version
                    or (client and self.campus.current(jar, DOORS) is not client)
                ):
                    raise CampusError("本次登录已结束，请重新加载。", 401)

            if read:
                if state.busy:
                    raise BusinessError(Code.DOOR_UNAVAILABLE, message="正在处理门禁操作，请稍后刷新。")
                if state.reading is None:

                    async def fetch():
                        try:
                            connection = await self.campus.client(jar, DOORS, DoorConnection)
                            try:
                                rows = await connection.devices()
                            except CampusError as exc:
                                if exc.status == 401:
                                    self.campus.invalidate(jar, DOORS, connection)
                                raise
                            return connection, state.publish(rows)
                        finally:
                            state.reading = None

                    state.reading = asyncio.create_task(fetch())
                    state.reading.add_done_callback(
                        lambda task: task.exception() if not task.cancelled() else None
                    )
                client, result = await asyncio.shield(state.reading)
                await check()
                return result
            if state.busy or state.reading:
                raise BusinessError(Code.DOOR_UNAVAILABLE, message="正在处理门禁请求，请勿重复操作。")
            selected = state.references.get(aid)
            if selected is None or monotonic() >= state.expires:
                raise BusinessError(Code.DOOR_EXPIRED, headers={"X-Door-State": "expired"})
            if not selected["canOpen" if operation == "open" else "canPin"]:
                raise BusinessError(Code.DOOR_UNAVAILABLE)
            del state.references[aid]
            state.busy = True
            try:
                client = await self.campus.client(jar, DOORS, DoorConnection)
                await check()
                rows = await client.devices()
                device = self._selected(rows, selected)
                if operation == "open" and (not device["online"] or not device["canOpen"]):
                    raise BusinessError(Code.DOOR_UNAVAILABLE, message="设备离线或不再允许开门。")
                if operation != "open" and not device["canPin"]:
                    raise BusinessError(Code.DOOR_UNAVAILABLE, message="该设备不支持置顶。")
                await check()
                if monotonic() >= state.expires:
                    raise BusinessError(Code.DOOR_EXPIRED, headers={"X-Door-State": "expired"})
                if operation == "open":
                    await client.open(device["code"])
                    await check()
                    return {"message": "门禁平台已受理，请确认现场门状态。"}
                if device["pinned"] != pinned:
                    await client.pin(device["code"], pinned)
                    rows = await client.devices()
                await check()
                if self._selected(rows, selected)["pinned"] != pinned:
                    raise BusinessError(
                        Code.DOOR_UNAVAILABLE, message="置顶状态尚未同步，请刷新设备核对。"
                    )
                return state.publish(rows)
            finally:
                state.busy = False
        except (CampusError, AuthError) as exc:
            if not await active():
                raise BusinessError(Code.SITE_EXPIRED) from None
            if isinstance(exc, CampusError):
                if exc.status == 401 and jar and client:
                    self.campus.invalidate(jar, DOORS, client)
                if exc.status == 409:
                    raise BusinessError(Code.DOOR_UNAVAILABLE, message=str(exc)) from None
                if exc.status >= 500:
                    code = Code.DOOR_UNKNOWN if operation == "open" else Code.CAMPUS_UNAVAILABLE
                    raise BusinessError(
                        code, message=str(exc) if operation != "open" else None
                    ) from None
            raise school_error(exc, version if version == session.version else None, read=read) from None
        except (httpx.HTTPError, ValueError, TypeError, KeyError, AttributeError):
            raise BusinessError(
                Code.DOOR_UNKNOWN if operation == "open" else Code.CAMPUS_UNAVAILABLE
            ) from None

    @staticmethod
    def _selected(rows, selected):
        same = [row for row in rows if row["code"] == selected["code"]]
        if len(same) != 1 or same[0]["name"] != selected["name"]:
            raise BusinessError(Code.DOOR_UNAVAILABLE, message="可通行设备已变化，请刷新设备。")
        return same[0]
