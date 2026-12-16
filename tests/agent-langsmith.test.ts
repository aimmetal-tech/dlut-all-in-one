import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { RunCreate } from "langsmith/schemas";
import { answerNotices, type Assistant } from "../src/lib/agent/assistant.ts";
import { ConversationStore } from "../src/lib/agent/conversation.ts";
import { handleChat } from "../src/lib/agent/http.ts";
import { observeChat } from "../src/lib/agent/langsmith.ts";
import { createModel, type Model } from "../src/lib/agent/model.ts";
import { handleQQ } from "../src/lib/agent/proactive/qq.ts";
import { PushStore } from "../src/lib/agent/proactive/store.ts";
import { noticeRef } from "../src/lib/notices/feed.ts";
import { NoticeIndex } from "../src/lib/notices/index.ts";
import { siteCookie } from "../src/lib/site/http.ts";
import { SiteStore } from "../src/lib/site/store.ts";
import { testDatabase } from "./postgres.ts";

const config = { apiKey: "fake-model-key", baseURL: "https://api.deepseek.com", model: "deepseek-flash" };
const simple: Model = async () => [{ type: "text", text: "回答隐私样本" }];

async function receiver(t: TestContext, status = 200) {
  const batches: RunCreate[][] = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.url, "/runs/batch");
    assert.equal(req.method, "POST");
    assert.equal(req.headers["x-api-key"], "fake-trace-key");
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    batches.push(JSON.parse(body).post);
    res.writeHead(status).end(status === 200 ? "{}" : "上游错误隐私样本");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.mock.property(process, "env", { ...process.env, LANGSMITH_TRACING: "true", LANGSMITH_TRACING_SAMPLING_RATE: "1",
    LANGSMITH_API_KEY: "fake-trace-key", LANGSMITH_ENDPOINT: "http://127.0.0.1:" + address.port,
    LANGSMITH_PROJECT: "test-chat", LLM_API_KEY: config.apiKey, LLM_MODEL: config.model, LLM_BASE_URL: config.baseURL,
    DLUT_QQ_TOKEN: "fake-robot-key", EMBEDDING_API_KEY: "fake-vector-key" });
  return {
    batches,
    async received(n: number) {
      for (let i = 0; i < 200 && batches.length < n; i++) await delay(10);
      assert.equal(batches.length, n);
      return batches[n - 1];
    },
  };
}

async function web(t: TestContext) {
  const db = await testDatabase(t), site = new SiteStore(db), index = new NoticeIndex(db);
  const token = await site.register("tester", "password-for-tests", await site.issue(null));
  const user = (await site.user(token))!.id;
  const host = "127.0.0.1:3000";
  const id = crypto.randomUUID();
  const post = async (revision: number, options: Partial<Assistant> = {}, retry = false, conversation = id, signal?: AbortSignal) => {
    const res = await handleChat(new Request("http://" + host + "/api/agent/chat?conversationId=" + conversation, {
      method: "POST", signal, headers: { host, origin: "http://" + host, cookie: siteCookie(host) + "=" + token,
        "content-type": "application/json" }, body: JSON.stringify({ question: "问题隐私样本", revision, retry }),
    }), site, () => ({ index, model: simple, ...options }), new ConversationStore(db));
    return res.text();
  };
  return { db, index, post, id, user, token };
}

test("真实 SDK 批量上报模型、并行检索、复用与工具，只发送结构化字段", async t => {
  const collector = await receiver(t);
  const { index, post, id, user, token } = await web(t);
  const doc = { source: "campus" as const, title: "选课标题隐私样本", date: "2026-12-13", url: noticeRef("campus","18")!.url };
  await index.merge([{source:"campus", status:"ok", notices:[doc]}], true);
  await index.save("campus/18", "正文隐私样本", []);
  const call = (name: string, input: unknown) => ({ type: "tool_use", id: crypto.randomUUID(), name, input });
  const search = call("search_notices", { terms: ["选课", "检索隐私样本"] });
  const steps = [
    [search], [search, call("read_notice", { keys: ["campus/18"] })],
    [call("get_student_profile", {})], [{ type: "text", text: "回答隐私样本[1]" }],
  ];
  const model = createModel(config, async () => {
    const content = steps.shift()!;
    return Response.json({ content, stop_reason: content[0].type === "tool_use" ? "tool_use" : "end_turn",
      usage: { input_tokens: 7, output_tokens: 4, cache_read_input_tokens: 3, private: "模型隐私样本" } });
  });
  const text = await post(0, { model, student: async () => ({ profile: { name: "姓名隐私样本", studentNumber: "202588123456" } }),
    vectors: { encode: async () => ({ digest: "向量隐私样本", vector: new Float32Array([0.728168]) }),
      rank: async () => (await index.search({ terms: ["选课"] })).map(hit => ({...hit, similarity: 0.9})) } });
  assert.match(text, /"revision":1/);
  const runs = await collector.received(1);
  const root = runs[0], thread = root.extra!.metadata.thread_id;
  assert.match(thread, /^[0-9a-f]{64}$/);
  assert.equal(root.outputs!.delivery, "saved");
  assert.equal(root.outputs!.rounds, 4);
  assert.deepEqual(root.outputs!.citations, [{number:1,key:"campus/18"}]);
  assert.ok(root.outputs!.first_visible_ms >= 0);
  for (const r of runs) {
    assert.equal(r.session_name, "test-chat");
    assert.equal(r.extra!.metadata.thread_id, thread);
    assert.equal(r.trace_id, root.id);
    assert.ok(r.end_time);
    assert.ok(r.dotted_order!.startsWith(root.dotted_order!));
  }
  const models = runs.filter(r => r.run_type === "llm");
  assert.equal(models.length, 4);
  assert.equal(models[0].extra!.metadata.ls_provider, "deepseek");
  assert.equal(models[0].extra!.metadata.usage_metadata.total_tokens, 14);
  const searches = runs.filter(r => r.name === "search_notices");
  assert.equal(searches.length, 2);
  assert.equal(searches[1].extra!.metadata.reused, true);
  assert.equal(searches[0].outputs!.hits[0].key, "campus/18");
  assert.ok(searches[0].outputs!.hits[0].rrf > 0);
  assert.deepEqual(runs.filter(r => r.parent_run_id === searches[0].id).map(r => r.name).sort(),
    ["bge-m3","bm25","rrf","semantic_search"]);
  assert.equal(runs.find(r => r.name === "read_notice")!.outputs!.documents[0].key, "campus/18");
  assert.ok(runs.some(r => r.name === "get_student_profile"));
  const wire = JSON.stringify(runs);
  assert.doesNotMatch(wire, /隐私样本|202588123456|0\.728168|fake-.*-key|tool_use_id|system|messages/);
  for (const secret of [id, user, token, search.id]) assert.ok(!wire.includes(secret));
});

test("流式 Token 取累计值，首个模型输出与网页首段分开记录，取消和无效引用保留结局", async t => {
  const { received } = await receiver(t);
  const { post, id } = await web(t);
  const model = createModel(config, async () => {
    const frames = [
      { type:"message_start", message:{ usage:{input_tokens:15,cache_creation_input_tokens:2,output_tokens:1} } },
      { type:"content_block_start", index:0, content_block:{type:"text",text:""} },
      { type:"content_block_delta", index:0, delta:{type:"text_delta",text:"回答隐私样本"} },
      { type:"content_block_stop", index:0 },
      { type:"message_delta", delta:{stop_reason:"end_turn"}, usage:{output_tokens:6} },
      { type:"message_stop" },
    ];
    return new Response(frames.map(item=>"data: "+JSON.stringify(item)+"\n\n").join(""),
      { headers: { "content-type": "text/event-stream" } });
  });
  assert.match(await post(0,{model}), /"revision":1/);
  const [root,llm] = await received(1);
  assert.equal(llm.events![0].name,"new_token");
  assert.equal(llm.extra!.metadata.usage_metadata.total_tokens,23);
  assert.ok(root.outputs!.first_visible_ms >= llm.extra!.metadata.first_token_ms);
  assert.doesNotMatch(JSON.stringify(llm),/隐私样本/);
  const controller = new AbortController();
  await post(1,{model: async args=>{controller.abort();return simple(args);}},false,id,controller.signal);
  const cancelled = await received(2);
  assert.equal(cancelled[0].outputs!.delivery,"cancelled");
  assert.ok(cancelled.every(r=>r.end_time && r.error==="cancelled"));
  await post(1,{model:async()=>[{type:"text",text:"无效[8]"}]});
  assert.equal((await received(3))[0].error,"invalid-citation");
});

test("Web 重答串联，清空、切换和并发会话隔离，保存冲突单独标记", async t => {
  const { batches, received } = await receiver(t);
  const { db, post, id, user } = await web(t);
  const store = new ConversationStore(db,id);
  await post(0);
  const first = (await received(1))[0];
  await post(1, {}, true);
  const retry = (await received(2))[0];
  assert.notEqual(first.id, retry.id);
  assert.equal(retry.extra!.metadata.retry, true);
  assert.equal(first.extra!.metadata.thread_id, retry.extra!.metadata.thread_id);
  await store.reset(user,2);
  await Promise.all([post(3),post(0, {}, false, crypto.randomUUID())]);
  await received(4);
  assert.equal(new Set(batches.map(b=>b[0].extra!.metadata.thread_id)).size, 3);
  assert.match(await post(4, {model: async args => { await store.reset(user,4); return simple(args); }}), /"conflict"/);
  const conflict = (await received(5))[0];
  assert.equal(conflict.outputs!.reason, "answered");
  assert.equal(conflict.error, "conflict");
});

test("QQ 只记录回复入队，/clear 后分组变化，未知工具和异常原文不出站", async t => {
  const { batches, received } = await receiver(t);
  const db = await testDatabase(t), store = new PushStore(db), index = new NoticeIndex(db);
  const bot = "57123456789", qq = "65876543210";
  await db.run("INSERT INTO robots VALUES($1,$2)",bot,Date.now());
  await store.bind("私聊隐私样本",qq,Date.now());
  const binding = (await store.binding("私聊隐私样本"))!;
  const send = async (message: string, text: string, model: Model = simple) => {
    const res = await handleQQ(new Request("http://localhost/api/internal/qq/chat", {method:"POST",
      headers: {authorization: "Bearer fake-robot-key","content-type":"application/json"},
      body: JSON.stringify({ bot, qq, message, text })}), "chat", () => store, () => index, () => ({index,model}));
    return res.json();
  };
  await send("1","第一问隐私样本");
  const first = (await received(1))[0];
  assert.equal(first.outputs!.delivery, "queued");
  assert.equal(first.extra!.metadata.channel, "qq");
  await send("2","再问");
  assert.equal((await received(2))[0].extra!.metadata.thread_id, first.extra!.metadata.thread_id);
  await send("3","/clear");
  await send("4","重开");
  assert.notEqual((await received(3))[0].extra!.metadata.thread_id, first.extra!.metadata.thread_id);
  let calls = 0;
  await send("5","失败", async () => {
    if (++calls === 1) return [{type:"tool_use",id:"1",name:"工具隐私样本",input:{}}];
    throw Error("异常隐私样本");
  });
  const errors = await received(4);
  assert.ok(errors.some(r => r.error === "unknown_tool"));
  assert.equal(errors[0].outputs!.delivery, "error");
  assert.doesNotMatch(JSON.stringify(batches), /隐私样本|57123456789|65876543210|fake-robot-key/);
  assert.ok(!JSON.stringify(batches).includes(binding.version));
});

test("关闭、零采样、密钥复用和离线评测都不投递，采集失败不影响聊天", async t => {
  const collector = await receiver(t, 500);
  const { post,index } = await web(t);
  const warn = t.mock.method(console,"warn",()=>{});
  process.env.LANGSMITH_TRACING="false";
  assert.equal(observeChat("web",["u"]),undefined);
  process.env.LANGSMITH_TRACING="true";
  process.env.LANGSMITH_TRACING_SAMPLING_RATE="0";
  assert.equal(observeChat("web",["u"]),undefined);
  process.env.LANGSMITH_TRACING_SAMPLING_RATE="0.1";
  const random = t.mock.method(Math,"random",()=>0.9);
  assert.equal(observeChat("web",["u"]),undefined);
  random.mock.mockImplementation(()=>0.02);
  assert.ok(observeChat("web",["u"]));
  random.mock.restore();
  process.env.LANGSMITH_TRACING_SAMPLING_RATE="1";
  process.env.LANGSMITH_API_KEY=config.apiKey;
  assert.equal(observeChat("web",["u"]),undefined);
  process.env.LANGSMITH_API_KEY="fake-trace-key";
  await answerNotices({question:"离线",history:[]},{index,model:simple},new AbortController().signal,()=>{});
  assert.match(await post(0), /"revision":1/);
  await collector.received(1);
  for (let i=0;i<100 && warn.mock.callCount()<2;i++) await delay(10);
  assert.match(JSON.stringify(warn.mock.calls.map(c=>c.arguments)), /上报失败/);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls.map(c=>c.arguments)), /隐私样本|fake-trace-key/);
  assert.equal(collector.batches.length,1);
});
