import assert from "node:assert/strict";
import { test } from "node:test";
import { filterNotices, noticeFromPath, noticePath, noticeRef, type Feed } from "../frontend/src/lib/notices/feed.ts";
import { createFeedReader, parseNotices } from "../backend/runtime/lib/notices/server.ts";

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

test("学院六栏的列表、详情和返回路径按站点与栏目编号一一对应", () => {
  const sections = { "ss-undergrad": "1261", "ss-undergrad-files": "1301", "ss-grad": "1321",
    "ss-grad-files": "1351", "ss-events": "1371", "ss-results": "1381" } as const;
  for (const [source, section] of Object.entries(sections)) {
    const url = `https://ss.dlut.edu.cn/info/${section}/42.htm`;
    const path = `/notices/${source}/42`;
    assert.equal(noticePath(url), path);
    assert.deepEqual(noticeFromPath(path), { source, id: "42", url });
    assert.equal(noticePath(url.replace("ss.", "jxyxbzzx.")), null);
    assert.equal(noticePath(url + "?url=other"), null);
  }
  assert.equal(noticePath("https://ss.dlut.edu.cn/info/1389/42.htm"), null);
  assert.equal(noticeRef("constructor", "1"), null);
  assert.equal(noticeRef("software", "1"), null);
  assert.equal(noticeFromPath("/notices/ss-events/42/extra"), null);
});

test("学院列表只取标题，按当前页解析相对链接，截短标题相同仍保留两份公示", async () => {
  const row = (href: string) => `<section><div class="item"><a href="${href}">
    <div class="date fl">2024-03<span>30</span></div>
    <div class="txt fr"><h2>复试成绩...</h2><p>摘要</p></div></a></div></section>`;
  const first = row("../../info/1321/18831.htm") + '<a href="yjstz/1.htm">下页</a>';
  const read = createFeedReader(async url => new Response(String(url).endsWith("yjstz.htm")
    ? first : row("../../../info/1321/18821.htm")));
  const feed = await read("ss-grad", true);
  const feeds: Feed[] = [feed, { source: "campus", status: "ok", notices: parseNotices(fixture, "campus") }];
  assert.deepEqual(filterNotices(feeds, "software", "复试"), ["18831", "18821"].map(id => ({
    source: "ss-grad", date: "2024-03-30", title: "复试成绩...", url: `https://ss.dlut.edu.cn/info/1321/${id}.htm`,
  })));
  assert.equal(filterNotices(feeds, "ss-grad-files", "").length, 0);
  assert.throws(() => parseNotices(first + row("/info/1351/2.htm"), "ss-grad"), /不完整/);
});

test("原站转发的微信文章保留入口，不接受其他域名冒充", () => {
  const notices = parseNotices(fixture.replace("../info/1389/9923.htm", "https://mp.weixin.qq.com/s/article-demo")
    .replace("../info/1389/9773.htm", "https://mp.weixin.qq.com.example.com/s/untrusted"), "campus");
  assert.deepEqual(notices.map(n => n.url), ["https://mp.weixin.qq.com/s/article-demo"]);
});

test("先按来源筛选，再按时间倒序合并，去重且保留同日顺序，支持大小写无关搜索", () => {
  const campus = parseNotices(fixture, "campus");
  const courses = parseNotices(fixture.replaceAll("1389", "1156"), "courses");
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

test("单栏失败时保留其他栏，合并并发请求，5 分钟后失败沿用旧数据并可恢复", async (t) => {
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
  t.mock.timers.tick(299999);
  assert.deepEqual(await read("campus"), first);
  assert.equal(calls, 2);
  t.mock.timers.tick(1);
  assert.deepEqual(await read("campus"), { ...first, status: "stale" });
  assert.deepEqual(await read("campus"), first);
});

const paged = fixture + `
  <a href="kfqxq/3.htm">2</a><a href="kfqxq/1.htm">4</a>
  <a href="kfqxq/3.htm">下页</a><a href="kfqxq/1.htm">尾页</a>
  <a href="https://other.example/tzgg/kfqxq/6.htm">下页</a>
  <a href="kfqxq/5.htm?redirect=1">下页</a>`;

function historyPage(id: string) {
  return `<div class="l_text-wrapper_3">
    <span class="l_text_21"><a href="../../info/1389/${id}.htm">往期通知 ${id}</a></span>
    <span class="l_text_22">2025年2月1日</span></div>`;
}

test("首页仅加载最新通知，历史列表按原站倒序编号读取，两栏并行最多四个请求", async () => {
  const paths: string[] = [];
  let active = 0, peak = 0;
  const read = createFeedReader(async (input, init) => {
    const { pathname } = new URL(String(input));
    paths.push(pathname);
    assert.equal(init?.redirect, "error");
    peak = Math.max(++active, peak);
    await Promise.resolve();
    active--;
    const id = /\/(\d+)\.htm$/.exec(pathname)?.[1];
    const html = id ? historyPage(id) : paged;
    return new Response(pathname.includes("xkgl") ? html.replaceAll("kfqxq", "xkgl").replaceAll("1389", "1156") : html);
  });
  const latest = await read("campus");
  assert.equal(latest.notices.length, 2);
  assert.deepEqual(paths, ["/tzgg/kfqxq.htm"]);
  const [campus, duplicate, courses] = await Promise.all([read("campus", true), read("campus", true), read("courses", true)]);
  assert.equal(campus, duplicate);
  assert.equal(latest.notices.length, 2);
  assert.equal(paths.length, 8);
  assert.equal(new Set(paths).size, 8);
  assert.ok(peak <= 4);
  assert.deepEqual(campus.notices.slice(2).map(item => item.url),
    [3, 2, 1].map(n => `https://jxyxbzzx.dlut.edu.cn/info/1389/${n}.htm`));
  assert.match(courses.notices.at(-1)!.url, /\/info\/1156\/1\.htm$/);
  assert.equal(campus.partial, undefined);
});

test("历史页首次失败只影响该页，单页恢复后缓存一小时，过期加载失败时展示旧数据", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  t.mock.method(console, "warn", () => {});
  const calls: string[] = [];
  let fail = true;
  const read = createFeedReader(async input => {
    const file = new URL(String(input)).pathname.split("/").at(-1)!;
    calls.push(file);
    if (file === "2.htm" && fail) return new Response("故障", { status: 503 });
    return new Response(file === "kfqxq.htm" ? paged : historyPage(file[0]));
  });
  const partial = await read("campus", true);
  assert.equal(partial.partial, true);
  assert.equal(partial.notices.length, 4);
  fail = false;
  const complete = await read("campus", true);
  assert.equal(complete.notices.length, 5);
  assert.equal(complete.partial, undefined);
  assert.deepEqual(calls, ["kfqxq.htm", "3.htm", "2.htm", "1.htm", "2.htm"]);
  t.mock.timers.tick(600_000);
  assert.deepEqual(await read("campus", true), complete);
  assert.deepEqual(calls.slice(5), ["kfqxq.htm"]);
  fail = true;
  t.mock.timers.tick(3_000_000);
  assert.deepEqual(await read("campus", true), { ...complete, status: "stale" });
});

test("新增通知把原首页条目移到历史页时，立即刷新对应历史列表", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let published = false;
  const read = createFeedReader(async input => {
    if (String(input).endsWith("/kfqxq.htm")) {
      return new Response(historyPage(published ? "3" : "2") + '<a href="kfqxq/1.htm">下页</a>');
    }
    return new Response((published ? historyPage("2") : "") + historyPage("1"));
  });
  assert.equal((await read("campus", true)).notices.length, 2);
  t.mock.timers.tick(600_000);
  published = true;
  await read("campus");
  const archive = await read("campus", true);
  assert.deepEqual(archive.notices.map(n => n.title), ["往期通知 3", "往期通知 2", "往期通知 1"]);
});
