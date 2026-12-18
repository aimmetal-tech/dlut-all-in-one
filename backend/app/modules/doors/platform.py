import hashlib
import json
import re
from secrets import choice
from string import ascii_letters, digits
from urllib.parse import urlencode

from app.api.access import now_ms
from app.modules.campus import webvpn
from app.modules.campus.connection import DOORS, DOORS_ENTRY, CampusError, SchoolConnection, _json

PROJECT = "DA_LIAN_LI_GONG_MENJIN"
PAGE_SIZE = 50
FIELDS = "deviceCode,deviceName,deviceType,installFullAddr,attr.onLine,attr.doorModel,attr.inRair,attr.doorLock"


def _json_form(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def _headers():
    timestamp = str(now_ms())
    nonce = "".join(choice(digits + ascii_letters) for _ in range(4))
    digest = hashlib.md5(
        f"{timestamp}#2323dsfadfewrasa3434#{nonce}".encode(), usedforsecurity=False
    ).hexdigest()
    return {"Auth-Timestamp": timestamp, "Auth-Sign": digest + nonce}


class DoorConnection(SchoolConnection):
    person_id: str | None = None

    async def _prepare_vpn(self):
        query = urlencode(
            {
                "method": "get",
                "host": "menjin.dlut.edu.cn",
                "scheme": "http",
                "path": DOORS_ENTRY,
                "vpn_timestamp": now_ms(),
            }
        )
        response = await self.visit(
            webvpn.ORIGIN + "/wengine-vpn/cookie?" + query, extra={"Referer": DOORS + DOORS_ENTRY}
        )
        found = (
            re.search(r"(?:^|;\s*)shfb-token=([^;\s]+)", response.text) if response.is_success else None
        )
        if found is None:
            raise CampusError("WebVPN 门禁会话已失效，请刷新设备。", 401)
        self.jar.set("shfb-token=" + found[1] + "; Path=/", DOORS)

    async def _post(self, path, fields, failure):
        token = next(
            (
                row["value"]
                for row in self.jar.matching(DOORS + DOORS_ENTRY)
                if row["key"] == "shfb-token"
            ),
            None,
        )
        if not token:
            raise CampusError("门禁登录已失效，请重新登录。", 401)
        response = await self.visit(
            DOORS + path, wants_json=True, form={**fields, "token": token}, extra=_headers()
        )
        if response.status_code in (401, 403) or response.is_redirect:
            raise CampusError("门禁会话已失效，请刷新设备。", 401)
        if not response.is_success:
            raise CampusError(failure)
        result = _json(response)
        if result.get("code") in (241000, 131000):
            raise CampusError("门禁会话已失效，请刷新设备。", 401)
        if result.get("success") is not True:
            raise CampusError(failure)
        return result.get("data")

    async def user(self):
        if self.person_id is None:
            await self.connect()
            if self.webvpn:
                await self._prepare_vpn()
            data = await self._post("/urmp/user/info", {}, "无法读取当前门禁用户。")
            person = data.get("userId") if isinstance(data, dict) else None
            if type(person) not in (str, int) or not re.fullmatch(r"[A-Za-z0-9_-]+", str(person)):
                raise CampusError("门禁平台未返回有效的用户信息。")
            self.person_id = str(person)
            self.jar.set(f"SET_UID={self.person_id}; Path=/", DOORS)
        return self.person_id

    async def devices(self):
        person = await self.user()
        conditions = _json_form(
            {
                "deviceCode": "",
                "deviceStatus": "10",
                "sendStatus": "10",
                "mediumType": "",
                "personId": person,
                "orderColumn": "send_status_time",
                "isAsc": False,
                "keyword": "",
                "regionCds": "",
                "deviceType": "",
            }
        )
        page, devices = 1, []
        codes, names = set(), set()
        while True:
            result = await self._post(
                "/cser/medium/device/listWithRoomNew",
                {
                    "conditions": conditions,
                    "currentPage": str(page),
                    "isPage": "true",
                    "isTop": "true",
                    "pageSize": str(PAGE_SIZE),
                    "projectCd": PROJECT,
                    "requestParam": _json_form({"results": FIELDS}),
                },
                "未能读取可通行的设备。",
            )
            data, info = (
                (result.get("pageData"), result.get("pageInfo"))
                if isinstance(result, dict)
                else (None, None)
            )
            total = info.get("totalRecord") if isinstance(info, dict) else None
            if (
                not isinstance(data, list)
                or not isinstance(info, dict)
                or len(data) > PAGE_SIZE
                or type(total) is not int
                or not 0 <= total < 2**53
                or info.get("currentPage") != page
            ):
                raise CampusError("门禁平台未返回有效的设备列表。")
            for row in data:
                code = row.get("deviceCode")
                name = row["deviceName"].strip() if isinstance(row.get("deviceName"), str) else ""
                if not isinstance(code, str) or not code or not name or code in codes or name in names:
                    raise CampusError("设备信息缺失或重复，无法安全区分。请刷新设备。", 409)
                codes.add(code)
                names.add(name)
                online = (row.get("attr") or {}).get("onLine") == "10"
                devices.append(
                    {
                        "name": name,
                        "code": code,
                        "online": online,
                        "canOpen": online,
                        "canPin": True,
                        "pinned": row.get("_isTop") is True,
                    }
                )
            if len(devices) == total:
                return devices
            if not data or len(devices) > total:
                raise CampusError("门禁列表在加载时发生变化，请刷新设备。", 409)
            page += 1

    async def pin(self, device, pinned):
        path = "top" if pinned else "cancelTop"
        await self._post(
            "/cser/device/info/" + path,
            {"deviceCode": device, "name": "listWithRoom", "projectCd": PROJECT},
            "门禁平台未确认置顶变更，请刷新核对。",
        )

    async def open(self, device):
        await self._post(
            "/cser/device/info/command/sendRoomBatch",
            {
                "commandCode": "OPEN",
                "commandParams": "{}",
                "conditions": _json_form({"personId": self.person_id, "delStatus": "0"}),
                "deviceCode": device,
                "isCommon": "yes",
                "pageSize": "-1",
                "projectCd": PROJECT,
            },
            "门禁平台未确认开门成功，请核对现场状态。",
        )
