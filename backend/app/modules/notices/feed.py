import re
from dataclasses import dataclass
from urllib.parse import urlsplit

NOTICE_ORIGIN = "https://jxyxbzzx.dlut.edu.cn"
SOFTWARE_ORIGIN = "https://ss.dlut.edu.cn"


@dataclass(frozen=True)
class Source:
    origin: str
    path: str
    section: str
    label: str

    @property
    def url(self):
        return self.origin + self.path


SOURCES = {
    "campus": Source(NOTICE_ORIGIN, "/tzgg/kfqxq.htm", "1389", "校区通知"),
    "courses": Source(NOTICE_ORIGIN, "/jxyxgl/xkgl.htm", "1156", "选课管理"),
    "ss-undergrad": Source(SOFTWARE_ORIGIN, "/rcpy/bkspy/bkstz.htm", "1261", "本科生通知"),
    "ss-undergrad-files": Source(SOFTWARE_ORIGIN, "/rcpy/bkspy/wjxz.htm", "1301", "本科生文件下载"),
    "ss-grad": Source(SOFTWARE_ORIGIN, "/rcpy/yjspy/yjstz.htm", "1321", "研究生通知"),
    "ss-grad-files": Source(SOFTWARE_ORIGIN, "/rcpy/yjspy/wjxz.htm", "1351", "研究生文件下载"),
    "ss-events": Source(SOFTWARE_ORIGIN, "/rcpy/cxsj/hdtz.htm", "1371", "活动通知"),
    "ss-results": Source(SOFTWARE_ORIGIN, "/rcpy/cxsj/sscg.htm", "1381", "赛事成果"),
}
FILTERS = (*SOURCES, "software")
SECTIONS = {(entry.origin, entry.section): source for source, entry in SOURCES.items()}
NOTICE_URL = re.compile(r"/info/([0-9]+)/([0-9]+)\.htm")
NOTICE_PATH = re.compile(r"/notices/([a-z-]+)/([0-9]+)")


@dataclass(frozen=True)
class NoticeRef:
    source: str
    id: str
    url: str

    @property
    def key(self) -> str:
        return f"{self.source}/{self.id}"


def notice_ref(source: str, notice_id: str) -> NoticeRef | None:
    entry = SOURCES.get(source)
    if entry and re.fullmatch("[0-9]+", notice_id):
        return NoticeRef(source, notice_id, f"{entry.origin}/info/{entry.section}/{notice_id}.htm")
    return None


def notice_from_path(path: str) -> NoticeRef | None:
    found = NOTICE_PATH.fullmatch(path)
    return notice_ref(*found.groups()) if found else None


def notice_path(url: str) -> str | None:
    try:
        parsed = urlsplit(url)
        if parsed.username or parsed.password or parsed.query or parsed.port not in (None, 443):
            return None
        match = NOTICE_URL.fullmatch(parsed.path)
        if match:
            origin = f"{parsed.scheme}://{parsed.hostname}"
            source = SECTIONS.get((origin, match[1]))
            if source:
                return f"/notices/{source}/{match[2]}"
    except ValueError:
        return None
    return None


def source_label(source: str) -> str:
    entry = SOURCES[source]
    return ("软件学院 · " if entry.origin == SOFTWARE_ORIGIN else "") + entry.label
