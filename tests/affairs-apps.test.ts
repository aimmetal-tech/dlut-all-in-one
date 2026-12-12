import assert from "node:assert/strict";
import { test } from "node:test";
import { CookieJar } from "tough-cookie";
import { login } from "../src/lib/auth/cas.ts";
import { affairs, affairsLogin, CampusError, SchoolConnection } from "../src/lib/campus/connection.ts";
import { getAffairsApps, setAffairsFavorite } from "../src/lib/campus/affairs-apps.ts";

const url = affairs + "/#/processRun?processId=example";
const app = {
  pkid: "app-1", name: "成长活动", qxdm: "app1", hot: 5, collected: 2, yylj: url,
  tbdm: "ly-tb-xsxx", tbwjid: null,
  timeLimit: true, xskssj: "2026-11-01 00:00:00", xsjssj: "2026-12-22 00:00:00",
};

function school() {
  const state = {
    reads: 0, writes: [] as string[], favorite: false, save: true,
    authorization: { app1: "" } as Record<string, string>,
    roles: [{ LABEL: "其他", VALUE: "other-role" }, { LABEL: "学生", VALUE: "student-role" }],
  };
  const client = new SchoolConnection(new CookieJar(), affairs, affairsLogin, async (input, init) => {
    const { pathname, search } = new URL(String(input));
    if (pathname === "/auth") return Response.redirect(login + "?service=" + encodeURIComponent(affairs + "/shiro-cas"));
    if (pathname === "/cas/login") return Response.redirect(affairs + "/shiro-cas?ticket=ST-demo");
    if (pathname === "/shiro-cas") return new Response("ok");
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
