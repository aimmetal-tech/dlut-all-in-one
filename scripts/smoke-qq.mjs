// 仅使用临时数据库、回环 HTTP 和模拟 OneBot。第二个参数指向 nl_robot 仓库。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { Database } from "../backend/runtime/lib/database.ts";
import { migrate } from "./migrate.mjs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { mock } from "node:test";
import { NoticeIndex } from "../backend/runtime/lib/notices/index.ts";
import { noticeRef } from "../backend/runtime/lib/notices/feed.ts";
import { PushStore } from "../backend/runtime/lib/agent/proactive/store.ts";
import { processEvents } from "../backend/runtime/lib/agent/proactive/delivery.ts";
import { handleQQ } from "../backend/runtime/lib/agent/proactive/qq.ts";

process.env.COZELOOP_TRACING = "false";
process.env.COZELOOP_CAPTURE_CONTENT = "false";
delete process.env.COZELOOP_API_TOKEN;
const root = resolve(process.argv[2]);
const python = join(root, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const schema="smoke_"+crypto.randomUUID().replaceAll("-","");
const db=new Database(process.env.TEST_DATABASE_URL??process.env.DATABASE_URL,schema);
await db.run("CREATE SCHEMA "+schema);
await migrate(db);
const index = new NoticeIndex(db);
const store = new PushStore(db);
const now = Date.parse("2026-12-14T10:00+08:00");
mock.timers.enable({ apis:["Date"], now });
process.env.DLUT_QQ_TOKEN = crypto.randomUUID();
const title = "CSP 报名";
const facts = {topic:title,category:"认证",audience:[],courses:[],actions:[{text:"网上报名",times:[{kind:"截止",raw:"12月18日"}]}],evidence:[title]};
const model = async ({tools,messages,onText}) => {
  const call=(name,input)=>[{type:"tool_use",id:"t"+messages.length,name,input}];
  if(tools[0]?.name==="notice_facts")return call("notice_facts",{matters:JSON.stringify(messages).includes("静默基线")?[]:[facts]});
  if(tools[0]?.name==="matches")return call("matches",{match:true,hit:["CSP"],excluded:[],evidence:[title]});
  const question=messages[0].content[0].text;
  if(messages.length===1){
    if(question==="我的学号")return call("get_student_profile",{});
    if(question.startsWith("以后"))return call("manage_follow",{op:"add",topic:"CSP 报名"});
    if(question==="我的关注有哪些")return call("manage_follow",{op:"query"});
    if(question.startsWith("取消关注"))return call("manage_follow",{op:"remove",target:"1"});
    if(question==="确认")return call("manage_follow",{op:"confirm"});
    return call("search_notices",{terms:["CSP"]});
  }
  if(messages.length===3)return call("read_notice",{keys:["campus/2"]});
  assert.match(JSON.stringify(messages.at(-1)),/学院不代缴/);
  const text=question.includes("缴费")?"学院不代缴。[1]":"网上报名。[1]";
  onText(text);
  return [{type:"text",text}];
};
const connect = () => ({ index, model, student: async () => ({profile:{name:"模拟用户",studentNumber:"20240000"}}) });
const server = createServer(async (req,res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const action = req.url.split("/").at(-1);
  const request = new Request("http://127.0.0.1"+req.url,{ method:"POST",headers:req.headers,body:Buffer.concat(chunks) });
  const result = await handleQQ(request,action,()=>store,()=>index,connect);
  res.writeHead(result.status,{"content-type":"application/json"});
  res.end(await result.text());
});
const setup = String.raw`
import asyncio, os, sys, importlib.util
from pathlib import Path
from unittest.mock import Mock, AsyncMock
path = Path("tests/test_dlut_assistant.py")
sys.path.insert(0, str(Path.cwd()))
spec = importlib.util.spec_from_file_location("fixtures",path)
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)
fixture.setUpModule()
p = fixture.plugin
p.BASE = sys.argv[1]
p.resolve = lambda key: os.environ["DLUT_QQ_TOKEN"]
bot = Mock(self_id="12345678")
sent = []
async def send_private_msg(user_id,message):
    assert user_id == 23456789
    sent.append(str(message))
    return {"message_id":100+len(sent)}
bot.send_private_msg = send_private_msg
matcher = Mock(send=AsyncMock())
async def ask(text, mid, reply=None):
    event = fixture.incoming(text)
    event.message_id = mid
    if reply:
        event.reply = Mock(message_id=reply)
    await p.handle(bot,event,matcher)
`;
try {
  await new Promise(r => server.listen(0,"127.0.0.1",r));
  const run = async source => {
    const script = setup + "\nasync def main():\n" + source.trim().split("\n").map(l => "    "+l).join("\n") +
      "\ntry: asyncio.run(main())\nfinally: fixture.tearDownModule()";
    await promisify(execFile)(python,["-c",script,"http://127.0.0.1:"+server.address().port+"/api/internal/qq/"],
      { cwd:root, env:{ ...process.env, PYTHONUTF8:"1" },timeout:30000 })
      .catch(e => { throw new Error(e.stderr?.slice(0,1400) || e.code); });
  };
  await run('assert await p.request(bot,"outbox") is None');
  await store.preferences("sample",{level:"",major:"",preferences:"CSP"});
  assert.equal(await store.bind("sample","23456789",now),"bound");
  for (const id of [1,2]) {
    await index.merge([{source:"campus",status:"ok",notices:[{ source:"campus", title:id===2 ? title : "静默基线",
      date:"2026-12-14",url:noticeRef("campus",String(id)).url }]}],false);
    await index.save("campus/"+id,"12月18日前网上报名，学院不代缴。",[]);
  }
  await processEvents(store,index,model);
  assert.equal((await db.get("SELECT count(*) n FROM agenda_queue WHERE state='ready'")).n,0);
  await store.change("sample","",{text:"CSP",once:false,until:"",digests:["10:00"]},now);
  await processEvents(store,index,model);
  await run(`
job = await p.request(bot,"outbox")
await p.send(bot,job)
assert "CSP" in sent[-1] and "你关注了" in sent[-1]
await ask("我的学号",1)
assert "20240000" in sent[-1]
await ask("以后有 CSP 报名通知告诉我",2)
assert "已关注" in sent[-1]
await ask("我的关注有哪些",3)
assert "CSP" in sent[-1]
await ask("怎么报名",4)
assert "网上报名" in sent[-1]
await ask("学院能帮忙缴费吗",5)
assert "学院不代缴" in sent[-1]
await ask("怎么报名",6,101)
assert "网上报名" in sent[-1]
await ask("取消关注 1",7)
await ask("确认",8)
assert "已取消" in sent[-2]
await ask("确认",8)
assert len(sent)==9
await ask("/clear",9)
assert "已清空当前 QQ 会话" in sent[-1]
await ask("/clear",9)
assert len(sent)==10`);
  assert.equal((await store.follows("sample")).length,1);
  assert.equal((await db.get("SELECT count(*) AS n FROM messages WHERE state='sent'")).n,10);
  console.log("QQ 跨仓模拟通过：号码直绑、首次私聊前推送、首问查学号、关注、连续追问、引用回复、取消、回执、/clear 和去重");
} finally {
  server.close();
  mock.timers.reset();
  await db.run("DROP SCHEMA "+schema+" CASCADE");
  await db.close();
}
