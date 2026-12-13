const endpoint = "http://127.0.0.1:11434/api";
export const embeddingModel = "qwen3-embedding:0.6b";
export const dimensions = 1024;

export class EmbeddingError extends Error {}

export function ollama(request = fetch) {
  async function json(path: "tags" | "embed", signal: AbortSignal, input?: string[]) {
    try {
      const res = await request(`${endpoint}/${path}`, {
        signal, redirect: "error", cache: "no-store",
        ...(input && {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: embeddingModel, input, truncate: false }),
        }),
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new EmbeddingError(res.status === 404 ? "model-missing" : "service-error");
      }
      return await res.json();
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof EmbeddingError) throw error;
      throw new EmbeddingError(error instanceof SyntaxError ? "invalid-response" : "offline");
    }
  }

  return {
    async digest(signal: AbortSignal): Promise<string> {
      const data = await json("tags", signal);
      if (!Array.isArray(data?.models)) throw new EmbeddingError("invalid-response");
      const current = data.models.find((item: {name: string}) => item?.name === embeddingModel);
      if (!current) throw new EmbeddingError("model-missing");
      if (typeof current.digest !== "string" || !current.digest) throw new EmbeddingError("invalid-response");
      return current.digest;
    },
    async embed(input: string[], signal: AbortSignal): Promise<Float32Array[]> {
      const result = await json("embed", signal, input);
      if (!Array.isArray(result?.embeddings) || result.embeddings.length !== input.length) {
        throw new EmbeddingError("invalid-response");
      }
      return result.embeddings.map((values: number[]) => {
        if (!Array.isArray(values) || values.length !== dimensions || !values.every(Number.isFinite)) {
          throw new EmbeddingError("invalid-vector");
        }
        const norm = Math.hypot(...values);
        if (!norm || !Number.isFinite(norm)) throw new EmbeddingError("invalid-vector");
        return Float32Array.from(values, value => value / norm);
      });
    },
  };
}

export type Embedder = ReturnType<typeof ollama>;
