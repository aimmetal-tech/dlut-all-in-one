"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { conflictMessage, type Conversation, type ConversationSummary, type SavedTurn } from "@/lib/agent/chat";
import { clearConversation, listConversations, loadConversation, sendQuestion } from "@/lib/agent/client";

export type Turn = SavedTurn & { status?: string; error?: string };
type Thread = Conversation & { id:string };

function remember(id:string) {
  const url=new URL(window.location.href);
  url.searchParams.set("conversation",id);
  window.history.replaceState(window.history.state,"",url);
}

export function useChat(available: boolean) {
  const [conversation, setConversation] = useState<Thread>();
  const [list,setList]=useState<ConversationSummary[]>([]);
  const [draft, setDraft] = useState<Turn & { retry: boolean }>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<"loading" | "answering" | "clearing" | null>("loading");
  const [notice, setNotice] = useState("");
  const current = useRef<AbortController | null>(null);
  const drafts=useRef(new Map<string,string>());
  const draftId=conversation?.turns.length?conversation.id:"new";

  function finish(controller: AbortController) {
    if (current.current === controller) {
      current.current = null;
      setBusy(null);
    }
  }

  const load = useCallback(async (id?:string,message="") => {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setBusy("loading");
    setNotice(message);
    try {
      const items=await listConversations(controller.signal);
      const requested=id??new URL(window.location.href).searchParams.get("conversation");
      const item=items.find(c=>c.id===requested)??(requested==="new"?undefined:items[0]);
      const result=item?await loadConversation(item.id,controller.signal):undefined;
      if (controller.signal.aborted) return;
      const next=result?.turns.length && item ? {...result,id:item.id} : {id:crypto.randomUUID(),revision:0,turns:[]};
      setList(items);
      setConversation(next);
      setDraft(undefined);
      setText(drafts.current.get(next.turns.length?next.id:"new")??"");
      remember(next.turns.length?next.id:"new");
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

  function select(id?:string) {
    if (current.current || !conversation || id===conversation.id) return;
    if(text)drafts.current.set(draftId,text);
    else drafts.current.delete(draftId);
    if(id)return void load(id);
    setDraft(undefined);
    setNotice("");
    setConversation({id:crypto.randomUUID(),revision:0,turns:[]});
    setText(drafts.current.get("new")??"");
    remember("new");
  }

  async function remove(item:ConversationSummary) {
    if (current.current || !conversation) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy("clearing");
    setNotice("");
    try {
      const result = await clearConversation(item.id,item.revision,controller.signal);
      if (controller.signal.aborted) return;
      if (!result) {
        drafts.current.set(draftId,text);
        return void load(draftId,conflictMessage);
      }
      drafts.current.delete(item.id);
      const remaining=list.filter(c=>c.id!==item.id);
      setList(remaining);
      if(item.id===conversation.id) {
        setConversation(undefined);
        return void load(remaining[0]?.id??"new");
      }
    } catch {
      if (!controller.signal.aborted) setNotice("未能确认是否删除，请刷新页面。");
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
      drafts.current.set(conversation!.id,retry ? text : text || question);
      void load(conversation!.id,message);
    }
    update(turn);
    try {
      const input = { question, conversationId:conversation.id, revision: conversation.revision, retry };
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
          const turns=[...previous,saved];
          const id=conversation.id;
          setConversation({id,revision:event.revision,turns});
          const item={id,revision:event.revision,title:turns[0].question.trim().slice(0,48),updatedAt:Date.now()};
          setList(items=>[item,...items.filter(i=>i.id!==id)]);
          drafts.current.delete(draftId);
          remember(id);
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
  return { turns, text, setText, busy, notice, load, list, activeId:conversation?.id, select, remove, submit, stop: () => current.current?.abort() };
}
