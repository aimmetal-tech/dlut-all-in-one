import asyncio
import re
from urllib.parse import urlencode

from bs4 import BeautifulSoup

from .cache import CachedRead
from .connection import AFFAIRS_AUTH, CampusError, _json
from .courses import positive_page

COUNTERS = {
    "todoCount": "我的待办",
    "applyCount": "我的申请",
    "draftCount": "我的草稿",
    "waitReadCount": "我的待阅",
}
COUNT_PATH = "/api/sm-bpm-expansion/process/Audit/auditTabinfo/get"
NOTICE_PATH = "/api/zhxg-fwgl/zhxgTzggGgb/getTzggListByPageNum"


async def _panel(client, path):
    response, _ = await client.get(path, True)
    result = _json(response)
    if result.get("code") != 200 or not isinstance(result.get("data"), dict):
        raise CampusError(AFFAIRS_AUTH, 401)
    return result["data"]


def parse_counters(counters):
    if not all(type(counters.get(key)) is int for key in COUNTERS):
        raise CampusError("智慧学工没有返回有效的事项统计。")
    return [{"label": label, "value": counters[key]} for key, label in COUNTERS.items()]


def parse_bulletins(bulletins):
    if not isinstance(bulletins.get("list"), list) or not all(
        type(bulletins.get(key)) is int for key in ("pageCount", "total")
    ):
        raise CampusError("智慧学工没有返回有效的公告列表。")
    notices = []
    for row in bulletins["list"]:
        soup = BeautifulSoup(row.get("GGNR") or "", "lxml")
        for node in soup.select("script,style,iframe"):
            node.decompose()
        for node in soup.select("br"):
            node.replace_with("\n")
        for node in soup.select("p,li,div,tr"):
            node.append("\n")
        text = re.sub(r"\n\s*\n", "\n", soup.get_text().replace("\u00a0", " ")).strip()
        notices.append(
            {"title": row["GGBT"], "date": (row.get("SJ") or row.get("FBSJ") or "")[:10], "text": text}
        )
    return {"pages": bulletins["pageCount"], "total": bulletins["total"], "notices": notices}


async def _notices(client, path):
    return parse_bulletins(await _panel(client, path))


async def _counts(client, path):
    return parse_counters(await _panel(client, path))


read_notices = CachedRead(120, 12, _notices)
read_counts = CachedRead(30, 1, _counts)


async def get_affairs(client, query, refresh=False):
    page = positive_page(query.get("page"), "页码无效。")
    params = urlencode(
        {
            "pageNum": page,
            "pageSize": 10,
            "filterTime": 1,
            "searchValue": "",
            "timeCondition": "",
            "selectedValue": "",
        }
    )
    notices, counts = await asyncio.gather(
        read_notices(client, NOTICE_PATH + "?" + params, refresh),
        read_counts(client, COUNT_PATH, refresh),
    )
    return {**notices, "counts": counts}
