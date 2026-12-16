import assert from "node:assert/strict";
import { test } from "node:test";
import { createArticleReader, downloadAttachment, parseArticle } from "../src/lib/notices/article.ts";
import { noticeOrigin, noticeRef } from "../src/lib/notices/feed.ts";

const ref = noticeRef("campus", "9923")!;
const download = "/system/_content/download.jsp?urltype=news.DownloadAttachUrl&owner=123&wbfileid=example-id";
const file = `<span class="c_text_35">附件【<a href="${download.replaceAll("&", "&amp;")}">第16周.xlsx</a>】</span>`;
const html = `<form><span class="c_text_34"> 第16周考试安排 </span>
  <span class="c_text_35">日期：2026-12-09 11:00:14</span>
  <div id="vsb_content"><div class="v_news_content">
    <p style="text-align:center;color:red"><b>考场</b><a href="../../index.htm">首页</a></p>
    <table><tr><td colspan="2" rowspan="3">教学楼</td></tr></table>
    <img src="../../images/room.png" alt="考场图" onerror="unsafe()">
    <img src="https://other.example/tracker"><script>unsafe()</script>
    <iframe src="https://other.example/">unsafe</iframe><a href="javascript:unsafe()">提示</a>
  </div></div>${file}</form>`;

test("站内正文保留表格、校内配图和链接，剔除脚本、事件属性与危险链接", () => {
  const article = parseArticle(html, ref);
  assert.equal(article.title, "第16周考试安排");
  assert.equal(article.date, "2026-12-09");
  const content = JSON.stringify(article.body);
  assert.match(content, /"tag":"table"/);
  assert.match(content, /"colSpan":2/);
  assert.match(content, /"rowSpan":3/);
  assert.match(content, /"align":"center"/);
  assert.ok(content.includes(noticeOrigin + "/images/room.png"));
  assert.ok(content.includes(noticeOrigin + "/index.htm"));
  assert.match(content, /提示/);
  assert.doesNotMatch(content, /unsafe|javascript:|iframe|other\.example|onerror|color:red/);
  assert.throws(() => parseArticle("<html>维护中</html>", ref), /正文/);
});

test("学院详情识别带编号的正文、图文与文末附件，拒绝另一校方站点的图片和附件", async () => {
  const ref = noticeRef("ss-grad-files", "26831")!;
  const article = parseArticle(`<form><div class="header"><h2>学位表格</h2><div>2025-05-23&nbsp;点击</div></div>
    <div id="vsb_content_501"><div class="v_news_content"><p>相关表格</p>
      <img src="/virtual_attach_file.vsb?id=1"><img src="${noticeOrigin}/unrelated.png">
      <a href="https://gs.dlut.edu.cn/">研究生院</a></div></div>
    ${file}${file.replace("/system/", noticeOrigin + "/system/").replace("example-id", "other")}</form>`, ref);
  assert.equal(article.title, "学位表格");
  assert.equal(article.date, "2025-05-23");
  assert.match(JSON.stringify(article.body), /ss\.dlut\.edu\.cn\/virtual_attach_file/);
  assert.match(JSON.stringify(article.body), /gs\.dlut\.edu\.cn/);
  assert.doesNotMatch(JSON.stringify(article.body), /unrelated/);
  assert.equal(article.attachments.length, 1);
  const res = await downloadAttachment(article, "example-id", async (url, init) => {
    assert.equal(url, "https://ss.dlut.edu.cn" + download);
    assert.equal(new Headers(init?.headers).get("referer"), ref.url);
    return new Response('<title>附件下载</title><input name="codeValue">', { headers: { "Content-Type": "text/html" } });
  });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "https://ss.dlut.edu.cn" + download);
});

test("同一附件只保留一次，拒绝跨域链接和非本通知的下载编号", async () => {
  const foreign = file.replace("/system/", "https://other.example/system/").replace("example-id", "foreign");
  const article = parseArticle(html + file + foreign, ref);
  assert.deepEqual(article.attachments, [{ id: "example-id", name: "第16周.xlsx", url: noticeOrigin + download }]);
  const missing = await downloadAttachment(article, "foreign", async () => assert.fail("不应访问原站"));
  assert.equal(missing.status, 404);
});

test("下载使用原始文件名和响应字节，原站错误页不会被当作附件保存", async () => {
  const article = parseArticle(html, ref);
  const bytes = new Uint8Array([80, 75, 3, 4, 20, 0]);
  const result = await downloadAttachment(article, "example-id", async (url, init) => {
    assert.equal(String(url), noticeOrigin + download);
    assert.equal(new Headers(init?.headers).get("referer"), ref.url);
    assert.equal(init?.redirect, "error");
    return new Response(bytes);
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("content-disposition"), `attachment; filename*=UTF-8''${encodeURIComponent("第16周.xlsx")}`);
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
  await assert.rejects(downloadAttachment(article, "example-id", async () =>
    new Response("<html>校验失败</html>", { headers: { "content-type": "text/html;charset=UTF-8" } })), /附件不可用/);
});

test("校方要求手动验证时只打开当前附件的学校入口，不使用 HTML 给出的地址", async () => {
  const article = parseArticle(html, ref);
  const response = await downloadAttachment(article, "example-id", async () => new Response(
    '<title>附件下载</title><h1>请输入验证码下载附件</h1><input name="codeValue"><a href="https://example.org/">下载</a>',
    { headers: { "content-type": "text/html;charset=UTF-8", "set-cookie": "JSESSIONID=mock" } },
  ));
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("Location"), article.attachments[0].url);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal(response.headers.has("Set-Cookie"), false);
  assert.equal(response.headers.has("Content-Disposition"), false);
});

test("正文并发请求合并，五分钟过期后失败回退，首次失败不缓存", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let calls = 0;
  const read = createArticleReader(async () => {
    calls++;
    return calls === 1 || calls === 3 ? new Response("", { status: 503 }) : new Response(html);
  });
  await assert.rejects(read(ref));
  const [article, same] = await Promise.all([read(ref), read(ref)]);
  assert.equal(article, same);
  t.mock.timers.tick(299_999);
  assert.equal(await read(ref), article);
  assert.equal(calls, 2);
  t.mock.timers.tick(1);
  assert.deepEqual(await read(ref), { ...article, stale: true });
  assert.deepEqual(await read(ref), article);
});
