import asyncio
import re
from collections import OrderedDict
from io import BytesIO
from urllib.parse import parse_qs, urlsplit

import cv2
import httpx
import numpy as np
from PIL import Image

from .article import _url
from .feed import SOURCES
from .server import FeedReader

MAX_BYTES = 4 * 1024 * 1024
MAX_PIXELS = 16_000_000
FORMATS = ["PNG", "JPEG", "WEBP", "GIF"]
BLOCK = re.compile(r"p|div|br|li|td|th|h[2-6]|caption")
SHORT_TITLE = re.compile(r".{0,36}群聊?(?:的?二维码)?[：:]?")
INSTRUCTIONS = re.compile(r"微信|扫码|加入|加群|入群|[0-9]{5,}")


def platform(value: str) -> str | None:
    try:
        url = urlsplit(value)
        if url.username or url.password or url.port or not url.hostname:
            return None
    except ValueError:
        return None
    args = parse_qs(url.query)
    if (
        url.hostname == "qm.qq.com"
        and url.scheme in ("http", "https")
        and (
            re.fullmatch(r"/q/[a-zA-Z0-9_-]+", url.path)
            or url.path == "/cgi-bin/qm/qr"
            and args.get("k")
        )
    ):
        return "QQ"
    if (
        url.hostname == "applink.feishu.cn"
        and url.scheme in ("https", "feishu")
        and url.path == "/client/chat/chatter/add_by_link"
        and args.get("link_token")
    ):
        return "飞书"
    if (
        url.hostname.endswith(".feishu.cn")
        and url.scheme == "https"
        and url.path == "/invite/add-group"
        and args.get("token")
    ):
        return "飞书"
    return None


def pictures(nodes: list):
    parts: list[str | dict] = []
    fragments: list[str] = []

    def flush():
        text = " ".join("".join(fragments).split())
        if text:
            parts.append(text)
        fragments.clear()

    def visit(node):
        if isinstance(node, str):
            fragments.append(node)
            return
        if node["tag"] == "img" and node.get("src"):
            flush()
            parts.append(node)
            return
        block = BLOCK.fullmatch(node["tag"])
        if block:
            flush()
        for child in node["children"]:
            visit(child)
        if block:
            flush()

    for node in nodes:
        visit(node)
    flush()
    result = {}
    for i, item in enumerate(parts):
        if isinstance(item, str) or item["src"] in result:
            continue
        before = parts[i - 1] if i else None
        after = parts[i + 1] if i + 1 < len(parts) else None
        if isinstance(after, str) and after.endswith((":", "：")):
            after = None
        title = next(
            (
                value
                for value in (item.get("alt"), before, after)
                if isinstance(value, str)
                and SHORT_TITLE.fullmatch(value)
                and not INSTRUCTIONS.search(value)
            ),
            "",
        )
        result[item["src"]] = title.rstrip(":：")
    return result


def _decode(content: bytes):
    with Image.open(BytesIO(content), formats=FORMATS) as source:
        if source.width * source.height > MAX_PIXELS:
            return None
        rgb = source.convert("RGB")
        rgb.thumbnail((256, 448), Image.Resampling.LANCZOS)
        pixels = np.asarray(rgb)
        detector = cv2.QRCodeDetector()
        grayscale = cv2.cvtColor(pixels, cv2.COLOR_RGB2GRAY)
        decoded, _, _ = detector.detectAndDecode(grayscale)
        if decoded:
            return platform(decoded)
        threshold = np.where(pixels.min(axis=2) < 215, 0, 255).astype(np.uint8)
        decoded, _, _ = detector.detectAndDecode(threshold)
        return platform(decoded) if decoded else None


class GroupReader:
    def __init__(self, transport: httpx.AsyncBaseTransport | None = None):
        self.http = httpx.AsyncClient(
            transport=transport, timeout=5, follow_redirects=False, trust_env=False
        )
        self.slots = asyncio.Semaphore(2)
        self.cache: OrderedDict[str, tuple[dict, list[dict[str, str]]]] = OrderedDict()
        self.pending: dict[str, asyncio.Task] = {}

    async def close(self):
        tasks = list(self.pending.values())
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await self.http.aclose()

    async def _one(self, url, caption):
        try:
            async with self.slots, asyncio.timeout(5), self.http.stream("GET", url) as response:
                response.raise_for_status()
                size = response.headers.get("content-length", "")
                if (size.isdecimal() and int(size) > MAX_BYTES) or not re.match(
                    r"image/(?:png|jpeg|webp|gif)\b",
                    response.headers.get("content-type", ""),
                    re.IGNORECASE,
                ):
                    return None
                data = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(data) + len(chunk) > MAX_BYTES:
                        return None
                    data.extend(chunk)
                kind = await asyncio.to_thread(_decode, bytes(data))
        except (
            httpx.HTTPError,
            TimeoutError,
            OSError,
            ValueError,
            cv2.error,
            Image.DecompressionBombError,
        ):
            return None
        if kind:
            label = caption if kind in caption else kind + " · " + (caption or "群二维码")
            return {"src": url, "label": label}
        return None

    async def get(self, article):
        key = article["url"]
        cached = self.cache.get(key)
        if cached and cached[0] is article:
            self.cache.move_to_end(key)
            return cached[1]
        images = [
            (src, caption)
            for src, caption in pictures(article["body"]).items()
            if _url(src, key, SOURCES[article["source"]].origin)
        ]

        async def scan():
            results: list[dict[str, str]] = []
            for start in range(0, len(images), 2):
                batch = await asyncio.gather(
                    *(self._one(src, caption) for src, caption in images[start : start + 2])
                )
                results.extend(item for item in batch if item is not None)
            self.cache[key] = (article, results)
            self.cache.move_to_end(key)
            if len(self.cache) > 64:
                self.cache.popitem(last=False)
            return results

        return await FeedReader._share(self.pending, f"{key}:{id(article)}", scan)
