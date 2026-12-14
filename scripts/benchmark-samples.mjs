import { createHash } from "node:crypto";
import { mkdirSync, chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { dataDir } from "../src/lib/site/paths.ts";
import { NoticeIndex } from "../src/lib/notices/index.ts";
import { chunks, vectorFile } from "../src/lib/notices/vectors.ts";
import { embeddingVersion } from "../src/lib/notices/embedding.ts";
import { cases } from "./answer-cases.mjs";

export const baseline = "78977b31facebaa4aa4df120b00e401e8ee9adeb";
export const sampleDir = join(dataDir, "benchmarks", "baseline-v1");
export const fingerprint = "f40a5a26637265ffa03f9fda6532ac186515192d916704cc9c41f82abac00be6";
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

// 只复制公开数据。对逻辑记录做摘要，避免 WAL 检查点和数据库页布局影响比较。
export function verify(dir) {
  const index = new NoticeIndex(dir, { readOnly: true });
  const vectors = new DatabaseSync(join(dir, vectorFile), { readOnly: true });
  try {
    const docs = index.vectorDocuments();
    const hash = createHash("sha256").update(JSON.stringify(docs)).digest("hex");
    const expected = new Map(docs.flatMap(chunks).map(c => [c.hash, c]));
    if (
      docs.length !== 1048 ||
      expected.size !== 2424 ||
      hash !== fingerprint ||
      index.status().partial ||
      embeddingVersion !== "siliconflow:BAAI/bge-m3:dense:1024:v1"
    )
      throw Error("通知或编码版本与 V1 不一致");
    const digest = createHash("sha256");
    for (const r of vectors.prepare("SELECT * FROM chunks ORDER BY notice_key,chunk_index").iterate()) {
      const c = expected.get(r.content_hash);
      if (
        !c ||
        c.key !== r.notice_key ||
        c.position !== r.chunk_index ||
        c.text !== r.chunk_text ||
        r.vector.length !== 4096 ||
        r.model_digest !== embeddingVersion
      )
        throw Error("分片校验失败");
      digest.update(c.hash).update(r.vector);
      expected.delete(c.hash);
    }
    if (expected.size) throw Error("向量不完整");
    const result = digest.digest("hex");
    if (result !== "bffaa50a180dc0947b5e553acc51fa39f914ea233eb6175582263a406587c988")
      throw Error("向量指纹与 V1 不一致");
    return result;
  } finally {
    vectors.close();
    index.close();
  }
}

export async function copyPublic(from, to) {
  for (const name of ["notices.sqlite", vectorFile]) {
    const db = new DatabaseSync(join(from, name), { readOnly: true });
    try {
      await backup(db, join(to, name));
    } finally {
      db.close();
    }
  }
}

export async function freeze() {
  if (!existsSync(sampleDir)) {
    const before = verify(dataDir);
    mkdirSync(sampleDir, { recursive: true, mode: 0o700 });
    await copyPublic(dataDir, sampleDir);
    if (verify(sampleDir) !== before || verify(dataDir) !== before) throw Error("备份期间数据发生变化");
    for (const name of ["notices.sqlite", vectorFile]) chmodSync(join(sampleDir, name), 0o400);
  }
  console.log({ baseline, fingerprint, vectors: verify(sampleDir), embeddingVersion });
}

if (import.meta.main) await freeze();
