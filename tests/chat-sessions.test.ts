import assert from "node:assert/strict";
import { test } from "node:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { testDatabase } from "./postgres.ts";
import { citationNumbers, remarkCitations } from "../frontend/src/lib/agent/markdown.ts";
import { ConversationStore } from "../backend/runtime/lib/agent/conversation.ts";
import { handleChat } from "../backend/runtime/lib/agent/http.ts";
import type { Model } from "../backend/runtime/lib/agent/model.ts";
import { NoticeIndex } from "../backend/runtime/lib/notices/index.ts";
import { PushStore } from "../backend/runtime/lib/agent/proactive/store.ts";
import { handleQQ } from "../backend/runtime/lib/agent/proactive/qq.ts";
import { outgoing, receipt } from "../backend/runtime/lib/agent/proactive/delivery.ts";
import { SiteStore } from "../backend/runtime/lib/site/store.ts";
import { siteCookie } from "../backend/runtime/lib/site/http.ts";

test("Markdown 标题、列表与加粗中的引用可点，代码和链接中的方括号不作为引用",()=>{
  const text=["## 标题 [1]","- **报名** [2][3]","- `a[0]`","", "```js", "arr[9]", "```",
    "[手册 [7]](https://example.org/guide)"].join("\n");
  assert.deepEqual([...citationNumbers(text)],[1,2,3]);
  const root=fromMarkdown(text);
  remarkCitations()(root);
  assert.equal(JSON.stringify(root).match(/"hName":"button"/g)?.length,3);
  assert.match(JSON.stringify(root),/arr\[9\]/);
});

test("新建、切换、续问与删除按账号和会话隔离，失效版本无法写回",async t=>{
  const db=await testDatabase(t);
  const first=new ConversationStore(db), second=new ConversationStore(db,crypto.randomUUID());
  const turn={question:"之前的问题",answer:"**旧回答**",sources:[]};
  await first.save("a",0,turn,false);
  await second.save("a",0,{...turn,question:"另一个问题"},false);
  await second.save("b",0,{...turn,question:"其他人的问题"},false);
  assert.deepEqual((await first.list("a")).map(c=>c.title),["另一个问题","之前的问题"]);
  assert.equal((await second.context("a",1,false))![0].question,"另一个问题");
  assert.equal(await first.save("a",1,{...turn,answer:"已重答"},true),2);
  assert.equal((await second.read("a")).turns[0].answer,turn.answer);
  assert.equal((await first.list("a"))[0].id,"default");
  for(const channel of [first.channel,second.channel,"qq"]){
    await db.run("INSERT INTO proposals VALUES($1,$2,'{}',0)","a",channel);
    await db.run("INSERT INTO commands VALUES($1,$2,'OK')","a",channel+":fixture");
  }
  assert.equal(await first.reset("a",1),null);
  assert.equal(await first.reset("a",2),3);
  assert.equal(await first.save("a",2,turn,false),null);
  assert.deepEqual((await first.list("a")).map(c=>c.id),[second.id]);
  assert.equal((await second.read("b")).turns[0].question,"其他人的问题");
  assert.equal((await db.get("SELECT count(*) n FROM proposals"))!.n,2);
  assert.equal((await db.get("SELECT count(*) n FROM commands"))!.n,2);
});

test("同一网址上的会话列表只给当前账号，HTTP 选中会话后模型看不到其他会话",async t=>{
  const db=await testDatabase(t),site=new SiteStore(db),index=new NoticeIndex(db);
  const token=await site.register("owner","test-only-password",await site.issue(null));
  const user=(await site.user(token))!.id,host="127.0.0.1:3000";
  const a=crypto.randomUUID(),b=crypto.randomUUID();
  const model:Model=async ({system,messages})=>{
    assert.match(system,/支持 Markdown/);
    if(JSON.stringify(messages[0]).includes("乙"))assert.doesNotMatch(system,/甲/);
    return [{type:"text",text:"**已收到**"}];
  };
  const api=(params:string,method="GET",body?:object)=>handleChat(new Request("http://"+host+"/api/agent/chat?"+params,{
    method,headers:{host,origin:"http://"+host,cookie:siteCookie(host)+"="+token,"content-type":"application/json"},
    body:body?JSON.stringify(body):undefined,
  }),site,()=>({index,model}),new ConversationStore(db));
  await new ConversationStore(db,a).save("other",0,{question:"他人的问题",answer:"",sources:[]},false);
  assert.deepEqual(await (await api("list=1")).json(),[]);
  assert.equal((await api("conversationId=invalid")).status,400);
  for(const [id,question] of [[a,"甲"],[b,"乙"]]){
    const result=await api("conversationId="+id,"POST",{question,revision:0});
    assert.match(await result.text(),/"revision":1/);
  }
  const list=await (await api("list=1")).json();
  assert.equal(list.length,2);
  assert.equal(list[0].title,"乙");
  assert.equal((await (await api("conversationId="+a)).json()).turns[0].question,"甲");
  assert.equal((await api("conversationId="+a,"DELETE",{revision:1})).status,200);
  assert.equal((await (await api("list=1")).json())[0].id,b);
  assert.equal((await new ConversationStore(db,a).read("other")).turns.length,1);
  assert.equal((await new ConversationStore(db,b).read(user)).turns.length,1);
});

test("QQ /clear 无需模型，保留网页、其他用户、关注、投递与去重，旧回答和旧引用不能恢复",async t=>{
  const db=await testDatabase(t),store=new PushStore(db),index=new NoticeIndex(db);
  const bot="12345678",qq="23456789",secret=crypto.randomUUID();
  t.mock.property(process,"env",{...process.env,DLUT_QQ_TOKEN:secret});
  await db.run("INSERT INTO robots VALUES($1,$2)",bot,Date.now());
  await store.bind("u",qq,Date.now());
  await store.change("u","",{text:"考试安排",once:false,until:""});
  const web=new ConversationStore(db);
  await web.save("u",0,{question:"网页提问",answer:"网页回答",sources:[]},false);
  await db.run("INSERT INTO proposals VALUES('u','qq','{}',1),('u','web:default','{}',1)");
  await db.run("INSERT INTO commands VALUES('u','qq:old','原操作'),('u','web:default:old','网站指令')");
  const ref={number:1,key:"campus/101",date:"2026-12-15",title:"往期考试",files:[]};
  const old=await outgoing(store,bot,qq,"u","上一条问题",[ref],"旧答",Date.now(),"旧答");
  await receipt(store,bot,old.id,"sent","99");
  await outgoing(store,bot,"33333333","v","他人的问题",[],"其他人",Date.now());
  await db.run("INSERT INTO agenda_queue(id,\"user\",state) VALUES('plan','u','ready')");
  const chat=async (text:string,message:string,model?:Model,reply?:string)=>{
    const res=await handleQQ(new Request("http://localhost/api/internal/qq/chat",{method:"POST",
      headers:{authorization:"Bearer "+secret,"content-type":"application/json"},
      body:JSON.stringify({bot,qq,message,text,reply})}),"chat",()=>store,()=>index,()=>model?{index,model}:assert.fail("清空不应调用模型"));
    return res.json();
  };
  const waiting=Promise.withResolvers<void>(),released=Promise.withResolvers<void>();
  const pending=chat("旧请求","1",async()=>{waiting.resolve(); await released.promise;return [{type:"text",text:"在途回答"}];});
  await waiting.promise;
  const result=await chat(" /clear ","2");
  assert.match(result.text,/已清空当前 QQ 会话/);
  await receipt(store,bot,result.id,"sent","102");
  released.resolve();
  assert.equal(await pending,null);
  assert.equal(await chat("/clear","2"),null);
  assert.equal((await db.get(`SELECT count(*) n FROM messages WHERE "user"='u' AND (question IS NOT NULL OR public_answer IS NOT NULL OR refs<>'[]')`))!.n,0);
  assert.equal((await db.get(`SELECT question FROM messages WHERE "user"='v'`))!.question,"他人的问题");
  assert.deepEqual(await db.all("SELECT channel FROM proposals"),[{channel:"web:default"}]);
  assert.deepEqual(await db.all("SELECT token FROM commands"),[{token:"web:default:old"}]);
  assert.equal((await store.follows("u")).length,1);
  assert.equal((await db.get("SELECT state FROM agenda_queue WHERE id='plan'"))!.state,"ready");
  assert.equal((await web.read("u")).turns.length,1);
  const next=await chat("新问题","3",async ({system})=>{
    assert.doesNotMatch(system,/上一条问题|旧答|往期考试|网页提问|在途回答|\/clear/);
    assert.match(system,/QQ 私聊使用纯文本/);
    return [{type:"text",text:"欢迎提问"}];
  });
  assert.equal(next.text,"欢迎提问");
  assert.match((await chat("第一条","4",async()=>assert.fail(),"99")).text,/找不到/);
});
