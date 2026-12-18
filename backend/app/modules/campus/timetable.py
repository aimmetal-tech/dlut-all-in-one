import asyncio
import json
import re
from datetime import date
from urllib.parse import urlencode

import pyjson5
from bs4 import BeautifulSoup

from .cache import CachedRead
from .connection import CampusError, _json

ENTRY = "/student/for-std/course-table"
CALENDAR = re.compile(
    r"\bvar\s+semesters\s*=\s*JSON\.parse\(\s*('(?:\\.|[^'\\])*'|\"(?:\\.|[^\"\\])*\")\s*\)"
)


def options(control):
    if control is None:
        return [], ""
    values = [
        {"value": str(node.get("value", "")), "label": node.get_text().strip()}
        for node in control.select("option")
    ]
    selected = control.select_one("option[selected]") or control.select_one("option")
    current = str(selected.get("value", selected.get_text().strip())) if selected else ""
    return values, current


async def _entry(client, path):
    response, _ = await client.get(path)
    html = response.text
    soup = BeautifulSoup(html, "lxml")
    semesters, current = options(soup.select_one('select[name="allSemesters"]'))
    semesters = [item for item in semesters if re.fullmatch(r"[0-9]+", item["value"])]
    biz_type = re.search(r"\bvar\s+bizTypeId\s*=\s*(\d+)\s*;", html)
    people = set(re.findall(r"\bdata\[['\"]stdPersonId['\"]\]\s*=\s*(\d+)\s*;", html))
    calendar = CALENDAR.search(html)
    if (
        not biz_type
        or not calendar
        or len(people) != 1
        or not any(item["value"] == current for item in semesters)
    ):
        raise CampusError("未能识别当前学生的课表入口。")
    try:
        terms = json.loads(pyjson5.decode(calendar[1], maxdepth=0))
        person = int(next(iter(people)))
    except (TypeError, ValueError, pyjson5.Json5DecoderException):
        raise CampusError("教务返回的课表参数异常。") from None
    if (
        not isinstance(terms, list)
        or not all(isinstance(term, dict) for term in terms)
        or person >= 2**53
    ):
        raise CampusError("教务返回的课表参数异常。")
    return person, biz_type[1], terms, semesters, current


def _clock(value):
    if type(value) is not int or not 0 <= value < 2400 or value % 100 >= 60:
        raise CampusError("教务返回了无效的上课时间。")
    return f"{value // 100:02d}:{value % 100:02d}"


def _periods(units):
    if not isinstance(units, list) or not units:
        raise CampusError("未获取到教务作息表。")
    return sorted(
        (
            {
                "index": unit["indexNo"],
                "start": _clock(unit["startTime"]),
                "end": _clock(unit["endTime"]),
            }
            for unit in units
        ),
        key=lambda value: value["index"],
    )


def timetable_data(data, detail):
    if not isinstance(detail, dict) or not all(
        isinstance(detail.get(key), list) for key in ("lessonList", "scheduleList")
    ):
        raise CampusError("未获取到完整的排课信息。")
    teachers = {
        row["id"]: [teacher["name"] for teacher in row["teacherAssignmentList"] if teacher.get("name")]
        for row in detail["lessonList"]
    }
    courses: list[dict] = []
    indices = {}
    for row in data["lessons"]:
        course, lid = row.get("course") or {}, row["id"]
        flag = data["lessonId2Flag"].get(str(lid))
        if not course.get("nameZh") or not row.get("code") or not flag:
            raise CampusError("教务返回的教学班信息不完整。")
        indices[lid] = len(courses)
        courses.append(
            {
                "name": course["nameZh"],
                "code": course["code"],
                "classCode": row["code"],
                "credits": course["credits"],
                "teachers": teachers.get(lid, []),
                "published": flag == "publish",
                "exempt": lid in data["notAttendLessonIds"],
                "needsSchedule": flag != "dontNeedSchedule",
            }
        )
    unique: dict[tuple, dict] = {}
    for row in detail["scheduleList"]:
        index = indices.get(row["lessonId"])
        if index is None or not courses[index]["published"]:
            continue
        day, week, start, end = (
            row["date"],
            row["weekIndex"],
            _clock(row["startTime"]),
            _clock(row["endTime"]),
        )
        try:
            if (
                date.fromisoformat(day).isoformat() != day
                or week not in data["weekIndices"]
                or start >= end
            ):
                raise ValueError
        except (TypeError, ValueError):
            raise CampusError("教务返回的排课日期或时间异常。") from None
        room = row.get("room") or {}
        building = room.get("building") or {}
        names = (
            (building.get("campus") or {}).get("nameZh"),
            building.get("nameZh"),
            room.get("nameZh"),
        )
        location = (row.get("customPlace") or "").strip() or " ".join(name for name in names if name)
        teacher = (row.get("personName") or "").strip()
        item = unique.setdefault(
            (index, day, start, end, location),
            {
                "courseIndex": index,
                "date": day,
                "week": week,
                "start": start,
                "end": end,
                "location": location,
                "teachers": [],
            },
        )
        if teacher and teacher not in item["teachers"]:
            item["teachers"].append(teacher)
    return {
        "courses": courses,
        "sessions": sorted(unique.values(), key=lambda row: (row["date"], row["start"])),
    }


async def _semester(client, semester):
    person, biz_type, *_ = await read_entry(client, ENTRY)
    query = urlencode({"bizTypeId": biz_type, "semesterId": semester})
    response, _ = await client.get(ENTRY + "/get-data?" + query, True)
    data = _json(response)
    if not all(
        isinstance(data.get(key), list) for key in ("lessons", "lessonIds", "weekIndices")
    ) or not all(type(week) is int and 0 < week < 2**53 for week in data["weekIndices"]):
        raise CampusError("教务未返回有效的学期课表。")
    weeks = data["weekIndices"]
    base = {
        "weeks": weeks,
        "currentWeek": data.get("currentWeek") if data.get("currentWeek") in weeks else None,
    }
    if not data["lessonIds"] and not data["lessons"]:
        return {**base, "periods": [], "courses": [], "sessions": []}
    layout, detail = await asyncio.gather(
        client.query_schedule("timetable-layout", {"timeTableLayoutId": data["timeTableLayoutId"]}),
        client.query_schedule(
            "datum",
            {
                "lessonIds": data["lessonIds"],
                "studentId": None,
                "stdPersonId": person,
                "weekIndex": None,
            },
        ),
    )
    return {
        **base,
        "periods": _periods((layout or {}).get("courseUnitList")),
        **timetable_data(data, detail),
    }


read_entry = CachedRead(600, 1, _entry)
read_semester = CachedRead(300, 4, _semester)


async def get_timetable(client, query=None, refresh=False):
    _, _, terms, semesters, current = await read_entry(client, ENTRY, refresh)
    semester = (query or {}).get("semester") or current
    if not any(item["value"] == semester for item in semesters):
        raise CampusError("学期无效，请重新选择。", 400)
    term = next((term for term in terms if str(term.get("id")) == semester), None)
    if not term or not term.get("startDate") or not term.get("endDate"):
        raise CampusError("教务未提供该学期的起止日期。")
    return {
        "semester": semester,
        "currentSemester": current,
        "semesters": semesters,
        "startDate": term["startDate"],
        "endDate": term["endDate"],
        **await read_semester(client, semester, refresh),
    }
