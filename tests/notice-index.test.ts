import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { noticeRef, type Feed, type Notice, type Source } from "../src/lib/notices/feed.ts";
import { NoticeIndex, pollInterval } from "../src/lib/notices/index.ts";
import { createNoticeSync } from "../src/lib/notices/sync.ts";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "dlut-notices-"));
  let index = new NoticeIndex(dir);
  t.after(async () => {
    index.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { index, restart() {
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

test("校园别名双向命中，扩展词遵循栏目与发布日限制，原始关键词排名不变", async t => {
  const { index } = await fixture(t);
  const notices = ["本科生考试安排", "本科考试安排", "形势与政策", "补选", "退选", "补退选"].map((s, i) => notice(i + 1, s));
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

test("中文短词、全角、正文和附件名可检索，多词按覆盖和标题命中排序，日期含首尾", async t => {
  const { index } = await fixture(t);
  assert.deepEqual(index.status(), { partial: true, stale: false });
  const notices = Array.from({ length: 12 }, (_, i) => notice(i + 1, "校区通知"));
  notices.push(notice(15, "第 16 周考场安排"), notice(14, "ＣＣＦ CSP 报名"), wechat);
  index.merge([{ source: "campus", status: "ok", notices }, courses], true);
  index.save("campus/14", "认证地点见下表。", [{ name: "考场.xlsx", id: "example" }]);
  index.save("courses/3", "报名".repeat(150) + "补选结束时间", []);
  assert.deepEqual(index.search({ terms: ["cCfCsp", "考场", "考场"] }).map(hit => hit.key),
    ["campus/14", "campus/15"]);
  assert.deepEqual(index.search({ terms: ["考"] }).map(hit => hit.key), ["campus/15", "wechat/entrance-exam", "campus/14"]);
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

test("首次同步先新后旧，最多两篇并发，正文保留表格行列，只收录附件名称和编号", async t => {
  const { index, restart } = await fixture(t);
  const campus: Feed = { source: "campus", status: "ok", notices: [wechat, notice(5, "考试安排")] };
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
