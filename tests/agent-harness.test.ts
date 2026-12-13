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

test("相对周按北京时间和目标周校历定位，跨年、假期和换学期不串周", () => {
  const at = (iso: string, question: string) => {
    const day = new Date(iso);
    return buildHarness({ question, history: [] }, academicCalendar(day), day);
  };
  const sunday = "2026-12-13T15:59:59Z";
  for (const [word, week] of [["上周", 14], ["本周", 15], ["这周", 15], ["下周", 16]] as const) {
    const h = at(sunday, word + "的考试安排");
    assert.equal(h.data.week, week);
    assert.equal(h.data.origins.week, "calendar");
    assert.equal(h.data.topic, "考试安排");
    assert.ok(h.query(["考试安排"]).includes(`第${week}周`));
  }
  assert.equal(at("2026-12-13T16:00:00Z", "本周考试").data.week, 16);
  assert.equal(at("2026-12-27T08:00:00Z", "下周考试").data.period, "2026-12-28至2027-01-03");
  assert.equal(at("2027-01-01T08:00:00Z", "下周考试").data.week, 19);
  for (const date of ["2027-01-10", "2027-07-18", "2027-09-05"]) {
    const vacation = at(date, "下周考试");
    assert.ok(vacation.data.period);
    assert.equal(vacation.data.week, undefined);
    assert.equal(vacation.weekTerm, undefined);
  }
  const spring = at("2027-02-21", "下周考试");
  assert.equal(spring.data.week, 1);
  assert.equal(spring.data.semester?.term, 2);
  assert.equal(spring.scope?.matches("2026年秋季第1周考试"), false);
  assert.equal(at("2027-06-20", "下周考试").data.semester?.term, 3);
  assert.equal(at("2027-06-21", "上周考试").data.week, 17);
  assert.equal(at(sunday, "本周和下周的考试对比").weekTerm, undefined);
});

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
