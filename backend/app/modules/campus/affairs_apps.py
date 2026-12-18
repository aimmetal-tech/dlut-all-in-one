import asyncio
import re
from datetime import datetime
from urllib.parse import quote
from weakref import WeakKeyDictionary

from app.modules.school.cas import image_type

from .cache import CachedRead
from .connection import AFFAIRS, AFFAIRS_AUTH, CampusError, _json
from .webvpn import origin_of, original_url

ROLES = "/api/zhxg-fwgl/openapi/roles"
UPLOAD = AFFAIRS + "/zuul/docrepo/download/file?"
APP_ORIGINS = {AFFAIRS, "http://syyr.dlut.edu.cn", "https://a.yiban.cn", "https://ehall.dlut.edu.cn"}
FAVORITES: WeakKeyDictionary = WeakKeyDictionary()


async def student_role(client):
    response, _ = await client.get(ROLES, True)
    result = _json(response)
    if result.get("code") in (401, 403):
        raise CampusError(AFFAIRS_AUTH, 401)
    if result.get("code") != 200 or not isinstance(result.get("data"), list):
        raise CampusError("无法读取智慧学工角色。")
    student = next((role.get("VALUE") for role in result["data"] if role.get("LABEL") == "学生"), None)
    if not isinstance(student, str) or not student:
        raise CampusError("当前账号没有智慧学工学生角色。", 403)
    return student


def _icon(group, app):
    if app.get("tbwjid"):
        return UPLOAD + "attachmentId=" + quote(app["tbwjid"], safe="")
    code = app.get("tbdm")
    if group and code and all(re.fullmatch(r"[A-Za-z0-9_-]+", value) for value in (group, code)):
        return f"/affairs-icons/{group}/{code}.png"
    return "/affairs-icons/default.png"


def _hours(app):
    if not app["timeLimit"]:
        return None
    if not app.get("xskssj") or not app.get("xsjssj"):
        raise CampusError("学工应用缺少开放时段。")
    start, end = (app[key].replace(" ", "T", 1) + "+08:00" for key in ("xskssj", "xsjssj"))
    try:
        if datetime.fromisoformat(start) <= datetime.fromisoformat(end):
            return {"start": start, "end": end}
    except ValueError:
        pass
    raise CampusError("学工应用开放时段异常。")


def parse_apps(directory, authorization):
    if not isinstance(directory, dict) or not isinstance(directory.get("appList"), list):
        raise CampusError("智慧学工没有返回有效的应用目录。")
    favorites = directory.get("collectedAppList")
    if favorites is not None and not isinstance(favorites, list):
        raise CampusError("智慧学工没有返回有效的应用目录。")
    collected = {row.get("YYID") for row in favorites or []}
    groups = []
    for group in directory["appList"]:
        if not group.get("pkid") or not group.get("name") or not isinstance(group.get("list"), list):
            raise CampusError("学工应用分类异常。")
        apps = []
        for app in group["list"]:
            if app.get("qxdm") and app["qxdm"] not in authorization:
                continue
            aid = app.get("pkid")
            if (
                not isinstance(aid, str)
                or not aid
                or not isinstance(app.get("name"), str)
                or type(app.get("hot")) is not int
                or type(app.get("timeLimit")) is not bool
            ):
                raise CampusError("学工应用信息异常。")
            url = original_url(app["yylj"]) if isinstance(app.get("yylj"), str) else ""
            if "\\" in url or origin_of(url) not in APP_ORIGINS:
                url = None
            apps.append(
                {
                    "id": aid,
                    "name": app["name"],
                    "icon": _icon(group.get("value"), app),
                    "url": url,
                    "hot": app["hot"],
                    "favorite": aid in collected,
                    "window": _hours(app),
                }
            )
        groups.append({"id": group["pkid"], "name": group["name"], "apps": apps})
    return {"groups": groups}


async def _directory(client, _):
    role = await student_role(client)
    user = await client.post_affairs(role=role)
    if (
        not isinstance(user, dict)
        or not isinstance(user.get("userId"), str)
        or not user["userId"]
        or not isinstance(user.get("authorization"), dict)
    ):
        raise CampusError("无法获取学生应用权限，请重新登录。", 401)
    directory = await client.post_affairs(
        resource="appManagement/getAllAppInfo",
        body={"userId": user["userId"], "roleCode": "stu", "czd": "pc"},
    )
    return user["userId"], parse_apps(directory, user["authorization"])


async def _image(client, path):
    response, _ = await client.get(path)
    media = image_type(response.content)
    if media is None:
        raise CampusError("学工应用图标格式异常。")
    return response.content, media


read_directory = CachedRead(120, 1, _directory)
read_icon = CachedRead(1800, 24, _image)


async def get_apps(client, refresh=False):
    return (await read_directory(client, ROLES, refresh))[1]


def _find(catalog, aid):
    return next((app for group in catalog["groups"] for app in group["apps"] if app["id"] == aid), None)


async def get_icon(client, aid):
    app = _find(await get_apps(client), aid)
    if not app or not app["icon"].startswith(UPLOAD):
        raise CampusError("未找到应用图标。", 404)
    return await read_icon(client, app["icon"])


async def set_favorite(client, aid, favorite, check):
    async with FAVORITES.setdefault(client, asyncio.Lock()):
        user, catalog = await read_directory(client, ROLES, True)
        app = _find(catalog, aid)
        if not app:
            raise CampusError("当前应用不可用，请刷新应用。", 400)
        if app["favorite"] == favorite:
            return catalog
        await check()
        await client.post_affairs(
            resource="CollectAppManagement/" + ("insert" if favorite else "delete"),
            body={"yhid": user, "yyid": aid},
        )
        updated = await get_apps(client, True)
        app = _find(updated, aid)
        if not app or app["favorite"] != favorite:
            raise CampusError("未能确认收藏结果，请刷新应用。")
        return updated
