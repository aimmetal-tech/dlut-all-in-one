from typing import Literal, NotRequired, TypedDict

from fastapi import APIRouter, Depends, Request, Response
from pydantic import BaseModel

from app.api.access import authenticated
from app.core.errors import ApiResponse, BusinessError, Code, ok

from .article import ArticleError
from .download import AttachmentError
from .feed import notice_ref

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


async def _article(request: Request, source: str, notice_id: str):
    ref = notice_ref(source, notice_id)
    if ref is None:
        raise BusinessError(Code.NOTICE_MISSING)
    try:
        return await request.app.state.notice_articles.get(ref)
    except ArticleError:
        raise BusinessError(Code.NOTICE_READ) from None


@router.get("", response_model_exclude_unset=True)
async def latest(request: Request) -> ApiResponse[list[Feed]]:
    return ok(await request.app.state.notice_feeds.latest())


@router.get("/archive", response_model_exclude_unset=True)
async def archive(request: Request) -> ApiResponse[list[Feed]]:
    return ok(await request.app.state.notice_feeds.archive())


@router.get("/{source}/{notice_id}")
async def article(
    request: Request, response: Response, source: str, notice_id: str
) -> ApiResponse[Article]:
    return ok(await _article(request, source, notice_id))


@router.get("/{source}/{notice_id}/groups")
async def groups(
    request: Request, response: Response, source: str, notice_id: str
) -> ApiResponse[list[Group]]:
    item = await _article(request, source, notice_id)
    return ok(await request.app.state.notice_groups.get(item))


@router.get(
    "/{source}/{notice_id}/attachments/{file_id}",
    response_class=Response,
    responses={200: {"content": {"application/octet-stream": {}}}, 303: {"description": "原站入口"}},
)
async def file(request: Request, response: Response, source: str, notice_id: str, file_id: str):
    try:
        item = await _article(request, source, notice_id)
    except BusinessError as exc:
        if exc.code is Code.NOTICE_READ:
            raise BusinessError(Code.ATTACHMENT) from None
        raise
    selected = next((entry for entry in item["attachments"] if entry["id"] == file_id), None)
    if selected is None:
        raise BusinessError(Code.NOTICE_MISSING)
    try:
        return await request.app.state.notice_archive.fetch(selected, item)
    except (AttachmentError, TimeoutError, OSError):
        raise BusinessError(Code.ATTACHMENT) from None
