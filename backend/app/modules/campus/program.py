import math
import re

import pyjson5

from .cache import CachedRead
from .connection import CampusError

STATES = {"PASSED", "FAILED", "TAKING", "UNREPAIRED"}
PLACEMENTS = (
    ("100000010080", "通识课程", "通识类核心课程"),
    ("1000307110070", "素质课程", "综合素质类"),
)


def _progress(item):
    details, required = item.get("completionSummary") or {}, item.get("requireInfo") or {}
    progress = {
        "earned": details.get("passedCredits"),
        "required": required.get("credits"),
        "taking": details.get("takingCredits"),
    }
    if not all(
        isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
        for value in progress.values()
    ):
        raise CampusError("培养方案学分字段不完整，请查看教务原页。")
    return progress


def _course(row, terms):
    state = (row.get("finalResultType") or {}).get("$name")
    if state not in STATES:
        raise CampusError("未识别教务课程的最终检查状态。")
    return {
        "code": row["code"],
        "name": row["nameZh"],
        "credits": row["credits"],
        "required": row["compulsory"],
        "terms": [terms.get(term["$name"]) or term["$name"] for term in row["terms"]],
        "state": state,
    }


def _module(row, terms):
    return {
        "name": row["nameZh"],
        **_progress(row),
        "passed": row["finalResultType"]["$name"] == "PASSED",
        "courses": [_course(course, terms) for course in row["courseList"]],
        "children": [_module(child, terms) for child in row["children"]],
    }


def _add_outside(plan, outside, terms):
    planned: set[str] = set()
    paths: list[list[dict]] = []

    def index(module, parents):
        path = [*parents, module]
        paths.append(path)
        planned.update(course["code"] for course in module["courses"])
        for child in module["children"]:
            index(child, path)

    for module in plan["modules"]:
        index(module, [])
    for code, root, target in PLACEMENTS:
        row = next((item for item in outside if item["code"] == code), None)
        path = next(
            (item for item in paths if item[0]["name"] == root and item[-1]["name"] == target), None
        )
        if row and path and code not in planned:
            course = _course(row, terms)
            path[-1]["courses"].append({**course, "outsidePlan": True})
            if course["state"] == "PASSED":
                for item in [plan, *path]:
                    item["outsideEarned"] = item.get("outsideEarned", 0) + course["credits"]


def parse_program(html):
    raw = re.search(r"^\s*var model\s*=\s*(\{.*\});?\s*$", html, re.MULTILINE)
    if not raw:
        raise CampusError("未找到当前学生的培养方案完成情况。")
    mapping = re.search(r"^\s*termMap:\s*(\{[^}]*\})", html, re.MULTILINE)
    try:
        model = pyjson5.decode(raw[1])
        terms = pyjson5.decode(mapping[1]) if mapping else {}
    except pyjson5.Json5DecoderException:
        raise CampusError("培养方案格式异常，请查看教务原页。") from None
    if not isinstance(model, dict) or not isinstance(model.get("moduleList"), list):
        raise CampusError("未找到培养方案模块。")
    plan = {**_progress(model), "modules": [_module(item, terms) for item in model["moduleList"]]}
    if model.get("outerCourseList"):
        _add_outside(plan, model["outerCourseList"], terms)
    return plan


async def _load(client, path):
    response, _ = await client.get(path)
    return parse_program(response.text)


read_program = CachedRead(300, 1, _load)
