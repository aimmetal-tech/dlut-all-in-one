from typing import Literal, NotRequired, TypedDict


class Network(TypedDict):
    webvpn: bool


class StudentProfile(TypedDict):
    name: str
    studentNumber: str


class Choice(TypedDict):
    value: str
    label: str


class Catalog(TypedDict):
    current: str
    defaultLevel: str
    semester: list[Choice]
    campus: list[Choice]
    level: list[Choice]
    department: list[Choice]
    type: list[Choice]
    nature: list[Choice]
    weekday: list[Choice]
    period: list[Choice]
    language: list[Choice]
    exam: list[Choice]
    grade: list[Choice]


class Meeting(TypedDict):
    text: str
    weeks: NotRequired[str]
    weekday: NotRequired[str]
    periods: NotRequired[str]
    location: NotRequired[str]


class Offering(TypedDict):
    id: int
    courseCode: str
    courseName: str
    classCode: str
    className: str
    teachers: list[str]
    department: str
    credits: float
    campus: str
    type: str
    nature: str
    hours: float
    language: str
    exam: str
    meetings: list[Meeting]


class CoursePage(TypedDict):
    options: Catalog
    semester: str
    level: str
    total: int
    page: int
    pages: int
    pageSize: int
    offerings: list[Offering]


class PlanCourse(TypedDict):
    code: str
    name: str
    credits: float
    required: bool
    terms: list[str]
    state: Literal["PASSED", "FAILED", "TAKING", "UNREPAIRED"]
    outsidePlan: NotRequired[bool]


class Progress(TypedDict):
    earned: float
    outsideEarned: NotRequired[float]
    required: float
    taking: float
    credited: NotRequired[float]
    percent: NotRequired[float]


class Module(Progress):
    name: str
    passed: bool
    courses: list[PlanCourse]
    children: list["Module"]


class Program(Progress):
    modules: list[Module]


class TimetableCourse(TypedDict):
    name: str
    code: str
    classCode: str
    credits: float
    teachers: list[str]
    published: bool
    exempt: bool
    needsSchedule: bool
    status: NotRequired[str]


class ClassSession(TypedDict):
    courseIndex: int
    week: int
    date: str
    start: str
    end: str
    location: str
    teachers: list[str]


class Period(TypedDict):
    index: int
    start: str
    end: str


class Timetable(TypedDict):
    semesters: list[Choice]
    semester: str
    currentSemester: str
    startDate: str
    endDate: str
    weeks: list[int]
    currentWeek: int | None
    periods: list[Period]
    courses: list[TimetableCourse]
    sessions: list[ClassSession]


class AppWindow(TypedDict):
    start: str
    end: str


class AffairsApp(TypedDict):
    id: str
    name: str
    icon: str
    url: str | None
    hot: int
    favorite: bool
    window: AppWindow | None


class AppGroup(TypedDict):
    id: str
    name: str
    apps: list[AffairsApp]


class AffairsApps(TypedDict):
    groups: list[AppGroup]


class Bulletin(TypedDict):
    title: str
    date: str
    text: str


class Counter(TypedDict):
    label: str
    value: int


class Affairs(TypedDict):
    pages: int
    total: int
    notices: list[Bulletin]
    counts: list[Counter]
