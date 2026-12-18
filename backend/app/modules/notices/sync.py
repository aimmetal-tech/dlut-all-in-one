import asyncio
import logging
from collections.abc import Callable

from .article import ArticleError, ArticleReader, article_text
from .feed import SOFTWARE_ORIGIN, SOURCES, notice_ref
from .index import NoticeIndex
from .server import FeedReader

logger = logging.getLogger("dlut.notices")


class NoticeSync:
    def __init__(
        self,
        index: NoticeIndex,
        feeds: FeedReader,
        articles: ArticleReader,
        changed: Callable[[], None],
        archive_complete: Callable[[], None],
    ):
        self.index, self.feeds, self.articles = index, feeds, articles
        self.changed, self.archive_complete = changed, archive_complete
        self.pending: dict[str, None] = {}
        self.active: set[str] = set()
        self.available = asyncio.Event()
        self.archive: asyncio.Task | None = None

    async def check(self):
        latest = await self.index.merge(await self.feeds.latest(), archive=False)
        pending = await self.index.pending()
        self._queue([*(key for key in pending if key in latest), *pending])
        self.changed()
        if (self.archive is None or self.archive.done()) and await self.index.archive_due():
            self.archive = asyncio.create_task(self._archive())

    async def close(self):
        if self.archive and not self.archive.done():
            self.archive.cancel()
            await asyncio.gather(self.archive, return_exceptions=True)

    def _queue(self, keys: list[str]):
        self.pending = dict.fromkeys(key for key in [*keys, *self.pending] if key not in self.active)
        if self.pending:
            self.available.set()

    async def _archive(self):
        try:
            await self.index.merge(await self.feeds.archive(), archive=True)
            self._queue(await self.index.pending())
            self.changed()
            self.archive_complete()
        except Exception as exc:  # noqa: BLE001 - keep scheduled front-page checks
            logger.warning("notice_archive_failed kind=%s", type(exc).__name__)

    async def fill(self):
        while True:
            await self.available.wait()
            if not self.pending:
                continue
            key = next(iter(self.pending))
            del self.pending[key]
            if not self.pending:
                self.available.clear()
            self.active.add(key)
            try:
                await self._save(key)
            except Exception as exc:  # noqa: BLE001 - individual sources are retried next check
                logger.warning("notice_fill_failed kind=%s", type(exc).__name__)
            finally:
                self.active.discard(key)

    async def _save(self, key):
        source, _, notice_id = key.partition("/")
        ref = notice_ref(source, notice_id)
        if ref is None:
            return
        try:
            article = await self.articles.get(ref)
        except ArticleError:
            await self.index.mark_stale(key)
            return
        if article.get("stale"):
            await self.index.mark_stale(key)
            return
        title = article["title"] if SOURCES[source].origin == SOFTWARE_ORIGIN else None
        await self.index.save(key, article_text(article), article["attachments"], title)
        self.changed()
