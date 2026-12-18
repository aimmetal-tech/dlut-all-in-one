import assert from "node:assert/strict";
import { test } from "node:test";
import { filterNotices, noticeFromPath, noticePath, noticeRef, type Feed } from "../frontend/src/lib/notices/feed.ts";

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

test("先按来源筛选，再按时间倒序合并，去重且保留同日顺序，支持大小写无关搜索", () => {
  const campus = [
    {source:"campus",date:"2026-12-09",title:"第16周本科考试安排",url:"https://jxyxbzzx.dlut.edu.cn/info/1389/9923.htm"},
    {source:"campus",date:"2026-11-17",title:"CSP 认证报名",url:"https://jxyxbzzx.dlut.edu.cn/info/1389/9773.htm"},
  ] as const;
  const courses = campus.map(row=>({...row,source:"courses" as const,url:row.url.replace("/1389/","/1156/")}));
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
