import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { answerNotices, type Assistant } from "../backend/runtime/lib/agent/assistant.ts";
import { ConversationStore } from "../backend/runtime/lib/agent/conversation.ts";
import { handleChat } from "../backend/runtime/lib/agent/http.ts";
import { observeChat } from "../backend/runtime/lib/agent/cozeloop.ts";
import { createModel, type Model } from "../backend/runtime/lib/agent/model.ts";
import { handleQQ } from "../backend/runtime/lib/agent/proactive/qq.ts";
import { PushStore } from "../backend/runtime/lib/agent/proactive/store.ts";
import { noticeRef } from "../frontend/src/lib/notices/feed.ts";
import { NoticeIndex } from "../backend/runtime/lib/notices/index.ts";
import { siteCookie } from "../backend/runtime/lib/site/http.ts";
import { SiteStore } from "../backend/runtime/lib/site/store.ts";
import { testDatabase } from "./postgres.ts";

const config = { apiKey: "fake-model-key", baseURL: "https://api.deepseek.com", model: "deepseek-flash" };
const simple: Model = async () => [{ type: "text", text: "回答隐私样本" }];

// 按实际 HTTP 协议断言，不复用应用的内部 span 类型。
type Span = {
  workspace_id: string;
  service_name: string;
  trace_id: string;
  span_id: string;
  parent_id: string;
  span_type: string;
  span_name: string;
  started_at_micros: number;
  duration_micros: number;
  status_code: number;
  input: string;
  output: string;
  tags_string: Record<string, string>;
  tags_bool: Record<string, boolean>;
  tags_long: Record<string, number>;
  latency_first_resp?: number;
};

const workspace = "7512345678901234567";
const output = (span: Span) => JSON.parse(span.output);

async function receiver(t: TestContext, status = 200, code = 0) {
  const batches: Span[][] = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.url, "/v1/loop/traces/ingest");
    assert.equal(req.method, "POST");
    assert.equal(req.headers.authorization, "Bearer fake-trace-key");
    assert.equal(req.headers["content-type"], "application/json");
    assert.equal(req.headers["agw-js-conv"], "str");
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    assert.deepEqual(Object.keys(payload), ["spans"]);
    batches.push(payload.spans);
    res.writeHead(status, { "Content-Type": "application/json" })
      .end(JSON.stringify({ code, msg: code || status !== 200 ? "上游错误隐私样本" : "" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.mock.property(process, "env", { ...process.env, COZELOOP_TRACING: "true", COZELOOP_TRACING_SAMPLING_RATE: "1",
    COZELOOP_API_TOKEN: "fake-trace-key", COZELOOP_API_BASE_URL: "http://127.0.0.1:" + address.port,
    COZELOOP_WORKSPACE_ID: workspace, LLM_API_KEY: config.apiKey, LLM_MODEL: config.model, LLM_BASE_URL: config.baseURL,
    DLUT_QQ_TOKEN: "fake-robot-key", EMBEDDING_API_KEY: "fake-vector-key" });
  delete process.env.COZELOOP_PROJECT;
  delete process.env.COZELOOP_ENVIRONMENT;
  delete process.env.COZELOOP_CAPTURE_CONTENT;
  delete process.env.NODE_ENV;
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

test("CozeLoop 批量上报模型、并行检索、复用与工具，只发送结构化字段", async t => {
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
  const spans = await collector.received(1);
  const root = spans[0], thread = root.tags_string.thread_id;
  assert.equal(root.span_name, "agent.chat");
  assert.equal(root.span_type, "agent");
  assert.equal(root.parent_id, "0");
  assert.equal(root.tags_string.channel, "web");
  assert.equal(root.status_code, 0);
  assert.match(thread, /^[0-9a-f]{64}$/);
  assert.match(root.trace_id, /^[0-9a-f]{32}$/);
  assert.equal(root.tags_string.delivery, "saved");
  assert.equal(output(root).rounds, 4);
  assert.deepEqual(output(root).citations, [{number:1,key:"campus/18"}]);
  assert.ok(root.tags_long.first_visible_ms >= 0);
  assert.equal(new Set(spans.map(s => s.span_id)).size, spans.length);
  for (const span of spans) {
    assert.equal(span.workspace_id, workspace);
    assert.equal(span.service_name, "dlut-devzone-aio");
    assert.equal(span.tags_string.project, "dlut-devzone-aio");
    assert.equal(span.tags_string.environment, "development");
    assert.equal(span.tags_string.thread_id, thread);
    assert.equal(span.trace_id, root.trace_id);
    assert.match(span.span_id, /^[0-9a-f]{16}$/);
    assert.deepEqual(JSON.parse(span.input), {});
    assert.equal(typeof span.output, "string");
    assert.ok(Number.isSafeInteger(span.started_at_micros) && span.started_at_micros > 1e15);
    assert.ok(Number.isSafeInteger(span.duration_micros) && span.duration_micros >= 0);
    assert.ok(span.started_at_micros >= root.started_at_micros);
    assert.ok(span.started_at_micros + span.duration_micros <= root.started_at_micros + root.duration_micros);
    if (span.span_type === "tool" || span.span_type === "model") assert.equal(span.parent_id, root.span_id);
  }
  const models = spans.filter(s => s.span_type === "model");
  assert.equal(models.length, 4);
  assert.equal(models[0].tags_string.model_provider, "deepseek");
  assert.equal(models[0].tags_string.model_name, config.model);
  assert.equal(models[0].tags_long.input_tokens, 10);
  assert.equal(models[0].tags_long.input_cached_tokens, 3);
  assert.equal(models[0].tags_long.output_tokens, 4);
  assert.equal(models[0].tags_long.tokens, 14);
  assert.equal(output(models[0]).decision, "tools");
  const searches = spans.filter(s => s.span_name === "search_notices");
  assert.equal(searches.length, 2);
  assert.equal(searches[1].tags_bool.reused, true);
  assert.equal(output(searches[0]).hits[0].key, "campus/18");
  assert.ok(output(searches[0]).hits[0].rrf > 0);
  assert.deepEqual(spans.filter(s => s.parent_id === searches[0].span_id).map(s => s.span_name).sort(),
    ["bge-m3","bm25","rrf","semantic_search"]);
  assert.equal(output(spans.find(s => s.span_name === "read_notice")!).documents[0].key, "campus/18");
  assert.ok(spans.some(s => s.span_name === "get_student_profile"));
  const wire = JSON.stringify(spans);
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
  assert.equal(llm.tags_bool.stream, true);
  assert.equal(llm.tags_long.input_creation_cached_tokens, 2);
  assert.equal(llm.tags_long.tokens, 23);
  assert.equal(llm.latency_first_resp, llm.tags_long.start_time_first_resp - llm.started_at_micros);
  assert.ok(llm.latency_first_resp >= 0 && llm.latency_first_resp <= llm.duration_micros);
  assert.ok(root.tags_long.first_visible_ms >= llm.tags_long.first_token_ms);
  assert.doesNotMatch(JSON.stringify(llm),/隐私样本/);
  const controller = new AbortController();
  await post(1,{model: async args=>{controller.abort();return simple(args);}},false,id,controller.signal);
  const cancelled = await received(2);
  assert.equal(output(cancelled[0]).delivery,"cancelled");
  assert.ok(cancelled.every(s=>s.status_code === 1 && s.tags_string.error === "cancelled"));
  await post(1,{model:async()=>[{type:"text",text:"无效[8]"}]});
  assert.equal((await received(3))[0].tags_string.error,"invalid-citation");
});

test("Web 重答串联，清空、切换和并发会话隔离，保存冲突单独标记", async t => {
  const { batches, received } = await receiver(t);
  const { db, post, id, user } = await web(t);
  const store = new ConversationStore(db,id);
  await post(0);
  const first = (await received(1))[0];
  await post(1, {}, true);
  const retry = (await received(2))[0];
  assert.notEqual(first.trace_id, retry.trace_id);
  assert.equal(retry.tags_bool.retry, true);
  assert.equal(first.tags_string.thread_id, retry.tags_string.thread_id);
  await store.reset(user,2);
  await Promise.all([post(3),post(0, {}, false, crypto.randomUUID())]);
  await received(4);
  assert.equal(new Set(batches.map(b=>b[0].tags_string.thread_id)).size, 3);
  assert.match(await post(4, {model: async args => { await store.reset(user,4); return simple(args); }}), /"conflict"/);
  const conflict = (await received(5))[0];
  assert.equal(output(conflict).reason, "answered");
  assert.equal(conflict.tags_string.error, "conflict");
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
  assert.equal(output(first).delivery, "queued");
  assert.equal(first.tags_string.channel, "qq");
  assert.equal(first.tags_string.project, "dlut-devzone-aio");
  assert.equal(first.tags_string.environment, "development");
  assert.equal(first.tags_long.first_visible_ms, undefined);
  await send("2","再问");
  assert.equal((await received(2))[0].tags_string.thread_id, first.tags_string.thread_id);
  await send("3","/clear");
  await send("4","重开");
  assert.notEqual((await received(3))[0].tags_string.thread_id, first.tags_string.thread_id);
  let calls = 0;
  await send("5","失败", async () => {
    if (++calls === 1) return [{type:"tool_use",id:"1",name:"工具隐私样本",input:{}}];
    throw Error("异常隐私样本");
  });
  const errors = await received(4);
  assert.ok(errors.some(s => s.tags_string.error === "unknown_tool"));
  assert.equal(output(errors[0]).delivery, "error");
  assert.doesNotMatch(JSON.stringify(batches), /隐私样本|57123456789|65876543210|fake-robot-key/);
  assert.ok(!JSON.stringify(batches).includes(binding.version));
});

test("同一空间按项目、环境和渠道区分整轮 Span 与会话，显式环境优先", async t => {
  const { received } = await receiver(t);
  process.env.NODE_ENV = "production";
  const send = async (n: number, project: string, environment: string, channel: "web"|"qq" = "web") => {
    const trace = observeChat(channel, ["same-id"])!;
    process.env.COZELOOP_PROJECT = "changed-after-start";
    trace.tool(1,"search_notices",false);
    trace.finish("saved");
    const spans = await received(n);
    assert.ok(spans.length > 1);
    for (const span of spans) {
      assert.equal(span.service_name, project);
      assert.equal(span.tags_string.project, project);
      assert.equal(span.tags_string.environment, environment);
      assert.equal(span.tags_string.channel, channel);
      assert.equal(span.tags_string.thread_id, spans[0].tags_string.thread_id);
      assert.equal(span.workspace_id, workspace);
    }
    process.env.COZELOOP_PROJECT = project;
    return spans[0].tags_string.thread_id;
  };
  const prod = await send(1,"dlut-devzone-aio","production");
  assert.equal(await send(2,"dlut-devzone-aio","production"), prod);
  process.env.COZELOOP_ENVIRONMENT = "staging";
  const staging = await send(3,"dlut-devzone-aio","staging");
  process.env.COZELOOP_PROJECT = "second.project";
  const other = await send(4,"second.project","staging");
  const qq = await send(5,"second.project","staging","qq");
  assert.equal(new Set([prod,staging,other,qq]).size, 4);
});

test("关闭、未采样、无效配置和离线评测都不投递", async t => {
  const { batches } = await receiver(t);
  const index = new NoticeIndex(await testDatabase(t));
  const warn = t.mock.method(console, "warn", () => {});
  process.env.COZELOOP_TRACING = "false";
  assert.equal(observeChat("web", ["u"]), undefined);
  process.env.COZELOOP_TRACING = "true";
  process.env.COZELOOP_TRACING_SAMPLING_RATE = "0";
  assert.equal(observeChat("web", ["u"]), undefined);
  process.env.COZELOOP_TRACING_SAMPLING_RATE = "0.1";
  const random = t.mock.method(Math, "random", () => 0.9);
  assert.equal(observeChat("web", ["u"]), undefined);
  random.mock.mockImplementation(() => 0.02);
  assert.ok(observeChat("web", ["u"]));
  random.mock.restore();
  process.env.COZELOOP_TRACING_SAMPLING_RATE = "1";
  for (const [key, invalid] of Object.entries({
    COZELOOP_PROJECT: ["bad/name", "a".repeat(65), config.apiKey, "fake-vector-key"],
    COZELOOP_ENVIRONMENT: ["dev\n", "local test", "fake-trace-key", "fake-robot-key"],
    COZELOOP_API_TOKEN: ["", config.apiKey, "fake-vector-key", "fake-robot-key"],
    COZELOOP_WORKSPACE_ID: ["", "0", "test-chat"],
    COZELOOP_TRACING_SAMPLING_RATE: ["1.1", "invalid"],
    COZELOOP_CAPTURE_CONTENT: ["yes", "1"],
    COZELOOP_API_BASE_URL: ["http://example.com", "https://user@example.com", "https://example.com/?secret", "https://example.com/v1"],
  })) {
    const saved = process.env[key];
    for (const value of invalid) {
      process.env[key] = value;
      assert.equal(observeChat("web", ["u"]), undefined);
    }
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  }
  assert.doesNotMatch(JSON.stringify(warn.mock.calls.map(c=>c.arguments)), /fake-|secret/);
  await answerNotices({question:"离线",history:[]},{index,model:simple},new AbortController().signal,()=>{});
  assert.equal(batches.length, 0);
});

for (const [status, code] of [[500, 0], [200, 4001]]) {
  test(`CozeLoop 上报失败（HTTP ${status}，code ${code}）不影响聊天，不重试或输出上游信息`, async t => {
    const collector = await receiver(t, status, code);
    const { post } = await web(t);
    const warn = t.mock.method(console, "warn", () => {});
    assert.match(await post(0), /"revision":1/);
    await collector.received(1);
    for (let i = 0; i < 100 && !warn.mock.callCount(); i++) await delay(10);
    assert.deepEqual(warn.mock.calls.map(c => c.arguments), [["CozeLoop 追踪上报失败。"]]);
    assert.equal(collector.batches.length, 1);
  });
}

test("超出单批上限时分批发送，同一轮只抽样一次，跨批保留父子关系", async t => {
  const { batches, received } = await receiver(t);
  process.env.COZELOOP_TRACING_SAMPLING_RATE = "0.5";
  const random = t.mock.method(Math, "random", () => 0.1);
  const trace = observeChat("web", ["u"])!;
  assert.equal(random.mock.callCount(), 1);
  random.mock.mockImplementation(() => 0.9);
  trace.tool(1, "search_notices", false);
  for (let i = 0; i < 99; i++) await trace.measure("bm25", () => []);
  trace.record({ round: 1, ms: 0, step: { tool: "search_notices", ms: 0 } });
  trace.record({ round: 1, ms: 0, end: "answered" });
  trace.finish("saved");
  await received(2);
  assert.deepEqual(batches.map(b => b.length), [100, 1]);
  assert.equal(batches[1][0].trace_id, batches[0][0].trace_id);
  assert.equal(batches[1][0].parent_id, batches[0][1].span_id);
});

test("开启 COZELOOP_CAPTURE_CONTENT=true 时上报问答、提示词、工具与检索明细，但仍过滤密钥、Cookie 与浮点向量", async t => {
  const collector = await receiver(t);
  process.env.COZELOOP_CAPTURE_CONTENT = "true";
  const { index, post, db, user } = await web(t);
  const doc = { source: "campus" as const, title: "选课通知标题", date: "2026-12-13", url: noticeRef("campus", "28")!.url };
  await index.merge([{ source: "campus", status: "ok", notices: [doc] }], true);
  await index.save("campus/28", "选课正文详情", []);
  const call = (name: string, input: unknown) => ({ type: "tool_use", id: crypto.randomUUID(), name, input });
  const search = call("search_notices", { terms: ["选课"] });
  const steps = [
    [search],
    [search, call("read_notice", { keys: ["campus/28"] })],
    [call("get_student_profile", {})],
    [{ type: "text", text: "最终回答包含密钥fake-model-key[1]" }],
  ];
  const model = createModel(config, async () => {
    const content = steps.shift()!;
    return Response.json({
      content, stop_reason: content[0].type === "tool_use" ? "tool_use" : "end_turn",
      usage: { input_tokens: 5, output_tokens: 3 },
    });
  });
  await post(0, {
    model,
    student: async () => ({ profile: { name: "张三", studentNumber: "202488123456" } }),
    vectors: {
      encode: async () => ({ digest: "bge-m3-v1", vector: new Float32Array([0.123456, 0.654321]) }),
      rank: async () => (await index.search({ terms: ["选课"] })).map(hit => ({ ...hit, similarity: 0.91 })),
    },
  });
  const spans = await collector.received(1);
  const root = spans[0];
  assert.equal(root.tags_bool.capture_content, true);
  assert.equal(JSON.parse(root.input).question, "问题隐私样本");
  assert.equal(output(root).answer, "最终回答包含密钥[REDACTED][1]");

  const models = spans.filter(s => s.span_type === "model");
  assert.equal(models.length, 4);
  const firstModelIn = JSON.parse(models[0].input);
  assert.equal(typeof firstModelIn.system, "string");
  assert.equal(firstModelIn.messages[0].content[0].text, "问题隐私样本");
  assert.ok(Array.isArray(firstModelIn.tools) && firstModelIn.tools.length > 0);
  assert.equal(output(models[0]).content[0].name, "search_notices");

  const searchSpans = spans.filter(s => s.span_name === "search_notices");
  assert.deepEqual(JSON.parse(searchSpans[0].input), { terms: ["选课"] });
  assert.ok(Array.isArray(output(searchSpans[0]).data));
  assert.equal(searchSpans[1].tags_bool.reused, true);
  assert.deepEqual(JSON.parse(searchSpans[1].input), { terms: ["选课"] });
  assert.ok(Array.isArray(output(searchSpans[1]).data));

  const profileSpan = spans.find(s => s.span_name === "get_student_profile")!;
  assert.deepEqual(output(profileSpan).data, { enrollmentYear: "2024" });

  const embedSpan = spans.find(s => s.span_name === "bge-m3")!;
  assert.match(JSON.parse(embedSpan.input).query, /问题隐私样本/);
  assert.deepEqual(output(embedSpan), { digest: "bge-m3-v1", dimensions: 2 });

  const serialized = JSON.stringify(spans);
  assert.doesNotMatch(serialized, /0\.123456|0\.654321|fake-model-key|fake-trace-key|fake-vector-key|fake-robot-key/);

  // 同时验证 QQ 渠道开启 COZELOOP_CAPTURE_CONTENT 时上报 input/answer，且敏感字段名被脱敏
  const store = new PushStore(db);
  await db.run("INSERT INTO robots VALUES($1,$2)", "10001", Date.now());
  await store.bind(user, "20002", Date.now());
  await handleQQ(new Request("http://localhost/api/internal/qq/chat", {
    method: "POST",
    headers: { authorization: "Bearer fake-robot-key", "content-type": "application/json" },
    body: JSON.stringify({ bot: "10001", qq: "20002", message: "1", text: "QQ 提问内容" }),
  }), "chat", () => store, () => index, () => ({ index, model: simple }));
  const qqSpans = await collector.received(2);
  assert.equal(JSON.parse(qqSpans[0].input).question, "QQ 提问内容");
  assert.equal(output(qqSpans[0]).answer, "回答隐私样本");

  // 直接验证 sanitizer 对 cookie/authorization/password 字段和长数字向量的过滤
  const trace = observeChat("web", ["sanitize-check"], false, {
    question: "ok", cookie: "secret-cookie", authorization: "Bearer xyz", password: "pw",
    rawVec: Array.from({ length: 64 }, (_, i) => i * 0.01),
  })!;
  trace.finish("saved", "done");
  const checkSpans = await collector.received(3);
  const checkIn = JSON.parse(checkSpans[0].input);
  assert.equal(checkIn.cookie, "[REDACTED]");
  assert.equal(checkIn.authorization, "[REDACTED]");
  assert.equal(checkIn.password, "[REDACTED]");
  assert.deepEqual(checkIn.rawVec, { type: "vector", length: 64 });
});
