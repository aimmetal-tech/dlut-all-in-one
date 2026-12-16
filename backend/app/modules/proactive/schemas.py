from typing import Literal, NotRequired, TypedDict


class QueueCount(TypedDict):
    unread: int


class BindingSettings(TypedDict):
    configured: bool
    bot: str | None
    qq: str | None
    enabled: bool
    today: str


class Term(TypedDict):
    start: str
    end: str
    semester: str
    courses: list[str]


class Profile(TypedDict):
    level: str
    major: str
    preferences: str
    campus: str
    year: str | None
    synced: bool
    updated: int
    learning: bool
    fresh: bool
    now: int
    term: NotRequired[Term]


class Follow(TypedDict):
    id: str
    text: str
    once: bool
    until: str
    status: Literal["active", "paused", "finished"]
    source: Literal["user", "suggestion"]
    created: int
    revision: int
    locked: str | None
    include: list[str]
    exclude: list[str]
    digests: list[str]
    hours: list[int]
    urgent: bool
    qq: bool
    instant: bool
    eligibleOnly: bool


class Source(TypedDict):
    key: str
    title: str
    date: str
    url: str


class Moment(TypedDict):
    kind: str
    raw: str
    at: int | None


class Action(TypedDict):
    text: str
    times: list[Moment]


class Evidence(TypedDict):
    text: str


class Facts(TypedDict):
    topic: str
    category: str
    evidence: list[Evidence]
    actions: list[Action]


class Match(TypedDict):
    id: str
    text: str
    evidence: list[str]


class Detail(TypedDict):
    level: str
    why: str
    priority: int
    reason: str
    advice: str
    matches: list[Match]


class Card(TypedDict):
    id: str
    version: int
    change: str
    seen: bool
    attending: bool
    next: int | None
    notice: Source
    sources: list[Source]
    facts: Facts
    detail: Detail


class History(TypedDict):
    stamp: int
    topic: str
    action: str
    reason: str
    state: str
    planned: int | None
    attempts: int


class SuggestionItem(TypedDict):
    topic: str
    days: int


class Inbox(BindingSettings, Profile):
    suggestions: list[SuggestionItem]
    follows: list[Follow]
    cards: list[Card]
    muted: list[str]
    history: list[History]


class Rule(TypedDict):
    name: str
    enabled: bool


class Paused(TypedDict):
    key: str
    version: int
    failure: str
    attempts: int


class Sample(TypedDict):
    id: int
    rule: str
    reason: str
    level: str
    mode: str
    planned: int
    topic: str
    negative: int
    review: str | None


class Diagnostic(TypedDict):
    stamp: int
    topic: str | None
    purpose: str
    state: str
    reason: str
    attempts: int


class Report(TypedDict):
    metrics: dict[str, str]
    rules: list[Rule]
    paused: list[Paused]
    samples: list[Sample]
    history: list[Diagnostic]
