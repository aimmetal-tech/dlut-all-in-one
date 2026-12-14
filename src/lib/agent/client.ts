import { siteFetch } from "../site/navigation.ts";
import type { GroupCode } from "../notices/group-codes.ts";
import { conflictMessage, type ChatEvent, type Conversation } from "./chat.ts";

const endpoint = "/api/agent/chat";

export async function loadConversation(signal: AbortSignal): Promise<Conversation> {
  const response = await siteFetch(endpoint, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("无法加载对话。");
  return response.json();
}

export async function clearConversation(revision: number, signal: AbortSignal): Promise<Conversation | null> {
  const response = await siteFetch(endpoint, {
    method: "DELETE", signal, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ revision }),
  });
  if (response.status === 409) return null;
  if (!response.ok) throw new Error("无法清空对话。");
  return response.json();
}

export async function* sendQuestion(
  input: { question: string; revision: number; retry: boolean }, signal: AbortSignal, request = siteFetch,
): AsyncGenerator<ChatEvent> {
  const response = await request(endpoint, {
    method: "POST", signal, headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (response.status === 409) {
    yield { type: "conflict", text: conflictMessage };
    return;
  }
  if (!response.ok) {
    yield { type: "error", text: (await response.json()).error };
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
        const event: ChatEvent = JSON.parse(line);
        yield event;
        if (event.type === "done" || event.type === "error" || event.type === "conflict") return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

export async function loadGroupCodes(path: string, signal: AbortSignal): Promise<GroupCode[]> {
  const response = await siteFetch(`/api${path}?groups=1`, { signal });
  return response.ok ? response.json() : [];
}
