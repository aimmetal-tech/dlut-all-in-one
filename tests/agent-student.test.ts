import { testDatabase } from "./postgres.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Assistant } from "../backend/runtime/lib/agent/assistant.ts";
import { academicCalendar } from "../backend/runtime/lib/agent/calendar.ts";
import type { AnswerEvent } from "../frontend/src/lib/agent/chat.ts";
import { buildHarness } from "../backend/runtime/lib/agent/harness.ts";
import { studentContext } from "../backend/runtime/lib/agent/student.ts";
import type { Timetable } from "../frontend/src/lib/campus/types.ts";

const now = new Date("2026-12-13T16:01:00Z");
const ask = (question: string, prior?: string) => buildHarness({
  question, history: prior ? [{ question: prior, references: [] }] : [],
}, academicCalendar(now), now);
const profile = { name: "示例甲", studentNumber: "2023123456" };
const course = { name: "离散数学", code: "CS1", classCode: "private", teachers: ["示例教师"], credits: 3,
  published: true, needsSchedule: true, exempt: false };
const session = { courseIndex: 0, date: "2026-12-14", week: 16, start: "08:00", end: "09:35",
  location: "第一教学楼101", teachers: ["示例教师"] };
const timetable: Timetable = {
  semesters: [{ label: "2026秋", value: "1" }], semester: "1", currentSemester: "1",
  startDate: "2026-08-31", endDate: "2027-01-10", weeks: [15, 16], currentWeek: 16, periods: [],
  courses: [course, { ...course, name: "未发布课程", published: false }, { ...course, name: "免听课程", exempt: true }],
  sessions: [{ ...session, date: "2026-12-13", week: 15, location: "上周教室" }, session, { ...session, courseIndex: 2 }],
};

test("姓名、学号仅用于本人回答，入学年份只认学号前四位，按校历推算在读学年", () => {
  const question = "我的学生信息，我现在大几了？";
  const request = ask(question).student!;
  const { summary, prompt } = studentContext(request, { profile }, question, now);
  assert.match(summary, /示例甲.*2023123456.*2023 年入学.*第 4 学年/);
  assert.doesNotMatch(prompt, /示例甲|2023123456/);
  assert.match(prompt, /"enrollmentYear":"2023"/);
  const invalid = studentContext(request, { profile: { ...profile, studentNumber: "A202311" } }, question, now);
  assert.match(invalid.summary, /无法从学号确认/);
  assert.doesNotMatch(invalid.prompt, /2023/);
  assert.equal(ask("我是哪一级的？").student?.grade, true);
  assert.equal(ask("选课什么时候开始？").student, undefined);
  assert.equal(ask("帮我查一下选课通知").student, undefined);
  assert.equal(ask("2026级研究生新生上课必读的选课时间？").student, undefined);
});

test("课表以北京时间筛选实际课次，追问更新日期，换话题丢弃课表", () => {
  const request = ask("那今天呢？", "昨天有哪些课？").student!;
  assert.equal(request.personal, true);
  assert.equal(request.timetable, true);
  const { prompt } = studentContext(request, { timetable }, "那今天呢？", now);
  assert.match(prompt, /离散数学/);
  assert.match(prompt, /08:00–09:35 第一教学楼101/);
  assert.match(prompt, /2026-12-14 第16周 周一/);
  assert.match(prompt, /免听/);
  assert.match(prompt, /排课未发布/);
  assert.doesNotMatch(prompt, /上周教室|private/);
  assert.match(studentContext(request, { timetable }, "上周有课吗", now).prompt, /上周教室/);
  assert.equal(ask("那CSP报名呢？", "今天有什么课？").student, undefined);
  const history = [{ question: "讲座是什么时候？", references: [
    { number: 1, key: "campus/1234", title: "讲座通知", date: "2026-12-10", files: [] },
  ] }];
  const follow = buildHarness({ question: "和我的课有冲突吗？", history }, academicCalendar(now), now);
  assert.equal(follow.student?.timetable, true);
  assert.equal(follow.student?.profile, false);
  assert.equal(follow.reference?.key, "campus/1234");
  assert.equal(buildHarness({ question: "这条通知适用于我吗？", history }, academicCalendar(now), now)
    .student?.profile, true);
});

test("聊天接口按工具箱用户读取教务数据，未登录不采信客户端档案，学校退出后丢弃在途回答", async t => {
  const dir = await mkdtemp(join(tmpdir(), "agent-school-"));
  t.mock.property(process, "env", { ...process.env, LOCALAPPDATA: dir });
  const { login, service } = await import("../backend/runtime/lib/auth/cas.ts");
  t.mock.method(globalThis, "fetch", async (input: URL | string) => {
    const url = String(input);
    if (url === "http://dutxg.dlut.edu.cn/") return new Response("serverconfig.js");
    if (url.startsWith(login)) return new Response(null, { status: 302, headers: {
      location: service + "?ticket=demo", "set-cookie": "CASTGC=test; Secure; Path=/cas",
    } });
    if (url.startsWith(service)) return new Response("ok");
    assert.fail("不应请求其他服务");
  });
  const { SchoolConnection } = await import("../backend/runtime/lib/campus/connection.ts");
  let reads = 0;
  t.mock.method(SchoolConnection.prototype, "get", async (path: string) => {
    if (path.endsWith("/students")) {
      reads++;
      return { response: Response.json({ person: { name: profile.name },
        cultivateTypeList: [{ code: profile.studentNumber }] }) };
    }
    if (path.endsWith("/course-table")) return { response: new Response(`<select name="allSemesters">
      <option selected value="1">2026秋</option></select><script>var bizTypeId = 2;
      data['stdPersonId'] = 1234567;
      var semesters = JSON.parse('[{"id":1,"startDate":"2026-08-31","endDate":"2027-01-10"}]');</script>`) };
    assert.match(path, /get-data/);
    return { response: Response.json({ lessonIds: [], lessons: [], weekIndices: [1], currentWeek: 1 }) };
  });
  const { handleChat } = await import("../backend/runtime/lib/agent/http.ts");
  const { schoolAccount } = await import("../backend/runtime/lib/auth/school.ts");
  const { siteCookie } = await import("../backend/runtime/lib/site/http.ts");
  const { SiteStore } = await import("../backend/runtime/lib/site/store.ts");
  const { ConversationStore } = await import("../backend/runtime/lib/agent/conversation.ts");
  const { pushStore } = await import("../backend/runtime/lib/agent/proactive/store.ts");
  const pg=await testDatabase(t);
  const store = new SiteStore(pg);
  const db = new ConversationStore(pg);
  t.after(async () => {

    await rm(dir, { recursive: true, force: true });
  });
  const token = await store.register("student", "test-password", await store.issue(null));
  const id = (await store.user(token))!.id;
  const other = await store.register("student2", "test-password", await store.issue(id));
  const account = schoolAccount(id);
  await account.session.submit({ action: "start" });
  const host = "127.0.0.1:3000", origin = "http://" + host;
  const assistant: Assistant = {
    index: { status: async () => assert.fail(), hasContent: async () => false, search: () => assert.fail(), read: () => assert.fail() },
    model: async ({messages}) => {
      const first=messages[0].content[0];
      const q=first.type==="text"?first.text:"";
      if(messages.length===1){
        if(q.includes("CSP"))return [{type:"tool_use",id:"f",name:"manage_follow",input:{op:"add",topic:"CSP 报名"}}];
        return [{type:"tool_use",id:"me",name:q.includes("课表")?"get_timetable":"get_student_profile",input:{}}];
      }
      await account.session.clear();
      return [{ type: "text", text: "已退出的课表" }];
    },
  };
  const send = async (cookie: string, question: string, revision: number) => {
    const res = await handleChat(new Request(origin + "/api/agent/chat", {
      method: "POST", headers: { host, origin, "content-type": "application/json", cookie: siteCookie(host) + "=" + cookie },
      body: JSON.stringify({ question, revision, student: { name: "伪造" } }),
    }), store, () => assistant, db);
    return res.text();
  };
  const first = await send(token, "我叫什么名字？", 0);
  assert.match(first, /示例甲/);
  assert.doesNotMatch(first, /伪造|2023123456/);
  assert.match(await send(token, "我的学号和入学年份？", 1), /2023123456.*2023 年入学/);
  const loggedOut = await send(other, "我是谁？", 0);
  assert.match(loggedOut, /登录大工/);
  assert.doesNotMatch(loggedOut, /示例甲|伪造/);
  assert.equal(reads, 1);
  await pushStore().consent(id,true);
  await pushStore().snapshot(id,profile.studentNumber);
  assert.equal((await pushStore().profile(id)).year,"2023");
  const stale = await send(token, "看一下我的课表", 2);
  assert.match(stale, /"type":"error"/);
  assert.doesNotMatch(stale, /已退出的课表|"done"/);
  assert.equal(account.session.version, undefined);
  assert.equal((await pushStore().profile(id)).year,undefined);
  assert.equal((await db.read(id)).revision, 2);
  assert.match(await send(token,"以后有 CSP 报名通知告诉我",2),/已关注/);
  assert.equal((await pushStore().follows(id)).length,1);
  assert.equal((await pushStore().follows(id))[0].text,"CSP 报名");
  assert.equal((await pushStore().follows((await store.user(other))!.id)).length,0);
});

test("个人课表绕过通知同步和检索，混合问题保留通知证据和引用校验", async () => {
  const { answerNotices } = await import("../backend/runtime/lib/agent/assistant.ts");
  const events: AnswerEvent[] = [];
  const signal = new AbortController().signal;
  const assistant: Assistant = {
    index: { status: async () => assert.fail(), hasContent: async () => false, search: () => assert.fail(), read: () => assert.fail() },
    student: async request => {
      assert.ok(request.timetable);
      return { timetable };
    },
    model: async ({ system, tools }) => {
      assert.match(system, /离散数学/);
      assert.deepEqual(tools, []);
      return [{ type: "text", text: "你选了离散数学。" }];
    },
  };
  const run = (question: string) => answerNotices({ question, history: [] }, assistant, signal, e => events.push(e),"rag");
  await run("我的课表上有哪些课？");
  assert.deepEqual(events.slice(-2), [
    { type: "delta", text: "你选了离散数学。" }, { type: "done", sources: [] },
  ]);
  assistant.model = async () => [{ type: "text", text: "无效引用[1]" }];
  await assert.rejects(run("查看我的课表"), /格式无效/);

  const item = { source: "campus" as const, key: "campus/1234", title: "讲座通知",
    date: "2026-12-10", url: "https://example.org/1234", text: "12月14日早上8点讲座。", attachments: [] };
  assistant.index = {
    status: async () => ({ partial: false, stale: false }), hasContent: async () => true,
    search: () => [{ ...item, snippet: item.text, matchedTerms: ["讲座"], bm25: -1, matchType: "exact", ranks: { relevance: 1 } }],
    read: async () => item,
  };
  let query = "";
  assistant.vectors = { snapshot: () => undefined, encode: async text => {
    query = text;
    return { digest: "test", vector: new Float32Array() };
  } };
  assistant.student = async () => ({ profile, timetable });
  const question = "我能参加讲座吗？和我的课表冲突吗？";
  assistant.model = async ({ system, onText }) => {
    assert.match(system, /离散数学/);
    assert.match(system, /"enrollmentYear":"2023"/);
    assert.doesNotMatch(system, /示例甲|2023123456/);
    onText("讲座8点开始[1]，与离散数学冲突。");
    return [];
  };
  await run(question);
  assert.match(query, /讲座/);
  assert.doesNotMatch(query, /2023|示例甲|离散数学|第一教学楼/);
  const done = events.at(-1)!;
  assert.equal(done.type, "done");
  assert.equal(done.sources.length, 1);
  assistant.model = async ({ onText }) => { onText("无引用的讲座安排"); return []; };
  await assert.rejects(run(question), /引用无效/);
});
