from typing import Literal, NotRequired, TypedDict

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel

from app.api.access import authenticated
from app.api.adapters import result
from app.core.errors import ApiResponse

router = APIRouter(prefix="/notices", tags=["教学通知"], dependencies=[Depends(authenticated)])


class Notice(BaseModel):
    source: str
    title: str
    date: str
    url: str


class Feed(BaseModel):
    source: str
    status: str
    partial: bool | None = None
    notices: list[Notice]


class Element(TypedDict):
    tag: str
    children: list["str | Element"]
    href: NotRequired[str]
    src: NotRequired[str]
    alt: NotRequired[str]
    colSpan: NotRequired[int]
    rowSpan: NotRequired[int]
    align: NotRequired[Literal["left", "center", "right"]]


class Attachment(TypedDict):
    id: str
    name: str
    url: str


class Article(TypedDict):
    source: str
    id: str
    url: str
    title: str
    date: str
    body: list[str | Element]
    attachments: list[Attachment]
    stale: NotRequired[bool]


class Group(BaseModel):
    src: str
    label: str


@router.get("", response_model_exclude_unset=True)
async def latest(request: Request, response: Response) -> ApiResponse[list[Feed]]:
    return await result(request, response, "feeds")


@router.get("/archive", response_model_exclude_unset=True)
async def archive(request: Request, response: Response) -> ApiResponse[list[Feed]]:
    return await result(request, response, "archive")


@router.get("/{source}/{notice_id}")
async def article(
    request: Request, response: Response, source: str, notice_id: str
) -> ApiResponse[Article]:
    return await result(request, response, "article", args={"source": source, "id": notice_id})


@router.get("/{source}/{notice_id}/groups")
async def groups(
    request: Request, response: Response, source: str, notice_id: str
) -> ApiResponse[list[Group]]:
    return await result(request, response, "groups", args={"source": source, "id": notice_id})


@router.get(
    "/{source}/{notice_id}/attachments/{file_id}",
    response_class=Response,
    responses={200: {"content": {"application/octet-stream": {}}}, 303: {"description": "原站入口"}},
)
async def file(request: Request, response: Response, source: str, notice_id: str, file_id: str):
    return await result(
        request, response, "file", args={"source": source, "id": notice_id, "file": file_id}
    )
