import assert from "node:assert/strict";
import { test } from "node:test";
import { noticeVectors } from "../backend/runtime/lib/agent/semantic.ts";
import { bgeM3, dimensions, embeddingModel, type Embedder } from "../backend/runtime/lib/notices/embedding.ts";
import { NoticeIndex, type IndexedNotice } from "../backend/runtime/lib/notices/index.ts";
import { chunks } from "../backend/runtime/lib/notices/vectors.ts";

function notice(id: number, text = "选课时间") : IndexedNotice {
  return { key: "campus/" + id, source: "campus", date: "2026-12-01", title: "课程" + id,
    url: `https://jxyxbzzx.dlut.edu.cn/info/1389/${id}.htm`, text, attachments: [] };
}
function unit(i = 0) {
  const v = new Float32Array(dimensions);
  v[i] = 1;
  return v;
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

import { testDatabase } from "./postgres.ts";
import { syncVectors } from "../backend/runtime/lib/notices/vectors.ts";

test("pgvector 按版本精确查询，更新、模型切换与撤回仅影响对应通知",async t=>{
  const db=await testDatabase(t), index=new NoticeIndex(db);
  const docs=[notice(1),notice(2)];
  await index.merge([{source:"campus",notices:docs,status:"ok"}],true);
  const client:Embedder={version:"model",embed:async texts=>texts.map(()=>unit())};
  const vectors=noticeVectors(index,client);
  const rank=(version="model")=>vectors.rank!(version,unit(),{terms:["课程"]},new AbortController().signal);
  for(const doc of docs)await index.save(doc.key,doc.text,[]);
  assert.deepEqual(await index.syncVectors(client),{chunks:2,embedded:2});
  assert.equal((await rank())?.length,2);
  assert.equal(await rank("other"),undefined);
  assert.equal((await index.syncVectors(client)).embedded,0);
  await index.save("campus/1","新内容",[]);
  assert.deepEqual((await rank())?.map(r=>r.key),["campus/2"]);
  assert.equal((await index.search({terms:["新内容"]}))[0].key,"campus/1");
  await index.merge([{source:"campus",notices:[docs[0]],status:"ok"}],true);
  assert.equal(await rank(),undefined);
  assert.equal((await index.syncVectors(client)).embedded,1);
  assert.equal((await rank())?.[0].snippet,"新内容");
});

test("pgvector 分批中断可续建，未写齐的文章不参与语义检索", async t=>{
  const db=await testDatabase(t),index=new NoticeIndex(db);
  const doc=notice(1,"数据".repeat(2000));
  await index.merge([{source:"campus",notices:[doc],status:"ok"}],true);
  await index.save(doc.key,doc.text,[]);
  let calls=0;
  const client:Embedder={version:"v",embed:async texts=>{
    if(++calls===2)throw Error("中断");
    assert.ok(texts.length<=8);
    return texts.map(()=>unit());
  }};
  await assert.rejects(index.syncVectors(client),/中断/);
  const vectors=noticeVectors(index,client);
  const find=()=>vectors.rank!("v",unit(),{terms:[]},new AbortController().signal);
  assert.equal(await find(),undefined);
  const report=await index.syncVectors(client);
  assert.equal(report.embedded,report.chunks-8);
  assert.equal((await find())?.length,1);
});

test("pgvector 丢弃旧版本在途结果，模型切换与取消不复用过期分片", async t=>{
  const db=await testDatabase(t),index=new NoticeIndex(db);
  const doc=notice(1);
  await index.merge([{source:"campus",notices:[doc],status:"ok"}],true);
  await index.save(doc.key,doc.text,[]);
  const client:Embedder={version:"v2",embed:async texts=>{
    await index.save(doc.key,"替换",[]);
    return texts.map(()=>unit());
  }};
  await syncVectors(db,client);
  const rows=await db.all("SELECT body FROM passages WHERE embedding IS NOT NULL");
  assert.deepEqual(rows,[{body:"替换"}]);
  await assert.rejects(index.syncVectors(client,AbortSignal.abort()),{name:"AbortError"});
});
