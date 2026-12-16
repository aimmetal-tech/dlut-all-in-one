from typing import Literal

from fastapi import APIRouter, Request, Response
from pydantic import BaseModel, ConfigDict

from app.api.access import Admin, CurrentUser, User, lookup, origin
from app.core.errors import ApiResponse, BusinessError, Code, ok

from .service import LIFETIME

router = APIRouter(prefix="/site", tags=["工具箱账号"])
admin = APIRouter(prefix="/admin/invites", tags=["管理员 · 邀请码"])


class Login(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    username: str
    password: str


class Registration(Login):
    invite: str


class Invite(BaseModel):
    id: str
    hint: str
    createdAt: int
    expiresAt: int
    state: Literal["active", "used", "expired", "revoked"]


class InviteList(BaseModel):
    invites: list[Invite]
    code: str | None = None


async def guest(request: Request):
    name = origin(request)
    if await lookup(request.app.state.db, request.cookies.get(name)):
        raise BusinessError(Code.SIGNED_IN)
    return name


def establish(response: Response, name: str, token: str):
    response.set_cookie(
        name, token, max_age=LIFETIME if token else 0, httponly=True, samesite="lax", path="/"
    )
    return ok(None)


@router.post("/registrations", status_code=201)
async def register(request: Request, response: Response, body: Registration) -> ApiResponse[None]:
    name = await guest(request)
    return establish(response, name, await request.app.state.accounts.register(**body.model_dump()))


@router.post("/session")
async def login(request: Request, response: Response, body: Login) -> ApiResponse[None]:
    name = await guest(request)
    return establish(response, name, await request.app.state.accounts.login(**body.model_dump()))


@router.get("/session")
async def session(user: CurrentUser) -> ApiResponse[User]:
    return ok(user)


@router.delete("/session")
async def logout(request: Request, response: Response, user: CurrentUser) -> ApiResponse[None]:
    name = origin(request)
    await request.app.state.accounts.logout(request.cookies[name])
    return establish(response, name, "")


@admin.get("", response_model_exclude_none=True)
async def invites(request: Request, user: Admin) -> ApiResponse[InviteList]:
    return ok(await request.app.state.accounts.list_invites())


@admin.post("", status_code=201)
async def issue(request: Request, user: Admin) -> ApiResponse[InviteList]:
    accounts = request.app.state.accounts
    return ok(await accounts.list_invites(await accounts.issue(user.id)))


@admin.delete("/{invite_id}", response_model_exclude_none=True)
async def revoke(request: Request, user: Admin, invite_id: str) -> ApiResponse[InviteList]:
    accounts = request.app.state.accounts
    await accounts.revoke(invite_id)
    return ok(await accounts.list_invites())
