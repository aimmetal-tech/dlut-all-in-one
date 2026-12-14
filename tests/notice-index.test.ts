import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { noticeRef, type Feed, type Notice, type Source } from "../src/lib/notices/feed.ts";
import { NoticeIndex, pollInterval } from "../src/lib/notices/index.ts";
import { createNoticeSync } from "../src/lib/notices/sync.ts";
import { seedSoftware } from "./software-feeds.ts";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "dlut-notices-"));
  let index = new NoticeIndex(dir);
  t.after(async () => {
    index.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { index, dir, restart() {
    index.close();
    return index = new NoticeIndex(dir);
  } };
}

function notice(id: number, title: string, source: Source = "campus"): Notice {
  const url = noticeRef(source, String(id))!.url;
  return { title, source, url, date: `2026-12-${String(id).padStart(2, "0")}` };
}

const wechat = { ...notice(9, "研考提醒"), url: "https://mp.weixin.qq.com/s/entrance-exam" };
const courses: Feed = { source: "courses", status: "ok", notices: [notice(3, "选课安排", "courses")] };

test("相关性第 11 名的分周考试从最新路补回，三路独立排名、合并去重", async t => {
  const { index } = await fixture(t);
  const old = Array.from({ length: 10 }, (_, i) => notice(i + 1, "考试周期末考试安排"));
  const weekly = notice(16, "第16周校内本科考试安排");
  index.merge([{ source: "campus", status: "ok", notices: [...old, weekly] }], true);
  index.save("campus/16", "考试见附件。", [{ id: "16", name: "16周.xlsx" }]);
  const hits = index.search({ terms: ["考试周", "期末考试", "考试安排"] });
  assert.equal(hits.length, 11);
  assert.equal(new Set(hits.map(h => h.key)).size, 11);
  const current = hits.find(h => h.key === "campus/16")!;
  assert.equal(current.ranks.relevance, undefined);
  assert.equal(current.ranks.latest, 1);
  assert.ok(current.matchedTerms.includes("考试安排"));
  assert.equal(hits.filter(h => h.ranks.relevance).length, 10);
  assert.equal(hits.filter(h => h.ranks.latest).length, 5);
  assert.equal(hits.filter(h => h.ranks.expansion).length, 5);
  assert.ok(index.search({ terms: ["考试周"] }).some(h => h.key === "campus/16" && h.ranks.expansion));
});

test("FTS 按需构建并合并连续变更，只读连接能看到新增、改名、正文和附件更新及撤稿", async t => {
  const { index, dir } = await fixture(t);
  const reader = new NoticeIndex(dir, { readOnly: true });
  const query = (db: NoticeIndex, term: string) => db.search({ terms: [term] }).map(h => h.key);
  try {
    const stats = () => index.searchStats;
    assert.equal(stats(), undefined);
    assert.deepEqual(query(reader, "旧标题"), []);
    index.merge([{ source: "campus", status: "ok", notices: [notice(1, "旧标题")] }], true);
    assert.deepEqual(query(index, "旧标题"), ["campus/1"]);
    assert.deepEqual(query(reader, "旧标题"), ["campus/1"]);
    const built = index.searchStats;
    assert.ok(built);
    index.merge([{ source: "campus", status: "ok", notices: [notice(1, "旧标题")] }], false);
    query(index, "旧标题");
    assert.equal(index.searchStats, built);
    index.merge([{ source: "campus", status: "ok", notices: [notice(1, "新标题"), notice(2, "另一条")] }], true);
    index.save("campus/1", "首次正文", [{ id: "file", name: "周次.xlsx" }]);
    index.save("campus/2", "其他正文", []);
    assert.equal(index.searchStats, built);
    for (const db of [index, reader]) {
      assert.deepEqual(query(db, "旧标题"), []);
      assert.deepEqual(query(db, "新标题"), ["campus/1"]);
      assert.deepEqual(query(db, "首次正文"), ["campus/1"]);
      assert.deepEqual(query(db, "周次.xlsx"), ["campus/1"]);
    }
    assert.equal(index.searchStats, built);
    assert.equal(built.updated, 2);
    index.save("campus/1", "改后内容", []);
    for (const db of [index, reader]) {
      assert.deepEqual(query(db, "首次正文"), []);
      assert.deepEqual(query(db, "周次.xlsx"), []);
      assert.deepEqual(query(db, "改后内容"), ["campus/1"]);
    }
    index.merge([{ source: "campus", status: "ok", notices: [notice(2, "另一条")] }], true);
    for (const db of [index, reader]) assert.deepEqual(query(db, "新标题"), []);
  } finally {
    reader.close();
  }
});

test("正文状态按版本复用，栏目检查过期按当前时钟计算", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { index, dir } = await fixture(t);
  seedSoftware(index);
  index.merge([{ source: "campus", status: "ok", notices: [wechat] }, courses], true);
  const reader = new NoticeIndex(dir, { readOnly: true });
  try {
    assert.deepEqual(reader.status(), { partial: true, stale: false });
    index.save("courses/3", "已收录", []);
    assert.deepEqual(reader.status(), { partial: false, stale: false });
    const version = reader.revision("state");
    index.save("courses/3", "仅正文发生变化", []);
    assert.equal(reader.revision("state"), version);
    index.markStale("courses/3");
    assert.equal(reader.status().stale, true);
    index.save("courses/3", "恢复", []);
    assert.equal(reader.status().stale, false);
    t.mock.timers.tick(2 * pollInterval + 1);
    assert.equal(reader.status().stale, true);
  } finally {
    reader.close();
  }
});

test("旧版只读库无需迁移，后续可写启动补齐版本并保留正文", async t => {
  const { index, dir, restart } = await fixture(t);
  index.merge([courses], true);
  index.save("courses/3", "初版", []);
  const legacy = new DatabaseSync(join(dir, "notices.sqlite"));
  legacy.exec(`DROP TRIGGER notice_revision_INSERT; DROP TRIGGER notice_revision_UPDATE;
    DROP TRIGGER notice_revision_DELETE; DROP TABLE vector_changes; DROP TABLE notice_revision;`);
  const reader = new NoticeIndex(dir, { readOnly: true });
  const before = reader.revision("vectors");
  assert.equal(legacy.prepare("SELECT 1 FROM sqlite_schema WHERE name='notice_revision'").get(), undefined);
  legacy.close();
  const writer = restart();
  assert.equal(writer.read("courses/3")?.text, "初版");
  writer.save("courses/3", "改版", []);
  assert.notEqual(reader.revision("vectors"), before);
  assert.equal(reader.read("courses/3")?.text, "改版");
  assert.deepEqual(writer.vectorChanges(0), ["courses/3"]);
  reader.close();
});

test("校园别名双向命中，扩展词遵循栏目与发布日限制，原始关键词排名不变", async t => {
  const { index } = await fixture(t);
  const notices = ["本科生考试安排", "本科考试安排", "形势与政策", "补选", "退选", "补退选", "研究生招生考试"].map((s, i) => notice(i + 1, s));
  index.merge([{ source: "campus", status: "ok", notices }], true);
  for (const term of ["本科考试", "本科生考试", "本科生考试安排"]) {
    const hits = index.search({ terms: [term] });
    assert.deepEqual(new Set(hits.map(h => h.key)), new Set(["campus/1", "campus/2"]));
    assert.ok(hits[0].title.includes(term));
  }
  assert.deepEqual(index.search({ terms: ["形策"] })[0].matchedTerms, ["形势与政策"]);
  assert.equal(index.search({ terms: ["形策"], source: "courses" }).length, 0);
  assert.deepEqual(index.search({ terms: ["补退选"], to: "2026-12-05" }).map(h => h.title), ["退选", "补选"]);
  assert.equal(index.search({ terms: ["补退选"] })[0].ranks.relevance, 1);
});

test("BM25 优先完整短语，按实际片段补充召回，不向最新或别名路混入片段", async t => {
  const { index } = await fixture(t);
  const notices = [notice(1, "退课名额释放"), notice(2, "选课安排"), notice(3, "退课退课"), notice(4, "时间通知安排")];
  index.merge([{ source: "campus", status: "ok", notices }], true);
  index.save("campus/2", "课程介绍。".repeat(55) + "退课后不会立刻释放容量。", []);
  const hits = index.search({ terms: ["退课名额释放"] });
  assert.deepEqual(hits.map(h => [h.key, h.matchType]), [["campus/1", "exact"], ["campus/2", "partial"]]);
  assert.ok(hits.every(h => Number.isFinite(h.bm25) && h.bm25! < 0));
  assert.deepEqual(hits[1].matchedTerms, ["退课", "释放"]);
  assert.deepEqual(hits[1].ranks, { relevance: 2 });
  assert.match(hits[1].snippet, /释放容量/);
  assert.deepEqual(index.search({ terms: ["考试时间通知安排"] }), []);
  assert.deepEqual(index.search({ terms: ["退课退课退课"] }).map(h => h.key), ["campus/3"]);
  assert.equal(index.search({ terms: ["退课名额释放"], from: "2026-12-02", to: "2026-12-02" })[0].key, "campus/2");
});

test("相对周和助词不会生成跨词片段，保留完整原句和有效双字短语", async t => {
  const { index } = await fixture(t);
  const notices = ["往年的考试公告", "下周开会，另有考试", "上周考完的考试", "下周的考试安排", "退课后释放容量",
    "报名人数超过容量会自动抽签", "参加抽签的人名单"]
    .map((title, i) => notice(i + 1, title));
  index.merge([{ source: "campus", status: "ok", notices }], true);
  const hits = index.search({ terms: ["下周的考试安排"] });
  assert.deepEqual(hits.map(h => h.key), ["campus/4"]);
  assert.equal(hits[0].matchType, "exact");
  assert.deepEqual(index.search({ terms: ["下周考试安排的通知。"] }), []);
  const partial = index.search({ terms: ["退课的名额释放"] });
  assert.deepEqual(partial[0].matchedTerms, ["退课", "释放"]);
  const draw = index.search({ terms: ["选的人太多是拼手速还是抽签？"] });
  assert.deepEqual(draw.map(h => h.matchedTerms), [["人数", "抽签"]]);
});

test("长词包含标识时须完整命中，数字、缩写、课程代码及 FTS 运算符不做字符级模糊匹配", async t => {
  const { index } = await fixture(t);
  const notices = [notice(1, "CCF CSP 认证"), notice(2, "CCSP 考试"), notice(3, "CET 考试"),
    notice(4, "课程 CS101"), notice(5, "课程 CS1010")];
  index.merge([{ source: "campus", status: "ok", notices }], true);
  for (let i = 1; i <= 3; i++) index.save("campus/" + i, "统一报名，个人缴费，时间另行通知。", []);
  index.save("campus/4", "2026-12-13 123456789，2026年12月13日认证现场报名", []);
  index.save("campus/5", "2026-12-14 123456788，2026年12月14日第13次认证现场报名", []);
  const find = (term: string) => index.search({ terms: [term] }).map(h => h.key);
  assert.deepEqual(find("ＣＳＰ统一缴费截止"), ["campus/1"]);
  assert.deepEqual(find("CET"), ["campus/3"]);
  assert.deepEqual(find("CS101"), ["campus/4"]);
  assert.deepEqual(find("123456789"), ["campus/4"]);
  assert.deepEqual(find("2026-12-13"), ["campus/4"]);
  assert.deepEqual(find("2026年12月13日认证报名"), ["campus/4"]);
  for (const term of ['" OR "CSP', 'CSP*', 'title:CSP', 'NEAR(CET)', '"""', "12345678", "2026-12-1"]) {
    assert.deepEqual(find(term), []);
  }
});

test("相同文档长度下 BM25 权重为标题、附件、正文，同分按日期倒序", async t => {
  const { index } = await fixture(t);
  const notices = Array.from({ length: 10 }, (_, i) => notice(i + 1, i === 0 ? "校考" : "事项"));
  index.merge([{ source: "campus", status: "ok", notices }], true);
  index.save("campus/1", "计划", []);
  index.save("campus/2", "", [{ id: "file", name: "校考" }]);
  index.save("campus/3", "校考", []);
  index.save("campus/4", "校考", []);
  const hits = index.search({ terms: ["校考"] });
  assert.deepEqual(hits.map(h => h.key), ["campus/1", "campus/2", "campus/4", "campus/3"]);
  assert.ok(hits[0].bm25! < hits[1].bm25! && hits[1].bm25! < hits[2].bm25!);
  assert.equal(hits[2].bm25, hits[3].bm25);
  assert.equal(hits[2].ranks.latest, 1);
});

test("中文短词、全角、正文和附件名可检索，单字按 BM25 排序，日期含首尾", async t => {
  const { index } = await fixture(t);
  assert.deepEqual(index.status(), { partial: true, stale: false });
  const notices = Array.from({ length: 12 }, (_, i) => notice(i + 1, "校区通知"));
  notices.push(notice(15, "第 16 周考场安排"), notice(14, "ＣＣＦ CSP 报名"), wechat);
  index.merge([{ source: "campus", status: "ok", notices }, courses], true);
  index.save("campus/14", "认证地点见下表。", [{ name: "考场.xlsx", id: "example" }]);
  index.save("courses/3", "报名".repeat(150) + "补选结束时间", []);
  assert.deepEqual(index.search({ terms: ["cCfCsp", "考场", "考场"] }).map(hit => hit.key),
    ["campus/14", "campus/15"]);
  const short = index.search({ terms: ["考"] });
  assert.deepEqual(short.map(hit => hit.key), ["wechat/entrance-exam", "campus/15", "campus/14"]);
  assert.equal(short[1].ranks.latest, 1);
  assert.deepEqual(index.search({ terms: ["16周"], from: "2026-12-15", to: "2026-12-15" }).map(hit => hit.key), ["campus/15"]);
  assert.equal(index.search({ terms: ["考场"], source: "courses" }).length, 0);
  assert.equal(index.search({ terms: ["%' OR 1=1 --"] }).length, 0);
  assert.match(index.search({ terms: ["补选"] })[0].snippet, /补选结束时间/);
  assert.match(index.search({ terms: ["xlsx"] })[0].snippet, /考场.xlsx/);
  const latest = index.search({ terms: [] });
  assert.equal(latest.length, 10);
  assert.equal(latest[0].key, "campus/15");
  assert.deepEqual(index.read("wechat/entrance-exam"), { ...wechat, key: "wechat/entrance-exam", text: "", attachments: [] });
  assert.equal(index.read("campus/1234"), undefined);
});

test("学院列表的省略标题不会覆盖已同步的完整标题，真实改名仍会重新读取", async t => {
  const { index } = await fixture(t);
  const feed: Feed = { source: "ss-grad", status: "ok", notices: [notice(1, "复试成绩...", "ss-grad")] };
  const sync = createNoticeSync(index, {
    getFeeds: async () => [feed], getNoticeArchive: async () => [feed],
    getArticle: async ref => ({ ...ref, title: "复试成绩（学术型）公示", date: "2026-12-01", body: ["正文"], attachments: [] }),
  });
  await sync();
  assert.equal(index.search({ source: "software", terms: ["学术型"] })[0].title, "复试成绩（学术型）公示");
  assert.deepEqual(index.pending(), []);
  feed.notices[0].title = "复试结果...";
  index.merge([feed], false);
  assert.deepEqual(index.pending(), ["ss-grad/1"]);
});

test("首次同步先新后旧，最多两篇并发，正文保留表格行列，只收录附件名称和编号", async t => {
  const { index, restart } = await fixture(t);
  const campus: Feed = { source: "campus", status: "ok", notices: [wechat, notice(5, "考试安排")] };
  seedSoftware(index);
  let archiveCalls = 0, active = 0, peak = 0;
  const calls: string[] = [];
  const history = Promise.withResolvers<void>();
  const latest = Promise.withResolvers<void>();
  const sync = createNoticeSync(index, {
    getFeeds: async () => [campus, courses],
    getNoticeArchive: async () => {
      archiveCalls++;
      assert.ok(index.read("campus/5"));
      await history.promise;
      return [{ ...campus, notices: [...campus.notices, notice(2, "往期考试")] }, courses];
    },
    getArticle: async ref => {
      peak = Math.max(peak, ++active);
      calls.push(ref.id);
      await Promise.resolve();
      active--;
      if (ref.id === "5") latest.resolve();
      return {
        ...ref, title: "考试安排", date: "2026-12-05",
        body: [{ tag: "p", children: ["安排如", { tag: "strong", children: ["下"] }] },
          { tag: "table", children: [{ tag: "tr", children: [
            { tag: "td", children: ["12 月 17 日"] }, { tag: "td", children: ["教学楼"] },
          ] }] }],
        attachments: [{ id: "example", name: "第16周.xlsx", url: "https://example.com/never-fetch" }],
      };
    },
  });
  const task = Promise.all([sync(), sync()]);
  await latest.promise;
  await new Promise(resolve => setImmediate(resolve));
  assert.match(index.read("campus/5")!.text, /教学楼/);
  assert.equal(index.read("campus/2"), undefined);
  assert.equal(index.status().partial, true);
  history.resolve();
  await task;
  assert.equal(peak, 2);
  assert.equal(archiveCalls, 1);
  assert.deepEqual(calls, ["5", "3", "2"]);
  const restored = restart();
  assert.deepEqual(restored.status(), { partial: false, stale: false });
  assert.equal(restored.archiveDue(), false);
  assert.deepEqual(restored.pending(), []);
  assert.deepEqual(restored.read("campus/5"), {
    ...campus.notices[1], key: "campus/5", text: "安排如下\n12 月 17 日\t教学楼",
    attachments: [{ id: "example", name: "第16周.xlsx" }],
  });
});

test("进程重启后沿用已完成的归档，只重新读取未完成的正文，按首页响应时间开始下轮计时", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const { index, restart } = await fixture(t);
  const campus: Feed = { source: "campus", status: "ok", notices: [notice(4, "报名通知")] };
  index.merge([campus, courses], true);
  assert.equal(index.archiveDue(), true);
  seedSoftware(index);
  index.save("courses/3", "已收录", []);
  const restored = restart();
  assert.equal(restored.status().partial, true);
  let due = 0;
  const sync = createNoticeSync(restored, {
    getFeeds: async () => {
      t.mock.timers.tick(500);
      return [campus, courses];
    },
    getNoticeArchive: async () => assert.fail("不重复归档"),
    getArticle: async ref => {
      assert.equal(ref.id, "4");
      return { ...ref, title: "报名通知", date: "2026-12-04", body: ["已补齐"], attachments: [] };
    },
  });
  await sync(() => { due = Date.now() + pollInterval; });
  assert.equal(due, 600_500);
  assert.equal(restored.read("campus/4")?.text, "已补齐");
  assert.deepEqual(restored.status(), { partial: false, stale: false });
});

test("首页检查新增，历史缺页和失效不清空；过期正文失败保留上次内容，恢复后刷新并移除撤稿", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { index } = await fixture(t);
  const old = notice(1, "旧通知");
  const current = notice(2, "新通知");
  let campus: Feed = { source: "campus", status: "ok", notices: [old] };
  let failure = false;
  let edition = "第一版";
  let archives = 0;
  const calls: string[] = [];
  const sync = createNoticeSync(index, {
    getFeeds: async () => [campus, courses],
    getNoticeArchive: async () => {
      archives++;
      seedSoftware(index);
      return [campus, courses];
    },
    getArticle: async ref => {
      calls.push(ref.id);
      if (failure && ref.id === "2") throw new Error("正文暂不可用");
      return { ...ref, title: "通知", date: current.date, attachments: [], body: [edition], stale: failure };
    },
  });
  await sync();
  t.mock.timers.tick(pollInterval);
  campus = { ...campus, notices: [current] };
  await sync();
  assert.equal(archives, 1);
  assert.deepEqual(calls, ["3", "1", "2"]);
  assert.ok(index.read("campus/1"));
  assert.equal(index.read("campus/2")?.text, "第一版");
  t.mock.timers.tick(86_400_000);
  failure = true;
  edition = "第二版";
  campus = { ...campus, partial: true };
  await sync();
  assert.equal(archives, 2);
  assert.deepEqual(index.status(), { partial: true, stale: true });
  assert.equal(index.read("campus/2")?.text, "第一版");
  assert.equal(index.read("courses/3")?.text, "第一版");
  assert.ok(index.read("campus/1"));
  for (const status of ["stale", "unavailable"] as const) {
    campus = { source: "campus", status, notices: status === "stale" ? [current] : [] };
    await sync();
    assert.ok(index.read("campus/1"));
  }
  failure = false;
  campus = { source: "campus", status: "ok", notices: [current] };
  await sync();
  assert.deepEqual(index.status(), { partial: false, stale: false });
  assert.equal(index.read("campus/1"), undefined);
  assert.equal(index.read("campus/2")?.text, "第二版");
});

test("稀疏查询只访问倒排候选，编号追问和日期浏览不构建全文索引", async t => {
  const { index, dir } = await fixture(t);
  index.merge([{ source: "campus", status: "ok", notices: Array.from({ length: 24 },
    (_, i) => notice(i + 1, i ? "普通" : "形势与政策")) }], true);
  let visits = 0;
  const accepts = () => { visits++; return true; };
  assert.equal(index.search({ terms: [], key: "campus/1", accepts }).length, 1);
  assert.equal(visits, 1);
  assert.equal(index.search({ terms: [], source: "campus" }).length, 10);
  assert.equal(index.searchStats, undefined);
  for (const term of ["不存在", "形策", "政策"]) {
    visits = 0;
    const hits = index.search({ terms: [term], accepts });
    assert.equal(hits.length, term === "不存在" ? 0 : 1);
    assert.equal(visits, hits.length);
  }
  const db = new DatabaseSync(join(dir, "notices.sqlite"), { readOnly: true });
  for (const [where, name] of [["", "notices_date"], ["WHERE source='campus'", "notices_source_date"]]) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM notices ${where} ORDER BY date DESC, key DESC`).all();
    assert.ok(plan.some(row => String(row.detail).includes(name)));
    assert.ok(plan.every(row => !String(row.detail).includes("TEMP B-TREE")));
  }
  db.close();
});
