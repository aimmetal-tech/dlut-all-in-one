import assert from "node:assert/strict";
import { test } from "node:test";
import { courseQuery, invalidCreditRange, keywordLimit } from "../frontend/src/lib/campus/course-query.ts";
import { selectModules } from "../frontend/src/lib/campus/program-progress.ts";
import { loadCampus } from "../frontend/src/lib/campus/client.ts";

test("校园查询保留筛选和页码，仅主动刷新携带刷新头，错误保留状态码", async () => {
  const { signal } = new AbortController();
  const request: typeof fetch = async (url, init) => {
    assert.equal(url, "/api/v1/campus/courses?code=C100&page=2");
    assert.equal(init?.signal, signal);
    return new Headers(init?.headers).get("X-Campus-Refresh") === "1"
      ? Response.json({errcode:120001,errmsg:"请登录",data:null}, { status: 401 }) : Response.json({errcode:0,errmsg:"success",data:{page:2}});
  };
  const path = "/courses?code=C100&page=2";
  assert.deepEqual(await loadCampus(path, false, signal, request), { data: { page: 2 } });
  assert.deepEqual(await loadCampus(path, true, signal, request), { error: "请登录", status: 401, errcode:120001 });
});

test("开课表单剔除未知字段、旧页码和空值，学分和关键词边界与教务请求一致", () => {
  const params = courseQuery({
    semester: "12", level: "2", name: " ", code: " C100 ", page: "3", id: "other", minCredits: "0", maxCredits: "2.5",
  });
  assert.deepEqual(Object.fromEntries(params), { semester: "12", level: "2", code: "C100", minCredits: "0", maxCredits: "2.5" });
  assert.equal(invalidCreditRange("2", null), false);
  assert.equal(invalidCreditRange("2.5", "2.5"), false);
  assert.equal(invalidCreditRange("10", "2.5"), true);
  assert.equal(keywordLimit, 120);
});

test("培养方案按模块名或课程代码筛选，未修必修课排除选修，归入课程保留层级", () => {
  const summary = {earned:0,required:2,taking:0,passed:false};
  const missing = { name:"示例", required:true, state:"UNREPAIRED",credits:2,terms:[] };
  const modules = [{...summary,name:"通识课程",courses:[],children:[{...summary,name:"通识类核心课程",children:[],
    courses:[{...missing,code:"CS1"},{...missing,code:"CS2",required:false}]}]},
    {...summary, name:"素质课程", children:[], courses:[{...missing,code:"ART",state:"PASSED",outsidePlan:true}]}];
  const required = selectModules(modules, "missingRequired", "通识课程");
  assert.equal(required.length, 1);
  assert.deepEqual(required[0].children[0].courses.map(c => c.code), ["CS1"]);
  const byCode = selectModules(modules, "all", " cs2 ");
  assert.deepEqual(byCode[0].children[0].courses.map(c => c.code), ["CS2"]);
  assert.deepEqual(selectModules(modules, "outside", ""), [modules[1]]);
  assert.equal(modules[0].children[0].courses.length, 2);
});
