import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { noticeRef, type Feed } from "../src/lib/notices/feed.ts";
import { NoticeIndex } from "../src/lib/notices/index.ts";
import { extractFacts, deadlineAt } from "../src/lib/agent/proactive/facts.ts";
import type { Model } from "../src/lib/agent/model.ts";
import { PushStore } from "../src/lib/agent/proactive/store.ts";
import { personalReason, followsNotice } from "../src/lib/agent/proactive/match.ts";
import { manageFollow } from "../src/lib/agent/proactive/follow.ts";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "proactive-"));
  const index = new NoticeIndex(dir);
  const store = new PushStore(dir);
  t.after(async () => { store.db.close(); index.close(); await rm(dir, { recursive: true, force: true }); });
  return { index, dir, store };
}

function feed(id: number, title = "CSP 报名", source: Feed["source"] = "campus"): Feed {
  return { source, status: "ok", notices: [{ title, source, date: "2026-12-14", url: noticeRef(source, String(id))!.url }] };
}

const facts = { topic: "CSP", courses: [], audience: [], action: "报名", start: "", event: "",
  deadline: "12月18日 17:00", evidence: ["CSP 报名"] };
const model: Model = async () => [{ type: "tool_use", name: "notice_facts", id: "1", input: facts }];

const now = Date.parse("2026-12-14T12:00+08:00");
test("关注需同账号同端确认，支持一次、指定日期、学期与取消", async t => {
  const { store } = await fixture(t);
  const ask = (q: string) => manageFollow(store,"a","qq",q,now);
  assert.match(ask("下次有 CSP 报名通知告诉我。")!, /仅下次/);
  manageFollow(store,"a","web","确认",now);
  manageFollow(store,"b","qq","确认",now);
  assert.equal(store.follows("a",now).length,0);
  ask("确认");
  const item = store.follows("a",now)[0];
  assert.equal(item.text,"CSP 报名");
  assert.ok(item.once);
  assert.ok(await followsNotice(item,{...feed(1).notices[0],key:"k",attachments:[],text:""}, facts,model));
  ask("取消关注 CSP");
  ask("确认");
  assert.equal(store.follows("a",now).length,0);
  assert.match(ask("关注本学期选课")!, /2027-01-10/);
  ask("确认");
  ask("关注比赛截至12月15日");
  ask("确认");
  assert.equal(store.follows("a",now).length,2);
  assert.equal(store.follows("a",now+2*86400000).length,1);
});

test("年级、课程和培养层次本地匹配，过期学期和附件未知不推", async t => {
  const { store } = await fixture(t);
  store.preferences("a",{ level:"本科生", major:"", preferences:"" });
  store.snapshot("a","20241234");
  const profile = store.profile("a");
  assert.ok(!JSON.stringify(profile).includes("1234"));
  const enrollment = { ...facts, topic:"选课", audience:["2024级","本科生"] };
  assert.equal(personalReason(profile,enrollment,now),"面向你的年级");
  assert.equal(personalReason(store.profile("b"),enrollment,now),undefined);
  const exam = { ...enrollment, topic:"本科考试安排", action:"核对附件" };
  assert.equal(personalReason(profile,exam,now),undefined);
  profile.term = { start:"2026-09-01",end:"2027-01-10",courses:["CS101"] };
  const course = { ...exam, courses:["CS101"] };
  assert.equal(personalReason(profile,course,now),"匹配你的课程");
  assert.equal(personalReason(profile,course,now+90*86400000),undefined);
  assert.equal(personalReason(profile,{...course,audience:["研究生"]},now),undefined);
  store.clearSchool("a");
  assert.equal(store.profile("a").year,undefined);
});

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
