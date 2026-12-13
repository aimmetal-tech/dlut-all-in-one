import assert from "node:assert/strict";
import { test } from "node:test";
import { academicCalendar } from "../src/lib/agent/calendar.ts";
import { buildHarness } from "../src/lib/agent/harness.ts";
import { createRetrieval } from "../src/lib/agent/retrieval.ts";

const now = new Date("2026-12-13T10:00:00Z");
const calendar = academicCalendar(now);
const first = { number: 1, key: "campus/8953", title: "本科生选课安排", files: ["说明.pdf", "指南.pdf"], date: "2026-07-14" };
const second = { number: 2, key: "campus/9923", title: "第16周本科考试", files: ["16周.xlsx"], date: "2026-12-09" };
const previous = { question: "这学期本科生补退选什么时候结束？", references: [first] };
const ask = (question: string) => buildHarness({ question, history: [previous] }, calendar, now);

test("辅修追问同时补全主题、意图和学期，明确更正或换话题时丢弃冲突条件", () => {
  const harness = ask("那辅修呢？");
  assert.equal(harness.data.topic, "辅修选课");
  assert.equal(harness.data.origins.intent, "history");
  assert.equal(harness.data.audience, "本科生");
  assert.equal(harness.data.followUp, true);
  assert.match(harness.query(["辅修"]), /辅修选课.*查询截止时间.*2026-2027.*本科生/s);
  assert.equal(ask("那研究生呢？").data.audience, "研究生");
  assert.equal(harness.scope?.strict, false);
  const spring = buildHarness({ question: "那去哪儿领乘车证呢？", history: [{
    question: "辅修课怎么坐车？", references: [{ ...first, title: "2026-2027学年春季学期辅修乘车证安排" }],
  }] }, calendar, now);
  assert.equal(spring.scope?.name, calendar.nextName);
  assert.equal(spring.scope?.strict, false);
  assert.match(spring.query(["领证"]), /春季学期辅修乘车证安排/);
  assert.equal(ask("我是说下学期").data.semester?.name, calendar.nextName);
  assert.deepEqual(harness.data.semester, { name: calendar.current!.name, academicYear: "2026-2027", term: 1, season: "秋季" });
  assert.match(harness.query(["辅修"]), /开发区校区/);
  assert.equal(ask("那CSP呢？").data.previous, undefined);
  assert.equal(ask("换个话题，报名时间呢？").data.audience, undefined);
  assert.equal(ask("下周有什么考试？").data.period, "2026-12-14至2026-12-20");
  assert.deepEqual(ask("CS101在2026-12-14考试吗").data.identifiers, ["CS101", "2026-12-14"]);
});

test("编号来自结构化历史，检索时绑定本轮重新查到的通知，不从回答正文构造链接", async () => {
  const question = "第二条通知的附件是什么？";
  const harness = buildHarness({ question, history: [{ ...previous, references: [first, second] }] }, calendar, now);
  assert.equal(harness.reference?.key, second.key);
  assert.equal(ask("第二个附件是什么？").reference?.key, first.key);
  assert.match(ask("第二个附件是什么？").query(["附件"]), /指南.pdf/);
  const tools = createRetrieval({ search: ({ accepts }) => {
    const current = { ...second, title: "已修订标题", source: "campus" as const, url: "" };
    assert.ok(accepts!(current, "", ""));
    assert.ok(!accepts!({ ...current, key: first.key }, "", ""));
    return [];
  }, read: () => assert.fail("未检索到时不能直接读取") }, harness, new AbortController().signal);
  await tools.run({ type: "tool_use", name: "search_notices", id: "lookup", input: { terms: ["附件"] } }, 1);
  assert.equal(tools.hits.size, 0);
});

test("只沿相邻追问回溯，明确新事项后不会继承更早的选课条件", () => {
  const h = buildHarness({ question: "那报名截止时间呢？", history: [previous,
    { question: "CSP认证怎么参加？", references: [] }, { question: "那统一缴费呢？", references: [] },
  ] }, calendar, now);
  assert.equal(h.data.topic, "CCF CSP 认证");
  assert.equal(h.data.semester, undefined);
  assert.equal(h.data.audience, undefined);
});
