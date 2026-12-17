import assert from "node:assert/strict";
import { test } from "node:test";
import { CookieJar } from "tough-cookie";
import { login } from "../backend/runtime/lib/auth/cas.ts";
import { affairs, affairsLogin, CampusError, SchoolConnection } from "../backend/runtime/lib/campus/connection.ts";
import { createNetworkDetector } from "../backend/runtime/lib/campus/network.ts";
import { originalUrl, webVpnUrl } from "../frontend/src/lib/campus/webvpn.ts";

const vpn = "https://webvpn.dlut.edu.cn";
const entry = vpn + "/login?cas_login=true";
const callback = affairs + "/shiro-cas";
const cas = (service: string) => login + "?service=" + encodeURIComponent(service);

test("校内网络探测合并并发读取，15 秒后重新判断校外和切回校内", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let probes = 0;
  const offCampus = createNetworkDetector(async (input, init) => {
    assert.equal(String(input), affairs + "/");
    assert.equal(new Headers(init?.headers).has("cookie"), false);
    assert.equal(init?.redirect, "manual");
    probes++;
    if (probes === 2) throw new TypeError("fetch failed");
    if (probes === 3) return new Response("访客网络登录");
    return new Response('<script src="/serverconfig.js"></script>');
  });
  assert.deepEqual(await Promise.all([offCampus(), offCampus()]), [false, false]);
  t.mock.timers.tick(14_999);
  assert.equal(await offCampus(), false);
  assert.equal(probes, 1);
  t.mock.timers.tick(1);
  assert.equal(await offCampus(), true);
  t.mock.timers.tick(15_000);
  assert.equal(await offCampus(), true);
  t.mock.timers.tick(15_000);
  assert.equal(await offCampus(), false);
  assert.equal(probes, 4);
});

test("WebVPN 保留学工深层链接、查询串和锚点，识别校方的显式 80 端口", () => {
  const path = "/?next=a%2Fb#/processRun?processId=demo";
  const link = webVpnUrl(affairs + path);
  assert.equal(link, vpn + "/http/57787a7876706e323032336b657940247c0d1600fb4d9742bf58b43d95aecb24e3" + path);
  assert.equal(originalUrl(new URL(link.replace("/http/", "/http-80/"))).href, affairs + path);
  for (const site of ["http://menjin.dlut.edu.cn", "http://jxgl.dlut.edu.cn", "http://syyr.dlut.edu.cn",
    "https://portal.dlut.edu.cn", "https://ehall.dlut.edu.cn", "https://sso.dlut.edu.cn"]) {
    const target = webVpnUrl(site + path);
    assert.equal(new URL(target).origin, vpn);
    assert.equal(originalUrl(new URL(target)).href, site + path);
  }
  for (const other of [link, "/affairs-icons/default.png", "https://a.yiban.cn/", affairs + ":8090/"]) {
    assert.equal(webVpnUrl(other), other);
  }
  const unknown = new URL(vpn + "/http/unknown/path");
  assert.equal(originalUrl(unknown).href, unknown.href);
});

test("网关与学工分别通过 CAS 取票，单点登录 Cookie 不跨站，业务请求只带网关会话", async () => {
  const session = new CookieJar();
  session.setCookieSync("CASTGC=demo; Secure; Path=/cas", login);
  const services: string[] = [];
  let writes = 0;
  const client = new SchoolConnection(session, affairs, affairsLogin, async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    assert.equal(init?.redirect, "manual");
    if (url.origin + url.pathname === login) {
      assert.equal(headers.get("cookie"), "CASTGC=demo");
      const service = url.searchParams.get("service")!;
      services.push(service);
      if (service === entry) return Response.redirect(entry + "&ticket=ST-vpn");
      assert.equal(service, callback);
      return Response.redirect(callback + "?ticket=ST-app");
    }
    assert.equal(url.origin, vpn);
    assert.doesNotMatch(headers.get("cookie") ?? "", /CASTGC/);
    if (url.href === entry) return Response.redirect(webVpnUrl(cas(entry)));
    if (url.href === entry + "&ticket=ST-vpn") {
      return new Response(null, { status: 302, headers: {
        location: "/wengine-vpn-token-login", "set-cookie": "VPN_ID=sample; Path=/; Secure",
      } });
    }
    assert.equal(headers.get("cookie"), "VPN_ID=sample");
    const business = originalUrl(url);
    if (business.href === affairs + affairsLogin) return Response.redirect(webVpnUrl(cas(callback)));
    if (business.href === callback + "?ticket=ST-app") return Response.redirect(webVpnUrl(affairs + "/"));
    if (business.pathname === "/") return new Response("ok");
    if (business.pathname === "/api/list") return Response.json({ code: 200 });
    assert.equal(business.pathname, "/api/zhxg-fwgl/CollectAppManagement/insert");
    assert.equal(init?.method, "POST");
    assert.equal(headers.get("origin"), vpn);
    assert.equal(headers.get("referer"), webVpnUrl(affairs + "/"));
    writes++;
    return Response.redirect(vpn + "/login");
  }, true);
  const { url } = await client.get("/api/list?q=demo", true);
  assert.equal(url.href, affairs + "/api/list?q=demo");
  await assert.rejects(client.postAffairs({ path: "CollectAppManagement/insert", body: {} }), CampusError);
  assert.equal(writes, 1);
  assert.deepEqual(services, [entry, callback]);
  assert.equal(session.getCookieStringSync(vpn), "");
});

test("网关认证拒绝非预期 service，停止后续跳转", async () => {
  let requests = 0;
  const client = new SchoolConnection(new CookieJar(), affairs, affairsLogin, async () => {
    requests++;
    return Response.redirect(webVpnUrl(cas("https://example.org/login")));
  }, true);
  await assert.rejects(client.connect(), CampusError);
  assert.equal(requests, 1);
});

test("WebVPN 日常服务代理放行 /rcgl/api、/xglckz/api 与 /xglckz/bpm，重写 Referer 并保留内层结果", async () => {
  const session = new CookieJar();
  session.setCookieSync("CASTGC=demo; Secure; Path=/cas", login);
  const seen: { path: string; method: string; referer: string | null; gw: string | null; jsbh: string | null; uid: string | null }[] = [];
  const client = new SchoolConnection(session, affairs, affairsLogin, async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (url.origin + url.pathname === login) {
      const service = url.searchParams.get("service")!;
      return Response.redirect(service === entry ? entry + "&ticket=ST-vpn" : callback + "?ticket=ST-app");
    }
    if (url.href === entry) return Response.redirect(webVpnUrl(cas(entry)));
    if (url.href === entry + "&ticket=ST-vpn") {
      return new Response(null, { status: 302, headers: { location: "/wengine-vpn-token-login", "set-cookie": "VPN_ID=s; Path=/; Secure" } });
    }
    const business = originalUrl(url);
    if (business.href === affairs + affairsLogin) return Response.redirect(webVpnUrl(cas(callback)));
    if (business.href === callback + "?ticket=ST-app") return Response.redirect(webVpnUrl(affairs + "/"));
    if (business.pathname === "/") return new Response("ok");
    seen.push({
      path: business.pathname + business.search,
      method: init?.method ?? "GET",
      referer: headers.get("referer"),
      gw: headers.get("gatewayappid"),
      jsbh: headers.get("jsbh"),
      uid: headers.get("loginuserid"),
    });
    if (business.pathname === "/rcgl/api/sm-daily-mgr/dllgdx/jjrdjxx/saveDjxx") {
      return Response.json({ code: 200, data: 1, message: "ok" });
    }
    if (business.pathname === "/xglckz/bpm/rest/processes/tasks/form/json") {
      return Response.json({ data: { currentNodeId: "T10001" }, meta: { statusCode: 200, success: true, message: "" } });
    }
    return Response.json({ code: 200, data: { list: [] } });
  }, true);

  assert.equal(
    await client.requestAffairs("POST", "/rcgl/api/sm-daily-mgr/dllgdx/jjrdjxx/saveDjxx?csrfTimestamp=1&csrfToken=abc", { fbxxid: "1" }, { jsbh: "student" }),
    1,
  );
  assert.deepEqual(
    await client.requestAffairs("GET", "/xglckz/bpm/rest/processes/tasks/form/json?processId=p1", undefined, { loginUserId: "20240001", loginUserOrgId: "-1" }),
    { currentNodeId: "T10001" },
  );
  await assert.rejects(client.requestAffairs("GET", "/other/secret"), CampusError);
  await assert.rejects(client.requestAffairs("GET", "https://evil.example/api/x"), CampusError);
  assert.equal(seen.length, 2);
  assert.equal(seen[0].referer, webVpnUrl(affairs + "/rcgl/"));
  assert.equal(seen[0].gw, "ly-sm");
  assert.equal(seen[0].jsbh, "student");
  assert.equal(seen[1].referer, webVpnUrl(affairs + "/xglckz/"));
  assert.equal(seen[1].uid, "20240001");
});
