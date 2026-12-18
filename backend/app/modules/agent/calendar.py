"""Academic dates from https://www.dlut.edu.cn/ggfw/xqxl.htm."""

import re
import unicodedata
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone

BEIJING = timezone(timedelta(hours=8))


@dataclass(frozen=True)
class Term:
    name: str
    start: date
    end: date
    until: date
    exam: date | None = None
    vacation: str = ""

    def week(self, day: date) -> int:
        return (day - self.start).days // 7 + 1

    def dates(self) -> str:
        summary = f"{self.start}至{self.end}"
        if self.exam:
            return summary + f"，集中考试周为第{self.week(self.exam)}周（{self.exam}至{self.end}）"
        return summary + "，小学期随堂考试"


TERMS = (
    Term(
        "2026-2027学年第一学期（2026年秋季）",
        date(2026, 8, 31),
        date(2027, 1, 10),
        date(2027, 2, 21),
        date(2027, 1, 4),
        "寒假",
    ),
    Term(
        "2026-2027学年第二学期（2027年春季）",
        date(2027, 2, 22),
        date(2027, 6, 20),
        date(2027, 6, 20),
        date(2027, 6, 14),
    ),
    Term(
        "2026-2027学年第三学期（2027年夏季小学期）",
        date(2027, 6, 21),
        date(2027, 7, 18),
        date(2027, 8, 29),
        vacation="暑假",
    ),
)


@dataclass(frozen=True)
class Week:
    start: date
    end: date
    semester: str | None
    number: int | None


def relative_week(question: str, now: datetime) -> Week | None:
    offsets = {{"上": -7, "下": 7}.get(word, 0) for word in re.findall(r"(上|下|本|这)周", question)}
    if len(offsets) != 1:
        return None
    today = now.astimezone(BEIJING).date()
    start = today + timedelta(days=offsets.pop() - today.weekday())
    end = start + timedelta(days=6)
    term = next((t for t in TERMS if t.start <= start and end <= t.end), None)
    return Week(start, end, term.name if term else None, term.week(start) if term else None)


@dataclass(frozen=True)
class Calendar:
    prompt: str
    current: Term | None = None
    next: Term | None = None
    next_name: str | None = None


def academic_calendar(now: datetime) -> Calendar:
    time = now.astimezone(BEIJING)
    today = time.date()
    clock = f"北京时间 {time:%Y-%m-%d %H:%M:%S}。"
    for i, term in enumerate(TERMS):
        if not term.start <= today <= term.until:
            continue
        following = TERMS[i + 1] if i + 1 < len(TERMS) else None
        next_name = following.name if following else "2027-2028学年第一学期（2027年秋季）"
        if today > term.end:
            period = f"当前为{term.vacation}，至{term.until}，刚结束的是{term.name}。"
        else:
            exam = "（考试周）" if term.exam and today >= term.exam else ""
            period = f"当前是{term.name}，第{term.week(today)}周{exam}。"
        next_dates = f"教学及考试时间为{following.dates()}" if following else "具体起止日期待新校历确认"
        return Calendar(
            "\n".join(
                (
                    clock,
                    "大连理工大学校历：" + period,
                    f"{term.name}的教学及考试时间为{term.dates()}。",
                    f"下学期指{next_name}，{next_dates}。",
                )
            ),
            term,
            following,
            next_name,
        )
    return Calendar(clock + "现有校历未覆盖今天，不能按往期公告推断当前学期或开学日期。")


def _normalize(text: str) -> str:
    return "".join(unicodedata.normalize("NFKC", text).split()).translate(str.maketrans("—–~", "---"))


def matches_term(title: str, term: str) -> bool:
    labels = re.findall(
        r"(\d{4}-\d{4}学年)(第[一二三]学期|[春夏秋]季)?|(\d{4}年[春夏秋]季)", _normalize(title)
    )
    return not labels or any(
        season in term if season else year in term and (not semester or semester in term)
        for year, semester, season in labels
    )


@dataclass(frozen=True)
class Semester:
    academic_year: str
    name: str
    number: int | None = None
    season: str | None = None


def semester_label(text: str) -> Semester | None:
    found = re.search(
        r"(\d{4})-(\d{4})学年(?:第([一二三])学期|([春秋夏])季)?"
        r"|(\d{4})年(?:的?(?:开发区|盘锦|主|凌水)校区)?的?([春秋夏])季",
        _normalize(text),
    )
    if found is None:
        return None
    first, second, number, label, year, season = found.groups()
    part = "一二三".index(number) if number else "秋春夏".find(label or season or " ")
    start = int(first) if first else int(year) - int(part != 0)
    academic_year = f"{first}-{second}" if first else f"{start}-{start + 1}"
    if part < 0:
        return Semester(academic_year, academic_year + "学年")
    season_name = "秋春夏"[part] + "季"
    name = f"{academic_year}学年第{'一二三'[part]}学期（{start + int(part != 0)}年{season_name}）"
    return Semester(academic_year, name, part + 1, season_name)


@dataclass(frozen=True)
class TermScope:
    name: str
    strict: bool

    def matches(self, title: str) -> bool:
        scoped = semester_label(self.name)
        if scoped and scoped.number is None:
            actual = semester_label(title)
            return not actual or scoped.academic_year == actual.academic_year
        return matches_term(title, self.name)


def notice_scope(question: str, calendar: Calendar) -> TermScope | None:
    current = bool(re.search(r"(?:本|这一?个?)学期", question))
    following = bool(re.search(r"下一?个?学期", question))
    if (
        current
        and following
        or re.search(r"往年|往期|以往|历年|去年|前年|历史|参考|对比|比较|上一?个?学期|上学年", question)
    ):
        return None
    explicit = semester_label(question)
    if explicit:
        return TermScope(explicit.name, True)
    name = calendar.next_name if following else calendar.current.name if calendar.current else None
    return TermScope(name, current or following) if name else None
