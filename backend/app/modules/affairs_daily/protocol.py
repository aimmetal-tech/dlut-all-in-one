"""Real protocol constants, dictionaries and validators for 智慧学工「日常服务」.

Verified against dutxg.dlut.edu.cn (via WebVPN) on 2026-12-17:
- 离返校报备 (/rcgl/api/sm-daily-mgr/*) with client-side MD5 CSRF
- 本科生请假 / 销假 / 续假 (/xglckz/api/* + /xglckz/bpm/* + /api/sm-bpm-expansion/*)
"""

from __future__ import annotations

import hashlib
import os
import re
import time
from dataclasses import dataclass
from datetime import datetime


@dataclass(frozen=True)
class Service:
    key: str
    app_name: str
    label: str
    process_id: str | None = None


SERVICES = {
    s.key: s
    for s in (
        Service("report", "离返校报备", "离返校报备"),
        Service("leave", "本科生_请假申请", "本科生请假申请", "dcb6c326-12bd-4322-be72-ce55b3806c91"),
        Service("return", "本科生_销假申请", "本科生销假申请", "f2dc5ad5-783a-4ed9-bf07-6979f5b5150b"),
        Service("extend", "本科生_续假申请", "本科生续假申请", "de657248-e429-4458-85e9-f223a807b422"),
    )
}

PROCESS_IDS = {k: s.process_id for k, s in SERVICES.items() if s.process_id}

# Grid table signs verified from school bundles.
SIGN_BPM_APPLY = "zhxg_bpm_apply_table"
SIGN_RCGL_REPORT = "zhxg_jjrlfx_jjrlfxsq_table"
SIGN_RCGL_REGION = "zhxg_ssq"
SIGN_HOLIDAY_REGION = "dllg_ssq"

# Gateway & /rcgl/ endpoints.
PATH_BPM_GRID = "/api/sm-bpm-expansion/proData/gridList"
PATH_RCGL_GRID = "/rcgl/api/sm-daily-mgr/proData/gridList"
PATH_RCGL_STUDENT = "/rcgl/api/sm-daily-mgr/dllgdx/jjrdjxx/getStudentInfo"
PATH_RCGL_DETAIL = "/rcgl/api/sm-daily-mgr/dllgdx/jjrdjxx/getStudentDjxx"
PATH_RCGL_SAVE = "/rcgl/api/sm-daily-mgr/dllgdx/jjrdjxx/saveDjxx"
PATH_RCGL_BACK_SCHOOL = "/rcgl/api/sm-daily-mgr/dllgdx/jjrdjxx/backSchool"
PATH_RCGL_REGION = "/rcgl/api/sm-daily-mgr/proData/selectCascaderList"

# /xglckz/ BPM & sm-holiday endpoints.
PATH_BPM_FORM_PARAMS = "/xglckz/api/sm-bpm-expansion/processdefine/getProcessFormParams"
PATH_BPM_APPROVALS = "/xglckz/api/sm-bpm-expansion/processdefine/queryProcessApprovalByApplicationId"
PATH_BPM_TASK_FORM = "/xglckz/bpm/rest/processes/tasks/form/json"
PATH_BPM_NODE_INFO = "/xglckz/api/sm-bpm-expansion/flowSet/getNodeInfo"
PATH_BPM_NEXT_NODE = "/xglckz/api/sm-bpm-expansion/processdefine/getNextNodeInfo"
PATH_BPM_CHECK_QUAL = "/xglckz/api/sm-qualification/openapi/qualifications/checkOne"
PATH_BPM_CHECK_LIMIT = "/xglckz/api/sm-bpm-expansion/processdefine/checkApplyLimit"
PATH_BPM_DYNAMIC_SAVE = "/xglckz/api/sm-dynamic-form/openapi/dynamic/save/all"
PATH_BPM_SAVE = "/xglckz/api/sm-bpm-expansion/processdefine/saveProcessInfo"
PATH_BPM_WITHDRAW_AUTH = "/xglckz/api/sm-bpm-expansion/exceptionRecord/getWithdrawAuth"
PATH_BPM_WITHDRAW = "/xglckz/api/sm-bpm-expansion/exceptionRecord/applicantWithdraw"

PATH_HOLIDAY_REGION = "/xglckz/api/sm-holiday/proData/selectCascaderHolidayList"
PATH_LEAVE_TYPES = "/xglckz/api/sm-holiday/openapi/getQjlxDataSource"
PATH_EMERGENCY_CONTACTS = "/xglckz/api/sm-holiday/openapi/getJjlxrDataSource"
PATH_LEAVE_DETAIL = "/xglckz/api/sm-holiday/openapi/getXsqjsqByPkid/{pkid}"
PATH_LEAVE_SAVE = "/xglckz/api/sm-holiday/openapi/saveQjsq"
PATH_RETURN_UNCLOSED = "/xglckz/api/sm-holiday/openapi/getWxjQjjlByXh"
PATH_RETURN_DETAIL = "/xglckz/api/sm-holiday/openapi/getXjjlByPkid/{pkid}"
PATH_RETURN_SAVE = "/xglckz/api/sm-holiday/openapi/saveXjsq"
PATH_EXTEND_PRE = "/xglckz/api/sm-holiday/openapi/getPreInfo"
PATH_EXTEND_DETAIL = "/xglckz/api/sm-holiday/openapi/getXsqjsqByPkidNew/{pkid}"
PATH_EXTEND_SAVE = "/xglckz/api/sm-holiday/openapi/saveXjSq"

# Verified code tables (label -> school code).
REPORT_MODES = {"离校": "1", "留校": "2"}
REPORT_DESTINATIONS = {
    "返乡": "85a682da-c933-4c3c-b89a-7c031a73a90b",
    "实习": "35ea6ef3-7a09-4ec2-8a9c-5798adc0652c",
    "实践": "a31fbf3e-f217-4f3c-bb06-f2342cd72575",
    "出游": "94bbde94-11a4-4a6f-86f2-91c2976fa6f8",
    "其他": "410d4aea-e9dd-4997-9e9c-3f9028242470",
}
STAY_REASONS = {
    "科研学习": "2A10C0D6CA299FBFE063894576CAC323",
    "竞赛备赛": "2A10C0D6CA2A9FBFE063894576CAC323",
    "家庭因素": "2A10C0D6CA2B9FBFE063894576CAC323",
    "在连就医": "2A10C0D6CA2C9FBFE063894576CAC323",
    "就业实习": "2A10C0D6CA2D9FBFE063894576CAC323",
    "其他原因": "2A10C0D6CA2E9FBFE063894576CAC323",
}
LATE_RETURN_REASONS = {
    "票务原因": "pwyy",
    "因病因事": "ybys",
    "实习实训": "sxsx",
    "其他原因": "qtyx",
}
LEAVE_TYPES = {"病假": "1", "事假": "2", "其他": "10"}
LEAVE_SCOPES = {"市内": "1", "市外": "2"}

PHONE_RE = re.compile(r"^1\d{10}$")
MAX_LEAVE_MINUTES = 28 * 24 * 60  # School frontend hard limit: 28 days (40320 min)


def rcgl_csrf(now_ms: int | None = None) -> dict[str, str]:
    """Deterministic CSRF params required by /rcgl/api/sm-daily-mgr/*."""
    ts = str(now_ms if now_ms is not None else int(time.time() * 1000))
    token = hashlib.md5(f"timestamp={ts},key=lianyi2019".encode()).hexdigest()
    return {"csrfTimestamp": ts, "csrfToken": token}


def normalize_dt(value: str) -> str:
    """Accept YYYY-MM-DD HH:MM(:SS) or YYYY-MM-DDTHH:MM(:SS) and format as YYYY-MM-DD HH:MM."""
    dt = datetime.fromisoformat(value.strip().replace(" ", "T"))
    return dt.strftime("%Y-%m-%d %H:%M")


def leave_duration(start: str, end: str) -> tuple[int, int, int, int]:
    """Return (days, hours, minutes, total_minutes) between two normalized datetimes."""
    s = datetime.fromisoformat(normalize_dt(start).replace(" ", "T"))
    e = datetime.fromisoformat(normalize_dt(end).replace(" ", "T"))
    total = int((e - s).total_seconds() // 60)
    if total <= 0:
        return 0, 0, 0, total
    days, rem = divmod(total, 24 * 60)
    hours, minutes = divmod(rem, 60)
    return days, hours, minutes, total


def grid_body(
    sign: str,
    *,
    page: int = 1,
    page_size: int = 20,
    init_params: dict | None = None,
    sql_params: dict | None = None,
) -> dict:
    return {
        "pagination": {"page": page, "pageSize": page_size, "total": 0},
        "filters": {},
        "sorter": {},
        "searchParams": {},
        "searchTextMap": {},
        "initParams": init_params or {},
        "sqlParams": sql_params or {},
        "sign": sign,
    }


def dry_run_enabled() -> bool:
    return os.getenv("DLUT_AFFAIRS_DAILY_DRY_RUN", "true").strip().lower() not in {
        "0",
        "false",
        "no",
        "off",
    }
