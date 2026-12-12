import assert from "node:assert/strict";
import { test } from "node:test";
import { initialAccount, refreshAccount, type AccountState } from "../src/lib/auth/account.ts";

const first = { name: "示例甲", studentNumber: "001" };
const second = { name: "示例乙", studentNumber: "002" };
const saved: AccountState = { status: { stage: "saved" }, version: "a", profile: first, loading: false };
const reply = (data: object, version = "a") => Response.json(data, { headers: { "X-Account-Version": version } });
const auth = (version = "a") => reply({ stage: "saved" }, version);

async function refresh(start: AccountState, ...responses: (Response | Error)[]) {
  const states: AccountState[] = [];
  await refreshAccount(new AbortController().signal, change => {
    states.push(change(states.at(-1) ?? start));
  }, async () => {
    const response = responses.shift()!;
    if (response instanceof Error) throw response;
    return response;
  });
  assert.equal(responses.length, 0);
  return states;
}

test("切回同一账号时所有中间状态都保留姓名和学号，刷新成功后更新", async () => {
  const updated = { ...first, name: "示例甲（新）" };
  const states = await refresh(saved, auth(), reply(updated));
  assert.ok(states.every(state => state.profile && !state.loading));
  assert.deepEqual(states.at(-1)?.profile, updated);
});

test("登录检查或档案读取暂时失败保留旧资料，首次失败结束占位", async () => {
  for (const failure of [new TypeError("offline"), new Response(null, { status: 502 })]) {
    assert.deepEqual((await refresh(saved, failure)).at(-1), saved);
    assert.deepEqual((await refresh(saved, auth(), failure)).at(-1), saved);
    const states = await refresh(initialAccount, auth(), failure);
    assert.equal(states[0].loading, true);
    assert.equal(states.at(-1)?.loading, false);
    assert.equal(states.at(-1)?.profile, null);
  }
});

test("账号版本变化立即清除旧档案，新账号断网也不能沿用旧姓名", async () => {
  const states = await refresh(saved, auth("b"), reply(second, "b"));
  assert.equal(states[0].profile, null);
  assert.equal(states[0].loading, true);
  assert.deepEqual(states.at(-1), { ...saved, version: "b", profile: second });
  const failed = await refresh(saved, auth("b"), new TypeError("offline"));
  assert.ok(failed.every(state => !state.profile));
});

test("退出、会话过期、认证被拒或档案版本不一致都清除旧资料", async () => {
  for (const responses of [
    [Response.json({ stage: "idle" })],
    [Response.json({ stage: "expired" })],
    [new Response(null, { status: 401 })],
    [auth(), new Response(null, { status: 401 })],
    [auth(), reply(second, "b")],
  ]) {
    const states = await refresh(saved, ...responses);
    assert.equal(states.at(-1)?.profile, null);
    assert.equal(states.at(-1)?.loading, false);
  }
});

test("中止的档案请求迟到时不能覆盖新账号", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<Response>();
  let current = saved;
  const pending = refreshAccount(controller.signal, change => { current = change(current); }, async url => {
    if (url === "/api/auth") return auth();
    started.resolve();
    return delayed.promise;
  });
  await started.promise;
  controller.abort();
  current = { ...saved, version: "b", profile: second };
  delayed.resolve(reply(first));
  await pending;
  assert.deepEqual(current.profile, second);
  assert.equal(current.version, "b");
});
