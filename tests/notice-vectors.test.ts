import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { noticeVectors } from "../src/lib/agent/semantic.ts";
import { bgeM3, dimensions, embeddingModel, embeddingVersion, type Embedder } from "../src/lib/notices/embedding.ts";
import { NoticeIndex, type IndexedNotice } from "../src/lib/notices/index.ts";
import { chunks, vectorFile, VectorStore } from "../src/lib/notices/vectors.ts";

function notice(id: number, text = "选课时间") : IndexedNotice {
  return { key: "campus/" + id, source: "campus", date: "2026-12-01", title: "课程" + id,
    url: `https://jxyxbzzx.dlut.edu.cn/info/1389/${id}.htm`, text, attachments: [] };
}
function unit(i = 0) {
  const v = new Float32Array(dimensions);
  v[i] = 1;
  return v;
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "notice-vectors-"));
  const index = new NoticeIndex(dir);
  let store = new VectorStore(dir);
  const write = (docs: IndexedNotice[]) => {
    index.merge([{ source: "campus", status: "ok", notices: docs }], true);
    for (const doc of docs) index.save(doc.key, doc.text, doc.attachments);
  };
  t.after(async () => {
    store.close();
    index.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, index, write, store, reopen(readOnly = false) {
    store.close();
    return store = new VectorStore(dir, readOnly);
  } };
}

test("沿段落和表格行分段，长段重叠，保留附件名，微信只有标题", () => {
  const doc = notice(1, "一".repeat(350) + "\n教室\t日期\n" + "二".repeat(800));
  doc.attachments = [{ name: "通知.pdf", id: "never-embed-id" }];
  const segments = chunks(doc);
  assert.equal(segments.length, 3);
  assert.ok(segments[0].text.endsWith("教室\t日期"));
  assert.equal(segments[1].text.slice(-60), segments[2].text.slice(0, 60));
  assert.deepEqual(segments.map(s => s.position), [0, 1, 2]);
  assert.ok(segments.every(s => s.text.length <= 500 && s.input.startsWith("校区通知 · 课程1")));
  assert.ok(segments[2].text.includes("通知.pdf"));
  assert.doesNotMatch(segments[2].input, /never-embed-id/);
  assert.equal(chunks({ ...doc, key: "wechat/demo" })[0].input, doc.title);
});

test("BGE-M3 使用独立密钥，按返回序号重排并归一化批量向量", async t => {
  t.mock.property(process, "env", { NODE_ENV: "test", LLM_API_KEY: "chat-only", EMBEDDING_API_KEY: "" });
  assert.equal(bgeM3(), undefined);
  process.env.EMBEDDING_API_KEY = "chat-only";
  assert.equal(bgeM3(), undefined);
  process.env.EMBEDDING_API_KEY = "test-embedding";
  const client = bgeM3(async (url, init) => {
    assert.equal(url, "https://api.siliconflow.cn/v1/embeddings");
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.cache, "no-store");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-embedding");
    assert.deepEqual(JSON.parse(String(init?.body)), {
      model: "BAAI/bge-m3", input: ["甲", "乙"], encoding_format: "float",
    });
    return Response.json({ model: embeddingModel, data: [
      { index: 1, embedding: Array.from(unit(2), v => v * 4) },
      { index: 0, embedding: Array.from(unit(1), v => v * 3) },
    ] });
  })!;
  assert.deepEqual(await client.embed(["甲", "乙"], new AbortController().signal), [unit(1), unit(2)]);
});

test("拒绝错误模型、缺项、重复编号和无效向量，限流和鉴权错误不暴露响应", async t => {
  t.mock.property(process, "env", { NODE_ENV: "test", EMBEDDING_API_KEY: "test-embedding" });
  const signal = new AbortController().signal;
  const valid = { index: 0, embedding: [...unit()] };
  for (const embedding of [[], [1], Array(dimensions).fill(0), Array(dimensions).fill(null)]) {
    const client = bgeM3(async () => Response.json({ model: embeddingModel, data: [{ index: 0, embedding }] }))!;
    await assert.rejects(client.embed(["测试"], signal), /invalid-vector/);
  }
  for (const data of [[], [valid, valid], [valid, { ...valid, index: 2 }], [valid, null]]) {
    const client = bgeM3(async () => Response.json({ model: embeddingModel, data }))!;
    await assert.rejects(client.embed(["甲", "乙"], signal), /invalid/);
  }
  const wrong = bgeM3(async () => Response.json({ model: "other", data: [valid] }))!;
  await assert.rejects(wrong.embed(["测试"], signal), /model-mismatch/);
  for (const [status, message] of [[401, "auth"], [403, "auth"], [429, "rate-limit"], [503, "service-error"]] as const) {
    const client = bgeM3(async () => new Response("private upstream error", { status }))!;
    await assert.rejects(client.embed(["测试"], signal), { message });
  }
  await assert.rejects(bgeM3(async () => { throw new TypeError("private"); })!.embed(["测试"], signal), { message: "offline" });
  const controller = new AbortController();
  const abort = bgeM3(async () => { controller.abort(); throw controller.signal.reason; })!;
  await assert.rejects(abort.embed(["测试"], controller.signal), { name: "AbortError" });
});

test("BGE-M3 索引与旧库隔离，查询使用原始语义文本，不添加 Qwen 指令", async t => {
  const { dir, index, store, write } = await fixture(t);
  const legacy = join(dir, "notice-vectors.sqlite");
  await writeFile(legacy, "old vectors");
  write([notice(1)]);
  const inputs: string[][] = [];
  const client = { version: embeddingVersion, async embed(batch: string[]) {
    inputs.push(batch);
    return batch.map(() => unit());
  } };
  await store.sync(index, client);
  const backend = noticeVectors(index, client, dir);
  const { digest } = await backend.encode("查询截止时间", new AbortController().signal);
  assert.deepEqual(inputs, [["校区通知 · 课程1\n选课时间"], ["查询截止时间"]]);
  assert.equal(backend.snapshot(digest)?.length, 1);
  assert.equal(backend.snapshot("qwen"), undefined);
  assert.equal(await readFile(legacy, "utf8"), "old vectors");
});

test("按 8 段提交，失败后重开续建，更新和撤稿不留旧结果，只读重放不重新建库", async t => {
  const { index, store, write, reopen } = await fixture(t);
  const docs = Array.from({ length: 10 }, (_, i) => notice(i + 1));
  write(docs);
  const batches: number[] = [];
  const client: Embedder = { version: "v1", embed: async inputs => {
    batches.push(inputs.length);
    if (batches.length === 2) throw new Error("模拟中断");
    return inputs.map(() => unit(3));
  } };
  await assert.rejects(store.sync(index, client), /模拟中断/);
  assert.equal(store.snapshot(index, "v1"), undefined);
  const restored = reopen();
  assert.deepEqual(await restored.sync(index, client), { chunks: 10, embedded: 2 });
  assert.deepEqual(batches, [8, 2, 2]);
  assert.equal((await restored.sync(index, client)).embedded, 0);
  assert.deepEqual(restored.snapshot(index, "v1")![0].vector, unit(3));
  index.save("campus/2", "新正文", []);
  assert.equal(restored.snapshot(index, "v1"), undefined);
  assert.equal((await restored.sync(index, client)).embedded, 1);
  write(docs.slice(2));
  assert.equal((await restored.sync(index, client)).embedded, 0);
  assert.equal(reopen(true).snapshot(index, "v1")!.length, 8);
});

test("100 个独立后端复用同一快照，跨连接修改、同步中断和撤稿不会返回旧内容", async t => {
  const { index, dir, store, write } = await fixture(t);
  const client = { version: "v1", async embed(batch: string[]) { return batch.map(() => unit()); } };
  write([notice(1), notice(2)]);
  await store.sync(index, client);
  const reader = new NoticeIndex(dir, { readOnly: true });
  const snapshot = () => noticeVectors(reader, client, dir).snapshot(client.version);
  const load = t.mock.method(reader, "vectorDocuments");
  const first = snapshot();
  assert.equal(first?.length, 2);
  for (let i = 0; i < 100; i++) assert.equal(snapshot(), first);
  assert.equal(load.mock.callCount(), 1);
  index.save("campus/1", "变更", []);
  assert.equal(snapshot(), undefined);
  await store.sync(index, client);
  assert.equal(snapshot()?.find(p => p.article.key === "campus/1")?.text, "变更");
  write([notice(2)]);
  assert.deepEqual(snapshot()?.map(p => p.article.key), ["campus/2"]);
  await store.sync(index, { ...client, version: "v2" });
  assert.equal(snapshot(), undefined);
  assert.equal(noticeVectors(reader, client, dir).snapshot("v2")?.length, 1);
  reader.close();
  assert.throws(snapshot);
});

test("构建中途收到其他连接的提交时丢弃快照", async t => {
  const { index, dir, store, write } = await fixture(t);
  const client = { version: "v1", async embed() { return [unit()]; } };
  write([notice(1)]);
  await store.sync(index, client);
  const reader = new NoticeIndex(dir, { readOnly: true });
  const original = reader.vectorDocuments.bind(reader);
  t.mock.method(reader, "vectorDocuments", () => {
    const rows = original();
    index.save("campus/1", "已经更新", []);
    return rows;
  }, { times: 1 });
  assert.equal(reader.vectorSnapshot(dir, client.version), undefined);
  assert.equal(reader.vectorSnapshot(dir, client.version), undefined);
  await store.sync(index, client);
  assert.equal(reader.vectorSnapshot(dir, client.version)?.[0].text, "已经更新");
  reader.close();
});

test("同内容轮询不重建，增量同步只读变化的通知，撤稿和正文缩短清理多余分片", async t => {
  const { index, dir, write } = await fixture(t);
  const docs = [notice(1, "报".repeat(530)), notice(2)];
  write(docs);
  const client = { version: "v1", async embed(batch: string[]) { return batch.map(() => unit()); } };
  const read = t.mock.method(index, "vectorDocuments");
  assert.deepEqual(await index.syncVectors(client), { chunks: 3, embedded: 3 });
  const reader = new NoticeIndex(dir, { readOnly: true });
  const snapshot = reader.vectorSnapshot(dir, "v1");
  assert.ok(snapshot);
  const parts = snapshot.filter(p => p.article.key === "campus/1");
  assert.equal(parts[0].article, parts[1].article);
  assert.equal(snapshot[0].vector.buffer, snapshot[2].vector.buffer);
  assert.equal(snapshot[1].vector.byteOffset, dimensions * 4);
  assert.equal(snapshot[0].vector.buffer.byteLength, 3 * dimensions * 4);
  reader.search({ terms: ["选课"] });
  const engine = reader.searchStats;
  write(docs);
  assert.deepEqual(await index.syncVectors(client), { chunks: 3, embedded: 0 });
  assert.equal(read.mock.callCount(), 1);
  reader.search({ terms: ["选课"] });
  assert.equal(reader.searchStats, engine);
  assert.equal(reader.vectorSnapshot(dir, "v1"), snapshot);
  index.save("campus/1", "新", []);
  assert.deepEqual(await index.syncVectors(client), { chunks: 2, embedded: 1 });
  assert.deepEqual(read.mock.calls.at(-1)?.arguments, [["campus/1"]]);
  write([docs[1]]);
  assert.deepEqual(await index.syncVectors(client), { chunks: 1, embedded: 0 });
  const db = new DatabaseSync(join(dir, vectorFile));
  assert.equal(db.prepare("SELECT count(*) n FROM chunks").get()?.n, 1);
  db.exec("DELETE FROM chunks");
  db.close();
  assert.equal(reader.vectorSnapshot(dir, "v1"), undefined);
  assert.deepEqual(await index.syncVectors(client), { chunks: 1, embedded: 1 });
  assert.equal(read.mock.calls.at(-1)?.arguments[0], undefined);
  reader.close();
});

test("向量编码期间正文变化时不发布迟到结果，后续校验可恢复", async t => {
  const { index, dir, write, store } = await fixture(t);
  const pending = Promise.withResolvers<Float32Array[]>();
  const client = { version: "v1", embed: () => pending.promise };
  write([notice(1)]);
  const task = store.sync(index, client);
  index.save("campus/1", "更新", []);
  assert.equal(index.vectorSnapshot(dir, "v1"), undefined);
  pending.resolve([unit()]);
  await assert.rejects(task, /catalog-changed/);
  assert.equal(index.vectorSnapshot(dir, "v1"), undefined);
  assert.equal((await store.sync(index, client)).embedded, 1);
  assert.equal(index.vectorSnapshot(dir, "v1")?.[0].text, "更新");
  index.markStale("campus/1");
  assert.deepEqual(index.vectorSnapshot(dir, "v1"), []);
  index.save("campus/1", "更新", []);
  assert.equal(index.vectorSnapshot(dir, "v1")?.length, 1);
});

test("编码版本变化时拒用旧向量，重建后才可读取", async t => {
  const { index, store, write } = await fixture(t);
  write([notice(1)]);
  const client: Embedder = { version: "old", embed: async () => [unit()] };
  await store.sync(index, client);
  assert.equal(store.snapshot(index, "new"), undefined);
  assert.equal((await store.sync(index, { ...client, version: "new" })).embedded, 1);
  assert.equal(store.snapshot(index, "old"), undefined);
  assert.equal(store.snapshot(index, "new")!.length, 1);
});

test("查询侧逐篇替换向量，增删改和未完成的批次不会重读整库", async t => {
  const { index, dir, write, store } = await fixture(t);
  const client = { version: "v1", async embed(batch: string[]) { return batch.map(() => unit()); } };
  write([notice(1), notice(2)]);
  await store.sync(index, client);
  const load = t.mock.method(index, "vectorDocuments");
  const get = () => index.vectorIndex(dir, "v1");
  const first = get()!;
  const untouched = first.articles.get("campus/2");
  index.save("campus/1", "改".repeat(550), []);
  assert.equal(get(), undefined);
  await store.sync(index, client);
  assert.equal(get(), first);
  assert.deepEqual(load.mock.calls.at(-1)?.arguments, [["campus/1"]]);
  assert.equal(first.count, 3);
  assert.equal(first.articles.get("campus/2"), untouched);
  write([notice(2), notice(3)]);
  await store.sync(index, client);
  assert.equal(get(), first);
  assert.equal(first.count, 2);
  assert.equal(first.articles.has("campus/1"), false);
  assert.ok(first.articles.has("campus/3"));
  assert.ok(load.mock.calls.at(-1)?.arguments[0]);
});
