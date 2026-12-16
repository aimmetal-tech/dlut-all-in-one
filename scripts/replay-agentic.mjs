// 真实模型只接收固定公开问题与公开库材料。个人和写入工具使用不可用的模拟响应。
import assert from "node:assert/strict";
import { answerNotices } from "../backend/runtime/lib/agent/assistant.ts";
import { createModel, modelConfig } from "../backend/runtime/lib/agent/model.ts";
import { lookupWiki } from "../backend/runtime/lib/agent/wiki.ts";
import { noticeVectors } from "../backend/runtime/lib/agent/semantic.ts";
import { NoticeIndex } from "../backend/runtime/lib/notices/index.ts";
import { bgeM3 } from "../backend/runtime/lib/notices/embedding.ts";

const config=modelConfig(),client=bgeM3();
if (!config || !client) throw Error("请配置对话模型与 BGE-M3");
const model=createModel(config);
const index=new NoticeIndex();
const times=[];
const samples=[
  ["browse-1","最近有啥通知"],
  ["browse-2","学校有啥动静"],
  ["browse-3","这几天发了什么"],
  ["wiki","预选需要抢课吗？"],
  ["notice","第44次 CSP 认证由学院统一缴费的报名截止时间是？"],
  ["follow","那个人缴费呢？"],
  ["rewrite","把刚才的回答整理成简短清单。"],
  ["mixed","请先查本科生选课的一般规则，再核对2026年开发区校区夏季小学期能否补退选、何时截止。"],
];
const history=[];
try {
  const before=await index.revision();
  const latest=await index.search({terms:[]});
  assert.equal(latest.length,10,"公开样本未收录完整");
  for(const [id,question] of samples){
    const trace=[],events=[];
    let embeddings=0;
    const vectors=noticeVectors(index,{version:client.version,embed(text,signal){
      embeddings++;return client.embed(text,signal);
    }});
    const start=performance.now();
    const context=id==="follow"||id==="rewrite"?history:[];
    const mask=()=>({id,ms:Math.round(performance.now()-start),embeddings,
      calls:trace.filter(x=>x.model).length,steps:events.filter(e=>e.type==="step").map(e=>e.step.tool),
      citations:events.at(-1)?.sources?.map(s=>s.href.split("/").slice(-2).join("/"))??[]});
    try{
      await answerNotices({question,history:context},{model,index,vectors,wiki:q=>lookupWiki(index,q),
        student:async()=>({unavailable:"模拟教务未连接"}),follow:async()=>undefined,trace:e=>trace.push(e)},
        AbortSignal.timeout(90000),e=>events.push(e));
      const final=events.at(-1),answer=events.filter(e=>e.type==="delta").map(e=>e.text).join("");
      const report=mask();
      const check=fn=>fn.test(answer);
      const valid=final?.type==="done" && final.sources.length>0 && report.calls<=6 && embeddings<=2;
      let passed=false;
      if(valid){
        const {steps,citations}=report;
        if(id.startsWith("browse"))passed=steps[0]==="list_notices" && report.calls===1 && !embeddings &&
          JSON.stringify(citations)===JSON.stringify(latest.map(n=>n.key));
        if(id==="wiki")passed=steps.includes("search_wiki") && check(/抽签|不分.*先后/);
        if(id==="notice")passed=steps.includes("read_notice") && citations.includes("campus/9773") && check(/11月29日|11[./-]29/);
        if(id==="follow")passed=steps.includes("read_notice") && citations.includes("campus/9773") && check(/12月0?6日|12[./-]0?6/);
        if(id==="rewrite")passed=steps.includes("get_previous_answer") && citations.includes("campus/9773") && check(/12月0?6日|12[./-]0?6/);
        if(id==="mixed")passed=steps.includes("search_wiki") && steps.includes("read_notice") &&
          citations.some(k=>["campus/8773","courses/8763","ss-undergrad/33142"].includes(k)) && check(/7月0?3日|0?7[./-]0?3/);
        if(id==="notice"||id==="follow")history.push({question,publicAnswer:final.reusable?answer:undefined,
          references:final.sources.map(s=>({key:s.href.slice(9),version:s.version,number:s.number,title:s.title,date:s.date,files:s.files.map(f=>f.name)}))});
      }
      times.push(report.ms);
      console.log(JSON.stringify({...report,passed}));
      if(!passed)process.exitCode=1;
    }catch(error){
      console.log(JSON.stringify({...mask(),passed:false,reason:error.name}));
      process.exitCode=1;
      if(error.message==="服务端内部错误")break;
    }
  }
  assert.equal(await index.revision(),before,"测试期间公开版本发生变化");
  if(times.length)console.log({samples:times.length,meanMs:Math.round(times.reduce((a,b)=>a+b)/times.length)});
}finally{await index.db.close()}
