import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { login as casLogin } from "../backend/runtime/lib/auth/cas.ts";
import { createAuthHandler } from "../backend/runtime/lib/auth/http.ts";
import { LocalSession } from "../backend/runtime/lib/auth/session.ts";
import {
  buildWhistleCookieJar, decodeWhistleCaptcha, encodeWhistleParams,
  WhistleLogin, WhistleSession, WhistleSigner, whistleEndpoint,
  type WhistleLoginResult, type WhistleTicket,
} from "../backend/runtime/lib/auth/whistle.ts";

const signKeyB64 =
  "MFwwDQYJKoZIhvcNAQEBBQADSwAwSAJBAK6MFlsZVUZkfIqXK34Yp9feL+RQBwc5SpFDV7UlTyTk+H/1dp6rQ+R8jtv4" +
  "JIODGZO4B0C/dVjSKdbiQKMGskcCAwEAAQ==";
const alnum = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const special = "~;<@#:>%^";
const origin = "http://127.0.0.1:3000";

function expectedSign(raw: string, headers: Headers): string {
  const a = headers.get("a")!;
  const chars = [...a];
  for (let index = 1; index < chars.length; index += 2) {
    chars[index] = signKeyB64[chars[index].charCodeAt(0) % 128];
  }
  const encoded = raw.replaceAll("+", "%20").replaceAll("*", "%2A").replaceAll(".", "%2E");
  const input = `${encoded}&timestamp=${headers.get("timestamp")}&nonce=${headers.get("nonce")}`;
  return createHmac("sha256", chars.join("")).update(input).digest("hex");
}

function checkHeaders(headers: Headers, raw: string) {
  for (const name of ["nonce", "timestamp", "local_timestamp", "version", "a", "sign"]) {
    assert.ok(headers.get(name), `缺少签名头 ${name}`);
  }
  assert.match(headers.get("nonce")!, /^[0-9a-f]{32}$/);
  assert.equal(headers.get("version"), "0.1.0");
  assert.match(headers.get("sign")!, /^[0-9a-f]{64}$/);
  assert.equal(headers.get("sign"), expectedSign(raw, headers));
}

type RecordedRequest = { url: URL; init?: RequestInit; headers: Headers };

function recorder(replies: (() => Response)[]) {
  const requests: RecordedRequest[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    requests.push({ url, init, headers: new Headers(init?.headers) });
    const reply = replies.shift();
    if (!reply) throw new Error(`unexpected request: ${url.href}`);
    return reply();
  };
  return { requests, fetcher };
}

function makeWhistleResult(overrides: Partial<WhistleLoginResult> = {}): WhistleLoginResult {
  return {
    studentNumber: "TEST-1",
    name: "Test",
    skey: "old-skey",
    verify: "verify-token",
    tgtinfo: [{ name: "TGC", value: "old-ticket", domain: ".dlut.edu.cn", expires: "7200" }],
    pword: "old-pword",
    identity: "student",
    userId: "123",
    expiresSkey: 7,
    ...overrides,
  };
}

const unusedFetch: typeof fetch = async () => {
  throw new Error("不应发起网络请求");
};

test("微哨签名使用校准时间、随机 a 和 HMAC-SHA256", () => {
  const raw = "m=user&a=x&q=a+b*c.d";
  const signer = new WhistleSigner({
    wallClock: () => 1700000000.9,
    monotonicClock: () => 100.9,
    nonceFactory: () => "fixednonce",
  });
  const headers = signer.headers(raw);
  assert.deepEqual(Object.keys(headers), ["nonce", "timestamp", "local_timestamp", "version", "a", "sign"]);
  assert.equal(headers.nonce, "fixednonce");
  assert.equal(headers.timestamp, "1700000000");
  assert.equal(headers.local_timestamp, "0-100-0-1700000000-1700000000");
  assert.equal(headers.version, "0.1.0");
  assert.ok(headers.a.length >= 7 && headers.a.length <= 12);
  assert.ok([...headers.a].some(char => special.includes(char)));
  assert.equal(headers.sign, expectedSign(raw, new Headers(headers)));

  let wall = 1800000000.9;
  let monotonic = 200.9;
  const calibrated = new WhistleSigner({
    wallClock: () => wall,
    monotonicClock: () => monotonic,
    nonceFactory: () => "nonce",
  });
  calibrated.updateServerTime({ timestamp: "1700000123999" });
  wall = 1800009999.8;
  monotonic = 207.2;
  const next = calibrated.headers("m=user&a=userLoginCas");
  assert.equal(next.timestamp, "1700000130");
  assert.equal(next.local_timestamp, "1700000123-207-200-1800009999-1700000130");
  assert.equal(next.sign, expectedSign("m=user&a=userLoginCas", new Headers(next)));

  for (const payload of [null, {}, { timestamp: 0 }, { timestamp: -1 }, { timestamp: "bad" }, { timestamp: null }]) {
    const fallback = new WhistleSigner({
      wallClock: () => 1800000000,
      monotonicClock: () => 200,
      nonceFactory: () => "nonce",
    });
    fallback.updateServerTime(payload);
    const result = fallback.headers("m=test");
    assert.equal(result.timestamp, "1800000000");
    assert.equal(result.local_timestamp, "0-200-0-1800000000-1800000000");
  }

  for (let attempt = 0; attempt < 100; attempt++) {
    const random = new WhistleSigner({
      wallClock: () => 1800000000,
      monotonicClock: () => 200,
      nonceFactory: () => "nonce",
    }).headers("m=test&q=1+2");
    assert.ok(random.a.length >= 7 && random.a.length <= 12);
    assert.ok([...random.a].some(char => special.includes(char)));
    assert.ok([...random.a].every(char => alnum.includes(char) || special.includes(char)));
    assert.equal(random.sign, expectedSign("m=test&q=1+2", new Headers(random)));
  }

  const realtime = new WhistleSigner().headers("m=user&a=userLoginCas");
  assert.ok(Math.abs(Number(realtime.timestamp) - Math.floor(Date.now() / 1000)) < 5);
});

test("微哨参数编码与图片验证码解码", () => {
  assert.equal(
    encodeWhistleParams({ q: "a b+c*~!'()", course: "中文" }),
    "q=a%20b%2Bc%2A~%21%27%28%29&course=%E4%B8%AD%E6%96%87",
  );
  assert.deepEqual([...decodeWhistleCaptcha("data:image/png;base64,YQ==")], [97]);
  assert.deepEqual([...decodeWhistleCaptcha("Y g = =")], [98]);
  assert.throws(() => decodeWhistleCaptcha("!"), /验证码图片编码无效/);
  assert.throws(() => decodeWhistleCaptcha("YQ"), /验证码图片编码无效/);
  assert.throws(() => decodeWhistleCaptcha(""), /未收到验证码图片/);
});

test("微哨账号登录加密密码并解析 skey、tgtinfo 与用户信息", async () => {
  const { requests, fetcher } = recorder([
    () => Response.json({
      errcode: 0,
      data: {
        my_info: { skey: "mock-skey", user_id: 123, name: "Test", identity: "student" },
        verify: "mock-verify",
        pword: "mock-pword",
        expires_skey: "7",
        tgtinfo: [{ name: "CASTGC", value: "ticket", domain: ".dlut.edu.cn", expires: "7200" }],
      },
    }),
  ]);
  const login = new WhistleLogin(fetcher, new WhistleSigner(), " TEST-1 ", "test device", "synthetic-test");
  const outcome = await login.start();
  assert.equal(outcome.kind, "success");
  if (outcome.kind !== "success") assert.fail("应返回登录结果");
  assert.equal(outcome.result.studentNumber, "TEST-1");
  assert.equal(outcome.result.skey, "mock-skey");
  assert.equal(outcome.result.verify, "mock-verify");
  assert.equal(outcome.result.pword, "mock-pword");
  assert.equal(outcome.result.identity, "student");
  assert.equal(outcome.result.userId, "123");
  assert.equal(outcome.result.expiresSkey, 7);
  assert.deepEqual(outcome.result.tgtinfo, [
    { name: "CASTGC", value: "ticket", domain: ".dlut.edu.cn", expires: "7200" },
  ]);

  const [{ url, init, headers }] = requests;
  assert.equal(init?.method, "GET");
  assert.equal(init?.redirect, "manual");
  assert.equal(init?.cache, "no-store");
  assert.equal(init?.body, undefined);
  assert.equal(headers.get("accept"), "application/json");
  checkHeaders(headers, url.search.slice(1));
  const fields = url.searchParams;
  for (const [key, value] of Object.entries({
    m: "user", a: "userLoginCas", school: "dlut", student_number: "TEST-1", client_id: "test device",
    device_type: "android", app_version: "3.3.12", uid: "0", platform: "android", city_id: "10",
    equipment_type: "phone", os_version: "", phone_type: "", stu_identity: "", verfiy_image_code: "",
    identity: "",
  })) {
    assert.equal(fields.get(key), value);
  }
  assert.ok(!url.search.includes("synthetic-test"));
  assert.equal(Buffer.from(fields.get("password")!, "base64").length, 128);
  assert.equal(url.pathname, new URL(whistleEndpoint).pathname);
});

test("微哨验证码沿用登录会话 Cookie，换图与错误码不会误判", async () => {
  const inline = recorder([
    () => Response.json(
      { errcode: 60061, data: { image: "data:image/png;base64,YQ==" } },
      { headers: { "set-cookie": "PHPSESSID=session-1; Path=/" } },
    ),
    () => Response.json({ status: "0", data: { skey: "mock" } }),
  ]);
  const inlineLogin = new WhistleLogin(
    inline.fetcher, new WhistleSigner(), "TEST-1", "test device", "synthetic-password",
  );
  assert.deepEqual(await inlineLogin.start(), { kind: "captcha" });
  assert.deepEqual([...inlineLogin.captcha!], [97]);
  assert.equal(inline.requests.length, 1);
  const second = await inlineLogin.submitCaptcha("1234");
  assert.equal(second.kind, "success");
  assert.equal(inline.requests.length, 2);
  assert.match(inline.requests[1].headers.get("cookie") ?? "", /PHPSESSID=session-1/);
  const firstQuery = inline.requests[0].url.searchParams;
  const retryQuery = inline.requests[1].url.searchParams;
  assert.equal(firstQuery.get("password"), retryQuery.get("password"));
  assert.equal(retryQuery.get("verfiy_image_code"), "1234");
  checkHeaders(inline.requests[1].headers, inline.requests[1].url.search.slice(1));

  const replies = [
    () => Response.json(
      { errcode: 60061, data: {} },
      { headers: { "set-cookie": "PHPSESSID=session-2; Path=/" } },
    ),
    () => Response.json({ data: { image: "Yg==" } }),
    () => Response.json({ data: { image: "YQ==" } }),
    () => Response.json({ status: 0, data: { skey: "mock" } }),
  ];
  const refreshed = recorder(replies);
  const login = new WhistleLogin(
    refreshed.fetcher, new WhistleSigner(), "TEST-1", "test device", "synthetic-password",
  );
  assert.deepEqual(await login.start(), { kind: "captcha" });
  assert.deepEqual([...login.captcha!], [98]);
  assert.deepEqual([...await login.refreshCaptcha()], [97]);
  assert.equal((await login.submitCaptcha("1234")).kind, "success");
  assert.deepEqual(refreshed.requests.map(request => request.init?.method), ["GET", "POST", "POST", "GET"]);
  for (const index of [1, 2]) {
    const request = refreshed.requests[index];
    assert.equal(request.url.href, `${whistleEndpoint}?m=user&a=checkVerifyImageCode`);
    assert.match(String(request.init?.body), /student_number=TEST-1/);
    assert.match(new Headers(request.init?.headers).get("content-type")!, /x-www-form-urlencoded; charset=UTF-8/);
    checkHeaders(request.headers, String(request.init?.body));
  }
  for (const request of refreshed.requests.slice(1)) {
    assert.match(request.headers.get("cookie") ?? "", /PHPSESSID=session-2/);
  }
  checkHeaders(refreshed.requests[3].headers, refreshed.requests[3].url.search.slice(1));

  const rejected = recorder([
    () => Response.json({ errcode: 94003, data: { image: "YQ==" } }),
  ]);
  await assert.rejects(
    new WhistleLogin(rejected.fetcher, new WhistleSigner(), "TEST-1", "device", "wrong").start(),
    /94003/,
  );
  assert.equal(rejected.requests.length, 1);

  const badImage = recorder([() => Response.json({ errcode: 60061, data: { image: "!" } })]);
  await assert.rejects(
    new WhistleLogin(badImage.fetcher, new WhistleSigner(), "TEST-1", "device", "password").start(),
    /验证码图片编码无效/,
  );
  const redirected = recorder([
    () => new Response(null, { status: 302, headers: { location: "https://example.org/" } }),
  ]);
  await assert.rejects(
    new WhistleLogin(redirected.fetcher, new WhistleSigner(), "TEST-1", "device", "password").start(),
    /HTTP 302/,
  );
});

test("微哨 skey 与 CAS 按半有效期判断，缺票或缺 skey 时不发请求", async () => {
  const start = 1_700_000_000_000;
  let now = start;
  const session = new WhistleSession(makeWhistleResult(), {
    request: unusedFetch, clock: () => now,
  });
  assert.equal(session.skeyRefreshDue, false);
  assert.equal(session.casRefreshDue, false);
  now = start + 3_600_000;
  assert.equal(session.casRefreshDue, false);
  now = start + 3_601_000;
  assert.equal(session.casRefreshDue, true);
  assert.equal(session.skeyRefreshDue, false);
  now = start + 12_600_000;
  assert.equal(session.skeyRefreshDue, true);

  const defaults = makeWhistleResult({
    expiresSkey: undefined,
    tgtinfo: [{ name: "TGC", value: "ticket" }],
  });
  let defaultNow = start;
  const defaultSession = new WhistleSession(defaults, {
    request: unusedFetch, clock: () => defaultNow,
  });
  defaultNow = start + 12_599_000;
  assert.equal(defaultSession.skeyRefreshDue, false);
  defaultNow = start + 12_600_000;
  assert.equal(defaultSession.skeyRefreshDue, true);
  defaultNow = start + 14_399_000;
  assert.equal(defaultSession.casRefreshDue, false);
  defaultNow = start + 14_400_000;
  assert.equal(defaultSession.casRefreshDue, false);
  defaultNow = start + 14_401_000;
  assert.equal(defaultSession.casRefreshDue, true);

  const missingTicket = new WhistleSession(makeWhistleResult({ tgtinfo: undefined }), {
    request: unusedFetch, clock: () => start,
  });
  assert.equal(missingTicket.casRefreshDue, true);
  const noSkey = new WhistleSession(makeWhistleResult({ skey: "" }), {
    request: unusedFetch, clock: () => start,
  });
  assert.equal(noSkey.skeyRefreshDue, false);
  assert.equal(await noSkey.ensureSkey(), false);
  assert.equal(await noSkey.ensureCas(), false);
});

test("微哨 getSkeyInfo 刷新 skey、保留旧有效期并拒绝异常响应", async () => {
  const start = 1_700_000_000_000;
  let now = start;
  const replies = [
    () => Response.json({ ret: 0, data: { skey: " new-skey ", expires_skey: "5" } }),
    () => Response.json({ ret: 0, data: { skey: "new-skey" } }),
  ];
  const { requests, fetcher } = recorder(replies);
  const session = new WhistleSession(makeWhistleResult(), { request: fetcher, clock: () => now });
  now = start + 12_600_000;
  assert.equal(await session.ensureSkey(), true);
  assert.equal(requests.length, 1);
  const [{ url, init, headers }] = requests;
  assert.equal(init?.method, "GET");
  assert.equal(init?.body, undefined);
  assert.equal(init?.redirect, "manual");
  assert.equal(init?.cache, "no-store");
  assert.equal(headers.get("cookie"), "whistlekey=old-skey");
  assert.equal(headers.get("accept"), "application/json, text/plain, */*");
  assert.equal(
    url.search.slice(1),
    "m=statistics&a=getSkeyInfo&school=dlut&device_type=android&platform=android&uid=123&city_id=10" +
      "&app_version=3.3.12&equipment_type=phone&os_version=&phone_type=&stu_identity=" +
      "&student_number=TEST-1&identity=student&verify=verify-token",
  );
  checkHeaders(headers, url.search.slice(1));
  assert.equal(session.result.skey, "new-skey");
  assert.equal(session.result.expiresSkey, 5);
  assert.equal(session.result.verify, "verify-token");
  const refreshedAt = now;
  assert.equal(session.skeySavedAt, refreshedAt);
  now = refreshedAt + 8_999_000;
  assert.equal(session.skeyRefreshDue, false);
  now = refreshedAt + 9_000_000;
  assert.equal(session.skeyRefreshDue, true);

  let keepingNow = start;
  const keeping = new WhistleSession(makeWhistleResult(), {
    request: fetcher, clock: () => keepingNow,
  });
  keepingNow = start + 12_600_000;
  const updated = await keeping.refreshSkey();
  assert.equal(updated.skey, "new-skey");
  assert.equal(updated.expiresSkey, 7);

  const failures: (() => Response)[] = [
    () => new Response(null, { status: 503 }),
    () => new Response("not json"),
    () => Response.json([]),
    () => Response.json({ ret: 1, data: { skey: "bad" } }),
    () => Response.json({ ret: 0, data: {} }),
    () => Response.json({ ret: 0, data: { skey: " " } }),
    () => Response.json({ ret: "abc", data: { skey: "new" } }),
  ];
  for (const failure of failures) {
    const result = makeWhistleResult();
    const failing = recorder([failure]);
    const candidate = new WhistleSession(result, {
      request: failing.fetcher, clock: () => start + 12_600_000, skeySavedAt: start,
    });
    assert.equal(await candidate.ensureSkey(), false);
    assert.deepEqual(candidate.result, result);
    assert.equal(candidate.skeyRefreshDue, true);
    assert.equal(failing.requests.length, 1);
  }
  const explicit = recorder([() => Response.json({ ret: 1, data: { skey: "bad" } })]);
  const explicitSession = new WhistleSession(makeWhistleResult(), {
    request: explicit.fetcher, clock: () => start + 12_600_000, skeySavedAt: start,
  });
  const before = explicitSession.result;
  await assert.rejects(explicitSession.refreshSkey(), /skey 刷新失败/);
  assert.equal(explicitSession.result, before);
});

test("微哨 checkCasService 换票更新 tgtinfo 与 pword，失败时保留旧票据", async () => {
  const start = 1_700_000_000_000;
  let now = start;
  const newTickets = [{ name: "TGC", value: "new-ticket", domain: ".dlut.edu.cn", expires: "7200" }];
  const { requests, fetcher } = recorder([
    () => Response.json({ ret: 0, data: { code: 0, tgtinfo: newTickets, pword: "new-pword" } }),
    () => Response.json({ ret: 0, data: { code: 0, tgtinfo: newTickets } }),
    () => Response.json({ ret: 0, data: { code: 0, tgtinfo: newTickets, pword: "forced-pword" } }),
  ]);
  const session = new WhistleSession(makeWhistleResult(), { request: fetcher, clock: () => now });
  now = start + 3_601_000;
  assert.equal(await session.ensureCas(), true);
  assert.equal(requests.length, 1);
  const [{ url, init, headers }] = requests;
  assert.equal(init?.method, "GET");
  assert.equal(init?.body, undefined);
  assert.equal(headers.get("cookie"), "whistlekey=old-skey");
  assert.equal(headers.get("accept"), "application/json, text/plain, */*");
  const fields = url.searchParams;
  assert.deepEqual([...fields.keys()], [
    "m", "a", "tgtinfo", "pword", "student_number", "school", "device_type", "platform", "uid",
    "city_id", "app_version", "equipment_type", "os_version", "phone_type", "stu_identity",
    "identity", "verify",
  ]);
  assert.equal(fields.get("m"), "user");
  assert.equal(fields.get("a"), "checkCasService");
  assert.equal(fields.get("tgtinfo"), JSON.stringify(makeWhistleResult().tgtinfo));
  assert.equal(fields.get("pword"), "old-pword");
  assert.equal(fields.get("student_number"), "TEST-1");
  assert.equal(fields.get("school"), "dlut");
  assert.equal(fields.get("uid"), "123");
  assert.equal(fields.get("identity"), "student");
  assert.equal(fields.get("verify"), "verify-token");
  checkHeaders(headers, url.search.slice(1));
  assert.deepEqual(session.result.tgtinfo, newTickets);
  assert.equal(session.result.pword, "new-pword");
  assert.equal(session.result.skey, "old-skey");
  const refreshedAt = now;
  assert.equal(session.tgtSavedAt, refreshedAt);
  now = refreshedAt + 3_600_000;
  assert.equal(session.casRefreshDue, false);
  now = refreshedAt + 3_601_000;
  assert.equal(session.casRefreshDue, true);

  const keeping = new WhistleSession(makeWhistleResult(), {
    request: fetcher, clock: () => start + 3_601_000, tgtSavedAt: start,
  });
  const kept = await keeping.refreshCas();
  assert.equal(kept.pword, "old-pword");

  const forcedNow = start;
  const forced = new WhistleSession(makeWhistleResult(), {
    request: fetcher, clock: () => forcedNow,
  });
  assert.equal(await forced.ensureCas(true), true);
  assert.equal(forced.result.tgtinfo?.[0].value, "new-ticket");

  const failures: (() => Response)[] = [
    () => new Response(null, { status: 503 }),
    () => new Response("not json"),
    () => Response.json([]),
    () => Response.json({ ret: 1, data: { code: 0, tgtinfo: newTickets } }),
    () => Response.json({ ret: 0, data: { code: 401, tgtinfo: newTickets } }),
    () => Response.json({ ret: 0, data: { code: 0, tgtinfo: [] } }),
    () => Response.json({ ret: 0, data: { code: 0, tgtinfo: "bad" } }),
    () => Response.json({ ret: 0 }),
    () => Response.json({ data: { code: 0, tgtinfo: newTickets } }),
  ];
  for (const failure of failures) {
    const result = makeWhistleResult();
    const failing = recorder([failure]);
    const candidate = new WhistleSession(result, {
      request: failing.fetcher, clock: () => start + 3_601_000, tgtSavedAt: start,
    });
    assert.equal(await candidate.ensureCas(), false);
    assert.deepEqual(candidate.result, result);
    assert.equal(candidate.casRefreshDue, true);
    assert.equal(failing.requests.length, 1);
  }
  for (const overrides of [{ tgtinfo: undefined }, { pword: undefined }, { pword: " " }]) {
    const missing = new WhistleSession(makeWhistleResult(overrides), {
      request: unusedFetch, clock: () => start + 3_601_000,
    });
    assert.equal(await missing.ensureCas(true), false);
    await assert.rejects(missing.refreshCas(), /缺少 CAS 换票所需的/);
  }

  const cookies = recorder([
    () => Response.json({ ret: 0, data: { skey: "new-skey" } }),
    () => Response.json({ ret: 0, data: { code: 0, tgtinfo: newTickets } }),
  ]);
  const cookieSession = new WhistleSession(makeWhistleResult(), {
    request: cookies.fetcher, clock: () => start + 12_600_000,
    skeySavedAt: start, tgtSavedAt: start,
  });
  assert.equal(await cookieSession.ensureSkey(), true);
  assert.equal(await cookieSession.ensureCas(), true);
  assert.deepEqual(cookies.requests.map(request => request.headers.get("cookie")), [
    "whistlekey=old-skey", "whistlekey=new-skey",
  ]);
});

test("tgtinfo 业务域 Cookie 写入标准 CookieJar，无域名时回落到学校域", () => {
  const now = Math.floor(Date.now() / 1000) * 1000;
  const tickets: WhistleTicket[] = [
    { name: "CASTGC", value: "v1", domain: ".dlut.edu.cn", expires: "7200" },
    { name: "PORTAL", value: "v2", domain: "portal.dlut.edu.cn" },
    { name: "FALLBACK", value: "v3" },
    { name: "", value: "bad" }, { name: "BAD", value: " " }, { name: "EMPTY" },
  ];
  const jar = buildWhistleCookieJar(tickets, now);
  const casCookieString = jar.getCookieStringSync(casLogin);
  assert.match(casCookieString, /CASTGC=v1/);
  assert.match(casCookieString, /FALLBACK=v3/);
  assert.match(jar.getCookieStringSync("https://portal.dlut.edu.cn/tp/"), /PORTAL=v2/);
  const cas = jar.getCookiesSync(casLogin).find(cookie => cookie.key === "CASTGC");
  assert.ok(cas);
  assert.equal(cas.expires instanceof Date ? cas.expires.getTime() : undefined, now + 7200_000);
});

async function sessionPath(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "dlut-whistle-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "session.json");
}

function api(file: string, fetcher: typeof fetch, options?: { clientId?: string }, clearProfile=()=>{}) {
  const session = new LocalSession(file, fetcher, clearProfile, options);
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
  return { call, session };
}

function whistleFetcher(state: {
  actions: string[];
  requests: RecordedRequest[];
  login?: () => Response;
  skey?: () => Response;
  cas?: () => Response;
  offline?: () => boolean;
}) {
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const action = url.searchParams.get("a") ?? "";
    state.actions.push(action);
    state.requests.push({ url, init, headers: new Headers(init?.headers) });
    if (url.origin + url.pathname !== whistleEndpoint) throw new Error(`unexpected request: ${url.href}`);
    if (state.offline?.()) throw new TypeError("private-error");
    if (action === "userLoginCas" && state.login) return state.login();
    if (action === "getSkeyInfo" && state.skey) return state.skey();
    if (action === "checkCasService" && state.cas) return state.cas();
    throw new Error(`unexpected action: ${action}`);
  };
  return fetcher;
}

const initialLogin = {
  errcode: 0,
  data: {
    my_info: { skey: "old-skey", user_id: 123, name: "Test", student_number: "TEST-1" },
    verify: "mock-verify",
    pword: "old-pword",
    expires_skey: "2",
    tgtinfo: [{ name: "CASTGC", value: "old-ticket", domain: ".dlut.edu.cn", expires: "7200" }],
  },
};

test("i大工登录保存微哨令牌与 CAS Cookie，到期刷新 skey 和换票，重启后恢复", async t => {
  const file = await sessionPath(t);
  const start = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const state = {
    actions: [] as string[],
    requests: [] as RecordedRequest[],
    login: () => Response.json(initialLogin),
    skey: () => Response.json({ ret: 0, data: { skey: "new-skey", expires_skey: "6" } }),
    cas: () => Response.json({
      ret: 0,
      data: {
        code: 0,
        pword: "new-pword",
        tgtinfo: [{ name: "CASTGC", value: "new-ticket", domain: ".dlut.edu.cn", expires: "7200" }],
      },
    }),
  };
  const fetcher = whistleFetcher(state);
  const a = api(file, fetcher, { clientId: "test-client" });
  assert.deepEqual(await (await a.call()).json(), { stage: "idle" });
  const loginResponse = await a.call({
    action: "credentials", username: " TEST-1 ", password: "synthetic-password", method: "whistle",
  });
  assert.equal(loginResponse.status, 200);
  assert.deepEqual(await loginResponse.json(), { stage: "saved" });
  const version = loginResponse.headers.get("X-Account-Version");
  assert.ok(version);
  assert.deepEqual(state.actions, ["userLoginCas"]);
  const fields = state.requests[0].url.searchParams;
  assert.equal(fields.get("student_number"), "TEST-1");
  assert.equal(fields.get("client_id"), "test-client");
  assert.equal(fields.get("school"), "dlut");
  checkHeaders(state.requests[0].headers, state.requests[0].url.search.slice(1));

  const written = await readFile(file, "utf8");
  assert.ok(!written.includes("synthetic-password"));
  assert.ok(!written.includes("\"password\""));
  const stored = JSON.parse(written);
  assert.equal(stored.flow.stage, "saved");
  assert.equal(stored.flow.method, "whistle");
  assert.equal(stored.flow.whistle.result.skey, "old-skey");
  assert.equal(stored.flow.whistle.result.pword, "old-pword");
  assert.ok(stored.cookies.cookies.some((cookie: { key: string; value: string }) =>
    cookie.key === "CASTGC" && cookie.value === "old-ticket"));
  const initialJar = await a.session.schoolSession();
  assert.ok(initialJar);
  assert.equal(initialJar.getCookiesSync(casLogin).find(cookie => cookie.key === "CASTGC")?.value, "old-ticket");

  const resumed = new LocalSession(file, fetcher);
  await resumed.restore();
  assert.deepEqual(resumed.status(), { stage: "saved" });
  const resumedJar = await resumed.schoolSession();
  assert.equal(resumedJar?.getCookiesSync(casLogin).find(cookie => cookie.key === "CASTGC")?.value, "old-ticket");

  t.mock.timers.tick(3_601_000);
  const refreshed = await a.call();
  assert.equal(refreshed.status, 200);
  assert.deepEqual(await refreshed.json(), { stage: "saved" });
  assert.notEqual(refreshed.headers.get("X-Account-Version"), version);
  assert.deepEqual(state.actions, ["userLoginCas", "getSkeyInfo", "checkCasService"]);
  assert.equal(state.requests[1].headers.get("cookie"), "whistlekey=old-skey");
  assert.equal(state.requests[2].headers.get("cookie"), "whistlekey=new-skey");
  const casFields = state.requests[2].url.searchParams;
  assert.equal(casFields.get("tgtinfo"), JSON.stringify(initialLogin.data.tgtinfo));
  assert.equal(casFields.get("pword"), "old-pword");
  assert.equal(casFields.get("student_number"), "TEST-1");
  checkHeaders(state.requests[1].headers, state.requests[1].url.search.slice(1));
  checkHeaders(state.requests[2].headers, state.requests[2].url.search.slice(1));
  const updated = JSON.parse(await readFile(file, "utf8"));
  assert.equal(updated.flow.whistle.result.skey, "new-skey");
  assert.equal(updated.flow.whistle.result.pword, "new-pword");
  assert.equal(updated.flow.whistle.result.tgtinfo[0].value, "new-ticket");
  assert.ok(updated.cookies.cookies.some((cookie: { key: string; value: string }) =>
    cookie.key === "CASTGC" && cookie.value === "new-ticket"));
  const updatedJar = await a.session.schoolSession();
  assert.equal(updatedJar?.getCookiesSync(casLogin).find(cookie => cookie.key === "CASTGC")?.value, "new-ticket");
});

test("业务拒绝后 restore 强制调用 checkCasService 并更换票据", async t => {
  const file = await sessionPath(t);
  const start = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let casCalls = 0;
  const state = {
    actions: [] as string[],
    requests: [] as RecordedRequest[],
    login: () => Response.json({
      errcode: 0,
      data: {
        my_info: { skey: "old-skey", user_id: 123, name: "Test", student_number: "TEST-1" },
        pword: "old-pword",
        expires_skey: "7",
        tgtinfo: [{ name: "CASTGC", value: "old-ticket", domain: ".dlut.edu.cn", expires: "7200" }],
      },
    }),
    cas: () => {
      casCalls++;
      return Response.json({
        ret: 0,
        data: {
          code: 0,
          pword: "forced-pword",
          tgtinfo: [{
            name: "CASTGC", value: `forced-${casCalls}`, domain: ".dlut.edu.cn", expires: "7200",
          }],
        },
      });
    },
  };
  const a = api(file, whistleFetcher(state));
  const loginResponse = await a.call({
    action: "credentials", username: "TEST-1", password: "synthetic-password", method: "whistle",
  });
  const version = loginResponse.headers.get("X-Account-Version");
  assert.ok(version);
  const beforeFile = await readFile(file, "utf8");
  const forced = await a.call({ action: "restore", version });
  assert.equal(forced.status, 200);
  assert.deepEqual(await forced.json(), { stage: "saved" });
  const nextVersion = forced.headers.get("X-Account-Version");
  assert.ok(nextVersion && nextVersion !== version);
  assert.equal(casCalls, 1);
  assert.deepEqual(state.actions, ["userLoginCas", "checkCasService"]);
  assert.notEqual(await readFile(file, "utf8"), beforeFile);
  const stored = JSON.parse(await readFile(file, "utf8"));
  assert.equal(stored.flow.whistle.result.tgtinfo[0].value, "forced-1");
  assert.equal(stored.flow.whistle.result.pword, "forced-pword");
  const jar = await a.session.schoolSession();
  assert.equal(jar?.getCookiesSync(casLogin).find(cookie => cookie.key === "CASTGC")?.value, "forced-1");
});

test("微哨手动验证和恢复失败只返回操作提示，保留原登录并允许重试", async t => {
  const file = await sessionPath(t);
  const logs: string[] = [];
  t.mock.method(console, "info", (line: string) => logs.push(line));
  const replies = [
    { ret: -1, errcode: 10000, data: { errcode: 10001 } },
    { ret: "private-error", data: { code: "private-code" } },
    { ret: 0, data: { tgtinfo: initialLogin.data.tgtinfo } },
  ];
  const a = api(file, whistleFetcher({
    actions: [], requests: [],
    login: () => Response.json(initialLogin),
    cas: () => Response.json(replies.shift()),
  }));
  const login = await a.call({
    action: "credentials", username: "TEST-1", password: "synthetic-password", method: "whistle",
  });
  const version = login.headers.get("X-Account-Version");
  assert.ok(version);
  const saved = await readFile(file, "utf8");
  for (const action of [{ action: "start" }, { action: "restore", version }]) {
    const response = await a.call(action);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      stage: "saved", error: "暂时无法验证登录状态，请稍后重试。",
    });
    assert.equal(response.headers.get("X-Account-Version"), version);
    assert.equal(await readFile(file, "utf8"), saved);
  }
  assert.deepEqual(await (await a.call({ action: "start" })).json(), { stage: "saved" });
  assert.doesNotMatch(logs.join(""), /private-|old-ticket|old-skey|old-pword/);
});

test("微哨 HTTP 200 顶层 10001 在换票和续期时均提示会话失效，不自动清除登录", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const expected = { stage: "saved", error: "会话失效，请重新登录", relogin: true };
  for (const automatic of [false, true]) {
    const file = await sessionPath(t);
    const actions: string[] = [];
    const clearProfile=t.mock.fn();
    const a = api(file, whistleFetcher({
      actions, requests: [],
      login: () => Response.json(initialLogin),
      cas: () => Response.json({ ret: -1, errcode: 10001, errmsg: "verify failed" }),
      skey: () => Response.json({ ret: -1, errcode: "10001" }),
    }),undefined,clearProfile);
    const login = await a.call({
      action: "credentials", username: "TEST-1", password: "synthetic-password", method: "whistle",
    });
    const saved = await readFile(file, "utf8");
    clearProfile.mock.resetCalls();
    if (automatic) t.mock.timers.tick(3_601_000);
    const failed = await a.call(automatic ? undefined : { action: "start" });
    assert.equal(failed.status, 400);
    assert.equal(clearProfile.mock.callCount(),1);
    assert.deepEqual(await failed.json(), expected);
    assert.equal(failed.headers.get("X-Account-Version"), login.headers.get("X-Account-Version"));
    assert.equal(await readFile(file, "utf8"), saved);
    assert.deepEqual(await (await a.call()).json(), expected);
    assert.deepEqual(actions, ["userLoginCas", automatic ? "getSkeyInfo" : "checkCasService"]);
    assert.deepEqual(await (await a.call("logout")).json(), { stage: "idle" });
  }
});

test("微哨无法发起验证或学校明确拒绝时提示重新登录，不能显示验证成功", async t => {
  for (const pword of [undefined, "old-pword"]) {
    const a = api(await sessionPath(t), whistleFetcher({
      actions: [], requests: [],
      login: () => Response.json({ ...initialLogin, data: { ...initialLogin.data, pword } }),
      cas: () => Response.json({ ret: 0, data: { code: 401 } }),
    }));
    const initial = await a.call({
      action: "credentials", username: "TEST-1", password: "synthetic-password", method: "whistle",
    });
    const response = await a.call({ action: "start" });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      stage: "saved", error: "无法继续验证当前账号，请重新登录。", relogin: true,
    });
    assert.equal(response.headers.get("X-Account-Version"), initial.headers.get("X-Account-Version"));
  }
});

test("微哨区分凭据错误和服务异常，不回传上游错误码或响应字段", async t => {
  const file = await sessionPath(t);
  const unavailable = "i大工登录暂时不可用，请稍后重试或改用网页登录。";
  for (const [reply, status, error] of [
    [Response.json({ errcode: 94003 }), 400, "账号或密码有误，请重新输入。"],
    [Response.json({ errcode: 123456, msg: "private-error" }), 400, unavailable],
    [Response.json({ errcode: 0, data: { my_info: {} } }), 502, unavailable],
    [new Response("private-html"), 502, unavailable],
    [new Response(null, { status: 503 }), 502, unavailable],
  ] as const) {
    const a = api(file, async () => reply);
    const response = await a.call({
      action: "credentials", username: "TEST-1", password: "synthetic-password", method: "whistle",
    });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { stage: "idle", error });
  }
});

test("微哨到期续期失败不返回内部字段", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const a = api(await sessionPath(t), whistleFetcher({
    actions: [], requests: [],
    login: () => Response.json(initialLogin),
    skey: () => Response.json({ ret: -1, errcode: "private-error" }),
  }));
  await a.call({ action: "credentials", username: "TEST-1", password: "synthetic-password", method: "whistle" });
  t.mock.timers.tick(3_601_000);
  const failed = await a.call();
  assert.deepEqual(await failed.json(), { stage: "saved", error: "暂时无法验证登录状态，请稍后重试。" });
});

test("微哨自动刷新失败保留原会话、Cookie 和版本", async t => {
  const file = await sessionPath(t);
  const start = 1_700_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let offline = false;
  const state = {
    actions: [] as string[],
    requests: [] as RecordedRequest[],
    login: () => Response.json(initialLogin),
    offline: () => offline,
  };
  const a = api(file, whistleFetcher(state), { clientId: "test-client" });
  const loginResponse = await a.call({
    action: "credentials", username: "TEST-1", password: "synthetic-password", method: "whistle",
  });
  const version = loginResponse.headers.get("X-Account-Version");
  assert.ok(version);
  const saved = await readFile(file, "utf8");
  offline = true;
  t.mock.timers.tick(3_601_000);
  const failed = await a.call();
  assert.equal(failed.status, 502);
  const body = await failed.json();
  assert.equal(body.stage, "saved");
  assert.match(body.error, /无法连接学校认证服务/);
  assert.equal(failed.headers.get("X-Account-Version"), version);
  assert.equal(await readFile(file, "utf8"), saved);
  assert.deepEqual(state.actions, ["userLoginCas", "getSkeyInfo"]);
});

test("微哨换图暂时失败后仍可在当前步骤重试", async t => {
  const replies = [
    Response.json({ errcode: 60061, data: { image: "YQ==" } }),
    new Response(null, { status: 503 }),
    Response.json({ data: { image: "iVBORw0KGgo=" } }),
  ];
  const a = api(await sessionPath(t), async () => replies.shift()!);
  await a.call({ action: "credentials", username: "TEST-1", password: "synthetic-password", method: "whistle" });
  assert.equal((await a.call("captcha")).status, 502);
  assert.deepEqual(await (await a.call()).json(), { stage: "credentials", captcha: true });
  assert.equal((await a.call("captcha")).headers.get("content-type"), "image/png");
});

test("微哨验证码可换图，错误后继续提交且成功记录不保存密码", async t => {
  const file = await sessionPath(t);
  const requests: RecordedRequest[] = [];
  let imagePosts = 0;
  const success = {
    status: "0",
    data: {
      skey: "captcha-skey",
      student_number: "TEST-1",
      pword: "captcha-pword",
      tgtinfo: [{ name: "CASTGC", value: "captcha-ticket", domain: ".dlut.edu.cn", expires: "7200" }],
    },
  };
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push({ url, init, headers: new Headers(init?.headers) });
    if (url.searchParams.get("a") === "checkVerifyImageCode") {
      assert.equal(init?.method, "POST");
      imagePosts++;
      return Response.json({ data: { image: "iVBORw0KGgo=" } });
    }
    if (url.searchParams.get("a") === "userLoginCas") {
      const code = url.searchParams.get("verfiy_image_code");
      if (!code) {
        return Response.json(
          { errcode: 60061, data: { image: "data:image/png;base64,YQ==" } },
          { headers: { "set-cookie": "PHPSESSID=captcha-session; Path=/" } },
        );
      }
      if (code === "bad") return Response.json({ errcode: 60061, data: { image: "Yg==" } });
      if (code === "1234") return Response.json(success);
    }
    throw new Error(`unexpected request: ${url.href}`);
  };
  const a = api(file, fetcher, { clientId: "test-client" });
  const initial = await a.call({
    action: "credentials", username: "TEST-1", password: "synthetic-password", method: "whistle",
  });
  assert.equal(initial.status, 200);
  assert.deepEqual(await initial.json(), { stage: "credentials", captcha: true });
  assert.deepEqual(await (await a.call()).json(), { stage: "credentials", captcha: true });
  const image = await a.call("captcha");
  assert.equal(image.status, 200);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.deepEqual([...new Uint8Array(await image.arrayBuffer())], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(imagePosts, 1);
  const wrong = await a.call({ action: "captcha", code: "bad" });
  assert.equal(wrong.status, 400);
  assert.deepEqual(await wrong.json(), {
    stage: "credentials", captcha: true, error: "验证码错误或已失效，请重新输入。",
  });
  const ok = await a.call({ action: "captcha", code: "1234" });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { stage: "saved" });
  assert.equal(imagePosts, 1);
  for (const request of requests.slice(1)) {
    assert.match(request.headers.get("cookie") ?? "", /PHPSESSID=captcha-session/);
  }
  assert.deepEqual(requests.map(request => request.url.searchParams.get("a")), [
    "userLoginCas", "checkVerifyImageCode", "userLoginCas", "userLoginCas",
  ]);
  const written = await readFile(file, "utf8");
  assert.ok(!written.includes("synthetic-password"));
  assert.ok(!written.includes("\"password\""));
  const stored = JSON.parse(written);
  assert.equal(stored.flow.whistle.result.skey, "captcha-skey");
  assert.ok(stored.cookies.cookies.some((cookie: { key: string; value: string }) =>
    cookie.key === "CASTGC" && cookie.value === "captcha-ticket"));
});
