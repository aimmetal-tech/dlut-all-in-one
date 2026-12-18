import asyncio
import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import date
from time import monotonic
from urllib.parse import urldefrag, urljoin

import httpx
from bs4 import BeautifulSoup, Tag

from .feed import SOFTWARE_ORIGIN, SOURCES, notice_path
from .index import WECHAT

logger = logging.getLogger("dlut.notices")


class FeedError(Exception):
    pass


@dataclass
class Page:
    notices: list[dict[str, str]]
    history: int = 0
    expires: float = 0


def _text(tag: Tag | None):
    return tag.get_text().strip() if tag is not None else ""


def _href(tag: Tag, base: str):
    href = tag.get("href")
    if isinstance(href, str) and href.strip():
        return urldefrag(urljoin(base, href.strip())).url
    return ""


def parse_page(html: str | bytes, source: str, base: str) -> Page:
    try:
        soup = BeautifulSoup(html, "lxml")
    except ValueError as exc:
        raise FeedError("通知列表格式异常") from exc
    software = SOURCES[source].origin == SOFTWARE_ORIGIN
    rows = soup.select("section .item" if software else ".l_text-wrapper_3")
    notices = []
    for row in rows:
        anchor = row.select_one("a[href]" if software else ".l_text_21 a[href]")
        if anchor is None:
            continue
        title = " ".join(_text(anchor.select_one("h2") if software else anchor).split())
        stamp = _text(anchor.select_one(".date") if software else row.select_one(".l_text_22"))
        match = re.fullmatch(
            r"([0-9]{4})-([0-9]{2})\s*([0-9]{2})"
            if software
            else r"([0-9]{4})年([0-9]{1,2})月([0-9]{1,2})日",
            stamp,
        )
        try:
            url = _href(anchor, base)
            day = date(*map(int, match.groups())).isoformat() if match else ""
        except ValueError:
            continue
        path = notice_path(url)
        if (
            title
            and day
            and ((path and path.startswith(f"/notices/{source}/")) or WECHAT.fullmatch(url))
        ):
            notices.append({"source": source, "title": title, "date": day, "url": url})
    if not notices or len(notices) != len(rows):
        raise FeedError("通知列表缺少完整的有效条目")
    history = 0
    if base == SOURCES[source].url:
        prefix = base.removesuffix(".htm") + "/"
        for anchor in soup.select("a[href]"):
            if _text(anchor) not in ("下页", "2"):
                continue
            try:
                href = _href(anchor, base)
            except ValueError:
                continue
            if href.startswith(prefix) and (
                match := re.fullmatch(r"([1-9][0-9]{0,2})\.htm", href[len(prefix) :])
            ):
                history = int(match[1])
    return Page(notices, history)


class FeedReader:
    def __init__(self, transport: httpx.AsyncBaseTransport | None = None):
        self.http = httpx.AsyncClient(
            transport=transport,
            timeout=8,
            follow_redirects=False,
            trust_env=False,
        )
        self.cache: dict[str, Page] = {}
        self.pending: dict[str, asyncio.Task[dict]] = {}
        self.archives: dict[str, asyncio.Task[dict]] = {}

    async def close(self):
        tasks = [*self.pending.values(), *self.archives.values()]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await self.http.aclose()

    @staticmethod
    async def _share(tasks: dict[str, asyncio.Task], key: str, work: Callable[[], Awaitable[dict]]):
        task = tasks.get(key)
        if task is None:

            async def run():
                try:
                    return await work()
                finally:
                    tasks.pop(key, None)

            task = tasks[key] = asyncio.create_task(run())
        return await asyncio.shield(task)

    async def _update(self, source: str, url: str):
        previous = self.cache.get(url)
        first = url == SOURCES[source].url
        try:
            async with asyncio.timeout(8):
                response = await self.http.get(url)
                response.raise_for_status()
                page = await asyncio.to_thread(parse_page, response.text, source, url)
        except (httpx.HTTPError, TimeoutError, FeedError):
            logger.warning("notice_feed_failed source=%s", source)
            return {
                "source": source,
                "status": "stale" if previous else "unavailable",
                "notices": previous.notices if previous else [],
            }
        if (
            first
            and previous
            and [n["url"] for n in previous.notices] != [n["url"] for n in page.notices]
        ):
            prefix = url.removesuffix(".htm") + "/"
            for key, entry in self.cache.items():
                if key.startswith(prefix):
                    entry.expires = 0
        page.expires = monotonic() + (300 if first else 3600)
        self.cache[url] = page
        return {"source": source, "status": "ok", "notices": page.notices}

    async def _page(self, source: str, url: str):
        entry = self.cache.get(url)
        if entry and monotonic() < entry.expires:
            return {"source": source, "status": "ok", "notices": entry.notices}
        return await self._share(self.pending, url, lambda: self._update(source, url))

    async def _archive(self, source: str):
        url = SOURCES[source].url
        result = await self._page(source, url)
        result = {**result, "notices": list(result["notices"])}
        history = self.cache[url].history if url in self.cache else 0
        prefix = url.removesuffix(".htm")
        for n in range(history, 0, -2):
            pages = await asyncio.gather(
                *(self._page(source, f"{prefix}/{i}.htm") for i in range(n, max(0, n - 2), -1))
            )
            for page in pages:
                result["notices"].extend(page["notices"])
                if page["status"] == "stale":
                    result["status"] = "stale"
                if page["status"] == "unavailable":
                    result["partial"] = True
        return result

    async def latest(self):
        return await asyncio.gather(
            *(self._page(source, entry.url) for source, entry in SOURCES.items())
        )

    async def archive(self):
        active = ("campus", "courses", "ss-undergrad")

        async def read(source):
            return await self._share(self.archives, source, lambda: self._archive(source))

        async def other():
            return [await read(source) for source in SOURCES if source not in active]

        campus, courses, undergrad, rest = await asyncio.gather(
            *(read(source) for source in active), other()
        )
        return [campus, courses, undergrad, *rest]
