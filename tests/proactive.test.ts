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
import { claim, processEvents, receipt } from "../src/lib/agent/proactive/delivery.ts";
import { handleQQ, validQQ } from "../src/lib/agent/proactive/qq.ts";

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis:["Date"], now });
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
const bot = "12345678", qq = "23456789";

test("QQ 号直接绑定最近接入的机器人，重复绑定和换号不会覆盖现有关系", async t => {
  const { store } = await fixture(t);
  for (const value of [null,12345,"012345","1234","1234567890123","12345a"]) assert.ok(!validQQ(value));
  assert.ok(validQQ("12345") && validQQ("123456789012"));
  assert.equal(store.bind("a",qq,now),"no-bot");
  const seen = store.db.prepare("INSERT OR REPLACE INTO robots VALUES(?,?)");
  seen.run(bot,now);
  seen.run("87654321",now-1);
  assert.equal(store.bind("a",qq,now),"bound");
  const first = store.binding("a")!;
  assert.equal(first.bot,bot);
  assert.equal(first.enabled,1);
  assert.equal(first.since,now);
  seen.run("87654321",now+1);
  assert.equal(store.bind("a",qq,now+1),"already-bound");
  assert.equal(store.bind("a","34567890",now+1),"already-bound");
  assert.equal(store.bind("b",qq,now+1),"occupied");
  assert.deepEqual(store.binding("a"),first);
  assert.equal(store.binding("b"),undefined);
  store.unlink("a");
  assert.equal(store.bind("a",qq,now+2),"bound");
  assert.equal(store.binding("a")?.bot,"87654321");
  assert.notEqual(store.binding("a")?.version,first.version);
});

test("升级清除旧绑定码，保留暂停的绑定、关注和已发送的对话", async t => {
  const { store,dir,index } = await fixture(t);
  t.mock.property(process,"env",{...process.env,DLUT_QQ_TOKEN:crypto.randomUUID()});
  store.db.exec(`
    CREATE TABLE codes (user TEXT PRIMARY KEY, digest TEXT UNIQUE, expires INTEGER, bot TEXT, qq TEXT);
    INSERT INTO codes VALUES ('b','old',${now+10000},NULL,NULL);
    INSERT INTO bindings VALUES ('a','${bot}','${qq}','version',0,${now});
    INSERT INTO messages VALUES ('item','a','${bot}','${qq}','旧提问','[]','1','sent',${now});
  `);
  store.change("a","",{text:"CSP",once:false,until:""},now);
  const next = new PushStore(dir);
  try {
    const retired = await handleQQ(new Request("http://localhost/api/internal/qq/bind",{
      method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+process.env.DLUT_QQ_TOKEN},
      body:JSON.stringify({bot,qq,code:"DLUT-0123456789ABCDEF"}),
    }),"bind",()=>next,()=>index);
    assert.deepEqual(await retired.json(),{ok:false});
    assert.equal(next.db.prepare("SELECT 1 FROM sqlite_master WHERE name='codes'").get(),undefined);
    assert.equal(next.binding("a")?.enabled,0);
    assert.equal(next.binding("a")?.version,"version");
    assert.equal(next.follows("a")[0].text,"CSP");
    assert.equal(next.db.prepare("SELECT question FROM messages WHERE user='a'").get()?.question,"旧提问");
  } finally { next.db.close(); }
});

test("QQ 独立鉴权、编号追问、引用旧推送、重复投递与解绑", async t => {
  const {store,index} = await fixture(t);
  const previous = process.env.DLUT_QQ_TOKEN;
  process.env.DLUT_QQ_TOKEN = crypto.randomUUID();
  t.after(() => {
    if (previous === undefined) delete process.env.DLUT_QQ_TOKEN;
    else process.env.DLUT_QQ_TOKEN = previous;
  });
  bind(store);
  store.change("a","",{text:"CSP",once:false,until:""},now);
  index.merge([feed(1,"静默")],false);
  index.merge([feed(2),feed(3,"CSP 报名第二轮")],false);
  for (const id of [2,3]) index.save("campus/"+id,facts.deadline,[]);
  await processEvents(store,index,model);
  const job = claim(store,index,bot)!;
  receipt(store,bot,job.id,"sent","100");
  const chat = (text:string, message:string, reply?:string, token=process.env.DLUT_QQ_TOKEN) =>
    handleQQ(new Request("http://localhost/api/internal/qq/chat",{
      method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+token},
      body: JSON.stringify({text,message,reply,bot,qq}),
    }),"chat",()=>store,()=>index,()=>({index,model:async ({onText,messages})=>{
      const answer = JSON.stringify(messages).includes("第二轮") ? "第二轮[1]" : "第一轮[1]";
      onText(answer);
      return [{type:"text",text:answer}];
    }}));
  assert.equal((await chat("怎么报名","1",undefined,"invalid")).status,401);
  const first = await (await chat("怎么报名","1")).json();
  assert.match(first.text,/请回复编号/);
  assert.equal(await (await chat("怎么报名","1")).json(),null);
  receipt(store,bot,first.id,"sent","101");
  const second = await (await chat("第 2 条怎么报名","2")).json();
  assert.match(second.text,/第二轮/);
  receipt(store,bot,second.id,"sent","102");
  assert.match((await (await chat("第1条怎么报名","3","100")).json()).text,/第一轮/);
  store.unlink("a");
  assert.equal(await (await chat("我的学号","4")).json(),null);
});
function bind(store: PushStore, user = "a", number = qq) {
  store.db.prepare("INSERT OR IGNORE INTO robots VALUES(?,?)").run(bot,now);
  assert.equal(store.bind(user,number,now),"bound");
}

test("跨用户隔离、夜间合并、领取互斥和成功回执", async t => {
  const {store,index} = await fixture(t);
  bind(store);
  bind(store,"b","34567890");
  store.change("a","",{ text:"CSP 报名",once:true,until:"" },now);
  store.change("a","",{ text:"CSP",once:false,until:"" },now);
  index.merge([feed(1,"基线")],false);
  index.merge([feed(2),feed(3,"CSP 报名第二轮")],false);
  for (const id of [2,3]) index.save("campus/"+id,facts.deadline,[]);
  const discovered = index.readyEvents(now)[0].discovered;
  let calls = 0;
  await processEvents(store,index,async args => { calls++; return model(args); },now);
  assert.equal(calls,2);
  assert.equal(claim(store,index,bot,now+10*3600000),undefined);
  const morning = now+20*3600000;
  const job = claim(store,index,bot,morning)!;
  assert.equal(job.qq,qq);
  assert.match(job.text,/2\. CSP/);
  assert.equal(claim(store,index,bot,morning),undefined);
  receipt(store,bot,job.id,"failed",null,morning);
  assert.equal(claim(store,index,bot,morning+50),undefined);
  const retry = claim(store,index,bot,morning+60000)!;
  receipt(store,bot,retry.id,"sent","101",morning+61000);
  assert.equal(store.follows("a",morning).length,1);
  assert.equal(claim(store,index,bot,discovered+86400000),undefined);
  store.unlink("a");
  assert.equal(store.binding("a"),undefined);
  assert.equal(store.follows("a",morning).length,1);
  assert.equal(store.db.prepare("SELECT 1 FROM messages").get(),undefined);
});

test("结果未知不重发，撤稿、取消关注与离线超时在领取时过滤", async t => {
  const {store,index} = await fixture(t);
  bind(store);
  store.change("a","",{ text:"CSP",once:true,until:"" },now);
  index.merge([feed(1,"历史")],false);
  for (const id of [2,3,4,5]) {
    index.merge([feed(id,"CSP 报名 "+id)],false);
    index.save("campus/"+id,facts.deadline,[]);
    await processEvents(store,index,model,now);
    if (id === 2) {
      const job = claim(store,index,bot,now)!;
      receipt(store,bot,job.id,"unknown",null,now);
      assert.ok(store.follows("a",now)[0].once);
    }
    if (id === 3) index.merge([feed(1,"历史")],true);
    if (id === 4) {
      store.change("a",store.follows("a",now)[0].id);
      store.change("a","",{ text:"CSP",once:true,until:"" },now);
    }
    assert.equal(claim(store,index,bot,id === 5 ? Date.now()+86400001 : now),undefined);
  }
});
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
  assert.equal(deadlineAt("1月3日 12:00", article.date), Date.parse("2027-01-03T12:00+08:00"));
  index.processed(article.key);
  index.merge([feed(4)], false);
  assert.equal(index.readyEvents(Date.now()).length, 0);
});

test("重启后复用提取结果，单条复杂关注复核失败不阻塞其他用户，已截止不发", async t => {
  const {store,index,dir} = await fixture(t);
  bind(store);
  bind(store,"b","34567890");
  store.change("a","",{text:"只看学院代缴的认证通知",once:false,until:""},now);
  store.change("b","",{text:"CSP",once:false,until:""},now);
  index.merge([feed(1,"静默")],false);
  index.merge([feed(2)],false);
  index.save("campus/2","12月14日 13:00",[]);
  await processEvents(store,index,async args => {
    if (args.tools[0].name === "matches") throw new Error("模拟失败");
    return [{type:"tool_use",name:"notice_facts",id:"1",input:{...facts,deadline:"12月14日 13:00"}}];
  });
  const next = new PushStore(dir);
  try {
    assert.equal(claim(next,index,bot)?.qq,"34567890");
    let calls = 0;
    await processEvents(next,index,async args => {
      assert.equal(args.tools[0].name,"matches");
      calls++;
      return [{type:"tool_use",name:"matches",id:"2",input:{match:true}}];
    });
    assert.equal(calls,1);
    assert.equal(claim(next,index,bot,now+3600000),undefined);
    assert.equal(next.db.prepare("SELECT state FROM queue WHERE user='a'").get()?.state,"cancelled");
    assert.equal(next.db.prepare("SELECT state FROM queue WHERE user='b'").get()?.state,"unknown");
  } finally { next.db.close(); }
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
