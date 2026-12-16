"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { conflictMessage, type Conversation, type SavedTurn } from "@/lib/agent/chat";
import { clearConversation, loadConversation, sendQuestion } from "@/lib/agent/client";

export type Turn = SavedTurn & { status?: string; error?: string };

export function useChat(available: boolean) {
  const [conversation, setConversation] = useState<Conversation>();
  const [draft, setDraft] = useState<Turn & { retry: boolean }>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<"loading" | "answering" | "clearing" | null>("loading");
  const [notice, setNotice] = useState("");
  const current = useRef<AbortController | null>(null);

  function finish(controller: AbortController) {
    if (current.current === controller) {
      current.current = null;
      setBusy(null);
    }
  }

  const load = useCallback(async (message = "") => {
    const controller = new AbortController();
    current.current = controller;
    setBusy("loading");
    setNotice(message);
    setConversation(undefined);
    setDraft(undefined);
    try {
      const result = await loadConversation(controller.signal);
      if (controller.signal.aborted) return;
      setConversation(result);
    } catch {
      if (!controller.signal.aborted) setNotice(message + "无法加载对话。");
    } finally {
      finish(controller);
    }
  }, []);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) void load(); });
    return () => {
      active = false;
      current.current?.abort();
      current.current = null;
    };
  }, [load]);

  async function clear() {
    if (current.current || !conversation) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy("clearing");
    setNotice("");
    try {
      const result = await clearConversation(conversation.revision, controller.signal);
      if (controller.signal.aborted) return;
      if (!result) return void load(conflictMessage);
      setConversation(result);
      setText("");
      setDraft(undefined);
    } catch {
      if (!controller.signal.aborted) setNotice("未能确认是否清空，请刷新页面。");
    } finally {
      finish(controller);
    }
  }

  async function submit(question: string, repeat = false) {
    if (current.current || !available || !conversation || !question) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy("answering");
    setNotice("");
    if (!repeat) setText("");
    // 只有重新生成已保存的最后一轮才替换原回答。中断的新问题仍按首次提问提交。
    const retry = repeat && !draft;
    let turn: Turn = { question, answer: "", sources: [], status: "正在理解问题…" };
    function update(change: Partial<Turn>) {
      if (current.current !== controller) return;
      if (retry && change.error) {
        setDraft(undefined);
        setNotice(change.error);
        return;
      }
      turn = { ...turn, status: undefined, ...change };
      setDraft({ ...turn, retry });
    }
    function conflict(message: string) {
      if (current.current !== controller) return;
      if (!retry) setText(value => value || question);
      void load(message);
    }
    update(turn);
    try {
      const input = { question, revision: conversation.revision, retry };
      for await (const event of sendQuestion(input, controller.signal)) {
        if (event.type === "status") update({ status: event.text });
        if (event.type === "step") update({ steps: [...(turn.steps ?? []), event.step] });
        if (event.type === "delta") update({ answer: turn.answer + event.text });
        if (event.type === "error") {
          update({ error: event.text });
          return;
        }
        if (event.type === "conflict") return conflict(event.text);
        if (event.type === "done") {
          if (current.current !== controller) return;
          const previous = retry ? conversation.turns.slice(0, -1) : conversation.turns;
          const saved = { question, answer: turn.answer, sources: event.sources, warning: event.warning, steps: event.steps };
          setConversation({ revision: event.revision, turns: [...previous, saved] });
          setDraft(undefined);
          return;
        }
      }
    } catch {
      update({ error: controller.signal.aborted ? "已停止回答" : "回答中断，请重试。" });
    } finally {
      finish(controller);
    }
  }

  const turns: Turn[] | undefined = conversation && draft
    ? [...(draft.retry ? conversation.turns.slice(0, -1) : conversation.turns), draft]
    : conversation?.turns;
  return { turns, text, setText, busy, notice, load, clear, submit, stop: () => current.current?.abort() };
}
