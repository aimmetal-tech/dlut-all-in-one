import { existsSync } from "node:fs";
import { join } from "node:path";
import { literal, normalize, type NoticeHit, type Search } from "../notices/bm25.ts";
import { dimensions, EmbeddingError, ollama } from "../notices/embedding.ts";
import type { IndexedNotice, NoticeIndex } from "../notices/index.ts";
import { VectorStore } from "../notices/vectors.ts";
import { dataDir } from "../site/paths.ts";
import type { buildHarness } from "./harness.ts";

type Passage = { article: IndexedNotice; text: string; vector: Float32Array };
type Encoded = { digest: string; vector: Float32Array };
export type SemanticBackend = {
  encode: (query: string, signal: AbortSignal) => Promise<Encoded>;
  snapshot: (digest: string) => Passage[] | undefined;
};
export type SemanticStatus = { status: string; reused: boolean; ms: number };

export function localVectors(index: Pick<NoticeIndex, "vectorDocuments">, directory = dataDir, client = ollama()): SemanticBackend {
  return {
    async encode(query, signal) {
      if (!existsSync(join(directory, "notice-vectors.sqlite"))) throw new EmbeddingError("not-ready");
      const digest = await client.digest(signal);
      const [vector] = await client.embed([
        "Instruct: Given a student question, retrieve university notices that answer it.\nQuery:" + query,
      ], signal);
      if (await client.digest(signal) !== digest) throw new EmbeddingError("model-changed");
      return { digest, vector };
    },
    snapshot(digest) {
      const store = new VectorStore(directory, true);
      try {
        return store.snapshot(index, digest);
      } finally {
        store.close();
      }
    },
  };
}

// 由独立校准集的无关问题最高分和相关目标最低分确定，适用于当前 Qwen3 及分段规格。
export const similarityThreshold = 0.51;

export function nearest(passages: Passage[], vector: Float32Array, search: Search, minScore = similarityThreshold) {
  const best = new Map<string, NoticeHit>();
  for (const { article: a, text, vector: doc } of passages) {
    if ((search.source && a.source !== search.source) || (search.from && a.date < search.from)
        || (search.to && a.date > search.to) || (search.scope?.strict && !search.scope.matches(a.title))) continue;
    let similarity = 0;
    for (let i = 0; i < dimensions; i++) similarity += vector[i] * doc[i];
    if (!(similarity >= minScore) || similarity <= (best.get(a.key)?.similarity ?? -1)) continue;
    best.set(a.key, {
      key: a.key, source: a.source, title: a.title, date: a.date, url: a.url, snippet: text,
      matchedTerms: [], ranks: {}, bm25: null, similarity, matchType: "semantic",
    });
  }
  const other = (h: NoticeHit) => search.scope && !search.scope.matches(h.title) ? 1 : 0;
  return [...best.values()].sort((a, b) => other(a) - other(b) || b.similarity! - a.similarity!
    || b.date.localeCompare(a.date) || b.key.localeCompare(a.key)).slice(0, 10);
}

export function fuse(lexical: NoticeHit[], semantic: NoticeHit[], latest: boolean, scope: Search["scope"], topic?: string) {
  if (!semantic.length) return lexical;
  const merged = new Map<string, NoticeHit>();
  lexical.forEach((h, i) => merged.set(h.key, { ...h, rrf: 1 / (61 + i) }));
  semantic.forEach((hit, i) => {
    const existing = merged.get(hit.key);
    merged.set(hit.key, {
      ...(existing ?? hit), ranks: { ...existing?.ranks, semantic: i + 1 }, similarity: hit.similarity,
      rrf: (existing?.rrf ?? 0) + 1 / (61 + i), snippet: hit.snippet,
    });
  });
  // 多词补查时，宽泛的扩展词可能挤走唯一完整命中用户原始事项的通知。
  const direct = topic && lexical.find(h => h.matchType === "exact" && h.matchedTerms.includes(topic));
  const priority = (hit: NoticeHit) => latest && (hit.ranks.latest ?? Infinity) <= 3
    ? hit.ranks.latest! : direct && hit.key === direct.key ? 4 : 5;
  const other = (hit: NoticeHit) => scope && !scope.matches(hit.title) ? 1 : 0;
  return [...merged.values()].sort((a, b) => other(a) - other(b) || priority(a) - priority(b) || b.rrf! - a.rrf!).slice(0, 20);
}

export function createHybridSearch(
  index: Pick<NoticeIndex, "search">, harness: ReturnType<typeof buildHarness>,
  backend: SemanticBackend | undefined, signal: AbortSignal,
  identifierGroups?: string[][],
) {
  const cache = new Map<string, Promise<Encoded>>();
  const { data } = harness;
  const groups = identifierGroups ?? data.identifiers.map(id => [id]);
  const identifiers = groups.map(group => group.map(id => {
    const date = /^(\d{4})[-./年](\d{1,2})[-./月](\d{1,2})日?$/.exec(id);
    if (!date) return literal(normalize(id));
    const [, y, m, d] = date;
    const pattern = new RegExp(`(?<![0-9])${y}[-./年]0?${Number(m)}[-./月]0?${Number(d)}(?![0-9])`);
    return (text: string) => pattern.test(text);
  }));
  const audience = data.origins.audience === "question" && data.audience;
  const accepts: Search["accepts"] = (notice, compact, spaced) => {
    if (audience === "本科生" && /研究生/.test(notice.title) && !/本科/.test(notice.title)) return false;
    if (audience === "研究生" && /本科/.test(notice.title) && !/研究生/.test(notice.title)) return false;
    return identifiers.every(group => group.some(matches => matches(notice.date + "\n" + compact, spaced)));
  };
  const latest = /最近|最新|近期|刚发布|考试周/.test(harness.question);
  const topic = data.topic && normalize(harness.question).includes(normalize(data.topic)) ? normalize(data.topic) : undefined;
  let unavailable: string | undefined;
  return async function search(input: Search, gaps: string[]) {
    signal.throwIfAborted();
    const filtered = audience || identifiers.length ? { ...input, accepts } : input;
    const start = performance.now();
    // 单轮检索在纯关键词模式下也要遵守原问题的编号和对象约束。
    const fallback = identifierGroups ? filtered : input;
    const skip = (status: string) => ({ results: index.search(fallback), semantic: { status, reused: false, ms: 0 } });
    if (!backend) return skip("disabled");
    if (unavailable) return skip(unavailable);
    if (!input.terms.length) return skip("browse");
    const query = harness.query(input.terms, gaps);
    let pending = cache.get(query);
    const reused = !!pending;
    if (!pending) {
      if (cache.size >= 2) return skip("budget");
      pending = backend.encode(query, AbortSignal.any([signal, AbortSignal.timeout(3000)]));
      cache.set(query, pending);
    }
    // 查询向量只在本轮复用。等待 Ollama 时先完成本地关键词检索。
    const lexical = index.search(filtered);
    const elapsed = () => Math.round((performance.now() - start) * 100) / 100;
    try {
      const { digest, vector } = await pending;
      signal.throwIfAborted();
      const passages = backend.snapshot(digest);
      if (!passages?.length) throw new EmbeddingError("not-ready");
      const eligible = !filtered.accepts ? passages : passages.filter(({ article }) => {
        const raw = [article.title, article.date, article.text, ...article.attachments.map(a => a.name)].join("\n")
          .normalize("NFKC").toLowerCase();
        return accepts(article, normalize(raw), raw);
      });
      const semantic = nearest(eligible, vector, filtered);
      return { results: fuse(lexical, semantic, latest, input.scope, input.terms.length > 1 ? topic : undefined),
        semantic: { status: semantic.length ? "ok" : "below-threshold", reused, ms: elapsed() } };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof EmbeddingError) unavailable = error.message;
      else if (error instanceof Error && error.name === "TimeoutError") unavailable = "timeout";
      else if (error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR") unavailable = "index-error";
      else throw error;
      return { results: filtered === fallback ? lexical : index.search(fallback),
        semantic: { status: unavailable, reused, ms: elapsed() } };
    }
  };
}
