import assert from "node:assert/strict";
import { test } from "node:test";
import { appAccess, filterApps } from "../frontend/src/lib/campus/app-catalog.ts";
import { toggleFavorite } from "../frontend/src/lib/campus/client.ts";

const url = "http://dutxg.dlut.edu.cn/#/processRun?processId=example";
const app = { id: "app-1", name: "成长活动", url, hot: 5, favorite: false, icon:"/affairs-icons/xsxx/ly-tb-xsxx.png",
  window: {start:"2026-11-01T00:00:00+08:00",end:"2026-12-22T00:00:00+08:00"} };
const groups = [{id:"g1",name:"学生信息",apps:[app,{...app,id:"public",name:"公告",url:null,window:null}]},
  {id:"g2",name:"管理",apps:[]}];

test("学工入口包含开始与结束时刻，按下一变更时间更新，缺失地址不生成链接", async () => {
  const [app, missing] = groups[0].apps;
  const start = Date.parse("2026-10-31T16:00:00Z");
  const end = Date.parse("2026-12-21T16:00:00Z");
  assert.deepEqual(appAccess(app, start - 1), { state: "early", url: null, next: start });
  for (const now of [start, end]) assert.deepEqual(appAccess(app, now), { state: "open", url, next: end + 1 });
  assert.deepEqual(appAccess(app, end + 1), { state: "late", url: null, next: null });
  assert.equal(appAccess(missing, start).url, null);
  assert.equal(appAccess({ ...app, window: null }, end + 1).url, url);
});

test("收藏筛选使用回读目录，全局计数不受分类和关键词影响，拒绝写入时不重试", async () => {
  const app = groups[0].apps[0];
  const saved = { ...app, favorite: true };
  const directory = { groups: [{ ...groups[0], apps: [saved, groups[0].apps[1]] }, groups[1]] };
  assert.deepEqual(await toggleFavorite(app, async (path, init) => {
    assert.equal(path, "/api/v1/campus/affairs-apps/"+app.id);
    assert.equal(init?.method, "PATCH");
    assert.deepEqual(JSON.parse(String(init?.body)), { favorite: true });
    return Response.json({errcode:0,errmsg:"success",data:directory});
  }), directory);
  assert.deepEqual(filterApps(directory.groups, "favorites", "g1", " 成长 "), {
    total: 2, favorites: 1, visible: [{ ...groups[0], apps: [saved] }],
  });
  assert.deepEqual(filterApps(directory.groups, "all", "g2", ""), { total: 2, favorites: 1, visible: [] });
  let writes = 0;
  const result = await toggleFavorite(saved, async () => {
    writes++;
    return Response.json({errcode:120001,errmsg:"请登录",data:null}, { status: 401, headers: { "X-School-Recover": "missing" } });
  });
  assert.deepEqual(result, { error: "请登录" });
  assert.equal(writes, 1);
});
