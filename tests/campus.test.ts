import assert from "node:assert/strict";
import { test } from "node:test";
import { CookieJar } from "tough-cookie";
import { login } from "../backend/runtime/lib/auth/cas.ts";
import { affairs, affairsLogin, SchoolConnection, teaching, teachingLogin } from "../backend/runtime/lib/campus/connection.ts";
import { cachedRead } from "../backend/runtime/lib/campus/cache.ts";
import { parseCatalog, queryParameters, parseLessons, searchCourses } from "../backend/runtime/lib/campus/courses.ts";
import { courseQuery, invalidCreditRange, keywordLimit } from "../frontend/src/lib/campus/course-query.ts";
import { getProgram, parseProgram } from "../backend/runtime/lib/campus/program.ts";
import { creditProgress, selectModules } from "../frontend/src/lib/campus/program-progress.ts";
import { loadCampus } from "../frontend/src/lib/campus/client.ts";
import { getStudentProfile, peekStudentProfile } from "../backend/runtime/lib/campus/profile.ts";
import { getAffairs, parseCounters } from "../backend/runtime/lib/campus/affairs.ts";

const form = `
  <select id="semester">
    <option value="20">未来学期</option>
    <option selected value="12">当前学期</option>
  </select>
  <select id="bizTypeId"><option selected value="2">本科</option></select>
  <select id="campusAssoc"><option value="">...</option><option value="4">开发区校区</option></select>
  <select id="compulsorys"><option value="ELECTIVE">选修</option></select>`;
const departments = [{ id: 15, code: "A", nameZh: "示例学院" }];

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
  const options = parseCatalog(form, departments);
  const params = courseQuery({
    semester: "12", level: "2", name: " ", code: " C100 ", page: "3", id: "other", minCredits: "0", maxCredits: "2.5",
  });
  assert.deepEqual(Object.fromEntries(params), { semester: "12", level: "2", code: "C100", minCredits: "0", maxCredits: "2.5" });
  const { query } = queryParameters(params, options);
  assert.equal(query.get("queryPage__"), "1,20");
  assert.equal(query.get("creditsGte"), "0");
  assert.equal(query.get("creditsLte"), "2.5");
  assert.equal(invalidCreditRange("2", null), false);
  assert.equal(invalidCreditRange("2.5", "2.5"), false);
  assert.equal(invalidCreditRange("10", "2.5"), true);
  params.set("minCredits", "10");
  assert.throws(() => queryParameters(params, options), /最低学分/);
  assert.equal(keywordLimit, 120);
  queryParameters(courseQuery({ name: "课".repeat(keywordLimit) }), options);
  assert.throws(() => queryParameters(courseQuery({ name: "课".repeat(keywordLimit + 1) }), options), /关键词长度/);
});

test("使用教务默认学期，筛选项映射并限制外部输入", () => {
  const catalog = parseCatalog(form, departments);
  assert.equal(catalog.current, "12");
  const input = new URLSearchParams({ page: "2", code: "C100", campus: "4", department: "15", nature: "ELECTIVE", id: "other" });
  const { query, semester } = queryParameters(input, catalog);
  assert.equal(semester, "12");
  assert.deepEqual(Object.fromEntries(query), {
    queryPage__: "2,20", bizTypeAssoc: "2", courseCodeLike: "C100", campusAssoc: "4",
    openDepartmentAssocs: "15", compulsory: "ELECTIVE",
  });
  for (const invalid of ["semester=999", "page=-1", "campus=2", "minCredits=3&maxCredits=1"]) {
    assert.throws(() => queryParameters(new URLSearchParams(invalid), catalog));
  }
  assert.throws(() => parseCatalog("<html>login</html>", []), /查询表单/);
});

const lesson = {
  id: 1, code: "C100.01", nameZh: "示例课01", course: { code: "C100", nameZh: "示例课", credits: 3 },
  teacherAssignmentStr: "教师甲(0000),教师乙(0001)", campus: { nameZh: "开发区校区" },
  actualPeriods: 0, requiredPeriodInfo: { total: 48 },
  courseType: { nameZh: "理论" }, compulsorysStr: "选修", openDepartment: departments[0],
  scheduleText: { dateTimePlaceText: { textZh: "4~11周 周三 第五节~第六节 A101; \n另行通知" } },
};
const pagination = { currentPage: 1, rowsPerPage: 20, totalRows: 2, totalPages: 1 };

test("同一课程不同教学班独立保留，排课可结构化且保留原文，教师编号不外传", () => {
  const { offerings } = parseLessons({
    data: [lesson, { ...lesson, code: "C100.02", id: 2, scheduleText: undefined }],
    _page_: pagination,
  });
  assert.deepEqual(offerings.map(x => x.classCode), ["C100.01", "C100.02"]);
  assert.deepEqual(offerings[0].teachers, ["教师甲", "教师乙"]);
  assert.equal(offerings[0].hours, 48);
  assert.deepEqual(offerings[0].meetings, [
    { text: "4~11周 周三 第五节~第六节 A101", weeks: "4~11周", weekday: "周三", periods: "第五节~第六节", location: "A101" },
    { text: "另行通知" },
  ]);
  assert.deepEqual(offerings[1].meetings, []);
  assert.deepEqual(parseLessons({ data: [], _page_: { ...pagination, totalRows: 0, totalPages: 0 } }).offerings, []);
});

test("按登录账号的教务跳转查课，复用业务会话，不传递 CAS Cookie 或个人编号", async () => {
  const jar = new CookieJar();
  jar.setCookieSync("CASTGC=secret; Path=/cas; Secure", login);
  const callback = teaching + teachingLogin;
  let signIns = 0;
  const client = new SchoolConnection(jar, teaching, teachingLogin, async (input, init) => {
    const url = new URL(String(input));
    const cookie = new Headers(init?.headers).get("cookie");
    if (url.origin === new URL(login).origin) {
      assert.equal(cookie, "CASTGC=secret");
      signIns++;
      return Response.redirect(callback + "?ticket=ST-local");
    }
    assert.equal(url.origin, teaching);
    assert.doesNotMatch(cookie ?? "", /CASTGC/);
    if (url.href === callback) return Response.redirect(login + "?service=" + encodeURIComponent(callback));
    if (url.searchParams.has("ticket")) return new Response(null, { status: 302, headers: {
      location: "/student/login", "set-cookie": "EAMS=academic; Path=/student",
    } });
    assert.equal(cookie, "EAMS=academic");
    if (url.pathname === "/student/login") return Response.redirect(teaching + "/student/home");
    if (url.pathname === "/student/home") return new Response("首页");
    if (url.pathname.endsWith("lesson-search")) return Response.redirect(teaching + "/student/for-std/lesson-search/index/99988");
    if (url.pathname.endsWith("/99988") && !url.search) return new Response(form);
    if (url.pathname.endsWith("getAllByIsOpenCourse")) return Response.json(departments);
    assert.equal(url.pathname, "/student/for-std/lesson-search/semester/12/search/99988");
    return Response.json({ data: [lesson], _page_: pagination });
  });
  const result = await searchCourses(client, new URLSearchParams("student=12345"));
  assert.equal(result.offerings[0].courseCode, "C100");
  assert.doesNotMatch(JSON.stringify(result), /secret|99988|12345|ST-local/);
  await searchCourses(client, new URLSearchParams("page=2"));
  assert.equal(signIns, 1);
  assert.equal(jar.getCookieStringSync(teaching + "/student/home"), "");
});

function mockTeaching(read: (url: URL) => Response) {
  const callback = teaching + teachingLogin;
  return new SchoolConnection(new CookieJar(), teaching, teachingLogin, async input => {
    const url = new URL(String(input));
    if (url.href === callback) return Response.redirect(login + "?service=" + encodeURIComponent(callback));
    if (url.origin === new URL(login).origin) return Response.redirect(callback + "?ticket=ST-local");
    if (url.searchParams.has("ticket")) return new Response("首页");
    return read(url);
  });
}

test("学生信息仅返回当前教务档案姓名和学号，保留前导零且按业务连接缓存", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 });
  let reads = 0;
  const student = (name: string, code: string) => mockTeaching(url => {
    assert.equal(url.pathname, "/student/ws/student/home-page/students");
    reads++;
    return Response.json({
      person: { name, id: "internal" },
      cultivateTypeList: [{ code, grade: "2025", major: "示例专业" }],
    });
  });
  const client = student(" 示例甲 ", "00123");
  const profile = { name: "示例甲", studentNumber: "00123" };
  assert.equal(peekStudentProfile(client), undefined);
  assert.equal(reads, 0);
  assert.deepEqual(await getStudentProfile(client), profile);
  assert.deepEqual(peekStudentProfile(client), profile);
  assert.deepEqual(await getStudentProfile(client), profile);
  assert.equal(reads, 1);
  const other = student("示例乙", "00456");
  assert.equal(peekStudentProfile(other), undefined);
  assert.deepEqual(await getStudentProfile(other), { name: "示例乙", studentNumber: "00456" });
  t.mock.timers.tick(30 * 60_000 - 1);
  assert.deepEqual(peekStudentProfile(client), profile);
  t.mock.timers.tick(1);
  assert.equal(peekStudentProfile(client), undefined);
  assert.equal(reads, 2);
  assert.deepEqual(await getStudentProfile(client), profile);
  assert.equal(reads, 3);
});

test("强制刷新不会读出旧档案，刷新期间仍合并并发请求", async () => {
  let reads = 0;
  const client = mockTeaching(() => Response.json({
    person: { name: "示例" + ++reads }, cultivateTypeList: [{ code: "00123" }],
  }));
  await getStudentProfile(client);
  assert.equal(peekStudentProfile(client)?.name, "示例1");
  const refreshing = getStudentProfile(client, true);
  assert.equal(peekStudentProfile(client), undefined);
  assert.equal(getStudentProfile(client), refreshing);
  assert.equal((await refreshing).name, "示例2");
  assert.equal(peekStudentProfile(client)?.name, "示例2");
  assert.equal(reads, 2);
});

test("缺失姓名或学号时不使用内部编号冒充，不缓存不完整的档案", async () => {
  const payloads = [
    { person: { name: "示例" }, cultivateTypeList: [] },
    { person: { name: " " }, cultivateTypeList: [{ code: "00123" }] },
    { person: { name: "示例" }, cultivateTypeList: [{ id: "internal" }] },
    { person: { name: "示例" }, cultivateTypeList: [{ code: "00123" }] },
  ];
  const client = mockTeaching(() => Response.json(payloads.shift()));
  for (let i = 0; i < 3; i++) await assert.rejects(getStudentProfile(client), /姓名和学号/);
  assert.deepEqual(await getStudentProfile(client), { name: "示例", studentNumber: "00123" });
});

test("容量满时优先保留刚访问过的页，强制刷新也合并同一笔在途请求", async () => {
  const client = mockTeaching(() => assert.fail("不应发起网络请求"));
  let loads = 0;
  const read = cachedRead(1000, 2, async () => ++loads);
  assert.equal(await read(client, "a"), 1);
  assert.equal(await read(client, "b"), 2);
  assert.equal(await read(client, "a"), 1);
  assert.equal(await read(client, "c"), 3);
  assert.equal(await read(client, "a"), 1);
  assert.equal(await read(client, "b"), 4);
  assert.deepEqual(await Promise.all([read(client, "a", true), read(client, "a")]), [5, 5]);
  assert.equal(await read(client, "a"), 5);
});

test("查课按学期、筛选与分页复用，合并并发，空结果也缓存，目录与结果独立过期", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 });
  const calls = { catalog: 0, departments: 0, pages: 0 };
  const client = mockTeaching(url => {
    if (url.pathname.endsWith("lesson-search")) {
      calls.catalog++;
      return Response.redirect(teaching + "/student/for-std/lesson-search/index/99988");
    }
    if (url.pathname.endsWith("index/99988")) return new Response(form);
    if (url.pathname.endsWith("getAllByIsOpenCourse")) {
      calls.departments++;
      return Response.json(departments);
    }
    calls.pages++;
    if (url.searchParams.has("courseNameZhLike")) {
      return Response.json({ data: [], _page_: { ...pagination, totalRows: 0, totalPages: 0 } });
    }
    return Response.json({ data: [{ ...lesson, id: calls.pages }], _page_: pagination });
  });
  const search = (query = "", force = false) => searchCourses(client, new URLSearchParams(query), force);
  const [first, same] = await Promise.all([search(), search("student=other&page=1&semester=12&level=2")]);
  assert.deepEqual(same, first);
  assert.deepEqual(calls, { catalog: 1, departments: 1, pages: 1 });
  await search("page=2");
  await search("semester=20");
  assert.equal((await search("name=none")).total, 0);
  assert.equal((await search("name=%20none%20")).total, 0);
  await assert.rejects(search("page=-1"), /页码/);
  assert.deepEqual(await search(), first);
  assert.equal(calls.pages, 4);
  t.mock.timers.tick(300000);
  await search();
  assert.deepEqual(calls, { catalog: 1, departments: 1, pages: 5 });
  t.mock.timers.tick(300000);
  await search();
  assert.deepEqual(calls, { catalog: 2, departments: 2, pages: 6 });
  const refreshed = await search("", true);
  assert.equal(refreshed.offerings[0].id, 7);
  assert.deepEqual(await search(), refreshed);
  assert.deepEqual(calls, { catalog: 3, departments: 3, pages: 7 });
});

const programHtml = `<script>
    var model = {'student':{'nameZh':'private'},'requireInfo':{'credits':160},'completionSummary':{'passedCredits':12,'takingCredits':5},'moduleList':[{'nameZh':'通识课','finalResultType':{'$name':'FAILED'},'requireInfo':{'credits':60},'completionSummary':{'passedCredits':6,'takingCredits':3},'children':[],'courseList':[{'code':'C100','nameZh':'示例课','terms':[{'$name':'TERM_1'}],'credits':3,'compulsory':true,'finalResultType':{'$name':'TAKING'},'systemResultType':{'$name':'FAILED'},'score':95,'gp':4}]}]};
    const opts = {
      termMap: { TERM_1: '1-1' }
    };
    throw Error("site script");
  </script>`;
test("培养方案使用教务总学分和最终检查，不返回身份、成绩或绩点，也不执行脚本", () => {
  const plan = parseProgram(programHtml);
  assert.equal(plan.earned, 12);
  assert.equal(plan.modules[0].courses[0].state, "TAKING");
  assert.deepEqual(plan.modules[0].courses[0].terms, ["1-1"]);
  assert.equal(plan.modules[0].courses[0].required, true);
  assert.doesNotMatch(JSON.stringify(plan), /private|score|"gp"|student/);
  assert.throws(() => parseProgram(programHtml.replace("160", "alert(1)")));
  assert.throws(() => parseProgram("<title>登录</title>"), /未找到/);
});

test("培养方案不缓存解析失败，分连接复用成功结果，支持刷新和过期", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 });
  let calls = 0;
  const client = mockTeaching(() => new Response(++calls === 1 ? "<html>维护中</html>" : programHtml));
  await assert.rejects(getProgram(client), /未找到/);
  await Promise.all([getProgram(client), getProgram(client)]);
  const other = mockTeaching(() => new Response(programHtml.replace("160", "100")));
  assert.equal((await getProgram(other)).required, 100);
  t.mock.timers.tick(299999);
  assert.equal((await getProgram(client)).required, 160);
  assert.equal(calls, 2);
  t.mock.timers.tick(1);
  await getProgram(client);
  assert.equal(calls, 3);
  await getProgram(client, true);
  assert.equal(calls, 4);
});

const economics = {
  code: "100000010080", nameZh: "经济学原理*", credits: 2, compulsory: false,
  finalResultType: { $name: "PASSED" }, terms: [], score: 90, gp: 4,
};
const art = { ...economics, code: "1000307110070", nameZh: "数据时代的艺术表达", credits: 1.5 };

function programWith(outerCourseList: object[], coreCourses: object[] = [], coreName = "通识类核心课程") {
  const summary = { requireInfo: { credits: 6 }, completionSummary: { passedCredits: 4, takingCredits: 1 } };
  const group = (nameZh: string, children: object[] = [], courseList: object[] = []) => ({
    ...summary, nameZh, finalResultType: { $name: "FAILED" }, children, courseList,
  });
  const moduleList = [
    group("通识课程", [group(coreName, [], coreCourses)]),
    group("素质课程", [group("基础素质", [group("综合素质类")])]),
  ];
  return parseProgram(`var model = ${JSON.stringify({ ...summary, moduleList, outerCourseList })};`);
}

test("培养方案按模块名或课程代码筛选，未修必修课排除选修，归入课程保留层级", () => {
  const missing = { ...economics, code: "CS1", compulsory: true, finalResultType: { $name: "UNREPAIRED" } };
  const { modules } = programWith([art], [missing, { ...missing, code: "CS2", compulsory: false }]);
  const required = selectModules(modules, "missingRequired", "通识课程");
  assert.equal(required.length, 1);
  assert.deepEqual(required[0].children[0].courses.map(c => c.code), ["CS1"]);
  const byCode = selectModules(modules, "all", " cs2 ");
  assert.deepEqual(byCode[0].children[0].courses.map(c => c.code), ["CS2"]);
  assert.deepEqual(selectModules(modules, "outside", ""), [modules[1]]);
  assert.equal(modules[0].children[0].courses.length, 2);
});

test("两门计划外课程按代码归入指定层级，补计学分去重并保留教务原值", () => {
  const plan = programWith([art, economics, economics]);
  const [general, quality] = plan.modules;
  const core = general.children[0];
  const basic = quality.children[0];
  const comprehensive = basic.children[0];
  assert.deepEqual(creditProgress(plan), { earned: 7.5, percent: 100 });
  assert.deepEqual(creditProgress(general), { earned: 6, percent: 100 });
  assert.deepEqual(creditProgress({ ...general, required: 0 }), { earned: 6, percent: 0 });
  assert.deepEqual(core.courses.map(c => [c.code, c.outsidePlan]), [[economics.code, true]]);
  assert.deepEqual(comprehensive.courses.map(c => [c.code, c.outsidePlan]), [[art.code, true]]);
  assert.deepEqual([plan, general, core, quality, basic, comprehensive].map(m => m.outsideEarned),
    [3.5, 2, 2, 1.5, 1.5, 1.5]);
  assert.deepEqual([plan.earned, general.earned, general.required, general.taking, general.passed],
    [4, 4, 6, 1, false]);
  assert.doesNotMatch(JSON.stringify(plan), /"score"|"gp"/);
});

test("只归入实际出现的计划外课程，在读或不通过均不增加已完成学分", () => {
  for (const state of ["TAKING", "FAILED"]) {
    const plan = programWith([{ ...art, finalResultType: { $name: state } }]);
    const [general, quality] = plan.modules;
    assert.deepEqual(general.children[0].courses, []);
    const course = quality.children[0].children[0].courses[0];
    assert.deepEqual([course.state, course.outsidePlan], [state, true]);
    assert.equal(plan.outsideEarned, undefined);
    assert.equal(quality.outsideEarned, undefined);
  }
});

test("同名异码、教务已归入或目标模块不存在时保持原方案", () => {
  assert.deepEqual(programWith([{ ...economics, code: "OTHER" }]), programWith([]));
  assert.deepEqual(programWith([economics], [economics]), programWith([], [economics]));
  assert.deepEqual(programWith([economics], [], "通识类选修课程"), programWith([], [], "通识类选修课程"));
});

const notices = { total: 1, pageCount: 1, list: [
  { GGBT: "学工公告", SJ: "2026-12-11 10:00:00", FBSJ: "", GGNR: "<p>正文</p><script>secret()</script><img src='remote'>" },
] };
const counts = { todoCount: 1, applyCount: 2, draftCount: 0, waitReadCount: 3 };

test("智慧学工只读加载，公告按页缓存，四类统计跨页复用且单独过期", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 });
  const jar = new CookieJar();
  let logins = 0;
  const calls = { bulletins: 0, counters: 0 };
  const client = new SchoolConnection(jar, affairs, affairsLogin, async (input, init) => {
    const url = new URL(String(input));
    assert.ok(!init?.method || init.method === "GET");
    if (url.pathname === "/auth") {
      logins++;
      return Response.redirect(login + "?service=" + encodeURIComponent(affairs + "/shiro-cas"));
    }
    if (url.pathname === "/cas/login") return Response.redirect(affairs + "/shiro-cas?ticket=ST-demo");
    if (url.pathname === "/shiro-cas") return new Response("ok");
    const bulletin = url.pathname.endsWith("getTzggListByPageNum");
    if (bulletin) calls.bulletins++;
    else calls.counters++;
    return Response.json({ code: 200, data: bulletin ? notices : counts });
  });
  const read = (page: number, force = false) => getAffairs(client, new URLSearchParams({ page: String(page) }), force);
  const [data] = await Promise.all([read(1), read(1), read(2)]);
  assert.equal(logins, 1);
  assert.deepEqual(calls, { bulletins: 2, counters: 1 });
  assert.deepEqual(data.notices[0], { title: "学工公告", text: "正文", date: "2026-12-11" });
  assert.deepEqual(data.counts.map(n => n.value), [1, 2, 0, 3]);
  assert.throws(() => parseCounters({ ...counts, draftCount: NaN }));
  t.mock.timers.tick(30000);
  await read(1);
  assert.deepEqual(calls, { bulletins: 2, counters: 2 });
  t.mock.timers.tick(90000);
  await read(1);
  assert.deepEqual(calls, { bulletins: 3, counters: 3 });
  await read(1, true);
  assert.deepEqual(calls, { bulletins: 4, counters: 4 });
});

test("未授权服务和意外重定向不能接收票据", async () => {
  const calls: string[] = [];
  const client = new SchoolConnection(new CookieJar(), teaching, teachingLogin, async input => {
    calls.push(String(input));
    return Response.redirect(login + "?service=https://example.org/");
  });
  await assert.rejects(client.connect(), /认证入口/);
  assert.deepEqual(calls, [teaching + teachingLogin]);
});
