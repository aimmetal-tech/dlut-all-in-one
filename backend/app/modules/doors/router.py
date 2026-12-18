from typing import Literal, TypedDict

from fastapi import APIRouter, Request

from app.api.access import CurrentUser, site_active
from app.api.models import Input
from app.core.errors import ApiResponse, ok


class DoorDevice(TypedDict):
    id: str
    name: str
    online: bool
    canOpen: bool
    pinned: bool
    canPin: bool


class Devices(TypedDict):
    devices: list[DoorDevice]


class Acceptance(TypedDict):
    message: str


router = APIRouter(prefix="/doors/devices", tags=["门禁"])


class Pin(Input):
    pinned: bool


class Confirmation(Input):
    confirm: Literal[True]


@router.get("")
async def devices(request: Request, user: CurrentUser) -> ApiResponse[Devices]:
    return await _request(request, user)


@router.patch("/{device_id}")
async def pin(request: Request, user: CurrentUser, device_id: str, body: Pin) -> ApiResponse[Devices]:
    return await _request(request, user, device_id, operation="pin", pinned=body.pinned)


@router.post("/{device_id}/open")
async def open_device(
    request: Request, user: CurrentUser, device_id: str, body: Confirmation
) -> ApiResponse[Acceptance]:
    return await _request(request, user, device_id, operation="open")


async def _request(request, user, *args, **kwargs):
    session = request.app.state.school_accounts.account(user.id)
    data = await request.app.state.doors.request(session, lambda: site_active(request, user.id), *args, **kwargs)
    return ok(data)
