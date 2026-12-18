import asyncio
from collections import OrderedDict
from time import monotonic
from weakref import WeakKeyDictionary


class CachedRead:
    def __init__(self, seconds, limit, load):
        self.seconds, self.limit, self.load = seconds, limit, load
        self.buckets: WeakKeyDictionary = WeakKeyDictionary()

    def peek(self, client, key):
        bucket = self.buckets.get(client)
        if bucket and (hit := bucket[0].get(key)) and monotonic() < hit[0]:
            return hit[1]
        return None

    async def __call__(self, client, key, refresh=False):
        values, pending = self.buckets.setdefault(client, (OrderedDict(), {}))
        if key not in pending:
            hit = values.pop(key, None)
            if hit and not refresh and monotonic() < hit[0]:
                values[key] = hit
                return hit[1]

            async def fetch():
                try:
                    value = await self.load(client, key)
                    if len(values) >= self.limit:
                        values.popitem(last=False)
                    values[key] = (monotonic() + self.seconds, value)
                    return value
                finally:
                    pending.pop(key, None)

            pending[key] = asyncio.create_task(fetch())
            pending[key].add_done_callback(
                lambda task: task.exception() if not task.cancelled() else None
            )
        return await asyncio.shield(pending[key])
