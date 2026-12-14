import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { noticeRef, type Feed } from "../src/lib/notices/feed.ts";
import { NoticeIndex } from "../src/lib/notices/index.ts";
import { extractFacts, deadlineAt } from "../src/lib/agent/proactive/facts.ts";
import type { Model } from "../src/lib/agent/model.ts";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "proactive-"));
  const index = new NoticeIndex(dir);
  t.after(async () => { index.close(); await rm(dir, { recursive: true, force: true }); });
  return { index, dir };
}

function feed(id: number, title = "CSP 报名", source: Feed["source"] = "campus"): Feed {
  return { source, status: "ok", notices: [{ title, source, date: "2026-12-14", url: noticeRef(source, String(id))!.url }] };
}

const facts = { topic: "CSP", courses: [], audience: [], action: "报名", start: "", event: "",
  deadline: "12月18日 17:00", evidence: ["CSP 报名"] };
const model: Model = async () => [{ type: "tool_use", name: "notice_facts", id: "1", input: facts }];

test("新鲜首页建立独立基线，归档、旧文修改、跨栏重复和正文缺失均静默", async t => {
  const { index, dir } = await fixture(t);
  index.merge([{ ...feed(1, "历史"), status: "unavailable", notices: [] }], false);
  index.merge([feed(1, "历史"), feed(2, "选课", "courses")], false);
  index.merge([feed(3, "历史归档")], true);
  index.merge([feed(1, "修改"), feed(4), feed(5, "CSP 报名", "courses")], false);
  for (const id of [1, 3, 5]) index.save(id === 5 ? "courses/5" : "campus/" + id, "正文", []);
  assert.deepEqual(index.readyEvents(Date.now()), []);
  index.save("campus/4", "12月18日 17:00", []);
  const second = new NoticeIndex(dir);
  try {
    assert.deepEqual(second.readyEvents(Date.now()).map(e => e.key), ["campus/4"]);
  } finally {
    second.close();
  }
  const article = index.read("campus/4")!;
  assert.deepEqual(await extractFacts(article, model), facts);
  await assert.rejects(extractFacts({ ...article, text: "" }, model), /原文/);
  assert.equal(deadlineAt(facts.deadline, article.date), Date.parse("2026-12-18T17:00+08:00"));
  index.processed(article.key);
  index.merge([feed(4)], false);
  assert.equal(index.readyEvents(Date.now()).length, 0);
});

test("截短标题按正文全名区分，微信链接不等正文", async t => {
  const { index } = await fixture(t);
  const school = (id: number) => feed(id, "学院关于...", "ss-undergrad");
  index.merge([school(1)], false);
  const item = school(5);
  item.notices[0].url = "https://mp.weixin.qq.com/s/abcd";
  index.merge([school(2), school(3), school(4), item], false);
  for (const id of [2,3,4]) index.save("ss-undergrad/" + id, "内容", [], id === 3 ? "乙" : "甲");
  assert.deepEqual(index.readyEvents(Date.now()).map(e => e.key), ["ss-undergrad/2","ss-undergrad/3","wechat/abcd"]);
});
