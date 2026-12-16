// 以带标注的公开场景验证投递决策。抽取、关注匹配和 QQ 回执均为本机模拟。
import { mock } from "node:test";
import { performance } from "node:perf_hooks";
import { Database } from "../backend/runtime/lib/database.ts";
import { NoticeIndex } from "../backend/runtime/lib/notices/index.ts";
import { noticeRef } from "../backend/runtime/lib/notices/feed.ts";
import { PushStore } from "../backend/runtime/lib/agent/proactive/store.ts";
import { processEvents, claim, receipt } from "../backend/runtime/lib/agent/proactive/delivery.ts";
import { migrate } from "./migrate.mjs";

const now=Date.parse("2026-11-17T10:00:00+08:00");
const schema="replay_"+crypto.randomUUID().replaceAll("-","");
const db=new Database(process.env.TEST_DATABASE_URL??process.env.DATABASE_URL,schema);
const store=new PushStore(db), index=new NoticeIndex(db);
const samples=[
  ["第44次 CSP 认证报名","即日起报名","",true],
  ["本科生选课变更","务必确认","2024级",true],
  ["博士研究生复试","务必确认","博士研究生",false],
  ["论文定稿","务必提交","2023级",false],
  ["第45次 CSP 认证报名","即日起报名","未使用过免费机会",true],
  ["创新实践报名","自愿参加","",false],
  ["教学班信息核对","务必确认","2024级",true],
];
const published=Date.parse("2026-11-17T09:59:00+08:00"),deadline="11月17日 17:00";
const bot="12345678";
const notice=(id,title)=>({title,source:"campus",date:"2026-11-17",url:noticeRef("campus",String(id)).url});
const feed=notices=>[{source:"campus",status:"ok",notices}];
const model=async ({tools,messages})=>{
  const {name}=tools[0];
  const {title,interest}=JSON.parse(messages[0].content[0].text);
  const [,text,audience]=samples.find(([topic])=>topic===title);
  const input=name==="matches"?{match:title.includes(interest),hit:[interest],evidence:[title],excluded:[]}:
    {matters:[{topic:title,category:"报名",audience:audience?[audience]:[],courses:[],actions:[
      {text,times:[{kind:"截止",raw:deadline}]}],evidence:[title]}]};
  return [{type:"tool_use",id:"fixture",name,input}];
};

await db.run("CREATE SCHEMA "+schema);
try {
  await migrate(db);
  mock.timers.enable({apis:["Date"],now});
  await db.run("INSERT INTO robots VALUES($1,$2)",bot,now);
  await store.bind("student","23456789",now);
  await store.preferences("student",{level:"本科生",campus:"开发区校区",major:"软件工程",preferences:"创新实践"});
  await store.rememberYear("student","20240000");
  await store.change("student","",{text:"CSP",once:false,until:""});
  await index.merge(feed([notice(100,"静默基线")]),false);
  const first=performance.now();
  await index.merge(feed(samples.map(([title],i)=>notice(i+1,title))),false);
  const listed=performance.now();
  for(const [i,[title,action,scope]] of samples.entries()){
    await index.save("campus/"+(i+1),[title,scope,action,deadline].join("，"),[]);
  }
  const ready=performance.now();
  await processEvents(store,index,model,now);
  await processEvents(store,index,model,now);
  const done=performance.now();
  const sent=[];
  let job;
  while((job=await claim(store,index,bot,now))){
    await receipt(store,bot,job.id,"sent",String(sent.length+1),now+1000);
    sent.push(...samples.filter(([title])=>job.text.includes(title)).map(([title])=>title));
  }
  const expected=samples.filter(row=>row[3]).map(([title])=>title);
  const actual=new Set(sent);
  const missed=expected.filter(title=>!actual.has(title)).length;
  const falseAlerts=[...actual].filter(title=>!expected.includes(title)).length;
  const duplicates=sent.length-actual.size;
  const ratio=(value,total)=>total?Number((value/total).toFixed(4)):0;
  console.log(JSON.stringify({samples:samples.length,expected:expected.length,delivered:sent.length,
    simulatedDiscoverySeconds:(now-published)/1000,
    listMs:Math.round(listed-first),readMs:Math.round(ready-listed),analysisMs:Math.round(done-ready),
    beforeDeadline:ratio(expected.length-missed,expected.length),
    falseAlerts:ratio(falseAlerts,actual.size),missed:ratio(missed,expected.length),duplicates:ratio(duplicates,sent.length)}));
  if(missed||falseAlerts||duplicates)process.exitCode=1;
} finally {
  mock.timers.reset();
  await db.run("DROP SCHEMA "+schema+" CASCADE");
  await db.close();
}
