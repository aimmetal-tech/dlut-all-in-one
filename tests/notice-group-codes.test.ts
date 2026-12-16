import assert from "node:assert/strict";
import { test } from "node:test";
import { parseArticle } from "../backend/runtime/lib/notices/article.ts";
import { groupCodes } from "../backend/runtime/lib/notices/group-codes.ts";
import { noticeRef } from "../frontend/src/lib/notices/feed.ts";

// 合成 PNG，分别编码 qm.qq.com/q/example、飞书群邀请和飞书表单，均无真实邀请令牌。
const qq = "iVBORw0KGgoAAAANSUhEUgAAACUAAAAlAQMAAAD/ULJAAAAABlBMVEUAAAD///+l2Z/dAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAxUlEQVQImWP4/////x8MmOQHQc4DFQzfL/fEVzB8CZW7WMHwJcYLRIbpXKxg+H53dnwFwwfRUIcKhv9/7v3/wfCNpWlLBcOnZXFLfjD8k7659QfD118ezBUMXwLl5SsYfi2vdKhg+NzvV1vB8HWBaG4Fw1/p/Nc/GD7YV6T8YPh8d9LkCoZP+eqdPxg+HLNl+MHw/6thMcgNasE/GL5fMS37wfAlXInpB8OXoKl2Pxi+RImqVDB8v7F+YQXDB+EJztjcDyYBZex9UKcMMkMAAAAASUVORK5CYII=";
const feishu = "iVBORw0KGgoAAAANSUhEUgAAAC0AAAAtAQMAAAAA1HDZAAAABlBMVEUAAAD///+l2Z/dAAAACXBIWXMAAAPoAAAD6AG1e1JrAAABHklEQVQYlW3QTyiDcRzH8U/PJPUksRwoe7TaVZSSFI5akn+PUPa44KYNtW9SllKjxMmai8SFSCkXRS4iRZtdVlpuU5o87Ge/78N4tFz3vrzub9iFGEUxa67KLgkyFRl/IogRZ0+cIEYzrwWM6GGcIBNdDwbBrNb1ToL926AtMnKR+dAxgzPrA4+Er7VBrZvw/XK/ssuQ6pbbRfg8OEvcEbJJ69lDMLM3lUHG++ZCaZjwE/DsNBMsdULzEuwj63SPIZeuG4cY+Te9w0uwqmqNdoK5r25sM+Tw9IlCsFuU2TBB1LVNRQnW3Gr9BeOjt9VVwrBzwfQMwdRSsX6CjDWV+xnCFzh3EETfsj/NEGO3+UmCTAqlgmE6HW4fFf/yzx/ZMq/wMIMYRQAAAABJRU5ErkJggg==";
const form = "iVBORw0KGgoAAAANSUhEUgAAACkAAAApAQMAAACSrpK1AAAABlBMVEUAAAD///+l2Z/dAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAA+UlEQVQYlWP4DwINDFipD6IH17A3MHy/V3T1ewPDlzi7qeINDF8CImtBVOiMXPEGhu/XgqZ+B6kMDWFvYPj/Mbn/fwPDd6cfAuYNDF9X8D7ub2D47/p65f4Ghk9ZJxTfNzB8nydba97A8CPb6PX+BoaPPCUL/RsYfqlKKP5vYPh26jRvfgPD30/J+v0NDL8vqCatb2D4ZFEe9byB4fulbVfVGxg+ptzR629g+HvTn6m/geHPwsR15Q0MH25smlDfwPD/U+vx+AaGDwKrp+qDXK24PR/kXNsC9QaGL7GXjug3MHyJKboT38Dw/dYtVZD/RFYzbsfhdwgFALCHnQGVcjaLAAAAAElFTkSuQmCC";
// 看似 QQ 的其他域名 qm.qq.com.example.org。
const other = "iVBORw0KGgoAAAANSUhEUgAAACUAAAAlAQMAAAD/ULJAAAAABlBMVEUAAAD///+l2Z/dAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAxklEQVQImWP4/////x8MmOQHwTCHCobvV4LvVzB8ibILrGD4EiR1sYLhS0zbxQqG7zdl4isYPoiGOlQw/P8YXf+D4UvPhVsVDF+3fHGvYPhw42fND4bvtSLzKxi+tH7Q/MHwdQ3bnQqGj5NumFQw/PmzlA+kvlbpB8Ov59oVPxi+3E5e+oPhr3bC1B8Mv70VGX8w/P8mX1DB8EFoW9APhu+XvhX9YPgS78z6g+FLEJMyyCU7cysYvt8td/rB8EFYjwub+8EkAIEWf+rIl8ABAAAAAElFTkSuQmCC";
const origin = "https://ss.dlut.edu.cn";

function article(body: string) {
  return parseArticle(`<form><div class="header"><h2>竞赛通知</h2><div>2026-11-22</div></div>
    <div id="vsb_content">${body}</div></form>`, noticeRef("ss-events", "42")!);
}

function image(png: string) {
  return new Response(Buffer.from(png, "base64"), { headers: { "content-type": "image/png" } });
}

test("按原图识别咨询群与飞书群，同段表单、重复配图及站外图片不展示", async () => {
  const notice = article(`
    <p>123456789 院级报名群</p><p><strong>校攀登杯咨询群：</strong></p>
    <p><img src="/qq.png"><img src="/form.png" alt="飞书群二维码"></p>
    <p><img src="/qq.png"></p><p>答疑飞书群：</p><p><img src="/feishu.png"></p>
    <img src="https://other.example/qr.png">`);
  const seen: string[] = [];
  const request: typeof fetch = async (url, init) => {
    seen.push(String(url));
    assert.equal(init?.redirect, "error");
    assert.equal(init?.headers, undefined);
    return image(String(url).endsWith("qq.png") ? qq : String(url).endsWith("form.png") ? form : feishu);
  };
  const first = groupCodes(notice, request);
  assert.equal(groupCodes(notice, request), first);
  assert.deepEqual(await first, [
    { src: origin + "/qq.png", label: "QQ · 校攀登杯咨询群" },
    { src: origin + "/feishu.png", label: "答疑飞书群" },
  ]);
  assert.deepEqual(seen, ["/qq.png", "/form.png", "/feishu.png"].map(path => origin + path));
});

test("下方图注可标明群名，失效、过大或无法解码的图片不阻塞同篇其他群码", async () => {
  const notice = article(`<p>QQ 群二维码：</p><img src="/broken"><img src="/large"><img src="/missing">
    <p><img src="/good"></p><p>大学物理实验课程QQ群</p>`);
  const result = await groupCodes(notice, async url => {
    if (url === origin + "/broken") return image("bad");
    if (url === origin + "/missing") throw new Error("offline");
    const response = image(qq);
    if (url === origin + "/large") response.headers.set("content-length", "8000000");
    return response;
  });
  assert.deepEqual(result, [{ src: origin + "/good", label: "大学物理实验课程QQ群" }]);
});

test("纯文字群号不会生成二维码，非群邀请不因图片标题而入选", async () => {
  assert.deepEqual(await groupCodes(article("<p>QQ群号 123456789</p>"), async () => assert.fail()), []);
  const notice = article('<p>飞书群二维码：</p><img src="/survey.png"><img alt="QQ群" src="/other.png">');
  assert.deepEqual(await groupCodes(notice, async url => image(url === origin + "/survey.png" ? form : other)), []);
});
