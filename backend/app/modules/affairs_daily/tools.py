"""Agent Tools for 智慧学工「日常服务」 backed by the verified real school protocols."""

from __future__ import annotations

import hashlib
import json
import time
from typing import Any

from app.modules.agent.runtime import AuthExpiredError, Tool, ToolContext, ToolError, ToolSpec

from . import protocol as p
from .client import REQUIREMENT, Transport, bpm_commit, bpm_init_new, relay

DATE = {"type": "string", "format": "date", "description": "格式 YYYY-MM-DD"}
DATETIME = {
    "type": "string",
    "format": "date-time",
    "description": "北京时间，格式 YYYY-MM-DD HH:MM 或 YYYY-MM-DDTHH:MM",
}


def _text(title: str, max_length: int = 200, **extra) -> dict[str, Any]:
    return {"type": "string", "title": title, "minLength": 1, "maxLength": max_length, **extra}


def _schema(properties: dict[str, Any], required: list[str] | None = None) -> dict[str, Any]:
    return {
        "type": "object",
        "additionalProperties": False,
        "properties": properties,
        "required": required if required is not None else list(properties),
    }


_RECENT: dict[str, float] = {}


def _check_duplicate(user_id: str, tool_name: str, arguments: dict[str, Any]) -> str:
    key = hashlib.sha256(
        f"{user_id}|{tool_name}|{json.dumps(arguments, sort_keys=True, ensure_ascii=False)}".encode()
    ).hexdigest()
    now = time.monotonic()
    for old in [k for k, t in _RECENT.items() if now - t > 600]:
        del _RECENT[old]
    if key in _RECENT:
        raise ToolError("相同的申请刚刚提交过，请先在记录中核对，避免重复办理。")
    return key


def _identity(ctx: ToolContext) -> tuple[str, str, bool, str]:
    meta = ctx.auth.metadata if ctx.auth else {}
    return (
        str(meta.get("userId") or ""),
        str(meta.get("xsid") or ""),
        bool(meta.get("webvpn")),
        str(meta.get("phone") or ""),
    )


def _check_phone(value: str, label: str) -> str:
    cleaned = value.strip()
    if not p.PHONE_RE.fullmatch(cleaned):
        raise ToolError(f"{label}须为 11 位大陆手机号。")
    return cleaned


def _parse_original_minutes(record: dict[str, Any]) -> int:
    start = str(record.get("QJKSSJ") or "")
    end = str(record.get("QJJSSJ") or "")
    if start and end:
        try:
            _, _, _, total = p.leave_duration(start, end)
            if total > 0:
                return total
        except ValueError:
            pass
    days = int(record.get("QJSCT") or 0)
    hours = int(record.get("QJSCXS") or 0)
    mins = int(record.get("QJSCFZ") or 0)
    return days * 24 * 60 + hours * 60 + mins


def _compact_bpm_row(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "lcsqid": row.get("LCSQID"),
        "lcid": row.get("LCID"),
        "lcmc": row.get("LCMC"),
        "currentNode": row.get("CURRENT_NODE"),
        "applyTime": row.get("SQSJ"),
    }


def _compact_report_row(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "fbxxid": row.get("PKID"),
        "djid": row.get("DJID"),
        "title": row.get("FBBT"),
        "schoolYear": row.get("XN"),
        "holiday": row.get("JJR"),
        "status": row.get("ZT"),
        "reported": row.get("SFBB"),
        "holidayRange": row.get("JIRRQ"),
        "registerStart": row.get("DJKSSJ"),
        "registerEnd": row.get("DJJSSJ"),
        "holidayEnd": row.get("JJRJSSJ"),
        "returnWindow": row.get("FXDJRQ"),
        "stayReasonRequired": row.get("SFHSJ") == "1",
    }


# ---------------------------------------------------------------------------
# 0. Shared status & region lookup tools
# ---------------------------------------------------------------------------


class DailyServicesTool(Tool):
    def __init__(self, transport: Transport):
        self.transport = transport
        self._spec = ToolSpec(
            "affairs_daily_services",
            "查看离返校报备、本科生请假、销假、续假四项日常服务对本人是否可用、开放时段以及当前校内/WebVPN线路状态。",
            _schema({}),
            label="查看日常服务状态",
            auth=REQUIREMENT,
        )

    @property
    def spec(self):
        return self._spec

    async def execute(self, arguments, ctx: ToolContext):
        result = await self.transport.call("catalog")
        if not result.get("ok"):
            if result.get("reason") in {"required", "expired"}:
                raise AuthExpiredError
            raise ToolError("暂时无法读取智慧学工应用目录。")
        apps = {a["name"]: a for a in result.get("apps", [])}
        return {
            "network": "校外 WebVPN" if result.get("webvpn") else "校内直连",
            "services": [
                {
                    "key": s.key,
                    "name": s.app_name,
                    "available": s.app_name in apps,
                    "window": apps.get(s.app_name, {}).get("window"),
                }
                for s in p.SERVICES.values()
            ],
        }


class RegionLookupTool(Tool):
    def __init__(self, transport: Transport):
        self.transport = transport
        self._spec = ToolSpec(
            "affairs_region_lookup",
            "查询智慧学工真实省市区地区代码（供离返校报备或请假/续假的目标地址使用）。level=1 查省级；level=2/3 需传入上级 parent_code。可按 keyword 过滤名称。",
            _schema(
                {
                    "scene": {
                        "type": "string",
                        "title": "业务场景",
                        "enum": ["report", "leave"],
                        "description": "report=离返校报备(zhxg_ssq)，leave=请假/续假(dllg_ssq)",
                    },
                    "level": {"type": "integer", "title": "层级", "minimum": 1, "maximum": 3},
                    "parent_code": {"type": "string", "title": "上级地区代码", "maxLength": 32},
                    "scope": {
                        "type": "string",
                        "title": "离校范围",
                        "enum": ["市内", "市外"],
                        "description": "仅 scene=leave 时可选",
                    },
                    "keyword": {"type": "string", "title": "名称关键字", "maxLength": 32},
                },
                ["scene", "level"],
            ),
            label="查询地区代码",
            auth=REQUIREMENT,
        )

    @property
    def spec(self):
        return self._spec

    async def execute(self, arguments: dict[str, Any], ctx: ToolContext):
        scene = arguments["scene"]
        level = int(arguments["level"])
        parent = str(arguments.get("parent_code") or "")
        keyword = str(arguments.get("keyword") or "").strip()
        ts = int(time.time() * 1000)
        if scene == "report":
            query: dict[str, Any] = {
                "level": level,
                "sign": p.SIGN_RCGL_REGION,
                "cascaderValue": parent,
                "t": ts,
                **p.rcgl_csrf(ts),
            }
            raw = await relay(self.transport, "GET", p.PATH_RCGL_REGION, query=query)
        else:
            qjqx = p.LEAVE_SCOPES.get(str(arguments.get("scope") or ""), "")
            query = {
                "qjqx": qjqx,
                "level": level,
                "sign": p.SIGN_HOLIDAY_REGION,
                "cascaderValue": parent,
                "t": ts,
            }
            raw = await relay(self.transport, "GET", p.PATH_HOLIDAY_REGION, query=query)
        rows = raw if isinstance(raw, list) else (raw.get("list") if isinstance(raw, dict) else []) or []
        items = [
            {
                "code": str(r.get("value") or r.get("VALUE") or r.get("code") or ""),
                "label": str(r.get("label") or r.get("LABEL") or r.get("name") or ""),
                "isLeaf": bool(r.get("isLeaf")),
            }
            for r in rows
            if isinstance(r, dict)
        ]
        if keyword:
            items = [i for i in items if keyword in str(i["label"])]
        return {"scene": scene, "level": level, "items": items[:40]}


# ---------------------------------------------------------------------------
# 1. 离返校报备 (/rcgl/api/sm-daily-mgr/*)
# ---------------------------------------------------------------------------


class LeaveReportListTool(Tool):
    def __init__(self, transport: Transport):
        self.transport = transport
        self._spec = ToolSpec(
            "affairs_leave_report_list",
            "查询本人在「离返校报备」中的节假日发布批次与登记状态；传入 fbxxid 可查看该批次的详细登记信息。办理离返校报备或确认返校前必须先调用此工具获取真实 fbxxid / djid。",
            _schema(
                {
                    "page": {"type": "integer", "title": "页码", "minimum": 1, "maximum": 50},
                    "fbxxid": {"type": "string", "title": "批次编号", "maxLength": 64},
                },
                [],
            ),
            label="查询离返校报备",
            auth=REQUIREMENT,
        )

    @property
    def spec(self):
        return self._spec

    async def execute(self, arguments: dict[str, Any], ctx: ToolContext):
        user_id, xsid, webvpn, _ = _identity(ctx)
        fbxxid = str(arguments.get("fbxxid") or "").strip()
        if fbxxid:
            if not xsid:
                stu = await relay(self.transport, "GET", p.PATH_RCGL_STUDENT, query=p.rcgl_csrf())
                if isinstance(stu, dict):
                    xsid = str(stu.get("xsid") or "")
            detail = await relay(
                self.transport,
                "GET",
                p.PATH_RCGL_DETAIL,
                query={"loginUserId": user_id, "fbxxid": fbxxid, "xsid": xsid, **p.rcgl_csrf()},
            )
            if not isinstance(detail, dict):
                return {"fbxxid": fbxxid, "detail": detail}
            dj = detail.get("djxxInfo") or {}
            qx = detail.get("djxxQxInfo") or []
            fx = detail.get("fxxxInfo")
            bb = detail.get("bbxxInfo")
            return {
                "fbxxid": fbxxid,
                "network": "校外 WebVPN" if webvpn else "校内直连",
                "registration": {
                    "djid": dj.get("DJID"),
                    "mode": dj.get("JJRQXLXMC") or dj.get("JJRQXLX"),
                    "leaveDate": dj.get("X_LXSJ"),
                    "expectedReturn": dj.get("YJFXSJ"),
                    "reported": dj.get("SFBB"),
                    "returnStatus": dj.get("FXZT"),
                    "stayReason": dj.get("LXYYMC"),
                    "stayDetail": dj.get("LXXXYY"),
                },
                "journeys": [
                    {
                        "category": item.get("JJRQXMC"),
                        "start": item.get("KSSJ"),
                        "end": item.get("JSSJ"),
                        "region": item.get("QXSSQMC"),
                        "regionCode": item.get("QXSSQDM"),
                        "address": item.get("QXXXDZ"),
                        "transport": item.get("X_HBBC"),
                    }
                    for item in qx
                    if isinstance(item, dict)
                ],
                "returnInfo": fx,
                "delayedInfo": bb,
            }

        page = int(arguments.get("page") or 1)
        data = await relay(
            self.transport,
            "POST",
            p.PATH_RCGL_GRID,
            query=p.rcgl_csrf(),
            body=p.grid_body(p.SIGN_RCGL_REPORT, page=page, sql_params={"loginUserId": user_id}),
        )
        rows = data.get("list", []) if isinstance(data, dict) else []
        return {
            "network": "校外 WebVPN" if webvpn else "校内直连",
            "total": data.get("total", len(rows)) if isinstance(data, dict) else len(rows),
            "page": page,
            "items": [_compact_report_row(r) for r in rows if isinstance(r, dict)],
            "options": {
                "modes": list(p.REPORT_MODES),
                "destinationCategories": list(p.REPORT_DESTINATIONS),
                "stayReasons": list(p.STAY_REASONS),
                "lateReturnReasons": list(p.LATE_RETURN_REASONS),
            },
        }


class LeaveReportSubmitTool(Tool):
    def __init__(self, transport: Transport):
        self.transport = transport
        self._spec = ToolSpec(
            "affairs_leave_report_submit",
            "提交或修改指定节假日批次的「离返校报备」（离校或留校）。必须先调用 affairs_leave_report_list 获取 fbxxid；离校时必须提供起止日期、去向类别、经 affairs_region_lookup 解析的 region_code、详细地址与紧急联系人信息。调用后需用户在界面确认。",
            _schema(
                {
                    "fbxxid": {
                        "type": "string",
                        "title": "批次编号",
                        "minLength": 1,
                        "maxLength": 64,
                        "x-editable": False,
                    },
                    "pkid": {
                        "type": "string",
                        "title": "原登记编号（修改时填）",
                        "maxLength": 64,
                        "x-editable": False,
                    },
                    "mode": {"type": "string", "title": "去向类型", "enum": list(p.REPORT_MODES)},
                    "start_date": {**DATE, "title": "离校开始日期"},
                    "end_date": {**DATE, "title": "预计返校日期"},
                    "destination_category": {
                        "type": "string",
                        "title": "去向类别",
                        "enum": list(p.REPORT_DESTINATIONS),
                    },
                    "region_code": {
                        "type": "string",
                        "title": "目的地省市区代码",
                        "minLength": 2,
                        "maxLength": 32,
                    },
                    "detail_address": _text("详细地址"),
                    "transport": _text("往返出行方式/班次", max_length=100),
                    "stay_reason": {
                        "type": "string",
                        "title": "留校原因类别",
                        "enum": list(p.STAY_REASONS),
                    },
                    "stay_detail": _text("留校详细原因", max_length=300),
                    "phone": {"type": "string", "title": "本人手机号", "minLength": 11, "maxLength": 11},
                    "home_address": _text("家庭住址"),
                    "emergency_contact": _text("紧急联系人", max_length=50),
                    "emergency_phone": {
                        "type": "string",
                        "title": "紧急联系人电话",
                        "minLength": 11,
                        "maxLength": 11,
                    },
                },
                ["fbxxid", "mode", "emergency_contact", "emergency_phone"],
            ),
            label="提交离返校报备",
            auth=REQUIREMENT,
            requires_approval=True,
            risk_level="write",
        )

    @property
    def spec(self):
        return self._spec

    def approval_summary(self, arguments: dict[str, Any]) -> str:
        return f"即将提交「离返校报备（{arguments.get('mode', '')}）」，确认后才会提交，请核对每一项。"

    async def execute(self, arguments: dict[str, Any], ctx: ToolContext):
        user_id, xsid, _, default_phone = _identity(ctx)
        mode = arguments["mode"]
        mode_code = p.REPORT_MODES[mode]
        em_phone = _check_phone(arguments["emergency_phone"], "紧急联系人电话")
        phone = (
            _check_phone(arguments["phone"], "本人手机号") if arguments.get("phone") else default_phone
        )
        home_address = str(arguments.get("home_address") or "").strip()

        lxqx_list: list[dict[str, Any]] = []
        x_lxsj = ""
        if mode == "离校":
            start_d = str(arguments.get("start_date") or "")
            end_d = str(arguments.get("end_date") or "")
            if not start_d or not end_d:
                raise ToolError("离校报备必须填写离校开始日期和预计返校日期。")
            if start_d >= end_d:
                raise ToolError("离校开始日期必须早于预计返校日期（学校不允许同日离返）。")
            dest_cat = arguments.get("destination_category")
            if dest_cat not in p.REPORT_DESTINATIONS:
                raise ToolError("离校报备必须选择去向类别（返乡/实习/实践/出游/其他）。")
            region_code = str(arguments.get("region_code") or "").strip()
            detail_addr = str(arguments.get("detail_address") or "").strip()
            if not region_code or not detail_addr:
                raise ToolError("离校报备必须提供目的地省市区代码和详细地址。")
            x_lxsj = start_d
            lxqx_list.append(
                {
                    "rowId": 1,
                    "pkid": "",
                    "jjrqx": p.REPORT_DESTINATIONS[dest_cat],
                    "kssj": start_d,
                    "jssj": end_d,
                    "qxssqdm": region_code,
                    "qxxxdz": detail_addr,
                    "x_hbbc": str(arguments.get("transport") or "").strip(),
                }
            )

        payload: dict[str, Any] = {
            "fbxxid": arguments["fbxxid"],
            "xh": user_id,
            "sjhm": phone,
            "jtzz": home_address,
            "jjrqxlx": mode_code,
            "jjlxr": arguments["emergency_contact"].strip(),
            "jjlxrdh": em_phone,
            "x_lxsj": x_lxsj,
            "lxqxList": lxqx_list,
        }
        if arguments.get("pkid"):
            payload["pkid"] = arguments["pkid"]
        if mode == "留校":
            if arguments.get("stay_reason"):
                payload["lxyyid"] = p.STAY_REASONS[arguments["stay_reason"]]
            if arguments.get("stay_detail"):
                payload["lxxxyy"] = arguments["stay_detail"].strip()

        if ctx.dry_run:
            return {
                "dryRun": True,
                "submitted": False,
                "endpoint": p.PATH_RCGL_SAVE,
                "wouldSubmit": {k: v for k, v in payload.items() if k not in {"xh", "sjhm", "jjlxrdh"}},
                "message": "演练模式：离返校报备参数已按真实协议校验通过，未向智慧学工真实提交。",
            }

        # Real write: fill missing phone / home_address from school profile if needed.
        if (not payload["sjhm"] or not payload["jtzz"]) and xsid:
            detail = await relay(
                self.transport,
                "GET",
                p.PATH_RCGL_DETAIL,
                query={
                    "loginUserId": user_id,
                    "fbxxid": arguments["fbxxid"],
                    "xsid": xsid,
                    **p.rcgl_csrf(),
                },
            )
            stu = detail.get("stuInfo") if isinstance(detail, dict) else None
            if isinstance(stu, dict):
                payload["sjhm"] = payload["sjhm"] or str(stu.get("SJHM") or "")
                payload["jtzz"] = payload["jtzz"] or str(stu.get("JTZZ") or "")
        if not payload["sjhm"]:
            raise ToolError("缺少本人手机号，请提供后再提交。")
        if not payload["jtzz"]:
            raise ToolError("缺少家庭住址，请提供后再提交。")

        dup_key = _check_duplicate(ctx.session.user_id, self._spec.name, arguments)
        data = await relay(self.transport, "POST", p.PATH_RCGL_SAVE, query=p.rcgl_csrf(), body=payload)
        if data not in (1, "1", True):
            raise ToolError("离返校报备未能确认保存成功，请到智慧学工核对。")
        _RECENT[dup_key] = time.monotonic()
        return {"dryRun": False, "submitted": True, "result": data}


class LeaveReportBackSchoolTool(Tool):
    def __init__(self, transport: Transport):
        self.transport = transport
        self._spec = ToolSpec(
            "affairs_leave_report_back_school",
            "在「离返校报备」中为已登记的离校记录提交「确认返校」。需先通过 affairs_leave_report_list 获取 djid。注意：校方前端可能要求在校园网内完成返校签到。",
            _schema(
                {
                    "djid": {
                        "type": "string",
                        "title": "登记编号",
                        "minLength": 1,
                        "maxLength": 64,
                        "x-editable": False,
                    },
                    "late_reason_type": {
                        "type": "string",
                        "title": "超期返校原因类别（超期时必填）",
                        "enum": list(p.LATE_RETURN_REASONS),
                    },
                    "late_reason": _text("超期返校原因说明", max_length=300),
                },
                ["djid"],
            ),
            label="确认返校",
            auth=REQUIREMENT,
            requires_approval=True,
            risk_level="write",
        )

    @property
    def spec(self):
        return self._spec

    def approval_summary(self, arguments: dict[str, Any]) -> str:
        return "即将提交「离返校报备 · 确认返校」。若当前处于校外 WebVPN，校方可能限制需连接校园网签到。"

    async def execute(self, arguments: dict[str, Any], ctx: ToolContext):
        _, _, webvpn, _ = _identity(ctx)
        payload: dict[str, Any] = {"djid": arguments["djid"]}
        if arguments.get("late_reason_type"):
            payload["x_ycfxyylxdm"] = p.LATE_RETURN_REASONS[arguments["late_reason_type"]]
        if arguments.get("late_reason"):
            payload["x_ycfxyy"] = arguments["late_reason"].strip()
        if ctx.dry_run:
            return {
                "dryRun": True,
                "submitted": False,
                "endpoint": p.PATH_RCGL_BACK_SCHOOL,
                "network": "校外 WebVPN" if webvpn else "校内直连",
                "wouldSubmit": payload,
                "message": "演练模式：确认返校参数已通过校验，未向智慧学工真实提交。"
                + ("（提示：当前为校外 WebVPN，真实返校签到可能要求校园网）" if webvpn else ""),
            }
        dup_key = _check_duplicate(ctx.session.user_id, self._spec.name, arguments)
        data = await relay(
            self.transport, "POST", p.PATH_RCGL_BACK_SCHOOL, query=p.rcgl_csrf(), body=payload
        )
        if data not in (1, "1", True):
            raise ToolError("确认返校未成功，请确认是否已连接校园网并在智慧学工核对状态。")
        _RECENT[dup_key] = time.monotonic()
        return {"dryRun": False, "submitted": True, "result": data}


# ---------------------------------------------------------------------------
# 2. 本科生_请假申请 (/xglckz/ + /api/sm-bpm-expansion/)
# ---------------------------------------------------------------------------


class LeaveApplyListTool(Tool):
    def __init__(self, transport: Transport):
        self.transport = transport
        self._spec = ToolSpec(
            "affairs_leave_apply_list",
            "查询本人的「本科生_请假申请」记录与审批进度；传入 lcsqid 可查看该申请的详情、审批时间线与是否可撤回；传入 check_eligibility=true 可检查本人当前是否满足请假办理条件及可选请假类型。",
            _schema(
                {
                    "page": {"type": "integer", "title": "页码", "minimum": 1, "maximum": 50},
                    "lcsqid": {"type": "string", "title": "申请实例编号", "maxLength": 64},
                    "check_eligibility": {"type": "boolean", "title": "检查申请资格"},
                },
                [],
            ),
            label="查询请假记录",
            auth=REQUIREMENT,
        )

    @property
    def spec(self):
        return self._spec

    async def execute(self, arguments: dict[str, Any], ctx: ToolContext):
        user_id, _, webvpn, _ = _identity(ctx)
        lcid = p.PROCESS_IDS["leave"]
        lcsqid = str(arguments.get("lcsqid") or "").strip()
        if lcsqid:
            approvals = await relay(
                self.transport,
                "GET",
                p.PATH_BPM_APPROVALS,
                query={"processId": lcid, "applicationId": lcsqid},
            )
            params = await relay(
                self.transport,
                "GET",
                p.PATH_BPM_FORM_PARAMS,
                query={
                    "lcid": lcid,
                    "lcsqid": lcsqid,
                    "bpmjdid": "",
                    "personId": "",
                    "isNewDocFlag": "false",
                },
            )
            stsqzjid = (
                str((params.get("processApplyInfo") or {}).get("stsqzjid") or "")
                if isinstance(params, dict)
                else ""
            )
            detail = (
                await relay(self.transport, "GET", p.PATH_LEAVE_DETAIL.format(pkid=stsqzjid))
                if stsqzjid
                else None
            )
            withdraw = await relay(
                self.transport, "GET", p.PATH_BPM_WITHDRAW_AUTH, query={"lcid": lcid, "lcsqid": lcsqid}
            )
            return {
                "lcsqid": lcsqid,
                "approvals": approvals,
                "detail": detail,
                "withdrawAuth": withdraw,
            }

        page = int(arguments.get("page") or 1)
        grid = await relay(
            self.transport,
            "POST",
            p.PATH_BPM_GRID,
            body=p.grid_body(
                p.SIGN_BPM_APPLY, page=page, init_params={"sqrbh_EQ": user_id, "lcid_EQ": lcid}
            ),
        )
        rows = grid.get("list", []) if isinstance(grid, dict) else []
        out: dict[str, Any] = {
            "network": "校外 WebVPN" if webvpn else "校内直连",
            "total": grid.get("total", len(rows)) if isinstance(grid, dict) else len(rows),
            "page": page,
            "items": [_compact_bpm_row(r) for r in rows if isinstance(r, dict)],
            "options": {"leaveTypes": list(p.LEAVE_TYPES), "scopes": list(p.LEAVE_SCOPES)},
        }
        if arguments.get("check_eligibility"):
            qual = await relay(
                self.transport, "GET", p.PATH_BPM_CHECK_QUAL, query={"zgid": lcid, "id": user_id}
            )
            types = await relay(self.transport, "GET", p.PATH_LEAVE_TYPES)
            out["eligibility"] = qual
            if isinstance(types, list):
                out["options"]["leaveTypes"] = [
                    t.get("MC") for t in types if isinstance(t, dict) and t.get("MC")
                ]
        return out


class LeaveApplySubmitTool(Tool):
    def __init__(self, transport: Transport):
        self.transport = transport
        self._spec = ToolSpec(
            "affairs_leave_apply_submit",
            "提交「本科生_请假申请」。需提供请假类型（事假/病假/其他）、离校范围（市内/市外）、起止时间、目标地区代码（用 affairs_region_lookup(scene='leave') 查询）与详细地址（不能含+号）、紧急联系人与电话、请假理由（<=1000字，总时长<=28天）。调用后需用户在界面确认。",
            _schema(
                {
                    "leave_type": {"type": "string", "title": "请假类型", "enum": list(p.LEAVE_TYPES)},
                    "scope": {"type": "string", "title": "离校范围", "enum": list(p.LEAVE_SCOPES)},
                    "start": {**DATETIME, "title": "开始时间"},
                    "end": {**DATETIME, "title": "结束时间"},
                    "region_code": {
                        "type": "string",
                        "title": "目标地区代码",
                        "minLength": 2,
                        "maxLength": 32,
                    },
                    "detail_address": _text("目标详细地址"),
                    "emergency_contact": _text("紧急联系人", max_length=50),
                    "emergency_phone": {
                        "type": "string",
                        "title": "紧急联系人电话",
                        "minLength": 11,
                        "maxLength": 11,
                    },
                    "reason": _text("请假原因", max_length=1000),
                },
                [
                    "leave_type",
                    "scope",
                    "start",
                    "end",
                    "detail_address",
                    "emergency_contact",
                    "emergency_phone",
                    "reason",
                ],
            ),
            label="提交本科生请假申请",
            auth=REQUIREMENT,
            requires_approval=True,
            risk_level="write",
        )

    @property
    def spec(self):
        return self._spec

    def approval_summary(self, arguments: dict[str, Any]) -> str:
        return "即将提交「本科生_请假申请」（支持后续在审批前撤回；如需上传病假证明附件，请前往智慧学工补充），请核对每一项。"

    async def execute(self, arguments: dict[str, Any], ctx: ToolContext):
        user_id, xsid, _, _ = _identity(ctx)
        start = p.normalize_dt(arguments["start"])
        end = p.normalize_dt(arguments["end"])
        days, hours, mins, total = p.leave_duration(start, end)
        if total <= 0:
            raise ToolError("请假结束时间必须晚于开始时间。")
        if total > p.MAX_LEAVE_MINUTES:
            raise ToolError("请假时长超过 28 天上限，校方要求通过因公外出申请渠道办理。")
        addr = arguments["detail_address"].strip()
        if "+" in addr:
            raise ToolError("目标详细地址不能包含 '+' 号。")
        em_phone = _check_phone(arguments["emergency_phone"], "紧急联系人电话")

        form_fields = {
            "qjlxm": p.LEAVE_TYPES[arguments["leave_type"]],
            "sfxylx": p.LEAVE_SCOPES[arguments["scope"]],
            "ssqdm": str(arguments.get("region_code") or "").strip(),
            "xxdz": addr,
            "qjkssj": start,
            "qjjssj": end,
            "qjsct": days,
            "qjscxs": hours,
            "qjscfz": mins,
            "jjlxr": arguments["emergency_contact"].strip(),
            "jjlxrdh": em_phone,
            "qjly": arguments["reason"].strip(),
        }
        if ctx.dry_run:
            return {
                "dryRun": True,
                "submitted": False,
                "processId": p.PROCESS_IDS["leave"],
                "endpoints": [
                    p.PATH_BPM_CHECK_LIMIT,
                    p.PATH_LEAVE_SAVE,
                    p.PATH_BPM_DYNAMIC_SAVE,
                    p.PATH_BPM_SAVE,
                ],
                "duration": f"{days}天{hours}小时{mins}分",
                "wouldSubmit": {k: v for k, v in form_fields.items() if k != "jjlxrdh"},
                "message": "演练模式：本科生请假申请参数已按真实 BPM 协议校验通过，未向智慧学工真实提交。",
            }

        dup_key = _check_duplicate(ctx.session.user_id, self._spec.name, arguments)
        init = await bpm_init_new(self.transport, p.PROCESS_IDS["leave"], user_id)
        apply_info = init["processApplyInfo"]
        business_payload = {
            **form_fields,
            "pkid": apply_info["stsqzjid"],
            "xsid": xsid or user_id,
            "lcslid": apply_info["lcsqid"],
        }
        committed = await bpm_commit(self.transport, init, p.PATH_LEAVE_SAVE, business_payload, user_id)
        _RECENT[dup_key] = time.monotonic()
        return {
            "dryRun": False,
            "submitted": True,
            "duration": f"{days}天{hours}小时{mins}分",
            **committed,
        }


class LeaveApplyCancelTool(Tool):
    def __init__(self, transport: Transport):
        self.transport = transport
        self._spec = ToolSpec(
            "affairs_leave_apply_cancel",
            "撤回本人在智慧学工中尚未办结的本科生请假、销假或续假申请。必须先调用对应查询工具获取 lcsqid，调用后需用户在界面确认。",
            _schema(
                {
                    "service": {
                        "type": "string",
                        "title": "申请类型",
                        "enum": ["leave", "return", "extend"],
                        "description": "leave=请假，return=销假，extend=续假（默认 leave）",
                    },
                    "record_id": {
                        "type": "string",
                        "title": "申请实例编号(lcsqid)",
                        "minLength": 1,
                        "maxLength": 64,
                        "x-editable": False,
                    },
                },
                ["record_id"],
            ),
            label="撤回请假/销假/续假申请",
            auth=REQUIREMENT,
            requires_approval=True,
            risk_level="write",
        )

    @property
    def spec(self):
        return self._spec

    def approval_summary(self, arguments: dict[str, Any]) -> str:
        svc = p.SERVICES[str(arguments.get("service") or "leave")].label
        return f"即将撤回「{svc}」（编号 {arguments.get('record_id', '')}），请确认。"

    async def execute(self, arguments: dict[str, Any], ctx: ToolContext):
        service = str(arguments.get("service") or "leave")
        lcid = p.PROCESS_IDS[service]
        lcsqid = arguments["record_id"].strip()
        payload = {"lcid": lcid, "lcsqid": lcsqid, "flag": "1"}
        if ctx.dry_run:
            return {
                "dryRun": True,
                "submitted": False,
                "endpoint": p.PATH_BPM_WITHDRAW,
                "wouldSubmit": payload,
                "message": "演练模式：撤回参数已通过校验，未向智慧学工真实提交。",
            }
        auth = await relay(
            self.transport, "GET", p.PATH_BPM_WITHDRAW_AUTH, query={"lcid": lcid, "lcsqid": lcsqid}
        )
        if isinstance(auth, dict) and auth.get("withdrawAuth") in (False, 0, "0"):
            raise ToolError("当前审批状态不允许申请人撤回，请到智慧学工查看进度。")
        dup_key = _check_duplicate(ctx.session.user_id, self._spec.name, arguments)
        data = await relay(self.transport, "POST", p.PATH_BPM_WITHDRAW, body=payload)
        if data not in (1, "1", True):
            raise ToolError("撤回请求未生效，请到智慧学工核对状态。")
        _RECENT[dup_key] = time.monotonic()
        return {"dryRun": False, "submitted": True, "lcsqid": lcsqid, "result": data}


# ---------------------------------------------------------------------------
# 3. 本科生_销假申请 (/xglckz/api/sm-holiday/*)
# ---------------------------------------------------------------------------


class LeaveReturnListTool(Tool):
    def __init__(self, transport: Transport):
        self.transport = transport
        self._spec = ToolSpec(
            "affairs_leave_return_list",
            "查询本人当前待销假的已批准请假单（用于获取销假所需的 leave_id）以及历史「本科生_销假申请」记录；传入 lcsqid 可查看销假详情与审批进度。",
            _schema(
                {
                    "page": {"type": "integer", "title": "页码", "minimum": 1, "maximum": 50},
                    "lcsqid": {"type": "string", "title": "销假申请编号", "maxLength": 64},
                },
                [],
            ),
            label="查询待销假记录",
            auth=REQUIREMENT,
        )

    @property
    def spec(self):
        return self._spec

    async def execute(self, arguments: dict[str, Any], ctx: ToolContext):
        user_id, xsid, webvpn, _ = _identity(ctx)
        lcid = p.PROCESS_IDS["return"]
        lcsqid = str(arguments.get("lcsqid") or "").strip()
        if lcsqid:
            approvals = await relay(
                self.transport,
                "GET",
                p.PATH_BPM_APPROVALS,
                query={"processId": lcid, "applicationId": lcsqid},
            )
            params = await relay(
                self.transport,
                "GET",
                p.PATH_BPM_FORM_PARAMS,
                query={
                    "lcid": lcid,
                    "lcsqid": lcsqid,
                    "bpmjdid": "",
                    "personId": "",
                    "isNewDocFlag": "false",
                },
            )
            stsqzjid = (
                str((params.get("processApplyInfo") or {}).get("stsqzjid") or "")
                if isinstance(params, dict)
                else ""
            )
            detail = (
                await relay(self.transport, "GET", p.PATH_RETURN_DETAIL.format(pkid=stsqzjid))
                if stsqzjid
                else None
            )
            return {"lcsqid": lcsqid, "approvals": approvals, "detail": detail}

        page = int(arguments.get("page") or 1)
        unclosed = await relay(
            self.transport, "GET", p.PATH_RETURN_UNCLOSED, query={"sqdxid": xsid or user_id}
        )
        grid = await relay(
            self.transport,
            "POST",
            p.PATH_BPM_GRID,
            body=p.grid_body(
                p.SIGN_BPM_APPLY, page=page, init_params={"sqrbh_EQ": user_id, "lcid_EQ": lcid}
            ),
        )
        rows = grid.get("list", []) if isinstance(grid, dict) else []
        eligible = [
            {
                "leaveId": r.get("QJJLID"),
                "title": r.get("QJMC"),
                "leaveType": r.get("QJLXMC"),
                "scope": r.get("SFXYLXMC"),
                "start": r.get("QJKSSJ"),
                "period": r.get("QJSJ"),
                "duration": r.get("QJSC"),
                "reason": r.get("QJLY"),
            }
            for r in (unclosed if isinstance(unclosed, list) else [])
            if isinstance(r, dict)
        ]
        return {
            "network": "校外 WebVPN" if webvpn else "校内直连",
            "eligibleLeaves": eligible,
            "historyTotal": grid.get("total", len(rows)) if isinstance(grid, dict) else len(rows),
            "history": [_compact_bpm_row(r) for r in rows if isinstance(r, dict)],
        }


class LeaveReturnSubmitTool(Tool):
    def __init__(self, transport: Transport):
        self.transport = transport
        self._spec = ToolSpec(
            "affairs_leave_return_submit",
            "提交「本科生_销假申请」。必须先调用 affairs_leave_return_list 获取待销假的 leave_id（QJJLID）。调用后需用户在界面确认。",
            _schema(
                {
                    "leave_id": {
                        "type": "string",
                        "title": "请假单号(QJJLID)",
                        "minLength": 1,
                        "maxLength": 64,
                        "x-editable": False,
                    },
                    "returned": {"type": "boolean", "title": "是否已返校"},
                    "return_time": {**DATETIME, "title": "实际返校时间"},
                    "remark": _text("销假备注", max_length=500),
                },
                ["leave_id", "return_time"],
            ),
            label="提交本科生销假申请",
            auth=REQUIREMENT,
            requires_approval=True,
            risk_level="write",
        )

    @property
    def spec(self):
        return self._spec

    def approval_summary(self, arguments: dict[str, Any]) -> str:
        return "即将提交「本科生_销假申请」，确认后才会办理，请核对请假单号与实际返校时间。"

    async def execute(self, arguments: dict[str, Any], ctx: ToolContext):
        user_id, xsid, _, _ = _identity(ctx)
        returned = arguments.get("returned", True)
        fxsj = p.normalize_dt(arguments["return_time"])
        form_fields = {
            "qjjlid": arguments["leave_id"].strip(),
            "sffx": "1" if returned else "0",
            "fxsj": fxsj,
            "bz": str(arguments.get("remark") or "").strip(),
        }
        if ctx.dry_run:
            return {
                "dryRun": True,
                "submitted": False,
                "processId": p.PROCESS_IDS["return"],
                "endpoints": [
                    p.PATH_BPM_CHECK_LIMIT,
                    p.PATH_RETURN_SAVE,
                    p.PATH_BPM_DYNAMIC_SAVE,
                    p.PATH_BPM_SAVE,
                ],
                "wouldSubmit": form_fields,
                "message": "演练模式：本科生销假申请参数已按真实 BPM 协议校验通过，未向智慧学工真实提交。",
            }
        dup_key = _check_duplicate(ctx.session.user_id, self._spec.name, arguments)
        init = await bpm_init_new(self.transport, p.PROCESS_IDS["return"], user_id)
        apply_info = init["processApplyInfo"]
        business_payload = {
            **form_fields,
            "pkid": apply_info["stsqzjid"],
            "xsid": xsid or user_id,
            "lcslid": apply_info["lcsqid"],
        }
        committed = await bpm_commit(self.transport, init, p.PATH_RETURN_SAVE, business_payload, user_id)
        _RECENT[dup_key] = time.monotonic()
        return {"dryRun": False, "submitted": True, **committed}


# ---------------------------------------------------------------------------
# 4. 本科生_续假申请 (/xglckz/api/sm-holiday/*)
# ---------------------------------------------------------------------------


class LeaveExtendListTool(Tool):
    def __init__(self, transport: Transport):
        self.transport = transport
        self._spec = ToolSpec(
            "affairs_leave_extend_list",
            "查询本人当前是否符合「本科生_续假申请」条件、唯一可续假的原请假记录（含原结束时间作为续假起始时间）以及历史续假申请记录。",
            _schema(
                {
                    "page": {"type": "integer", "title": "页码", "minimum": 1, "maximum": 50},
                },
                [],
            ),
            label="查询可续假记录",
            auth=REQUIREMENT,
        )

    @property
    def spec(self):
        return self._spec

    async def execute(self, arguments: dict[str, Any], ctx: ToolContext):
        user_id, xsid, webvpn, _ = _identity(ctx)
        lcid = p.PROCESS_IDS["extend"]
        qual = await relay(
            self.transport, "GET", p.PATH_BPM_CHECK_QUAL, query={"zgid": lcid, "id": user_id}
        )
        pre = await relay(self.transport, "POST", p.PATH_EXTEND_PRE, body={"xsid": xsid or user_id})
        original: dict[str, Any] | None = None
        if isinstance(pre, dict) and pre.get("YQJJLID"):
            yqjjlid = str(pre["YQJJLID"])
            detail = await relay(self.transport, "GET", p.PATH_EXTEND_DETAIL.format(pkid=yqjjlid))
            original = {
                "leaveId": yqjjlid,
                "leaveType": pre.get("YQJLXMC"),
                "scope": pre.get("YSFXYLXMC"),
                "period": pre.get("YQJSJFW"),
                "duration": pre.get("YQJSC"),
                "reason": pre.get("YQJLY"),
                "address": pre.get("YSSQ_XXDZ"),
                "originalStart": detail.get("QJKSSJ") if isinstance(detail, dict) else None,
                "originalEnd": detail.get("QJJSSJ") if isinstance(detail, dict) else None,
                "regionCode": detail.get("SSQDM") if isinstance(detail, dict) else pre.get("YSSQDM"),
                "detailAddress": detail.get("XXDZ") if isinstance(detail, dict) else pre.get("YXXDZ"),
            }
        page = int(arguments.get("page") or 1)
        grid = await relay(
            self.transport,
            "POST",
            p.PATH_BPM_GRID,
            body=p.grid_body(
                p.SIGN_BPM_APPLY, page=page, init_params={"sqrbh_EQ": user_id, "lcid_EQ": lcid}
            ),
        )
        rows = grid.get("list", []) if isinstance(grid, dict) else []
        return {
            "network": "校外 WebVPN" if webvpn else "校内直连",
            "eligible": not (isinstance(qual, dict) and str(qual.get("zt")) == "0"),
            "ineligibleReason": qual.get("bfhtj")
            if isinstance(qual, dict) and str(qual.get("zt")) == "0"
            else None,
            "currentLeave": original,
            "historyTotal": grid.get("total", len(rows)) if isinstance(grid, dict) else len(rows),
            "history": [_compact_bpm_row(r) for r in rows if isinstance(r, dict)],
        }


class LeaveExtendSubmitTool(Tool):
    def __init__(self, transport: Transport):
        self.transport = transport
        self._spec = ToolSpec(
            "affairs_leave_extend_submit",
            "提交「本科生_续假申请」。必须先调用 affairs_leave_extend_list 确认资格并获得原请假单号 leave_id 与原结束时间；续假起始时间由系统固定承接原请假结束时间，原请假+续假总时长不能超过 28 天。未传出的类型/去向/地址/联系人默认继承原请假单。",
            _schema(
                {
                    "leave_id": {
                        "type": "string",
                        "title": "原请假单号(YQJJLID)",
                        "minLength": 1,
                        "maxLength": 64,
                        "x-editable": False,
                    },
                    "new_end": {**DATETIME, "title": "续假结束时间"},
                    "reason": _text("续假理由", max_length=1000),
                    "leave_type": {
                        "type": "string",
                        "title": "请假类型（可省略沿用原单）",
                        "enum": list(p.LEAVE_TYPES),
                    },
                    "scope": {
                        "type": "string",
                        "title": "请假去向（可省略沿用原单）",
                        "enum": list(p.LEAVE_SCOPES),
                    },
                    "region_code": {
                        "type": "string",
                        "title": "目标地区代码",
                        "minLength": 2,
                        "maxLength": 32,
                    },
                    "detail_address": _text("详细地址"),
                    "emergency_contact": _text("紧急联系人", max_length=50),
                    "emergency_phone": {
                        "type": "string",
                        "title": "紧急联系人电话",
                        "minLength": 11,
                        "maxLength": 11,
                    },
                },
                ["leave_id", "new_end", "reason"],
            ),
            label="提交本科生续假申请",
            auth=REQUIREMENT,
            requires_approval=True,
            risk_level="write",
        )

    @property
    def spec(self):
        return self._spec

    def approval_summary(self, arguments: dict[str, Any]) -> str:
        return (
            "即将提交「本科生_续假申请」，续假起止将自动衔接原请假结束时间，请核对结束时间与续假理由。"
        )

    async def execute(self, arguments: dict[str, Any], ctx: ToolContext):
        user_id, xsid, _, _ = _identity(ctx)
        yqjjlid = arguments["leave_id"].strip()
        new_end = p.normalize_dt(arguments["new_end"])
        if arguments.get("emergency_phone"):
            _check_phone(arguments["emergency_phone"], "紧急联系人电话")
        if arguments.get("detail_address") and "+" in arguments["detail_address"]:
            raise ToolError("详细地址不能包含 '+' 号。")

        if ctx.dry_run:
            return {
                "dryRun": True,
                "submitted": False,
                "processId": p.PROCESS_IDS["extend"],
                "endpoints": [
                    p.PATH_BPM_CHECK_LIMIT,
                    p.PATH_EXTEND_SAVE,
                    p.PATH_BPM_DYNAMIC_SAVE,
                    p.PATH_BPM_SAVE,
                ],
                "wouldSubmit": {
                    "yqjjlid": yqjjlid,
                    "qjjssj": new_end,
                    "xjly": arguments["reason"].strip(),
                    **(
                        {"qjlxm": p.LEAVE_TYPES[arguments["leave_type"]]}
                        if arguments.get("leave_type")
                        else {}
                    ),
                    **(
                        {"sfxylxdm": p.LEAVE_SCOPES[arguments["scope"]]}
                        if arguments.get("scope")
                        else {}
                    ),
                },
                "message": "演练模式：本科生续假申请参数已按真实 BPM 协议校验通过，未向智慧学工真实提交。",
            }

        orig = await relay(self.transport, "GET", p.PATH_EXTEND_DETAIL.format(pkid=yqjjlid))
        if not isinstance(orig, dict) or not orig.get("QJJSSJ"):
            raise ToolError("未读取到原请假单详情，无法办理续假。")
        start = p.normalize_dt(str(orig["QJJSSJ"]))
        days, hours, mins, ext_total = p.leave_duration(start, new_end)
        if ext_total <= 0:
            raise ToolError(f"续假结束时间必须晚于原请假结束时间（{start}）。")
        orig_total = _parse_original_minutes(orig)
        if orig_total + ext_total > p.MAX_LEAVE_MINUTES:
            raise ToolError("原请假与续假累计时长超过 28 天上限，校方要求通过因公外出申请渠道办理。")

        scope_code = (
            p.LEAVE_SCOPES[arguments["scope"]]
            if arguments.get("scope")
            else str(orig.get("SFXYLXDM") or orig.get("SFXYLX") or "1")
        )
        em_phone = _check_phone(
            str(arguments.get("emergency_phone") or orig.get("JJLXRDH") or ""), "紧急联系人电话"
        )
        em_contact = str(arguments.get("emergency_contact") or orig.get("JJLXR") or "").strip()
        if not em_contact:
            raise ToolError("缺少紧急联系人姓名。")

        dup_key = _check_duplicate(ctx.session.user_id, self._spec.name, arguments)
        init = await bpm_init_new(self.transport, p.PROCESS_IDS["extend"], user_id)
        apply_info = init["processApplyInfo"]
        business_payload = {
            "yqjjlid": yqjjlid,
            "pkid": apply_info["stsqzjid"],
            "xsid": xsid or user_id,
            "lcslid": apply_info["lcsqid"],
            "qjlxm": p.LEAVE_TYPES[arguments["leave_type"]]
            if arguments.get("leave_type")
            else str(orig.get("QJLXM") or "2"),
            "sfxylxdm": scope_code,
            "sfxylx": scope_code,
            "ssqdm": str(arguments.get("region_code") or orig.get("SSQDM") or "").strip(),
            "xxdz": str(arguments.get("detail_address") or orig.get("XXDZ") or "").strip(),
            "qjkssj": start,
            "qjjssj": new_end,
            "qjsct": days,
            "qjscxs": hours,
            "qjscfz": mins,
            "jjlxr": em_contact,
            "jjlxrdh": em_phone,
            "xjly": arguments["reason"].strip(),
        }
        committed = await bpm_commit(self.transport, init, p.PATH_EXTEND_SAVE, business_payload, user_id)
        _RECENT[dup_key] = time.monotonic()
        return {
            "dryRun": False,
            "submitted": True,
            "extendDuration": f"{days}天{hours}小时{mins}分",
            **committed,
        }


def daily_tools(transport: Transport) -> list[Tool]:
    return [
        DailyServicesTool(transport),
        RegionLookupTool(transport),
        LeaveReportListTool(transport),
        LeaveReportSubmitTool(transport),
        LeaveReportBackSchoolTool(transport),
        LeaveApplyListTool(transport),
        LeaveApplySubmitTool(transport),
        LeaveApplyCancelTool(transport),
        LeaveReturnListTool(transport),
        LeaveReturnSubmitTool(transport),
        LeaveExtendListTool(transport),
        LeaveExtendSubmitTool(transport),
    ]
