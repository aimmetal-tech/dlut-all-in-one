import { testDatabase } from "./postgres.ts";
import { learning, recordSignal, setLearning, suggestions, respondSuggestion } from "../backend/runtime/lib/agent/proactive/learning.ts";
import { dashboard, setRule } from "../backend/runtime/lib/agent/proactive/metrics.ts";
import { assessImpact } from "../backend/runtime/lib/agent/proactive/impact.ts";
import type { Facts } from "../backend/runtime/lib/agent/proactive/facts.ts";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { noticeRef, type Feed } from "../frontend/src/lib/notices/feed.ts";
import { NoticeIndex } from "../backend/runtime/lib/notices/index.ts";
import { deadlineAt, parseTime } from "../backend/runtime/lib/agent/proactive/dates.ts";
import { dispose } from "../backend/runtime/lib/agent/proactive/ledger.ts";
import { inbox } from "../backend/runtime/lib/agent/proactive/inbox.ts";
import { extractFacts, extractor, FactError, locate } from "../backend/runtime/lib/agent/proactive/facts.ts";
import { ModelBillingError, ModelTruncatedError, type Model } from "../backend/runtime/lib/agent/model.ts";
import { drain, retryExtraction } from "../backend/runtime/lib/notices/jobs.ts";
import { PushStore } from "../backend/runtime/lib/agent/proactive/store.ts";
import { manageFollow } from "../backend/runtime/lib/agent/proactive/follow.ts";
import { claim, processEvents, quiet, receipt } from "../backend/runtime/lib/agent/proactive/delivery.ts";
import { handleQQ, validQQ } from "../backend/runtime/lib/agent/proactive/qq.ts";

async function fixture(t: TestContext) {
  t.mock.timers.enable({ apis:["Date"], now });
  const dir = await testDatabase(t);
  const index = new NoticeIndex(dir);
  const store = new PushStore(dir);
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
  assert.equal(await store.bind("a",qq,now),"no-bot");
  const seen = async (id:string,stamp:number)=> await store.db.run(`INSERT INTO robots VALUES($1,$2) ON CONFLICT (bot) DO UPDATE SET seen=excluded.seen`, id, stamp);
  await seen(bot,now);
  await seen("87654321",now-1);
  assert.equal(await store.bind("a",qq,now),"bound");
  const first = (await store.binding("a"))!;
  assert.equal(first.bot,bot);
  assert.equal(first.enabled,1);
  assert.equal(first.since,now);
  await seen("87654321",now+1);
  assert.equal(await store.bind("a",qq,now+1),"already-bound");
  assert.equal(await store.bind("a","34567890",now+1),"already-bound");
  assert.equal(await store.bind("b",qq,now+1),"occupied");
  assert.deepEqual(await store.binding("a"),first);
  assert.equal(await store.binding("b"),undefined);
  await store.unlink("a");
  assert.equal(await store.bind("a",qq,now+2),"bound");
  assert.equal((await store.binding("a"))?.bot,"87654321");
  assert.notEqual((await store.binding("a"))?.version,first.version);
});

test("QQ 独立鉴权、编号追问、引用旧推送、重复投递与解绑", async t => {
  const {store,index} = await fixture(t);
  const previous = process.env.DLUT_QQ_TOKEN;
  process.env.DLUT_QQ_TOKEN = crypto.randomUUID();
  t.after(() => {
    if (previous === undefined) delete process.env.DLUT_QQ_TOKEN;
    else process.env.DLUT_QQ_TOKEN = previous;
  });
  await bind(store);
  await store.change("a","",{text:"CSP",once:false,until:"",digests:["12:00"]},now);
  await index.merge([feed(1,"静默")],false);
  await index.merge([feed(2),feed(3,"CSP 报名第二轮")],false);
  for (const id of [2,3]) await index.save("campus/"+id,deadline,[]);
  await processEvents(store,index,model);
  const job = (await claim(store,index,bot))!;
  await receipt(store,bot,job.id,"sent","100");
  const chat = (text:string, message:string, reply?:string, token=process.env.DLUT_QQ_TOKEN) =>
    handleQQ(new Request("http://localhost/api/internal/qq/chat",{
      method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+token},
      body: JSON.stringify({text,message,reply,bot,qq}),
    }),"chat",()=>store,()=>index,()=>({index,model:async ({onText,messages,system})=>{
      if(messages.length===1){
        if(text==="怎么报名")return [{type:"text",text:"请回复编号，想了解哪条通知？"}];
        const key=JSON.parse(system.split("用户当前输入优先。").at(-1)!).pinned.key;
        return [{type:"tool_use",id:"r",name:"read_notice",input:{keys:[key]}}];
      }
      const answer = JSON.stringify(messages).includes("第二轮") ? "第二轮[1]" : "第一轮[1]";
      onText(answer);
      return [{type:"text",text:answer}];
    }}));
  assert.equal((await chat("怎么报名","1",undefined,"invalid")).status,401);
  const first = await (await chat("怎么报名","1")).json();
  assert.match(first.text,/请回复编号/);
  assert.equal(await (await chat("怎么报名","1")).json(),null);
  await receipt(store,bot,first.id,"sent","101");
  const second = await (await chat("第 2 条怎么报名","2")).json();
  assert.match(second.text,/第二轮/);
  await receipt(store,bot,second.id,"sent","102");
  assert.match((await (await chat("第1条怎么报名","3","100")).json()).text,/第一轮/);
  await store.unlink("a");
  assert.equal(await (await chat("我的学号","4")).json(),null);
});
async function bind(store: PushStore, user = "a", number = qq) {
  await store.db.run(`INSERT INTO robots VALUES($1,$2) ON CONFLICT DO NOTHING`, bot, now);
  assert.equal(await store.bind(user,number,now),"bound");
}

test("跨用户隔离、夜间合并、领取互斥和成功回执", async t => {
  const {store,index} = await fixture(t);
  await bind(store);
  await bind(store,"b","34567890");
  await store.change("a","",{ text:"CSP 报名",once:true,until:"" },now);
  await store.change("a","",{ text:"CSP",once:false,until:"" },now);
  await index.merge([feed(1,"基线")],false);
  await index.merge([feed(2),feed(3,"CSP 报名第二轮")],false);
  for (const id of [2,3]) await index.save("campus/"+id,deadline,[]);
  const discovered = (await index.version("campus/2"))!.observed;
  let calls = 0;
  await processEvents(store,index,async args => { calls++; return model(args); },now);
  assert.ok(calls>=4);
  assert.equal(await claim(store,index,bot,now+10*3600000),undefined);
  const morning = now+20*3600000;
  const job = (await claim(store,index,bot,morning))!;
  assert.equal(job.qq,qq);
  assert.match(job.text,/2\. CSP/);
  assert.equal(await claim(store,index,bot,morning),undefined);
  await receipt(store,bot,job.id,"failed",null,morning);
  assert.equal(await claim(store,index,bot,morning+50),undefined);
  const retry = (await claim(store,index,bot,morning+60000))!;
  await receipt(store,bot,retry.id,"sent","101",morning+61000);
  assert.equal((await store.follows("a",morning)).length,2);
  assert.ok((await store.follows("a",morning)).find(f=>f.once)?.locked);
  assert.equal(await claim(store,index,bot,discovered+86400000),undefined);
  await store.unlink("a");
  assert.equal(await store.binding("a"),undefined);
  assert.equal((await store.follows("a",morning)).length,2);
  assert.equal(await store.db.get(`SELECT 1 FROM messages`),undefined);
});

test("结果未知不重发，迟到回执可纠正，撤稿终止计划",async t=>{
  const {store,index}=await fixture(t);
  await bind(store);
  await store.change("a","",{text:"CSP",once:true,until:""},now);
  await index.merge([feed(1,"历史")],false);
  await index.merge([feed(2)],false);
  await index.save("campus/2",deadline,[]);
  await processEvents(store,index,model,now);
  assert.equal(await claim(store,index,bot,now),undefined);
  const job=(await claim(store,index,bot,now+6*3600000))!;
  await receipt(store,bot,job.id,"unknown",null);
  await receipt(store,bot,job.id,"failed",null);
  assert.equal(await claim(store,index,bot,now+7*3600000),undefined);
  await receipt(store,bot,job.id,"sent","11");
  assert.equal((await store.db.get(`SELECT state FROM deliveries`))?.state,"sent");
  await index.merge([feed(1,"历史")],true);
  await processEvents(store,index,model);
  assert.equal((await store.follows("a")).length,0);
  assert.equal((await inbox(store,"a",now)).cards.length,0);
  assert.equal(await claim(store,index,bot,now+3*86400000),undefined);
});

test("两端语义关注，高置信度直建、撤销、同端确认与幂等",async t=>{
  const {store}=await fixture(t);
  let n=0;
  const ask=async (q:string,channel:"web:default"|"qq"="qq",confidence="high",token=String(++n),at=now)=>
    await manageFollow(store,"a",channel,q,{op:"add",topic:confidence==="high"?"CSP":"CSP 报名",once:true,until:"2027-01-10"},
    token,()=>true,at);
  assert.equal(await ask("CSP 怎么报名"),undefined);
  assert.match((await ask("下次提醒我 CSP","qq","high","same"))!,/已关注/);
  await ask("下次提醒我 CSP","qq","high","same");
  assert.equal((await store.follows("a")).length,1);
  await ask("撤销");
  assert.equal((await store.follows("a")).length,0);
  assert.match((await ask("关注 CSP","web:default","low"))!,/确认/);
  await ask("确认");
  assert.equal((await store.follows("a")).length,0);
  await ask("确认","web:default","high","expired",now+301000);
  assert.equal((await store.follows("a")).length,0);
  await ask("关注 CSP","web:default","low");
  await ask("确认","web:default");
  assert.equal((await store.follows("a"))[0].until,"2027-01-10");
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
  await index.merge([feed(1)],false);
  assert.equal((await index.versions()).length,0);
  await index.save("campus/1",deadline,[]);
  const first=(await index.versions())[0];
  assert.equal(first.silent,1);
  await index.save("campus/1",deadline,[]);
  assert.deepEqual(await index.version(first.key),first);
  await index.save("campus/1","12月19日",[]);
  assert.equal((await index.version(first.key))?.kind,"changed");
  await index.merge([{...feed(2),partial:true}],true);
  assert.ok(await index.read(first.key));
  await index.merge([feed(2)],true);
  assert.equal((await index.version(first.key))?.kind,"withdrawn");
  await index.merge([feed(1)],false);
  await index.save("campus/1",deadline,[]);
  assert.equal((await index.version(first.key))?.kind,"new");
  assert.ok((await index.version(first.key))!.id>first.id);
  const article=(await index.read(first.key))!;
  await assert.rejects(extractFacts(article,async()=>[{type:"tool_use",name:"notice_facts",id:"1",input:{matters:[fact("伪造")]}}]),/原文/);
  assert.equal((await extractFacts(article,model))[0].evidence[0].part,"title");
});

test("事项证据只容忍空白和全半角差异，始终返回可切片的原句",async ()=>{
  const notice={...feed(1).notices[0],key:"campus/1",title:"ＣＳＰ　报名",
    text:"📢  请于 １２月１８日\n１７：００ 前报名。",attachments:[{id:"f",name:"安排（１）.pdf"}]};
  const [item]=await extractFacts(notice,async()=>[{type:"tool_use",name:"notice_facts",id:"1",
    input:{matters:[{...fact("CSP报名"),evidence:["请于12月18日 17:00前报名。"]}]}}]);
  assert.equal(item.topic,notice.title);
  assert.equal(item.actions[0].times[0].raw,"１２月１８日\n１７：００");
  assert.equal(item.actions[0].times[0].at,Date.parse("2026-12-18T17:00+08:00"));
  const quote=item.evidence[0];
  assert.equal(quote.part,"text");
  assert.equal(quote.text,notice.text.slice(quote.start,quote.end));
  assert.equal(quote.text,"请于 １２月１８日\n１７：００ 前报名。");
  assert.deepEqual(locate(notice,"安排(1).pdf"),{key:notice.key,part:"attachment/f",start:0,end:9,text:"安排（１）.pdf"});
  assert.equal(locate({...notice,text:"CSP报名"},"CSP报名").part,"text");
  assert.throws(()=>locate({...notice,text:"场次 １\t８日"},"18日"),/原文/);
  for (const q of ["12月19日","下午5点","请报名","CSP报名📢","安排(2).pdf","csp报名","请于12月18日17:00前报名!"]) {
    assert.throws(()=>locate(notice,q),/原文/);
  }
});

test("抽取失败只返回固定分类，不带模型内容、异常或输入",async ()=>{
  const notice={...feed(1).notices[0],key:"campus/1",text:deadline,attachments:[]};
  const failures:[Model,string][]=[
    [async()=>{throw new DOMException("private","TimeoutError");},"模型超时"],
    [async()=>{throw new ModelTruncatedError();},"模型输出截断"],
    [async()=>{throw new ModelBillingError();},"模型计费异常"],
    [async()=>{throw new Error("private");},"模型服务异常"],
    [async()=>[{type:"text",text:"private"}],"工具调用格式无效"],
    [async()=>[{type:"tool_use",id:"1",name:"notice_facts",input:{matters:[null]}}],"事项字段无效"],
    [async()=>[{type:"tool_use",id:"1",name:"notice_facts",input:{matters:[fact("private")]}}],"通知事实缺少原文依据"],
  ];
  for(const [bad,reason] of failures) await assert.rejects(extractFacts(notice,bad),
    error=>error instanceof FactError && error.reason===reason && error.message===reason);
});

test("全量补查与队列共用租约和退避，三次失败暂停，管理员只可恢复指定的暂停版本",async t=>{
  const {store,index,dir:db}=await fixture(t);
  const key="campus/1";
  await index.merge([feed(1)],false);
  await index.save(key,deadline,[]);
  const version=(await index.version(key))!.id;
  // 没有用户时旧任务已出队，首次关注补查必须能重建任务。
  const queue=(run:Model)=>drain(db,"events",job=>processEvents(store,index,run,Date.now(),job));
  await queue(model);
  assert.equal(await db.get("SELECT 1 FROM jobs WHERE task='events'"),undefined);
  await store.rememberYear("a","2024123456");
  const warnings:string[]=[];
  t.mock.method(console,"warn",(...args:unknown[])=>warnings.push(args.join(" ")));
  let calls=0;
  const fail:Model=async ()=>{
    calls++;
    if (calls===1) await queue(fail);
    if (calls===2) await processEvents(store,index,fail);
    throw new Error("private "+deadline);
  };
  const scan=()=>processEvents(new PushStore(db),new NoticeIndex(db),fail);
  const pending=()=>db.get("SELECT attempts,available,lease FROM jobs WHERE task='events'");
  await scan();
  assert.deepEqual(await pending(),{attempts:1,available:now+60_000,lease:null});
  assert.equal(await retryExtraction(db,version),0);
  t.mock.timers.tick(59_999);
  await Promise.all([scan(),queue(fail)]);
  assert.equal(calls,1);
  t.mock.timers.tick(1);
  await queue(fail);
  assert.deepEqual(await pending(),{attempts:2,available:now+180_000,lease:null});
  t.mock.timers.tick(119_999);
  await scan();
  assert.equal(calls,2);
  t.mock.timers.tick(1);
  await Promise.all([scan(),queue(fail),scan()]);
  assert.deepEqual(await pending(),{attempts:3,available:null,lease:null});
  t.mock.timers.tick(86400000);
  await scan();
  await queue(fail);
  assert.equal(calls,3);
  assert.deepEqual(warnings.map(line=>JSON.parse(line)),[now+60_000,now+180_000,null].map((retryAt,i)=>({
    event:"notice_extraction_failed",key,version,extractor,attempt:i+1,reason:"模型服务异常",paused:i===2,retryAt,
  })));
  assert.deepEqual((await dashboard(store,"",30,Date.now())).paused,[{key,version,attempts:3,failure:"模型服务异常"}]);
  assert.equal(await db.get("SELECT 1 FROM consumed"),undefined);
  assert.equal(await db.get("SELECT 1 FROM notice_facts"),undefined);
  assert.equal(await retryExtraction(db,version+1),0);
  assert.equal(await retryExtraction(db,version),1);
  assert.equal(await retryExtraction(db,version),0);
  let success=0;
  const retry:Model=async args=>{success++;return model(args);};
  await Promise.all([queue(retry),processEvents(store,index,retry)]);
  await processEvents(store,index,retry);
  assert.equal(success,1);
  assert.equal(await pending(),undefined);
  assert.deepEqual(await db.get("SELECT * FROM consumed"),{key,version});
});

test("暂时过期的原文不消耗也不清空抽取次数，恢复后从上次失败继续",async t=>{
  const {store,index,dir:db}=await fixture(t);
  const key="campus/1";
  await store.rememberYear("a","2024123456");
  await index.merge([feed(1)],false);
  await index.save(key,deadline,[]);
  const warn=t.mock.method(console,"warn",()=>{});
  const fail:Model=async()=>{throw new Error("private");};
  await processEvents(store,index,fail);
  await index.markStale(key);
  t.mock.timers.tick(60_000);
  await drain(db,"events",job=>processEvents(store,index,fail,Date.now(),job));
  assert.deepEqual(await db.get("SELECT attempts,lease FROM jobs WHERE task='events'"),{attempts:1,lease:null});
  await index.save(key,deadline,[]);
  await processEvents(store,index,fail);
  assert.equal(warn.mock.callCount(),1);
  t.mock.timers.tick(300_000);
  await processEvents(store,index,fail);
  assert.equal(warn.mock.callCount(),2);
  assert.deepEqual(await db.get("SELECT attempts,lease FROM jobs WHERE task='events'"),{attempts:2,lease:null});
});

test("抽取器升级和通知换版分别解除暂停，不覆盖新任务或重跑已成功版本",async t=>{
  const {store,index,dir:db}=await fixture(t);
  await store.rememberYear("a","2024123456");
  await index.merge([feed(1),feed(2,"无事项")],false);
  const key="campus/1";
  await index.save(key,deadline,[]);
  await index.save("campus/2","正文",[]);
  const version=(await index.version(key))!.id;
  const pause=(revision:number)=>db.run(`UPDATE jobs SET extractor=$1,attempts=3,available=NULL,failure='模型超时'
    WHERE task='events' AND key=$2`,revision,key);
  await pause(extractor-1);
  const warn=t.mock.method(console,"warn",()=>{});
  let calls=0;
  await processEvents(store,index,async args=>{
    calls++;
    if (JSON.stringify(args.messages).includes("CSP")) {
      return [{type:"tool_use",name:"notice_facts",id:"f",input:{matters:[fact("伪造")]}}];
    }
    return model(args);
  });
  assert.equal(calls,2);
  assert.equal(warn.mock.callCount(),1);
  assert.deepEqual(await db.get("SELECT attempts,extractor,failure FROM jobs WHERE task='events' AND version=$1",version),
    {attempts:1,extractor,failure:"通知事实缺少原文依据"});
  await pause(extractor);
  await index.save(key,"12月19日",[]);
  assert.equal(await retryExtraction(db,version),0);
  await processEvents(store,index,async()=>{
    await index.save(key,"12月20日",[]);
    throw new Error("旧版迟到");
  });
  assert.equal(warn.mock.callCount(),1);
  const current=(await index.version(key))!.id;
  assert.deepEqual(await db.get("SELECT version,attempts,available FROM jobs WHERE task='events' AND key=$1",key),
    {version:current,attempts:0,available:0});
  await processEvents(store,index,async args=>{calls++;return model(args);});
  assert.equal(calls,3);
  assert.deepEqual(await db.get("SELECT version FROM consumed WHERE key=$1",key),{version:current});
});

test("无 QQ 时可晚关注，已读与办结独立，变更后不覆盖办结",async t=>{
  const {store,index}=await fixture(t);
  await index.merge([feed(2)],false);
  await index.save("campus/2",deadline,[]);
  await store.change("a","",{text:"CSP",once:true,until:""},now+1);
  await processEvents(store,index,model,now+2);
  const [card]=(await inbox(store,"a",now+2)).cards;
  assert.equal((await inbox(store,"b",now+2)).cards.length,0);
  assert.equal(card.next,null);
  assert.ok(await dispose(store,"a",card.id,card.version,"已读","",now+3));
  assert.equal((await inbox(store,"a",now+4)).cards.length,1);
  assert.ok(await dispose(store,"a",card.id,card.version,"已处理","",now+5));
  await index.save("campus/2","12月23日",[]);
  await processEvents(store,index,model,now+6);
  assert.equal((await inbox(store,"a",now+6)).cards.length,0);
});

test("重启后复用事实，失败关注独立重试，已截止不发",async t=>{
  const {store,index,dir}=await fixture(t);
  await bind(store);
  await bind(store,"b","34567890");
  for (const user of ["a","b"]) await store.change(user,"",{text:user==="a"?"学院代缴":"CSP",once:false,until:""},now);
  await index.merge([feed(1,"历史")],false);
  await index.merge([feed(2)],false);
  await index.save("campus/2","12月14日 13:00",[]);
  await processEvents(store,index,async args=>{
    if (JSON.stringify(args.messages).includes("学院代缴")) throw new Error("模拟失败");
    return model(args);
  },now);
  const next=new PushStore(dir);
  try {
    assert.equal((await claim(next,index,bot))?.qq,"34567890");
    let calls=0;
    await processEvents(next,index,async args=>{calls++;assert.equal(args.tools[0].name,"matches");return model(args);});
    assert.equal(calls,1);
    assert.equal(await claim(next,index,bot,now+3600000),undefined);
  } finally {await next.db.get("SELECT 1");}
});

test("截短标题与微信链接独立记录版本，汇总只发三件",async t=>{
  const {index,store}=await fixture(t);
  await bind(store);
  await store.change("a","",{text:"CSP",once:false,until:""},now);
  await index.merge([feed(1,"静默")],false);
  const wechat=feed(7,"微信");
  wechat.notices[0].url="https://mp.weixin.qq.com/s/abcd";
  await index.merge([wechat],false);
  assert.ok(await index.version("wechat/abcd"));
  for (let i=2;i<=5;i++) {
    await index.merge([feed(i,"学院关于...","ss-undergrad")],false);
    await index.save("ss-undergrad/"+i,deadline,[],"CSP 报名第"+i+"场");
  }
  await processEvents(store,index,model);
  const job=(await claim(store,index,bot,now+6*3600000))!;
  assert.equal(job.text.match(/CSP 报名第/g)?.length,3);
  await receipt(store,bot,job.id,"sent","111");
  const remaining=await claim(store,index,bot,now+6*3600000);
  assert.ok(remaining);
  assert.equal(remaining.text.match(/CSP 报名第/g)?.length,1);
  assert.equal((await inbox(store,"a",now)).cards.length,4);
});


test("课程、专业、校区、跨学期和形策资格三态，免听不产生冲突",async t=>{
  const {store}=await fixture(t);
  await store.preferences("a",{level:"本科生",campus:"开发区校区",major:"软件工程",preferences:""});
  const facts:Facts={topic:"期末考试",category:"考试",audience:["2024级","本科生","软件工程专业","开发区校区","教学班 CS101A"],
    courses:["CS101"],actions:[{text:"务必参加",times:parseTime("12月14日 14:00—15:30","活动","2026-12-14")}],evidence:[]};
  assert.equal(await store.snapshot("a","20241234"),0);
  assert.equal(assessImpact(await store.profile("a"),facts,now,true,false).eligibility,"信息不足");
  await store.consent("a",true);
  await store.snapshot("a","20241234",{
    semester:"1",currentSemester:"1",semesters:[],startDate:"2026-09-01",endDate:"2027-01-10",weeks:[16],currentWeek:16,periods:[],
    courses:[{name:"高数",code:"CS101",classCode:"CS101A",credits:2,teachers:["甲"],published:true,exempt:false,needsSchedule:true}],
    sessions:[{courseIndex:0,date:"2026-12-14",start:"14:30",end:"15:00",teachers:["甲"],week:16,location:"开发区校区"}],
  });
  const p=await store.profile("a");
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
  await store.clearSchool("a");
  assert.equal((await store.profile("a")).term,undefined);
});

test("延期合并、不同届次独立、多来源撤稿、重新办理保留原处置",async t=>{
  const {store,index}=await fixture(t);
  await bind(store);
  await store.change("a","",{text:"CSP",once:false,until:""},now);
  await index.merge([feed(1,"历史")],false);
  const add=async (id:number,title:string,text:string)=>{
    await index.merge([feed(id,title)],false);
    await index.save("campus/"+id,text,[]);
    await processEvents(store,index,model);
  };
  await add(2,"第40次 CSP 报名",deadline);
  const original=(await inbox(store,"a",now)).cards[0];
  await add(3,"第40次 CSP 报名延期通知","12月20日 17:00");
  const first=(await inbox(store,"a",now)).cards;
  assert.equal(first.length,1);
  assert.equal(first[0].id,original.id);
  assert.equal(first[0].sources.length,2);
  assert.equal(first[0].ends,Date.parse("2026-12-20T17:00+08:00"));
  assert.equal(await store.db.get(`SELECT 1 FROM agenda_queue WHERE version=$1 AND state='ready'`, original.version),undefined);
  await add(4,"第41次 CSP 报名","12月22日");
  assert.equal((await inbox(store,"a",now)).cards.length,2);
  await index.merge([feed(3,"第40次 CSP 报名延期通知")],true);
  await processEvents(store,index,model);
  const kept=(await inbox(store,"a",now)).cards;
  assert.equal(kept.length,1);
  assert.equal(kept[0].id,original.id);
  assert.ok(await dispose(store,"a",original.id,kept[0].version,"已处理","",now));
  await index.save("campus/3","请重新提交，12月21日截止",[]);
  await processEvents(store,index,model);
  assert.equal((await inbox(store,"a",now)).cards[0].detail.why,"需要重新办理");
  assert.equal((await store.db.get(`SELECT count(*) n FROM outcomes WHERE action='已处理'`))?.n,1);
});

test("一文多事、单项暂停、稍后、标记参加、解绑与独立教务授权",async t=>{
  const {store,index}=await fixture(t);
  await bind(store);
  await store.consent("a",true);
  await store.snapshot("a","20243210");
  await store.change("a","",{text:"CSP",once:false,until:""},now);
  await index.merge([feed(1,"静默")],false);
  await index.merge([feed(2,"CSP 报名与考试报名")],false);
  await index.save("campus/2",deadline,[]);
  const multi:Model=async args=>args.tools[0].name==="matches"?model(args):[{type:"tool_use",name:"notice_facts",id:"f",
    input:{matters:[fact("CSP 报名"),fact("考试报名")]}}];
  await processEvents(store,index,multi);
  const {cards}=await inbox(store,"a",now);
  assert.equal(cards.length,2);
  const [c]=cards;
  assert.equal(await dispose(store,"other",c.id,c.version,"已处理","",now),false);
  assert.ok(await dispose(store,"a",c.id,c.version,"稍后",String(c.next!+60000),now));
  assert.ok(await dispose(store,"a",c.id,c.version,"会参加","",now));
  assert.ok((await inbox(store,"a",now)).cards.find(item=>item.id===c.id)?.attending);
  await store.pause("a",(await store.follows("a"))[0].id,true);
  assert.equal(await claim(store,index,bot,now+8*3600000),undefined);
  await store.unlink("a");
  assert.equal((await store.profile("a")).year,"2024");
  await store.clearAssistant("a");
  assert.equal((await store.profile("a")).year,undefined);
  assert.equal((await inbox(store,"a",now)).cards.length,0);
  assert.equal((await store.follows("a",now,true)).length,0);
});


test("行为学习须授权，按不同日期计数，忽略、接受和清除互相独立",async t=>{
  const {store}=await fixture(t);
  const query="我的个人问题 123456，四六级何时报名？";
  await recordSignal(store,"a",query,"提问");
  assert.equal(await store.db.get(`SELECT 1 FROM signals`),undefined);
  for (const user of ["a","b"]) {
    await setLearning(store,user,true);
    for (let i=0;i<5;i++) await recordSignal(store,user,query,"搜索",now);
    assert.equal((await suggestions(store,user,now)).length,0);
    for (const d of [1,2,31]) await recordSignal(store,user,query,"提问",now-d*86400000);
    assert.equal((await suggestions(store,user,now))[0].days,3);
    assert.equal((await store.follows(user)).length,0);
  }
  assert.ok(!JSON.stringify(await store.db.all(`SELECT * FROM signals`)).includes("123456"));
  assert.ok(await respondSuggestion(store,"a","英语四六级报名",false,now));
  assert.equal((await suggestions(store,"a",now)).length,0);
  assert.ok(await respondSuggestion(store,"b","英语四六级报名",true,now));
  assert.equal((await store.follows("b"))[0].source,"suggestion");
  assert.equal((await suggestions(store,"b",now)).length,0);
  await setLearning(store,"a",false);
  assert.equal(await learning(store,"a"),false);
  assert.equal(await store.db.get(`SELECT 1 FROM signals WHERE "user"='a'`),undefined);
  assert.ok(await learning(store,"b"));
});

test("本人义务默认通知，管理员按类启用与退回，平台送达、查看和处理分别统计",async t=>{
  const {store,index}=await fixture(t);
  await bind(store);
  await store.consent("a",true);await store.snapshot("a","20241234");
  await index.merge([feed(1,"静默")],false);
  await index.merge([feed(2,"CSP 报名")],false);
  await index.save("campus/2","2024级务必报名，"+deadline,[]);
  const school:Model=async args=>{
    assert.doesNotMatch(JSON.stringify(args.messages),/20241234/);
    return [{type:"tool_use",id:"m",name:"notice_facts",input:{matters:[{...fact("CSP 报名"),audience:["2024级"],
      actions:[{text:"务必报名",times:[{kind:"截止",raw:deadline}]}]}]}}];
  };
  await processEvents(store,index,school);
  const report=await dashboard(store,"本人义务",30,now);
  assert.equal(report.samples[0].mode,"QQ");
  await setRule(store,"本人义务",false,now);
  assert.doesNotMatch(JSON.stringify(report),/20241234|23456789/);
  assert.equal(await claim(store,index,bot),undefined);
  assert.equal(await setRule(store,"偏好建议",true,now),false);
  await setRule(store,"本人义务",true,now);
  await processEvents(store,index,school);
  await setRule(store,"本人义务",false,now);
  assert.equal(await claim(store,index,bot),undefined);
  await setRule(store,"本人义务",true,now);
  await processEvents(store,index,school);
  const job=(await claim(store,index,bot))!;
  assert.ok(job);
  await receipt(store,bot,job.id,"sent","201",now+3000);
  const [c]=(await inbox(store,"a",now)).cards;
  assert.equal(c.detail.level,"必办");
  assert.equal((await dashboard(store,"",30,now+3000)).metrics["站内已查看"],"0 件");
  await dispose(store,"a",c.id,c.version,"已读","",now+5000);
  await dispose(store,"a",c.id,c.version,"已处理","",now+90000);
  const {metrics}=await dashboard(store,"",30,now+90000);
  assert.equal(metrics["站内已查看"],"1 件");
  assert.equal(metrics["平台发送成功"],"1 件");
  assert.equal(metrics["确认已处理"],"1 件");
  assert.match(metrics["办结后仍提醒"],/^0%/);
  assert.equal(await claim(store,index,bot,now+86400000),undefined);
});

test("重复来源不重复提醒，标记不相关只影响一条关注，站内稍后与关闭此类",async t=>{
  const {store,index}=await fixture(t);
  for (const text of ["CSP","认证"]) await store.change("a","",{text,once:false,until:""},now);
  await index.merge([feed(1,"历史"),feed(8,"开课历史","courses")],false);
  await index.merge([feed(2),feed(3,"CSP 报名","courses")],false);
  for (const key of ["campus/2","courses/3"]) await index.save(key,deadline,[]);
  await processEvents(store,index,model);
  const list=(await inbox(store,"a",now)).cards;
  assert.equal(list.length,1);
  const [card]=list;
  assert.equal(card.sources.length,2);
  assert.equal(card.detail.matches.length,2);
  const act=async (op:string,target="")=>await dispose(store,"a",card.id,card.version,op,target,now);
  assert.ok(await act("不相关",card.detail.matches[0].id));
  await processEvents(store,index,model);
  assert.equal((await inbox(store,"a",now)).cards[0].detail.matches.length,1);
  assert.ok(await act("稍后",String(now+3600000)));
  assert.equal((await inbox(store,"a",now)).cards.length,0);
  assert.equal((await inbox(store,"a",now+3600000)).cards.length,1);
  assert.ok(await act("关闭此类"));
  await processEvents(store,index,model);
  assert.equal((await inbox(store,"a",now)).cards.length,0);
  assert.deepEqual((await inbox(store,"a",now)).muted,["认证"]);
});

test("语义证据不符、迟到的旧版本、无效时间均不会生成错误计划",async t=>{
  const {store,index}=await fixture(t);
  await bind(store);
  await store.change("a","",{text:"CSP",once:true,until:""},now);
  await index.merge([feed(1,"静默")],false);
  await index.merge([feed(2)],false);
  await index.save("campus/2",deadline,[]);
  await processEvents(store,index,async args=>{
    await index.save("campus/2","时间另行通知",[]);
    return model(args);
  });
  assert.equal((await inbox(store,"a",now)).cards.length,0);
  await processEvents(store,index,async args=>args.tools[0].name==="matches"?
    [{type:"tool_use",name:"matches",id:"1",input:{match:true,hit:["CSP"],excluded:[],evidence:["虚构证据"]}}]:model(args));
  assert.equal((await inbox(store,"a",now)).cards.length,0);
  await processEvents(store,index,model);
  assert.equal((await inbox(store,"a",now)).cards[0].ends,null);
  assert.equal(await store.db.get(`SELECT 1 FROM agenda_queue WHERE purpose LIKE '截止前%'`),undefined);
});

test("入学年在无课表授权时仍有效，退出大工取消年级提醒，识别不依赖完整学号",async t=>{
  const {store,index}=await fixture(t);
  await bind(store);
  assert.equal(await store.rememberYear("a","2024123456"),true);
  assert.equal(await store.rememberYear("a","2024123456"),false);
  assert.equal((await store.profile("a")).synced,false);
  await store.consent("a",false);
  assert.equal((await store.profile("a")).year,"2024");
  assert.doesNotMatch(JSON.stringify(await store.profile("a")),/123456/);
  await index.merge([feed(1,"静默")],false);
  await index.merge([feed(2,"CSP 报名")],false);
  await index.save("campus/2","2024级务必报名，"+deadline,[]);
  const published:Model=async()=>[{type:"tool_use",id:"a",name:"notice_facts",input:{matters:[{
    ...fact("CSP 报名"),audience:["2024级"],actions:[{text:"务必报名",times:[{kind:"截止",raw:deadline}]}],
  }]}}];
  await processEvents(store,index,published,now+2*86400000);
  const card=(await inbox(store,"a",now+2*86400000)).cards[0];
  assert.equal(card.detail.level,"必办");
  assert.equal(card.next,now+2*86400000);
  await store.clearSchool("a");
  assert.equal((await store.profile("a")).year,undefined);
  assert.equal(await claim(store,index,bot,now+2*86400000),undefined);
});

test("报名开放立即发，未知资格只提示核对，严格资格关注保持站内，领取互斥",async t=>{
  const {store,index}=await fixture(t);
  await index.merge([feed(1,"静默")],false);
  await index.merge([feed(2)],false);
  await index.save("campus/2","2024级未使用过免费机会，即日起报名，"+deadline,[]);
  for(const [id,number] of [["a",qq],["b","34567890"]]){
    await bind(store,id,number);
    await store.rememberYear(id,"2024123456");
    await store.change(id,"",{text:"CSP",once:true,until:"",eligibleOnly:id==="b"},now);
  }
  const publish:Model=async args=>args.tools[0].name==="matches"?model(args):[{type:"tool_use",id:"a",name:"notice_facts",
    input:{matters:[{...fact("CSP 报名"),audience:["2024级","未使用过免费机会"]}]}}];
  await processEvents(store,index,publish,now);
  const jobs=await Promise.all([claim(store,index,bot,now),claim(store,index,bot,now)]);
  assert.equal(jobs.filter(Boolean).length,1);
  const job=jobs.find(Boolean)!;
  assert.equal(job.qq,qq);
  assert.match(job.text,/核实资格/);
  assert.match(job.text,/截止/);
  assert.doesNotMatch(job.text,/2024123456/);
  assert.equal((await inbox(store,"b",now)).cards[0].next,null);
});

test("入学年份支持年级区间、列举和排除条件，不把学年范围当作年级",async t=>{
  const {store}=await fixture(t);
  await store.rememberYear("a","20240001");
  const student=await store.profile("a");
  const match=(audience:string,year=student.year)=>assessImpact({...student,year},{
    topic:"CSP 认证",category:"认证",audience:[audience],courses:[],actions:[],evidence:[]
  },now,false,false).eligibility;
  for(const scope of ["2023–2025 级","2023级至2025级","2022级及以后","2025级及以前","2023、2024、2025级"]) {
    assert.equal(match(scope),"满足",scope);
    assert.equal(match(scope,""),"信息不足",scope);
  }
  assert.equal(match("2022级及以后","2022"),"满足");
  assert.equal(match("2022级及以后","2021"),"不满足");
  assert.equal(match("2023-2025级","2026"),"不满足");
  assert.equal(match("2023级至2025级（不含2024级）"),"不满足");
  assert.equal(match("2024级除外"),"不满足");
  assert.equal(match("2025-2026学年全校学生"),"满足");
});
