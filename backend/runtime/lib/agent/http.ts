import { lookupWiki } from "./wiki.ts";
import { AuthError, isWhistleExpired, whistleExpired } from "../auth/errors.ts";
import { schoolAccount } from "../auth/school.ts";
import { accountVersion } from "../auth/session.ts";
import { campusAccess } from "../campus/access.ts";
import { CampusError } from "../campus/connection.ts";
import { getStudentProfile, peekStudentProfile } from "../campus/profile.ts";
import { getTimetable } from "../campus/timetable.ts";
import type { StudentData, StudentRequest } from "./student.ts";
import { noticeIndex } from "../notices/index.ts";
import { bgeM3 } from "../notices/embedding.ts";
import { analyzeNotices, startNoticeSync } from "../notices/sync.ts";
import { siteAccess, siteUnauthorized } from "../site/http.ts";
import type { SiteStore } from "../site/store.ts";
import { answerNotices, type Assistant } from "./assistant.ts";
import { conflictMessage, questionLimit, type ChatEvent, type ChatInput, type AnswerEvent } from "./chat.ts";
import { hash } from "./proactive/ledger.ts";
import { recordSignal } from "./proactive/learning.ts";
import { manageFollow } from "./proactive/follow.ts";
import { pushStore } from "./proactive/store.ts";
import { conversationStore, ConversationStore } from "./conversation.ts";
import { createModel, modelConfig, ModelBillingError } from "./model.ts";
import { noticeVectors } from "./semantic.ts";
import { observeChat, type Delivery } from "./cozeloop.ts";

const headers = { "Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "same-origin" };

async function readStudent(userId: string, request: StudentRequest, active: () => boolean | Promise<boolean>): Promise<StudentData> {
  const { session } = schoolAccount(userId);
  const login = { unavailable: "请先在「账号管理」登录大工或重新验证。" };
  try {
    const jar = await session.schoolSession(active);
    if (!jar || !await active()) return login;
    const version = accountVersion(jar);
    const campus = campusAccess(jar);
    const existing = campus.current();
    const cached = existing && peekStudentProfile(existing);
    const school = existing && cached && !request.timetable ? existing : await campus.connect();
    const current = () => session.version === version && campus.current() === school;
    if (!current() || !await active()) return login;
    try {
      const [profile, timetable] = await Promise.all([
        request.profile ? getStudentProfile(school) : undefined,
        request.timetable ? getTimetable(school, new URLSearchParams()) : undefined,
      ]);
      if (await session.schoolSession() !== jar || !current() || !await active()) return login;
      if (profile) {
        session.setProfile(jar, profile);
        if (await pushStore().rememberYear(userId, profile.studentNumber)) void analyzeNotices();
      }
      return { profile, timetable, active: current };
    } catch (cause) {
      if (cause instanceof CampusError && [401, 403].includes(cause.status)) {
        if (current()) {
          campus.invalidate(school);
          session.setProfile(jar, undefined);
          await pushStore().clearSchool(userId);
        }
        return login;
      }
      throw cause;
    }
  } catch (cause) {
    if (isWhistleExpired(cause)) return { unavailable: whistleExpired.error };
    if (cause instanceof AuthError) return login;
    if (cause instanceof CampusError || cause instanceof SyntaxError || cause instanceof TypeError ||
        (cause instanceof Error && cause.name === "TimeoutError")) {
      return { unavailable: "暂时无法读取教务信息，请稍后重试。" };
    }
    throw cause;
  }
}

export function service() {
  const config = modelConfig();
  if (!config) return null;
  const index = noticeIndex();
  const client=bgeM3();
  return { model:createModel(config), index, wiki:(question:string)=>lookupWiki(index,question), vectors:client && noticeVectors(index,client), sync:startNoticeSync };
}

export async function answerForUser(user: string, active: () => boolean | Promise<boolean>, input: ChatInput, assistant: Assistant,
  signal: AbortSignal, emit: (event: AnswerEvent) => void | Promise<void>) {
  const checks: (()=>boolean)[]=[];
  const student = async (request: StudentRequest) => {
    const data = assistant.student ? await assistant.student(request)
      : await readStudent(user, request, () => !signal.aborted && active());
    if(data.active)checks.push(data.active);
    return data;
  };
  let pending = Promise.resolve();
  const model:Assistant["model"]=async args=>{
    signal.throwIfAborted();
    if(!await active() || checks.some(check=>!check()))throw Error("会话已失效");
    return assistant.model(args);
  };
  await answerNotices(input, { ...assistant, student, model }, signal, event => {
    pending = pending.then(async () => {
      signal.throwIfAborted();
      if (!await active() || checks.some(check=>!check())) throw new Error("会话已失效");
      await emit(event);
    });
    void pending.catch(()=>undefined);
  });
  await pending;
}

export async function handleChat(req: Request, store?: SiteStore, connect: () => Assistant | null = service,
  conversations?: ConversationStore) {
  const access = await siteAccess(req, store);
  if (access instanceof Response) return access;
  const userId = access.user.id;
  const error = (message: string, status: number) => Response.json({ error: message }, { status, headers });
  const params = new URL(req.url).searchParams;
  const base = conversations ?? conversationStore();
  if (req.method === "GET" && params.get("list") === "1") return Response.json(await base.list(userId), {headers});
  const id = params.get("conversationId") ?? "default";
  if (id !== "default" && !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id)) {
    return error("会话编号无效。",400);
  }
  const db = base.id === id ? base : new ConversationStore(base.db,id);
  if (req.method === "GET") return Response.json(await db.read(userId), { headers });
  if (req.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    return error("请求格式错误。", 415);
  }
  const input = await req.json().catch(() => null);
  if (!input || !Number.isSafeInteger(input.revision) || input.revision < 0) return error("请刷新页面后重试。", 400);
  if (!await access.active()) return siteUnauthorized();
  const { question, revision, retry = false } = input;
  if (req.method === "DELETE") {
    const next = await db.reset(userId, revision);
    return next === null ? error(conflictMessage, 409) : Response.json({ revision: next, turns: [] }, { headers });
  }
  if (typeof question !== "string" || !question.trim() || question.length > questionLimit
      || typeof retry !== "boolean" || "history" in input) return error("请检查问题和对话记录。", 400);
  const prepared = await db.prepare(userId, revision, retry);
  if (!prepared) return error(conflictMessage, 409);
  const { history, firstPosition } = prepared;
  const prior=retry?await db.last(userId):undefined;
  if(retry && prior?.question!==question)return error(conflictMessage,409);
  const assistant = connect();
  if (!assistant) return error("智能助手尚未配置。", 503);

  const stop = new AbortController();
  const timeout = AbortSignal.timeout(90_000);
  const signal = AbortSignal.any([req.signal, stop.signal, timeout]);
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const observation=observeChat("web",[userId,id,firstPosition],retry);
      let delivery: Delivery="error";
      const encoder = new TextEncoder();
      const send = (event: ChatEvent) => controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      try {
        let answer = "";
        const emit = async (event: AnswerEvent) => {
          if (event.type === "delta") {
            observation?.visible();
            answer += event.text;
          }
          if (event.type !== "done") return send(event);
          observation?.sources(event.sources);
          const next = await db.save(userId, revision, { question, answer, sources:event.sources, warning:event.warning,
            steps:event.steps,reusable:event.reusable }, retry);
          if (next!==null && !retry && !event.steps?.some(s=>s.tool==="manage_follow")) await recordSignal(pushStore(),userId,question,"提问");
          send(next === null ? { type: "conflict", text: conflictMessage } : { ...event, revision: next });
          delivery=next === null ? "conflict" : "saved";
        };
        if (prior?.steps?.some(s=>s.tool==="manage_follow" && !s.failed)) {
          await emit({type:"delta",text:prior.answer});
          await emit({type:"done",sources:prior.sources,steps:prior.steps,warning:prior.warning});
        } else {
          const follow:Assistant["follow"]=async params=>{
            const result=await manageFollow(pushStore(),userId,db.channel,question,params,db.channel+":"+revision+":"+hash(question),
              async ()=>!signal.aborted && await access.active() && await db.context(userId,revision,false)!==null,
              Date.now(),history.findLast(turn=>turn.references.length)?.references);
            if(result && connect===service)void analyzeNotices();
            return result;
          };
          await answerForUser(userId,access.active,{question,history,channel:"web"},{...assistant,observation,follow:retry?undefined:follow},signal,emit);
        }
      } catch (error) {
        if (!stop.signal.aborted && !req.signal.aborted) {
          const inactive = !await access.active();
          delivery=inactive ? "inactive" : timeout.aborted ? "timeout" : error instanceof ModelBillingError ? "billing" : "error";
          const text = inactive ? "登录状态已变化，请刷新页面。"
            : timeout.aborted ? "回答超时，请重试。" : error instanceof ModelBillingError ? error.message : "暂时无法完成回答，请重试。";
          // Keep billing and other upstream classifications private.
          if (inactive || timeout.aborted) send({type:"error",text,reason:inactive?"inactive":"timeout"});
          else send({ type: "error", text });
        }
      } finally {
        observation?.finish(stop.signal.aborted || req.signal.aborted ? "cancelled" : delivery);
        if (!stop.signal.aborted) controller.close();
      }
    },
    cancel() { stop.abort(); },
  });
  return new Response(stream, { headers: {
    ...headers, "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no",
  } });
}
