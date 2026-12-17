from dataclasses import dataclass
from enum import Enum, unique
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse


class ApiResponse[T](BaseModel):
    errcode: int
    errmsg: str
    data: T


def ok[T](data: T) -> ApiResponse[T]:
    return ApiResponse(errcode=0, errmsg="success", data=data)


@dataclass(frozen=True)
class Spec:
    number: int
    status: int
    message: str
    action: str = "display"


@unique
class Code(Enum):
    INVALID = Spec(100001, 422, "请检查输入内容。")
    FORBIDDEN = Spec(100002, 403, "无权执行此操作。")
    NOT_FOUND = Spec(100003, 404, "请求的资源不存在。")
    LIMITED = Spec(100004, 429, "请求过于频繁，请稍后重试。")
    METHOD = Spec(100005, 405, "该资源不支持此操作。")
    MEDIA = Spec(100006, 415, "请使用 JSON 请求。")
    MALFORMED = Spec(100007, 400, "请求格式错误。")
    UNAVAILABLE = Spec(100008, 503, "服务暂不可用，请稍后重试。")
    UPSTREAM = Spec(100009, 502, "暂时无法连接上游服务。")
    TIMEOUT = Spec(100010, 504, "请求超时，请稍后重试。")
    CONFLICT = Spec(100011, 409, "数据已变化，请刷新后重试。", "reload")
    INTERNAL = Spec(100099, 500, "服务端内部错误")
    SITE_EXPIRED = Spec(110001, 401, "请先登录工具箱。", "sign_in")
    SITE_INVALID = Spec(110002, 401, "用户名或密码错误。")
    USER_TAKEN = Spec(110003, 409, "该用户名已被使用。")
    INVITE_INVALID = Spec(110004, 400, "邀请码无效、已使用或已过期。")
    SIGNED_IN = Spec(110005, 409, "请先退出当前工具箱账号。")
    INVITE_CHANGED = Spec(110006, 409, "邀请码不存在或已失效。", "reload")
    ADMIN_EXISTS = Spec(110007, 409, "管理员已注册，请在账号管理中生成邀请码。")
    SCHOOL_REQUIRED = Spec(120001, 401, "请先登录大工。", "school_login")
    SCHOOL_RECOVER = Spec(120002, 401, "大工登录需要恢复。", "recover_read")
    SCHOOL_EXPIRED = Spec(120003, 401, "大工会话已失效，请重新登录。", "school_login")
    CAPTCHA = Spec(120004, 400, "验证码错误或已失效。")
    SCHOOL_UNAVAILABLE = Spec(120005, 502, "学校认证服务暂时不可用，请稍后重试。")
    SCHOOL_STEP = Spec(120006, 400, "请按当前登录步骤继续。")
    SCHOOL_CREDENTIALS = Spec(120007, 400, "账号或密码有误，请重新输入。")
    CAMPUS_DENIED = Spec(130001, 403, "教务授权失效。")
    CAMPUS_UNAVAILABLE = Spec(130002, 502, "暂时无法读取学校数据。")
    CAMPUS_INVALID = Spec(130003, 400, "查询参数无效。")
    DOOR_EXPIRED = Spec(140001, 409, "设备列表已过期，请刷新设备。", "reload")
    DOOR_UNAVAILABLE = Spec(140002, 409, "设备不可操作。")
    DOOR_UNKNOWN = Spec(140003, 502, "开门结果未知，请核对现场状态。", "verify")
    NOTICE_MISSING = Spec(150001, 404, "通知地址无效。")
    NOTICE_READ = Spec(150002, 502, "暂时无法读取通知正文。")
    ATTACHMENT = Spec(150003, 502, "暂时无法下载附件，请从学校原文下载。")
    CONVERSATION_CONFLICT = Spec(160001, 409, "对话已在其他页面更新，本次操作未生效。", "reload")
    MODEL_DISABLED = Spec(160002, 503, "智能助手尚未配置。")
    CHAT_TIMEOUT = Spec(160003, 504, "回答超时，请重试。")
    CHAT_FAILED = Spec(160004, 502, "暂时无法完成回答，请重试。")
    AGENT_INTERRUPTED = Spec(160005, 409, "当前对话有待确认的操作，请先处理。", "reload")
    INTERRUPT_EXPIRED = Spec(160006, 409, "待确认的操作已过期或已变化，请重新发起。", "reload")
    MATTER_CHANGED = Spec(170001, 409, "事项已变化，请刷新后重试。", "reload")
    FOLLOW_CHANGED = Spec(170002, 409, "关注列表已变化，请刷新。", "reload")
    QQ_OCCUPIED = Spec(170003, 409, "该 QQ 号已被其他账号绑定。")
    QQ_DISABLED = Spec(170004, 503, "QQ 机器人未配置。")
    QQ_OFFLINE = Spec(170005, 409, "尚无 QQ 机器人接入，请稍后刷新。")
    QQ_BOUND = Spec(170006, 409, "当前账号已绑定 QQ，请先解绑。")
    SUGGESTION_CHANGED = Spec(170007, 409, "建议已变化，请刷新。", "reload")
    RULE_CONFLICT = Spec(180001, 409, "规则状态已更新。", "reload")
    EXTRACTION_CHANGED = Spec(180002, 409, "任务已恢复或通知已更新，请刷新后查看。", "reload")


BY_NUMBER = {item.value.number: item for item in Code}
if len(BY_NUMBER) != len(Code):
    raise RuntimeError("业务码重复。")


class BusinessError(Exception):
    def __init__(
        self,
        code: Code,
        *,
        message: str | None = None,
        data: Any = None,
        headers: dict[str, str] | None = None,
    ):
        super().__init__(code.name)
        self.code = code
        self.body = ApiResponse(
            errcode=code.value.number, errmsg=message or code.value.message, data=data
        )
        self.headers = headers or {}
        if code is Code.SITE_EXPIRED:
            self.headers["X-Site-Session"] = "expired"

    def response(self):
        return JSONResponse(
            self.body.model_dump(mode="json"), self.code.value.status, headers=self.headers
        )


HTTP_CODES = {
    400: Code.MALFORMED,
    401: Code.SITE_EXPIRED,
    403: Code.FORBIDDEN,
    404: Code.NOT_FOUND,
    405: Code.METHOD,
    409: Code.CONFLICT,
    415: Code.MEDIA,
    422: Code.INVALID,
    429: Code.LIMITED,
    500: Code.INTERNAL,
    502: Code.UPSTREAM,
    503: Code.UNAVAILABLE,
    504: Code.TIMEOUT,
}


def register_handlers(app: FastAPI):
    @app.exception_handler(BusinessError)
    async def business(_: Request, exc: BusinessError):
        return exc.response()

    @app.exception_handler(RequestValidationError)
    async def validation(_: Request, exc: RequestValidationError):
        bad_json = any(issue["type"] == "json_invalid" for issue in exc.errors())
        return BusinessError(Code.MALFORMED if bad_json else Code.INVALID).response()

    @app.exception_handler(HTTPException)
    async def http(_: Request, exc: HTTPException):
        headers = dict(exc.headers or {})
        return BusinessError(HTTP_CODES.get(exc.status_code, Code.INTERNAL), headers=headers).response()
