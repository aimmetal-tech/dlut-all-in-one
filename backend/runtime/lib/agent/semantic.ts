import { literal, normalize, type ArticleRules, type NoticeHit, type Search } from "../notices/bm25.ts";
import { dimensions, EmbeddingError, type Embedder } from "../notices/embedding.ts";
import type { IndexedNotice, NoticeIndex } from "../notices/index.ts";
import { type Passage } from "../notices/vectors.ts";
import { matchesSource } from "../notices/feed.ts";
import type { buildHarness } from "./harness.ts";
import type { MeasureSearch } from "./cozeloop.ts";


export type SearchIndex = {
  search: (input: Search, signal: AbortSignal) => NoticeHit[] | Promise<NoticeHit[]>;
};
type Encoded = { digest: string; vector: Float32Array };
export type SemanticBackend = {
  revision?: () => number | Promise<number>;
  encode: (query: string, signal: AbortSignal) => Promise<Encoded>;
  rank?: (digest: string, vector: Float32Array, search: Search, signal: AbortSignal) => NoticeHit[] | undefined | Promise<NoticeHit[] | undefined>;
  snapshot?: (digest: string) => Passage[] | undefined;
};
export type SemanticStatus = { status: string; reused: boolean; ms: number };

export function noticeVectors(index:NoticeIndex,client:Embedder):SemanticBackend {
  return {
    revision:()=>index.revision(),
    async encode(query,signal) {
      const [vector]=await client.embed([query],signal);
      return {digest:client.version,vector};
    },
    async rank(digest,vector,input,signal) {
      signal.throwIfAborted();
      const rows=await index.db.all(`SELECT n.key,n.source,n.date,n.title,n.url,n.version,n.text,n.attachments,
        best.similarity,best.body,best.part,best.location FROM notices n CROSS JOIN LATERAL (
          SELECT 1-(p.embedding <=> $1::vector) AS similarity,p.body,p.part,p.location FROM passages p
          WHERE p.key=n.key AND p.version=n.version AND p.model=$2
          AND NOT EXISTS (SELECT 1 FROM passages other WHERE other.key=p.key AND other.version=p.version
            AND other.part=p.part AND other.model IS DISTINCT FROM $2)
          ORDER BY p.embedding <=> $1::vector LIMIT 1) best
        WHERE NOT n.stale AND n.date BETWEEN $3 AND $4 AND ($5::text IS NULL OR n.source=$5 OR ($5='software' AND n.source LIKE 'ss-%'))
        ORDER BY best.similarity DESC,n.date DESC,n.key DESC`,JSON.stringify([...vector]),digest,input.from??"",input.to??"9999-12-31",input.source??null);
      signal.throwIfAborted();
      if(!rows.length) return;
      const hits:NoticeHit[]=[];
      for(const row of rows){
        if(row.similarity<similarityThreshold) break;
        const {similarity,body,part,location,...article}=row;
        if(part!=="body")article.text+="\n"+body;
        if(!eligible(article as IndexedNotice,input))continue;
        hits.push({key:row.key,source:row.source,title:row.title,date:row.date,url:row.url,version:row.version,
          similarity,snippet:(part==="body"?"":location+" ")+body,matchedTerms:[],bm25:null,matchType:"semantic",ranks:{}});
      }
      if(input.scope) hits.sort((a,b)=>Number(input.scope!.matches(b.title))-Number(input.scope!.matches(a.title)));
      return hits.slice(0,10).map((hit,i)=>({...hit,ranks:{semantic:i+1}}));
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
  measure: MeasureSearch = async (_, work) => work(),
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
  const keyword = (query: Search) => measure("bm25", () => index.search(query, signal), {
    terms: query.terms, source: query.source, from: query.from, to: query.to, key: query.key,
    ...(query.scope ? { scope: harness.scope?.name, strictScope: query.scope.strict } : {}),
  });
  return async function search(input: Search, gaps: string[]) {
    signal.throwIfAborted();
    const filtered = articleRules ? { ...input, accepts, articleRules } : input;
    const start = performance.now();
    // 单轮检索在纯关键词模式下也要遵守原问题的编号和对象约束。
    const fallback = identifierGroups || weeklyExam ? filtered : input;
    const skip = async (status: string) => ({ results: await keyword(fallback), semantic: { status, reused: false, ms: 0 } });
    if (!backend) return skip("disabled");
    if (unavailable) return skip(unavailable);
    if (!input.terms.length) return skip("browse");
    const query = harness.query(input.terms, gaps);
    let pending = cache.get(query);
    const reused = !!pending;
    if (!pending) {
      if (cache.size >= 2) return skip("budget");
      pending = measure("bge-m3", () => backend.encode(query, AbortSignal.any([signal, AbortSignal.timeout(3000)])), { query });
      cache.set(query, pending);
    }
    // 查询向量只在本轮复用。等待云端编码时先完成本地关键词检索。

    // 先接住编码失败，避免 Worker 冷启动期间产生未处理的 rejection。
    const encoding = pending.then(value => ({ value }), (error: unknown) => ({ error }));
    const revision = backend.revision ? await backend.revision() : undefined;
    let lexical = await keyword(filtered);
    const elapsed = () => Math.round((performance.now() - start) * 100) / 100;
    try {
      const encoded = await encoding;
      if ("error" in encoded) throw encoded.error;
      const { digest, vector } = encoded.value;
      const beforeRank = await backend.revision?.();
      signal.throwIfAborted();
      const semantic = await measure("semantic_search", () => {
        if (backend.rank) return backend.rank(digest, vector, filtered, signal);
        const passages = backend.snapshot?.(digest);
        if (passages?.length) return nearest(passages, vector, filtered);
      }, {
        digest, terms: filtered.terms, source: filtered.source, from: filtered.from, to: filtered.to,
        ...(filtered.scope ? { scope: harness.scope?.name, strictScope: filtered.scope.strict } : {}),
      });
      signal.throwIfAborted();
      if (beforeRank !== await backend.revision?.()) throw new EmbeddingError("catalog-changed");
      if (!semantic) throw new EmbeddingError("not-ready");
      // 云端编码期间可能发生改稿或撤稿，不把旧候选与新快照合并。
      if (revision !== await backend.revision?.()) lexical = await keyword(filtered);
      if (beforeRank !== await backend.revision?.()) return skip("catalog-changed");
      return { results: await measure("rrf", () => fuse(lexical, semantic, latest, input.scope, input.terms.length > 1 ? topic : undefined),
        { lexicalCount: lexical.length, semanticCount: semantic.length, latest, topic: input.terms.length > 1 ? topic : undefined,
          ...(input.scope ? { scope: harness.scope?.name, strictScope: input.scope.strict } : {}) }),
        semantic: { status: semantic.length ? "ok" : "below-threshold", reused, ms: elapsed() } };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof EmbeddingError) unavailable = error.message;
      else if (error instanceof Error && error.name === "TimeoutError") unavailable = "timeout";
      else if (error instanceof Error && "code" in error && error.code === "57014") unavailable = "index-error";
      else throw error;
      return { results: filtered === fallback && revision === await backend.revision?.() ? lexical : await keyword(fallback),
        semantic: { status: unavailable, reused, ms: elapsed() } };
    }
  };
}
