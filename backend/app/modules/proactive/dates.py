import re
import unicodedata
from datetime import datetime

from app.modules.agent.calendar import BEIJING

DAY = 86_400_000
HOUR = 3_600_000
DATE = re.compile(r"(?:([0-9]{4})[年./-])?([0-9]{1,2})[月./-]([0-9]{1,2})[日号]?|([0-9]{1,2})[日号]")
CLOCK = re.compile(
    r"(凌晨|上午|下午|中午|晚上)?\s*([0-9]{1,2})(?:[:：]([0-9]{1,2})|[时点](半|[0-9]{1,2})?分?)"
)
CHANGE = re.compile(r"延期至|延长至|调整为|改为|推迟至|变更为")


def beijing(now):
    return datetime.fromtimestamp(now / 1000, BEIJING).date().isoformat()


def local_time(day, clock):
    value = datetime.fromisoformat(day + "T" + clock).replace(tzinfo=BEIJING)
    return round(value.timestamp() * 1000)


def parse_time(raw, kind, published):
    unknown = [{"kind": kind, "raw": raw, "at": None, "precision": "unknown"}]
    value = "".join(unicodedata.normalize("NFKC", raw).split())
    if change := CHANGE.search(value):
        prior = value[: change.start()]
        moments = parse_time(prior, "原定", published) if re.search(r"\d[月./-]\d", prior) else []
        return [
            {**item, "raw": raw}
            for item in [*moments, *parse_time(value[change.end() :], kind, published)]
        ]
    dates = list(DATE.finditer(value))
    if not dates:
        return unknown
    year, published_month, _ = map(int, published.split("-"))
    month = 0
    points: list[dict] = []
    for i, match in enumerate(dates):
        explicit, mon, dom, short = match.groups()
        next_month = int(mon) if mon else month
        if explicit:
            year = int(explicit)
        elif i == 0 and published_month - next_month >= 6 or i > 0 and next_month < month:
            year += 1
        month = next_month
        try:
            base = round(datetime(year, month, int(dom or short), tzinfo=BEIJING).timestamp() * 1000)
        except ValueError:
            return unknown
        segment = value[match.end() : dates[i + 1].start() if i + 1 < len(dates) else None]
        clocks = CLOCK.findall(segment)
        if not clocks:
            points.append({"kind": kind, "raw": raw, "at": base, "precision": "day"})
        for period, hours, minutes, chinese in clocks:
            hour, minute = int(hours), 30 if chinese == "半" else int(minutes or chinese or 0)
            if hour > 23 or minute > 59 or period and hour > 12:
                return unknown
            if period in ("下午", "晚上", "中午") and hour < 12:
                hour += 12
            if period in ("凌晨", "上午") and hour == 12:
                hour = 0
            points.append(
                {
                    "kind": kind,
                    "raw": raw,
                    "at": base + (hour * 60 + minute) * 60_000,
                    "precision": "minute",
                }
            )
    clean = re.sub(r"\d{4}-\d\d?-\d\d?", "", value)
    span = len(points) == 2 and re.search(r"至|到|—|~|～|–|\d\s*-\s*\d", clean)
    first, last = points[0], points[-1]
    if span and first["at"] > last["at"]:
        return unknown
    if span and kind == "活动":
        return [{**first, "end": last["at"] + (DAY if last["precision"] == "day" else 0)}]
    if span and kind == "截止":
        first["kind"] = "开始"
    for moment in points:
        if moment["kind"] == "截止" and moment["precision"] == "day":
            moment["at"] += DAY - 1
    return points
