// One-time upgrade of the pre-PostgreSQL release. Only run on the stopped instance's
// read-only volume. Neither the model configuration nor the school session files are read.
import { cpSync, existsSync, lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Database } from "./lib/database.ts";
import { dataDir } from "./lib/site/paths.ts";
import { NoticeIndex } from "./lib/notices/index.ts";
import { embeddingVersion, dimensions } from "./lib/notices/embedding.ts";
import { noticePath, isSource } from "./lib/notices/feed.ts";

function check(condition, reason) {
  if (!condition) throw new Error(reason);
}

function openSource(folder, name) {
  const file=join(folder,name+".sqlite");
  check(lstatSync(file).isFile(), "missing legacy database");
  const source=new DatabaseSync(file,{readOnly:true});
  try {
    source.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
    check(source.prepare("PRAGMA quick_check").get().quick_check==="ok","SQLite quick_check failed");
    return source;
  } catch(error) {
    source.close();
    throw error;
  }
}

async function copyTable(db,source,table,columns,where="") {
  const names=columns.split(" ").map(c=>'"'+c+'"').join(",");
  const placeholders=columns.split(" ").map((_,i)=>"$"+(i+1)).join(",");
  let count=0;
  for(const row of source.prepare(`SELECT ${names} FROM "${table}" ${where}`).iterate()) {
    await db.run(`INSERT INTO "${table}" (${names}) VALUES (${placeholders})`,...Object.values(row));
    count++;
  }
  check((await db.get(`SELECT count(*) AS n FROM "${table}"`)).n===count,"row count mismatch");
  return count;
}

async function copyNotices(db,source) {
  const index=new NoticeIndex(db);
  for(const feed of source.prepare(`SELECT *, EXISTS(SELECT 1 FROM notice_baselines b
      WHERE b.source=feeds.source) AS baseline FROM feeds`).iterate()) {
    await db.run("INSERT INTO feeds(source,checked,archived,partial,stale,baseline) VALUES($1,$2,$3,$4,$5,$6)",
      feed.source,feed.checked,feed.archived,!!feed.partial,!!feed.stale,!!feed.baseline);
  }
  let count=0;
  for(const n of source.prepare("SELECT key,source,title,date,url,text,attachments,fetched,stale FROM notices").iterate()) {
    const valid=isSource(n.source) && (noticePath(n.url)==="/notices/"+n.key ||
      (/^https:\/\/mp\.weixin\.qq\.com\/s\/[\w-]+$/.test(n.url) && n.key==="wechat/"+n.url.split("/").at(-1)));
    check(valid,"unknown source");
    const files=JSON.parse(n.attachments).map(({id,name})=>({id,name}));
    await db.run("INSERT INTO notices(key,source,title,date,url,live) VALUES($1,$2,$3,$4,$5,false)",
      n.key,n.source,n.title,n.date,n.url);
    // Reuse the normal writer for canonical hashes, tokenizer, silent versions and job leases.
    await index.save(n.key,n.text,files);
    // Legacy attachments have no original URL. Only the live school's article can supply it.
    await db.run("UPDATE notices SET fetched=$1,stale=$2 WHERE key=$3",files.length?null:n.fetched,!!n.stale,n.key);
    count++;
  }
  check((await db.get("SELECT count(*) AS n FROM notice_versions WHERE silent=1")).n===count,"baseline mismatch");
  return count;
}

async function copyVectors(db,source) {
  let reused=0;
  for(const row of source.prepare("SELECT * FROM chunks").iterate()) {
    if(row.model_digest!==embeddingVersion || row.vector?.length!==4*dimensions)continue;
    const bytes=Buffer.from(row.vector);
    const values=Array.from({length:dimensions},(_,i)=>bytes.readFloatLE(4*i));
    if(!values.every(Number.isFinite))continue;
    reused+=await db.run(`UPDATE passages p SET model=$1,embedding=$2::vector FROM notices n WHERE
      p.key=n.key AND p.version=n.version AND p.key=$3 AND p.part='body' AND p.position=$4 AND
      p.hash=$5 AND p.body=$6 AND p.embedding IS NULL`,embeddingVersion,JSON.stringify(values),
      row.notice_key,row.chunk_index,row.content_hash,row.chunk_text);
  }
  await db.run(`DELETE FROM jobs j WHERE task='vectors' AND NOT EXISTS(
    SELECT 1 FROM passages p WHERE p.key=j.key AND p.version=j.version AND p.embedding IS NULL)`);
  return reused;
}

export async function importLegacy(db,folder) {
  const handles=[];
  function open(name) {
    const source=openSource(folder,name);
    handles.push(source);
    return source;
  }
  try {
    const accounts=open("accounts"),chat=open("conversations"),assistant=open("proactive");
    const notices=open("notices"),vectors=open("notice-vectors-bge-m3");
    check(!assistant.prepare("SELECT 1 FROM queue WHERE state IN ('ready','sending') LIMIT 1").get(),
      "unsettled delivery");
    check(!notices.prepare("SELECT 1 FROM notice_events WHERE state='pending' LIMIT 1").get(),
      "unsettled notice");
    return await db.transaction(async()=>{
      await db.run("SELECT pg_advisory_xact_lock(12092158)");
      check(await db.get("SELECT 1 FROM schema_migrations WHERE version=5"),"missing migrations");
      check(!await db.get(`SELECT 1 FROM users UNION ALL SELECT 1 FROM invites UNION ALL
        SELECT 1 FROM notices UNION ALL SELECT 1 FROM conversations UNION ALL SELECT 1 FROM bindings
        UNION ALL SELECT 1 FROM profiles UNION ALL SELECT 1 FROM notice_versions LIMIT 1`),"target not empty");
      const users=await copyTable(db,accounts,"users","id username salt password_hash admin");
      if(users)check(await db.get("SELECT 1 FROM users WHERE admin=1"),"no administrator");
      await copyTable(db,accounts,"invites","id digest hint issuer created expires revoked redeemed_by");
      await copyTable(db,accounts,"sessions","digest user_id expires","WHERE expires > "+Date.now());
      const conversations=await copyTable(db,chat,"conversations","user_id revision");
      const turns=await copyTable(db,chat,"turns","user_id position content");
      // The new timetable consent is opt-in. Never import obsolete course snapshots or pending commands.
      await copyTable(db,assistant,"profiles","user level major preferences year");
      await copyTable(db,assistant,"follows","id user text once_only until_day created");
      await copyTable(db,assistant,"robots","bot seen");
      await copyTable(db,assistant,"bindings","user bot qq version enabled since");
      await copyTable(db,assistant,"incoming","bot qq message");
      await copyTable(db,assistant,"messages","id user bot qq question refs message state stamp","ORDER BY stamp,rowid");
      const articles=await copyNotices(db,notices);
      const reused=await copyVectors(db,vectors);
      return {users,conversations,turns,articles,reused};
    });
  } finally {
    for(const source of handles)source.close();
  }
}

export function snapshot(folder,destination) {
  check(!readdirSync(destination).length,"snapshot already exists");
  for(const entry of readdirSync(folder)) {
    cpSync(join(folder,entry),join(destination,entry),{recursive:true,force:false,errorOnExist:true,
      preserveTimestamps:true,verbatimSymlinks:true});
  }
}

if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const db=new Database();
  try {
    snapshot("/legacy",dataDir);
    if(existsSync(join(dataDir,"accounts.sqlite"))) {
      console.log(JSON.stringify({event:"sqlite_import",...await importLegacy(db,dataDir)}));
    }
  } catch {
    // Database exceptions can include query arguments, never print them to Actions.
    console.error("旧库备份或导入失败，请检查旧库、投递状态和目标库，原始数据卷保持不变。");
    process.exitCode=1;
  } finally {
    await db.close();
  }
}
