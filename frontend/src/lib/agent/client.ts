import { decode, parseEnvelope } from "../../api/response.ts";
import { Code } from "../../api/codes.ts";
import { siteFetch } from "../site/navigation.ts";
import { conflictMessage, type ChatEvent, type Conversation, type ConversationSummary, type ResumeInput } from "./chat.ts";

const endpoint = "/api/v1/agent/conversations";

function address(id?:string) {
  return endpoint + "/" + encodeURIComponent(id || "default");
}

export async function listConversations(signal: AbortSignal): Promise<ConversationSummary[]> {
  const response = await siteFetch(endpoint, { signal, cache: "no-store" });
  const result=await decode<ConversationSummary[]>(response);
  if(!result.ok)throw new Error(result.errmsg);
  return result.data;
}

export async function loadConversation(id:string, signal: AbortSignal): Promise<Conversation> {
  const response = await siteFetch(address(id), { signal, cache: "no-store" });
  const result=await decode<Conversation>(response);
  if(!result.ok)throw new Error(result.errmsg);
  return result.data;
}

export async function clearConversation(id:string, revision: number, signal: AbortSignal): Promise<Conversation | null> {
  const response = await siteFetch(address(id), {
    method: "DELETE", signal, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ revision }),
  });
  const result=await decode<Conversation>(response);
  if (result.errcode===Code.CONVERSATION_CONFLICT)return null;
  if (!result.ok) throw new Error(result.errmsg);
  return result.data;
}

export function sendQuestion(
  { conversationId, ...input }: { question: string; revision: number; retry: boolean; conversationId?:string },
  signal: AbortSignal, request = siteFetch,
): AsyncGenerator<ChatEvent> {
  return events(address(conversationId)+'/turns', input, signal, request);
}

export function resumeConversation(
  { conversationId, revision, ...input }: ResumeInput & { revision: number; conversationId: string },
  signal: AbortSignal, request = siteFetch,
): AsyncGenerator<ChatEvent> {
  return events(address(conversationId)+'/resume', { revision, ...input }, signal, request);
}

async function* events(path: string, input: object, signal: AbortSignal, request = siteFetch): AsyncGenerator<ChatEvent> {
  const response = await request(path, {
    method: "POST", signal, headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!response.ok || response.headers.get("content-type")?.includes("application/json")) {
    const result = await decode<null>(response);
    yield result.errcode===Code.CONVERSATION_CONFLICT ? {type:"conflict",text:conflictMessage}
      : {type:"error",text:result.errmsg};
    return;
  }

  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error("回答中断");
      const lines = (pending + value).split("\n");
      pending = lines.pop()!;
      for (const line of lines) {
        signal.throwIfAborted();
        const result = parseEnvelope<ChatEvent>(JSON.parse(line));
        const event: ChatEvent = result.errcode===Code.SUCCESS ? result.data :
          {type: result.errcode===Code.CONVERSATION_CONFLICT?"conflict":"error",text:result.errmsg};
        yield event;
        if (event.type === "done" || event.type === "error" || event.type === "conflict" || event.type === "interrupt") return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}
