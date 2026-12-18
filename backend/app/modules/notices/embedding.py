import math
import os
from array import array

import httpx

MODEL = "qwen3-embedding:0.6b"
DIMENSIONS = 1024
VERSION = f"ollama:{MODEL}:dense:{DIMENSIONS}:v1"
SILICONFLOW_URL = "https://api.siliconflow.cn"
SILICONFLOW_MODEL = "BAAI/bge-m3"
LEGACY_VERSION = f"siliconflow:{SILICONFLOW_MODEL}:dense:{DIMENSIONS}:v1"


def ollama_base_url() -> str:
    return os.getenv("OLLAMA_BASE_URL", "http://127.0.0.1:11434").strip().rstrip("/")


def notice_model_provider() -> str:
    provider = os.getenv("NOTICE_MODEL_PROVIDER", "").strip() or "ollama"
    if provider not in ("ollama", "siliconflow"):
        raise ValueError("NOTICE_MODEL_PROVIDER 只能是 ollama 或 siliconflow")
    return provider


def siliconflow_key() -> str:
    key = os.getenv("EMBEDDING_API_KEY", "").strip()
    return key if key != os.getenv("LLM_API_KEY", "").strip() else ""


def query_input(value: str, version: str) -> str:
    if version != VERSION:
        return value
    return "Instruct: Retrieve campus notices that answer this query.\nQuery: " + value


class EmbeddingError(Exception):
    """Fixed error category. Upstream payloads may contain application data."""


class Embedder:
    def __init__(
        self, base_url: str, transport: httpx.AsyncBaseTransport | None = None, *, key: str = ""
    ):
        self.base_url, self.key = base_url, key
        self.transport = transport
        self.version = LEGACY_VERSION if key else VERSION

    @classmethod
    def from_env(cls):
        if notice_model_provider() == "siliconflow":
            key = siliconflow_key()
            return cls(SILICONFLOW_URL, key=key) if key else None
        base = ollama_base_url()
        return cls(base) if base else None

    async def embed(self, values: list[str]) -> list[array]:
        payload: dict[str, object]
        if self.key:
            payload = {"model": SILICONFLOW_MODEL, "input": values, "encoding_format": "float"}
            headers = {"Authorization": "Bearer " + self.key}
            path = "/v1/embeddings"
        else:
            payload = {"model": MODEL, "input": values, "truncate": False}
            headers = {}
            path = "/api/embed"
        try:
            async with httpx.AsyncClient(
                transport=self.transport,
                follow_redirects=False,
                timeout=30,
                trust_env=False,
            ) as client:
                response = await client.post(self.base_url + path, json=payload, headers=headers)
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
        if result.get("model") != payload["model"]:
            raise EmbeddingError("model-mismatch")
        data = result.get("data" if self.key else "embeddings")
        if not isinstance(data, list) or len(data) != len(values):
            raise EmbeddingError("invalid-response")
        if self.key:
            vectors: dict[int, array] = {}
            for item in data:
                index = item.get("index") if isinstance(item, dict) else None
                if type(index) is not int or not 0 <= index < len(values) or index in vectors:
                    raise EmbeddingError("invalid-index")
                vectors[index] = _normalized(item.get("embedding"))
            return [vectors[index] for index in range(len(values))]
        return [_normalized(vector) for vector in data]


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
