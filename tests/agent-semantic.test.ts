import assert from "node:assert/strict";
import { test } from "node:test";
import { answerNotices } from "../src/lib/agent/assistant.ts";
import type { AnswerEvent } from "../src/lib/agent/chat.ts";
import { academicCalendar } from "../src/lib/agent/calendar.ts";
import { buildHarness } from "../src/lib/agent/harness.ts";
import { createHybridSearch, fuse, nearest, ranked, type SemanticBackend } from "../src/lib/agent/semantic.ts";
import { PassageIndex } from "../src/lib/notices/vectors.ts";
import { dimensions, EmbeddingError } from "../src/lib/notices/embedding.ts";
import type { IndexedNotice, NoticeHit } from "../src/lib/notices/index.ts";

const now = new Date("2026-12-13T04:00:00Z");
const context = (question: string) => buildHarness({ question, history: [] }, academicCalendar(now), now);
const unit = (score: number) => {
  const v = new Float32Array(dimensions);
  v[0] = score;
  v[1] = Math.sqrt(1 - score * score);
  return v;
};
const signal = new AbortController().signal;
function article(n: number, title = "普通通知"): IndexedNotice {
  return { key: "campus/" + n, source: "campus", date: "2026-12-01", title,
    url: "https://jxyxbzzx.dlut.edu.cn/info/1389/" + n + ".htm", text: "原文", attachments: [] };
}
function keyword(n: number): NoticeHit {
  return { ...article(n), snippet: "关键词片段", matchedTerms: ["通知"], matchType: "exact", bm25: -2, ranks: { relevance: n } };
}
const rows = [{ article: article(1), text: "次要段落", vector: unit(0.7) },
  { article: article(1), text: "最符合的原文段落", vector: unit(0.9) },
  { article: article(2), text: "第二篇", vector: unit(0.8) },
  { article: article(3), text: "低于 BGE-M3 阈值", vector: unit(0.60) }];
const online: SemanticBackend = { encode: async () => ({ vector: unit(1), digest: "model" }), snapshot: () => rows };

test("语义路按每篇最高相似度保留原段，先过滤再截断，RRF 按名次合并", () => {
  const input = { terms: ["关键词"] };
  const hits = nearest(rows, unit(1), input);
  assert.deepEqual(hits.map(h => h.key), ["campus/1", "campus/2"]);
  assert.equal(hits[0].snippet, "最符合的原文段落");
  assert.deepEqual(nearest(rows, unit(1), { ...input, source: "courses" }), []);
  assert.deepEqual(nearest(rows, unit(1), { ...input, from: "2026-12-02" }), []);
  const crowded = [...Array.from({ length: 15 }, (_, i) => ({
    article: article(i + 5, "往年"), text: "", vector: unit(1),
  })), ...rows];
  assert.equal(nearest(crowded, unit(1), input).length, 10);
  assert.equal(nearest(crowded, unit(1), { ...input, scope: { strict: true, matches: title => title !== "往年" } })[0].key, "campus/1");
  const lexical = [keyword(4), keyword(1)];
  lexical[0].ranks.latest = 1;
  const result = fuse(lexical, hits, false, undefined);
  assert.equal(result.length, 3);
  assert.equal(result[0].rrf, 1 / 62 + 1 / 61);
  assert.equal(result[0].ranks.semantic, 1);
  assert.equal(result[0].bm25, -2);
  assert.equal(result[2].matchType, "semantic");
  assert.equal(fuse(lexical, hits, true, undefined)[0].key, "campus/4");
  assert.equal(fuse(Array.from({ length: 20 }, (_, i) => keyword(i + 10)), hits, false, undefined).length, 20);
});

test("同篇多片只过滤一次，不复用上一轮的筛选结论", () => {
  const a = article(1);
  const passages = rows.slice(0, 2).map(p => ({ ...p, article: a }));
  let checks = 0;
  const filtered = nearest(passages, unit(1), { terms: ["通知"], accepts: () => ++checks === 1 });
  assert.equal(checks, 1);
  assert.equal(filtered[0].snippet, "最符合的原文段落");
  assert.deepEqual(nearest(passages, unit(1), { terms: ["通知"], accepts: () => false }), []);
});

test("语义检索按软件学院或具体栏目过滤，其他来源不占候选位", () => {
  const entries = [...rows, ...(["ss-events", "ss-results"] as const).map(source => ({
    article: { ...article(5), source, key: source + "/5" }, text: "竞赛", vector: unit(0.8),
  }))];
  assert.equal(nearest(entries, unit(1), { terms: ["竞赛"], source: "software" }).length, 2);
  assert.deepEqual(nearest(entries, unit(1), { terms: ["竞赛"], source: "ss-results" }).map(h => h.key), ["ss-results/5"]);
});

test("向量请求与关键词检索重叠；单轮查询复用并最多生成两个不同向量", async () => {
  let count = 0, scanned = 0;
  const ready = Promise.withResolvers<void>();
  const search = createHybridSearch({ search() { scanned++; return []; } }, context("查询报名信息"), {
    ...online, async encode() {
      count++;
      await ready.promise;
      return { vector: unit(1), digest: "m" };
    },
  }, signal);
  const first = search({ terms: ["报名"] }, []);
  assert.equal(count, 1);
  assert.equal(scanned, 1);
  ready.resolve();
  assert.equal((await first).semantic.status, "ok");
  assert.ok((await search({ terms: ["报名"], from: "2026-01-01" }, [])).semantic.reused);
  assert.equal((await search({ terms: ["更正"] }, ["查更正"])).semantic.status, "ok");
  assert.equal((await search({ terms: ["补充"] }, ["查补充"])).semantic.status, "budget");
  assert.equal(count, 2);
});

test("等待查询编码期间撤稿，成功和降级都丢弃旧候选", async () => {
  for (const ready of [true, false]) {
    let revision = 1;
    const index = { search: () => revision === 1 ? [keyword(9)] : [] };
    const search = createHybridSearch(index, context("报名"), {
      ...online, revision: () => revision, snapshot: () => ready ? rows : undefined,
    }, signal);
    const pending = search({ terms: ["报名"] }, []);
    revision++;
    assert.ok(!(await pending).results.some(hit => hit.key === "campus/9"));
  }
});

test("模型不在线、超时或版本不一致时保留原排序，用户取消必须继续传播", async () => {
  const lexical = [keyword(1), keyword(2)];
  const index = { search: (input: { accepts?: unknown }) => input.accepts ? [] : lexical };
  for (const reason of ["offline", "model-mismatch", "auth", "rate-limit", "service-error", "not-ready", "timeout"]) {
    const backend = { ...online, snapshot: () => undefined, encode: async () => {
      if (reason === "timeout") throw new DOMException("expired", "TimeoutError");
      if (reason !== "not-ready") throw new EmbeddingError(reason);
      return { vector: unit(1), digest: "m" };
    } };
    const result = await createHybridSearch(index, context("本科生选课"), backend, signal)({ terms: ["选课"] }, []);
    assert.equal(result.results, lexical);
    assert.equal(result.semantic.status, reason);
  }
  const controller = new AbortController();
  const search = createHybridSearch(index, context("怎么办"), { ...online, async encode(_, s) {
    controller.abort();
    s.throwIfAborted();
    return { vector: unit(1), digest: "m" };
  } }, controller.signal);
  await assert.rejects(search({ terms: ["怎么办"] }, []), { name: "AbortError" });
});

test("向量相似不能覆盖课程代码、考试序号、日期或明确的学生类别", async () => {
  const texts = ["本科 CS101 第44次 2026年12月13日", "本科 CS1010 第44次 2026年12月13日",
    "研究生 CS101 第44次 2026年12月13日", "本科 CS101 第43次 2026年12月13日", "本科 CS101 第44次 2026年12月14日"];
  const search = createHybridSearch({ search: () => [] }, context("本科 CS101 第44次 2026-12-13"), {
    ...online, snapshot: () => texts.map((text, i) => ({ article: article(i, text), text, vector: unit(1) })),
  }, signal);
  const result = await search({ terms: ["考试"] }, []);
  assert.deepEqual(result.results.map(h => h.key), ["campus/0"]);
});

test("多词查考试周时广义考试安排不能淹没集中考试周及最新三篇通知", async () => {
  const weekly = Array.from({ length: 10 }, (_, i) => keyword(i + 1));
  weekly.forEach((h, i) => { h.ranks.latest = 10 - i; h.matchedTerms = ["考试安排"]; });
  const central = { ...keyword(11), matchedTerms: ["考试周"] };
  const backend = { ...online, snapshot: () => weekly.map((_, i) => ({
    article: article(i + 1), text: "分周安排", vector: unit(1),
  })) };
  const search = createHybridSearch({ search: () => [...weekly, central] }, context("考试周怎么安排"), backend, signal);
  const { results } = await search({ terms: ["考试安排", "考试周"] }, []);
  assert.deepEqual(results.slice(0, 4).map(h => h.key), ["campus/10", "campus/9", "campus/8", central.key]);
});

test("只有向量候选，未读原文时不展示模型猜测或引用，调试事件不含提问与片段", async () => {
  const events: AnswerEvent[] = [], trace: unknown[] = [];
  const question = "图书馆馆际互借要等几天？";
  let calls = 0;
  await answerNotices({ question, history: [] }, {
    index: { hasContent: () => true, status: () => ({ partial: false, stale: false }),
      search: () => [], read: () => assert.fail("不应读取") },
    vectors: online, trace: event => trace.push(event),
    model: async ({ onText }) => {
      if (!calls++) return [{ type: "tool_use", id: "s", name: "search_notices", input: { terms: ["馆际互借"] } }];
      onText("错误回答[1]");
      return [{ type: "text", text: "错误回答[1]" }];
    },
  }, signal, event => events.push(event), "agentic");
  assert.equal(calls, 2);
  assert.match(JSON.stringify(trace), /"matchType":"semantic"/);
  assert.match(JSON.stringify(trace), /no-evidence/);
  assert.doesNotMatch(JSON.stringify(trace), /馆际互借|原文段落|错误回答|vector/);
  assert.doesNotMatch(JSON.stringify(events), /错误回答/);
  assert.deepEqual(events.at(-1), { type: "done", sources: [], warning: undefined });
});

test("大集合走近邻图，重排保留最佳分片，删除和替换同步，强筛选只读取目标范围", () => {
  const data = new PassageIndex();
  const pool = Array.from({ length: 650 }, (_, n) => {
    const vector = new Float32Array(dimensions);
    vector[n + 1] = 1;
    return { article: article(n), vector, text: "段落" };
  });
  pool[4].vector = unit(1);
  data.replace(pool);
  const index = { rangeKeys: () => ["campus/4"] };
  const search = () => ranked(data, unit(1), { terms: ["查询"] }, index);
  const first = search();
  assert.equal(first.path, "hnsw");
  assert.ok(first.scanned < 650);
  assert.equal(first.hits[0].key, "campus/4");
  data.replace([{ ...pool[4], text: "已修改" }, { article: article(800), text: "新增", vector: unit(0.96) }], ["campus/4", "campus/800"]);
  assert.deepEqual(search().hits.map(h => h.snippet), ["已修改", "新增"]);
  assert.equal(ranked(data, unit(1), { terms: [], source: "campus" }, index).scanned, 1);
  data.replace([], ["campus/4"]);
  assert.deepEqual(search().hits.map(h => h.key), ["campus/800"]);
  assert.equal(ranked(data, unit(1), { terms: [], accepts: () => true }, index).path, "exact");
  assert.equal(ranked(data, unit(1), { terms: [], scope: { strict: false, matches: () => false } }, index).path, "fallback");
});
