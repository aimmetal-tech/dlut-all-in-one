import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { strEnc } from "../src/lib/auth/credentials.ts";
import { createAuthHandler } from "../src/lib/auth/http.ts";
import { LocalSession } from "../src/lib/auth/session.ts";
import { login, service } from "../src/lib/auth/cas.ts";
import type { AuthStatus } from "../src/lib/auth/types.ts";

const origin = "http://127.0.0.1:3000";
const form = `<form id="loginForm" action="/cas/login">
  <input type="hidden" name="execution" value="step1">
  <input type="hidden" name="_eventId" value="submit">`;
const password = form + '<input type="hidden" name="lt" value="login-token"></form>';
const challenge = form + '<input type="hidden" name="RelayState" value="relay">';
const sms = challenge + '<input name="PM1"><img id="codeImage_mobile" src="/cas/code"></form>';
const device = challenge + '<input name="check_user_device"></form>';
const first = () => new Response(password, { headers: { "set-cookie": "login=xyz; Path=/cas; Secure; HttpOnly" } });
const ticket = () => new Response(null, { status: 302, headers: {
  location: service + "?ticket=ST-example",
  "set-cookie": "CASTGC=private-cas; Path=/cas; Secure; HttpOnly",
} });
const portal = () => new Response("loading", { headers: { "set-cookie": "portal=private-portal; Path=/tp; Secure" } });
const start = { action: "start" };
const credentials = { action: "credentials", username: "用户", password: "😀" };

async function sessionPath(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "dlut-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "session.json");
}

function api(file: string, fetcher: typeof fetch, secret?: string) {
  const handle = createAuthHandler(new LocalSession(file, fetcher, secret));
  const call = (payload?: object | "logout" | "captcha", headers?: Record<string, string>) => {
    const image = payload === "captcha";
    const post = payload && typeof payload === "object";
    return handle(new Request(origin + "/api/auth" + (image ? "/captcha" : ""), {
      method: post ? "POST" : payload === "logout" ? "DELETE" : "GET",
      headers: { host: "127.0.0.1:3000", origin, "content-type": "application/json", ...headers },
      body: post ? JSON.stringify(payload) : undefined,
    }), image);
  };
  const status = async (action?: object | "logout", expected = 200): Promise<AuthStatus> => {
    const response = await call(action);
    const json = await response.json();
    assert.equal(response.status, expected, JSON.stringify(json));
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(response.headers.get("set-cookie"), null);
    assert.ok(Object.keys(json).every(key => ["stage", "resendAt", "error", "autoLogin"].includes(key)));
    return json;
  };
  return { call, status };
}

test("与 Go 参考实现的四个 strEnc 向量一致", () => {
  assert.equal(strEnc("test", "key"), "4D7757FF34F1949E");
  assert.equal(strEnc("abc", "key"), "AC8FE983CC37A9EE");
  assert.equal(strEnc("中文", "密钥"), "2968A95DB6B1D003");
  assert.equal(strEnc("hello world", "key", "second", "third"), "099B80065D36349238CA3AC8F6E103115F11DF81AD7A2587");
});

test("登录版本只随保存的会话更换，不含学校凭据，退出后清除", async t => {
  const file = await sessionPath(t);
  const { call } = api(file, async input => String(input).startsWith(login) ? ticket() : portal());
  const header = "X-Account-Version";
  assert.equal((await call()).headers.get(header), null);
  const version = (await call(start)).headers.get(header);
  assert.ok(version);
  assert.doesNotMatch(version, /private-cas|private-portal|ST-example/);
  assert.equal((await call()).headers.get(header), version);
  assert.equal((await readFile(file, "utf8")).includes(version), false);
  const other = (await call(start)).headers.get(header);
  assert.ok(other);
  assert.notEqual(other, version);
  assert.equal((await call("logout")).headers.get(header), null);
  assert.equal((await call()).headers.get(header), null);
});

test("拒绝跨站、错误主机、无来源写入和不完整参数，不访问学校", async t => {
  let requests = 0;
  const { call, status } = api(await sessionPath(t), async () => { requests++; return first(); });
  const invalid: Record<string, string>[] = [
    { origin: "https://example.org" }, { host: "example.org" }, { origin: "" }, { "sec-fetch-site": "cross-site" },
  ];
  for (const headers of invalid) {
    assert.equal((await call(start, headers)).status, 403);
  }
  assert.equal((await call(undefined, { origin: "", "sec-fetch-site": "same-origin" })).status, 200);
  await status({ action: "credentials", username: "empty" }, 400);
  await status({ action: "device", trust: "true" }, 400);
  await status(credentials, 400);
  assert.equal(requests, 0);
});

test("密码错误时更新表单，认证后访问门户并隔离 Cookie，重启可复用，退出后清除", async t => {
  const file = await sessionPath(t);
  let attempts = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    assert.equal(init?.redirect, "manual");
    assert.equal(init?.cache, "no-store");
    assert.match(headers.get("user-agent")!, /Chrome/);
    if (url.origin === new URL(service).origin) {
      assert.equal(url.searchParams.get("ticket"), "ST-example");
      assert.doesNotMatch(headers.get("cookie") ?? "", /private-cas|login=xyz/);
      return portal();
    }
    if (!init?.body) {
      assert.equal(url.searchParams.get("service"), service);
      if (headers.get("cookie")?.includes("private-cas")) return ticket();
      return first();
    }
    const fields = new URLSearchParams(String(init.body));
    assert.equal(fields.get("ul"), "2");
    assert.equal(fields.get("pl"), "2");
    assert.equal(fields.get("rsa"), strEnc("用户😀login-token", "1", "2", "3"));
    assert.ok(!String(init.body).includes(encodeURIComponent("😀")));
    assert.equal(headers.get("cookie"), "login=xyz");
    if (++attempts === 1) return new Response(password.replace("step1", "step2"));
    assert.equal(fields.get("execution"), "step2");
    return ticket();
  };
  const a = api(file, fetcher);
  assert.deepEqual(await a.status(), { stage: "idle" });
  assert.deepEqual(await a.status(start), { stage: "credentials" });
  assert.equal((await a.status(credentials, 400)).stage, "credentials");
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.deepEqual(await a.status(credentials), { stage: "saved" });
  const written = await readFile(file, "utf8");
  assert.match(written, /private-portal/);
  assert.doesNotMatch(written, /login-token|😀|用户|ST-example|rsa/);
  const resumed = new LocalSession(file, fetcher);
  const sessions = await Promise.all(Array.from({ length: 3 }, () => resumed.schoolSession()));
  assert.ok(sessions[0] && sessions.every(session => session === sessions[0]));
  const b = api(file, fetcher);
  assert.deepEqual(await b.status(), { stage: "saved" });
  assert.deepEqual(await b.status(start), { stage: "saved" });
  assert.equal(attempts, 2);
  assert.deepEqual(await b.status("logout"), { stage: "idle" });
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.deepEqual(await api(file, fetcher).status(), { stage: "idle" });
});

test("图形验证码、短信冷却和重试、重启继续验证、设备确认", async t => {
  const file = await sessionPath(t);
  const jpeg = new Uint8Array([255, 216, 255, 217]);
  let sends = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/cas/code") return new Response(jpeg);
    if (url.pathname === "/cas/recheckcode") {
      sends++;
      const ok = url.searchParams.get("code") === "image-code";
      return new Response(null, { headers: { "set-cookie": "recheck_mobile_error_info=" + (ok ? "success" : "img_code_error") } });
    }
    if (url.href.startsWith(service)) return portal();
    if (!init?.body) return first();
    const fields = new URLSearchParams(String(init.body));
    if (fields.has("rsa")) return new Response(sms);
    if (fields.get("PM1") === "bad") return new Response(sms.replace("step1", "step2"));
    if (fields.get("PM1") === "123456") {
      assert.equal(fields.get("execution"), "step2");
      return new Response(device);
    }
    assert.equal(fields.get("check_user_device"), "false");
    return ticket();
  };
  const a = api(file, fetcher);
  await a.status(start);
  assert.equal((await a.status(credentials)).stage, "sms");
  const b = api(file, fetcher);
  const image = await b.call("captcha");
  assert.equal(image.headers.get("content-type"), "image/jpeg");
  assert.deepEqual(new Uint8Array(await image.arrayBuffer()), jpeg);
  assert.match((await b.status({ action: "sendSMS", code: "wrong" }, 400)).error!, /图形验证码错误/);
  const send = { action: "sendSMS", code: "image-code" };
  const [once, twice] = await Promise.all([b.status(send), b.status(send, 400)]);
  assert.ok(once.resendAt! > Date.now());
  assert.equal(twice.resendAt, once.resendAt);
  assert.equal(sends, 2);
  assert.equal((await b.status({ action: "sms", code: "bad" }, 400)).stage, "sms");
  assert.equal((await b.status({ action: "sms", code: "123456" })).stage, "device");
  assert.doesNotMatch(await readFile(file, "utf8"), /😀|rsa|123456|image-code|ST-example/);
  const c = api(file, fetcher);
  assert.deepEqual(await c.status(start), { stage: "device" });
  assert.deepEqual(await c.status({ action: "device", trust: false }), { stage: "saved" });
});

test("拒绝外站表单、错误回跳、缺少票据和单独的成功页面", async t => {
  const file = await sessionPath(t);
  for (const response of [
    new Response(password.replace("/cas/login", "https://example.org/login")),
    new Response("loading"),
    Response.redirect("https://example.org/?ticket=ST-test"),
    Response.redirect(service),
    Response.redirect(service + ".other?ticket=ST-test"),
  ]) {
    const { status } = api(file, async () => response);
    assert.equal((await status(start, 400)).stage, "idle");
  }
  await assert.rejects(readFile(file), { code: "ENOENT" });
});

test("过期清除本机记录，学校要求重登时撤销已保存状态", async t => {
  const file = await sessionPath(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const fetcher: typeof fetch = async url => String(url).startsWith(login)
    ? Response.redirect(service + "?ticket=ST-test")
    : new Response("ok", { headers: { "set-cookie": "portal=local; Max-Age=5; Path=/tp" } });
  assert.equal((await api(file, fetcher).status(start)).stage, "saved");
  t.mock.timers.tick(6000);
  assert.equal((await api(file, fetcher).status()).stage, "expired");
  await assert.rejects(readFile(file), { code: "ENOENT" });
  await api(file, fetcher).status(start);
  const expired = await api(file, async () => first()).status(start, 400);
  assert.equal(expired.stage, "credentials");
  assert.match(expired.error!, /已失效/);
  await assert.rejects(readFile(file), { code: "ENOENT" });
});

test("会话失效后重新认证不复用旧连接的缓存标识，退出后不再提供会话", async t => {
  const file = await sessionPath(t);
  let expired = false;
  const session = new LocalSession(file, async (url, options) => {
    if (String(url).startsWith(service)) return portal();
    return expired && !options?.body ? first() : ticket();
  });
  await session.restore();
  await session.submit({ action: "start" });
  const original = await session.schoolSession();
  assert.ok(original);
  assert.equal(await session.schoolSession(), original);
  expired = true;
  await assert.rejects(session.submit({ action: "start" }), /已失效/);
  assert.equal(await session.schoolSession(), null);
  await session.submit({ action: "credentials", username: "other", password: "fixture" });
  const next = await session.schoolSession();
  assert.ok(next);
  assert.notEqual(next, original);
  await session.clear();
  assert.equal(await session.schoolSession(), null);
});

test("文件写入失败或缓存损坏不显示成功，仍可清除", async t => {
  const file = await sessionPath(t);
  await writeFile(file, "corrupt");
  const { status } = api(file, async () => first());
  assert.equal((await status(undefined, 500)).stage, "idle");
  await status("logout");
  const inaccessible = api(join(file, "s.json"), async url => String(url).startsWith(login) ? ticket() : portal());
  await inaccessible.status();
  await writeFile(file, "block");
  assert.notEqual((await inaccessible.status(start, 500)).stage, "saved");
});

const remember = { ...credentials, remember: true };
const resume = { action: "restore" };
const key = randomBytes(32).toString("base64");
const vault = (file: string) => join(dirname(file), "credentials.enc");
const school: typeof fetch = async (url, init) => String(url).startsWith(service) ? portal() : init?.body ? ticket() : first();

test("仅明确同意并完成验证后加密保存，密文绑定用户，关闭不影响现有会话", async t => {
  const file = await sessionPath(t);
  const a = api(file, school, key);
  assert.equal((await a.status(start)).autoLogin, "off");
  await a.status({ ...credentials, remember: "true" }, 400);
  assert.equal((await a.status(credentials)).autoLogin, "off");
  await assert.rejects(readFile(vault(file)), { code: "ENOENT" });
  await a.status("logout");
  await a.status(start);
  assert.equal((await a.status(remember)).autoLogin, "on");
  const data = await readFile(vault(file));
  assert.doesNotMatch(data.toString(), /用户|😀|username|password/);
  const other = await sessionPath(t);
  await writeFile(vault(other), data);
  assert.equal((await api(other, school, key).status(resume)).autoLogin, "unavailable");
  for (const secret of [undefined, "bad", randomBytes(32).toString("base64")]) {
    const wrong = api(file, async () => assert.fail("密钥不可用不自动登录"), secret);
    assert.equal((await wrong.status(resume)).autoLogin, "unavailable");
    assert.deepEqual(await readFile(vault(file)), data);
  }
  assert.deepEqual(await a.status({ action: "forget" }), { stage: "saved", autoLogin: "off" });
  await assert.rejects(readFile(vault(file)), { code: "ENOENT" });
});

test("重启后按需恢复，失败版本合并一次登录，断网保留凭据，密码被拒后重启仍暂停", async t => {
  const file = await sessionPath(t);
  const a = api(file, school, key);
  await a.status(start);
  await a.status(remember);
  await rm(file);
  let attempts = 0;
  let offline = true;
  let failures = 0;
  const b = api(file, async (url, init) => {
    if (offline) {
      failures++;
      throw new TypeError("offline");
    }
    if (init?.body) {
      const fields = new URLSearchParams(String(init.body));
      assert.equal(fields.get("rsa"), strEnc("用户😀login-token", "1", "2", "3"));
      if (++attempts === 3) return first();
    }
    return school(url, init);
  }, key);
  const failed = await Promise.all([b.status(resume, 502), b.status(resume, 502)]);
  assert.equal(failed[0].autoLogin, "on");
  assert.equal(failures, 1);
  offline = false;
  const [one, two] = await Promise.all([b.call(resume), b.call(resume)]);
  const version = one.headers.get("X-Account-Version");
  assert.ok(version);
  assert.equal(two.headers.get("X-Account-Version"), version);
  assert.equal(attempts, 1);
  const retry = { ...resume, version };
  const [fresh, same] = await Promise.all([b.call(retry), b.call(retry)]);
  const current = fresh.headers.get("X-Account-Version");
  assert.ok(current && current !== version);
  assert.equal(current, same.headers.get("X-Account-Version"));
  assert.equal(attempts, 2);
  assert.equal((await b.status({ ...resume, version: current }, 400)).autoLogin, "paused");
  const c = api(file, async () => assert.fail("拒绝后不能再次提交密码"), key);
  assert.equal((await c.status(resume)).autoLogin, "paused");
  await c.status("logout");
  await assert.rejects(readFile(vault(file)), { code: "ENOENT" });
});

test("短信和设备验证前不落盘，自动登录遇到挑战时停止，取消后暂停", async t => {
  const file = await sessionPath(t);
  let sent = 0;
  const challengeLogin: typeof fetch = async (url, init) => {
    if (String(url).startsWith(service)) return portal();
    if (!init?.body) return first();
    sent++;
    const data = new URLSearchParams(String(init.body));
    if (data.has("rsa")) return new Response(sms);
    if (data.has("PM1")) return new Response(device);
    return ticket();
  };
  const a = api(file, challengeLogin, key);
  await a.status(start);
  assert.equal((await a.status(remember)).stage, "sms");
  assert.equal((await a.status({ action: "sms", code: "123456" })).stage, "device");
  await assert.rejects(readFile(vault(file)), { code: "ENOENT" });
  assert.equal((await a.status({ action: "device", trust: false })).autoLogin, "on");
  await rm(file);
  const b = api(file, challengeLogin, key);
  assert.equal((await b.status(resume)).stage, "sms");
  assert.equal((await b.status(resume)).stage, "sms");
  assert.equal(sent, 4);
  assert.equal((await b.status({ action: "cancel" })).autoLogin, "paused");
  await b.status(resume);
  assert.equal(sent, 4);
  await b.status(start);
  await b.status({ ...credentials, username: "other" });
  await assert.rejects(readFile(vault(file)), { code: "ENOENT" });
});

test("验证中重启、取消或超时不会保存待确认密码", async t => {
  const fixture: typeof fetch = async (url, init) => String(init?.body).includes("rsa=") ? new Response(device) : school(url, init);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const mode of ["cancel", "restart", "timeout"]) {
    const file = await sessionPath(t);
    const a = api(file, fixture, key);
    await a.status(start);
    await a.status(remember);
    if (mode === "cancel") await a.status({ action: "cancel" });
    else {
      if (mode === "timeout") t.mock.timers.tick(601000);
      const b = mode === "restart" ? api(file, fixture, key) : a;
      assert.equal((await b.status({ action: "device", trust: false })).autoLogin, "off");
    }
    await assert.rejects(readFile(vault(file)), { code: "ENOENT" });
  }
});

test("统一认证仍可取票时不提交密码，工具箱中途退出时丢弃迟到的恢复结果", async t => {
  const file = await sessionPath(t);
  const a = api(file, school, key);
  await a.status(start);
  await a.status(remember);
  const saved = await readFile(vault(file));
  await rm(file);
  let active = true;
  const b = new LocalSession(file, async (url, init) => {
    assert.equal(init?.body, undefined);
    if (String(url).startsWith(service)) {
      active = false;
      return portal();
    }
    return ticket();
  }, key);
  await b.restore();
  await b.submit({ action: "restore" }, () => active);
  assert.equal(await b.schoolSession(), null);
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.deepEqual(await readFile(vault(file)), saved);
  await b.submit({ action: "restore" });
  assert.ok(await b.schoolSession());
});
