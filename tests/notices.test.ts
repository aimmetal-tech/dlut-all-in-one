import assert from "node:assert/strict";
import { test } from "node:test";
import { filterNotices, type Feed } from "../src/lib/notices/feed.ts";
import { createFeedReader, parseNotices } from "../src/lib/notices/server.ts";

const fixture = `
  <a href="zxq.htm" class="subnav">主校区</a>
  <div class="l_text-wrapper_3 flex-row justify-between">
    <span class="l_text_21"><a href="../info/1389/9923.htm" class="subnav">
      开发区校区第16周校内本科考试安排-2026年秋季
    </a></span>
    <span class="l_text_22">2026年12月09日</span>
  </div>
  <div class="l_text-wrapper_3 flex-row justify-between">
    <span class="l_text_21"><a href="../info/1389/9773.htm" class="subnav">第44次CCF  CSP认证（2026年12月13日考试）报名通知</a></span>
    <span class="l_text_22">2026年11月17日</span>
  </div>`;

test("只取通知正文链接，规范日期、空白及相对地址", () => {
  const notices = parseNotices(fixture, "campus");
  assert.equal(notices.length, 2);
  assert.deepEqual(notices[0], {
    source: "campus",
    title: "开发区校区第16周校内本科考试安排-2026年秋季",
    date: "2026-12-09",
    url: "https://jxyxbzzx.dlut.edu.cn/info/1389/9923.htm",
  });
  assert.match(notices[1].title, /CCF CSP/);
  const invalid = fixture.replace("2026年12月09日", "2026年2月30日").replace("../info/1389/9773.htm", "javascript:alert(1)");
  assert.throws(() => parseNotices(invalid, "courses"), /未找到/);
});

test("先按来源筛选，再按时间倒序合并，去重且保留同日顺序，支持大小写无关搜索", () => {
  const campus = parseNotices(fixture, "campus");
  const courses = parseNotices(fixture, "courses");
  const pinned = { ...courses[0], date: "2023-10-10", title: "本科生选课管理办法", url: "https://jxyxbzzx.dlut.edu.cn/info/1156/1044.htm" };
  const feeds: Feed[] = [
    { source: "courses", status: "ok", notices: [pinned, { ...courses[1], url: "https://jxyxbzzx.dlut.edu.cn/info/1156/123.htm" }] },
    { source: "campus", status: "ok", notices: [...campus, ...campus] },
  ];
  assert.deepEqual(filterNotices(feeds, "all", "").map(n => n.date), ["2026-12-09", "2026-11-17", "2023-10-10"]);
  assert.deepEqual(filterNotices(feeds, "campus", " csp "), [campus[1]]);
  assert.deepEqual(filterNotices(feeds, "courses", "选课"), [pinned]);
  assert.deepEqual(filterNotices(feeds, "all", "不存在"), []);
});

test("单栏失败时保留其他栏，合并并发请求，10 分钟后失败沿用旧数据并可恢复", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10000 });
  t.mock.method(console, "warn", () => {});
  let calls = 0;
  const read = createFeedReader(async (url) => {
    calls++;
    if (String(url).includes("xkgl")) return new Response("", { status: 503 });
    return new Response(calls === 3 ? "<html>维护中</html>" : fixture);
  });
  const [first, other, duplicate] = await Promise.all([read("campus"), read("courses"), read("campus")]);
  assert.equal(first.status, "ok");
  assert.equal(other.status, "unavailable");
  assert.equal(duplicate, first);
  t.mock.timers.tick(599999);
  assert.deepEqual(await read("campus"), first);
  assert.equal(calls, 2);
  t.mock.timers.tick(1);
  assert.deepEqual(await read("campus"), { ...first, status: "stale" });
  assert.deepEqual(await read("campus"), first);
});
