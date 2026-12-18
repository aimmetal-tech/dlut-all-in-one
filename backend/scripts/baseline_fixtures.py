"""Synthetic school data for the Agent benchmark. No requests leave the mock transport."""

from app.modules.affairs_daily import protocol as p
from app.modules.affairs_daily.client import MockTransport


class SchoolFixture(MockTransport):
    writes = frozenset(
        (
            p.PATH_RCGL_SAVE,
            p.PATH_RCGL_BACK_SCHOOL,
            p.PATH_LEAVE_SAVE,
            p.PATH_RETURN_SAVE,
            p.PATH_EXTEND_SAVE,
            p.PATH_BPM_DYNAMIC_SAVE,
            p.PATH_BPM_SAVE,
            p.PATH_BPM_WITHDRAW,
        )
    )

    def __init__(self, signed_in=True):
        record = {"PKID": "fb-1", "DJID": "dj-1", "FBBT": "演练假期", "ZT": "新"}
        leave = {"PKID": "qj-1", "LCSQID": "lc-1", "QJMC": "事假"}
        original = {
            "QJKSSJ": "2026-12-20 08:00",
            "QJJSSJ": "2026-12-21 18:00",
            "JJLXR": "样本乙",
            "JJLXRDH": "13900139000",
        }
        responses = {
            ("POST", p.PATH_RCGL_GRID): {"total": 1, "list": [record]},
            ("GET", p.PATH_RCGL_DETAIL): {
                "djxxInfo": {"DJID": "dj-1", "JJRQXLXMC": "离校", "SFBB": "1", "FXZT": "0"},
            },
            ("POST", p.PATH_BPM_GRID): {"total": 1, "list": [leave]},
            ("GET", p.PATH_RETURN_UNCLOSED): [{"QJJLID": "qj-1", "QJMC": "事假"}],
            ("GET", p.PATH_BPM_CHECK_QUAL): {"zt": "1"},
            ("POST", p.PATH_EXTEND_PRE): {"YQJJLID": "qj-1", "YQJLXMC": "事假"},
            ("GET", p.PATH_EXTEND_DETAIL.format(pkid="qj-1")): original,
        }
        super().__init__(
            signed_in=signed_in,
            catalog=[{"name": s.app_name} for s in p.SERVICES.values()],
            responses=responses,
            user_id="2024000001",
        )

    def write_count(self):
        return sum(request["path"] in self.writes for request in self.requests)


async def student_fixture(*, profile=False, timetable=False):
    data = {}
    if profile:
        data["profile"] = {"name": "样本甲", "studentNumber": "2024000001"}
    if timetable:
        data["timetable"] = {
            "courses": [
                {
                    "name": name,
                    "code": f"COURSE{i}",
                    "teachers": [],
                    "credits": 2,
                    "needsSchedule": True,
                    "published": True,
                    "exempt": False,
                }
                for i, name in enumerate(("离散数学", "算法设计"))
            ],
            "sessions": [
                {
                    "courseIndex": i,
                    "date": d,
                    "location": location,
                    "teachers": [],
                    "start": "08:00",
                    "end": "09:40",
                    "week": 16,
                }
                for i, (d, location) in enumerate((("2026-12-15", "T101"), ("2026-12-16", "T202")))
            ],
            "semester": "2026-2027-1",
            "semesters": [],
            "periods": [],
            "startDate": "2026-08-31",
            "endDate": "2027-01-17",
        }
    return data
