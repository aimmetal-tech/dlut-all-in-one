import { noticeIndex } from "../notices/index.ts";
import { bgeM3 } from "../notices/embedding.ts";
import { startNoticeSync } from "../notices/sync.ts";
import { siteAccess, siteUnauthorized } from "../site/http.ts";
import type { SiteStore } from "../site/store.ts";
import { answerNotices, type Assistant } from "./assistant.ts";
import { questionLimit, type ChatEvent } from "./chat.ts";
import { conversationStore, type ConversationStore } from "./conversation.ts";
import { createModel, modelConfig } from "./model.ts";
import { noticeVectors } from "./semantic.ts";

const headers = { "Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "same-origin" };

const conflict = "对话已在其他页面更新，本次操作未生效。";

function service() {
  const config = modelConfig();
  if (!config) return null;
  const index = noticeIndex();
  const embedding = bgeM3();
  return { model: createModel(config), index, sync: startNoticeSync(),
    vectors: embedding && noticeVectors(index, embedding) };
}

export async function handleChat(req: Request, store?: SiteStore, connect: () => Assistant | null = service,
  conversations?: ConversationStore) {
  const access = siteAccess(req, store);
  if (access instanceof Response) return access;
  const userId = access.user.id;
  const db = conversations ?? conversationStore();
  if (req.method === "GET") return Response.json(db.read(userId), { headers });
  const error = (message: string, status: number) => Response.json({ error: message }, { status, headers });
  if (req.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    return error("请求格式错误。", 415);
  }
  const input = await req.json().catch(() => null);
  if (!input || !Number.isSafeInteger(input.revision) || input.revision < 0) return error("请刷新页面后重试。", 400);
  if (!access.active()) return siteUnauthorized();
  const { question, revision, retry = false } = input;
  if (req.method === "DELETE") {
    const next = db.reset(userId, revision);
    return next === null ? error(conflict, 409) : Response.json({ revision: next, turns: [] }, { headers });
  }
  if (typeof question !== "string" || !question.trim() || question.length > questionLimit
      || typeof retry !== "boolean" || "history" in input) return error("请检查问题和对话记录。", 400);
  const history = db.context(userId, revision, retry);
  if (!history) return error(conflict, 409);
  const assistant = connect();
  if (!assistant) return error("智能助手尚未配置。", 503);

  const stop = new AbortController();
  const timeout = AbortSignal.timeout(90_000);
  const signal = AbortSignal.any([req.signal, stop.signal, timeout]);
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      const send = (event: ChatEvent) => controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      try {
        let answer = "";
        await answerNotices({ question, history }, assistant, signal, event => {
          signal.throwIfAborted();
          if (!access.active()) throw new Error("会话已失效");
          if (event.type === "delta") answer += event.text;
          if (event.type !== "done") return send(event);
          const next = db.save(userId, revision, { question, answer, sources: event.sources, warning: event.warning }, retry);
          send(next === null ? { type: "conflict", text: conflict } : { ...event, revision: next });
        });
      } catch {
        if (!stop.signal.aborted && !req.signal.aborted) {
          const text = !access.active() ? "登录状态已变化，请刷新页面。"
            : timeout.aborted ? "检索超时，请重试。" : "暂时无法完成回答，请重试。";
          send({ type: "error", text });
        }
      } finally {
        if (!stop.signal.aborted) controller.close();
      }
    },
    cancel() { stop.abort(); },
  });
  return new Response(stream, { headers: {
    ...headers, "Content-Type": "application/x-ndjson; charset=utf-8", "X-Accel-Buffering": "no",
  } });
}
