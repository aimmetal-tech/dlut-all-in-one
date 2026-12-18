"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  conflictMessage, type AgentInterrupt, type ChatEvent, type Conversation, type ConversationSummary, type ResumeInput, type SavedTurn,
} from "@/lib/agent/chat";
import {
  clearConversation, listConversations, loadConversation, resumeConversation, sendQuestion,
} from "@/lib/agent/client";

export type Turn = SavedTurn & { status?: string; error?: string };
type Thread = Conversation & { id:string };
type Draft = Turn & { retry: boolean };
const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function remember(id:string) {
  const url=new URL(window.location.href);
  url.searchParams.set("conversation",id);
  window.history.replaceState(window.history.state,"",url);
}

export function useChat(available: boolean) {
  const [conversation, setConversation] = useState<Thread>();
  const [list,setList]=useState<ConversationSummary[]>([]);
  const [draft, setDraft] = useState<Draft>();
  const [pending, setPending] = useState<AgentInterrupt>();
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
      const listed=items.find(c=>c.id===requested);
      let target=listed?.id;
      let result: Conversation|undefined;
      // 新对话在首次回答成功前不在列表中。若它有待确认的操作，仍要恢复。
      if(!listed && requested && uuid.test(requested)) {
        const candidate=await loadConversation(requested,controller.signal).catch(()=>undefined);
        if(candidate?.pendingInterrupt) { target=requested; result=candidate; }
      }
      if(!target && requested!=="new") target=items[0]?.id;
      if(target && !result) result=await loadConversation(target,controller.signal);
      if (controller.signal.aborted) return;
      const interrupt=result?.pendingInterrupt;
      const next=target && result && (result.turns.length || interrupt) ? {...result,id:target} : {id:crypto.randomUUID(),revision:0,turns:[]};
      setList(items);
      setConversation(next);
      setPending(interrupt);
      setDraft(interrupt ? { question:interrupt.question??"", answer:"", sources:[], steps:interrupt.steps, retry:!!interrupt.retry } : undefined);
      setText(drafts.current.get(next.turns.length?next.id:"new")??"");
      remember(next.turns.length||interrupt?next.id:"new");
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
    setPending(undefined);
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

  // 提问和处理待确认操作共用同一条事件流。
  async function consume(open: (signal: AbortSignal) => AsyncGenerator<ChatEvent>, start: Draft, resuming: boolean) {
    const controller = new AbortController();
    current.current = controller;
    setBusy("answering");
    setNotice("");
    const { retry } = start;
    let turn: Turn = start;
    function update(change: Partial<Turn>) {
      if (current.current !== controller) return;
      if (retry && change.error && !turn.answer) {
        setDraft(undefined);
        setNotice(change.error);
        return;
      }
      turn = { ...turn, status: undefined, ...change };
      setDraft({ ...turn, retry });
    }
    function conflict(message: string) {
      if (current.current !== controller) return;
      drafts.current.set(conversation!.id,retry ? text : text || start.question);
      void load(conversation!.id,message);
    }
    update(turn);
    try {
      for await (const event of open(controller.signal)) {
        if (event.type === "status") update({ status: event.text });
        if (event.type === "step") update({ steps: [...(turn.steps ?? []), event.step] });
        if (event.type === "delta") update({ answer: turn.answer + event.text });
        if (event.type === "interrupt") {
          if (current.current !== controller) return;
          setPending({ ...event.interrupt, question: start.question, steps: turn.steps, retry });
          update({ status: undefined });
          return;
        }
        if (event.type === "error") {
          if (resuming) return void load(conversation!.id, event.text);
          setPending(undefined);
          update({ error: event.text });
          return;
        }
        if (event.type === "conflict") return conflict(event.text);
        if (event.type === "done") {
          if (current.current !== controller) return;
          const previous = retry ? conversation!.turns.slice(0, -1) : conversation!.turns;
          const saved = { question: start.question, answer: turn.answer, sources: event.sources,
            citationAnchors: event.citationAnchors, warning: event.warning, steps: event.steps };
          const turns=[...previous,saved];
          const id=conversation!.id;
          setConversation({id,revision:event.revision,turns});
          const item={id,revision:event.revision,title:turns[0].question.trim().slice(0,48),updatedAt:Date.now()};
          setList(items=>[item,...items.filter(i=>i.id!==id)]);
          drafts.current.delete(draftId);
          remember(id);
          setPending(undefined);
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

  async function submit(question: string, repeat = false) {
    if (current.current || pending || !available || !conversation || !question) return;
    if (!repeat) setText("");
    // 只有重新生成已保存的最后一轮才替换原回答。中断的新问题仍按首次提问提交。
    const retry = repeat && !draft;
    const input = { question, conversationId:conversation.id, revision: conversation.revision, retry };
    await consume(signal => sendQuestion(input, signal),
      { question, answer: "", sources: [], status: "正在理解问题…", retry }, false);
  }

  async function resume(response: Pick<ResumeInput, "action" | "data">) {
    if (current.current || !pending || !conversation || !draft) return;
    const { id: interruptId, kind } = pending;
    const input = { ...response, interruptId, kind, conversationId: conversation.id, revision: conversation.revision };
    setPending(undefined);
    await consume(signal => resumeConversation(input, signal),
      { ...draft, status: "正在继续办理…", error: undefined }, true);
  }

  const turns: Turn[] | undefined = conversation && draft
    ? [...(draft.retry ? conversation.turns.slice(0, -1) : conversation.turns), draft]
    : conversation?.turns;
  return { turns, text, setText, busy, notice, load, list, activeId:conversation?.id, select, remove, submit, resume, pending,
    stop: () => current.current?.abort() };
}
