import { learning, recordSignal, setLearning, suggestions, respondSuggestion } from "../src/lib/agent/proactive/learning.ts";
import { dashboard, setRule } from "../src/lib/agent/proactive/metrics.ts";
import { assessImpact } from "../src/lib/agent/proactive/impact.ts";
import type { Facts } from "../src/lib/agent/proactive/facts.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { noticeRef, type Feed } from "../src/lib/notices/feed.ts";
import { NoticeIndex } from "../src/lib/notices/index.ts";
import { deadlineAt, parseTime } from "../src/lib/agent/proactive/dates.ts";
import { dispose } from "../src/lib/agent/proactive/ledger.ts";
import { inbox } from "../src/lib/agent/proactive/inbox.ts";
import { extractFacts } from "../src/lib/agent/proactive/facts.ts";
import type { Model } from "../src/lib/agent/model.ts";
import { PushStore } from "../src/lib/agent/proactive/store.ts";
import { defaults } from "../src/lib/agent/proactive/match.ts";
import { manageFollow } from "../src/lib/agent/proactive/follow.ts";
import { claim, processEvents, quiet, receipt } from "../src/lib/agent/proactive/delivery.ts";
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

const deadline = "12月18日 17:00";
function fact(topic:string,raw=deadline) {
  return {topic,category:"认证",audience:[],courses:[],actions:[{text:"报名",times:[{kind:"截止",raw}]}],evidence:[topic]};
}
const model:Model=async ({tools,messages})=>{
  const name=tools[0].name;
  const {title,text,interest}=JSON.parse((messages[0].content[0] as {text:string}).text);
  const input=name==="matches" ? {match:true,hit:[interest],excluded:[],evidence:[title]} :
    {matters:title.includes("CSP")?[fact(title,text)]:[]};
  return [{type:"tool_use",id:"1",name,input}];
};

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
  store.change("a","",{text:"CSP",once:false,until:"",digests:["12:00"]},now);
  index.merge([feed(1,"静默")],false);
  index.merge([feed(2),feed(3,"CSP 报名第二轮")],false);
  for (const id of [2,3]) index.save("campus/"+id,deadline,[]);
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
  for (const id of [2,3]) index.save("campus/"+id,deadline,[]);
  const discovered = index.version("campus/2")!.observed;
  let calls = 0;
  await processEvents(store,index,async args => { calls++; return model(args); },now);
  assert.ok(calls>=4);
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
  assert.equal(store.follows("a",morning).length,2);
  assert.ok(store.follows("a",morning)[0].locked);
  assert.equal(claim(store,index,bot,discovered+86400000),undefined);
  store.unlink("a");
  assert.equal(store.binding("a"),undefined);
  assert.equal(store.follows("a",morning).length,2);
  assert.equal(store.db.prepare("SELECT 1 FROM messages").get(),undefined);
});

test("结果未知不重发，迟到回执可纠正，撤稿终止计划",async t=>{
  const {store,index}=await fixture(t);
  bind(store);
  store.change("a","",{text:"CSP",once:true,until:""},now);
  index.merge([feed(1,"历史")],false);
  index.merge([feed(2)],false);
  index.save("campus/2",deadline,[]);
  await processEvents(store,index,model,now);
  assert.equal(claim(store,index,bot,now),undefined);
  const job=claim(store,index,bot,now+6*3600000)!;
  receipt(store,bot,job.id,"unknown",null);
  receipt(store,bot,job.id,"failed",null);
  assert.equal(claim(store,index,bot,now+7*3600000),undefined);
  receipt(store,bot,job.id,"sent","11");
  assert.equal(store.db.prepare("SELECT state FROM deliveries").get()?.state,"sent");
  index.merge([feed(1,"历史")],true);
  await processEvents(store,index,model);
  assert.equal(store.follows("a").length,0);
  assert.equal(inbox(store,"a",now).cards.length,0);
  assert.equal(claim(store,index,bot,now+3*86400000),undefined);
});

test("两端语义关注，高置信度直建、撤销、同端确认与幂等",async t=>{
  const {store}=await fixture(t);
  let n=0;
  const ask=(q:string,channel:"web"|"qq"="qq",confidence="high",token=String(++n),at=now)=>
    manageFollow(store,"a",channel,q,async ()=>[{type:"tool_use",name:"concern_intent",id:"1",
      input:{op:"add",target:0,confidence,clarification:"",interest:{...defaults,text:"CSP",once:true,until:"2027-01-10"}}}],
    token,()=>true,at);
  assert.equal(await ask("CSP 怎么报名"),undefined);
  assert.match((await ask("下次提醒我","qq","high","same"))!,/已关注/);
  await ask("下次提醒我","qq","high","same");
  assert.equal(store.follows("a").length,1);
  await ask("撤销");
  assert.equal(store.follows("a").length,0);
  assert.match((await ask("关注 CSP","web","low"))!,/确认/);
  await ask("确认");
  assert.equal(store.follows("a").length,0);
  await ask("确认","web","high","expired",now+301000);
  assert.equal(store.follows("a").length,0);
  await ask("关注 CSP","web","low");
  await ask("确认","web");
  assert.equal(store.follows("a")[0].until,"2027-01-10");
});

test("时间区间、跨年、无效日期和安静时段",()=>{
  const publication="2026-11-23";
  assert.equal(deadlineAt("1月3日 18:00",publication),Date.parse("2027-01-03T18:00+08:00"));
  assert.equal(deadlineAt("12月15日8:30至18日17:00",publication),Date.parse("2026-12-18T17:00+08:00"));
  assert.equal(deadlineAt("原定12月18日，现延期至2027年1月8日17:00",publication),Date.parse("2027-01-08T17:00+08:00"));
  assert.equal(deadlineAt("2月30日",publication),undefined);
  assert.equal(deadlineAt("时间另行通知",publication),undefined);
  assert.equal(parseTime("12月16日 9:00—17:30","活动",publication)[0].end,Date.parse("2026-12-16T17:30+08:00"));
  const night=now+11*3600000;
  assert.equal(quiet(night,night+10*3600000,false),night+9*3600000);
  assert.equal(quiet(night,night+9*3600000,false),null);
  assert.equal(quiet(night,night+8*3600000,true),night);
});

test("基线、重复抓取、更新、撤回、重新发布和正文证据",async t=>{
  const {index}=await fixture(t);
  index.merge([feed(1)],false);
  assert.equal(index.versions().length,0);
  index.save("campus/1",deadline,[]);
  const first=index.versions()[0];
  assert.equal(first.silent,1);
  index.save("campus/1",deadline,[]);
  assert.deepEqual(index.version(first.key),first);
  index.save("campus/1","12月19日",[]);
  assert.equal(index.version(first.key)?.kind,"changed");
  index.merge([{...feed(2),partial:true}],true);
  assert.ok(index.read(first.key));
  index.merge([feed(2)],true);
  assert.equal(index.version(first.key)?.kind,"withdrawn");
  index.merge([feed(1)],false);
  index.save("campus/1",deadline,[]);
  assert.equal(index.version(first.key)?.kind,"new");
  assert.ok(index.version(first.key)!.id>first.id);
  const article=index.read(first.key)!;
  await assert.rejects(extractFacts(article,async()=>[{type:"tool_use",name:"notice_facts",id:"1",input:{matters:[fact("伪造")]}}]),/原文/);
  assert.equal((await extractFacts(article,model))[0].evidence[0].part,"title");
});

test("无 QQ 时可晚关注，已读与办结独立，变更后不覆盖办结",async t=>{
  const {store,index}=await fixture(t);
  index.merge([feed(2)],false);
  index.save("campus/2",deadline,[]);
  store.change("a","",{text:"CSP",once:true,until:""},now+1);
  await processEvents(store,index,model,now+2);
  const [card]=inbox(store,"a",now+2).cards;
  assert.equal(inbox(store,"b",now+2).cards.length,0);
  assert.equal(card.next,null);
  assert.ok(dispose(store,"a",card.id,card.version,"已读","",now+3));
  assert.equal(inbox(store,"a",now+4).cards.length,1);
  assert.ok(dispose(store,"a",card.id,card.version,"已处理","",now+5));
  index.save("campus/2","12月23日",[]);
  await processEvents(store,index,model,now+6);
  assert.equal(inbox(store,"a",now+6).cards.length,0);
});

test("重启后复用事实，失败关注独立重试，已截止不发",async t=>{
  const {store,index,dir}=await fixture(t);
  bind(store);
  bind(store,"b","34567890");
  for (const user of ["a","b"]) store.change(user,"",{text:user==="a"?"学院代缴":"CSP",once:false,until:""},now);
  index.merge([feed(1,"历史")],false);
  index.merge([feed(2)],false);
  index.save("campus/2","12月14日 13:00",[]);
  await processEvents(store,index,async args=>{
    if (JSON.stringify(args.messages).includes("学院代缴")) throw new Error("模拟失败");
    return model(args);
  },now);
  const next=new PushStore(dir);
  try {
    assert.equal(claim(next,index,bot)?.qq,"34567890");
    let calls=0;
    await processEvents(next,index,async args=>{calls++;assert.equal(args.tools[0].name,"matches");return model(args);});
    assert.equal(calls,1);
    assert.equal(claim(next,index,bot,now+3600000),undefined);
  } finally {next.db.close();}
});

test("截短标题与微信链接独立记录版本，汇总只发三件",async t=>{
  const {index,store}=await fixture(t);
  bind(store);
  store.change("a","",{text:"CSP",once:false,until:""},now);
  index.merge([feed(1,"静默")],false);
  const wechat=feed(7,"微信");
  wechat.notices[0].url="https://mp.weixin.qq.com/s/abcd";
  index.merge([wechat],false);
  assert.ok(index.version("wechat/abcd"));
  for (let i=2;i<=5;i++) {
    index.merge([feed(i,"学院关于...","ss-undergrad")],false);
    index.save("ss-undergrad/"+i,deadline,[],"CSP 报名第"+i+"场");
  }
  await processEvents(store,index,model);
  const job=claim(store,index,bot,now+6*3600000)!;
  assert.equal(job.text.match(/CSP 报名第/g)?.length,3);
  receipt(store,bot,job.id,"sent","111");
  assert.equal(claim(store,index,bot,now+6*3600000),undefined);
  assert.equal(inbox(store,"a",now).cards.length,4);
});


test("课程、专业、校区、跨学期和形策资格三态，免听不产生冲突",async t=>{
  const {store}=await fixture(t);
  store.preferences("a",{level:"本科生",campus:"开发区校区",major:"软件工程",preferences:""});
  const facts:Facts={topic:"期末考试",category:"考试",audience:["2024级","本科生","软件工程专业","开发区校区","教学班 CS101A"],
    courses:["CS101"],actions:[{text:"务必参加",times:parseTime("12月14日 14:00—15:30","活动","2026-12-14")}],evidence:[]};
  assert.equal(store.snapshot("a","20241234"),0);
  assert.equal(assessImpact(store.profile("a"),facts,now,true,false).eligibility,"信息不足");
  store.consent("a",true);
  store.snapshot("a","20241234",{
    semester:"1",currentSemester:"1",semesters:[],startDate:"2026-09-01",endDate:"2027-01-10",weeks:[16],currentWeek:16,periods:[],
    courses:[{name:"高数",code:"CS101",classCode:"CS101A",credits:2,teachers:["甲"],published:true,exempt:false,needsSchedule:true}],
    sessions:[{courseIndex:0,date:"2026-12-14",start:"14:30",end:"15:00",teachers:["甲"],week:16,location:"开发区校区"}],
  });
  const p=store.profile("a");
  assert.ok(!JSON.stringify(p).includes("1234"));
  const result=assessImpact(p,facts,now,true,false);
  assert.equal(result.eligibility,"满足");
  assert.equal(result.level,"必办");
  assert.ok(result.codes.some(c=>c.includes("冲突")));
  p.term!.courses[0].exempt=true;
  assert.ok(!assessImpact(p,facts,now,true,false).codes.some(c=>c.includes("冲突")));
  assert.equal(assessImpact(p,{...facts,audience:["研究生"]},now,true,false).level,"无关");
  assert.equal(assessImpact(p,facts,now+86400001,true,false).level,"不确定");
  assert.equal(assessImpact(p,{...facts,topic:"形策听课",audience:["2023级"]},now,true,false).eligibility,"满足");
  assert.equal(assessImpact(p,{...facts,actions:[{text:"考试",times:parseTime("2027年2月23日","活动","2026-12-14")}]},
    now,true,false).eligibility,"信息不足");
  store.clearSchool("a");
  assert.equal(store.profile("a").term,undefined);
});

test("延期合并、不同届次独立、多来源撤稿、重新办理保留原处置",async t=>{
  const {store,index}=await fixture(t);
  bind(store);
  store.change("a","",{text:"CSP",once:false,until:""},now);
  index.merge([feed(1,"历史")],false);
  const add=async (id:number,title:string,text:string)=>{
    index.merge([feed(id,title)],false);
    index.save("campus/"+id,text,[]);
    await processEvents(store,index,model);
  };
  await add(2,"第40次 CSP 报名",deadline);
  const original=inbox(store,"a",now).cards[0];
  await add(3,"第40次 CSP 报名延期通知","12月20日 17:00");
  const first=inbox(store,"a",now).cards;
  assert.equal(first.length,1);
  assert.equal(first[0].id,original.id);
  assert.equal(first[0].sources.length,2);
  assert.equal(first[0].ends,Date.parse("2026-12-20T17:00+08:00"));
  assert.equal(store.db.prepare("SELECT 1 FROM agenda_queue WHERE version=? AND state='ready'").get(original.version),undefined);
  await add(4,"第41次 CSP 报名","12月22日");
  assert.equal(inbox(store,"a",now).cards.length,2);
  index.merge([feed(3,"第40次 CSP 报名延期通知")],true);
  await processEvents(store,index,model);
  const kept=inbox(store,"a",now).cards;
  assert.equal(kept.length,1);
  assert.equal(kept[0].id,original.id);
  assert.ok(dispose(store,"a",original.id,kept[0].version,"已处理","",now));
  index.save("campus/3","请重新提交，12月21日截止",[]);
  await processEvents(store,index,model);
  assert.equal(inbox(store,"a",now).cards[0].detail.why,"需要重新办理");
  assert.equal(store.db.prepare("SELECT count(*) n FROM outcomes WHERE action='已处理'").get()?.n,1);
});

test("一文多事、单项暂停、稍后、标记参加、解绑与独立教务授权",async t=>{
  const {store,index}=await fixture(t);
  bind(store);
  store.consent("a",true);
  store.snapshot("a","20243210");
  store.change("a","",{text:"CSP",once:false,until:""},now);
  index.merge([feed(1,"静默")],false);
  index.merge([feed(2,"CSP 报名与考试报名")],false);
  index.save("campus/2",deadline,[]);
  const multi:Model=async args=>args.tools[0].name==="matches"?model(args):[{type:"tool_use",name:"notice_facts",id:"f",
    input:{matters:[fact("CSP 报名"),fact("考试报名")]}}];
  await processEvents(store,index,multi);
  const {cards}=inbox(store,"a",now);
  assert.equal(cards.length,2);
  const [c]=cards;
  assert.equal(dispose(store,"other",c.id,c.version,"已处理","",now),false);
  assert.ok(dispose(store,"a",c.id,c.version,"稍后",String(c.next!+60000),now));
  assert.ok(dispose(store,"a",c.id,c.version,"会参加","",now));
  assert.ok(inbox(store,"a",now).cards.find(item=>item.id===c.id)?.attending);
  store.pause("a",store.follows("a")[0].id,true);
  assert.equal(claim(store,index,bot,now+8*3600000),undefined);
  store.unlink("a");
  assert.equal(store.profile("a").year,"2024");
  store.clearAssistant("a");
  assert.equal(store.profile("a").year,undefined);
  assert.equal(inbox(store,"a",now).cards.length,0);
  assert.equal(store.follows("a",now,true).length,0);
});


test("行为学习须授权，按不同日期计数，忽略、接受和清除互相独立",async t=>{
  const {store}=await fixture(t);
  const query="我的个人问题 123456，四六级何时报名？";
  recordSignal(store,"a",query,"提问");
  assert.equal(store.db.prepare("SELECT 1 FROM signals").get(),undefined);
  for (const user of ["a","b"]) {
    setLearning(store,user,true);
    for (let i=0;i<5;i++) recordSignal(store,user,query,"搜索",now);
    assert.equal(suggestions(store,user,now).length,0);
    for (const d of [1,2,31]) recordSignal(store,user,query,"提问",now-d*86400000);
    assert.equal(suggestions(store,user,now)[0].days,3);
    assert.equal(store.follows(user).length,0);
  }
  assert.ok(!JSON.stringify(store.db.prepare("SELECT * FROM signals").all()).includes("123456"));
  assert.ok(respondSuggestion(store,"a","英语四六级报名",false,now));
  assert.equal(suggestions(store,"a",now).length,0);
  assert.ok(respondSuggestion(store,"b","英语四六级报名",true,now));
  assert.equal(store.follows("b")[0].source,"suggestion");
  assert.equal(suggestions(store,"b",now).length,0);
  setLearning(store,"a",false);
  assert.equal(learning(store,"a"),false);
  assert.equal(store.db.prepare("SELECT 1 FROM signals WHERE user='a'").get(),undefined);
  assert.ok(learning(store,"b"));
});

test("个人影响先观察，管理员按类启用与退回，平台送达、查看和处理分别统计",async t=>{
  const {store,index}=await fixture(t);
  bind(store);
  store.consent("a",true);store.snapshot("a","20241234");
  index.merge([feed(1,"静默")],false);
  index.merge([feed(2,"CSP 报名")],false);
  index.save("campus/2","2024级务必报名，"+deadline,[]);
  const school:Model=async args=>{
    assert.doesNotMatch(JSON.stringify(args.messages),/20241234/);
    return [{type:"tool_use",id:"m",name:"notice_facts",input:{matters:[{...fact("CSP 报名"),audience:["2024级"],
      actions:[{text:"务必报名",times:[{kind:"截止",raw:deadline}]}]}]}}];
  };
  await processEvents(store,index,school);
  const report=dashboard(store,"本人义务",30,now);
  assert.equal(report.samples[0].mode,"观察");
  assert.doesNotMatch(JSON.stringify(report),/20241234|23456789/);
  assert.equal(claim(store,index,bot),undefined);
  assert.equal(setRule(store,"偏好建议",true,now),false);
  setRule(store,"本人义务",true,now);
  await processEvents(store,index,school);
  setRule(store,"本人义务",false,now);
  assert.equal(claim(store,index,bot),undefined);
  setRule(store,"本人义务",true,now);
  await processEvents(store,index,school);
  const job=claim(store,index,bot)!;
  assert.ok(job);
  receipt(store,bot,job.id,"sent","201",now+3000);
  const [c]=inbox(store,"a",now).cards;
  assert.equal(c.detail.level,"必办");
  assert.equal(dashboard(store,"",30,now+3000).metrics["站内已查看"],"0 件");
  dispose(store,"a",c.id,c.version,"已读","",now+5000);
  dispose(store,"a",c.id,c.version,"已处理","",now+90000);
  const {metrics}=dashboard(store,"",30,now+90000);
  assert.equal(metrics["站内已查看"],"1 件");
  assert.equal(metrics["平台发送成功"],"1 件");
  assert.equal(metrics["确认已处理"],"1 件");
  assert.match(metrics["办结后仍提醒"],/^0%/);
  assert.equal(claim(store,index,bot,now+86400000),undefined);
});

test("旧队列迁移只执行一次，旧成功、未知和发送中均不重发",async t=>{
  const {store,index,dir}=await fixture(t);
  bind(store);
  store.change("a","",{text:"CSP",once:false,until:""},now);
  store.db.exec(`CREATE TABLE queue(user TEXT,key TEXT,discovered INTEGER,state TEXT,attempts INTEGER,available INTEGER,batch TEXT);
    INSERT INTO queue VALUES('a','campus/1',1,'sent',1,1,'a'),('a','campus/2',1,'sending',1,1,'b'),
      ('a','campus/3',1,'unknown',1,1,'c');`);
  for (const id of [1,2,3]) {
    index.merge([feed(id,"CSP 报名 "+id)],true);
    index.save("campus/"+id,deadline,[]);
  }
  for (let i=0;i<2;i++) {
    const next=new PushStore(dir);
    try {
      await processEvents(next,index,model);
      assert.equal(next.db.prepare("SELECT count(*) n FROM agenda_queue WHERE version=0").get()?.n,3);
      assert.equal(claim(next,index,bot,now+6*3600000),undefined);
    } finally {next.db.close();}
  }
});


test("重复来源不重复提醒，标记不相关只影响一条关注，站内稍后与关闭此类",async t=>{
  const {store,index}=await fixture(t);
  for (const text of ["CSP","认证"]) store.change("a","",{text,once:false,until:""},now);
  index.merge([feed(1,"历史"),feed(8,"开课历史","courses")],false);
  index.merge([feed(2),feed(3,"CSP 报名","courses")],false);
  for (const key of ["campus/2","courses/3"]) index.save(key,deadline,[]);
  await processEvents(store,index,model);
  const list=inbox(store,"a",now).cards;
  assert.equal(list.length,1);
  const [card]=list;
  assert.equal(card.sources.length,2);
  assert.equal(card.detail.matches.length,2);
  const act=(op:string,target="")=>dispose(store,"a",card.id,card.version,op,target,now);
  assert.ok(act("不相关",card.detail.matches[0].id));
  await processEvents(store,index,model);
  assert.equal(inbox(store,"a",now).cards[0].detail.matches.length,1);
  assert.ok(act("稍后",String(now+3600000)));
  assert.equal(inbox(store,"a",now).cards.length,0);
  assert.equal(inbox(store,"a",now+3600000).cards.length,1);
  assert.ok(act("关闭此类"));
  await processEvents(store,index,model);
  assert.equal(inbox(store,"a",now).cards.length,0);
  assert.deepEqual(inbox(store,"a",now).muted,["认证"]);
});

test("语义证据不符、迟到的旧版本、无效时间均不会生成错误计划",async t=>{
  const {store,index}=await fixture(t);
  bind(store);
  store.change("a","",{text:"CSP",once:true,until:""},now);
  index.merge([feed(1,"静默")],false);
  index.merge([feed(2)],false);
  index.save("campus/2",deadline,[]);
  await processEvents(store,index,async args=>{
    index.save("campus/2","时间另行通知",[]);
    return model(args);
  });
  assert.equal(inbox(store,"a",now).cards.length,0);
  await processEvents(store,index,async args=>args.tools[0].name==="matches"?
    [{type:"tool_use",name:"matches",id:"1",input:{match:true,hit:["CSP"],excluded:[],evidence:["虚构证据"]}}]:model(args));
  assert.equal(inbox(store,"a",now).cards.length,0);
  await processEvents(store,index,model);
  assert.equal(inbox(store,"a",now).cards[0].ends,null);
  assert.equal(store.db.prepare("SELECT 1 FROM agenda_queue WHERE purpose LIKE '截止前%'").get(),undefined);
});
