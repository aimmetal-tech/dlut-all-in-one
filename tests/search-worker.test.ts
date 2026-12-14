import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SearchWorker, workerRetrieval } from "../src/lib/agent/worker-client.ts";
import { academicCalendar } from "../src/lib/agent/calendar.ts";
import { buildHarness } from "../src/lib/agent/harness.ts";
import { createRetrieval } from "../src/lib/agent/retrieval.ts";
import { NoticeIndex } from "../src/lib/notices/index.ts";
import { noticeRef } from "../src/lib/notices/feed.ts";

test("检索线程并发、取消、退出后恢复，跨连接增量与查询条件保持一致", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dlut-worker-"));
  const index = new NoticeIndex(dir);
  const worker = new SearchWorker(dir);
  t.after(async () => {
    await worker.close();
    index.close();
    await rm(dir, { recursive: true, force: true });
  });
  const docs = ["本科 CS101 选课", "本科 CS1010 选课", "研究生 CS101 选课", "2024年秋季本科 CS101 选课"]
    .map((title, i) => ({ title, source: "campus" as const, date: "2026-09-11", url: noticeRef("campus", String(i))!.url }));
  index.merge([{ source: "campus", status: "ok", notices: docs }], true);
  for (const [i, d] of docs.entries()) index.save("campus/" + i, d.title, []);
  const query = { terms: ["选课"] };
  const interrupted = assert.rejects(worker.run(query), /检索线程已退出/);
  await worker.close();
  await interrupted;
  const controller = new AbortController();
  const cancelled = worker.run(query, undefined, controller.signal);
  controller.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  const [all, none] = await Promise.all([worker.run(query), worker.run({ terms: ["其他"] })]);
  assert.equal(all.hits!.length, 4);
  assert.equal(none.hits!.length, 0);
  const now = new Date("2026-12-14T04:00:00Z");
  const harness = buildHarness({ question: "本学期本科生 CS101 怎么选课", history: [] }, academicCalendar(now), now);
  const vector = new Float32Array(1024);
  vector[0] = 1;
  const client = { version: "test", embed: async (texts: string[]) => texts.map(() => vector) };
  await index.syncVectors(client);
  const service = workerRetrieval(index, client, worker);
  const lookup = () => createRetrieval(service.index, harness, new AbortController().signal, undefined,
    service.vectors, [["CS101"]]).lookup(query, 1);
  const hits = await lookup();
  assert.deepEqual(hits.map(h => h.key), ["campus/0"]);
  assert.equal(hits[0].similarity, 1);
  index.merge([{ source: "campus", status: "ok", notices: docs.slice(1) }], true);
  assert.equal((await lookup()).length, 0);
  assert.equal((await worker.run(query)).fts!.updated, 1);
});
