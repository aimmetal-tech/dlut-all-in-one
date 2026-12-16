// 公开快照只含已发布的资料与文档向量，不导出账号或查询向量。
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { dataDir } from "../backend/runtime/lib/site/paths.ts";
import { Database } from "../backend/runtime/lib/database.ts";
import { embeddingVersion } from "../backend/runtime/lib/notices/embedding.ts";
import { cases } from "./answer-cases.mjs";

export const sampleDir=join(dataDir,"benchmarks","postgres-v1");
export const samplePath=join(sampleDir,"public.json");
export const fingerprint=data=>createHash("sha256").update(JSON.stringify(data)).digest("hex");
export const clock = "2026-12-14T14:30:00+08:00";
export const campus = cases.filter(c => !c.parent && !c.absent);
export const software = [
  ["ss-events/36002", "攀登杯通知"],
  ["ss-events/36192", "2027年美赛怎么报名？"],
  ["ss-events/35772", "Qoder高校创造营大连站的比赛怎么参加？"],
  ["ss-grad/36302", "2027年卓优计划博士12月复试怎么安排的？"],
  ["ss-grad/36272", "软件学院2027年秋季批次申请考核制博士拟录取名单"],
  ["ss-grad/36142", "今年中国石油奖学金软件学院推荐了谁？"],
  ["ss-undergrad/36232", "软件学院2026年12月本科论文什么时候答辩？"],
  ["ss-undergrad/36122", "软件工程创新班2026级导师双选流程"],
  ["ss-undergrad/35682", "软院今年秋季雅思培训班怎么考核？"],
  ["ss-undergrad-files/35232", "软件学院2025级保研排名算哪些课？"],
  ["ss-undergrad-files/33302", "软件学院2023级校外实习要交哪些材料？"],
  ["ss-undergrad-files/31182", "软件学院2024级推免排序办法修订版在哪下载？"],
  ["ss-grad-files/26831", "软件学院硕士学位表格在哪里下载？"],
  ["ss-grad-files/26101", "2025年4月起博士答辩用哪版表格？"],
  ["ss-grad-files/22991", "软件工程博士外审需要哪些材料？"],
  ["ss-results/33792", "软院2026年谁拿了软盟优秀教师奖？"],
  ["ss-results/33762", "华为云公开课进软件学院的报道"],
  ["ss-results/29882", "第十九届挑战杯软件学院拿了什么奖？"],
].map(([key, question]) => ({ id: key, question, sources: [[key]] }));

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  const db=new Database();
  try{
    const data=await db.get(`SELECT
      (SELECT json_agg(n ORDER BY key) FROM notices n WHERE version IS NOT NULL AND NOT stale) docs,
      (SELECT json_agg(p ORDER BY key,part,position) FROM passages p JOIN notices USING(key,version) WHERE NOT stale) parts`);
    if(!data.docs?.length || !data.parts?.length || data.parts.some(p=>p.model!==embeddingVersion||!p.embedding)){
      throw Error("请先完成公开通知和 BGE-M3 同步");
    }
    const hash=fingerprint(data);
    await mkdir(sampleDir,{recursive:true,mode:0o700});
    await writeFile(samplePath,JSON.stringify({hash,data}),{flag:"wx",mode:0o600});
    console.log(JSON.stringify({hash,articles:data.docs.length,passages:data.parts.length}));
  }finally{await db.close();}
}
