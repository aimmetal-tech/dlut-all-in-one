from typing import Literal, TypedDict

from fastapi import APIRouter, Depends, Request, Response

from app.api.access import authenticated
from app.api.adapters import Input, result
from app.core.errors import ApiResponse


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


router = APIRouter(prefix="/doors/devices", tags=["门禁"], dependencies=[Depends(authenticated)])


class Pin(Input):
    pinned: bool


class Confirmation(Input):
    confirm: Literal[True]


@router.get("")
async def devices(request: Request, response: Response) -> ApiResponse[Devices]:
    return await result(request, response, "doors")


@router.patch("/{device_id}")
async def pin(request: Request, response: Response, device_id: str, body: Pin) -> ApiResponse[Devices]:
    return await result(
        request, response, "doors", method="PATCH", body={"id": device_id, "pinned": body.pinned}
    )


@router.post("/{device_id}/open")
async def open_device(
    request: Request, response: Response, device_id: str, body: Confirmation
) -> ApiResponse[Acceptance]:
    return await result(
        request, response, "doors", method="POST", body={"id": device_id, "confirm": body.confirm}
    )
