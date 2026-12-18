import asyncio
from time import monotonic

import httpx


class NetworkDetector:
    def __init__(self, transport: httpx.AsyncBaseTransport | None = None):
        self.transport = transport
        self.reading: asyncio.Task[bool] | None = None
        self.expires = 0.0

    async def _probe(self):
        try:
            async with (
                asyncio.timeout(1.2),
                httpx.AsyncClient(
                    transport=self.transport,
                    trust_env=False,
                    follow_redirects=False,
                ) as client,
            ):
                result = await client.get("http://dutxg.dlut.edu.cn/")
                return not result.is_success or "serverconfig.js" not in result.text
        except (TimeoutError, httpx.HTTPError):
            return True

    async def off_campus(self):
        if self.reading is None or self.reading.done() and monotonic() >= self.expires:
            self.expires = monotonic() + 15
            self.reading = asyncio.create_task(self._probe())
        return await asyncio.shield(self.reading)

    async def close(self):
        if self.reading and not self.reading.done():
            self.reading.cancel()
            await asyncio.gather(self.reading, return_exceptions=True)
