import assert from "node:assert/strict";
import { test } from "node:test";
import { signIn } from "../frontend/src/lib/site/client.ts";

const password = "test-only-toolbox-password";

test("注册密码边界与服务端一致，空邀请码和确认不符不提交，登录不附带注册字段", async () => {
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
