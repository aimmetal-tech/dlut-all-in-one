import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { testDatabase } from "./postgres.ts";
import { NoticeIndex } from "../backend/runtime/lib/notices/index.ts";
import { noticeRef } from "../frontend/src/lib/notices/feed.ts";
import { SiteStore } from "../backend/runtime/lib/site/store.ts";
import { siteCookie } from "../backend/runtime/lib/site/http.ts";
import { answerNotices, type Assistant } from "../backend/runtime/lib/agent/assistant.ts";
import { handleChat } from "../backend/runtime/lib/agent/http.ts";
import { createModel, type Block, type Model } from "../backend/runtime/lib/agent/model.ts";
import { type AnswerEvent, type ChatInput } from "../frontend/src/lib/agent/chat.ts";
import { ConversationStore } from "../backend/runtime/lib/agent/conversation.ts";
import { handleQQ } from "../backend/runtime/lib/agent/proactive/qq.ts";
import { receipt } from "../backend/runtime/lib/agent/proactive/delivery.ts";
import { PushStore } from "../backend/runtime/lib/agent/proactive/store.ts";
import { manageFollow } from "../backend/runtime/lib/agent/proactive/follow.ts";
import { academicCalendar, noticeScope } from "../backend/runtime/lib/agent/calendar.ts";

const call=(name:string,input:unknown={}):Block=>({type:"tool_use",name,input,id:crypto.randomUUID()});
const reply=(text:string):Block=>({type:"text",text});
function script(...steps:(string|Block[])[]):Model {
  return async ({choice})=>{
    assert.equal(choice,undefined);
    const step=steps.shift();
    assert.ok(step,"额外的模型请求");
    return typeof step==="string"?[reply(step)]:step;
  };
}

async function fixture(t:TestContext) {
  const db=await testDatabase(t);
  const index=new NoticeIndex(db);
  const docs=Array.from({length:12},(_,i)=>({
    source:"campus" as const,title:"校区选课公告 "+(i+1),
    date:"2026-12-"+String(i+1).padStart(2,"0"),url:noticeRef("campus",String(i+1))!.url,
  }));
  await index.merge([{source:"campus",status:"ok",notices:docs}],true);
  for(let i=1;i<=12;i++)await index.save("campus/"+i,"预选不分先后，请在公告所述时间办理。",[]);
  return {db,index};
}

async function run(question:string,assistant:Assistant,history:ChatInput["history"]=[]) {
  const events:AnswerEvent[]=[];
  await answerNotices({question,history},assistant,new AbortController().signal,event=>events.push(event));
  const done=events.at(-1)!;
  assert.equal(done.type,"done");
  return {done,events,text:events.flatMap(e=>e.type==="delta"?[e.text]:[]).join("")};
}

test("三种口语浏览由模型选择列表，日期稳定、10 条可点，零向量且不占正文额度",async t=>{
  const {index}=await fixture(t);
  for(const question of ["最近有啥通知","学校有啥动静","这几天发了什么"]) {
    let calls=0;
    const {done,text,events}=await run(question,{index,wiki:async()=>assert.fail("未选择 Wiki"),
      student:async()=>assert.fail("不读教务"),follow:async()=>assert.fail("不写关注"),
      vectors:{encode:async()=>assert.fail("不编码列表")},
      model:async ({tools,choice,onText})=>{
        assert.equal(choice,undefined);
        assert.equal(++calls,1);
        assert.deepEqual(tools.map(t=>t.name),["list_notices","search_notices","read_notice","search_wiki","get_student_profile","get_timetable","manage_follow"]);
        onText("过渡内容");
        return [reply("过渡内容"),call("list_notices")];
      }});
    assert.equal(done.sources.length,10);
    assert.equal(done.steps?.[0].count,10);
    assert.deepEqual(done.sources.map(s=>s.date),Array.from({length:10},(_,i)=>"2026-12-"+String(12-i).padStart(2,"0")));
    assert.match(text,/2026-12-12 · 校区通知 · 校区选课公告 12 \[1\]/);
    assert.doesNotMatch(text,/过渡内容/);
    assert.equal(events.filter(e=>e.type==="step").length,1);
    assert.equal(done.reusable,true);
  }
  const broad=await run("这几天发了什么",{index,model:script([call("list_notices",{
    limit:5,from:"2026-12-11",to:"2026-12-12",
  })])});
  assert.equal(broad.done.sources.length,10,"不能擅自把模糊时间收窄成两天或限制成五条");
  const one=await run("截至12月4日的最新一条校区通知",{index,model:script([call("list_notices",{source:"campus",limit:1,to:"2026-12-04"})])});
  assert.deepEqual(one.done.sources.map(s=>s.href),["/notices/campus/4"]);
});

test("问候与澄清不检查通知库，错误参数只作为观察，模型可改选工具",async t=>{
  const no=async()=>assert.fail("没有选择通知工具");
  const index={status:no,read:no,search:no,hasContent:no};
  const greeting=await run("你好",{index,model:script("你好，我能帮你查校园消息。")});
  assert.deepEqual(greeting.done.sources,[]);
  const clarify=await run("就刚才那个",{index,model:script("你想了解哪一条？")});
  assert.match(clarify.text,/哪一条/);
  const db=await fixture(t);
  const corrected=await run("最新两条消息",{index:db.index,model:script([call("list_notices",{source:"private"})],
    [call("list_notices",{limit:2})])});
  assert.equal(corrected.done.steps?.[0].failed,true);
  assert.equal(corrected.done.sources.length,2);
});

test("规则、搜索、读文和个人工具在同一循环内组合，私有信息不进入公开向量或步骤",async t=>{
  const {index}=await fixture(t);
  const article=(await index.read("campus/1"))!;
  const rule="预选不分先后";
  const fake=script([call("search_wiki",{query:"选课规则"})],[call("get_student_profile"),call("get_timetable",{from:"2026-12-15",to:"2026-12-15"})],
    [call("search_notices",{terms:["选课公告"]})],[call("read_notice",{keys:["campus/12"]})],"按规则预选不分先后[1]，见当期选课通知[2]。");
  const {done}=await run("我的课表和选课有没有冲突？",{
    index,wiki:async()=>[{topic:"选课",subject:"预选",rule,scope:"",article,
      evidence:{key:article.key,version:article.version!,location:"正文",period:"2026",formal:true,quote:rule}}],
    student:async req=>req.profile?{profile:{name:"模拟隐私",studentNumber:"2024123456"}}:
      {timetable:{semester:"1",currentSemester:"1",semesters:[{value:"1",label:"秋季"}],startDate:"2026-09-01",endDate:"2027-01-10",
        weeks:[1],currentWeek:1,periods:[],courses:[],sessions:[]}},
    vectors:{encode:async()=>assert.fail("个人资料不可进入向量查询")},
    model:async args=>{
      const content=JSON.stringify(args.messages);
      assert.doesNotMatch(content,/模拟隐私|2024123456/);
      if(args.messages.length>=5)assert.match(content,/2024/);
      return fake(args);
    }});
  assert.deepEqual(done.steps?.map(s=>s.tool),["search_wiki","get_student_profile","get_timetable","search_notices","read_notice"]);
  assert.equal(done.reusable,undefined);
  assert.doesNotMatch(JSON.stringify(done.steps),/2024|2026|选课|校区/);
  assert.deepEqual(done.sources.map(s=>s.number),[1,2]);
});

test("网页只在显式改写时读取上次公开回答，旧版本和个人回复不可再用",async t=>{
  const {index,db}=await fixture(t);
  const store=new ConversationStore(db);
  const first=await run("最新一条消息",{index,model:script([call("list_notices",{limit:1})])});
  const answer="公开回答测试片段 **依据** [3]，示例 `arr[0] + arr[3]`";
  const sources=[{...first.done.sources[0],number:3}];
  await store.save("u",0,{question:"最新消息",answer,sources,steps:first.done.steps,reusable:true},false);
  const history=(await store.context("u",1,false))!;
  const rewrite:Model=async args=>{
    assert.doesNotMatch(args.system,/公开回答测试片段/);
    if(args.messages.length===1)return [call("get_previous_answer")];
    assert.ok(JSON.stringify(args.messages).includes("公开回答测试片段 **依据** [1]，示例 `arr[0] + arr[3]`"));
    return [reply("简化版[1]")];
  };
  const {done}=await run("帮我缩短一下",{index,model:rewrite},history);
  assert.equal(done.sources[0].href,"/notices/campus/12");
  assert.equal((await store.read("u")).turns[0].steps?.[0].tool,"list_notices");
  await index.save("campus/12","正文已更正",[]);
  const changed=await run("缩短一下",{index,model:async args=>{
    if(args.messages.length===1)return [call("get_previous_answer")];
    assert.doesNotMatch(JSON.stringify(args.messages),/公开回答测试片段/);
    assert.match(JSON.stringify(args.messages),/is_error/);
    return [reply("原文有变化，需要重新核对吗？")];
  }},history);
  assert.equal(changed.done.steps?.[0].failed,true);
  await store.save("u",1,{question:"我的课表",answer:"私人课表",sources:[]},false);
  const next=await store.context("u",2,false);
  assert.doesNotMatch(JSON.stringify(next),/私人课表|公开回答测试片段/);
});

test("学期中夹着校区仍按用户指定夏季筛选",()=>{
  const scope=noticeScope("2026年开发区校区夏季小学期的补退选时间",academicCalendar(new Date("2026-12-16")));
  assert.ok(scope?.strict);
  assert.ok(scope.matches("2025-2026学年第三学期（夏季）本科生选课"));
  assert.equal(scope.matches("2026-2027学年第一学期（秋季）本科生选课"),false);
});

test("关注写入只接收本人请求，重答两次仍只有一次操作且能撤销",async t=>{
  const {db,index}=await fixture(t);
  const site=new SiteStore(db),store=new PushStore(db),conversation=new ConversationStore(db);
  const token=await site.register("student","testing-sample",await site.issue(null));
  const user=(await site.user(token))!.id;
  const question="下次 CSP 报名一出就提醒我";
  const host="127.0.0.1:3000";
  const model=script([call("manage_follow",{op:"add",topic:"CSP 报名",once:true,instant:true})]);
  for(let revision=0;revision<3;revision++){
    const result=await handleChat(new Request("http://"+host+"/api/agent/chat",{method:"POST",headers:{
      host,origin:"http://"+host,"content-type":"application/json",cookie:siteCookie(host)+"="+token,
    },body:JSON.stringify({question,revision,retry:revision>0})}),site,()=>({index,model}),conversation);
    const body=await result.text();
    assert.match(body,/已关注/);
    assert.equal(body.includes('"type":"step"'),revision===0);
    assert.match(body,/"tool":"manage_follow"/);
    assert.equal((await store.follows(user)).length,1);
  }
  assert.equal((await db.get("SELECT count(*) count FROM commands"))!.count,1);
  await manageFollow(store,user,"web:default","撤销",{op:"undo"},"undo",()=>true);
  assert.deepEqual(await store.follows(user),[]);
  for(const q of ["怎么关注","看看最新通知","不要关注 CSP"]){
    assert.equal(await manageFollow(store,user,"web:default",q,{op:"add",topic:"CSP"},"injected",()=>true),undefined);
  }
  assert.deepEqual(await store.follows(user),[]);
});

test("上游 402 在网页与 QQ 统一提示服务端内部错误，不泄露余额信息或保存失败回答",async t=>{
  const {index,db}=await fixture(t);
  const site=new SiteStore(db),store=new PushStore(db),conversation=new ConversationStore(db);
  const token=await site.register("student","testing-sample",await site.issue(null));
  const user=(await site.user(token))!.id,host="127.0.0.1:3000";
  const model=createModel({baseURL:"https://model.invalid",apiKey:"fixture",model:"mock"},async()=>Response.json(
    {error:{type:"billing_error",message:"Insufficient Balance"}},{status:402}));
  const web=await handleChat(new Request("http://"+host+"/api/agent/chat",{method:"POST",headers:{
    host,origin:"http://"+host,"content-type":"application/json",cookie:siteCookie(host)+"="+token,
  },body:JSON.stringify({question:"浏览通知",revision:0})}),site,()=>({index,model}),conversation);
  const body=await web.text();
  assert.deepEqual(JSON.parse(body.trim().split("\n").at(-1)!),{type:"error",text:"服务端内部错误"});
  assert.doesNotMatch(body,/billing|Balance|余额|402/);
  assert.equal((await conversation.read(user)).revision,0);
  const bot="12345678",qq="23456789",secret=crypto.randomUUID();
  t.mock.property(process,"env",{...process.env,DLUT_QQ_TOKEN:secret});
  await db.run("INSERT INTO robots VALUES($1,$2)",bot,Date.now());
  await store.bind(user,qq,Date.now());
  const app=await handleQQ(new Request("http://localhost/api/internal/qq/chat",{method:"POST",headers:{
    authorization:"Bearer "+secret,"content-type":"application/json",
  },body:JSON.stringify({bot,qq,message:"55",text:"浏览通知"})}),"chat",()=>store,()=>index,()=>({index,model}));
  const result=await app.json();
  assert.equal(result.text,"服务端内部错误");
  await receipt(store,bot,result.id,"sent","51");
  assert.equal((await db.get("SELECT public_answer FROM messages WHERE id=$1",result.id))?.public_answer,null);
});

test("QQ 只允许改写最近已送达的公开回答，下一条私有回复和解绑均清理正文",async t=>{
  const {index,db}=await fixture(t);
  const store=new PushStore(db);
  const bot="12345678",qq="23456789",secret=crypto.randomUUID();
  t.mock.property(process,"env",{...process.env,DLUT_QQ_TOKEN:secret});
  await db.run("INSERT INTO robots VALUES($1,$2)",bot,Date.now());
  await store.bind("user",qq,Date.now());
  const send=async (text:string,message:string,model:Model)=>{
    const res=await handleQQ(new Request("http://localhost/api/internal/qq/chat",{method:"POST",
      headers:{authorization:"Bearer "+secret,"content-type":"application/json"},
      body:JSON.stringify({bot,qq,message,text})}),"chat",()=>store,()=>index,()=>({index,model,
      student:async()=>({profile:{name:"模拟",studentNumber:"20240000"}})}));
    const job=await res.json();
    await receipt(store,bot,job.id,"sent","1"+message);
    return job.text as string;
  };
  assert.match(await send("最近有啥通知","11",script([call("list_notices",{limit:1})])),/校区选课公告 12/);
  const result=await send("把刚才的回答精简一下","12",async args=>{
    if(args.messages.length===1)return [call("get_previous_answer")];
    assert.match(JSON.stringify(args.messages.at(-1)),/校区选课公告 12/);
    return [reply("选课公告见[1]。")];
  });
  assert.match(result,/选课公告见\[1\]/);
  assert.doesNotMatch(result,/get_previous_answer|执行步骤/);
  assert.equal((await db.get("SELECT count(*) n FROM messages WHERE public_answer IS NOT NULL"))?.n,1);
  assert.match(await send("我的学号","13",script([call("get_student_profile")])),/20240000/);
  assert.equal((await db.get("SELECT count(*) n FROM messages WHERE public_answer IS NOT NULL"))?.n,0);
  await store.unlink("user");
  assert.equal((await db.get("SELECT count(*) n FROM messages"))?.n,0);
});

test("具体学期不能只引用通用规则，补读当期原文后才交付，超时可换工具",async t=>{
  const {index}=await fixture(t);
  const general=(await index.read("campus/1"))!;
  const title="2025-2026学年第三学期（夏季）本科生选课工作安排";
  await index.merge([{source:"campus",status:"ok",notices:[{
    title,source:"campus",date:"2026-06-11",url:noticeRef("campus","81")!.url}]}],false);
  await index.save("campus/81","夏季补退选截止到7月3日",[]);
  const rule="选课规则";
  const {text}=await run("2026年开发区校区夏季小学期的补退选时间",{
    index,wiki:async()=>[{topic:"选课",subject:"预选",rule,scope:"",article:general,
      evidence:{key:general.key,version:general.version!,location:"正文",period:"2023",formal:true,quote:rule}}],
    model:script([call("search_wiki",{query:"选课规则"})],"按照旧办法，没有补退选[1]。",
      [call("search_notices",{terms:["本科生选课工作安排"]})],[call("read_notice",{keys:["campus/81"]})],
      "7月3日截止[2]。")
  });
  assert.equal(text,"7月3日截止[2]。");
  const fallback=await run("帮我查选课",{index,wiki:async()=>{throw new DOMException("hidden","TimeoutError")},
    model:script([call("search_wiki",{query:"选课规则"})],[call("search_notices",{terms:["校区选课"]})],
      [call("read_notice",{keys:["campus/12"]})],"预选不分先后[1]。")});
  assert.ok(fallback.done.steps?.[0].failed);
  assert.doesNotMatch(JSON.stringify(fallback.events),/hidden/);
});

test("单一上轮来源能创建后续关注，未指定多条中的哪一条则先澄清",async t=>{
  const {db}=await fixture(t),store=new PushStore(db);
  const one={title:"第44次 CSP 认证报名",date:"2026-11-17",key:"campus/9773",number:1,files:[]};
  const args={op:"add",topic:"类似通知"};
  const add=(user:string,refs:typeof one[])=>manageFollow(store,user,"web:default","下次出现类似通知直接提醒我",args,user,()=>true,Date.now(),refs);
  assert.match((await add("a",[one]))!,/已关注/);
  const [item]=await store.follows("a");
  assert.equal(item.text,"CSP 认证");
  assert.ok(item.once && item.instant);
  const refs=[one,{...one,number:2,title:"国家奖学金申报通知"}];
  assert.match((await add("b",refs))!,/哪条/);
  assert.deepEqual(await store.follows("b"),[]);
  assert.match((await manageFollow(store,"b","web:default","第二条",args,"reply",()=>true,Date.now(),refs))!,/已关注/);
  const [selected]=await store.follows("b");
  assert.equal(selected.text,"奖学金");
  assert.ok(selected.once && selected.instant);
});
