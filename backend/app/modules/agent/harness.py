import re
import unicodedata
from dataclasses import asdict, dataclass
from datetime import datetime

from .calendar import Calendar, TermScope, notice_scope, relative_week, semester_label
from .student import StudentRequest, student_request

TOPICS = (
    ("CCF CSP 认证", r"\bcsp\b|ccfcsp"),
    ("英语四、六级考试", r"四[、和]?六级|四级|六级|\bcet[46]?\b"),
    ("形势与政策", r"形策|形势[与和]?政策"),
    ("考试周", r"考试周"),
    ("选课", r"选课|补退选|退选|退课|补选|预选|正选|捡漏|课退掉|选的人太多"),
    ("本科考试安排", r"本科生?考试|第\s*[0-9]+\s*周.*考试"),
    ("补缓考", r"补缓考|补考|缓考"),
    ("考试安排", r"[上本这下]周.*考试"),
)
INTENTS = (
    ("查看附件", r"附件|下载"),
    ("查询截止时间", r"截止|结束|最晚|哪天前|几点前"),
    ("查询开始时间", r"开始|什么时候开"),
    ("查询地点", r"地点|哪里|哪儿|在哪|哪个教室"),
    ("查询时间", r"哪天|几号|时间|什么时候|啥时候"),
)
FOLLOW = re.compile(
    r"^(那|再问|这个|这[几两一]|刚才|上面|它|还有|如果|改成|我是说|不是|换成)|呢[?？]?$|第[一二三四五0-9]+[条篇个份]"
)
RESET = re.compile(r"换个?话题|另外一件|重新问|改问")
PERSONAL_FOLLOW = re.compile(
    r"^那?(?:[和跟与对]我|适合我|适用于我|我能参加|我可以参加|我符合|我呢|会撞课|有冲突|这[条场次])"
)
ORDINALS = "一二三四五六七八九十"
ATTENDANCE = "所有年级的同学都可以去上《形势与政策》（形策）课。"


def _fields(question: str, calendar: Calendar):
    question = re.sub(r"^.*(?:改成|换成|我是说|不是.+?[,， ]+是)", "", question)
    ug, grad = "本科" in question, bool(re.search(r"研究生|硕士|博士", question))
    scope = notice_scope(question, calendar)
    return scope, {
        "topic": next(
            (
                label
                for label, pattern in TOPICS
                if re.search(pattern, question, re.IGNORECASE | re.ASCII)
            ),
            None,
        ),
        "intent": next((label for label, pattern in INTENTS if re.search(pattern, question)), None),
        "audience": None if ug == grad else "本科生" if ug else "研究生",
        "semester": scope.name if scope and scope.strict else None,
    }


def _ordinal(question: str, pattern: str) -> int | None:
    match = re.search(pattern, question)
    if match is None:
        return None
    value = match[1]
    return int(value) if value.isascii() and value.isdecimal() else 1 + ORDINALS.find(value) or None


@dataclass(frozen=True)
class WeeklyExam:
    start: str
    end: str
    label: str


@dataclass
class Harness:
    question: str
    data: dict
    scope: TermScope | None
    reference: dict | None
    student: StudentRequest | None
    weekly_exam: WeeklyExam | None
    week_term: str | None
    attendance: str | None

    def query(self, terms: list[str], gaps: list[str]) -> str:
        data = self.data
        topic = data["topic"] or "、".join(terms[:3])
        reference = self.reference or {}
        references = data["references"]
        files = reference.get("files", [])
        file = data["file"]
        values = [
            self.question,
            topic and "事项：" + topic,
            data["intent"] and "查询目标：" + data["intent"],
            data.get("semesterName"),
            data["audience"],
            data["previous"] and data["campus"],
            data["period"],
            self.week_term,
            reference.get("title")
            or (not data["topic"] and len(references) == 1 and references[0]["title"]),
            files[file - 1] if file and file <= len(files) else None,
            (not data["topic"] or data["origins"].get("topic") == "history") and data["previous"],
        ]
        extra = [t for t in terms if t != self.week_term and t not in self.question and t not in topic]
        if gaps or data["topic"] and extra:
            values.append("、".join(extra))
        return "\n".join(value for value in values if value)


def build_harness(
    question: str, history: list[dict], calendar: Calendar, now: datetime, pinned: dict | None = None
):
    scope, explicit = _fields(question, calendar)
    context = dict(explicit)
    origins = {key: "question" for key in explicit if explicit[key]}
    previous = None
    references: list[dict] = []
    number = _ordinal(question, rf"第\s*([{ORDINALS}0-9]+)\s*[条篇]")
    file = _ordinal(question, rf"第([{ORDINALS}0-9]+)[个份]?附件")
    payment = bool(
        re.search(r"学院帮忙|统一缴费|个人缴费|自己付", question)
        and history
        and re.search("CSP", history[-1]["question"], re.IGNORECASE)
    )
    personal_follow = PERSONAL_FOLLOW.search(question)
    if not RESET.search(question) and (
        pinned or number or FOLLOW.search(question.strip()) or file or payment or personal_follow
    ):
        for prior in reversed(history[-6:]):
            _, known = _fields(prior["question"], calendar)
            relevant = [
                ref for ref in prior.get("references", []) if not number or ref["number"] == number
            ]
            _, cited = _fields(relevant[0]["title"] if len(relevant) == 1 else "", calendar)
            prior_topic = known["topic"] or cited["topic"]
            if explicit["topic"] and prior_topic and explicit["topic"] != prior_topic and not number:
                break
            if previous is None:
                previous = prior["question"]
                references = [ref for ref in relevant if not file or number or len(ref["files"]) >= file]
            for field, current in context.items():
                if current or field == "audience" and re.search(r"本科.*研究生|研究生.*本科", question):
                    continue
                value = known[field] or (cited[field] if field != "intent" else None)
                if value:
                    context[field] = value
                    origins[field] = "history" if known[field] else "citation"
            if RESET.search(prior["question"]) or not FOLLOW.search(prior["question"]):
                break
    if "辅修" in question and context["topic"] == "选课":
        context["topic"] = "辅修选课"
        origins["topic"] = "question"
    week_number = re.search(r"第\s*[0-9]+\s*周", question)
    relative = None if week_number else relative_week(question, now)
    period = f"{relative.start}至{relative.end}" if relative else week_number[0] if week_number else None
    week = relative.number if relative and explicit["semester"] in (None, relative.semester) else None
    week_term = f"第{week}周" if week else None
    if relative and not explicit["semester"]:
        context["semester"] = relative.semester
        origins.pop("semester", None)
        if relative.semester:
            origins["semester"] = "calendar"
    if week:
        origins["week"] = "calendar"
    identifiers = re.findall(
        r"[A-Za-z]{2,}[-_]?[0-9]+[A-Za-z0-9]*|第[0-9]+次|第[0-9]+周|"
        r"[0-9]{4}[-./年][0-9]{1,2}[-./月][0-9]{1,2}日?|\b(?:CSP|CET)\b",
        unicodedata.normalize("NFKC", question),
        re.IGNORECASE | re.ASCII,
    )
    if pinned:
        references = [pinned]
    student = student_request(
        question, previous, explicit["topic"], bool(references or context["topic"])
    )
    related = student and not student.personal and not explicit["topic"] and personal_follow
    reference = pinned or (
        references[0] if (number or file or related) and len(references) == 1 else None
    )
    campus = re.search(r"开发区校区|主校区|盘锦校区", question)
    for value, field, cause in (
        (period, "period", "question" if week_number else "calendar"),
        (identifiers, "identifiers", "question"),
        (references, "references", "citation"),
    ):
        if value:
            origins[field] = cause
    origins["campus"] = "question" if campus else "service"
    semester = semester_label(context["semester"]) if context["semester"] else None
    data = {
        **context,
        "semester": asdict(semester) if semester else None,
        "semesterName": context["semester"],
        "campus": campus[0] if campus else "开发区校区",
        "followUp": bool(previous),
        "previous": previous,
        "references": references,
        "file": file,
        "number": number,
        "period": period,
        "week": week,
        "identifiers": identifiers,
        "origins": origins,
    }
    if not explicit["semester"] and context["semester"] and (relative or scope):
        scope = TermScope(context["semester"], bool(relative))
    weekly = None
    if relative and week_term and (context["topic"] or "").endswith("考试安排"):
        weekly = WeeklyExam(relative.start.isoformat(), relative.end.isoformat(), week_term)
    attendance = ATTENDANCE if context["topic"] == "形势与政策" else None
    return Harness(question, data, scope, reference, student, weekly, week_term, attendance)
