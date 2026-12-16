import assert from "node:assert/strict";
import { test } from "node:test";
import { conflictMessage } from "../frontend/src/lib/agent/chat.ts";
import { sendQuestion } from "../frontend/src/lib/agent/client.ts";
import { initialAction, loginAction } from "../frontend/src/lib/auth/client.ts";
import { loadDoors, submitDoor } from "../frontend/src/lib/doors/client.ts";

const wrap=(data:unknown)=>({errcode:0,errmsg:"success",data});
const input = { question: "考试周", revision: 4, retry: true };

test("对话请求带版本和重答标记，跨字节分片与同块多行都按事件还原", async () => {
  const events = [
    { type: "status", text: "查找" }, { type: "delta", text: "第十周\n" },
    { type: "done", revision: 5, sources: [] },
  ];
  const bytes = new TextEncoder().encode(events.map(e => JSON.stringify(wrap(e)) + "\n").join(""));
  const split = bytes.findIndex(byte => byte > 127) + 1;
  const { signal } = new AbortController();
  const stream = sendQuestion(input, signal, async (url, init) => {
    assert.equal(url, "/api/v1/agent/conversations/default/turns");
    assert.equal(init?.method, "POST");
    assert.equal(init?.signal, signal);
    assert.deepEqual(JSON.parse(String(init?.body)), input);
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.slice(0, split));
        controller.enqueue(bytes.slice(split));
        controller.close();
      },
    }));
  });
  assert.deepEqual(await Array.fromAsync(stream), events);
});

test("提交前后版本冲突均返回冲突事件，异常断流和停止不能产生完成事件", async () => {
  const stop = new AbortController();
  const read = (response: Response) => sendQuestion(input, stop.signal, async () => response);
  const conflict = { type: "conflict", text: conflictMessage };
  assert.deepEqual(await Array.fromAsync(read(Response.json({errcode:160001,errmsg:conflictMessage,data:null}, { status: 409 }))), [conflict]);
  assert.deepEqual(await Array.fromAsync(read(new Response(JSON.stringify({errcode:160001,errmsg:conflictMessage,data:{type:"conflict"}}) + "\n"))), [conflict]);
  const delta = JSON.stringify(wrap({ type: "delta", text: "部分回答" })) + "\n";
  await assert.rejects(Array.fromAsync(read(new Response(delta))), /回答中断/);
  const pending = read(new Response(delta + JSON.stringify(wrap({ type: "done", revision: 5, sources: [] })) + "\n"));
  await pending.next();
  stop.abort();
  await assert.rejects(pending.next(), { name: "AbortError" });
});

test("大工登录只在需要时启动或恢复，不覆盖已有验证步骤和错误", () => {
  assert.deepEqual(initialAction({ stage: "idle" }), { action: "start" });
  assert.deepEqual(initialAction({ stage: "expired" }), { action: "start" });
  assert.deepEqual(initialAction({ stage: "credentials" }), { action: "start" });
  assert.equal(initialAction({ stage: "credentials", captcha: true }), undefined);
  assert.equal(initialAction({ stage: "credentials", webCaptcha: true }), undefined);
  assert.equal(initialAction({ stage: "idle", error: "断网" }), undefined);
  for (const stage of ["sms", "device", "saved"] as const) {
    assert.equal(initialAction({ stage }), undefined);
  }
});

test("登录不发送保存密码选项，短信与设备确认仅提交对应字段", () => {
  const data = new FormData();
  data.set("username", "student");
  data.set("password", "fixture");
  data.set("remember", "on");
  data.set("sms", "012345");
  data.set("trust", "on");
  assert.deepEqual(loginAction("credentials", data),
    { action: "credentials", username: "student", password: "fixture" });
  assert.deepEqual(loginAction("sms", data), { action: "sms", code: "012345" });
  assert.deepEqual(loginAction("device", data), { action: "device", trust: true });
});

test("登录方式只在选择 i大工同款登录时提交，微哨验证码走单独步骤", () => {
  const web = new FormData();
  web.set("username", "student");
  web.set("password", "fixture");
  web.set("method", "web");
  assert.deepEqual(loginAction("credentials", web),
    { action: "credentials", username: "student", password: "fixture" });
  web.set("captcha", " Ab42 ");
  assert.deepEqual(loginAction("credentials", web),
    { action: "credentials", username: "student", password: "fixture", code: "Ab42" });
  web.set("method", "whistle");
  assert.deepEqual(loginAction("credentials", web),
    { action: "credentials", username: "student", password: "fixture", method: "whistle" });
  const whistle = new FormData();
  whistle.set("username", "student");
  whistle.set("password", "fixture");
  whistle.set("method", "whistle");
  assert.deepEqual(loginAction("credentials", whistle),
    { action: "credentials", username: "student", password: "fixture", method: "whistle" });
  const captcha = new FormData();
  captcha.set("captcha", "1234");
  assert.deepEqual(loginAction("credentials", captcha, true), { action: "captcha", code: "1234" });
});

test("门禁使用置顶回读的新引用，开门结果未知时标记该行且不重试", async () => {
  const device = { id: "old", name: "模拟设备", pinned: false, online: true, canPin: true, canOpen: true };
  const updated = { ...device, id: "new", pinned: true };
  const calls: unknown[] = [];
  const request: typeof fetch = async (url, init) => {
    calls.push([url, init?.method, JSON.parse(String(init?.body))]);
    if (init?.method === "PATCH") return Response.json(wrap({ devices: [updated] }));
    throw new Error("断网");
  };
  assert.deepEqual(await submitDoor([device], device, "pin", request), { devices: [updated] });
  assert.deepEqual(await submitDoor([updated], updated, "open", request), {
    devices: [{ ...updated, result: { message: "开门结果未知，请先核实现场情况。", failed: true } }],
  });
  assert.deepEqual(calls, [
    ["/api/v1/doors/devices/old", "PATCH", { pinned: true }],
    ["/api/v1/doors/devices/new/open", "POST", { confirm: true }],
  ]);
  const denied = async () => Response.json({errcode:120001,errmsg:"请登录",data:null}, { status: 401 });
  assert.deepEqual(await loadDoors(new AbortController().signal, denied), { error: "请登录", signIn: true });
  assert.deepEqual(await submitDoor([updated], updated, "open", denied), { error: "请登录", signIn: true });
});
