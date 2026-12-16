import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CookieJar } from "tough-cookie";
import { login, service } from "../backend/runtime/lib/auth/cas.ts";
import { createSchoolAccounts, removeLegacyCredentials } from "../backend/runtime/lib/auth/school.ts";
import { CampusError } from "../backend/runtime/lib/campus/connection.ts";
import { createDoorHandler } from "../backend/runtime/lib/doors/handler.ts";

async function temporaryStore(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "dlut-accounts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function request(method: string, path = "auth", body?: object) {
  const origin = "http://127.0.0.1:3000";
  return new Request(origin + "/api/" + path, {
    method, headers: { origin, host: "127.0.0.1:3000", "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
}

function ticket(value: string) {
  return new Response(null, { status: 302, headers: {
    location: service + "?ticket=ST-example", "set-cookie": `CASTGC=${value}; Secure; Path=/cas`,
  } });
}

test("升级只删除各用户目录中的旧凭据和临时文件，保留会话及其他文件", async t => {
  const dir = await temporaryStore(t);
  await removeLegacyCredentials(dir);
  const users = [crypto.randomUUID(), crypto.randomUUID(), "other"];
  for (const user of users) {
    const folder = join(dir, "users", user);
    await mkdir(folder, { recursive: true });
    for (const name of ["credentials.enc", "credentials.enc.12.tmp", "session.json", "other.tmp"]) {
      await writeFile(join(folder, name), "fixture");
    }
  }
  await removeLegacyCredentials(dir);
  await removeLegacyCredentials(dir);
  for (const user of users.slice(0, 2)) {
    assert.deepEqual((await readdir(join(dir, "users", user))).sort(), ["other.tmp", "session.json"]);
  }
  assert.equal((await readdir(join(dir, "users", "other"))).length, 4);
});

test("各工具箱账号独立保存、恢复和清除学校会话，不导入旧版单人档案", async t => {
  const dir = await temporaryStore(t);
  await writeFile(join(dir, "session.json"), "legacy");
  let calls = 0;
  const get = createSchoolAccounts(dir, async url =>
    String(url).startsWith(login) ? ticket("user" + ++calls) : new Response("ok"));
  const a = get(crypto.randomUUID());
  const id = crypto.randomUUID();
  const b = get(id);
  assert.equal(b, get(id));
  await a.auth(request("POST", "auth", { action: "start" }));
  assert.equal((await b.auth(request("GET"))).status, 200);
  assert.equal(await b.session.schoolSession(), null);
  await b.auth(request("POST", "auth", { action: "start" }));
  const first = await a.session.schoolSession();
  const second = await b.session.schoolSession();
  assert.equal(first?.getCookieStringSync(login), "CASTGC=user1");
  assert.equal(second?.getCookieStringSync(login), "CASTGC=user2");
  assert.notEqual(a.session.version, b.session.version);
  await a.auth(request("DELETE"));
  assert.equal(await a.session.schoolSession(), null);
  assert.equal(await b.session.schoolSession(), second);
  const resumed = createSchoolAccounts(dir, async () => assert.fail("恢复会话不需要访问学校"));
  assert.equal((await resumed(id).session.schoolSession())?.getCookieStringSync(login), "CASTGC=user2");
  assert.equal(await readFile(join(dir, "session.json"), "utf8"), "legacy");
});

test("认证队列按用户隔离，站点已退出时拒绝本次响应及排队的学校退出请求", async t => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const get = createSchoolAccounts(await temporaryStore(t), async url => {
    if (!String(url).startsWith(login)) return new Response("ok");
    started.resolve();
    await release.promise;
    return ticket("first");
  });
  const id = crypto.randomUUID();
  let active = true;
  const check = () => active ? undefined : new Response(null, { status: 401 });
  const first = get(id).auth(request("POST", "auth", { action: "start" }), false, check);
  await started.promise;
  const queued = get(id).auth(request("DELETE"), false, check);
  assert.equal((await get(crypto.randomUUID()).auth(request("GET"))).status, 200);
  active = false;
  release.resolve();
  assert.equal((await first).status, 401);
  assert.equal((await queued).status, 401);
  assert.equal((await get(id).auth(request("GET"))).status, 200);
  assert.equal(get(id).session.status().stage, "idle");
});

test("门禁读取拒绝后只允许按续期后的会话版本恢复，退出和在途换号不触发恢复", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const get = createSchoolAccounts(await temporaryStore(t), async url =>
    String(url).startsWith(login) ? ticket("test") : new Response("ok"));
  const { session, auth } = get(crypto.randomUUID());
  const loginRequest = () => auth(request("POST", "auth", { action: "start" }));
  await loginRequest();
  const before = session.version;
  t.mock.timers.tick(7_200_000);
  let change = false;
  const handle = createDoorHandler(active => session.schoolSession(active), async () => {
    if (change) await loginRequest();
    throw new CampusError("学校要求重新登录", 401);
  });
  const rejected = await handle(request("GET", "doors"));
  assert.equal(rejected.status, 401);
  assert.notEqual(session.version, before);
  assert.equal(rejected.headers.get("X-School-Recover"), session.version);
  change = true;
  const stale = await handle(request("GET", "doors"));
  assert.equal(stale.status, 401);
  assert.equal(stale.headers.has("X-School-Recover"), false);
  await auth(request("DELETE"));
  assert.equal((await handle(request("GET", "doors"))).headers.has("X-School-Recover"), false);
});

test("同一用户的门禁写入复核发起请求的站点登录，仅读取有效浏览器的状态", async () => {
  let active = true;
  let writes = 0;
  const session = new CookieJar();
  const handle = createDoorHandler(async () => session, async (_, run) => run({
    devices: [{ name: "示例", code: "A", online: true, pinned: false, canPin: true, canOpen: true }],
    async perform(_, __, check) {
      active = false;
      await check();
      writes++;
    },
    async refresh() { return []; },
  }));
  const response = await handle(request("GET", "doors"), () => true);
  const [{ id }] = (await response.json()).devices;
  const result = await handle(request("PATCH", "doors", { id, pinned: true }), () => active);
  assert.equal(result.status, 401);
  assert.equal(result.headers.has("X-School-Recover"), false);
  assert.equal(writes, 0);
  assert.equal((await handle(request("GET", "doors"), () => true)).status, 200);
});
