import re
from dataclasses import dataclass
from datetime import date, datetime, timedelta

from .calendar import BEIJING, academic_calendar, relative_week

SCHEDULE = re.compile(
    r"课表|课程表|我的课|课程安排|选了.*课|上课|下课|早八|空闲|有空|没空|撞课|冲突|"
    r"课在哪|课几点|课什么时候|课的老师|在哪个教室|几点上|在哪里上"
)
CLASS_TIME = re.compile(
    r"(?:有|没|上|[上下这]一?[节门堂]|第[一二三四五六七八九十0-9]+节|[今明后昨]天|周[一二三四五六日天])[^，。？]{0,8}课"
)
PUBLIC = re.compile(
    r"通知|公告|附件|报名|考试|政策|活动|讲座|比赛|竞赛|调课|停课|放假|选课|退课|补选|申请|资格|截止"
)


@dataclass(frozen=True)
class StudentRequest:
    personal: bool
    profile: bool
    timetable: bool
    name: bool
    number: bool
    grade: bool


def student_request(question: str, previous: str | None, topic: str | None, cited: bool):
    overview = bool(re.search(r"个人信息|个人资料|学生信息|学生档案|我的信息|我的资料", question))
    name = overview or bool(
        re.search(r"我是谁|我叫(?:什么|啥)|我姓什么|姓名|我的?名字|怎么称呼我", question)
    )
    number = overview or "学号" in question
    grade = bool(re.search(r"(?:哪一?|几|什么|啥)级|我.*年级|大几|入学|哪年入校|第几学年", question))
    identity = name or number or grade
    notice = bool(topic or PUBLIC.search(question) or (cited and not identity))
    conflict = bool(re.search(r"撞课|冲突|我有空|我有课|我没课|我能抽出", question))
    if notice:
        timetable = conflict or bool(re.search(r"我的课表|我的课[程有冲]|本人课表|和课表", question))
    else:
        timetable = bool(
            SCHEDULE.search(question)
            or CLASS_TIME.search(question)
            or (previous and not identity and (SCHEDULE.search(previous) or CLASS_TIME.search(previous)))
        )
    personal = not notice and (identity or timetable)
    profile = (
        identity
        if personal
        else notice
        and bool(
            re.search(
                r"我能|我可|我该|我需|我符合|我是否|我们|我的年级|本年级|适合我|适用于我|我这个年级",
                question,
            )
            or (not conflict and re.search(r"[跟与和对]我|我呢|我有资格|本人", question))
        )
    )
    if profile or timetable:
        return StudentRequest(personal, profile, timetable, name, number, grade or overview)
    return None


def enrollment_year(student_number: str) -> str | None:
    year = re.match(r"(?:19|20)[0-9]{2}", student_number)
    return year[0] if year else None


def profile_answer(request: StudentRequest, profile: dict, question: str, now: datetime) -> str:
    facts = []
    if request.name:
        facts.append("姓名为" + profile["name"])
    if request.number:
        facts.append("学号为" + profile["studentNumber"])
    if request.grade:
        year = enrollment_year(profile["studentNumber"])
        facts.append(f"{year} 年入学（{year} 级）" if year else "无法从学号确认入学年份")
        term = academic_calendar(now).current
        if term and year and re.search(r"大几|第几学年", question):
            elapsed = int(term.name[:4]) - int(year) + 1
            if elapsed > 0:
                facts.append(f"按入学年份推算，当前是第 {elapsed} 学年")
    return "教务档案显示，" + "，".join(facts) + "。" if facts else ""


def schedule_context(
    table: dict,
    question: str,
    now: datetime,
    interval: tuple[str | None, str | None] | None = None,
) -> dict:
    today = now.astimezone(BEIJING).date()
    days = ("前天", "昨天", "今天", "明天", "后天")
    dates = [
        (today + timedelta(days=i - 2)).isoformat() for i, word in enumerate(days) if word in question
    ]
    week = relative_week(question, now)
    span = interval or ((week.start.isoformat(), week.end.isoformat()) if week else None)
    weeks = [int(i) for i in re.findall(r"第\s*([0-9]+)\s*周", question)]
    limited = bool(dates or span or weeks)

    def in_span(day):
        return bool(span and (span[0] is None or span[0] <= day) and (span[1] is None or day <= span[1]))

    classes: dict[int, dict[str, list[str]]] = {}
    for item in table["sessions"]:
        day = item["date"]
        if not (
            in_span(day)
            if interval
            else not limited or day in dates or in_span(day) or item["week"] in weeks
        ):
            continue
        time = f"{item['start']}–{item['end']}"
        time = " ".join(filter(None, [time, item["location"], "、".join(item["teachers"])]))
        weekday = "一二三四五六日"[date.fromisoformat(day).weekday()]
        classes.setdefault(item["courseIndex"], {}).setdefault(time, []).append(
            f"{day} 第{item['week']}周 周{weekday}"
        )
    courses = []
    for index, course in enumerate(table["courses"]):
        status = ""
        if not course["needsSchedule"]:
            status = "无需排课"
        elif not course["published"]:
            status = "排课未发布"
        elif course["exempt"]:
            status = "免听"
        slots = classes.get(index, {})
        if slots or not limited or status == "排课未发布":
            courses.append(
                {
                    **{key: course[key] for key in ("name", "code", "teachers", "credits")},
                    "status": status,
                    "classes": slots,
                }
            )
    return {
        "semester": next(
            (s["label"] for s in table["semesters"] if s["value"] == table["semester"]),
            table["semester"],
        ),
        "start": table["startDate"],
        "end": table["endDate"],
        "dates": dates,
        "range": {"start": span[0], "end": span[1]} if span else None,
        "weeks": weeks,
        "periods": table["periods"],
        "courses": courses,
    }
