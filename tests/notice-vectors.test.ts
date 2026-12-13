import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { dimensions, embeddingModel, ollama, type Embedder } from "../src/lib/notices/embedding.ts";
import { NoticeIndex, type IndexedNotice } from "../src/lib/notices/index.ts";
import { chunks, VectorStore } from "../src/lib/notices/vectors.ts";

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
  return { index, write, store, reopen(readOnly = false) {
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

test("本机 Ollama 只接收指定模型和文本，校验向量与摘要，不携带密钥", async () => {
  const client = ollama(async (url, init) => {
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).has("authorization"), false);
    if (url === "http://127.0.0.1:11434/api/tags") return Response.json({ models: [{ name: embeddingModel, digest: "v1" }] });
    assert.equal(url, "http://127.0.0.1:11434/api/embed");
    assert.deepEqual(JSON.parse(String(init?.body)), { model: embeddingModel, input: ["测试"], truncate: false });
    return Response.json({ embeddings: [Array.from(unit(), v => v * 2)] });
  });
  const signal = new AbortController().signal;
  assert.equal(await client.digest(signal), "v1");
  assert.deepEqual((await client.embed(["测试"], signal))[0], unit());
  for (const embeddings of [[], [[1]], [Array(dimensions).fill(0)], [Array(dimensions).fill(null)]]) {
    await assert.rejects(ollama(async () => Response.json({ embeddings })).embed(["测试"], signal), /invalid/);
  }
  await assert.rejects(ollama(async () => Response.json({ models: [] })).digest(signal), /model-missing/);
  await assert.rejects(ollama(async () => { throw new TypeError(); }).digest(signal), /offline/);
});

test("按 8 段提交，失败后重开续建，更新和撤稿不留旧结果，只读重放不重新建库", async t => {
  const { index, store, write, reopen } = await fixture(t);
  const docs = Array.from({ length: 10 }, (_, i) => notice(i + 1));
  write(docs);
  const batches: number[] = [];
  const client: Embedder = { digest: async () => "v1", embed: async inputs => {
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

test("模型切换时拒用混合版本，变更后重新生成", async t => {
  const { index, store, write } = await fixture(t);
  write([notice(1)]);
  const client: Embedder = { digest: async () => "old", embed: async () => [unit()] };
  await store.sync(index, client);
  assert.equal(store.snapshot(index, "new"), undefined);
  let calls = 0;
  await assert.rejects(store.sync(index, { ...client, digest: async () => ++calls === 1 ? "new" : "newer" }), /model-changed/);
  assert.equal(store.snapshot(index, "new"), undefined);
  assert.equal((await store.sync(index, { ...client, digest: async () => "newer" })).embedded, 1);
  assert.equal(store.snapshot(index, "old"), undefined);
});
