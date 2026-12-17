// Private, per-process adapter for existing parsers and stateful integrations.
// Only the parent can call it. stdout carries framed replies, never application logs.
import { createInterface } from "node:readline";
import { once } from "node:events";
import { database } from "./lib/database.ts";
import { schoolAccount, removeLegacyCredentials } from "./lib/auth/school.ts";
import { siteAccess, siteUnauthorized } from "./lib/site/http.ts";
import { campus } from "./campus.ts";
import { isOffCampus } from "./lib/campus/network.ts";
import { createDoorHandler } from "./lib/doors/handler.ts";
import { withDoorPanel } from "./lib/doors/platform.ts";
import { noticeRef } from "./lib/notices/feed.ts";
import { getFeeds, getNoticeArchive } from "./lib/notices/server.ts";
import { archivedFile } from "./lib/notices/archive.ts";
import { getArticle, downloadAttachment } from "./lib/notices/article.ts";
import { groupCodes } from "./lib/notices/group-codes.ts";
import { noticeIndex } from "./lib/notices/index.ts";
import { analyzeNotices, createNoticeSync, externalScheduler, runQueues } from "./lib/notices/sync.ts";
import { handleChat } from "./lib/agent/http.ts";
import { handleQQ } from "./lib/agent/proactive/qq.ts";
import { affairsDaily } from "./lib/campus/daily.ts";

const worker = process.argv[2] === "worker";
const send = data => process.stdout.write(JSON.stringify(data) + "\n");
console.log = console.info = (...args) => console.error(...args);
const doors = new WeakMap();
if (!worker) {
  externalScheduler(() => send({wake:true}));
  await removeLegacyCredentials();
}

let sync;
async function jobs(op) {
  const index = noticeIndex();
  if (op === "sync") {
    sync ??= createNoticeSync(index,undefined,()=>runQueues(index));
    // Schedule from the completed front-page check, independent of historical backfill.
    const checked = Promise.withResolvers();
    void sync(checked.resolve).then(() => {
      runQueues(index);
      return analyzeNotices();
    }).catch(() => console.warn("公开通知索引同步失败")).finally(checked.resolve);
    await checked.promise;
  } else if (op === "drain") runQueues(index);
  else if (op === "analyze") await analyzeNotices();
  else throw Error();
  return Response.json(null);
}

async function invoke(input, signal) {
  const {op,args={},method="GET",headers={},body,query=""}=input;
  if (op==="ping") return Response.json({ok:true});
  if (worker) return jobs(op);
  const req = new Request("http://127.0.0.1/"+(query?"?"+query:""),{
    method,signal,headers,body:body===undefined?undefined:JSON.stringify(body),
  });
  if (op==="qq") return handleQQ(req,args.name);
  if (op==="chat") return handleChat(req);
  if (op==="campus") return campus(req,args.view);
  const access=await siteAccess(req);
  if (access instanceof Response) return access;
  const user=access.user.id;
  if (op==="affairs") return Response.json(await affairsDaily(user,body??{},access.active));
  if (op==="school") return schoolAccount(user).auth(req,!!args.image,
    async()=>await access.active()?undefined:siteUnauthorized());
  if (op==="doors") {
    const { session }=schoolAccount(user);
    const run=doors.get(session)??createDoorHandler(active=>session.schoolSession(active),withDoorPanel);
    doors.set(session,run);
    const result=await run(req,access.active);
    return await access.active()?result:siteUnauthorized();
  }
  if (op==="network") return Response.json({webvpn:await isOffCampus()});
  if (op==="feeds") return Response.json(await getFeeds());
  if (op==="archive") return Response.json(await getNoticeArchive());
  if (["article","groups","file"].includes(op)) {
    const ref=noticeRef(args.source,args.id);
    if (!ref) return Response.json(null,{status:404});
    try {
      const article=await getArticle(ref);
      if (op==="file") {
        if (!article.attachments.some(f=>f.id===args.file)) return Response.json(null,{status:404});
        return await archivedFile(database(),article,args.file)??await downloadAttachment(article,args.file);
      }
      return Response.json(op==="groups"?await groupCodes(article):article);
    } catch { return Response.json(null,{status:502}); }
  }
  throw Error("unknown operation");
}

const active=new Map();
const acknowledgements=new Map();
async function run(input) {
  const {id}=input;
  const control=new AbortController();
  active.set(id,control);
  try {
    const result=await invoke(input,control.signal);
    const headers=Object.fromEntries(result.headers);
    const status=result.status;
    if (headers["content-type"]?.includes("application/json")) {
      send({id,status,headers,data:await result.json(),end:true});
      return;
    }
    send({id,status,headers});
    if(result.body) for await (const bytes of result.body) {
      if (control.signal.aborted) break;
      // An HTTP consumer may be slower than an attachment stream.
      const ack=Promise.withResolvers();
      acknowledgements.set(id,ack.resolve);
      if (!send({id,chunk:Buffer.from(bytes).toString("base64")})) await once(process.stdout,"drain");
      await ack.promise;
    }
    send({id,end:true});
  } catch {
    send({id,failed:true,end:true});
  } finally {
    acknowledgements.delete(id);
    active.delete(id);
  }
}

const reader=createInterface({input:process.stdin,crlfDelay:Infinity});
reader.on("line",line=>{
  const input=JSON.parse(line);
  if(input.cancel) {
    active.get(input.cancel)?.abort();
    acknowledgements.get(input.cancel)?.();
  } else if(input.ack) acknowledgements.get(input.ack)?.();
  else void run(input);
});
reader.on("close",()=>{
  for (const task of active.values()) task.abort();
  process.exit(0);
});
