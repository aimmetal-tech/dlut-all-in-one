import { testDatabase } from "./postgres.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { answerNotices, type Assistant } from "../backend/runtime/lib/agent/assistant.ts";
import type { AnswerEvent, ChatInput } from "../frontend/src/lib/agent/chat.ts";
import type { Model } from "../backend/runtime/lib/agent/model.ts";
import { academicCalendar } from "../backend/runtime/lib/agent/calendar.ts";
import { buildHarness } from "../backend/runtime/lib/agent/harness.ts";
import { ragQuery } from "../backend/runtime/lib/agent/rag.ts";
import type { RetrievalTrace } from "../backend/runtime/lib/agent/retrieval.ts";
import { noticeRef } from "../frontend/src/lib/notices/feed.ts";
import { NoticeIndex } from "../backend/runtime/lib/notices/index.ts";
import { seedSoftware } from "./software-feeds.ts";

async function fixture(t: TestContext) {
  const dir = await testDatabase(t);
  const index = new NoticeIndex(dir);
  await seedSoftware(index);
  const titles = ["第43次CSP认证", "第44次CSP认证", "第45次CSP认证", "第44次其他考试"];
  await index.merge([{ source: "campus", status: "ok", notices: titles.map((title, i) => ({
    title, source: "campus" as const, url: noticeRef("campus", String(401 + i))!.url, date: "2026-10-0" + (i + 1),
  })) }, { source: "courses", status: "ok", notices: [
    { title: "普通通知", source: "courses", url: noticeRef("courses", "901")!.url, date: "2026-10-01" },
  ] }], true);
  await index.save("courses/901", "普通课程", []);
  for (let i = 0; i < titles.length; i++) {
    await index.save("campus/" + (401 + i), "第" + (i + 1) + "份报名办法", [{ id: "abc", name: (i + 1) + ".pdf" }]);
  }
  return index;
}

async function run(question: string, assistant: Assistant, history: ChatInput["history"] = []) {
  const events: AnswerEvent[] = [];
  const trace: RetrievalTrace[] = [];
  await answerNotices({ question, history }, { ...assistant, trace: e => trace.push(e) },
    new AbortController().signal, e => events.push(e), "rag");
  const done = events.at(-1)!;
  assert.equal(done.type, "done");
  return { trace, done, text: events.map(e => e.type === "delta" ? e.text : "").join("") };
}

const stream = (...parts: string[]): Model => async ({ onText }) => {
  parts.forEach(onText);
  return [{ type: "text", text: parts.join("") }];
};

test("固定版单轮检索后只生成一次，比较题保留两个届次并排除其他考试和届次", async t => {
  const index = await fixture(t);
  let calls = 0;
  const answer = await run("第43次和第44次CSP报名办法有什么区别？", { index, model: async args => {
    calls++;
    assert.deepEqual(args.tools, []);
    assert.equal(args.choice, undefined);
    const payload = JSON.stringify(args.messages);
    assert.match(payload, /第1份报名办法/);
    assert.match(payload, /第2份报名办法/);
    assert.doesNotMatch(payload, /第[34]份报名办法/);
    return stream("两份通知分别说明了办理方式。[", "1][2]")(args);
  } });
  assert.equal(calls, 1);
  assert.equal(answer.trace.filter(e => "hits" in e).length, 1);
  assert.equal(answer.text, "两份通知分别说明了办理方式。[1][2]");
  assert.deepEqual(answer.done.sources.map(s => s.href).sort(), ["/notices/campus/401", "/notices/campus/402"]);
  assert.doesNotMatch(JSON.stringify(answer.trace), /报名|CSP|办理方式|\.pdf/);
});

test("学院问法保留可精确匹配的事项名称，单独浏览时按栏目查最新", () => {
  const now = new Date();
  const query = (question: string) => ragQuery(buildHarness({ question, history: [] }, academicCalendar(now), now));
  assert.ok(query("软件学院美国大学生数学建模竞赛怎么报名？").terms.includes("美国大学生数学建模竞赛"));
  assert.ok(query("软院硕士答辩系列表格在哪里下载").terms.includes("硕士答辩系列表格"));
  assert.equal(query("软件学院本科生培养的文件下载").source, "ss-undergrad-files");
  assert.equal(query("软件学院最新活动通知").source, "ss-events");
  assert.deepEqual(query("软件学院最新赛事成果").terms, []);
});

test("软件学院最新通知限定在六栏，文件栏问答与按编号追问能回到原文和附件", async t => {
  const index = await fixture(t);
  const source = "ss-grad-files";
  const title = "硕士学位相关表格";
  await index.merge([{ source, status: "ok", notices: [
    { source, title, date: "2025-05-23", url: noticeRef(source, "26831")!.url },
  ] }], true);
  await index.save("ss-grad-files/26831", "表格见附件", [{ id: "abc", name: "答辩表格.zip" }]);
  const result = await run("软件学院最近有哪些通知？", { index, model: async args => {
    const block = args.messages[0].content[0];
    assert.equal(block.type, "text");
    const docs = JSON.parse(block.text).sources as { source: string }[];
    assert.equal(docs.length, 6);
    assert.ok(docs.every(doc => doc.source.startsWith("ss-")));
    return stream("有硕士学位表格。[1]")(args);
  } });
  const citation = result.done.sources[0];
  assert.equal(citation.href, "/notices/ss-grad-files/26831");
  assert.equal(citation.files[0].href, "/api/notices/ss-grad-files/26831?file=abc");
  const question = "软件学院研究生文件下载栏目里有哪些文件？";
  const files = await run(question, { index, model: stream("可下载答辩表格。[1]") });
  assert.deepEqual(files.done.sources, [citation]);
  const follow = await run("第一条的附件叫什么？", { index, model: stream("答辩表格.zip。[1]") }, [{
    question, references: [{ key: "ss-grad-files/26831", number: 1, title, date: "2025-05-23", files: ["答辩表格.zip"] }],
  }]);
  assert.deepEqual(follow.done.sources, [citation]);
});

test("无候选跳过模型，无证据标记跨分片不展示，无效引用不能提交", async t => {
  const index = await fixture(t);
  const none = await run("第99次CSP认证", { index, model: async () => assert.fail("不应请求模型") });
  assert.deepEqual(none.done.sources, []);
  assert.match(none.text, /未找到/);
  const skipped = await run("CSP认证", { index, model: stream("  NO", "_EVI", "DENCE\n") });
  assert.deepEqual(skipped.done.sources, []);
  assert.doesNotMatch(skipped.text, /NO|EVI/);
  assert.match(skipped.text, /未找到/);
  await assert.rejects(run("CSP认证", { index, model: stream("参考通知[99]") }), /引用/);
  await assert.rejects(run("CSP认证", { index, model: stream("没有引文") }), /引用/);
});

test("形策允许跨年级听课，追问沿用规则，具体排课仍引用原通知", async t => {
  const index = await fixture(t);
  const title = "2025级形势与政策上课安排";
  await index.merge([{ source: "campus", status: "ok", notices: [{
    source: "campus", title, date: "2026-11-30", url: noticeRef("campus", "9833")!.url,
  }] }], false);
  await index.save("campus/9833", "软智2501-2504\t2026年12月3日\t教学楼C101", []);
  const rule = "所有年级的同学都可以去上《形势与政策》（形策）课。";
  const model: Model = async args => {
    assert.ok(args.system.includes(rule));
    assert.match(args.system, /考勤.*学分/);
    return stream(rule)(args);
  };
  const direct = await run("2024级可以去听2025级的形策吗？", { index, model });
  assert.equal(direct.text, rule);
  assert.deepEqual(direct.done.sources, []);
  const history = [{ question: "最近一次形策什么时候上？", references: [] }];
  assert.equal((await run("那大三也能去吗？", { index, model }, history)).text, rule);

  const mixed = await run("大三能上2025级的形势与政策吗？2026年12月3日在哪上？", {
    index, model: async args => {
      assert.ok(args.system.includes(rule));
      assert.match(JSON.stringify(args.messages), /软智2501-2504.*C101/);
      return stream(rule, "2025级这场在教学楼C101。[1]")(args);
    },
  });
  assert.equal(mixed.done.sources[0].title, title);
  await assert.rejects(run("形策听课就有学分吗？", { index, model: stream(rule + "可以直接拿学分。") }), /引用/);
  await assert.rejects(run("换个话题，CSP怎么报名？", { index, model: async args => {
    assert.ok(!args.system.includes(rule));
    return stream(rule)(args);
  } }, history), /引用/);
});

test("按历史编号查询时只读当前原文及附件，不能使用旧标题或附件地址替代", async t => {
  const index = await fixture(t);
  const reference = { key: "campus/402", title: "历史标题", number: 2, date: "2026-09-01", files: ["旧.pdf"] };
  const result = await run("第二条的附件呢？", { index, model: async args => {
    assert.match(JSON.stringify(args.messages), /第44次CSP认证/);
    assert.doesNotMatch(JSON.stringify(args.messages), /历史标题|旧\.pdf|第43次/);
    return stream("2.pdf[1]")(args);
  } }, [{ question: "有哪些考试？", references: [reference] }]);
  assert.deepEqual(result.done.sources[0].files, [{ name: "2.pdf", href: "/api/notices/campus/402?file=abc" }]);
});

test("长文保留尾部命中段，限制正文总量并只引用本次实际组装的候选", async t => {
  const index = await fixture(t);
  const entries = Array.from({ length: 12 }, (_, i) => ({
    title: "项目选课通知", source: "courses" as const, date: "2026-12-08",
    url: noticeRef("courses", String(501 + i))!.url,
  }));
  await index.merge([{ source: "courses", status: "ok", notices: entries }], true);
  for (let i = 0; i < entries.length; i++) await index.save("courses/" + (501 + i), "甲".repeat(4000) + "特殊安排", []);
  const result = await run("选课管理栏目里有哪些最新通知？", { index, model: async args => {
    const block = args.messages[0].content[0];
    assert.equal(block.type, "text");
    const docs = JSON.parse(block.text).sources as { text: string; truncated: boolean; source: string }[];
    assert.equal(docs.length, 10);
    assert.ok(docs.every(d => d.truncated && d.source === "courses"));
    assert.ok(docs.reduce((n, d) => n + d.text.length, 0) <= 10000);
    return stream("有选课通知[10]")(args);
  } });
  assert.equal(result.done.sources.length, 1);
  assert.equal(result.done.sources[0].number, 10);
  await run("特殊安排", { index, model: async args => {
    const block = args.messages[0].content[0];
    assert.equal(block.type, "text");
    assert.match(JSON.parse(block.text).sources[0].text, /特殊安排/);
    return stream("见安排[1]")(args);
  } });
});

test("下周考试两种问法都优先给出第16周通知，模型拒答时仍可查看已核实的附件", async t => {
  const index = await fixture(t);
  const titles = ["开发区校区第16周校内本科考试安排-2026年秋季", "第15周本科考试安排-2026年秋季",
    "第16周本科考试安排-2025年秋季", "第16周形势与政策", "12月19日考试安排",
    "英语考试安排", "校内课程考试安排", "本科考试安排", "关于教学楼封闭管理的通知"];
  await index.merge([{ source: "campus", status: "ok", notices: titles.map((title, i) => ({
    title, source: "campus" as const, date: "2026-12-09", url: noticeRef("campus", String(701 + i))!.url,
  })) }], true);
  await index.save("campus/701", "第16周校内本科考试见附件。", [{ id: "weekly", name: "16周.xlsx" }]);
  for (const n of [702, 703, 704, 705]) await index.save("campus/" + n, "见附件。", [{ id: "other", name: "其他.xlsx" }]);
  await index.save("campus/706", "考试将于2026年12月26日举行，12月15日打印准考证。", []);
  await index.save("campus/707", "考试时间为2026-12-18。", []);
  await index.save("campus/708", "2025年12月19日开考。", []);
  await index.save("campus/709", "第16周部分楼层封闭。", []);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-13T03:00:00Z") });
  const model: Model = async args => {
    assert.match(args.system, /2026-12-14至2026-12-20.*第16周/);
    assert.match(args.system, /通知本身就是有效依据/);
    const block = args.messages[0].content[0];
    assert.equal(block.type, "text");
    const titlesInPrompt = JSON.parse(block.text).sources.map((s: { title: string }) => s.title);
    assert.equal(titlesInPrompt[0], titles[0]);
    assert.deepEqual(new Set(titlesInPrompt), new Set([titles[0], titles[4], titles[6]]));
    return stream("NO_", "EVIDENCE")(args);
  };
  for (const question of ["下周的考试安排", "下周考试安排的通知。"]) {
    const result = await run(question, { index, model });
    assert.match(result.text, /2026-12-14至2026-12-20.*第16周.*16周\.xlsx.*\[1\]/);
    assert.doesNotMatch(result.text, /未找到|NO_EVIDENCE|其他\.xlsx/);
    assert.deepEqual(result.done.sources.map(s => s.href), ["/notices/campus/701"]);
    assert.equal(result.done.sources[0].files[0].href, "/api/notices/campus/701?file=weekly");
    assert.equal(result.trace.filter(e => "model" in e).length, 1);
  }
  for (const question of ["下周研究生的考试安排", "下周《量子密码》的考试安排", "下周形策在哪上？"]) {
    const result = await run(question, { index, model: stream("NO_EVIDENCE") });
    assert.deepEqual(result.done.sources, []);
    assert.doesNotMatch(result.text, /16周\.xlsx/);
  }
});

test("跨年时按活动日期查考试，不按发布日筛掉提前通知", async t => {
  const index = await fixture(t);
  await index.merge([{ source: "campus", status: "ok", notices: [{
    title: "高等数学考试安排", source: "campus", date: "2026-12-25", url: noticeRef("campus", "881")!.url,
  }] }], true);
  await index.save("campus/881", "考试时间为1月5日。", []);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-31T08:00:00Z") });
  const result = await run("下周的考试安排", { index, model: stream("1月5日高等数学考试。[1]") });
  assert.equal(result.done.sources[0].href, "/notices/campus/881");
});

test("考试周概览按发布时间选取最近三份本科周考，并单列研究生集中考试依据", async t => {
  const index = await fixture(t);
  const rows = [12, 15, 16, 14, 13].map(week => ({
    title: `第${week}周校内本科考试安排`, source: "campus" as const,
    url: noticeRef("campus", String(week))!.url, date: `2026-11-${week}`,
  }));
  await index.merge([{ source: "campus", status: "ok", notices: rows }], true);
  for (const n of [12, 13, 14, 15, 16]) await index.save("campus/" + n, "考试见附件", [{ id: "a", name: n + "周.xlsx" }]);
  await index.merge([{ source: "courses", status: "ok", notices: [{
    title: "研究生课程排课工作", source: "courses", url: noticeRef("courses", "501")!.url, date: "2026-07-01",
  }] }], true);
  await index.save("courses/501", "第19周为考试周", []);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-13T03:00:00Z") });
  const result = await run("最近一次考试周的安排", { index, model: async args => {
    const block = args.messages[0].content[0];
    assert.equal(block.type, "text");
    const docs = JSON.parse(block.text).sources as { category: string; title: string; attachments: string[] }[];
    assert.equal(docs[0].category, "集中考试周");
    assert.match(docs[0].title, /研究生/);
    assert.deepEqual(docs.filter(d => d.category === "分周本科考试").map(d => d.attachments[0]),
      ["16周.xlsx", "15周.xlsx", "14周.xlsx"]);
    return stream("研究生第19周[1]，本科周考[2][3][4]")(args);
  } });
  assert.equal(result.done.sources.length, 4);
});
