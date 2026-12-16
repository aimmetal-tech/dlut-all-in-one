const endpoint = "https://api.siliconflow.cn/v1/embeddings";
export const embeddingModel = "BAAI/bge-m3";
export const dimensions = 1024;
// 托管接口不提供权重摘要，切换模型、编码约定或已知权重版本时更新标识。
export const embeddingVersion = `siliconflow:${embeddingModel}:dense:${dimensions}:v1`;

export class EmbeddingError extends Error {}

export function bgeM3(request = fetch) {
  const key = process.env.EMBEDDING_API_KEY?.trim();
  if (!key || key === process.env.LLM_API_KEY?.trim()) return;

  return {
    version: embeddingVersion,
    async embed(input: string[], signal: AbortSignal): Promise<Float32Array[]> {
      let result;
      try {
        const response = await request(endpoint, {
          method: "POST", signal, redirect: "error", cache: "no-store",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
          body: JSON.stringify({ model: embeddingModel, input, encoding_format: "float" }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          if (response.status === 401 || response.status === 403) throw new EmbeddingError("auth");
          if (response.status === 429) throw new EmbeddingError("rate-limit");
          throw new EmbeddingError("service-error");
        }
        result = await response.json();
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof EmbeddingError) throw error;
        // 上游错误和 JSON 解析异常可能含有请求数据，不向日志和前端传递原文。
        throw new EmbeddingError(error instanceof SyntaxError ? "invalid-response" : "offline");
      }

      if (result?.model !== embeddingModel) throw new EmbeddingError("model-mismatch");
      if (!Array.isArray(result.data) || result.data.length !== input.length) throw new EmbeddingError("invalid-response");
      // 多文本请求按 index 对回原片段，整批校验通过后才允许写库。
      const vectors: Float32Array[] = [];
      for (const item of result.data) {
        const i = item?.index;
        if (!Number.isInteger(i) || i < 0 || i >= input.length || vectors[i]) throw new EmbeddingError("invalid-index");
        const values = item.embedding;
        if (!Array.isArray(values) || values.length !== dimensions || !values.every(Number.isFinite)) {
          throw new EmbeddingError("invalid-vector");
        }
        const norm = Math.hypot(...values);
        if (!norm || !Number.isFinite(norm)) throw new EmbeddingError("invalid-vector");
        vectors[i] = Float32Array.from(values, value => value / norm);
      }
      return vectors;
    },
  };
}

export type Embedder = NonNullable<ReturnType<typeof bgeM3>>;
