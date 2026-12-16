import assert from "node:assert/strict";
import { test } from "node:test";
import { initialAccount, readSchool, refreshAccount, type AccountState } from "../frontend/src/lib/auth/account.ts";

function envelope(value:object,init:ResponseInit = {}) {
  const {error,...data}=value as {error?:string};
  const recover=new Headers(init.headers).has("X-School-Recover");
  const errcode=init.status===502?120005:init.status===403?100002:init.status===401?(recover?120002:110001):error?120003:0;
  return Response.json({errcode,errmsg:error??(errcode?"失败":"success"),data},init);
}

const first = { name: "示例甲", studentNumber: "001" };
const second = { name: "示例乙", studentNumber: "002" };
const saved: AccountState = { status: { stage: "saved" }, version: "a", profile: first, loading: false };
const reply = (data: object, version = "a") => envelope(data, { headers: { "X-Account-Version": version } });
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

test("重开浏览器时先显示服务端当前登录的档案，教务返回后再更新", async () => {
  const reopened = () => reply({ stage: "saved", profile: first });
  const updated = { ...first, name: "示例甲（新）" };
  const states = await refresh(initialAccount, reopened(), reply(updated));
  assert.deepEqual(states, [saved, { ...saved, profile: updated }]);
  for (const failure of [new TypeError("offline"), envelope({}, { status: 502 })]) {
    const offline = await refresh(initialAccount, reopened(), failure);
    assert.deepEqual(offline, [saved, saved]);
  }
  const unavailable = envelope({ stage: "saved", profile: first, error: "暂时无法续期" },
    { status: 502, headers: { "X-Account-Version": "a" } });
  const failed = await refresh(initialAccount, unavailable, new TypeError("offline"));
  assert.deepEqual(failed.at(-1)?.profile, first);
  const rejected = await refresh(initialAccount, reopened(), envelope({}, { status: 403 }));
  assert.equal(rejected.at(-1)?.profile, null);
});

test("登录检查或档案读取暂时失败保留旧资料，首次失败结束占位", async () => {
  for (const failure of [new TypeError("offline"), envelope({}, { status: 502 })]) {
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
    [envelope({ stage: "idle" })],
    [envelope({ stage: "expired" })],
    [envelope({}, { status: 401 })],
    [auth(), envelope({}, { status: 401 })],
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
    if (url === "/api/v1/school/session") return auth();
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

const denied = () => envelope({}, { status: 401, headers: { "X-School-Recover": "a" } });

test("微哨会话失效后停止读取档案，校园查询保留重登提示且不重试", async () => {
  const status = { stage: "saved", relogin: true, error: "会话失效，请重新登录" };
  const expired = () => envelope(status, { status: 400, headers: { "X-Account-Version": "a" } });
  for (const responses of [[expired()], [auth(), denied(), expired()]]) {
    const last = (await refresh(saved, ...responses)).at(-1);
    assert.deepEqual(last?.status, status);
    assert.equal(last?.loading, false);
    assert.equal(last?.profile, null);
  }
  const calls: string[] = [];
  const response = await readSchool(async path => {
    calls.push(String(path));
    return path === "/api/v1/school/session/restore" ? expired() : denied();
  }, "/api/v1/campus/course-table", new AbortController().signal);
  assert.equal(response.status, 401);
  assert.equal(response.errmsg, status.error);
  assert.deepEqual(calls, ["/api/v1/campus/course-table", "/api/v1/school/session/restore"]);
});

test("统一认证暂时不可用时强制读取一次真实教务档案，普通前台检查仍允许缓存", async () => {
  for (const unavailable of [false, true]) {
    const calls: string[] = [];
    let refreshHeader: string | null = null;
    let state = saved;
    await refreshAccount(new AbortController().signal, change => { state = change(state); }, async (path, options) => {
      calls.push(String(path));
      if (path === "/api/v1/school/session") return unavailable
        ? envelope({ stage: "saved", error: "暂时无法续期" }, { status: 502, headers: { "X-Account-Version": "a" } })
        : auth();
      refreshHeader = new Headers(options?.headers).get("X-Campus-Refresh");
      return reply(second);
    });
    assert.deepEqual(calls, ["/api/v1/school/session", "/api/v1/campus/profile"]);
    assert.equal(refreshHeader, unavailable ? "1" : null);
    assert.deepEqual(state.profile, second);
  }
});

test("教务已拒绝且强制恢复遇到断网时，不保留上次的学生档案", async () => {
  const states = await refresh(saved, auth(), denied(), envelope({}, { status: 502 }));
  assert.equal(states.at(-1)?.profile, null);
  assert.equal(states.at(-1)?.loading, false);
});

test("前台按失效档案版本续期，过期或二次验证停止读取", async () => {
  const restored = (await refresh(saved, auth(), denied(), auth("b"), reply(second, "b"))).at(-1);
  assert.equal(restored?.version, "b");
  assert.deepEqual(restored?.profile, second);
  const sms = (await refresh(saved, auth(), denied(), envelope({ stage: "sms" }))).at(-1);
  assert.equal(sms?.status?.stage, "sms");
  assert.equal(sms?.profile, null);
  const expired = (await refresh(saved, envelope({ stage: "expired" }))).at(-1);
  assert.equal(expired?.profile, null);
  assert.equal(expired?.loading, false);
});

test("校园查询仅对可恢复的拒绝重读一次，工具箱过期和网络错误不提交密码", async () => {
  for (const url of ["/api/v1/doors/devices", "/api/v1/campus/course-table"]) {
    const calls: string[] = [];
    const result = await readSchool(async (path, options) => {
      calls.push(String(path));
      if (path !== "/api/v1/school/session/restore") {
        assert.equal(options?.method, undefined);
        return denied();
      }
      assert.equal(options?.method, "POST");
      assert.deepEqual(JSON.parse(String(options.body)), { version: "a" });
      return auth("b");
    }, url, new AbortController().signal);
    assert.equal(result.status, 401);
    assert.deepEqual(calls, [url, "/api/v1/school/session/restore", url]);
    for (const status of [401, 502]) {
      await readSchool(async path => {
        assert.equal(path, url);
        return envelope({}, { status });
      }, url, new AbortController().signal);
    }
  }
});
