import assert from "node:assert/strict";
import { test } from "node:test";
import { createArticleReader, downloadAttachment, parseArticle } from "../backend/runtime/lib/notices/article.ts";
import { recognizeCaptcha } from "../backend/runtime/lib/notices/captcha.ts";
import { noticeOrigin, noticeRef } from "../frontend/src/lib/notices/feed.ts";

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
const captchaJpeg = Buffer.from([
  "/9j/4AAQSkZJRgABAgAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/",
  "2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAUADwDASIAAhEBAxEB/8QA",
  "HwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkK",
  "FhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXG",
  "x8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAEC",
  "AxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOE",
  "hYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD1bU7gw2CT",
  "yvsSKXMrqRgKpOTzwOmeelU7HxBdag3nQadiwERkE00nlvMMsAyR4J2/KD8xBwwwD3peNbe+bwvqFrameV5UBQIo+YBgXHAHOAT7jIxmsSzt7GbxDpMvh+bz",
  "Inh3am8DZCg48suT/wAtNxbr83XPFK+pzNq6TOp1/Wv7KsWu0tJrqEgMwxtRckAHceR1HQHkdutaDu5V4ZGSVZBmJsA5GP7vcg4PvnjpiuT8XTRweG5bUzKk",
  "gIRYzwXG5d2M8nDITx6j6V1EE9teiC6sZU2yFsOuCpbuCB369+w68VVtB7SsYV54ghAnQWCLbQOIJLlJFVombqNuPuhmVWJI+8cA4Nb7PLbwLJaRtN5hwIGz",
  "ndznLEnb757jHU88ReWSyw6xpJdU1W71LdFEVYh43ZW3Zx90BWJYdMHPUV1Go6iNGie685vKxjynIJD+mOvIycjrjJOOazUt7ig3J2EtdWk1G6uYXhmtZLVx",
  "HMY5Ay7GBw3IBByPTIH6XBDeRsyw3U0ihjnKKxB9DuIPp+dYWiarBLNdzxmS5nuG33P7rESjgIu89ABnGRzz0rahuLMoRJbKXVipMmwMee+TnPr75og7xve5",
  "q01silNq086BXjiwGDAgEEEHsc8VqzRhZJVTK5MJ3dTnfjOT9BRRRVg+n9dgmmJhspiqlpWVGBHBVhyP0H5VkZYakIFkdQJdhdThm+Y8k+vJ5oooQ6Q+yv5lu",
  "0UBP3rgOdvLZJ/8Aiv0FX9SVXguJiq+ZC6qp2g5HynBz9f8APNFFHUJfxERabdTNZ3RLZMQ3qT9Dwfy/U1TvnNteSQxhCi4xvjViBgcZIzRRTKilzs//2Q==",
].join(""), "base64");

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

test("本地模型识别校方 60x20 图形验证码并拒绝无效图片", async () => {
  assert.equal(await recognizeCaptcha(captchaJpeg), "6102");
  await assert.rejects(recognizeCaptcha(new Uint8Array([0, 1, 2, 3])));
});

test("附件下载自动取图、识别并提交验证码，错误后使用原会话重试", async () => {
  const article = parseArticle(html, ref);
  const bytes = new Uint8Array([80, 75, 3, 4, 20, 0]);
  const wrong = '<title>附件下载</title><h1>请输入验证码下载附件</h1><input name="codeValue"><p id="message">验证码错误，请重新输入。</p>';
  let images = 0, submissions = 0;
  const result = await downloadAttachment(article, "example-id", async (url, init) => {
    const target = String(url);
    const headers = new Headers(init?.headers);
    if (target === article.attachments[0].url) {
      assert.equal(headers.get("cookie"), null);
      assert.equal(headers.get("referer"), ref.url);
      return new Response('<title>附件下载</title><input name="codeValue">', {
        headers: { "content-type": "text/html;charset=UTF-8", "set-cookie": "JSESSIONID=mock-session; Path=/; HttpOnly" },
      });
    }
    if (target.startsWith(noticeOrigin + "/system/resource/js/filedownload/createimage.jsp?randnum=")) {
      images++;
      assert.equal(headers.get("referer"), ref.url);
      assert.equal(init?.redirect, "error");
      assert.equal(headers.get("cookie"), images === 1 ? "JSESSIONID=mock-session" : "JSESSIONID=rotated");
      return new Response(captchaJpeg, { headers: { "content-type": "image/jpeg;charset=UTF-8" } });
    }
    if (target.startsWith(article.attachments[0].url + "&codeValue=")) {
      submissions++;
      assert.equal(new URL(target).searchParams.get("codeValue"), "6102");
      assert.equal(headers.get("referer"), ref.url);
      assert.equal(headers.get("cookie"), submissions === 1 ? "JSESSIONID=mock-session" : "JSESSIONID=rotated");
      return submissions === 1
        ? new Response(wrong, {
          headers: { "content-type": "text/html;charset=UTF-8", "set-cookie": "JSESSIONID=rotated; Path=/; HttpOnly" },
        })
        : new Response(bytes, { headers: { "content-type": "application/octet-stream" } });
    }
    assert.fail("不应访问未校验地址：" + target);
  });
  assert.equal(images, 2);
  assert.equal(submissions, 2);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("content-disposition"), `attachment; filename*=UTF-8''${encodeURIComponent("第16周.xlsx")}`);
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), bytes);
});

test("自动验证连续失败后回退到当前附件的学校入口，不使用 HTML 给出的地址", async () => {
  const article = parseArticle(html, ref);
  const page = '<title>附件下载</title><h1>请输入验证码下载附件</h1><input name="codeValue"><a href="https://example.org/">下载</a>';
  let images = 0, submissions = 0;
  const response = await downloadAttachment(article, "example-id", async (url, init) => {
    const target = String(url);
    if (target === article.attachments[0].url) {
      return new Response(page, { headers: { "content-type": "text/html;charset=UTF-8", "set-cookie": "JSESSIONID=mock" } });
    }
    if (target.startsWith(noticeOrigin + "/system/resource/js/filedownload/createimage.jsp?randnum=")) {
      images++;
      assert.equal(new Headers(init?.headers).get("cookie"), "JSESSIONID=mock");
      return new Response(captchaJpeg, { headers: { "content-type": "image/jpeg" } });
    }
    if (target.startsWith(article.attachments[0].url + "&codeValue=6102")) {
      submissions++;
      return new Response(page, { headers: { "content-type": "text/html;charset=UTF-8" } });
    }
    assert.fail("不应访问未校验地址：" + target);
  });
  assert.equal(images, 4);
  assert.equal(submissions, 4);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("Location"), article.attachments[0].url);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.equal(response.headers.has("Set-Cookie"), false);
  assert.equal(response.headers.has("Content-Disposition"), false);
});

test("验证码图片不可用时保留原站入口", async () => {
  const article = parseArticle(html, ref);
  let calls = 0;
  const response = await downloadAttachment(article, "example-id", async () => {
    calls++;
    return new Response('<title>附件下载</title><h1>请输入验证码下载附件</h1><input name="codeValue">', {
      headers: { "content-type": "text/html;charset=UTF-8", "set-cookie": "JSESSIONID=mock" },
    });
  });
  assert.equal(calls, 2);
  assert.equal(response.status, 303);
  assert.equal(response.headers.get("Location"), article.attachments[0].url);
  assert.equal(response.headers.has("Set-Cookie"), false);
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
