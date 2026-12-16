import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { strEnc } from "../backend/runtime/lib/auth/credentials.ts";
import { createAuthHandler } from "../backend/runtime/lib/auth/http.ts";
import { LocalSession } from "../backend/runtime/lib/auth/session.ts";
import { login, service } from "../backend/runtime/lib/auth/cas.ts";
import type { AuthStatus } from "../frontend/src/lib/auth/types.ts";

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

function api(file: string, fetcher: typeof fetch) {
  const session = new LocalSession(file, fetcher);
  const handle = createAuthHandler(session);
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
    assert.ok(Object.keys(json).every(key => ["stage", "webCaptcha", "resendAt", "error", "relogin"].includes(key)));
    return json;
  };
  return { call, status, session };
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

function passwordPage(message: string, image?: string) {
  const row = image ? `<div class="login-input-row">
    <input type="text" placeholder="输入图形验证码" name="code" class="ide_code_input">
    <div class="code-pic"><a id="a_changeCode"><img src="${image}" class="ide_code_image" id="codeImage"></a></div>
  </div>` : "";
  return password.replace("</form>", `<span id="errormsg">${message}</span>
    <div id="password_login_content">${row}</div>
    <div id="mobile_login_content" style="display:none"><input name="code"><img src="/cas/other"></div></form>`);
}

test("常规网页登录首次失败后出现图形验证码，换图后随新密码一次提交，错误后更新表单", async t => {
  const file = await sessionPath(t);
  const images: string[] = [];
  const submissions: URLSearchParams[] = [];
  const a = api(file, async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/cas/code") {
      images.push(url.search);
      return new Response(new Uint8Array([255,216,255,217]));
    }
    if (!init?.body) return new Response(passwordPage(""));
    submissions.push(new URLSearchParams(String(init.body)));
    if (submissions.length === 1) return new Response(passwordPage("请填写验证码","/cas/code"));
    if (submissions.length === 2) return new Response(passwordPage("验证码有误","/cas/code?step=2").replace("step1","step2"));
    return new Response(device);
  });
  assert.deepEqual(await a.status(start), {stage:"credentials"});
  const required = await a.status(credentials,400);
  assert.deepEqual(required,{stage:"credentials",webCaptcha:true,error:"请输入图形验证码。"});
  assert.equal(submissions[0].has("code"),false);
  assert.deepEqual(await a.status(),{stage:"credentials",webCaptcha:true});
  assert.equal((await a.status({...credentials,password:"corrected"},400)).error,required.error);
  assert.equal(submissions.length,1);
  for (let i=0;i<2;i++) {
    const response = await a.call("captcha");
    assert.equal(response.status,200);
    assert.equal(response.headers.get("cache-control"),"no-store");
    assert.equal(response.headers.get("content-type"),"image/jpeg");
  }
  const retry = await a.status({...credentials,password:"corrected",code:" bad "},400);
  assert.deepEqual(retry,{stage:"credentials",webCaptcha:true,error:"验证码错误或已失效，请重新输入。"});
  assert.equal(submissions[1].get("code"),"bad");
  assert.equal(submissions[1].get("pl"),String("corrected".length));
  assert.equal((await a.call("captcha")).status,200);
  assert.deepEqual(images,["","","?step=2"]);
  await assert.rejects(readFile(file),{code:"ENOENT"});
  assert.deepEqual(await a.status({...credentials,password:"corrected",code:" Ok42 "}),{stage:"device"});
  assert.equal(submissions[2].get("execution"),"step2");
  assert.equal(submissions[2].get("code"),"Ok42");
  assert.doesNotMatch(await readFile(file,"utf8"),/Ok42|corrected|\/cas\/code/);
});

test("常规网页登录验证码首次可见，图片加载失败不丢步骤，拒绝非学校来源", async t=>{
  let loads=0;
  const a=api(await sessionPath(t),async input=>{
    if(new URL(String(input)).pathname==="/cas/mock-image"){
      if(++loads===1)return new Response("unavailable",{status:503});
      return new Response(new Uint8Array([137,80,78,71,13,10,26,10]));
    }
    return new Response(passwordPage("", "/cas/mock-image"));
  });
  assert.deepEqual(await a.status(start),{stage:"credentials",webCaptcha:true});
  assert.equal((await a.call("captcha")).status,400);
  assert.equal((await a.status()).webCaptcha,true);
  assert.equal((await a.call("captcha")).headers.get("content-type"),"image/png");
  const unclear=await a.status({...credentials,code:"sample"},400);
  assert.equal(unclear.webCaptcha,true);
  assert.match(unclear.error!,/学校未完成网页登录/);
  const b=api(await sessionPath(t),async()=>new Response(passwordPage("", "https://example.invalid/code")));
  assert.equal((await b.status(start,400)).stage,"idle");
});

test("常规网页登录只有学校明确说明密码错误才显示账密提示",async t=>{
  for (const [message,expected] of [
    ["用户名或密码错误","账号或密码有误，请重新输入。"],
    ["登录验证已过期","验证已过期，请重新登录。"],
    ["未识别的校方提示 private-example","学校未完成网页登录，请刷新后重试或改用 i大工同款登录。"],
  ]) {
    const a=api(await sessionPath(t),async (_,init)=>new Response(passwordPage(init?.body?message:"")));
    await a.status(start);
    assert.equal((await a.status(credentials,400)).error,expected);
  }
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
  assert.deepEqual(await status(undefined, 500), {
    stage: "idle", error: "无法读取登录信息，请清除后重新登录。", relogin: true,
  });
  await status("logout");
  const inaccessible = api(join(file, "s.json"), async url => String(url).startsWith(login) ? ticket() : portal());
  await inaccessible.status();
  await writeFile(file, "block");
  assert.notEqual((await inaccessible.status(start, 500)).stage, "saved");
});

const school: typeof fetch = async url => String(url).startsWith(service) ? portal() : ticket();

test("续期日志区分实际触发与结果，保留计划时间，不输出凭据、路径、版本或异常原文", async t => {
  const file = await sessionPath(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(line));
  let offline = false;
  const a = api(file, async (url, init) => {
    if (offline) throw new TypeError("private-error");
    return school(url, init);
  });
  await a.status(start);
  await a.status();
  assert.equal(lines.length, 0);
  t.mock.timers.tick(7_200_000);
  await Promise.all([a.status(), a.session.schoolSession(() => true)]);
  const version = a.session.version!;
  offline = true;
  await a.status({ action: "restore", version }, 502);
  await a.status();
  const b = api(file, async () => first());
  await b.status(start, 400);
  const logs = lines.map(line => JSON.parse(line));
  assert.deepEqual(logs.map(log => [log.trigger, log.result]), [
    ["due", "success"], ["restore", "request_error"], ["manual", "credentials"],
  ]);
  assert.equal(logs[0].scheduledAt, new Date(now + 7_200_000).toISOString());
  assert.equal(logs[0].nextRefreshAt, new Date(now + 14_400_000).toISOString());
  assert.equal(logs[0].ticketExpiry, "unknown");
  assert.match(logs[0].accountRef, /^[a-f0-9]{12}$/);
  for (const log of logs) {
    assert.equal(log.event, "school_session_refresh");
    assert.equal(log.accountRef, logs[0].accountRef);
    assert.ok(log.durationMs >= 0);
  }
  assert.doesNotMatch(lines.join(""), /private-|ST-example|login-token|dlut-test-|session\.json/);
  assert.ok(!lines.join("").includes(version));
});

test("重开页面时返回当前登录的姓名学号，静默续期保留，换号、失效和退出清空，不落盘", async t => {
  const file = await sessionPath(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let expired = false;
  const a = api(file, async (url, init) => expired ? first() : school(url, init));
  const profile = { name: "测试同学", studentNumber: "00123" };
  const snapshot = async () => (await a.call()).json();
  await a.status(start);
  const old = (await a.session.schoolSession())!;
  a.session.setProfile(old, profile);
  assert.deepEqual(await snapshot(), { stage: "saved", profile });
  t.mock.timers.tick(7_200_000);
  assert.deepEqual(await snapshot(), { stage: "saved", profile });
  const renewed = (await a.session.schoolSession())!;
  assert.notEqual(renewed, old);
  assert.doesNotMatch(await readFile(file, "utf8"), /测试同学|studentNumber|00123/);
  a.session.setProfile(old, undefined);
  assert.deepEqual(await snapshot(), { stage: "saved", profile });
  a.session.setProfile(renewed, undefined);
  assert.deepEqual(await snapshot(), { stage: "saved" });
  a.session.setProfile(renewed, profile);
  await a.status("logout");
  assert.deepEqual(await snapshot(), { stage: "idle" });
  await a.status(start);
  a.session.setProfile(renewed, profile);
  assert.deepEqual(await snapshot(), { stage: "saved" });
  a.session.setProfile((await a.session.schoolSession())!, profile);
  expired = true;
  t.mock.timers.tick(7_200_000);
  assert.deepEqual(await snapshot(), { stage: "credentials" });
});

test("旧表单的保存选项无效，只保留学校会话，不再提供密码托管操作", async t => {
  const file = await sessionPath(t);
  const a = api(file, async (url, init) => String(url).startsWith(service) ? portal() : init?.body ? ticket() : first());
  await a.status(start);
  assert.deepEqual(await a.status({ ...credentials, remember: true }), { stage: "saved" });
  assert.deepEqual(await readdir(dirname(file)), ["session.json"]);
  assert.doesNotMatch(await readFile(file, "utf8"), /用户|😀|password|remember|rsa/);
  await a.status({ action: "forget" }, 400);
  await a.status({ action: "restore" }, 400);
  await a.status("logout");
  assert.deepEqual(await readdir(dirname(file)), []);
});

test("只按 CAS 票据最早到期时间的一半续期，重启保留时间，状态和校园并发读取共用一次续期", async t => {
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(line));
  const file = await sessionPath(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  let calls = 0;
  const fetcher: typeof fetch = async (url, init) => {
    const cookie = new Headers(init?.headers).get("cookie") ?? "";
    assert.equal(init?.method, "GET");
    if (String(url).startsWith(service)) {
      assert.doesNotMatch(cookie, /CASTGC|TGC=/);
      return portal();
    }
    if (++calls === 2) assert.match(cookie, /CASTGC=private-cas/);
    const result = ticket();
    result.headers.set("set-cookie", "CASTGC=private-cas; Path=/cas; Max-Age=7200");
    result.headers.append("set-cookie", "TGC=short; Domain=dlut.edu.cn; Path=/; Max-Age=3600");
    result.headers.append("set-cookie", "other=irrelevant; Path=/; Max-Age=60");
    return result;
  };
  await api(file, fetcher).status(start);
  const refreshAt = async () => JSON.parse(await readFile(file, "utf8")).flow.refreshAt;
  assert.equal(await refreshAt(), now + 1_800_000);
  t.mock.timers.tick(1_799_999);
  const b = api(file, fetcher);
  const previous = (await b.call()).headers.get("X-Account-Version");
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  const [jar, response] = await Promise.all([b.session.schoolSession(() => true), b.call()]);
  assert.ok(jar && previous);
  assert.notEqual(response.headers.get("X-Account-Version"), previous);
  assert.equal(response.headers.get("X-Account-Version"), b.session.version);
  assert.equal(calls, 2);
  assert.equal(await refreshAt(), now + 3_600_000);
  assert.deepEqual(lines.map(line => JSON.parse(line).ticketExpiry), ["extended"]);
});

test("提前验证通过但到期时间没延长时保留原检查时间，认证服务 503 保留原版本", async t => {
  const file = await sessionPath(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const lines: string[] = [];
  t.mock.method(console, "info", (line: string) => lines.push(line));
  let calls = 0;
  const a = api(file, async url => {
    if (String(url).startsWith(service)) return portal();
    if (++calls === 3) return new Response(null, { status: 503 });
    const response = ticket();
    if (calls === 1) response.headers.set("set-cookie", "CASTGC=fixture; Path=/cas; Max-Age=7200");
    else response.headers.delete("set-cookie");
    return response;
  });
  await a.status(start);
  t.mock.timers.tick(600_000);
  await a.status(start);
  const log = JSON.parse(lines[0]);
  assert.equal(log.ticketExpiry, "unchanged");
  assert.equal(log.nextRefreshAt, log.scheduledAt);
  const version = a.session.version;
  t.mock.timers.tick(3_000_000);
  const failed = await a.call();
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { stage: "saved", error: "学校认证服务暂时不可用，请稍后重试。" });
  assert.equal(failed.headers.get("X-Account-Version"), version);
});

test("会话票据未声明期限时两小时后续期，老记录缺少时间或有效票据时立即检查", async t => {
  const file = await sessionPath(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  let calls = 0;
  const fetcher: typeof fetch = async (url, init) => {
    if (String(url).startsWith(login)) calls++;
    return school(url, init);
  };
  const a = api(file, fetcher);
  await a.status(start);
  assert.equal(JSON.parse(await readFile(file, "utf8")).flow.refreshAt, now + 7_200_000);
  t.mock.timers.tick(7_199_999);
  await a.status();
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  await a.status();
  assert.equal(calls, 2);
  const legacy = JSON.parse(await readFile(file, "utf8"));
  delete legacy.flow.refreshAt;
  await writeFile(file, JSON.stringify(legacy));
  await api(file, fetcher).status();
  assert.equal(calls, 3);
  legacy.flow.refreshAt = Date.now() + 3_600_000;
  legacy.cookies.cookies.find((c: { key: string }) => c.key === "CASTGC").expires = new Date(now).toISOString();
  await writeFile(file, JSON.stringify(legacy));
  const b = api(file, async (_, init) => {
    assert.equal(new Headers(init?.headers).get("cookie"), null);
    assert.equal(init?.body, undefined);
    calls++;
    return first();
  });
  assert.deepEqual(await b.status(), { stage: "credentials" });
  assert.equal(calls, 4);
  await assert.rejects(readFile(file), { code: "ENOENT" });
});

test("自动续期断网不覆盖会话，十分钟内不重复尝试，业务拒绝可按版本强制续期", async t => {
  const file = await sessionPath(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  let requests = 0;
  let offline = false;
  const a = api(file, async (url, init) => {
    assert.equal(init?.body, undefined);
    if (String(url).startsWith(service)) return portal();
    requests++;
    if (offline) throw new TypeError("offline");
    return ticket();
  });
  const version = (await a.call(start)).headers.get("X-Account-Version");
  const saved = await readFile(file, "utf8");
  offline = true;
  t.mock.timers.tick(7_200_000);
  assert.equal((await a.status(undefined, 502)).stage, "saved");
  elapsed = 599_999;
  assert.deepEqual(await a.status(), { stage: "saved" });
  assert.equal(requests, 2);
  elapsed++;
  await a.status(undefined, 502);
  assert.equal(requests, 3);
  assert.equal(await readFile(file, "utf8"), saved);
  assert.equal(a.session.version, version);
  const force = { action: "restore", version };
  await Promise.all([a.status(force, 502), a.status(force, 502)]);
  assert.equal(requests, 4);
  offline = false;
  const [one, two] = await Promise.all([a.call(force), a.call(force)]);
  const fresh = one.headers.get("X-Account-Version");
  assert.ok(fresh && fresh !== version);
  assert.equal(two.headers.get("X-Account-Version"), fresh);
  await a.status(force);
  assert.equal(requests, 5);
  await a.status({ action: "restore", version: fresh });
  assert.equal(requests, 6);
});

test("续期遇到密码表单、短信或设备验证时停在对应步骤，不重放密码或覆盖验证", async t => {
  for (const [stage, page] of [["credentials", password], ["sms", sms], ["device", device]] as const) {
    const file = await sessionPath(t);
    await api(file, school).status(start);
    let calls = 0;
    const b = api(file, async (_, init) => {
      calls++;
      assert.equal(init?.body, undefined);
      return new Response(page);
    });
    const version = (await b.call()).headers.get("X-Account-Version");
    const action = { action: "restore", version };
    const response = await b.status(action, stage === "credentials" ? 400 : 200);
    assert.equal(response.stage, stage);
    assert.equal((await b.status(action)).stage, stage);
    assert.equal(await b.session.schoolSession(() => true), null);
    if (stage !== "credentials") {
      assert.equal((await b.status(start)).stage, stage);
      const resumed = api(file, async () => assert.fail("不可跳过待验证步骤"));
      assert.equal((await resumed.status()).stage, stage);
      assert.deepEqual(await resumed.status({ action: "cancel" }), { stage: "idle" });
    }
    assert.equal(calls, 1);
    await assert.rejects(readFile(file), { code: "ENOENT" });
  }
});

test("工具箱中途退出时丢弃迟到的续期结果，不变更原学校会话", async t => {
  const file = await sessionPath(t);
  await api(file, school).status(start);
  const saved = await readFile(file, "utf8");
  let active = true;
  const b = new LocalSession(file, async url => {
    if (String(url).startsWith(service)) {
      active = false;
      return portal();
    }
    return ticket();
  });
  const original = await b.schoolSession();
  await b.submit({ action: "restore", version: b.version! }, () => active);
  assert.equal(active, false);
  assert.equal(await b.schoolSession(), original);
  assert.equal(await readFile(file, "utf8"), saved);
});
