import asyncio
import os
import re
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager
from hashlib import sha256
from pathlib import Path
from time import time_ns
from urllib.parse import parse_qs, urlsplit

import httpx
from bs4 import BeautifulSoup

from .article import _url
from .captcha import recognize_captcha
from .feed import SOURCES

CONTENT_PATH = "/system/_content/download.jsp"
VERIFY_IMAGE = "/system/resource/js/filedownload/createimage.jsp"
MAX_VERIFICATION = 64 * 1024
VERIFY_ATTEMPTS = 4
HTML = re.compile(rb"<!doctype\s+html|<html\b|<input[^>]*codeValue", re.IGNORECASE)


class AttachmentError(Exception):
    pass


def verified_url(file: dict, source: str, referer: str):
    origin = SOURCES[source].origin
    if not _url(referer, referer, origin) or not _url(file["url"], referer, origin):
        raise AttachmentError("附件不属于当前通知")
    parsed = urlsplit(file["url"])
    args = parse_qs(parsed.query)
    if (
        parsed.path != CONTENT_PATH
        or args.get("wbfileid") != [file["id"]]
        or args.get("urltype") != ["news.DownloadAttachUrl"]
    ):
        raise AttachmentError("附件不属于当前通知")
    return file["url"]


def _is_html(response: httpx.Response):
    return "text/html" in response.headers.get("content-type", "").lower()


async def _limited(response: httpx.Response, limit: int):
    data = bytearray()
    async for block in response.aiter_bytes():
        if len(data) + len(block) > limit:
            raise AttachmentError("验证响应超出大小限制")
        data.extend(block)
    return bytes(data)


async def _challenge(response: httpx.Response):
    if not _is_html(response):
        return False
    body = await _limited(response, 256 * 1024)
    soup = BeautifulSoup(body, "lxml")
    title = soup.find("title")
    if (
        title is not None
        and title.get_text(strip=True) == "附件下载"
        and soup.select_one('input[name="codeValue"]')
    ):
        return True
    raise AttachmentError("原站返回了网页")


class AttachmentDownload:
    def __init__(self, transport: httpx.AsyncBaseTransport | None = None):
        self.transport = transport

    @asynccontextmanager
    async def open(self, file: dict, source: str, referer: str) -> AsyncIterator[httpx.Response | None]:
        url = verified_url(file, source, referer)
        async with (
            httpx.AsyncClient(
                follow_redirects=False,
                trust_env=False,
                transport=self.transport,
                headers={"Referer": referer},
            ) as client,
            AsyncExitStack() as responses,
        ):
            try:
                result = await responses.enter_async_context(client.stream("GET", url, timeout=60))
                result.raise_for_status()
                needs_verification = await _challenge(result)
            except httpx.HTTPError as exc:
                raise AttachmentError("附件不可用") from exc
            if not needs_verification:
                yield result
                return
            target = httpx.URL(url)
            verify = target.copy_with(path=VERIFY_IMAGE, query=None, fragment=None)
            for attempt in range(VERIFY_ATTEMPTS):
                try:
                    async with (
                        asyncio.timeout(10),
                        client.stream(
                            "GET",
                            verify,
                            params={"randnum": str(time_ns() // 1_000_000 + attempt)},
                            headers={"Accept": "image/jpeg,image/png,image/*;q=0.8"},
                        ) as image,
                    ):
                        image.raise_for_status()
                        if not re.match(
                            r"image/(?:jpeg|png)\b", image.headers.get("content-type", ""), re.IGNORECASE
                        ):
                            raise AttachmentError("验证码图片格式无效")
                        payload = await _limited(image, MAX_VERIFICATION)
                    code = await asyncio.to_thread(recognize_captcha, payload)
                    page = await responses.enter_async_context(
                        client.stream(
                            "GET",
                            target.copy_merge_params({"codeValue": code}),
                            timeout=60,
                        )
                    )
                    page.raise_for_status()
                    needs_verification = await _challenge(page)
                except (httpx.HTTPError, TimeoutError, ValueError, OSError, AttachmentError):
                    break
                if not needs_verification:
                    yield page
                    return
            yield None


async def checked_stream(response: httpx.Response):
    it = response.aiter_bytes()
    original = []
    prefix = bytearray()
    async for block in it:
        original.append(block)
        prefix.extend(block[: 512 - len(prefix)])
        if len(prefix) >= 512:
            break
    if not prefix or HTML.search(prefix):
        raise AttachmentError("原站未返回可下载文件")
    for block in original:
        yield block
    async for block in it:
        yield block


async def write_original(stream, target: Path):
    digest, size = sha256(), 0

    def create():
        return open(target, "xb", opener=lambda name, flags: os.open(name, flags, 0o600))

    with await asyncio.to_thread(create) as file:
        async for block in stream:
            await asyncio.to_thread(file.write, block)
            digest.update(block)
            size += len(block)
    return digest.hexdigest(), size
