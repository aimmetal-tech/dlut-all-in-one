import { ModelBillingError } from "../model.ts";
import { timingSafeEqual } from "node:crypto";
import { noticeIndex } from "../../notices/index.ts";
import { claim, outgoing, receipt, reference } from "./delivery.ts";
import { pushStore, type PushStore } from "./store.ts";
import { historyLimit, questionLimit, referenceNumber, type ChatInput, type Reference } from "../chat.ts";
import { answerForUser, service } from "../http.ts";
import { analyzeNotices } from "../../notices/sync.ts";
import { recordSignal } from "./learning.ts";
import { manageFollow } from "./follow.ts";
import type { Assistant } from "../assistant.ts";
import { observeChat, type Delivery } from "../cozeloop.ts";

export const validQQ = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d{4,11}$/.test(v);
const messageId = (v: unknown): v is string => typeof v === "string" && /^-?[1-9]\d{0,19}$/.test(v);
const response = (data: unknown, status = 200) => Response.json(data, { status, headers: { "Cache-Control":"no-store" } });

export function qqConfigured() {
  const token = process.env.DLUT_QQ_TOKEN;
  return !!token && token !== process.env.LLM_API_KEY && token !== process.env.EMBEDDING_API_KEY;
}

export async function handleQQ(req: Request, action: string, db = pushStore, notices = noticeIndex,
  connect: () => Assistant | null = service) {
  const expected = Buffer.from("Bearer " + process.env.DLUT_QQ_TOKEN);
  const actual = Buffer.from(req.headers.get("authorization") ?? "");
  if (!qqConfigured() || actual.length !== expected.length || !timingSafeEqual(actual,expected)) return response(null,401);
  const invalid = () => response(null,400);
  if (req.method !== "POST" || req.headers.get("origin") || !req.headers.get("content-type")?.startsWith("application/json")) return invalid();
  const body = await req.json().catch(() => null);
  if (!validQQ(body?.bot)) return invalid();
  const { bot,qq,id,status,message } = body;
  const store = db();
  if (action === "outbox") {
    await store.db.run(`INSERT INTO robots VALUES($1,$2) ON CONFLICT (bot) DO UPDATE SET seen=excluded.seen`, bot, Date.now());
    return response(await claim(store,notices(),bot) ?? null);
  }
  if (action === "receipts") {
    if (typeof id !== "string" || !["sent","unknown","failed"].includes(status) ||
        (status === "sent" && !messageId(message))) return invalid();
    await receipt(store,bot,id,status,status === "sent" ? message : null);
    return response(null);
  }
  if (!validQQ(qq)) return invalid();
  if (action === "chat") {
    if (!messageId(message) || (body.reply != null && !messageId(body.reply)) ||
      typeof body.text !== "string" || !body.text.trim() || body.text.length > questionLimit) return invalid();
    return response(await privateChat(store, bot, qq, message, body.reply, body.text.trim(), connect, req.signal) ?? null);
  }
  // 现有 nl_robot 插件仍会拦截旧绑定码，明确告知插件该码已失效。
  if (action === "bind") return response({ ok: false });
  return invalid();
}

async function privateChat(store: PushStore, bot: string, qq: string, message: string, reply: string | null,
  question: string, connect: () => Assistant | null, signal: AbortSignal) {
  const { db } = store;
  const incoming=await db.transaction(async()=>{
    const binding=await db.get(`SELECT "user",version,chat_epoch FROM bindings WHERE bot=$1 AND qq=$2 FOR UPDATE`,bot,qq);
    if (!binding || !await db.run("INSERT INTO incoming VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",bot,qq,message)) return;
    if (question!=="/clear") return {binding};
    const user=String(binding.user);
    await db.run("SELECT pg_advisory_xact_lock(hashtext($1))",user);
    await db.run('UPDATE bindings SET chat_epoch=chat_epoch+1 WHERE "user"=$1',user);
    // 投递回执依赖消息编号。只抹去上下文，保留回执、去重和仍然有效的提醒计划。
    await db.run(`UPDATE messages SET question=NULL,refs='[]',public_answer=NULL
      WHERE "user"=$1 AND bot=$2 AND qq=$3 AND question IS NOT NULL`,user,bot,qq);
    await db.run(`DELETE FROM proposals WHERE "user"=$1 AND channel='qq'`,user);
    await db.run(`DELETE FROM commands WHERE "user"=$1 AND token LIKE 'qq:%'`,user);
    return {reply:await outgoing(store,bot,qq,user,null,[],"已清空当前 QQ 会话。网页对话、关注和提醒已保留。",Date.now())};
  });
  if(!incoming || incoming.reply)return incoming?.reply;
  const {binding}=incoming;
  const user = String(binding.user);
  const active = async () => {
    const current=await store.binding(user);
    return !!current && current.version===binding.version && current.chat_epoch===binding.chat_epoch && !signal.aborted;
  };
  let publicAnswer:string|undefined;
  const respond = (text: string, refs: Reference[] = []) => db.transaction(async()=>{
    if (signal.aborted || !await db.get('SELECT 1 FROM bindings WHERE "user"=$1 AND version=$2 AND chat_epoch=$3 FOR UPDATE',
      user,binding.version,binding.chat_epoch)) return;
    return outgoing(store,bot,qq,user,question,refs,text,Date.now(),publicAnswer);
  });
  const assistant = connect();
  const rows = await db.all(`SELECT question,refs,public_answer FROM messages WHERE "user"=$1 AND bot=$2 AND qq=$3 AND state='sent' AND question IS NOT NULL
    AND ($4::text IS NULL OR message=$5) ORDER BY stamp DESC,send_order DESC LIMIT $6`, user, bot, qq, reply ?? null, reply ?? null, historyLimit);
  if (reply && !rows.length) return respond("找不到这条引用，请重新发送通知标题。");
  const history: ChatInput["history"] = rows.reverse().map(r => ({
    question: String(r.question), references: JSON.parse(String(r.refs)), publicAnswer:r.public_answer??undefined,
  }));
  const references = history.findLast(h => h.references.length)?.references ?? [];
  const target = referenceNumber(question);
  if (!assistant) return respond("智能助手尚未配置。");
  const pinned=target ? references.find(r=>r.number===target) : reply && references.length===1 ? references[0] : undefined;
  if(target && !pinned)return respond("未找到该编号，请核对上一条消息。");
  const observation=observeChat("qq",[binding.version,binding.chat_epoch],false,{question,history,pinned});
  const timeout=AbortSignal.any([signal,AbortSignal.timeout(90_000)]);
  const follow:Assistant["follow"]=async params=>{
    const result=await manageFollow(store,user,"qq",question,params,"qq:"+binding.version+":"+message,
      ()=>!timeout.aborted && active(),Date.now(),pinned?[pinned]:references);
    if(result && connect===service)void analyzeNotices();
    return result;
  };
  let text = "";
  const refs: Reference[] = [];
  const lines: string[] = [];
  let failure: Delivery | undefined;
  try {
    await answerForUser(user,active,{ question,history,pinned,channel:"qq" },{...assistant,follow,observation},timeout,
      async event => {
        if (event.type === "delta") text += event.text;
        if (event.type === "error") text = event.text;
        if (event.type !== "done") return;
        observation?.sources(event.sources);
        if (event.reusable)publicAnswer=text;
        if (!event.steps?.some(s=>s.tool==="manage_follow") && await active()) await recordSignal(store,user,question,"提问");
        for (const source of event.sources) {
          const key = source.href.startsWith("/notices/") ? source.href.slice(9) : "wechat/" + source.href.split("/").at(-1);
          const item = await assistant.index.read(key);
          if (item && (!source.version || item.version===source.version)) {
            refs.push(reference(item,source.number));
            if(event.steps?.length===1 && event.steps[0].tool==="list_notices")text=text.replace("["+source.number+"]","["+source.number+"]\n"+item.url);
            else lines.push("[" + source.number + "] " + item.title + "\n" + item.url);
          }
        }
        if (event.warning) lines.push(event.warning);
      });
  } catch (error) {
    failure=timeout.aborted ? "timeout" : error instanceof ModelBillingError ? "billing" : "error";
    text=error instanceof ModelBillingError?error.message:"本次回答未完成，请重新提问。";
    publicAnswer=undefined;
  }
  let delivery: Delivery="error";
  const finalText = failure ? text : [text,...lines].join("\n");
  try {
    const reply=failure ? await respond(text) : await respond(finalText,refs);
    delivery=reply ? failure ?? "queued" : "inactive";
    return reply;
  } finally {
    observation?.finish(signal.aborted ? "cancelled" : delivery, finalText || undefined);
  }
}
