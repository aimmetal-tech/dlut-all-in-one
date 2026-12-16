import type { Database } from "../database.ts";
import { termsFor } from "./bm25.ts";
import { createHash } from "node:crypto";
import { dimensions, embeddingModel, type Embedder } from "./embedding.ts";
import { sourceLabel } from "./feed.ts";
import type { IndexedNotice } from "./index.ts";

const chunkSize = 500, overlap = 60, batchSize = 8;
const format = [embeddingModel, dimensions, chunkSize, overlap, "notice-v1"].join(":");
type Chunk = { key: string; position: number; hash: string; text: string; input: string };

export function chunks(article: IndexedNotice): Chunk[] {
  const { key, title, source, text, attachments } = article;
  const wechat = key.startsWith("wechat/");
  const content = wechat ? title : [text, ...attachments.map(f => f.name)].filter(Boolean).join("\n") || title;
  const result: Chunk[] = [];
  for (let start = 0; start < content.length;) {
    let end = Math.min(content.length, start + chunkSize);
    if (end < content.length) {
      const boundary = content.lastIndexOf("\n", end - 1);
      if (boundary > start + chunkSize / 2) end = boundary + 1;
      if (/[\uD800-\uDBFF]/.test(content[end - 1])) end--;
    }
    const part = content.slice(start, end).trim();
    const input = wechat ? title : `${sourceLabel(source)} · ${title}\n${part}`;
    const hash = createHash("sha256").update(`${format}\0${key}\0${result.length}\0`).update(input).digest("hex");
    result.push({ key, position: result.length, hash, text: part, input });
    if (end === content.length) break;
    start = end - overlap;
    if (/[\uDC00-\uDFFF]/.test(content[start])) start--;
  }
  return result;
}

export type Passage = { article: IndexedNotice; text: string; vector: Float32Array };


export async function writePassages(db:Database,key:string,version:number,part:string,
  pieces:{body:string;location:string;hash?:string}[]) {
  for(const [i,p] of pieces.entries()) {
    const hash=p.hash??createHash("sha256").update(JSON.stringify([format,key,part,i,p.body])).digest("hex");
    await db.run(`INSERT INTO passages(key,version,part,position,body,location,terms,hash)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,key,version,part,i,p.body,p.location,termsFor(p.body),hash);
  }
}

export async function syncVectors(db:Database,client:Embedder,signal=new AbortController().signal,key?:string) {
  let embedded=0;
  await db.run(`UPDATE passages p SET model=$1,embedding=old.embedding FROM passages old,notices n
    WHERE p.key=n.key AND n.version=p.version AND ($2::text IS NULL OR n.key=$2) AND p.hash=old.hash
    AND old.embedding IS NOT NULL AND old.model=$1 AND p.model IS DISTINCT FROM $1`,client.version,key??null);
  for(;;){
    signal.throwIfAborted();
    const batch=await db.all(`SELECT p.key,p.part,p.position,p.version,p.body,p.location,n.title,n.source FROM passages p JOIN notices n
      ON p.key=n.key AND p.version=n.version WHERE NOT n.stale AND ($1::text IS NULL OR p.key=$1)
      AND p.model IS DISTINCT FROM $2 ORDER BY n.date DESC,p.key,p.part,p.position LIMIT $3`,key??null,client.version,batchSize);
    if(!batch.length) break;
    const vectors=await client.embed(batch.map(p=>p.key.startsWith("wechat/")?p.title:
      sourceLabel(p.source)+" · "+p.title+"\n"+(p.part==="body"?"":p.location+" ")+p.body),signal);
    await db.transaction(async ()=>{
      for(const [i,p] of batch.entries()){
        signal.throwIfAborted();
        embedded+=await db.run(`UPDATE passages SET model=$1,embedding=$2::vector WHERE key=$3 AND version=$4 AND part=$5 AND position=$6
          AND EXISTS(SELECT 1 FROM notices WHERE key=$3 AND version=$4 AND NOT stale)`,
          client.version,JSON.stringify([...vectors[i]]),p.key,p.version,p.part,p.position)??0;
      }
    });
  }
  const row=await db.get("SELECT count(*) AS count FROM passages p JOIN notices n USING(key,version) WHERE p.model=$1",client.version);
  return {chunks:row!.count as number,embedded};
}
