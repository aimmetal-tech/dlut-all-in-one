import assert from "node:assert/strict";
import { test } from "node:test";
import { academicCalendar } from "../src/lib/agent/calendar.ts";
import { buildHarness } from "../src/lib/agent/harness.ts";
import { createHybridSearch, fuse, nearest, type SemanticBackend } from "../src/lib/agent/semantic.ts";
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
  { article: article(3), text: "无关", vector: unit(0.3) }];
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

test("模型不在线、超时或版本不一致时保留原排序，用户取消必须继续传播", async () => {
  const lexical = [keyword(1), keyword(2)];
  const index = { search: (input: { accepts?: unknown }) => input.accepts ? [] : lexical };
  for (const reason of ["offline", "model-missing", "model-changed", "not-ready", "timeout"]) {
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
