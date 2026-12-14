import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleSite, siteAccess } from "../src/lib/site/http.ts";
import { SiteStore } from "../src/lib/site/store.ts";
import { safeReturnPath } from "../src/lib/site/navigation.ts";

const host = "127.0.0.1:3000";
const password = "test-password";
function request(method: string, body?: object, cookie = "", origin = "http://" + host) {
  return new Request("http://" + host + "/api/site", {
    method, headers: { host, origin, cookie, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
}

test("工具箱注册仅接受同源邀请，管理员可发码，普通用户不能越权，退出后旧会话失效", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dlut-http-"));
  const db = new SiteStore(dir);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const call = (action: string, req: Request) => handleSite(req, action, db);
  const owner = { username: "owner", password };
  const invite = db.issue(null);
  const guest = siteAccess(request("GET"), db);
  assert.ok(guest instanceof Response);
  assert.equal(guest.status, 401);
  assert.equal(guest.headers.get("X-Site-Session"), "expired");
  assert.equal((await call("register", request("POST", owner))).status, 400);
  assert.equal((await call("register", request("POST", { ...owner, invite }, "", "http://other.example"))).status, 403);
  const created = await call("register", request("POST", { ...owner, invite }));
  assert.equal(created.status, 201);
  const header = created.headers.get("set-cookie")!;
  assert.match(header, /HttpOnly/);
  assert.match(header, /SameSite=Lax/);
  assert.match(created.headers.get("cache-control")!, /no-store/);
  const cookie = header.split(";")[0];
  const otherPort = new Request("http://127.0.0.1:3001/api/site/session", {
    headers: { host: "127.0.0.1:3001", origin: "http://127.0.0.1:3001", cookie },
  });
  assert.equal((await call("session", otherPort)).status, 401);
  assert.deepEqual(await created.json(), { ok: true });
  const issue = await call("invites", request("POST", {}, cookie));
  const { code, invites } = await issue.json();
  assert.ok(code && invites[0].state === "active");
  assert.equal((await call("invites", request("GET", undefined, cookie))).status, 200);
  const register = { username: "member", password, invite: code, admin: true };
  const member = await call("register", request("POST", register));
  assert.equal(member.status, 201);
  const memberCookie = member.headers.get("set-cookie")!.split(";")[0];
  for (const method of ["GET", "POST", "DELETE"]) {
    assert.equal((await call("invites", request(method, undefined, memberCookie))).status, 403);
  }
  const access = siteAccess(request("GET", undefined, memberCookie), db);
  assert.ok(!(access instanceof Response) && !access.user.admin && access.active());
  const stale = request("DELETE", undefined, cookie);
  stale.headers.set("X-Site-User", access.user.id);
  assert.equal((await call("session", stale)).status, 401);
  const logout = await call("session", request("DELETE", undefined, memberCookie));
  assert.match(logout.headers.get("set-cookie")!, /Max-Age=0/);
  assert.equal(access.active(), false);
  assert.equal((await call("session", request("GET", undefined, memberCookie))).status, 401);
  assert.equal((await call("session", request("GET", undefined, cookie))).status, 200);
  assert.equal((await call("login", request("POST", { ...owner, password: "invalid" }))).status, 401);
  assert.equal((await call("login", request("POST", owner))).status, 200);
});

test("返回地址只允许面板内部页面，保留筛选和通知详情", () => {
  for (const path of ["/?q=考试", "/courses?page=2", "/notices/campus/9923", "/notices/ss-grad-files/26831?source=software",
    "/account", "/agent", "/login?back=/doors"]) {
    assert.equal(safeReturnPath(path), path);
  }
  for (const bad of [null, "https://example.org", "//example.org", "/api/doors", "/sign-in", "/\\evil.com", "/notices/unknown/42"]) {
    assert.equal(safeReturnPath(bad), "/");
  }
});
