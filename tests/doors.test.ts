import assert from "node:assert/strict";
import { test } from "node:test";
import { CookieJar } from "tough-cookie";
import { createDoorHandler } from "../backend/runtime/lib/doors/handler.ts";
import type { AccessRow, DoorAction, DoorPanel } from "../backend/runtime/lib/doors/platform.ts";
import type { DoorDevice } from "../frontend/src/lib/doors/types.ts";

const local = "http://127.0.0.1:3000";
const fixture: AccessRow = {
  name: "测试设备", code: "mock-local-only", online: true, pinned: false, canOpen: true, canPin: true,
};

function setup() {
  let session: CookieJar | null = new CookieJar();
  const actions: DoorAction[] = [];
  const panel: DoorPanel = {
    devices: [{ ...fixture }],
    async perform(device, action, check) {
      await check();
      actions.push(action);
      if (action.type === "pin") device.pinned = action.pinned;
    },
    async refresh() { return this.devices; },
  };
  let visits = 0;
  const handle = createDoorHandler(async () => session, async (_, run) => {
    visits++;
    return run(panel);
  });
  const call = (method = "GET", body?: object, origin = local) => handle(new Request(local + "/api/doors", {
    method,
    headers: { origin, host: "127.0.0.1:3000", "content-type": "application/json" },
    body: body && JSON.stringify(body),
  }));
  const list = async (): Promise<DoorDevice[]> => {
    const response = await call();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    return (await response.json()).devices;
  };
  return { actions, panel, call, list, visits: () => visits, switchTo: (next: CookieJar | null) => { session = next; } };
}

test("门禁列表按当前会话读取校方置顶，返回临时引用，不泄露设备代码", async () => {
  const app = setup();
  app.panel.devices.push({ ...fixture, name: "测试设备二", code: "test-2", pinned: true });
  const [a, b] = await Promise.all([app.list(), app.list()]);
  assert.deepEqual(a, b);
  assert.equal(app.visits(), 1);
  assert.deepEqual(a.map(item => item.pinned), [false, true]);
  assert.notEqual(a[0].id, a[1].id);
  assert.doesNotMatch(JSON.stringify(a), /mock-local-only|test-2|"code"/);
  const [fresh] = await app.list();
  assert.notEqual(fresh.id, a[0].id);
  assert.equal((await app.call("POST", { id: a[0].id, confirm: true })).status, 409);
  assert.deepEqual(app.actions, []);
});

test("未登录、跨站、无确认、伪造引用和直接指定设备均不能操作", async () => {
  const app = setup();
  const [{ id }] = await app.list();
  const confirmed = { id, confirm: true };
  assert.equal((await app.call("POST", confirmed, "https://example.org")).status, 403);
  assert.equal((await app.call("POST", { id, confirm: false })).status, 400);
  assert.equal((await app.call("POST", { ...confirmed, deviceCode: "other" })).status, 400);
  assert.equal((await app.call("PATCH", { id, pinned: "true" })).status, 400);
  assert.equal((await app.call("POST", { id: fixture.code, confirm: true })).status, 409);
  app.switchTo(new CookieJar());
  assert.equal((await app.call("POST", confirmed)).status, 409);
  app.switchTo(null);
  assert.equal((await app.call()).status, 401);
  assert.equal((await app.call("POST", confirmed)).status, 401);
  assert.equal(app.visits(), 1);
  assert.deepEqual(app.actions, []);
});

test("权限撤销、名称变化、离线和过期时不操作", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  for (const next of [[], [{ ...fixture, code: "other" }], [{ ...fixture, name: "已更名" }],
    [{ ...fixture, online: false }], [{ ...fixture, canOpen: false }], [fixture, fixture]]) {
    const app = setup();
    const [{ id }] = await app.list();
    app.panel.devices = next;
    assert.equal((await app.call("POST", { id, confirm: true })).status, 409);
    assert.deepEqual(app.actions, []);
  }
  const app = setup();
  const [{ id }] = await app.list();
  t.mock.timers.tick(300_000);
  assert.equal((await app.call("POST", { id, confirm: true })).status, 409);
  assert.equal(app.visits(), 1);
});

test("模拟确认只消费一次引用，设备复核期间切换会话也不能继续", async () => {
  const app = setup();
  const [{ id }] = await app.list();
  const open = () => app.call("POST", { id, confirm: true });
  const responses = await Promise.all([open(), open()]);
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  assert.equal((await open()).status, 409);
  assert.deepEqual(app.actions, [{ type: "open" }]);
  const [fresh] = await app.list();
  app.panel.perform = async (_, __, check) => {
    app.switchTo(null);
    await check();
    assert.fail("不能在退出后执行");
  };
  assert.equal((await app.call("POST", { id: fresh.id, confirm: true })).status, 401);
});

test("校方置顶和取消置顶必须重新确认并返回最新列表，已满足目标不反向切换", async () => {
  const { call, actions, panel, list } = setup();
  const [first] = await list();
  const result = await call("PATCH", { id: first.id, pinned: true });
  assert.equal(result.status, 200);
  const [pinned] = (await result.json()).devices;
  assert.equal(pinned.pinned, true);
  const unpin = await call("PATCH", { id: pinned.id, pinned: false });
  const [last] = (await unpin.json()).devices;
  assert.equal(last.pinned, false);
  assert.deepEqual(actions, [{ type: "pin", pinned: true }, { type: "pin", pinned: false }]);
  panel.devices[0].pinned = true;
  assert.equal((await call("PATCH", { id: last.id, pinned: true })).status, 200);
  assert.equal(actions.length, 2);
  const [another] = await list();
  panel.refresh = async () => [{ ...fixture, pinned: true }];
  assert.equal((await call("PATCH", { id: another.id, pinned: false })).status, 409);
});

test("操作超时不重试，不泄露异常或显示假成功", async () => {
  const { panel, list, call } = setup();
  let attempts = 0;
  panel.perform = async () => { attempts++; throw new Error("private-url"); };
  const [{ id }] = await list();
  const result = await call("POST", { id, confirm: true });
  assert.equal(result.status, 502);
  assert.doesNotMatch(await result.text(), /private-url|已受理/);
  assert.equal((await call("POST", { id, confirm: true })).status, 409);
  assert.equal(attempts, 1);
});
