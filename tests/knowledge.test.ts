import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { testDatabase } from "./postgres.ts";
import { NoticeIndex } from "../backend/runtime/lib/notices/index.ts";
import { noticeRef, type Notice } from "../frontend/src/lib/notices/feed.ts";
import { archiveFiles, archivedFile, publicDocument, extractPublic } from "../backend/runtime/lib/notices/archive.ts";
import { drain, type Job } from "../backend/runtime/lib/notices/jobs.ts";
import { answerNotices } from "../backend/runtime/lib/agent/assistant.ts";

function item(id:number,title:string):Notice {
  return {title,source:"campus",date:"2026-06-01",url:noticeRef("campus",String(id))!.url};
}

test("并发归档不重复领取，拦截验证页、公开附件去重，删除引用立即不可下载",async t=>{
  const db=await testDatabase(t),index=new NoticeIndex(db);
  const folder=await mkdtemp(join(tmpdir(),"dlut-files-"));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const notices=[item(1,"名单"),item(2,"第二次名单")];
  const url=(id:string)=>"https://jxyxbzzx.dlut.edu.cn/system/_content/download.jsp?urltype=news.DownloadAttachUrl&wbfileid="+id;
  const files=["open","blocked"].map(id=>({id,url:url(id),name:id+".xlsx"}));
  await index.merge([{source:"campus",status:"ok",notices}],true);
  await index.save("campus/1","名单见附件",files);
  let calls=0;
  const run=(job:Job)=>archiveFiles(db,job,async input=>{
    calls++;
    return String(input)===url("open")?new Response("bytes"):new Response('<title>附件下载</title><input name="codeValue">',{headers:{"content-type":"text/html"}});
  },folder);
  await Promise.all([drain(db,"archive",run),drain(db,"archive",run)]);
  assert.equal(calls,3);
  assert.equal((await db.get("SELECT state FROM attachments WHERE id='blocked'"))?.state,"verification");
  assert.equal((await readdir(folder)).length,1);
  const article={...notices[0],id:"1",attachments:files,body:[]};
  assert.equal(await (await archivedFile(db,article,"open",folder))!.text(),"bytes");
  await index.save("campus/2","名单见附件",files.slice(0,1));
  await drain(db,"archive",run);
  assert.equal(calls,3);
  await index.merge([{source:"campus",status:"ok",notices:notices.slice(1)}],true);
  assert.equal(await archivedFile(db,article,"open",folder),undefined);
  assert.equal((await readdir(folder)).length,1);
  assert.equal(publicDocument("考试安排","考生名单.xlsx"),false);
  assert.equal(publicDocument("本科生考试安排","第16周.xlsx"),true);
});

test("本地解析 Word 后进入关键词与问答引用，含学号文件只存档",async t=>{
  // 两份单段的合成 DOCX，分别含公开选课规则和模拟学号。
  const bytes=Buffer.from("UEsDBBQAAAAIAHR6kF10JJxTuwAAAD4BAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbJWQuQ7CMAyGX6XKiqgRAwNquwArMPACVuq2EbkUuxxvT8o1sDHa//FZrk73SFzcnPVcq0EkrgFYD+SQyxDJZ6ULyaHkMfUQUZ+xJ1guFivQwQt5mcvUoZpqSx2OVordLa/ZBF+rRJZVsXkZJ1atMEZrNErW4eLbH8r8TShz8unhwUSeZYOCpjpcKCXTUnHEJHt0uQ6uIbXQBj26jCgn41+80HVG0zc/tcUUNDEb3ztbfhWHxn/ugOfbmgdQSwMEFAAAAAgAdHqQXWF7L0OJAAAA8gAAAAsAAABfcmVscy8ucmVsc43POw4CIRAG4KsQDrCzWlgYoLLZ1ngBAsMjLo8MGPX2UlisxsJy5p98f0accdU9ltxCrI090pqb5KH3egRoJmDSbSoV80hcoaT7GMlD1eaqPcJ+ng9AW4MrsTXZYiWnxe44uzwr/mMX56LBUzG3hLn/qPi6GLImj13yeyEL9r2eBstBCfh4Ub0AUEsDBBQAAAAIAHR6kF1BypEQrwAAAMsAAAARAAAAd29yZC9kb2N1bWVudC54bWyzKbdKyU8uzU3NK1GoyM3JK7Yqt1XKKCkpsNLXL07OSM1NLNbLL0jNA8ql5RflJpYAuUXp+uX5RSkFRfnJqcXFmXnpuTn6RgYGZvq5iZl5SnY25VZJ+SmVILoARBSBiBK7ZwsWvmhofr5k15N93c8XNCo4Ofr4+Pv7GRoZK7xs6Hyxft+T3UufzWl4vrsDyH6xcMWTHbuetrc9bmiy0QdpB5FFYLIATEKs0Ec43w4AUEsBAhQAFAAAAAgAdHqQXXQknFO7AAAAPgEAABMAAAAAAAAAAAAAAIABAAAAAFtDb250ZW50X1R5cGVzXS54bWxQSwECFAAUAAAACAB0epBdYXsvQ4kAAADyAAAACwAAAAAAAAAAAAAAgAHsAAAAX3JlbHMvLnJlbHNQSwECFAAUAAAACAB0epBdQcqREK8AAADLAAAAEQAAAAAAAAAAAAAAgAGeAQAAd29yZC9kb2N1bWVudC54bWxQSwUGAAAAAAMAAwC5AAAAfAIAAAAA","base64");
  const personal=Buffer.from("UEsDBBQAAAAIAHR6kF10JJxTuwAAAD4BAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbJWQuQ7CMAyGX6XKiqgRAwNquwArMPACVuq2EbkUuxxvT8o1sDHa//FZrk73SFzcnPVcq0EkrgFYD+SQyxDJZ6ULyaHkMfUQUZ+xJ1guFivQwQt5mcvUoZpqSx2OVordLa/ZBF+rRJZVsXkZJ1atMEZrNErW4eLbH8r8TShz8unhwUSeZYOCpjpcKCXTUnHEJHt0uQ6uIbXQBj26jCgn41+80HVG0zc/tcUUNDEb3ztbfhWHxn/ugOfbmgdQSwMEFAAAAAgAdHqQXWF7L0OJAAAA8gAAAAsAAABfcmVscy8ucmVsc43POw4CIRAG4KsQDrCzWlgYoLLZ1ngBAsMjLo8MGPX2UlisxsJy5p98f0accdU9ltxCrI090pqb5KH3egRoJmDSbSoV80hcoaT7GMlD1eaqPcJ+ng9AW4MrsTXZYiWnxe44uzwr/mMX56LBUzG3hLn/qPi6GLImj13yeyEL9r2eBstBCfh4Ub0AUEsDBBQAAAAIAHR6kF2GTD+HjQAAAKoAAAARAAAAd29yZC9kb2N1bWVudC54bWyzKbdKyU8uzU3NK1GoyM3JK7Yqt1XKKCkpsNLXL07OSM1NLNbLL0jNA8ql5RflJpYAuUXp+uX5RSkFRfnJqcXFmXnpuTn6RgYGZvq5iZl5SnY25VZJ+SmVILoARBSBiBK7p8snP53Qq/B07bKn/dsVjAyMjA2NjE1MzWz0QbIgsghMFoBJiAn6CNfZAQBQSwECFAAUAAAACAB0epBddCScU7sAAAA+AQAAEwAAAAAAAAAAAAAAgAEAAAAAW0NvbnRlbnRfVHlwZXNdLnhtbFBLAQIUABQAAAAIAHR6kF1hey9DiQAAAPIAAAALAAAAAAAAAAAAAACAAewAAABfcmVscy8ucmVsc1BLAQIUABQAAAAIAHR6kF2GTD+HjQAAAKoAAAARAAAAAAAAAAAAAACAAZ4BAAB3b3JkL2RvY3VtZW50LnhtbFBLBQYAAAAAAwADALkAAABaAgAAAAA=","base64");
  assert.deepEqual(await extractPublic("选课指南.docx",personal),[]);
  const db=await testDatabase(t),index=new NoticeIndex(db);
  const folder=await mkdtemp(join(tmpdir(),"dlut-docx-"));
  t.after(()=>rm(folder,{recursive:true,force:true}));
  const doc=item(1,"选课指南");
  const file={id:"f",name:"选课指南.docx",url:"https://jxyxbzzx.dlut.edu.cn/system/_content/download.jsp?urltype=news.DownloadAttachUrl&wbfileid=f"};
  await index.merge([{source:"campus",status:"ok",notices:[doc]}],true);
  await index.save("campus/1","详见附件",[file]);
  const before=(await index.version("campus/1"))!;
  await drain(db,"archive",job=>archiveFiles(db,job,async()=>new Response(bytes),folder));
  assert.equal((await db.get("SELECT state FROM attachments"))?.state,"indexed");
  assert.ok(!await index.current("campus/1",before.id));
  const hit=(await index.search({terms:["BALLOON123"]}))[0];
  assert.equal(hit.key,"campus/1");
  const calls:string[]=[];
  await answerNotices({question:"BALLOON123",history:[]},{index,model:async({messages,onText})=>{
    if(messages.length===1)return [{type:"tool_use",id:"s",name:"search_notices",input:{terms:["BALLOON123"]}}];
    if(messages.length===3)return [{type:"tool_use",id:"r",name:"read_notice",input:{keys:["campus/1"]}}];
    assert.match(JSON.stringify(messages),/选课以最终课表为准/);
    onText("选课以最终课表为准。[1]");
    return [{type:"text",text:"选课以最终课表为准。[1]"}];
  }},new AbortController().signal,e=>{if(e.type==="done")calls.push(e.sources[0].files[0].name);});
  assert.deepEqual(calls,["选课指南.docx"]);
});
