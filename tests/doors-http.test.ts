import assert from "node:assert/strict";
import { test } from "node:test";
import { CookieJar } from "tough-cookie";
import { login } from "../backend/runtime/lib/auth/cas.ts";
import { accessEntry, accessOrigin } from "../backend/runtime/lib/campus/connection.ts";
import { originalUrl, webVpnLogin, webVpnOrigin, webVpnUrl } from "../frontend/src/lib/campus/webvpn.ts";
import { createDoorHandler } from "../backend/runtime/lib/doors/handler.ts";
import { createDoorClient } from "../backend/runtime/lib/doors/platform.ts";

// 本文件只使用注入的模拟传输，不加载 .env.local 或真实账号。
const local = "http://127.0.0.1:3000";
const entry = accessOrigin + accessEntry;
const one = { deviceName: "模拟一", deviceCode: "fixture-1", _isTop: true, attr: { onLine: "10" } };
const two = { deviceName: "模拟二", deviceCode: "fixture-2", _isTop: null, attr: { onLine: "00" } };
const reply = (data: unknown) => Response.json({ success: true, data });

function mockDoors() {
  let session = new CookieJar();
  session.setCookieSync("CAS=fixture; Path=/cas; Secure", login);
  const writes: { path: string; body: URLSearchParams }[] = [];
  const pages: number[] = [];
  const state = {
    logins: 0,
    info: 0,
    rows: [{ ...one }, { ...two }] as Array<typeof one | typeof two>,
    onRead: () => {},
    onWrite: () => reply(null),
  };
  const client = createDoorClient(async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    assert.equal(init?.redirect, "manual");
    assert.equal(init?.cache, "no-store");
    if (url.origin === new URL(login).origin) {
      assert.equal(headers.get("cookie"), "CAS=fixture");
      assert.equal(url.searchParams.get("service"), entry);
      state.logins++;
      return Response.redirect(entry + "?ticket=ST-fixture");
    }
    assert.equal(url.origin, accessOrigin);
    assert.doesNotMatch(headers.get("cookie") ?? "", /CAS=fixture/);
    if (url.href === entry) return Response.redirect(login + "?service=" + encodeURIComponent(entry));
    if (url.searchParams.has("ticket")) {
      return new Response("模拟首页", { headers: { "Set-Cookie": "shfb-token=test-session; Path=/; HttpOnly" } });
    }
    assert.equal(init?.method, "POST");
    assert.ok(headers.has("Auth-Sign") && headers.has("Auth-Timestamp"));
    assert.equal(headers.get("Referer"), entry);
    assert.equal(headers.get("Origin"), accessOrigin);
    const body = new URLSearchParams(String(init?.body));
    assert.equal(body.get("token"), "test-session");
    if (url.pathname.endsWith("/user/info")) {
      state.info++;
      return reply({ userId: "fixture-account" });
    }
    assert.match(headers.get("cookie") ?? "", /SET_UID=fixture-account/);
    if (url.pathname.endsWith("/listWithRoomNew")) {
      const page = Number(body.get("currentPage"));
      pages.push(page);
      assert.equal(JSON.parse(body.get("conditions")!).personId, "fixture-account");
      state.onRead();
      return reply({
        pageInfo: { totalRecord: state.rows.length, currentPage: page },
        pageData: state.rows.slice(page - 1, page),
      });
    }
    writes.push({ path: url.pathname, body });
    return state.onWrite();
  });
  const handle = createDoorHandler(async () => session, client);
  const request = (method = "GET", data?: object) => handle(new Request(local + "/api/doors", {
    method, headers: { origin: local, host: "127.0.0.1:3000", "Content-Type": "application/json" },
    body: data && JSON.stringify(data),
  }));
  const list = async () => {
    const res = await request();
    assert.equal(res.status, 200);
    return (await res.json()).devices;
  };
  return { state, request, list, writes, pages, changeSession() { session = new CookieJar(); } };
}

test("直连按本人身份分页查设备、复用业务会话，开门前重新核对并仅提交一次", async () => {
  const { state, request, list, writes, pages } = mockDoors();
  const rows = await list();
  assert.deepEqual(rows.map((d: { online: boolean; pinned: boolean }) => [d.online, d.pinned]), [[true, true], [false, false]]);
  assert.doesNotMatch(JSON.stringify(rows), /fixture-|test-session|deviceCode/);
  assert.equal((await request("POST", { id: rows[1].id, confirm: true })).status, 409);
  const submit = () => request("POST", { id: rows[0].id, confirm: true });
  assert.equal((await submit()).status, 200);
  assert.equal((await submit()).status, 409);
  assert.equal(state.logins, 1);
  assert.equal(state.info, 1);
  assert.deepEqual(pages, [1, 2, 1, 2]);
  assert.equal(writes.length, 1);
  assert.ok(writes[0].path.endsWith("/sendRoomBatch"));
  assert.equal(writes[0].body.get("deviceCode"), one.deviceCode);
  assert.equal(JSON.parse(writes[0].body.get("conditions")!).personId, "fixture-account");
});

test("直连置顶和取消置顶后从校方结果回读，不在本地修改标志", async () => {
  const { state, request, list, writes } = mockDoors();
  let [device] = await list();
  for (const pinned of [false, true]) {
    state.onWrite = () => { state.rows[0]._isTop = pinned; return reply(null); };
    const res = await request("PATCH", { id: device.id, pinned });
    assert.equal(res.status, 200);
    [device] = (await res.json()).devices;
    assert.equal(device.pinned, pinned);
  }
  assert.deepEqual(writes.map(w => w.path.split("/").at(-1)), ["cancelTop", "top"]);
  assert.ok(writes.every(w => w.body.get("deviceCode") === one.deviceCode));
});

test("校外门禁列表由当前网关会话读取，业务令牌不返回浏览器，切回校内后直连", async () => {
  const session = new CookieJar();
  let offCampus = true;
  const reads: string[] = [];
  const client = createDoorClient(async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const cas = (service: string) => login + "?service=" + encodeURIComponent(service);
    if (url.href === cas(webVpnLogin)) return Response.redirect(webVpnLogin + "&ticket=ST-vpn");
    if (url.href === cas(entry)) return Response.redirect(entry + "?ticket=ST-app");
    if (url.href === webVpnLogin) return Response.redirect(webVpnUrl(cas(webVpnLogin)));
    if (url.href === webVpnLogin + "&ticket=ST-vpn") {
      return new Response(null, { status: 302, headers: {
        location: "/wengine-vpn-token-login", "set-cookie": "VPN=fixture; Path=/; Secure",
      } });
    }
    assert.equal(url.origin, offCampus ? webVpnOrigin : accessOrigin);
    if (offCampus) assert.equal(headers.get("cookie"), "VPN=fixture");
    if (url.pathname === "/wengine-vpn/cookie") {
      assert.equal(url.searchParams.get("host"), "menjin.dlut.edu.cn");
      assert.equal(url.searchParams.get("method"), "get");
      assert.equal(url.searchParams.get("path"), accessEntry);
      return new Response("other=value; shfb-token=test-vpn; ignored=example");
    }
    const original = originalUrl(url);
    if (original.href === entry) return Response.redirect(offCampus ? webVpnUrl(cas(entry)) : cas(entry));
    if (original.searchParams.has("ticket")) return new Response("首页", {
      headers: offCampus ? {} : { "set-cookie": "shfb-token=test-lan; Path=/" },
    });
    assert.equal(new URLSearchParams(String(init?.body)).get("token"), offCampus ? "test-vpn" : "test-lan");
    if (original.pathname === "/urmp/user/info") return reply({ userId: "demo" });
    assert.equal(original.pathname, "/cser/medium/device/listWithRoomNew");
    reads.push(url.origin);
    return reply({ pageData: [one], pageInfo: { totalRecord: 1, currentPage: 1 } });
  }, async () => offCampus);
  const handle = createDoorHandler(async () => session, client);
  for (offCampus of [true, false]) {
    const response = await handle(new Request(local + "/api/doors", { headers: { origin: local, host: "127.0.0.1:3000" } }));
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /test-vpn|test-lan|fixture/);
  }
  assert.deepEqual(reads, [webVpnOrigin, accessOrigin]);
});

test("实发前会话变化、离线、重复设备都停止，不向平台写入", async () => {
  for (const reason of ["session", "offline", "duplicate"]) {
    const app = mockDoors();
    const [row] = await app.list();
    if (reason === "session") app.state.onRead = app.changeSession;
    if (reason === "offline") app.state.rows[0] = { ...one, attr: { onLine: "00" } };
    if (reason === "duplicate") app.state.rows[1] = { ...one };
    const res = await app.request("POST", { id: row.id, confirm: true });
    assert.equal(res.status, reason === "session" ? 401 : 409);
    assert.equal(app.writes.length, 0);
  }
});

test("写入重定向、过期、业务失败与超时均不重试，不透传私有字段", async () => {
  const cases = [
    () => Response.redirect("https://example.org/"),
    () => Response.json({ success: false, code: 241000 }),
    () => Response.json({ success: false, msg: "fixture-private" }),
    () => { throw new Error("fixture-private"); },
  ];
  for (const onWrite of cases) {
    const { state, request, list, writes } = mockDoors();
    const [row] = await list();
    state.onWrite = onWrite;
    const res = await request("POST", { id: row.id, confirm: true });
    assert.ok(!res.ok);
    assert.doesNotMatch(await res.text(), /fixture-private|已受理/);
    assert.equal(writes.length, 1);
    assert.equal(state.logins, 1);
  }
});
