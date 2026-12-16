import assert from "node:assert/strict";
import { test } from "node:test";
import { CookieJar } from "tough-cookie";
import { login } from "../backend/runtime/lib/auth/cas.ts";
import { affairs, affairsLogin, CampusError, SchoolConnection } from "../backend/runtime/lib/campus/connection.ts";
import { getAffairsApps, getAffairsIcon, setAffairsFavorite } from "../backend/runtime/lib/campus/affairs-apps.ts";
import { appAccess, filterApps } from "../frontend/src/lib/campus/app-catalog.ts";
import { toggleFavorite } from "../frontend/src/lib/campus/client.ts";

const url = affairs + "/#/processRun?processId=example";
const app = {
  pkid: "app-1", name: "成长活动", qxdm: "app1", hot: 5, collected: 2, yylj: url,
  tbdm: "ly-tb-xsxx", tbwjid: null,
  timeLimit: true, xskssj: "2026-11-01 00:00:00", xsjssj: "2026-12-22 00:00:00",
};

function school() {
  const state = {
    reads: 0, writes: [] as string[], favorite: false, save: true,
    icons: 0, image: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    authorization: { app1: "" } as Record<string, string>,
    roles: [{ LABEL: "其他", VALUE: "other-role" }, { LABEL: "学生", VALUE: "student-role" }],
  };
  const client = new SchoolConnection(new CookieJar(), affairs, affairsLogin, async (input, init) => {
    const { pathname, search } = new URL(String(input));
    if (pathname === "/auth") return Response.redirect(login + "?service=" + encodeURIComponent(affairs + "/shiro-cas"));
    if (pathname === "/cas/login") return Response.redirect(affairs + "/shiro-cas?ticket=ST-demo");
    if (pathname === "/shiro-cas") return new Response("ok");
    if (pathname === "/zuul/docrepo/download/file") {
      assert.equal(search, "?attachmentId=icon%26demo");
      state.icons++;
      return new Response(state.image);
    }
    if (pathname === "/api/zhxg-fwgl/openapi/roles") return Response.json({ code: 200, data: state.roles });
    assert.equal(init?.method, "POST");
    if (pathname === "/tryLoginUserInfo") {
      assert.equal(search, "?priority=token");
      assert.equal(new Headers(init.headers).get("loginUserRoleIds"), "student-role");
      return Response.json({
        meta: { success: true, statusCode: 200 },
        data: { userId: "private-user", userType: "student", authorization: state.authorization },
      });
    }
    const body = JSON.parse(String(init.body));
    if (pathname === "/api/zhxg-fwgl/appManagement/getAllAppInfo") {
      assert.deepEqual(body, { userId: "private-user", roleCode: "stu", czd: "pc" });
      state.reads++;
      const appList = [
        { pkid: "g1", name: "学生信息", value: "xsxx", list: [app,
          { ...app, pkid: "public", name: "公告", qxdm: null, timeLimit: false, yylj: "javascript:alert(1)", tbwjid: "icon&demo" },
        ] },
        { pkid: "g2", name: "管理", list: [{ ...app, pkid: "hidden", qxdm: "admin" }] },
      ];
      const collectedAppList = state.favorite ? [{ YYID: app.pkid }] : [];
      return Response.json({ code: 200, data: { appList, collectedAppList } });
    }
    assert.match(pathname, /^\/api\/zhxg-fwgl\/CollectAppManagement\/(insert|delete)$/);
    assert.deepEqual(body, { yhid: "private-user", yyid: app.pkid });
    assert.equal(init.redirect, "manual");
    state.writes.push(pathname.split("/").at(-1)!);
    if (state.save) state.favorite = pathname.endsWith("/insert");
    return Response.json({ code: 200 });
  });
  return { client, state };
}

test("学工应用仅展示学生角色可见的项目，保留空分类、站内路由和北京时间", async () => {
  const { client } = school();
  assert.deepEqual(await getAffairsApps(client), { groups: [
    { id: "g1", name: "学生信息", apps: [
      { id: "app-1", name: "成长活动", hot: 5, favorite: false, url, icon: "/affairs-icons/xsxx/ly-tb-xsxx.png",
        window: { start: "2026-11-01T00:00:00+08:00", end: "2026-12-22T00:00:00+08:00" } },
      { id: "public", name: "公告", hot: 5, favorite: false, url: null, window: null,
        icon: affairs + "/zuul/docrepo/download/file?attachmentId=icon%26demo" },
    ] },
    { id: "g2", name: "管理", apps: [] },
  ] });
});

test("学工入口包含开始与结束时刻，按下一变更时间更新，缺失地址不生成链接", async () => {
  const { groups } = await getAffairsApps(school().client);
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
  const { groups } = await getAffairsApps(school().client);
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

test("上传图标只能按可见应用读取，复用同一图片，拒绝登录页和外部地址", async () => {
  const { client, state } = school();
  for (const invalid of ["hidden", "app-1", "https://example.org/"]) {
    await assert.rejects(getAffairsIcon(client, invalid), CampusError);
  }
  assert.equal(state.icons, 0);
  state.image = new TextEncoder().encode("<html>login</html>");
  await assert.rejects(getAffairsIcon(client, "public"), CampusError);
  state.image = new Uint8Array([255, 216, 255, 224]);
  assert.equal((await getAffairsIcon(client, "public")).type, "image/jpeg");
  assert.deepEqual((await getAffairsIcon(client, "public")).bytes, state.image);
  assert.equal(state.icons, 2);
  assert.equal((await getAffairsIcon(school().client, "public")).type, "image/png");
});

test("目录按登录连接隔离，合并并发读取，刷新时同步原站收藏", async () => {
  const { client, state } = school();
  await Promise.all([getAffairsApps(client), getAffairsApps(client)]);
  state.favorite = true;
  assert.equal((await getAffairsApps(client)).groups[0].apps[0].favorite, false);
  assert.equal(state.reads, 1);
  assert.equal((await getAffairsApps(client, true)).groups[0].apps[0].favorite, true);
  assert.equal((await getAffairsApps(school().client)).groups[0].apps[0].favorite, false);
});

test("收藏按目标状态写入，回读确认并更新缓存，重复收藏不写入", async () => {
  const { client, state } = school();
  for (const favorite of [true, true, false]) {
    const catalog = await setAffairsFavorite(client, { id: app.pkid, favorite });
    assert.equal(catalog.groups[0].apps[0].favorite, favorite);
    const reads = state.reads;
    assert.deepEqual(await getAffairsApps(client), catalog);
    assert.equal(state.reads, reads);
  }
  assert.deepEqual(state.writes, ["insert", "delete"]);
});

test("无学生角色、无权应用和参数错误均不会发出收藏请求", async () => {
  const { client, state } = school();
  state.roles.pop();
  await assert.rejects(getAffairsApps(client), CampusError);
  assert.equal(state.reads, 0);
  state.roles.push({ LABEL: "学生", VALUE: "student-role" });
  const catalog = await getAffairsApps(client);
  assert.equal(catalog.groups[0].apps[0].id, app.pkid);
  state.authorization = {};
  await assert.rejects(setAffairsFavorite(client, { id: app.pkid, favorite: true }), CampusError);
  await assert.rejects(setAffairsFavorite(client, { id: "hidden", favorite: true }), CampusError);
  await assert.rejects(setAffairsFavorite(client, { id: app.pkid, favorite: "false" }), CampusError);
  assert.deepEqual(state.writes, []);
});

test("校方返回成功但回读收藏未变时报告失败且不重试写入", async () => {
  const { client, state } = school();
  state.save = false;
  await assert.rejects(setAffairsFavorite(client, { id: app.pkid, favorite: true }), CampusError);
  assert.deepEqual(state.writes, ["insert"]);
});

test("读取目录后工具箱会话失效，不再向学校写入收藏", async () => {
  const { client, state } = school();
  await assert.rejects(setAffairsFavorite(client, { id: app.pkid, favorite: true }, async () => {
    assert.equal(state.reads, 1);
    throw new CampusError("本次登录已结束。", 401);
  }), /本次登录已结束/);
  assert.deepEqual(state.writes, []);
});
