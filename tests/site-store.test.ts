import { testDatabase } from "./postgres.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { lifetime, SiteError, SiteStore } from "../backend/runtime/lib/site/store.ts";
import { signIn } from "../frontend/src/lib/site/client.ts";

const password = "test-only-toolbox-password";
const rejected = (status: number) => (error: unknown) => error instanceof SiteError && error.status === status;

async function fixture(t: TestContext) {
  const pg = await testDatabase(t);
  const open=()=>new SiteStore(pg);
  return { open, db:open(), pg };
}

test("注册密码边界与服务端一致，空邀请码和确认不符不提交，登录不附带注册字段", async t => {
  const { db } = await fixture(t);
  const form = new FormData();
  form.set("username", " owner ");
  form.set("invite", " test ");
  const calls: unknown[] = [];
  const request: typeof fetch = async (path, init) => {
    calls.push([path, JSON.parse(String(init?.body))]);
    return Response.json({errcode:0,errmsg:"success",data:null});
  };
  for (const length of [9, 129]) {
    const value = "a".repeat(length);
    form.set("password", value);
    form.set("confirm", value);
    const error = await signIn("register", form, request);
    assert.equal(error, "密码需为 10–128 个字符。");
    await assert.rejects(db.register("owner", value, "test"), { message: error });
  }
  form.set("password", password);
  assert.equal(await signIn("register", form, request), "两次输入的密码不一致。");
  form.set("invite", " ");
  assert.equal(await signIn("register", form, request), "请输入邀请码。");
  assert.equal(calls.length, 0);
  form.set("invite", " test ");
  for (const length of [10, 128]) {
    const value = "a".repeat(length);
    form.set("password", value);
    form.set("confirm", value);
    assert.equal(await signIn("register", form, request), undefined);
    assert.deepEqual(calls.pop(), ["/api/v1/site/registrations", { username: "owner", password: value, invite: "test" }]);
  }
  form.set("password", "short");
  assert.equal(await signIn("login", form, request), undefined);
  assert.deepEqual(calls.pop(), ["/api/v1/site/session", { username: "owner", password: "short" }]);
});

test("首次邀请码只能建立一个管理员，重新签发作废旧码，重启后会话可恢复且库中无明文凭据", async t => {
  const { db, pg, open } = await fixture(t);
  const old = await db.issue(null);
  const first = await db.issue(null);
  await assert.rejects(db.register("owner", password, ""), rejected(400));
  await assert.rejects(db.register("owner", password, old), rejected(400));
  await assert.rejects(db.register("x", password, first), rejected(400));
  await assert.rejects(db.register("owner", "short", first), rejected(400));
  const token = await db.register("owner", password, first);
  const owner = (await db.user(token))!;
  assert.equal(owner.admin, true);
  assert.equal((await db.invites()).length, 0);
  const invite = await db.issue(owner.id);
  const disk = JSON.stringify(await pg.get("SELECT json_agg(u) users, (SELECT json_agg(s) FROM sessions s) sessions, (SELECT json_agg(i) FROM invites i) invites FROM users u"));
  for (const value of [password, first, token, invite]) assert.ok(!disk.includes(value));
  const restored = open();
  assert.deepEqual(await restored.user(token), owner);
  await assert.rejects(async () => await restored.issue(null), rejected(400));
  await assert.rejects(restored.register("other", password, first), rejected(400));
  assert.equal((await restored.invites())[0].state, "active");
  assert.ok(!JSON.stringify(await restored.invites()).includes(invite));
});

test("重名注册不消耗邀请码，普通用户不能签发，登录和退出按会话隔离", async t => {
  const { db } = await fixture(t);
  const adminToken = await db.register("owner", password, await db.issue(null));
  const admin = (await db.user(adminToken))!;
  const code = await db.issue(admin.id);
  await assert.rejects(db.register("OWNER", password, code), rejected(409));
  assert.equal((await db.invites())[0].state, "active");
  const userToken = await db.register("同学甲", password, code);
  const user = (await db.user(userToken))!;
  assert.equal(user.admin, false);
  assert.notEqual(admin.id, user.id);
  await assert.rejects(async () => await db.issue(user.id), rejected(403));
  assert.equal((await db.invites())[0].state, "used");
  await assert.rejects(async () => await db.revoke(String((await db.invites())[0].id)), rejected(409));
  const loginToken = await db.login("同学甲", password);
  assert.ok(loginToken !== userToken);
  await db.logout(userToken);
  assert.equal(await db.user(userToken), null);
  assert.deepEqual(await db.user(loginToken), user);
  assert.deepEqual(await db.user(adminToken), admin);
  assert.equal(await db.user(undefined), null);
  assert.equal(await db.user("unknown"), null);
});

test("两个数据库连接并发使用一张邀请码时只有一次注册成功", async t => {
  const { db, open } = await fixture(t);
  const admin = (await db.user(await db.register("owner", password, await db.issue(null))))!;
  const code = await db.issue(admin.id);
  const other = open();
  const results = await Promise.allSettled([
    db.register("甲同学", password, code),
    other.register("乙同学", password, code),
  ]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(results.filter(r => r.status === "rejected" && rejected(400)(r.reason)).length, 1);
  assert.equal((await db.invites())[0].state, "used");
});

test("撤销和到期后均不能注册，密码计算期间撤销也会拦截，登录会话按时失效", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const { db } = await fixture(t);
  const token = await db.register("owner", password, await db.issue(null));
  const admin = (await db.user(token))!;
  const revoked = await db.issue(admin.id);
  const registration = db.register("学生甲", password, revoked);
  await db.revoke(String((await db.invites())[0].id));
  await assert.rejects(registration, rejected(400));
  assert.equal((await db.invites())[0].state, "revoked");
  await assert.rejects(db.register("学生乙", password, revoked), rejected(400));
  const expired = await db.issue(admin.id);
  t.mock.timers.tick(lifetime * 1000 - 1);
  assert.deepEqual(await db.user(token), admin);
  t.mock.timers.tick(1);
  assert.equal(await db.user(token), null);
  assert.ok((await db.invites()).some(invite => invite.state === "expired"));
  await assert.rejects(db.register("学生丙", password, expired), rejected(400));
});

test("同一账号大小写变体共用登录限流，五分钟后可以恢复", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const { db } = await fixture(t);
  const admin = (await db.user(await db.register("owner", password, await db.issue(null))))!;
  for (let i = 0; i < 10; i++) {
    await assert.rejects(db.login(i % 2 ? "OWNER" : "owner", "wrong-password"), rejected(401));
  }
  await assert.rejects(db.login("owner", password), rejected(429));
  t.mock.timers.tick(5 * 60_000);
  assert.deepEqual(await db.user(await db.login("OWNER", password)), admin);
});
