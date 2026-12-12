import { noticeIndex } from "../notices/index.ts";
import { startNoticeSync } from "../notices/sync.ts";
import { siteAccess, siteUnauthorized } from "../site/http.ts";
import type { SiteStore } from "../site/store.ts";
import { answerNotices, type Assistant } from "./assistant.ts";
import { historyLimit, questionLimit, type ChatEvent, type ChatInput } from "./chat.ts";
import { createModel, modelConfig } from "./model.ts";

const headers = { "Cache-Control": "private, no-store", "Cross-Origin-Resource-Policy": "same-origin" };

function validQuestion(question: unknown) {
  return typeof question === "string" && question.trim().length > 0 && question.length <= questionLimit;
}

function validInput(value: unknown): value is ChatInput {
  if (!value || typeof value !== "object" || !("question" in value) || !validQuestion(value.question)
      || !("history" in value) || !Array.isArray(value.history) || value.history.length > historyLimit) return false;
  return value.history.every(turn => turn && validQuestion(turn.question)
    && typeof turn.answer === "string" && turn.answer.length <= 8000);
}

function service() {
  const config = modelConfig();
  return config && { model: createModel(config), index: noticeIndex(), sync: startNoticeSync() };
}

export async function handleChat(req: Request, store?: SiteStore, connect: () => Assistant | null = service) {
  const access = siteAccess(req, store);
  if (access instanceof Response) return access;
  const error = (message: string, status: number) => Response.json({ error: message }, { status, headers });
  if (req.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
    return error("请求格式错误。", 415);
  }
  const input: unknown = await req.json().catch(() => null);
  if (!validInput(input)) return error("请检查问题和对话记录。", 400);
  if (!access.active()) return siteUnauthorized();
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
        await answerNotices(input, assistant, signal, event => {
          signal.throwIfAborted();
          if (!access.active()) throw new Error("会话已失效");
          send(event);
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
