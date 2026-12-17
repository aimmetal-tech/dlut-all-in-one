"""Transport, ToolAuth and BPM workflow execution helpers for 智慧学工「日常服务」.

The Node subprocess owns the school session (CAS/WebVPN cookies). Python only asks it, per request,
to check the session or to relay one request to dutxg.dlut.edu.cn. No cookie or password crosses over.
"""

from __future__ import annotations

import json
import time
from collections.abc import Callable
from typing import Any, Protocol

from app.modules.agent.runtime import (
    AuthChallenge,
    AuthExpiredError,
    AuthGrant,
    AuthRequirement,
    Session,
    ToolError,
)

from . import protocol as p

PROVIDER = "dlut_affairs"
REQUIREMENT = AuthRequirement(PROVIDER, "daily_services")


class Transport(Protocol):
    async def call(self, action: str, **payload: Any) -> dict[str, Any]: ...


class NodeTransport:
    """Relays to the Node runtime with the caller's own site cookie headers."""

    def __init__(self, runtime, headers: dict[str, str]):
        self.runtime, self.headers = runtime, headers

    async def call(self, action, **payload):
        data = await self.runtime.call(
            "affairs",
            headers=self.headers,
            args={},
            query="",
            method="POST",
            body={"action": action, **payload},
        )
        if not isinstance(data, dict):
            raise ToolError("智慧学工暂时不可用，请稍后重试。")
        return data


class MockTransport:
    """Scriptable transport for tests (supports static responses or dynamic handler)."""

    def __init__(
        self,
        signed_in: bool = True,
        catalog: list[dict[str, Any]] | None = None,
        responses: dict[tuple[str, str], Any] | None = None,
        handler: Callable[[str, str, dict[str, Any], Any], Any] | None = None,
        *,
        webvpn: bool = False,
        user_id: str = "20240001",
        xsid: str = "xs-demo-1",
        phone: str = "13800138000",
    ):
        self.signed_in = signed_in
        self.catalog = catalog or []
        self.responses = responses or {}
        self.handler = handler
        self.webvpn = webvpn
        self.user_id = user_id
        self.xsid = xsid
        self.phone = phone
        self.requests: list[dict[str, Any]] = []
        self.invalidated = 0

    async def call(self, action, **payload):
        if action == "check":
            if not self.signed_in:
                return {"ok": False, "reason": "required"}
            return {
                "ok": True,
                "version": "v1",
                "webvpn": self.webvpn,
                "userId": self.user_id,
                "xsid": self.xsid,
                "role": "student",
                "phone": self.phone,
            }
        if action == "invalidate":
            self.invalidated += 1
            self.signed_in = False
            return {"ok": True}
        if not self.signed_in:
            return {"ok": False, "reason": "expired"}
        if action == "catalog":
            return {"ok": True, "webvpn": self.webvpn, "apps": self.catalog}
        self.requests.append(payload)
        method, path = payload["method"], payload["path"]
        if self.handler is not None:
            return {
                "ok": True,
                "webvpn": self.webvpn,
                "data": self.handler(method, path, payload.get("query") or {}, payload.get("body")),
            }
        return {"ok": True, "webvpn": self.webvpn, "data": self.responses.get((method, path), {})}


class AffairsAuthProvider:
    name = PROVIDER

    def __init__(self, transport: Transport):
        self.transport = transport

    def _challenge(self, reason: str) -> AuthChallenge:
        expired = reason in {"expired", "damaged", "reauthenticate"}
        return AuthChallenge(
            PROVIDER,
            "school_login",
            "需要重新登录大工" if expired else "需要登录大工",
            "大工登录已失效，请先在「账号管理」重新登录，然后点击继续。"
            if expired
            else "请先在「账号管理」使用大工统一身份认证登录，然后点击继续。",
            metadata={"reason": reason, "href": "/account"},
        )

    async def check(self, session: Session, requirement: AuthRequirement) -> AuthGrant | None:
        result = await self.transport.call("check")
        if not result.get("ok"):
            return None
        return AuthGrant(
            PROVIDER,
            requirement.scope,
            session.user_id,
            metadata={
                "version": result.get("version"),
                "webvpn": bool(result.get("webvpn")),
                "userId": str(result.get("userId") or ""),
                "xsid": str(result.get("xsid") or ""),
                "role": str(result.get("role") or "student"),
                "phone": str(result.get("phone") or ""),
            },
        )

    async def begin(self, session, requirement):
        grant = await self.check(session, requirement)
        if grant:
            return grant
        return self._challenge("required")

    async def advance(self, session, requirement, action, data):
        grant = await self.check(session, requirement)
        return grant or self._challenge("required")

    async def invalidate(self, session, requirement):
        await self.transport.call("invalidate")


async def relay(
    transport: Transport,
    method: str,
    path: str,
    *,
    query: dict[str, Any] | None = None,
    body: Any = None,
    headers: dict[str, str] | None = None,
) -> Any:
    """One upstream request. A dead session becomes AuthExpiredError so the executor can recover."""
    result = await transport.call(
        "request", method=method, path=path, query=query or {}, body=body, headers=headers or {}
    )
    if result.get("ok"):
        return result.get("data")
    if result.get("reason") in {"required", "expired"}:
        raise AuthExpiredError
    raise ToolError(str(result.get("message") or "智慧学工暂时无法完成请求，请稍后重试。"))


def _parse_json_field(raw: Any, default: Any) -> Any:
    if isinstance(raw, str) and raw.strip():
        try:
            return json.loads(raw)
        except ValueError:
            return default
    return raw if raw is not None else default


def _extract_approver_ids(data: Any) -> list[str]:
    if isinstance(data, list):
        out: list[str] = []
        for item in data:
            if isinstance(item, dict):
                uid = item.get("USERID") or item.get("userId") or item.get("id") or item.get("VALUE")
                if uid:
                    out.append(str(uid))
            elif isinstance(item, str) and item:
                out.append(item)
        return out
    if isinstance(data, dict):
        for key in ("list", "users", "userList", "data"):
            if isinstance(data.get(key), list):
                return _extract_approver_ids(data[key])
    return []


async def bpm_init_new(transport: Transport, lcid: str, user_id: str) -> dict[str, Any]:
    """Fetch new-document BPM form params, eligibility, and next-node approver routing."""
    params = await relay(
        transport,
        "GET",
        p.PATH_BPM_FORM_PARAMS,
        query={
            "lcid": lcid,
            "lcsqid": "",
            "bpmjdid": "T10001",
            "personId": "",
            "isNewDocFlag": "true",
        },
    )
    if not isinstance(params, dict) or str(params.get("code")) != "1":
        raise ToolError("无法初始化该申请流程，请稍后重试。")
    if params.get("end") == 1:
        raise ToolError("该申请流程当前已结束或不在开放时段。")
    qual = await relay(
        transport,
        "GET",
        p.PATH_BPM_CHECK_QUAL,
        query={"zgid": lcid, "id": user_id},
    )
    if isinstance(qual, dict) and str(qual.get("zt")) == "0":
        reason = str(qual.get("bfhtj") or "当前不符合该申请的办理条件。")
        raise ToolError(reason)
    apply_info = dict(params.get("processApplyInfo") or {})
    lcsqid = str(apply_info.get("lcsqid") or "")
    if not lcsqid or not apply_info.get("stsqzjid"):
        raise ToolError("流程初始化缺少实例编号，请稍后重试。")

    task = await relay(
        transport,
        "GET",
        p.PATH_BPM_TASK_FORM,
        query={"_t": int(time.time()), "processId": lcid, "docUnid": lcsqid},
    )
    if not isinstance(task, dict):
        raise ToolError("无法读取流程审批节点配置。")
    next_nodes = _parse_json_field(task.get("nextNodeConfig"), [])
    current_cfg = _parse_json_field(task.get("currentNodeConfig"), {})
    if not isinstance(next_nodes, list) or not next_nodes:
        raise ToolError("未找到下一审批节点，请到智慧学工网页提交。")
    next_node = next(
        (n for n in next_nodes if str(n.get("GatewayType_DefaultChecked")).lower() == "true"),
        next_nodes[0],
    )
    next_node_id = str(next_node.get("NODEID") or "")
    approvers = [u for u in str(next_node.get("SelectUseridList") or "").split(",") if u]
    if not approvers and next_node_id:
        node_meta = await relay(
            transport,
            "GET",
            p.PATH_BPM_NODE_INFO,
            query={"lcid": lcid, "bpmjdid": next_node_id},
        )
        mode = str(node_meta.get("shrhqfsdm") or "") if isinstance(node_meta, dict) else ""
        sqdxid = str(apply_info.get("sqdxid") or user_id)
        if mode in {"01", "02", "04", "05"}:
            raw_users = await relay(
                transport,
                "GET",
                p.PATH_BPM_NEXT_NODE,
                query={"jdid": next_node_id, "lcid": lcid, "sqdxid": sqdxid},
            )
            approvers = _extract_approver_ids(raw_users)
        elif mode == "03" and isinstance(node_meta, dict) and node_meta.get("shrhqgz"):
            custom = str(node_meta["shrhqgz"]).lstrip("/")
            raw_users = await relay(
                transport,
                "GET",
                f"/xglckz/{custom}",
                query={"jdid": next_node_id, "lcid": lcid, "sqdxid": sqdxid},
            )
            approvers = _extract_approver_ids(raw_users)
    next_user_list = ",".join(f"{uid}${next_node_id}" for uid in approvers)
    current_node_id = str(task.get("currentNodeId") or "T10001")
    current_node_name = str(
        (current_cfg.get("NODENAME") if isinstance(current_cfg, dict) else None)
        or task.get("currentNodeName")
        or "申请"
    )
    bpm_apply = {
        "docUnid": lcsqid,
        "WF_docUnid": lcsqid,
        "processId": lcid,
        "WF_processId": lcid,
        "nextNodeId": next_node_id,
        "WF_nextNodeId": next_node_id,
        "nextUserList": next_user_list,
        "WF_nextUserList": next_user_list,
        "appId": str(task.get("appId") or "xgxt"),
        "currentNodeId": current_node_id,
        "currentNodeName": current_node_name,
        "isNewDocFlag": "true",
        "isFirstNodeFlag": str(task.get("isFirstNodeFlag") or "true"),
        "WF_CopyUserList": "",
        "copyUserId": "",
        "WF_Remark": "",
        "remark": "",
        "WF_Remark_Sign": "",
        "remarkSign": "",
        "auditTogether": "0",
        "docStatus": task.get("status") or "",
    }
    return {
        "params": params,
        "processInfo": params.get("processInfo") or {},
        "processApplyInfo": apply_info,
        "jdInfo": params.get("jdInfo") or {},
        "bpmApplyInfo": bpm_apply,
        "initType": next_node.get("initType") or "",
    }


async def bpm_commit(
    transport: Transport,
    init: dict[str, Any],
    save_path: str,
    business_payload: dict[str, Any],
    user_id: str,
) -> dict[str, Any]:
    """Execute the verified 5-step BPM submit sequence."""
    apply_info = init["processApplyInfo"]
    jd_info = init["jdInfo"]
    bpm_apply = init["bpmApplyInfo"]
    lcsqid = str(apply_info["lcsqid"])

    # 1. checkApplyLimit
    limit_res = await relay(
        transport,
        "POST",
        p.PATH_BPM_CHECK_LIMIT,
        body={"processApplyInfo": apply_info, "spzt": apply_info.get("spzt") or "1"},
    )
    if isinstance(limit_res, dict) and limit_res.get("code") not in (0, "0", None):
        raise ToolError(
            str(limit_res.get("msg") or limit_res.get("message") or "当前不满足申请次数或时段限制。")
        )

    # 2. Save custom business form (saveQjsq / saveXjsq / saveXjSq)
    await relay(transport, "POST", save_path, body=business_payload)

    # 3. Save dynamic form container (no editable dynamic fields modified)
    await relay(
        transport,
        "POST",
        p.PATH_BPM_DYNAMIC_SAVE,
        body={
            "onedto": [],
            "manydto": [],
            "rwid": init["params"].get("rwid"),
            "userId": user_id,
            "jdid": jd_info.get("jdid") or "",
            "lcslid": lcsqid,
        },
    )

    # 4. Optional branch-condition formData hook (e.g. leave days calculation)
    save_body: dict[str, Any] = {
        "bpmApplyInfo": bpm_apply,
        "processApplyInfo": apply_info,
        "isNewDocFlag": "true",
        "initType": init["initType"],
        "spzt": "1",
    }
    branch_api = jd_info.get("fzbdsjjk")
    if isinstance(branch_api, str) and branch_api.strip():
        branch_path = "/xglckz/" + branch_api.lstrip("/")
        branch_res = await relay(transport, "POST", branch_path, body={**apply_info})
        if isinstance(branch_res, dict) and "formData" in branch_res:
            save_body["formData"] = branch_res["formData"]

    # 5. Final BPM process commit (expects data.code === 0)
    commit_res = await relay(transport, "POST", p.PATH_BPM_SAVE, body=save_body)
    if not isinstance(commit_res, dict) or commit_res.get("code") not in (0, "0"):
        msg = (
            commit_res.get("msg") or commit_res.get("message") if isinstance(commit_res, dict) else None
        )
        raise ToolError(str(msg or "流程提交未成功，请到智慧学工核对状态。"))
    return {"lcsqid": lcsqid, "stsqzjid": apply_info.get("stsqzjid"), "result": commit_res}
