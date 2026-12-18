import re

from app.modules.notices.bm25 import normalize

from .dates import DAY, HOUR, beijing, local_time
from .facts import schedule

COHORTS = re.compile(
    r"(不含|不包括|除去|除)?((?:19|20)\d{2})(?:级?[-~–—至到]((?:19|20)\d{2})级"
    r"|级(及以后|及以前|及之后|及之前)?|(?=[、,和及](?:19|20)\d{2}))(除外)?"
)


def valid_school(profile, now):
    term = profile["term"]
    return (
        profile["synced"]
        and 0 < profile["updated"]
        and now - profile["updated"] < DAY
        and (not term or term["start"] <= beijing(now) <= term["end"])
    )


def intervals(facts):
    _, events, _ = schedule(facts)
    return [
        (item["at"], item["end"]) for item in events if item["precision"] == "minute" and item.get("end")
    ]


def _cohort(audience, year, attendance):
    if attendance or re.search(r"全年级|所有年级|各年级", audience):
        return []
    criteria = COHORTS.findall(normalize(audience))
    if not criteria:
        return []
    if not year:
        return [(None, "入学年份")]
    year = int(year)
    matches = []
    for excluded, lower, upper, direction, exception in criteria:
        start = int(lower)
        if upper:
            allowed = start <= year <= int(upper)
        elif direction.endswith("后"):
            allowed = year >= start
        elif direction.endswith("前"):
            allowed = year <= start
        else:
            allowed = year == start
        matches.append((bool(excluded or exception), allowed))
    inclusions = [ok for denied, ok in matches if not denied]
    rejected = any(denied and ok for denied, ok in matches)
    return [((not inclusions or any(inclusions)) and not rejected, "入学年份")]


def _audience(profile, facts, attendance):
    audience = " ".join(facts["audience"])
    result = _cohort(audience, profile["year"], attendance)
    levels = re.findall(r"本科|硕士(?:研究生)?|博士(?:研究生)?|研究生", audience)
    level = re.sub(r"^(本科|硕士|博士)生$", r"\1", profile["level"])
    if levels:
        distinct_graduate = "研究生" not in levels and any(
            re.search(r"硕士|博士", item) for item in levels
        )
        check = (
            None
            if not level or level == "研究生" and distinct_graduate
            else any(
                item.startswith(level) or item == "研究生" and level in ("硕士", "博士")
                for item in levels
            )
        )
        result.append((check, "培养层次"))
    majors = [
        s for s in facts["audience"] if "专业" in s and not re.search(r"不限专业|所有专业|各专业", s)
    ]
    if majors:
        major = normalize(profile["major"])
        result.append((any(major in normalize(value) for value in majors) if major else None, "专业"))
    campuses = re.findall(r"开发区校区|主校区|盘锦校区|凌水校区", audience)
    if campuses:
        result.append((profile["campus"] in campuses if profile["campus"] else None, "校区"))
    return audience, result


def _courses(term, events, audience, courses, attendance):
    classes = re.findall(r"(?:教学班|班号)\s*[:：]?\s*([a-zA-Z0-9_-]+)", audience)
    teachers = re.findall(r"(?:教师|老师)\s*[:：]\s*([\u4e00-\u9fa5]{2,4})", audience)
    weeks = {int(value) for value in re.findall(r"第\s*(\d+)\s*周", audience)}
    target = not attendance and bool(courses or classes or teachers)
    matched: set[int] = set()
    if not target:
        return False, [], matched
    if (
        term is None
        or not term["courses"]
        or any(not term["start"] <= beijing(t["at"]) <= term["end"] for t in events)
    ):
        return True, [(None, "课程")], matched
    names = [name for name in courses if re.search(r"\d", name)] or courses
    requested = {normalize(name) for name in names}
    for i, course in enumerate(term["courses"]):
        identifiers = {normalize(course.get(key, "")) for key in ("code", "name", "classCode")}
        if requested and not (identifiers & requested):
            continue
        if classes and course.get("classCode") not in classes:
            continue
        if teachers and all(teacher not in course["teachers"] for teacher in teachers):
            continue
        if (
            weeks
            and course["published"]
            and not any(s["courseIndex"] == i and s["week"] in weeks for s in term["sessions"])
        ):
            continue
        matched.add(i)
    return True, [(bool(matched), "课程")], matched


def assess_impact(profile, facts, now, explicit, attending, calendar):
    term = profile["term"] if valid_school(profile, now) else None
    deadlines, events, _ = schedule(facts)
    value = facts["topic"] + " " + " ".join(a["text"] for a in facts["actions"])
    attendance = bool(
        re.search(r"形策|形势与政策", value)
        and re.search(r"听课|上课|授课", value)
        and not re.search(r"选课|考勤|学分", value)
    )
    audience, checks = _audience(profile, facts, attendance)
    school, courses, matched = _courses(term, events, audience, facts["courses"], attendance)
    checks.extend(courses)
    if re.search(r"未(?:使用|享受|参加)过|仅限.{0,10}首次|尚未享受", audience):
        checks.append((None, "既往使用情况"))
    codes = ["全年级适用"] if attendance or re.search(r"全年级|所有年级|各年级", audience) else []
    codes.extend(
        label + ("待核实" if check is None else "匹配" if check else "不符") for check, label in checks
    )
    missing = any(check is None for check, _ in checks)
    rejected = any(check is False for check, _ in checks)
    if term and any(
        not term["courses"][i]["published"] and term["courses"][i]["needsSchedule"] for i in matched
    ):
        missing = True
        codes.append("排课未发布")
    personal = attending or bool(matched) or "入学年份匹配" in codes or "专业匹配" in codes
    if attending:
        codes.append("已确认参加")
    required = personal and re.search(r"务必|必须|须在|须于|应当|全体.{0,12}须|重新提交|重新报名", value)
    slots, busy = intervals(facts), list(calendar)
    if term and (slots or deadlines):
        school = True
        for session in term["sessions"]:
            i = session["courseIndex"]
            course = term["courses"][i]
            if not course["published"] or not course["needsSchedule"] or course["exempt"]:
                continue
            start, end = (local_time(session["date"], session[key]) for key in ("start", "end"))
            if end > now and not (i in matched and re.search(r"调课|停课", value)):
                busy.append((start, end))
        if slots and any(
            not c["exempt"] and c["needsSchedule"] and not c["published"] for c in term["courses"]
        ):
            codes.append("部分排课未发布")
    if (
        slots
        and profile["synced"]
        and (not term or any(not term["start"] <= beijing(s) <= term["end"] for s, _ in slots))
    ):
        missing = school = True
        codes.append("课表待更新")
    conflict = any(
        end > now and any(start < b_end and b_start < end for b_start, b_end in busy)
        for start, end in slots
    )
    if conflict:
        codes.append("与课程或已确认日程冲突")
    next_deadline = next((value for value in deadlines if value > now), None)
    advance = None
    if next_deadline:
        near = [
            start for start, end in busy if start <= next_deadline + HOUR and end >= next_deadline - HOUR
        ]
        if near:
            codes.append("截止时间临近日程")
            advance = max(now, min(near) - HOUR)
    if required:
        codes.append("原文明确要求办理")
    eligibility = "不满足" if rejected else "信息不足" if missing else "满足"
    level = (
        "无关"
        if rejected
        else "不确定"
        if missing
        else "必办"
        if required or conflict and (personal or explicit)
        else "相关"
        if explicit or personal
        else "仅建议"
    )
    return {
        "eligibility": eligibility,
        "level": level,
        "codes": codes,
        "school": school,
        "profileVersion": profile["revision"],
        "advance": advance,
    }
