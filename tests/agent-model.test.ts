import assert from "node:assert/strict";
import { test } from "node:test";
import { createModel, modelConfig, ModelTruncatedError, type Model } from "../backend/runtime/lib/agent/model.ts";

const config = { apiKey: "fake-key", baseURL: "https://test.invalid/anthropic", model: "deepseek-flash" };
const args: Parameters<Model>[0] = {
  system: "只查通知", messages: [{ role: "user", content: [{ type: "text", text: "报名" }] }],
  tools: [{ name: "search", description: "检索", input_schema: { type: "object" } }],
  signal: new AbortController().signal, onText() {},
};

test("只需配置模型地址和密钥，支持指定模型", t => {
  t.mock.property(process, "env", { ...process.env, LLM_API_KEY: "", LLM_BASE_URL: "", LLM_MODEL: "" });
  assert.equal(modelConfig(), null);
  process.env.LLM_API_KEY = config.apiKey;
  assert.equal(modelConfig(), null);
  process.env.LLM_BASE_URL = config.baseURL;
  assert.deepEqual(modelConfig(), config);
  process.env.LLM_MODEL = "custom";
  assert.equal(modelConfig()?.model, "custom");
});

const start = { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } };
const delta = { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "选课" } };
const stop = { type: "content_block_stop", index: 0 };
const finish = { type: "message_stop" };
const reason = (stop_reason: string) => ({ type: "message_delta", delta: { stop_reason } });

function stream(...events: object[]) {
  const frames = events.map(event => "data: " + JSON.stringify(event) + "\r\n\r\n").join("");
  const bytes = new TextEncoder().encode(": ping\r\n\r\n" + frames);
  return new Response(new ReadableStream({
    start(controller) {
      // 跨网络分片拆开 UTF-8 汉字、分隔符和 JSON。
      for (let i = 0; i < bytes.length; i += 2) controller.enqueue(bytes.slice(i, i + 2));
      controller.close();
    },
  }), { headers: { "content-type": "text/event-stream" } });
}

test("解析流式中文文本与分段工具参数，并保持调用顺序", async () => {
  const tool = { type: "tool_use", id: "call-1", name: "search", input: {} };
  const json = (partial_json: string) => ({
    type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json },
  });
  const chunks: string[] = [];
  const model = createModel(config, async (url, init) => {
    assert.equal(url, config.baseURL + "/v1/messages");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.signal, args.signal);
    assert.equal(new Headers(init?.headers).get("x-api-key"), config.apiKey);
    const body = JSON.parse(String(init?.body));
    assert.equal(body.stream, true);
    assert.equal(body.model, config.model);
    assert.equal(body.thinking.type, "disabled");
    assert.deepEqual(body.tool_choice, { type: "tool", name: "search" });
    assert.deepEqual(body.tools, args.tools);
    assert.deepEqual(body.messages, args.messages);
    return stream({ type: "message_start" }, start, delta, { type: "ping" }, delta, stop,
      { type: "content_block_start", index: 1, content_block: tool }, json('{"terms":'), json('["选课"]}'),
      { type: "content_block_stop", index: 1 }, reason("tool_use"), finish);
  });
  const blocks = await model({ ...args, choice: { type: "tool", name: "search" }, onText: text => chunks.push(text) });
  assert.deepEqual(chunks, ["选课", "选课"]);
  assert.deepEqual(blocks, [{ type: "text", text: "选课选课" }, { ...tool, input: { terms: ["选课"] } }]);
});

test("地址已带 /v1 时不重复拼接，兼容一次返回完整消息的网关", async () => {
  const content = [{ type: "text", text: "已截止。" }];
  const model = createModel({ ...config, baseURL: config.baseURL + "/v1/" }, async (url, init) => {
    assert.equal(url, config.baseURL + "/v1/messages");
    assert.equal(JSON.parse(String(init?.body)).tools, undefined);
    return Response.json({ content, stop_reason: "end_turn" });
  });
  const chunks: string[] = [];
  assert.deepEqual(await model({ ...args, tools: [], onText: text => chunks.push(text) }), content);
  assert.deepEqual(chunks, ["已截止。"]);
});

test("DeepSeek 官方根地址及 /v1 转到 Messages 入口，自有代理保留现有前缀", async () => {
  const origin = "https://api.deepseek.com";
  for (const suffix of ["", "/v1/", "/anthropic", "/anthropic/v1"]) {
    const model = createModel({ ...config, baseURL: origin + suffix }, async url => {
      assert.equal(url, origin + "/anthropic/v1/messages");
      return stream(start, delta, stop, reason("end_turn"), finish);
    });
    assert.deepEqual(await model(args), [{ type: "text", text: "选课" }]);
  }
  const proxy = createModel({ ...config, baseURL: "https://test.invalid/v1" }, async url => {
    assert.equal(url, "https://test.invalid/v1/messages");
    return stream(start, delta, stop, reason("end_turn"), finish);
  });
  await proxy(args);
});

test("拒绝截断、超出生成上限和上游错误，错误信息不回显上游数据", async () => {
  for (const res of [
    stream(start, delta, stop, reason("end_turn")),
    stream(start, delta, reason("end_turn"), finish),
    stream(start, delta, stop, reason("max_tokens"), finish),
    stream({ type: "error", error: { message: "sensitive" } }),
    new Response("sensitive", { status: 500 }),
    new Response("sensitive", { headers: { "content-type": "application/json" } }),
  ]) {
    await assert.rejects(createModel(config, async () => res)(args), (error: Error) => !error.message.includes("sensitive"));
  }
});

test("工具参数在生成上限被截断时按结束原因分类，不当作普通 JSON 错误",async ()=>{
  const tool={type:"tool_use",id:"call-1",name:"search",input:{}};
  const partial={type:"content_block_delta",index:0,delta:{type:"input_json_delta",partial_json:'{"private":'}};
  for (const response of [
    stream({...start,content_block:tool},partial,stop,reason("max_tokens"),finish),
    Response.json({content:[tool],stop_reason:"max_tokens"}),
  ]) await assert.rejects(createModel(config,async()=>response)(args),ModelTruncatedError);
  await assert.rejects(createModel(config,async()=>stream({...start,content_block:tool},partial,stop,
    reason("tool_use"),finish))(args),/响应格式错误/);
});

test("取消后不再推送，调用方可通过回调中断本轮", async () => {
  const controller = new AbortController();
  const model = createModel(config, async () => stream(start, delta, delta, stop, reason("end_turn"), finish));
  let count = 0;
  await assert.rejects(model({ ...args, signal: controller.signal, onText() {
    count++;
    controller.abort();
  } }), { name: "AbortError" });
  assert.equal(count, 1);
  const expired = new Error("会话失效");
  await assert.rejects(model({ ...args, onText() { throw expired; } }), error => error === expired);
});
