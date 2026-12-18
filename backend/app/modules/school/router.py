from typing import Literal, NotRequired, TypedDict

import httpx
from fastapi import APIRouter, Request, Response
from pydantic import Field

from app.api.access import CurrentUser, site_active
from app.api.models import Input
from app.core.errors import ApiResponse, BusinessError, Code, ok
from app.modules.campus.schemas import StudentProfile

from .cas import image_type
from .errors import AuthError


class SchoolStatus(TypedDict):
    stage: Literal["idle", "credentials", "sms", "device", "saved", "expired"]
    webCaptcha: NotRequired[Literal[True]]
    captcha: NotRequired[bool]
    resendAt: NotRequired[int]
    relogin: NotRequired[Literal[True]]
    profile: NotRequired[StudentProfile]


Payload = ApiResponse[SchoolStatus]

router = APIRouter(prefix="/school/session", tags=["大工登录"])


class Credentials(Input):
    username: str = Field(min_length=1)
    password: str = Field(min_length=1)
    method: Literal["web", "whistle"] = "web"
    code: str | None = None


class Verification(Input):
    code: str = Field(min_length=1)


class Restore(Input):
    version: str = Field(min_length=1)


class Device(Input):
    trust: bool


def _failure(error, session, *, status_read):
    status = {key: value for key, value in session.status().items() if key != "error"}
    headers = {"X-Account-Version": session.version} if session.version else {}
    message, relogin = error.feedback(bool(session.version))
    if relogin:
        status["relogin"] = True
    if relogin or error.reason in {"whistleExpired", "expired"}:
        code = Code.SCHOOL_EXPIRED
    elif error.unavailable:
        code = Code.SCHOOL_UNAVAILABLE
        if status_read and status["stage"] == "saved" and session.version and session.profile:
            status["profile"] = session.profile
    elif error.reason in {"captcha", "smsCaptcha", "sms", "webCaptchaRequired"}:
        code = Code.CAPTCHA
    elif error.reason == "credentials":
        code = Code.SCHOOL_CREDENTIALS
    else:
        code = Code.SCHOOL_STEP
    return BusinessError(code, message=message, data=status, headers=headers)


async def step(request, response, user, action, data: Input | None = None):
    body = data.model_dump(exclude_none=True) if data else {}
    session = request.app.state.school_accounts.account(user.id)
    session.sequence += 1
    order = session.sequence

    async def active():
        return await site_active(request, user.id)

    async with session.lock:
        if not await active():
            raise BusinessError(Code.SITE_EXPIRED)
        version = body.get("version") if action == "restore" else None
        previous = session.recovered
        if (version and previous and order <= previous[0] and version == previous[1]):
            status, headers, error = previous[2]
        else:
            session.recovered = None
            status = error = None
            headers = {}
            try:
                if action == "logout":
                    await session.clear(active)
                else:
                    await session.restore(active if action == "status" else None)
                    if action == "image":
                        content = await session.captcha()
                        if not await active():
                            raise BusinessError(Code.SITE_EXPIRED)
                        return Response(content, media_type=image_type(content) or "image/jpeg")
                    if action != "status":
                        if "code" in body and action != "credentials" and not body["code"].strip():
                            raise AuthError("changed")
                        await session.submit(action, body, active)
                status = session.status()
                if status.get("relogin"):
                    raise AuthError("whistleExpired")
                if session.version:
                    headers["X-Account-Version"] = session.version
                if action == "status" and session.profile:
                    status["profile"] = session.profile
            except AuthError as exc:
                error = _failure(exc, session, status_read=action == "status")
            except (httpx.HTTPError, TimeoutError):
                error = _failure(
                    AuthError("verification", unavailable=True), session, status_read=action == "status"
                )
            except OSError:
                error = BusinessError(Code.INTERNAL, message="暂时无法读写登录信息，请稍后重试。")
            if version and order < session.sequence and await active():
                session.recovered = (session.sequence, version, (status, headers, error))
        if not await active():
            raise BusinessError(Code.SITE_EXPIRED)
        if error:
            raise error
        response.headers.update(headers)
        return ok(status)


@router.get("")
async def status(request: Request, response: Response, user: CurrentUser) -> Payload:
    return await step(request, response, user, "status")


@router.post("")
async def start(request: Request, response: Response, user: CurrentUser) -> Payload:
    return await step(request, response, user, "start")


@router.delete("")
async def logout(request: Request, response: Response, user: CurrentUser) -> Payload:
    return await step(request, response, user, "logout")


@router.post("/cancel")
async def cancel(request: Request, response: Response, user: CurrentUser) -> Payload:
    return await step(request, response, user, "cancel")


@router.post("/credentials")
async def credentials(request: Request, response: Response, body: Credentials, user: CurrentUser) -> Payload:
    return await step(request, response, user, "credentials", body)


@router.get(
    "/captcha",
    response_class=Response,
    responses={200: {"content": {"image/jpeg": {}, "image/png": {}}}},
)
async def image(request: Request, response: Response, user: CurrentUser):
    return await step(request, response, user, "image")


@router.post("/captcha")
async def verify_image(request: Request, response: Response, body: Verification, user: CurrentUser) -> Payload:
    return await step(request, response, user, "captcha", body)


@router.post("/sms/requests")
async def send_sms(request: Request, response: Response, body: Verification, user: CurrentUser) -> Payload:
    return await step(request, response, user, "sendSMS", body)


@router.post("/sms")
async def sms(request: Request, response: Response, body: Verification, user: CurrentUser) -> Payload:
    return await step(request, response, user, "sms", body)


@router.post("/device")
async def device(request: Request, response: Response, body: Device, user: CurrentUser) -> Payload:
    return await step(request, response, user, "device", body)


@router.post("/restore")
async def restore(request: Request, response: Response, body: Restore, user: CurrentUser) -> Payload:
    return await step(request, response, user, "restore", body)
