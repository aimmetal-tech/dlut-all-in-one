import { existsSync } from "node:fs";
import { join } from "node:path";
import { literal, normalize, type ArticleRules, type NoticeHit, type Search } from "../notices/bm25.ts";
import { dimensions, EmbeddingError, type Embedder } from "../notices/embedding.ts";
import type { IndexedNotice, NoticeIndex } from "../notices/index.ts";
import { candidates } from "../notices/hnsw.ts";
import { vectorFile, type Passage, type PassageIndex } from "../notices/vectors.ts";
import { matchesSource } from "../notices/feed.ts";
import { dataDir } from "../site/paths.ts";
import type { buildHarness } from "./harness.ts";


export type SearchIndex = {
  search: (input: Search, signal: AbortSignal) => NoticeHit[] | Promise<NoticeHit[]>;
};
type Encoded = { digest: string; vector: Float32Array };
export type SemanticBackend = {
  revision?: () => number;
  encode: (query: string, signal: AbortSignal) => Promise<Encoded>;
  rank?: (digest: string, vector: Float32Array, search: Search, signal: AbortSignal) => NoticeHit[] | undefined | Promise<NoticeHit[] | undefined>;
  snapshot: (digest: string) => Passage[] | undefined;
};
export type SemanticStatus = { status: string; reused: boolean; ms: number };

export function noticeVectors(index: Pick<NoticeIndex, "vectorSnapshot" | "revision" | "vectorIndex" | "rangeKeys">, client: Embedder, directory = dataDir): SemanticBackend {
  return {
    revision: () => index.revision("vectors"),
    async encode(query, signal) {
      if (!existsSync(join(directory, vectorFile))) throw new EmbeddingError("not-ready");
      const [vector] = await client.embed([query], signal);
      return { digest: client.version, vector };
    },
    rank(digest, vector, search) {
      const data = index.vectorIndex(directory, digest);
      if (!data?.count) return;
      return ranked(data, vector, search, index).hits;
    },
    snapshot(digest) {
      return index.vectorSnapshot(directory, digest);
    },
  };
}

// BGE-M3 在独立校准集上按 0.01 步长选择正负样本平衡准确率最高的阈值。
export const similarityThreshold = 0.61;

// 分片共用同一篇通知。仅在需要编号或人群过滤时准备文本，快照释放后不再持有正文。
const normalizedArticles = new WeakMap<IndexedNotice, { compact: string; raw: string }>();
function eligible(a: IndexedNotice, search: Search) {
  if ((search.source && !matchesSource(a.source, search.source)) || (search.from && a.date < search.from)
      || (search.to && a.date > search.to) || (search.scope?.strict && !search.scope.matches(a.title))) return false;
  if (!search.accepts) return true;
  let text = normalizedArticles.get(a);
  if (!text) {
    const raw = [a.title, a.text, ...a.attachments.map(f => f.name)].join("\n").normalize("NFKC").toLowerCase();
    text = { compact: normalize(raw), raw };
    normalizedArticles.set(a, text);
  }
  return search.accepts(a, text.compact, text.raw);
}

export function nearest(passages: Passage[], vector: Float32Array, search: Search, minScore = similarityThreshold) {
  const best = new Map<string, NoticeHit>();
  let previous: IndexedNotice | undefined, include = false;
  for (const { article: a, text, vector: doc } of passages) {
    if (previous !== a) {
      previous = a;
      include = eligible(a, search);
    }
    if (!include) continue;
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

export function ranked(data: PassageIndex, vector: Float32Array, search: Search,
  index: Pick<NoticeIndex, "rangeKeys">) {
  const exact = (path: "exact" | "fallback") => {
    const subset = search.source || search.from || search.to;
    const rows = subset ? index.rangeKeys(search).flatMap(k => data.articles.get(k) ?? []) : data.all();
    return { hits: nearest(rows, vector, search), path, scanned: rows.length };
  };
  if (data.count <= 512 || search.scope?.strict || search.accepts || search.source || search.from || search.to) {
    return exact("exact");
  }
  for (const limit of [100, 400]) {
    const keys = candidates(data, vector, limit);
    if (!keys) break;
    if (keys.size < 10) continue;
    const rows = [...keys].flatMap(key => data.articles.get(key)!);
    const hits = nearest(rows, vector, search);
    // 软学期优先级高于相似度，不能让往期内容挤掉较远的本学期命中。
    if (search.scope && hits.some(hit => !search.scope!.matches(hit.title))) continue;
    return { hits, path: "hnsw" as const, scanned: rows.length };
  }
  return exact("fallback");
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

// 只有活动日期的考试通知也可以命中。若有明确考试日期，不能把准考证打印、报名日期当作考试日。
function examInWeek(text: string, published: string, start: string, end: string) {
  const normalized = text.replace(/(\d{4})[-./](\d{1,2})[-./](\d{1,2})(?!\d)/g, "$1年$2月$3日");
  const dates = [...normalized.matchAll(/(考试(?:时间|日期|将于|定于|安排在)(?:为|是)?[:\s]*)?(?<!\d)(?:(\d{4})年)?(\d{1,2})月(\d{1,2})日/g)];
  const explicit = dates.filter(([, event]) => event);
  return (explicit.length ? explicit : dates).some(([, , year, month, day]) => {
    // 十二月可提前发布次年一月的考试，活动日期可能省去年份。
    const nextYear = published.slice(5, 7) === "12" && Number(month) === 1;
    const date = [year || Number(published.slice(0, 4)) + Number(nextYear), month.padStart(2, "0"), day.padStart(2, "0")].join("-");
    return start <= date && date <= end;
  });
}

export function articleFilter({ groups, audience, weeklyExam }: ArticleRules): NonNullable<Search["accepts"]> {
  const identifiers = groups.map(group => group.map(id => {
    const date = /^(\d{4})[-./年](\d{1,2})[-./月](\d{1,2})日?$/.exec(id);
    if (!date) return literal(normalize(id));
    const [, y, m, d] = date;
    const pattern = new RegExp(`(?<![0-9])${y}[-./年]0?${Number(m)}[-./月]0?${Number(d)}(?![0-9])`);
    // 课表里班号和日期常用制表符分隔，去空白后两串数字会连在一起。
    return (text: string, spaced: string) => pattern.test(text) || pattern.test(spaced);
  }));
  return (notice, compact, spaced) => {
    if (audience === "本科生" && /研究生/.test(notice.title) && !/本科/.test(notice.title)) return false;
    if (audience === "研究生" && /本科/.test(notice.title) && !/研究生/.test(notice.title)) return false;
    if (weeklyExam) {
      // 同周的上课、封楼等通知不能代替考试安排。活动日从通知内容取，不能用发布日期代替。
      const { label, start, end } = weeklyExam;
      if (!/考试|考场|补考|缓考/.test(notice.title) && !compact.includes(label + "为考试周")) return false;
      if (!compact.includes(label) && !examInWeek(spaced, notice.date, start, end)) return false;
    }
    return identifiers.every(group => group.some(matches => matches(notice.date + "\n" + compact, spaced)));
  };
}

export function createHybridSearch(
  index: SearchIndex, harness: ReturnType<typeof buildHarness>,
  backend: SemanticBackend | undefined, signal: AbortSignal,
  identifierGroups?: string[][],
) {
  const cache = new Map<string, Promise<Encoded>>();
  const { data, weeklyExam } = harness;
  const groups = identifierGroups ?? data.identifiers.map(id => [id]);
  const audience = data.origins.audience === "question" ? data.audience : undefined;
  const articleRules = audience || groups.length || weeklyExam ? { groups, audience, weeklyExam } : undefined;
  const accepts = articleRules && articleFilter(articleRules);
  const latest = /最近|最新|近期|刚发布|考试周/.test(harness.question);
  const topic = data.topic && normalize(harness.question).includes(normalize(data.topic)) ? normalize(data.topic) : undefined;
  let unavailable: string | undefined;
  return async function search(input: Search, gaps: string[]) {
    signal.throwIfAborted();
    const filtered = articleRules ? { ...input, accepts, articleRules } : input;
    const start = performance.now();
    // 单轮检索在纯关键词模式下也要遵守原问题的编号和对象约束。
    const fallback = identifierGroups || weeklyExam ? filtered : input;
    const skip = async (status: string) => ({ results: await index.search(fallback, signal), semantic: { status, reused: false, ms: 0 } });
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
    // 查询向量只在本轮复用。等待云端编码时先完成本地关键词检索。
    const revision = backend.revision?.();
    // 先接住编码失败，避免 Worker 冷启动期间产生未处理的 rejection。
    const encoding = pending.then(value => ({ value }), (error: unknown) => ({ error }));
    let lexical = await index.search(filtered, signal);
    const elapsed = () => Math.round((performance.now() - start) * 100) / 100;
    try {
      const encoded = await encoding;
      if ("error" in encoded) throw encoded.error;
      const { digest, vector } = encoded.value;
      const beforeRank = backend.revision?.();
      signal.throwIfAborted();
      let semantic;
      if (backend.rank) semantic = await backend.rank(digest, vector, filtered, signal);
      else {
        const passages = backend.snapshot(digest);
        if (passages?.length) semantic = nearest(passages, vector, filtered);
      }
      signal.throwIfAborted();
      if (beforeRank !== backend.revision?.()) throw new EmbeddingError("catalog-changed");
      if (!semantic) throw new EmbeddingError("not-ready");
      // 云端编码期间可能发生改稿或撤稿，不把旧候选与新快照合并。
      if (revision !== backend.revision?.()) lexical = await index.search(filtered, signal);
      if (beforeRank !== backend.revision?.()) return skip("catalog-changed");
      return { results: fuse(lexical, semantic, latest, input.scope, input.terms.length > 1 ? topic : undefined),
        semantic: { status: semantic.length ? "ok" : "below-threshold", reused, ms: elapsed() } };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof EmbeddingError) unavailable = error.message;
      else if (error instanceof Error && error.name === "TimeoutError") unavailable = "timeout";
      else if (error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR") unavailable = "index-error";
      else throw error;
      return { results: filtered === fallback && revision === backend.revision?.() ? lexical : await index.search(fallback, signal),
        semantic: { status: unavailable, reused, ms: elapsed() } };
    }
  };
}
