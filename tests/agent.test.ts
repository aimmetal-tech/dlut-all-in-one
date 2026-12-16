import { testDatabase } from "./postgres.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { answerNotices } from "../backend/runtime/lib/agent/assistant.ts";
import { academicCalendar, matchesTerm, noticeScope } from "../backend/runtime/lib/agent/calendar.ts";
import type { AnswerEvent, ChatInput } from "../frontend/src/lib/agent/chat.ts";
import { ConversationStore } from "../backend/runtime/lib/agent/conversation.ts";
import { buildHarness } from "../backend/runtime/lib/agent/harness.ts";
import { handleChat } from "../backend/runtime/lib/agent/http.ts";
import type { Block, Model } from "../backend/runtime/lib/agent/model.ts";
import { createRetrieval, type RetrievalTrace } from "../backend/runtime/lib/agent/retrieval.ts";
import { noticeRef } from "../frontend/src/lib/notices/feed.ts";
import { NoticeIndex } from "../backend/runtime/lib/notices/index.ts";
import { siteCookie } from "../backend/runtime/lib/site/http.ts";
import { SiteStore } from "../backend/runtime/lib/site/store.ts";
import { seedSoftware } from "./software-feeds.ts";

const input = { question: "本科生秋季补退选什么时候截止？", history: [] };
const host = "127.0.0.1:3000";

async function fixture(t: TestContext) {
  const dir = await testDatabase(t);
  const index = new NoticeIndex(dir);
  const store = new SiteStore(dir);
  const conversations = new ConversationStore(dir);
  await seedSoftware(index);
  await index.merge([
    { source: "campus", status: "ok", notices: [
      { source: "campus", title: "第16周校内本科考试安排", date: "2026-12-09", url: noticeRef("campus", "9923")!.url },
      { source: "campus", title: "第44次CCF CSP认证报名通知", date: "2026-11-17", url: noticeRef("campus", "9773")!.url },
      { source: "campus", title: "研考提醒", date: "2026-11-30", url: "https://mp.weixin.qq.com/s/demo" },
    ] },
    { source: "courses", status: "ok", notices: [
      { source: "courses", title: "2026年秋季本科生选课安排", date: "2026-07-13", url: noticeRef("courses", "8943")!.url },
    ] },
  ], true);
  await index.save("courses/8943", "各学院、书院：\n选课工作安排如下。\n补退选截止到2026年9月14日17:00。", []);
  await index.save("campus/9773", "个人缴费12月6日截止，统一缴费11月29日截止。", []);
  await index.save("campus/9923", "考试安排见附件。", [{ id: "abc-16", name: "16周.xlsx" }]);
  return { index, store, conversations };
}

function call(name: string, input: unknown): Block {
  return { type: "tool_use", id: name + "-1", name, input };
}

function script(...steps: (Block | string)[]): Model {
  return async ({ onText }) => {
    const step = steps.shift();
    assert.ok(step);
    if (typeof step !== "string") return [step];
    onText(step);
    return [{ type: "text", text: step }];
  };
}

async function run(index: NoticeIndex, model: Model, chat: ChatInput = input) {
  const events: AnswerEvent[] = [];
  await answerNotices(chat, { model, index }, new AbortController().signal, event => events.push(event), "agentic");
  return events.filter(event => event.type !== "status" && event.type !== "step");
}

test("空库按需读取，部分同步与完整检索无匹配分别处理", async t => {
  const { index } = await fixture(t);
  const noMatch = () => script(call("search_notices", { terms: ["不存在"] }), "结束检索");
  const complete = await run(index, noMatch());
  assert.equal(complete.at(-1)?.type, "done");
  await index.merge([{ source: "campus", status: "unavailable", notices: [] }], true);
  const partial = await run(index, noMatch());
  assert.deepEqual(partial, [{ type: "error", text: "部分通知同步失败，暂未找到相关内容。" }]);
  const dir = await testDatabase(t);
  const empty = new NoticeIndex(dir);
  const events = await run(empty, noMatch());
  assert.deepEqual(events, [{ type: "error", text: "暂时无法同步学校通知，请稍后重试。" }]);
});

test("大工三学期按北京时间切换，跨年不换学期，寒暑假不延长教学周", () => {
  const at = (iso: string) => academicCalendar(new Date(iso));
  const autumn = at("2026-12-12T14:00:00Z");
  assert.deepEqual(autumn.current?.examWeek, { start: "2027-01-04", end: "2027-01-10", week: 19 });
  assert.deepEqual(autumn.next?.examWeek, { start: "2027-06-14", end: "2027-06-20", week: 17 });
  assert.match(autumn.prompt, /第19周（2027-01-04至2027-01-10）/);
  assert.equal(at("2027-06-21T00:00:00Z").current?.examWeek, undefined);
  assert.match(at("2026-08-30T16:00:00Z").prompt, /2026年秋季）.*第1周/);
  assert.match(at("2026-12-31T16:00:00Z").prompt, /2026年秋季）.*第18周/);
  assert.match(at("2027-01-10T15:59:59Z").prompt, /第19周（考试周）/);
  assert.match(at("2027-01-10T16:00:00Z").prompt, /当前为寒假/);
  assert.match(at("2027-02-21T15:59:59Z").nextName!, /2027年春季/);
  assert.match(at("2027-02-21T16:00:00Z").prompt, /2027年春季）.*第1周/);
  assert.match(at("2027-06-20T15:59:59Z").prompt, /第17周（考试周）/);
  assert.match(at("2027-06-20T16:00:00Z").prompt, /第三学期.*第1周/);
  assert.match(at("2027-07-18T15:59:59Z").prompt, /第三学期.*第4周/);
  assert.match(at("2027-07-18T16:00:00Z").prompt, /当前为暑假/);
  assert.match(at("2027-08-29T16:00:00Z").prompt, /未覆盖/);
});

test("截断前按标题筛选本学期，未指定时优先适用学期，比较和往年查询保留旧通知", async t => {
  const { index } = await fixture(t);
  const calendar = academicCalendar(new Date("2026-12-12T14:00:00Z"));
  const title = "2025-2026学年第一学期本科生秋季选课安排";
  await index.merge([{ source: "courses", status: "ok", notices: Array.from({ length: 12 }, (_, i) =>
    ({ source: "courses" as const, title, date: "2026-10-01", url: noticeRef("courses", String(200 + i))!.url })) }], false);
  const search = async (question: string) => await index.search({ terms: ["选课"], scope: noticeScope(question, calendar) });
  assert.deepEqual((await search("本学期选课")).map(h => h.key), ["courses/8943"]);
  assert.equal((await search("选课"))[0].key, "courses/8943");
  for (const question of ["往年选课", "本学期与上学期选课对比", "2025-2026学年第一学期选课"]) {
    assert.equal((await search(question))[0].title, title);
  }
  const previous = noticeScope("2026年春季选课", calendar)!;
  assert.equal(previous.strict, true);
  assert.equal(previous.matches("2025-2026学年第二学期选课"), true);
  assert.equal(previous.matches("2026年秋季选课"), false);
  assert.equal(previous.matches("本科生选课通知"), true);
  assert.equal(noticeScope("2025-2026学年选课", calendar)!.matches("2026年春季选课"), true);
});

test("标题核对同时识别学年与自然年，保留未注明学期和仅含年级的通知", () => {
  const next = academicCalendar(new Date("2026-12-12T00:00:00Z")).nextName!;
  assert.equal(matchesTerm("2026—2027学年第一学期选课", next), false);
  assert.equal(matchesTerm("2026年春季选课", next), false);
  assert.equal(matchesTerm("2026-2027 学年春季学期选课", next), true);
  assert.equal(matchesTerm("2027年春季选课", next), true);
  assert.equal(matchesTerm("2025级选课提醒", next), true);
});

test("下学期选课按校历定位到下一年春季，只有往年通知时不冒用旧安排", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T14:00:00Z") });
  const { index } = await fixture(t);
  await index.merge([{ source: "courses", status: "ok", notices: [{
    source: "courses", date: "2025-12-26", title: "2025-2026学年第二学期（春季）本科生选课工作安排",
    url: noticeRef("courses", "7733")!.url,
  }] }], false);
  await index.save("courses/7733", "补退选于2026年3月16日结束。", []);
  // 即使模型主动选中往年春季通知，也不能用它回答下学期的问题。
  const model = script(call("search_notices", { terms: ["选课"] }), call("read_notice", { keys: ["courses/7733"] }),
    "下学期选课已结束。[1]");
  const events = await run(index, args => {
    assert.match(args.system, /2026-2027学年第一学期（2026年秋季）/);
    assert.match(args.system, /第15周/);
    assert.match(args.system, /下学期.*2026-2027学年第二学期（2027年春季）/);
    assert.match(args.system, /2027-02-22/);
    return model(args);
  }, { question: "现在有没有下个学期选课的消息？", history: [{ question: "选课呢？", references: [] }] });
  assert.match(JSON.stringify(events), /2027年春季/);
  assert.doesNotMatch(JSON.stringify(events), /2025-2026|3月16日|7733/);
});

test("下学期通知可以提前发布，搜索、读文与回答共用同一份校历", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T14:00:00Z") });
  const { index } = await fixture(t);
  await index.merge([{ source: "courses", status: "ok", notices: [{
    source: "courses", date: "2026-12-10", title: "2026-2027学年第二学期（春季）模拟选课安排",
    url: noticeRef("courses", "10001")!.url,
  }] }], false);
  await index.save("courses/10001", "模拟选课安排。", []);
  const model = script(call("search_notices", { terms: ["第二学期", "选课"] }),
    call("read_notice", { keys: ["courses/10001"] }), "下学期为2027年春季，已找到通知。[1]");
  const prompts: string[] = [];
  const events = await run(index, args => {
    prompts.push(args.system);
    return model(args);
  }, { question: "下学期的选课通知呢？", history: [] });
  assert.equal(prompts.length, 3);
  assert.equal(new Set(prompts).size, 1);
  assert.match(prompts[0], /下学期.*2027年春季/);
  assert.match(JSON.stringify(events), /courses\/10001/);
});

test("检索仅在正文出现的词，换词、读文后只显示最终回答和已核实的出处", async t => {
  const { index } = await fixture(t);
  const model = script(call("search_notices", { terms: ["没有命中"] }),
    call("search_notices", { terms: ["补退选"] }),
    call("read_notice", { keys: ["courses/8943"] }), "补退选截止到9月14日17:00。[1]");
  const events = await run(index, async args => {
    const blocks = await model(args);
    if (blocks[0].type === "tool_use") args.onText("中间检索过程不能作为回答");
    else assert.match(JSON.stringify(args.messages.at(-1)), /9月14日17:00/);
    return blocks;
  });
  const done=events.at(-1)!;
  assert.equal(done.type,"done");
  assert.deepEqual(done.steps?.map(step=>step.tool),["search_notices","search_notices","read_notice"]);
  assert.deepEqual(events, [
    { type: "delta", text: "补退选截止到9月14日17:00。[1]" },
    { type: "done", warning: undefined, reusable:true, steps:done.steps, sources: [{
      version:(await index.version("courses/8943"))!.id, number: 1, date: "2026-07-13", href: "/notices/courses/8943", title: "2026年秋季本科生选课安排",
      snippet: "补退选截止到2026年9月14日17:00。", files: [],
    }] },
  ]);
});

test("引用优先展示和结论相符的退课规定，不被补充说明中的选课日期带偏", async t => {
  const { index } = await fixture(t);
  const rule = "退课后不会立刻释放容量，系统每天中午12:00释放前一天退课产生的容量。";
  await index.save("courses/8943", "2026年秋季本科生选课\n补退选：2026年8月30日到9月14日17:00\n" + rule, []);
  const events = await run(index, script(call("search_notices", { terms: ["退课"] }),
    call("read_notice", { keys: ["courses/8943"] }),
    "不会。每天中午12:00释放前一天退课产生的容量。[1]\n补退选截止到9月14日17:00。[1]"),
    { question: "2026年秋季本科生退课后，空出来的名额会马上释放吗？", history: [] });
  const done = events.at(-1)!;
  assert.equal(done.type, "done");
  assert.equal(done.sources[0].snippet, rule);
});

test("追问携带历史，按本轮结果生成微信原文与已核实的附件入口", async t => {
  const { index } = await fixture(t);
  const model = script(call("search_notices", { terms: ["考试", "研考"] }),
    call("read_notice", { keys: ["campus/9923", "wechat/demo"] }), "查看附件 [1] 和微信原文 [2]");
  const events = await run(index, args => {
    if (args.messages.length === 1) assert.equal(args.choice, undefined);
    assert.match(args.system, /"previous":"考试通知"/);
    assert.match(args.system, /"number":4/);
    return model(args);
  }, { question: "这两条通知有附件吗", history: [{ question: "考试通知", references: [
    { key: "campus/9923", title: "考试安排", number: 3, date: "2026-12-09", files: ["16周.xlsx"] },
    { key: "wechat/entrance-exam", title: "研考提醒", number: 4, date: "2026-11-30", files: [] },
  ] }] });
  const done = events.at(-1)!;
  assert.equal(done.type, "done");
  assert.deepEqual(done.sources[0].files, [{ name: "16周.xlsx", href: "/api/notices/campus/9923?file=abc-16" }]);
  assert.equal(done.sources[1].href, "https://mp.weixin.qq.com/s/demo");
});

test("阅读往学期通知后可换词再搜，引用稳定且重复阅读不再次传入正文", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-12T11:00:00Z") });
  const { index } = await fixture(t);
  await index.merge([{ source: "courses", status: "ok", notices: [{
    source: "courses", title: "2025年秋季预选", date: "2025-07-16", url: noticeRef("courses", "100")!.url,
  }] }], false);
  await index.save("courses/100", "旧版独有段落，需要找本期安排。", []);
  const plan = script(call("search_notices", { terms: ["预选"] }), call("read_notice", { keys: ["courses/100"] }),
    call("search_notices", { terms: ["补退选"] }), call("read_notice", { keys: ["courses/100", "courses/8943"] }),
    "秋季补退选截止到9月14日。[2]");
  let calls = 0;
  const events = await run(index, async args => {
    calls++;
    if (calls === 3) {
      assert.deepEqual(args.tools.map(t => t.name), ["list_notices","search_notices","read_notice"]);
      args.onText("准备补查本学期安排");
    }
    if (calls === 5) {
      const last = JSON.stringify(args.messages.at(-1));
      assert.doesNotMatch(last, /旧版独有段落/);
      assert.match(last, /9月14日/);
      assert.match(last, /courses\/100/);
    }
    return plan(args);
  }, { question: "最近本科生选课的时间？", history: [] });
  assert.equal(calls, 5);
  assert.doesNotMatch(JSON.stringify(events), /准备补查/);
  const done = events.at(-1)!;
  assert.equal(done.type, "done");
  assert.deepEqual(done.sources.map(item => [item.number, item.href]), [[2, "/notices/courses/8943"]]);
});

test("五次考试周回放都核对校历、研究生集中考试与最近三份本科分周安排", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-13T04:00:00Z") });
  const { index } = await fixture(t);
  const weeks = [15, 14].map(week => ({
    source: "campus" as const, title: `第${week}周校内本科考试安排-2026年秋季`,
    date: `2026-11-${week + 10}`, url: noticeRef("campus", String(week))!.url,
  }));
  await index.merge([
    { source: "campus", status: "ok", notices: weeks },
    { source: "courses", status: "ok", notices: [{ source: "courses", date: "2026-07-10",
      title: "2026-2027学年第一学期研究生排课通知", url: noticeRef("courses", "8913")!.url }] },
  ], false);
  for (const n of [14, 15]) await index.save("campus/" + n, "详情在附件", [{ id: String(n), name: n + "周.xlsx" }]);
  await index.save("courses/8913", "研究生第19周为考试周。", []);
  const question = "看一下最近一次考试周的安排。";
  for (let i = 0; i < 5; i++) {
    const trace: RetrievalTrace[] = [];
    const events: AnswerEvent[] = [];
    const plan = script(call("search_notices", { terms: ["考试周"] }),
      call("read_notice", { keys: ["courses/8913"] }),
      call("read_notice", { keys: ["campus/9923", "campus/15", "campus/14"] }),
      "研究生考试周为第19周。[1]\n本科分周考试安排见16周.xlsx [2]、15周.xlsx [3]、14周.xlsx [4]。");
    let calls = 0;
    const model: Model = async args => {
      calls++;
      assert.match(args.system, /2027-01-04至2027-01-10/);
      if (calls === 2) {
        const candidates = JSON.stringify(args.messages.at(-1));
        assert.match(candidates, /matchedTerms/);
        assert.match(candidates, /expansion/);
        assert.match(candidates, /courses\/8913/);
      }
      if (calls === 3) {
        assert.equal(args.choice, undefined);
        assert.match(JSON.stringify(args.messages.at(-1)), /campus\/9923/);
      }
      if (calls === 4) {
        assert.equal(args.choice, undefined);
        assert.match(JSON.stringify(args.messages.at(-1)), /16周.xlsx/);
      }
      return plan(args);
    };
    await answerNotices({ question, history: [] }, { model, index, trace: e => trace.push(e) },
      new AbortController().signal, e => events.push(e), "agentic");
    const done = events.at(-1)!;
    assert.equal(done.type, "done");
    assert.deepEqual(done.sources.map(s => s.href), [
      "/notices/courses/8913", "/notices/campus/9923", "/notices/campus/15", "/notices/campus/14",
    ]);
    assert.equal(calls, 4);
    assert.equal(trace.filter(e => "tool" in e && e.tool === "read_notice").length, 2);
    assert.equal(trace.filter(e => "model" in e).length, 4);
    assert.ok(trace.every(e => e.ms >= 0));
    assert.match(JSON.stringify(trace), /"end":"answered"/);
    assert.doesNotMatch(JSON.stringify(trace), /考试|校历|学生|\.xlsx|"(question|answer|snippet|title|terms|text|content|userId)":/);
  }
});

test("Agentic 模式也接受形策跨年级听课规则，不给规则本身附加通知编号", async t => {
  const { index } = await fixture(t);
  await index.merge([{ source: "campus", status: "ok", notices: [{
    source: "campus", title: "2025级形势与政策上课安排", date: "2026-11-30", url: noticeRef("campus", "9833")!.url,
  }] }], false);
  await index.save("campus/9833", "12月3日教学楼C101", []);
  const rule = "所有年级的同学都可以去上《形势与政策》（形策）课。";
  const plan = script(call("search_notices", { terms: ["形势与政策"] }), call("read_notice", { keys: ["campus/9833"] }), rule);
  const events = await run(index, async args => {
    assert.ok(args.system.includes(rule));
    return plan(args);
  }, { question: "大四可以去听形策吗？", history: [] });
  assert.deepEqual(events[0],{type:"delta",text:rule});
  assert.equal(events.at(-1)?.type,"done");
});

test("本学期本科考试周不引用研究生排课和往年通知", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-13T04:00:00Z") });
  const { index } = await fixture(t);
  await index.merge([{ source: "courses", status: "ok", notices: [
    { source: "courses", title: "研究生考试周安排", date: "2026-10-01", url: noticeRef("courses", "22")!.url },
    { source: "courses", title: "2025年秋季本科生考试周通知", date: "2025-12-01", url: noticeRef("courses", "23")!.url },
  ] }], false);
  await index.save("courses/22", "研究生考试周", []);
  await index.save("courses/23", "往年考试周", []);
  const plan = script(call("search_notices", { terms: ["考试周"] }), call("read_notice", { keys: [] }));
  const events = await run(index, async args => {
    assert.doesNotMatch(JSON.stringify(args.messages), /courses\/(22|23)/);
    return plan(args);
  }, { question: "本学期本科考试周的安排", history: [] });
  assert.match(JSON.stringify(events), /暂未找到/);
  assert.doesNotMatch(JSON.stringify(events), /研究生|2025年/);
});

test("Agentic 检索工具可限定学院子栏目，引用仍按本轮通知编号生成", async t => {
  const { index } = await fixture(t);
  const events = await run(index, script(
    call("list_notices", { purpose:"inspect", source: "ss-events" }),
    call("read_notice", { keys: ["ss-events/1"] }),
    "活动通知见归档。[1]",
  ), { question: "软件学院活动通知", history: [] });
  const done = events.at(-1)!;
  assert.equal(done.type, "done");
  assert.equal(done.sources[0].href, "/notices/ss-events/1");
});

test("工具只返回实际命中的短语，调试信息保留分数、匹配类型和排名，不输出检索词或正文", async t => {
  const { index } = await fixture(t);
  const trace: RetrievalTrace[] = [];
  const now = new Date();
  const harness = buildHarness({ question: "补退选截止时间", history: [] }, academicCalendar(now), now);
  const tools = createRetrieval(index, harness, new AbortController().signal, event => trace.push(event));
  const result = await tools.run({ type: "tool_use", id: "test", name: "search_notices",
    input: { terms: ["补退选截止时间"] } }, 1);
  assert.equal(result.type, "tool_result");
  const [hit] = JSON.parse(result.content);
  assert.equal(hit.key, "courses/8943");
  assert.equal(hit.matchType, "partial");
  assert.deepEqual(hit.matchedTerms, ["补退", "退选"]);
  assert.match(hit.snippet, /9月14日/);
  const [event] = trace;
  assert.ok("hits" in event);
  assert.ok(event.ms >= 0 && event.hits[0].bm25! < 0);
  assert.equal(event.hits[0].matchType, "partial");
  assert.equal(event.hits[0].ranks.relevance, 1);
  assert.doesNotMatch(JSON.stringify(trace), /补退|截止|9月|选课|test/);
});

test("考试人群筛选先于排名截断，研究生通知不会挤掉本科周考", async t => {
  const { index } = await fixture(t);
  const notices = Array.from({ length: 12 }, (_, i) => ({
    source: "campus" as const, title: "研究生考试安排", date: "2026-12-12", url: noticeRef("campus", String(600 + i))!.url,
  }));
  await index.merge([{ source: "campus", status: "ok", notices }], false);
  const now = new Date();
  const harness = buildHarness({ question: "本科考试周", history: [] }, academicCalendar(now), now);
  const tools = createRetrieval(index, harness, new AbortController().signal);
  await tools.run({ type: "tool_use", name: "search_notices", id: "one", input: { terms: ["考试安排"] } }, 1);
  assert.deepEqual([...tools.hits.keys()], ["campus/9923"]);
});

test("发现较新的更正时先读更正，复查后仍可主动换词，过渡文字不进入流式回答", async t => {
  const { index } = await fixture(t);
  await index.merge([{ source: "campus", status: "ok", notices: [{
    source: "campus", title: "第44次CSP报名更正通知", date: "2026-11-18", url: noticeRef("campus", "9780")!.url,
  }] }], false);
  await index.save("campus/9780", "个人缴费时间有调整。", []);
  const plan = script(call("search_notices", { terms: ["CSP"] }), call("read_notice", { keys: ["campus/9773"] }),
    call("read_notice", { keys: ["campus/9780"] }), call("search_notices", { terms: ["CSP", "更正"] }));
  const events: AnswerEvent[] = [];
  let calls = 0;
  await answerNotices({ question: "CSP报名有变动吗？", history: [] }, { index, model: async args => {
    if (++calls === 3) {
      assert.equal(args.choice, undefined);
      assert.match(JSON.stringify(args.messages.at(-1)), /campus\/9780/);
    }
    if (calls === 4) {
      assert.equal(args.choice, undefined);
      args.onText("继续查找相关通知");
    }
    if (calls < 5) return plan(args);
    args.onText("个人缴费时间有调整。[");
    args.onText("2]");
    assert.ok(!events.some(e => e.type === "delta"));
    args.onText("请核对更正通知。");
    return [{ type: "text", text: "个人缴费时间有调整。[2]请核对更正通知。" }];
  } }, new AbortController().signal, event => events.push(event), "agentic");
  assert.equal(calls, 5);
  assert.doesNotMatch(JSON.stringify(events), /继续查找相关通知/);
  const done = events.at(-1)!;
  assert.equal(done.type, "done");
  assert.deepEqual(done.sources.map(s => s.href), ["/notices/campus/9780"]);
});

test("每次阅读至多三篇、累计至多五篇，第六次只能基于已有证据回答", async t => {
  const { index } = await fixture(t);
  const notices = Array.from({ length: 6 }, (_, i) => ({
    source: "campus" as const, title: "测试安排", date: "2026-12-12", url: noticeRef("campus", String(i))!.url,
  }));
  await index.merge([{ source: "campus", status: "ok", notices }], false);
  for(const i of notices.keys()) await index.save("campus/" + i, "样例正文" + i, []);
  const read = (...ids: number[]) => call("read_notice", { keys: ids.map(n => "campus/" + n) });
  const plan = script(call("search_notices", { terms: ["测试安排"] }), read(0, 1, 2, 3), read(0, 1, 2),
    read(1), read(3, 4, 5), "找到以下通知。[1][5]");
  let calls = 0;
  const events = await run(index, args => {
    calls++;
    if (calls === 3) assert.match(JSON.stringify(args.messages.at(-1)), /is_error/);
    if (calls === 6) {
      assert.deepEqual(args.tools, []);
      const context = JSON.stringify(args.messages);
      assert.doesNotMatch(context.split("tool_result").slice(2).join(""), /样例正文5/);
    }
    return plan(args);
  });
  assert.equal(calls, 6);
  const done = events.at(-1)!;
  assert.equal(done.type, "done");
  assert.deepEqual(done.sources.map(s => s.href), ["/notices/campus/0", "/notices/campus/4"]);
});

test("模型不能读取本轮未命中的编号或伪造引用，最多调用五轮检索工具", async t => {
  const { index } = await fixture(t);
  let count = 0;
  const events = await run(index, async args => {
    if (++count === 1) return [call("search_notices", { terms: ["CSP"] })];
    if (count > 2) assert.match(JSON.stringify(args.messages.at(-1)), /"is_error":true/);
    return [call("read_notice", { keys: ["courses/8943"] })];
  });
  assert.equal(count, 5);
  assert.doesNotMatch(JSON.stringify(events), /8943|9月14日/);
  for (const answer of ["个人缴费和统一缴费截止日不同 [9]", "报名已延期。"]) {
    await assert.rejects(run(index, script(call("search_notices", { terms: ["CSP"] }),
      call("read_notice", { keys: ["campus/9773"] }), answer)), /引用/);
  }
  await index.markStale("courses/8943");
  const empty = await run(index, script(call("search_notices", { terms: ["不存在"] }), "模型猜测的答案"));
  assert.match(JSON.stringify(empty), /更新延迟/);
  assert.doesNotMatch(JSON.stringify(empty), /模型猜测/);
});

const prompt = { question: input.question, revision: 0 };
function request(token: string, body: unknown = prompt, origin = "http://" + host, method = "POST") {
  return new Request("http://" + host + "/api/agent/chat", {
    method, headers: { host, origin, "Content-Type": "application/json", cookie: siteCookie(host) + "=" + token },
    body: method === "GET" ? undefined : JSON.stringify(body),
  });
}

test("登录后恢复已提交问答，追问使用服务端引用，旧页面不能覆盖或清空记录", async t => {
  const { store, index, conversations } = await fixture(t);
  let token = await store.register("student", "mock-password", await store.issue(null));
  const execute = (req: Request, model?: Model) => handleChat(req, store,
    () => model ? { index, model } : null, conversations);
  const read = async () => (await execute(request(token, undefined, undefined, "GET"))).json();
  assert.deepEqual(await read(), { revision: 0, turns: [] });
  const reply = () => script(call("search_notices",{terms:["补退选"]}),call("read_notice",{keys:["courses/8943"]}),"9月14日17:00。[1]");
  const first = await execute(request(token), reply());
  assert.match(await first.text(), /"revision":1/);
  await store.logout(token);
  token = await store.login("student", "mock-password");
  const saved = await read();
  assert.equal(saved.turns[0].sources[0].href, "/notices/courses/8943");
  assert.equal(saved.turns[0].answer, "9月14日17:00。[1]");
  assert.equal((await execute(request(token), reply())).status, 409);
  assert.equal((await execute(request(token, { revision: 0 }, undefined, "DELETE"))).status, 409);
  const follow = reply();
  let context = "";
  const next = await execute(request(token, { question: "第一条呢？", revision: 1 }), async args => {
    context = args.system;
    return follow(args);
  });
  assert.match(await next.text(), /"revision":2/);
  assert.match(context, /2026年秋季本科生选课安排/);
  assert.equal((await read()).turns.length, 2);
  const reset = await execute(request(token, { revision: 2 }, undefined, "DELETE"));
  assert.deepEqual(await reset.json(), { revision: 3, turns: [] });
  assert.deepEqual(await read(), { revision: 3, turns: [] });
});

test("接口只接受已登录的同源请求，拒绝客户端历史，未配置时返回503，会话退出后终止输出", async t => {
  const { store, index, conversations } = await fixture(t);
  const token = await store.register("student", "mock-password", await store.issue(null));
  const check = (req: Request) => handleChat(req, store, () => null, conversations);
  for (const method of ["GET", "POST", "DELETE"]) {
    assert.equal((await check(request("", undefined, undefined, method))).status, 401);
    assert.equal((await check(request(token, prompt, "https://other.invalid", method))).status, 403);
  }
  assert.equal((await check(request(token, { ...prompt, history: [{ question: "a", answer: "b" }] }))).status, 400);
  assert.equal((await check(request(token))).status, 503);
  const res = await handleChat(request(token), store, () => ({ index, model: async ({ onText }) => {
    await store.logout(token);
    onText("此回答不能展示。[1]");
    return [];
  } }), conversations);
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  const data = await res.text();
  assert.match(data, /登录状态已变化/);
  assert.doesNotMatch(data, /"done"/);
});

test("生成过程中另一个页面新建对话，旧请求只返回冲突，不写回已清空的内容", async t => {
  const { store, index, conversations } = await fixture(t);
  const token = await store.register("student", "mock-password", await store.issue(null));
  const userId = (await store.user(token))!.id;
  const reply = script(call("search_notices",{terms:["补退选"]}),call("read_notice",{keys:["courses/8943"]}),"9月14日17:00。[1]");
  const response = await handleChat(request(token), store, () => ({ index, model: async args => {
    const content = await reply(args);
    if (content[0].type === "text") await conversations.reset(userId, 0);
    return content;
  } }), conversations);
  const events = await response.text();
  assert.match(events, /"type":"conflict"/);
  assert.doesNotMatch(events, /"type":"done"/);
  assert.deepEqual(await conversations.read(userId), { revision: 1, turns: [] });
});

test("取消读取时中止模型请求，模型故障不暴露第三方响应", async t => {
  const { store, index, conversations } = await fixture(t);
  const token = await store.register("student", "mock-password", await store.issue(null));
  let active: AbortSignal | undefined;
  const res = await handleChat(request(token), store, () => ({ index, model: async ({ signal }) => {
    active = signal;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  } }), conversations);
  const reader = res.body!.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /正在理解问题/);
  await t.waitFor(()=>assert.ok(active));
  await reader.cancel();
  assert.equal(active?.aborted, true);
  const failure = await handleChat(request(token), store, () => ({ index, model: async () => {
    throw new Error("private upstream response");
  } }), conversations);
  const body = await failure.text();
  assert.match(body, /暂时无法完成/);
  assert.doesNotMatch(body, /private upstream/);
  assert.deepEqual(await conversations.read((await store.user(token))!.id), { revision: 0, turns: [] });
});
