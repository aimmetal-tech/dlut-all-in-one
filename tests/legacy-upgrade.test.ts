import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { importLegacy, snapshot } from "../backend/runtime/import-sqlite.mjs";
import { NoticeIndex } from "../backend/runtime/lib/notices/index.ts";
import { chunks } from "../backend/runtime/lib/notices/vectors.ts";
import { embeddingVersion, dimensions } from "../backend/runtime/lib/notices/embedding.ts";
import { testDatabase } from "./postgres.ts";

function legacy(t: TestContext) {
  const folder=mkdtempSync(join(tmpdir(),"dlut-legacy-"));
  const from=join(folder,"old"),copy=join(folder,"backup");
  mkdirSync(from);mkdirSync(copy);
  const sources:DatabaseSync[]=[];
  t.after(()=>{
    for(const source of sources)source.close();
    rmSync(folder,{recursive:true,force:true,maxRetries:3});
  });
  function fixture(name:string,sql:string) {
    const db=new DatabaseSync(join(from,name+".sqlite"));
    db.exec("PRAGMA journal_mode=WAL;"+sql);
    sources.push(db);
    return db;
  }
  const accounts=fixture("accounts",`
    CREATE TABLE users(id,username,salt,password_hash,admin);
    CREATE TABLE invites(id,digest,hint,issuer,created,expires,revoked,redeemed_by);
    CREATE TABLE sessions(digest,user_id,expires);
    INSERT INTO users VALUES ('u','demo','salt','hash',1);
    INSERT INTO invites VALUES ('i','test','hint','u',1,2,0,NULL);
    INSERT INTO sessions VALUES ('expired','u',0),('valid','u',9000000000000);`);
  fixture("conversations",`CREATE TABLE conversations(user_id,revision);
    CREATE TABLE turns(user_id,position,content);
    INSERT INTO conversations VALUES ('u',7);
    INSERT INTO turns VALUES ('u',4,'{"question":"旧问题","answer":"回复","sources":[]}');`);
  fixture("proactive",`CREATE TABLE profiles(user,level,major,preferences,year,term);
    INSERT INTO profiles VALUES ('u','本科','','','2024','old-timetable');
    CREATE TABLE follows(id,user,text,once_only,until_day,created);
    CREATE TABLE robots(bot,seen);
    CREATE TABLE bindings(user,bot,qq,version,enabled,since);
    CREATE TABLE incoming(bot,qq,message);
    CREATE TABLE messages(id,user,bot,qq,question,refs,message,state,stamp);
    CREATE TABLE queue(state);
    INSERT INTO follows VALUES('f','u','考试',1,'',1);
    INSERT INTO robots VALUES('12345',1);
    INSERT INTO bindings VALUES('u','12345','23456','v',0,1);`);
  const file={id:"file1",name:"考试通知.pdf"};
  const article={key:"campus/123",source:"campus" as const,date:"2026-12-11",title:"考试安排",
    url:"https://jxyxbzzx.dlut.edu.cn/info/1389/123.htm",text:"考试时间见附件。",attachments:[file]};
  const docs=fixture("notices",`CREATE TABLE notices(key,source,title,date,url,text,attachments,fetched,stale);
    CREATE TABLE feeds(source,checked,archived,partial,stale);
    CREATE TABLE notice_baselines(source);
    CREATE TABLE notice_events(state);
    INSERT INTO feeds VALUES('campus',1,1,0,0);
    INSERT INTO notice_baselines VALUES('campus');`);
  docs.prepare("INSERT INTO notices VALUES(?,?,?,?,?,?,?,1,0)").run(article.key,article.source,article.title,
    article.date,article.url,article.text,JSON.stringify([file]));
  const vectors=fixture("notice-vectors-bge-m3",`
    CREATE TABLE chunks(notice_key,chunk_index,content_hash,model_digest,chunk_text,vector);`);
  const c=chunks(article)[0];
  vectors.prepare("INSERT INTO chunks VALUES(?,?,?,?,?,?)").run(c.key,c.position,c.hash,embeddingVersion,
    c.text,new Uint8Array(new Float32Array(dimensions).fill(0.03125).buffer));
  return {accounts,from,copy,article,file};
}

test("旧单容器冷备包含 WAL，事务导入用户、对话、静默通知和可复用向量",async t=>{
  const db=await testDatabase(t);
  const {from,copy,article,file,accounts}=legacy(t);
  snapshot(from,copy);
  assert.throws(()=>snapshot(from,copy));
  const counts=await importLegacy(db,copy);
  assert.deepEqual(counts,{users:1,conversations:1,turns:1,articles:1,reused:1});
  assert.equal(accounts.prepare("SELECT count(*) AS n FROM sessions").get()?.n,2);
  assert.equal((await db.get("SELECT count(*) AS n FROM sessions"))?.n,1);
  assert.equal((await db.get("SELECT content->>'answer' AS a FROM turns WHERE conversation_id='default'"))?.a,"回复");
  assert.equal((await db.get("SELECT revision FROM conversations WHERE id='default'"))?.revision,7);
  assert.deepEqual(await db.get("SELECT synced,term FROM profiles"),{synced:0,term:null});
  assert.equal((await db.get("SELECT enabled FROM bindings"))?.enabled,0);
  assert.equal((await db.get("SELECT silent FROM notice_versions"))?.silent,1);
  assert.equal((await db.get("SELECT model FROM passages"))?.model,embeddingVersion);
  assert.equal((await db.get("SELECT count(*) AS n FROM jobs WHERE task='vectors'"))?.n,0);
  const index=new NoticeIndex(db);
  const fresh=[{...file,url:"https://jxyxbzzx.dlut.edu.cn/system/_content/download.jsp?wbfileid=file1&urltype=news.DownloadAttachUrl"}];
  await index.save(article.key,article.text,fresh);
  await index.save(article.key,article.text,fresh);
  assert.equal((await db.get("SELECT count(*) AS n FROM notice_versions"))?.n,1);
  assert.equal((await db.get("SELECT count(*) AS n FROM jobs WHERE task='archive'"))?.n,1);
  await assert.rejects(importLegacy(db,copy),/target not empty/);
});

test("旧库导入中途失败回滚，内容摘要不匹配的向量留待重新编码",async t=>{
  const db=await testDatabase(t);
  const {from,copy}=legacy(t);
  snapshot(from,copy);
  const chat=new DatabaseSync(join(copy,"conversations.sqlite"));
  chat.exec("UPDATE turns SET content='bad-json'");
  await assert.rejects(importLegacy(db,copy));
  assert.equal((await db.get("SELECT count(*) AS n FROM users"))?.n,0);
  chat.exec("UPDATE turns SET content='{}'");
  chat.close();
  const vectors=new DatabaseSync(join(copy,"notice-vectors-bge-m3.sqlite"));
  vectors.exec("UPDATE chunks SET content_hash='wrong'");
  vectors.close();
  assert.equal((await importLegacy(db,copy)).reused,0);
  assert.equal((await db.get("SELECT count(*) AS n FROM jobs WHERE task='vectors'"))?.n,1);
});
