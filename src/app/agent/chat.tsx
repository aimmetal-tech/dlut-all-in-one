"use client";

import { createElement, useEffect, useRef, useState } from "react";
import { Dialog, Loading } from "tdesign-react/lib";
import { ArrowUpIcon, AttachIcon, ChatAddIcon, ChevronRightIcon, RefreshIcon, StopIcon } from "tdesign-icons-react";
import { siteFetch } from "@/lib/site/navigation";
import type { GroupCode } from "@/lib/notices/group-codes";
import { noticeFromPath } from "@/lib/notices/feed";
import { questionLimit, type ChatEvent, type Citation, type Conversation, type SavedTurn } from "@/lib/agent/chat";
import CitationPreview from "./citation-preview";
import styles from "./chat.module.css";

type Turn = SavedTurn & { status?: string; error?: string };
const conflictMessage = "对话已在其他页面更新，本次操作未生效。";

function Mark() {
  return (
    <svg aria-hidden="true" width="40" height="40" viewBox="0 0 40 40" fill="currentColor">
      <path d="M17 4C20 15 22 17 33 20 22 23 20 25 17 36 14 25 12 23 1 20 12 17 14 15 17 4Z" />
      <path opacity=".65" d="M32 0Q33 7 40 8 33 9 32 16 31 9 24 8 31 7 32 0Z" />
    </svg>
  );
}

function GroupCodes({ path }: { path: string }) {
  const container = useRef<HTMLDivElement>(null);
  const [codes, setCodes] = useState<GroupCode[]>([]);

  useEffect(() => {
    // 历史对话可能很长，仅在引用接近可视区时读取当前原文里的群码。
    const controller = new AbortController();
    const { signal } = controller;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      siteFetch(`/api${path}?groups=1`, { signal })
        .then(response => response.ok ? response.json() : [])
        .then(items => { if (!signal.aborted) setCodes(items); })
        .catch(() => { if (!signal.aborted) setCodes([]); });
    }, { rootMargin: "200px" });
    observer.observe(container.current!);
    return () => {
      observer.disconnect();
      controller.abort();
    };
  }, [path]);

  return (
    <div ref={container} className={styles.groupCodes}>
      {codes.map(({ src, label }) => (
        <a key={src} href={src} target="_blank" rel="noopener noreferrer" aria-label={`查看大图，${label}`}>
          <span>{label}</span>
          {createElement("img", {
            src, alt: `${label}扫码入群`, referrerPolicy: "no-referrer",
            onError: () => setCodes(items => items.filter(item => item.src !== src)),
          })}
        </a>
      ))}
    </div>
  );
}

function Answer({ turn, selected, open }: {
  turn: Turn; selected?: Citation; open: (item: Citation, trigger: HTMLButtonElement) => void;
}) {
  function trigger(source: Citation) {
    return {
      "aria-expanded": selected === source,
      "aria-controls": selected === source ? "citation-preview" : undefined,
      onClick: (event: React.MouseEvent<HTMLButtonElement>) => open(source, event.currentTarget),
    };
  }

  return (
    <div className={styles.answer}>
      <Mark />
      <div className="min-w-0">
        {turn.status && <p role="status" className={styles.status}>{turn.status}</p>}
        {turn.error ? <p role="alert" className="text-sm text-secondary">{turn.error}</p> : (
          <p className="whitespace-pre-wrap wrap-anywhere">
            {turn.answer.split(/(\[\d+\])/g).map((part, i) => {
              if (i % 2 === 0) return part;
              const source = turn.sources.find(item => item.number === Number(part.slice(1, -1)));
              return source && <button key={i} type="button" className={styles.number} {...trigger(source)}
                title={source.title} aria-label={`引用 ${source.number}，${source.title}`}>{source.number}</button>;
            })}
          </p>
        )}
        {turn.warning && <p className="mt-2 text-sm text-muted" role="status">{turn.warning}</p>}
        {turn.sources.length > 0 && (
          <ol className={styles.sources} aria-label="引用通知">
            {turn.sources.map(source => (
              <li key={source.number}>
                <button className={styles.source} type="button" {...trigger(source)}>
                  <span className={styles.number}>{source.number}</span>
                  <span className="font-medium">{source.title}</span>
                  <span className={styles.meta}>
                    <time dateTime={source.date}>{source.date}</time>
                    {source.files.length > 0 && <span><AttachIcon aria-hidden size={15} />{source.files.length} 个附件</span>}
                  </span>
                  <ChevronRightIcon size={17} aria-hidden />
                </button>
                {noticeFromPath(source.href) && <GroupCodes key={source.href} path={source.href} />}
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}

export default function Chat({ available }: { available: boolean }) {
  const [conversation, setConversation] = useState<Conversation>();
  const [draft, setDraft] = useState<Turn & { retry: boolean }>();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<"GET" | "POST" | "DELETE" | null>("GET");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<Citation>();
  const opener = useRef<HTMLButtonElement>(null);
  const [confirming, setConfirming] = useState(false);
  const current = useRef<AbortController | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const hasTurns = !!(conversation?.turns.length || draft);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) void load(); });
    return () => {
      active = false;
      current.current?.abort();
      current.current = null;
    };
  }, []);
  useEffect(() => {
    const el = log.current;
    if (!el) return;
    const content = el.firstElementChild!;
    // 流式回答和异步群码都会改变记录高度。用户上翻后不抢回滚动位置。
    const observer = new ResizeObserver(() => {
      if (!follow.current) return;
      const latest = content.lastElementChild as HTMLElement;
      el.scrollTop = Math.min(el.scrollHeight, latest.offsetTop - 10);
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [hasTurns]);

  function finish(controller: AbortController) {
    if (current.current === controller) {
      current.current = null;
      setBusy(null);
    }
  }

  async function load(message = "") {
    const controller = new AbortController();
    current.current = controller;
    setBusy("GET");
    setNotice(message);
    setSelected(undefined);
    setConversation(undefined);
    setDraft(undefined);
    try {
      const response = await siteFetch("/api/agent/chat", { signal: controller.signal, cache: "no-store" });
      if (!response.ok) throw new Error();
      const result: Conversation = await response.json();
      if (controller.signal.aborted) return;
      follow.current = true;
      setConversation(result);
    } catch {
      if (!controller.signal.aborted) setNotice(message + "无法加载对话。");
    } finally {
      if (!controller.signal.aborted) {
        current.current = null;
        setBusy(null);
      }
    }
  }

  async function clear() {
    if (current.current || !conversation) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy("DELETE");
    setNotice("");
    try {
      const response = await siteFetch("/api/agent/chat", {
        method: "DELETE", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ revision: conversation.revision }), signal: controller.signal,
      });
      if (response.status === 409 && !controller.signal.aborted) return void load(conflictMessage);
      if (!response.ok) throw new Error();
      const result: Conversation = await response.json();
      if (controller.signal.aborted) return;
      setSelected(undefined);
      setConversation(result);
      setText("");
      setDraft(undefined);
    } catch {
      if (!controller.signal.aborted) setNotice("未能确认是否清空，请刷新页面。");
    } finally {
      setConfirming(false);
      finish(controller);
    }
  }

  async function submit(question: string, repeat = false) {
    if (current.current || !available || !conversation || !question) return;
    const controller = new AbortController();
    current.current = controller;
    follow.current = true;
    setBusy("POST");
    setNotice("");
    if (!repeat) setText("");
    // 只有重新生成已保存的最后一轮才替换原回答。中断的新问题仍按首次提问提交。
    const retry = repeat && !draft;
    if (retry && selected && conversation.turns.at(-1)?.sources.includes(selected)) setSelected(undefined);
    let turn: Turn = { question, answer: "", sources: [], status: "正在检索通知…" };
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
    input.current?.focus();
    try {
      const response = await siteFetch("/api/agent/chat", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question, revision: conversation.revision, retry }), signal: controller.signal,
      });
      if (response.status === 409) return conflict(conflictMessage);
      if (!response.ok) {
        update({ error: (await response.json()).error });
        return;
      }
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let pending = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) throw new Error("回答中断");
        const lines = (pending + value).split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          const event: ChatEvent = JSON.parse(line);
          if (event.type === "status") update({ status: event.text });
          if (event.type === "delta") update({ answer: turn.answer + event.text });
          if (event.type === "error") {
            update({ error: event.text });
            return;
          }
          if (event.type === "conflict") return conflict(event.text);
          if (event.type === "done") {
            if (current.current !== controller) return;
            const previous = retry ? conversation.turns.slice(0, -1) : conversation.turns;
            const saved = { question, answer: turn.answer, sources: event.sources, warning: event.warning };
            setConversation({ revision: event.revision, turns: [...previous, saved] });
            setDraft(undefined);
            return;
          }
        }
      }
    } catch {
      update({ error: controller.signal.aborted ? "已停止回答" : "回答中断，请重试。" });
    } finally {
      finish(controller);
    }
  }

  function closePreview() {
    setSelected(undefined);
    requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
  }

  function preview(source: Citation, trigger: HTMLButtonElement) {
    if (selected === source) {
      setSelected(undefined);
      return;
    }
    opener.current = trigger;
    const top = trigger.getBoundingClientRect().top;
    setSelected(source);
    // 分栏收窄时正文会重新换行，让正在阅读的引用留在原位置。
    if (!selected) requestAnimationFrame(() => {
      if (log.current && trigger.isConnected) log.current.scrollTop += trigger.getBoundingClientRect().top - top;
    });
  }

  if (!conversation) return (
    <section className={styles.workspace} aria-label="智能助手" aria-busy={!!busy}>
      <div className={`${styles.chat} items-center`} data-empty="true">
        {notice && <p className="text-sm text-secondary" role="alert">{notice}</p>}
        {busy ? <Loading text="正在加载对话…" size="small" /> : (
          <button type="button" className="text-sm text-brand" onClick={() => void load()}>重新加载</button>
        )}
      </div>
    </section>
  );

  const turns: Turn[] = draft
    ? [...(draft.retry ? conversation.turns.slice(0, -1) : conversation.turns), draft]
    : conversation.turns;
  const empty = !turns.length;
  const sources = selected && turns.find(turn => turn.sources.includes(selected))?.sources;
  return (
    <section className={styles.workspace} aria-label="智能助手" onKeyDown={event => {
      if (event.key === "Escape" && selected && !confirming) closePreview();
    }}>
      <div className={styles.chat} data-empty={empty}>
        <header className={styles.heading}>
          {empty && <Mark />}
          <h1>{empty ? "想查什么通知？" : "智能助手"}</h1>
          {!empty && (
            <button type="button" disabled={!!busy} onClick={() => setConfirming(true)}>
              <ChatAddIcon aria-hidden size={18} />新对话
            </button>
          )}
        </header>
        {!empty && (
          <div ref={log} className={styles.log} role="log" aria-label="对话记录" aria-busy={!!busy}
            onScroll={e => {
              const el = e.currentTarget;
              follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
            }}>
            <div>
              {turns.map((turn, i) => (
                <div key={i} className={styles.turn}>
                  <p className={styles.question}>{turn.question}</p>
                  <Answer turn={turn} selected={selected} open={preview} />
                  {available && !busy && i === turns.length - 1 && (
                    <button type="button" className={styles.retry} onClick={() => submit(turn.question, true)}>
                      <RefreshIcon aria-hidden size={15} />{turn.error ? "重试" : "重新回答"}
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
        {notice && <p className="text-center text-sm text-secondary" role="alert">{notice}</p>}
        <form className={styles.composer} onSubmit={e => { e.preventDefault(); void submit(text.trim()); }}>
          <textarea aria-label="向智能助手提问" rows={empty ? 2 : 1} ref={input} value={text} maxLength={questionLimit}
            disabled={!available || busy === "DELETE"} placeholder={!available ? "智能助手尚未配置" : empty ? "例如，这学期本科生补退选什么时候结束？" : "继续提问…"}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (!busy) void submit(text.trim());
              }
            }} />
          {busy === "POST" ? (
            <button key="stop" type="button" aria-label="停止回答" title="停止回答" onClick={() => current.current?.abort()}>
              <StopIcon aria-hidden size={20} />
            </button>
          ) : (
            <button key="send" type="submit" aria-label="发送" title="发送" disabled={!text.trim() || !available || !!busy}>
              <ArrowUpIcon aria-hidden size={21} />
            </button>
          )}
        </form>
      </div>
      {selected && sources && (
        <CitationPreview source={selected} sources={sources} select={setSelected} close={closePreview} />
      )}
      <Dialog visible={confirming} header="开始新对话" theme="warning" width="min(400px, calc(100vw - 32px))"
        confirmOnEnter={false} closeBtn={false} confirmLoading={busy === "DELETE"}
        focusable={{ defaultFocus: "cancel-button", focusTrap: true, focusTriggerAfterClose: true }}
        confirmBtn={{ content: "清空并开始", theme: "danger", tag: "button", disabled: !!busy }}
        cancelBtn={{ content: "取消", tag: "button", disabled: !!busy }}
        onClose={() => { if (!busy) setConfirming(false); }}
        onConfirm={() => void clear()}>
        当前对话将被清空，清空后无法恢复。
      </Dialog>
    </section>
  );
}
