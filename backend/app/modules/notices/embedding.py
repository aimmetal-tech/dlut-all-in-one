import math
import os
from array import array

import httpx

ENDPOINT = "https://api.siliconflow.cn/v1/embeddings"
MODEL = "BAAI/bge-m3"
DIMENSIONS = 1024
VERSION = f"siliconflow:{MODEL}:dense:{DIMENSIONS}:v1"


class EmbeddingError(Exception):
    """Fixed error category. Upstream payloads may contain application data."""


class Embedder:
    version = VERSION

    def __init__(self, key: str, transport: httpx.AsyncBaseTransport | None = None):
        self.key = key
        self.transport = transport

    @classmethod
    def from_env(cls):
        key = os.getenv("EMBEDDING_API_KEY", "").strip()
        return cls(key) if key and key != os.getenv("LLM_API_KEY", "").strip() else None

    async def embed(self, values: list[str]) -> list[array]:
        try:
            async with httpx.AsyncClient(
                transport=self.transport,
                follow_redirects=False,
                timeout=30,
                trust_env=False,
            ) as client:
                response = await client.post(
                    ENDPOINT,
                    headers={"Authorization": "Bearer " + self.key},
                    json={"model": MODEL, "input": values, "encoding_format": "float"},
                )
        except httpx.HTTPError:
            raise EmbeddingError("offline") from None
        if response.status_code in (401, 403):
            raise EmbeddingError("auth")
        if response.status_code == 429:
            raise EmbeddingError("rate-limit")
        if not response.is_success:
            raise EmbeddingError("service-error")
        try:
            result = response.json()
        except (ValueError, UnicodeError):
            raise EmbeddingError("invalid-response") from None
        if not isinstance(result, dict):
            raise EmbeddingError("invalid-response")
        if result.get("model") != MODEL:
            raise EmbeddingError("model-mismatch")
        data = result.get("data")
        if not isinstance(data, list) or len(data) != len(values):
            raise EmbeddingError("invalid-response")
        vectors: dict[int, array] = {}
        for item in data:
            index = item.get("index") if isinstance(item, dict) else None
            if type(index) is not int or not 0 <= index < len(values) or index in vectors:
                raise EmbeddingError("invalid-index")
            vectors[index] = _normalized(item.get("embedding"))
        return [vectors[index] for index in range(len(values))]


def _normalized(values) -> array:
    if not isinstance(values, list) or len(values) != DIMENSIONS:
        raise EmbeddingError("invalid-vector")
    try:
        if any(type(value) not in (int, float) or not math.isfinite(value) for value in values):
            raise EmbeddingError("invalid-vector")
        norm = math.hypot(*values)
        if not norm or not math.isfinite(norm):
            raise EmbeddingError("invalid-vector")
        return array("f", (value / norm for value in values))
    except OverflowError:
        raise EmbeddingError("invalid-vector") from None
