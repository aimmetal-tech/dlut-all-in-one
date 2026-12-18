import asyncio
import math
import re
from urllib.parse import urlencode, urlsplit

from bs4 import BeautifulSoup

from .cache import CachedRead
from .connection import CampusError, _json
from .timetable import options

ENTRY = "/student/for-std/lesson-search"
SELECTS = {
    "semester": "semester",
    "campus": "campusAssoc",
    "level": "bizTypeId",
    "type": "courseTypeAssoc",
    "nature": "compulsorys",
    "weekday": "weekIndexs",
    "period": "courseIndexs",
    "language": "teachLangAssoc",
    "exam": "examModeAssoc",
    "grade": "grade",
}
FILTERS = {
    "campus": "campusAssoc",
    "level": "bizTypeAssoc",
    "type": "courseTypeAssoc",
    "department": "openDepartmentAssocs",
    "nature": "compulsory",
    "weekday": "weekIndexs",
    "period": "courseIndexs",
    "language": "teachLangAssoc",
    "exam": "examModeAssoc",
    "grade": "grades",
}
KEYWORDS = {
    "name": "courseNameZhLike",
    "code": "courseCodeLike",
    "classCode": "codeLike",
    "className": "nameZhLike",
    "minCredits": "creditsGte",
    "maxCredits": "creditsLte",
    "room": "roomNameLike",
}


def positive_page(value, prompt):
    if not re.fullmatch(r"[0-9]{1,16}", value or "1"):
        raise CampusError(prompt, 400)
    page = int(value or "1")
    if not 1 <= page < 2**53:
        raise CampusError(prompt, 400)
    return page


def parse_catalog(html, departments):
    soup = BeautifulSoup(html, "lxml")
    values = {}
    for key, element in SELECTS.items():
        items, selected = options(soup.select_one("#" + element))
        values[key] = [item for item in items if item["value"]]
        if key == "semester":
            values["current"] = selected
        if key == "level":
            values["defaultLevel"] = selected
    if not values["current"] or not values["defaultLevel"] or not values["campus"]:
        raise CampusError("教务未返回可用的开课查询表单。")
    values["department"] = [
        {"value": str(row["id"]), "label": f"{row['code']} · {row['nameZh']}"} for row in departments
    ]
    return values


def query_parameters(input_, catalog):
    page = positive_page(input_.get("page"), "学期或页码无效。")
    semester, level = (
        input_.get("semester") or catalog["current"],
        input_.get("level") or catalog["defaultLevel"],
    )
    if not re.fullmatch(r"[0-9]+", semester) or not any(
        item["value"] == semester for item in catalog["semester"]
    ):
        raise CampusError("学期或页码无效。", 400)
    query = {"queryPage__": f"{page},20"}
    for key, param in FILTERS.items():
        value = level if key == "level" else input_.get(key)
        if value:
            if not any(item["value"] == value for item in catalog[key]):
                raise CampusError("筛选项已失效，请重置查询。", 400)
            query[param] = value
    for key, param in KEYWORDS.items():
        value = (input_.get(key) or "").strip()
        if value:
            if (
                len(value.encode("utf-16-le")) // 2 > 120
                or key.endswith("Credits")
                and not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", value)
            ):
                raise CampusError("请检查关键词长度和学分范围。", 400)
            query[param] = value
    if (
        "creditsGte" in query
        and "creditsLte" in query
        and float(query["creditsGte"]) > float(query["creditsLte"])
    ):
        raise CampusError("最低学分不能高于最高学分。", 400)
    return semester, level, urlencode(query)


def _name(value):
    return value.get("nameZh", "") if isinstance(value, dict) else ""


def _meeting(line):
    parts = re.fullmatch(r"(.+?周.*?)\s+(周[一二三四五六日天])\s+(\S+节)(?:\s+(.+))?", line)
    if parts:
        result = {"text": line, "weeks": parts[1], "weekday": parts[2], "periods": parts[3]}
        if parts[4]:
            result["location"] = parts[4]
        return result
    return {"text": line}


def _offering(row):
    course = row.get("course") or {}
    credits = course.get("credits")
    if (
        not course.get("code")
        or not course.get("nameZh")
        or not row.get("code")
        or not isinstance(credits, (int, float))
        or isinstance(credits, bool)
        or not math.isfinite(credits)
    ):
        raise CampusError("教务返回的课程缺少代码、名称或学分。")
    names = [
        re.sub(r"[（(][^()（）]*[）)]\s*$", "", name).strip()
        for name in re.split(r"[,，;；]", row.get("teacherAssignmentStr") or "")
    ]
    teachers = [name for name in names if name] or [
        _name(item.get("teacher")) or _name(item.get("person"))
        for item in row.get("teacherAssignmentList") or []
    ]
    details = (row.get("scheduleText") or {}).get("dateTimePlaceText") or {}
    dates = details.get("textZh") or details.get("text") or ""
    return {
        "id": row["id"],
        "courseCode": course["code"],
        "courseName": course["nameZh"],
        "classCode": row["code"],
        "className": row["nameZh"],
        "credits": credits,
        "teachers": list(dict.fromkeys(filter(None, teachers))),
        "campus": _name(row.get("campus")),
        "department": _name(row.get("openDepartment")),
        "hours": row["requiredPeriodInfo"]["total"],
        "type": _name(row.get("courseType")),
        "nature": row["compulsorysStr"],
        "exam": _name(row.get("examMode")),
        "language": _name(row.get("teachLang")),
        "meetings": [_meeting(line.strip()) for line in re.split(r"[;；\n]+", dates) if line.strip()],
    }


def parse_lessons(result):
    info = result.get("_page_")
    if (
        not isinstance(result.get("data"), list)
        or not isinstance(info, dict)
        or not all(
            type(info.get(key)) is int
            for key in ("totalRows", "totalPages", "currentPage", "rowsPerPage")
        )
    ):
        raise CampusError("教务未返回有效的课程分页数据。")
    return {
        "total": info["totalRows"],
        "pages": info["totalPages"],
        "page": info["currentPage"],
        "pageSize": info["rowsPerPage"],
        "offerings": [_offering(row) for row in result["data"]],
    }


async def _catalog(client, path):
    (entry, url), (departments, _) = await asyncio.gather(
        client.get(path),
        client.get("/student/ws/select-department/departments/getAllByIsOpenCourse", True),
    )
    account = re.fullmatch(r"/student/for-std/lesson-search/index/([0-9]+)", urlsplit(url).path)
    if not account:
        raise CampusError("未能确定当前登录账号的开课查询入口。")
    return account[1], parse_catalog(entry.text, departments.json())


async def _lessons(client, path):
    response, _ = await client.get(path, True)
    return parse_lessons(_json(response))


read_catalog = CachedRead(600, 1, _catalog)
read_lessons = CachedRead(300, 64, _lessons)


async def search_courses(client, input_, refresh=False):
    account, catalog = await read_catalog(client, ENTRY, refresh)
    semester, level, query = query_parameters(input_, catalog)
    result = await read_lessons(client, f"{ENTRY}/semester/{semester}/search/{account}?{query}", refresh)
    return {"semester": semester, "level": level, "options": catalog, **result}
