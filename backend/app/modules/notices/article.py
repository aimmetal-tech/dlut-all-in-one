import asyncio
import re
from collections import OrderedDict
from time import monotonic
from typing import Any
from urllib.parse import parse_qs, urljoin, urlsplit

import httpx
from bs4 import BeautifulSoup, NavigableString, Tag
from bs4.element import Comment, Declaration, Doctype, ProcessingInstruction

from .feed import SOFTWARE_ORIGIN, SOURCES, NoticeRef
from .server import FeedReader

TAGS = frozenset(
    [
        "p",
        "div",
        "br",
        "strong",
        "em",
        "u",
        "s",
        "sub",
        "sup",
        "a",
        "img",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "ul",
        "ol",
        "li",
        "table",
        "thead",
        "tbody",
        "tfoot",
        "tr",
        "td",
        "th",
        "caption",
        "blockquote",
        "hr",
        "pre",
    ]
)
TABLE = frozenset(("table", "thead", "tbody", "tfoot", "tr"))
DROP = "script,style,noscript,iframe,object,embed,svg,form,template"
BLOCKS = frozenset(
    ["br", "hr", "p", "div", "li", "tr", "h2", "h3", "h4", "h5", "h6", "caption", "blockquote", "pre"]
)


class ArticleError(Exception):
    pass


def _url(value, base, origin=None):
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        url = urljoin(base, value.strip())
        parsed = urlsplit(url)
        if (
            parsed.scheme not in ("https", "http")
            or not parsed.hostname
            or parsed.username
            or parsed.password
        ):
            return None
        # Normalize explicitly stated default ports as the URL standard does.
        port = parsed.port
        netloc = parsed.hostname
        if port is not None and port != (443 if parsed.scheme == "https" else 80):
            netloc += f":{port}"
        if origin is not None and origin != f"{parsed.scheme}://{netloc}":
            return None
        return url
    except ValueError:
        return None


def parse_article(html: str | bytes, ref: NoticeRef) -> dict:
    soup = BeautifulSoup(html, "lxml")
    origin = SOURCES[ref.source].origin
    software = origin == SOFTWARE_ORIGIN
    heading = soup.select_one("form .header h2" if software else ".c_text_34")
    stamp = soup.select_one("form .header > div" if software else ".c_text_35")
    content = soup.select_one("#vsb_content, .v_news_content")
    title = " ".join(heading.get_text().split()) if heading else ""
    day = re.search(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", stamp.get_text()) if stamp else None
    if not title or day is None or content is None:
        raise ArticleError("未识别通知正文")
    files = {}
    for anchor in soup.select("a[href*='download.jsp']"):
        link = _url(anchor.get("href"), ref.url, origin)
        if link is None:
            continue
        parsed = urlsplit(link)
        args = parse_qs(parsed.query)
        file_id = args.get("wbfileid", [""])[0]
        name = re.sub(r"[\x00-\x1f\x7f/\\]", " ", anchor.get_text()).strip()
        if (
            parsed.path == "/system/_content/download.jsp"
            and name
            and re.fullmatch(r"[a-zA-Z0-9_-]+", file_id)
            and args.get("urltype", [""])[0] == "news.DownloadAttachUrl"
        ):
            files[file_id] = {"id": file_id, "name": name, "url": link}

    for unsafe in content.select(DROP):
        unsafe.decompose()
    body = [item for child in content.children for item in _convert(child, ref.url, origin)]
    if not body and not files:
        raise ArticleError("通知正文为空")
    return {
        "source": ref.source,
        "id": ref.id,
        "url": ref.url,
        "title": title,
        "date": day[0],
        "body": body,
        "attachments": list(files.values()),
    }


def _convert(node, base, origin) -> list:
    if isinstance(node, (Comment, Declaration, Doctype, ProcessingInstruction)):
        return []
    if isinstance(node, NavigableString):
        value = str(node)
        if node.parent and node.parent.name in TABLE:
            return []
        return [value] if value.strip() or value == " " else []
    if not isinstance(node, Tag):
        return []
    children = [item for child in node.children for item in _convert(child, base, origin)]
    tag = {"b": "strong", "i": "em"}.get(node.name, node.name)
    if tag not in TAGS:
        return children
    if tag == "img":
        image = _url(node.get("src"), base, origin)
        alt = node.get("alt")
        return (
            [
                {
                    "tag": tag,
                    "src": image,
                    "alt": alt if isinstance(alt, str) and alt else "通知配图",
                    "children": [],
                }
            ]
            if image
            else []
        )
    if tag == "a":
        link = _url(node.get("href"), base)
        return [{"tag": tag, "href": link, "children": children}] if link else children
    if tag in ("p", "div") and all(isinstance(item, dict) and item["tag"] == "br" for item in children):
        return []
    item: dict[str, Any] = {"tag": tag, "children": children}
    if tag in ("td", "th"):
        for attr, output in (("colspan", "colSpan"), ("rowspan", "rowSpan")):
            val = node.get(attr)
            if isinstance(val, str) and re.fullmatch(r"[0-9]{1,3}", val):
                item[output] = int(val)
    align = node.get("align")
    if not align and isinstance(style := node.get("style"), str):
        match = re.search(r"text-align:\s*(center|right|left)", style, re.IGNORECASE)
        align = match[1].lower() if match else None
    if align in ("left", "center", "right"):
        item["align"] = align
    return [item]


def article_text(article: dict):
    def plain(node):
        if isinstance(node, str):
            return re.sub(r"\s+", " ", node)
        value = "".join(plain(child) for child in node["children"])
        if node["tag"] in ("td", "th"):
            return value.strip() + "\t"
        return value + "\n" if node["tag"] in BLOCKS else value

    return re.sub(r"[ \t]*\n+", "\n", "".join(plain(node) for node in article["body"])).strip()


class ArticleReader:
    def __init__(self, transport: httpx.AsyncBaseTransport | None = None):
        self.http = httpx.AsyncClient(
            transport=transport, timeout=8, follow_redirects=False, trust_env=False
        )
        self.cache: OrderedDict[str, tuple[float, dict]] = OrderedDict()
        self.pending: dict[str, asyncio.Task] = {}

    async def close(self):
        tasks = list(self.pending.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await self.http.aclose()

    async def get(self, ref: NoticeRef):
        previous = self.cache.get(ref.key)
        if previous:
            self.cache.move_to_end(ref.key)
            if previous[0] > monotonic():
                return previous[1]

        async def fetch():
            try:
                async with asyncio.timeout(8):
                    response = await self.http.get(ref.url)
                    response.raise_for_status()
                    article = await asyncio.to_thread(parse_article, response.text, ref)
            except (ArticleError, httpx.HTTPError, TimeoutError, ValueError, RecursionError) as exc:
                if previous:
                    return {**previous[1], "stale": True}
                raise ArticleError("暂时无法读取通知正文") from exc
            self.cache[ref.key] = (monotonic() + 300, article)
            self.cache.move_to_end(ref.key)
            if len(self.cache) > 64:
                self.cache.popitem(last=False)
            return article

        return await FeedReader._share(self.pending, ref.key, fetch)
