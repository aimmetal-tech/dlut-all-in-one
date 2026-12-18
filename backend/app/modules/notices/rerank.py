import math
import os

import httpx

ENDPOINT = "https://api.siliconflow.cn/v1/rerank"
MODEL = "BAAI/bge-reranker-v2-m3"


class RerankError(Exception):
    pass


class Reranker:
    def __init__(self, key: str, transport: httpx.AsyncBaseTransport | None = None):
        self.key, self.transport = key, transport

    @classmethod
    def from_env(cls):
        key = os.getenv("EMBEDDING_API_KEY", "").strip()
        if os.getenv("NOTICE_RERANK") == "true" and key and key != os.getenv("LLM_API_KEY", "").strip():
            return cls(key)
        return None

    async def order(self, query: str, documents: list[str]) -> list[int]:
        try:
            async with httpx.AsyncClient(
                transport=self.transport, timeout=3, follow_redirects=False, trust_env=False
            ) as client:
                response = await client.post(
                    ENDPOINT,
                    headers={"Authorization": "Bearer " + self.key},
                    json={
                        "model": MODEL,
                        "query": query,
                        "documents": documents,
                        "top_n": len(documents),
                    },
                )
                response.raise_for_status()
                payload = response.json()
        except (httpx.HTTPError, ValueError):
            raise RerankError("rerank-unavailable") from None
        rows = payload.get("results") if isinstance(payload, dict) else None
        if not isinstance(rows, list) or len(rows) != len(documents):
            raise RerankError("rerank-response")
        scores: dict[int, float] = {}
        for row in rows:
            index = row.get("index") if isinstance(row, dict) else None
            if type(index) is not int or not 0 <= index < len(documents) or index in scores:
                raise RerankError("rerank-response")
            score = row.get("relevance_score")
            if type(score) not in (int, float) or not math.isfinite(score):
                raise RerankError("rerank-response")
            scores[index] = score
        return sorted(range(len(documents)), key=lambda index: -scores[index])
