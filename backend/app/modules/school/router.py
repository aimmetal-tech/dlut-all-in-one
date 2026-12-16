from typing import Literal, NotRequired, TypedDict

from fastapi import APIRouter, Depends, Request, Response
from pydantic import Field

from app.api.access import authenticated
from app.api.adapters import Input, result
from app.core.errors import ApiResponse
from app.modules.campus.schemas import StudentProfile


class SchoolStatus(TypedDict):
    stage: Literal["idle", "credentials", "sms", "device", "saved", "expired"]
    webCaptcha: NotRequired[Literal[True]]
    captcha: NotRequired[bool]
    resendAt: NotRequired[int]
    relogin: NotRequired[Literal[True]]
    profile: NotRequired[StudentProfile]


Payload = ApiResponse[SchoolStatus]

router = APIRouter(prefix="/school/session", tags=["大工登录"], dependencies=[Depends(authenticated)])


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


async def step(request, response, action, data: Input | None = None):
    body = data.model_dump(exclude_none=True) if data else {}
    return await result(request, response, "school", method="POST", body={"action": action, **body})


@router.get("")
async def status(request: Request, response: Response) -> Payload:
    return await result(request, response, "school")


@router.post("")
async def start(request: Request, response: Response) -> Payload:
    return await step(request, response, "start")


@router.delete("")
async def logout(request: Request, response: Response) -> Payload:
    return await result(request, response, "school", method="DELETE")


@router.post("/cancel")
async def cancel(request: Request, response: Response) -> Payload:
    return await step(request, response, "cancel")


@router.post("/credentials")
async def credentials(request: Request, response: Response, body: Credentials) -> Payload:
    return await step(request, response, "credentials", body)


@router.get(
    "/captcha",
    response_class=Response,
    responses={200: {"content": {"image/jpeg": {}, "image/png": {}}}},
)
async def image(request: Request, response: Response):
    return await result(request, response, "school", args={"image": True})


@router.post("/captcha")
async def verify_image(request: Request, response: Response, body: Verification) -> Payload:
    return await step(request, response, "captcha", body)


@router.post("/sms/requests")
async def send_sms(request: Request, response: Response, body: Verification) -> Payload:
    return await step(request, response, "sendSMS", body)


@router.post("/sms")
async def sms(request: Request, response: Response, body: Verification) -> Payload:
    return await step(request, response, "sms", body)


@router.post("/device")
async def device(request: Request, response: Response, body: Device) -> Payload:
    return await step(request, response, "device", body)


@router.post("/restore")
async def restore(request: Request, response: Response, body: Restore) -> Payload:
    return await step(request, response, "restore", body)
