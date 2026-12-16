import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Database } from "../backend/runtime/lib/database.ts";
import { migrate } from "./migrate.mjs";
import { campus, software, clock, fingerprint, samplePath } from "./benchmark-samples.mjs";
import { NoticeIndex } from "../backend/runtime/lib/notices/index.ts";
import { academicCalendar } from "../backend/runtime/lib/agent/calendar.ts";
import { buildHarness } from "../backend/runtime/lib/agent/harness.ts";
import { ragQuery } from "../backend/runtime/lib/agent/rag.ts";
import { createRetrieval } from "../backend/runtime/lib/agent/retrieval.ts";
import { bgeM3, embeddingVersion } from "../backend/runtime/lib/notices/embedding.ts";
import { noticeVectors } from "../backend/runtime/lib/agent/semantic.ts";
import { answerNotices } from "../backend/runtime/lib/agent/assistant.ts";

const mode=process.argv[2]??"compare";
assert.ok(["baseline","compare","rank","smoke"].includes(mode),"可用模式 baseline、compare、rank、smoke");
const {hash,data}=JSON.parse(await readFile(samplePath,"utf8"));
assert.equal(fingerprint(data),hash,"公开快照校验失败");
const schema="benchmark_"+crypto.randomUUID().replaceAll("-","");
const db=new Database(process.env.TEST_DATABASE_URL??process.env.DATABASE_URL,schema);
await db.run("CREATE SCHEMA "+schema);
try {
  await migrate(db);
  await db.run("INSERT INTO notices SELECT * FROM json_populate_recordset(NULL::notices,$1)",JSON.stringify(data.docs));
  await db.run(`INSERT INTO notice_versions(id,key,hash,observed,kind,silent,snapshot) OVERRIDING SYSTEM VALUE
      SELECT version,key,'sample',0,'new',1,'{}'::jsonb FROM notices`);
  for(let i=0;i<data.parts.length;i+=100) {
    await db.run("INSERT INTO passages SELECT * FROM json_populate_recordset(NULL::passages,$1)",JSON.stringify(data.parts.slice(i,i+100)));
  }
  const index=new NoticeIndex(db);
  const now=new Date(clock);
  const client=mode==="rank"?bgeM3():undefined;
  if(mode==="rank"&&!client)throw Error("rank 需要配置独立向量密钥");
  const samples=mode==="smoke"?[campus[0]]:[...campus,...software];
  const times=[];
  for(const sample of samples){
    const question=sample.question;
    const harness=buildHarness({question,history:[]},academicCalendar(now),now);
    const query=ragQuery(harness);
    const signal=AbortSignal.timeout(15000);
    const start=performance.now();
    // 离线的文档向量仅用于验证运算和测时，不用于报告口语召回率。
    const probe=data.parts[times.length%data.parts.length];
    const vectors=mode==="baseline"?undefined:noticeVectors(index,client??{
      version:embeddingVersion,embed:async()=>[Float32Array.from(JSON.parse(probe.embedding))],
    });
    const tools=createRetrieval(index,harness,signal,undefined,vectors,query.identifierGroups);
    const hits=await tools.lookup(query,1);
    times.push(performance.now()-start);
    if(mode==="rank"){
      const ranks=sample.sources.map(group=>hits.findIndex(h=>group.includes(h.key))+1);
      console.log(JSON.stringify({id:sample.id,ranks}));
      if(ranks.includes(0))process.exitCode=1;
    }
    if(mode==="smoke"){
      assert.ok(hits.length>0);
      let done=false;
      await answerNotices({question,history:[]},{index,vectors,model:async({onText})=>{
        const text="已核对原文。[1]";onText(text);return [{type:"text",text}];
      }},signal,event=>{if(event.type==="done")done=event.sources.length===1;},"rag");
      assert.ok(done);
    }
  }
  times.sort((a,b)=>a-b);
  console.log(JSON.stringify({mode,hash,clock,count:times.length,p50:times[Math.floor(times.length*.5)],p95:times[Math.floor(times.length*.95)]}));
}finally{
  await db.run("DROP SCHEMA "+schema+" CASCADE");
  await db.close();
}
