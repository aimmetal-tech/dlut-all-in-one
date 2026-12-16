"use client";

import { createElement, useEffect, useRef, useState } from "react";
import { Dialog, Loading } from "tdesign-react/lib";
import { ArrowUpIcon, AttachIcon, ChatAddIcon, ChevronRightIcon, RefreshIcon, StopIcon } from "tdesign-icons-react";
import { loadGroupCodes } from "@/lib/notices/client";
import type { GroupCode } from "@/lib/notices/group-codes";
import { noticeFromPath, sourceLabel } from "@/lib/notices/feed";
import { questionLimit, toolLabels, type Citation } from "@/lib/agent/chat";
import { useChat, type Turn } from "./use-chat";
import CitationPreview from "./citation-preview";
import styles from "./chat.module.css";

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
      loadGroupCodes(path, signal)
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
  const listing = turn.sources.length > 0 && turn.steps?.length === 1 && turn.steps[0].tool === "list_notices";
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
        {!!turn.steps?.length && (
          <details className={styles.steps} open={!turn.answer && !turn.error}>
            <summary>{turn.steps.length} 个执行步骤</summary>
            <ol>
              {turn.steps.map((step, i) => (
                <li key={i}>
                  <span>{toolLabels[step.tool]}{step.failed ? " · 未完成" :
                    step.count !== undefined ? ` · ${step.count} ${step.tool === "read_notice" ? "篇" : "条"}` : ""}</span>
                  <span>{step.ms < 1000 ? `${step.ms} ms` : `${(step.ms / 1000).toFixed(1)} s`}</span>
                </li>
              ))}
            </ol>
          </details>
        )}
        {turn.status && <p role="status" className={styles.status}>{turn.status}</p>}
        {turn.error ? <p role="alert" className="text-sm text-secondary">{turn.error}</p> : !listing && (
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
          <ol className={styles.sources} aria-label={listing ? "最新通知" : "引用通知"}>
            {turn.sources.map(source => (
              <li key={source.number}>
                <button className={styles.source} type="button" {...trigger(source)}>
                  <span className={styles.number}>{source.number}</span>
                  <span className="font-medium">{source.title}</span>
                  <span className={styles.meta}>
                    <time dateTime={source.date}>{source.date}</time>
                    {listing && <span>{sourceLabel(noticeFromPath(source.href)?.source ?? "campus")}</span>}
                    {source.files.length > 0 && <span><AttachIcon aria-hidden size={15} />{source.files.length} 个附件</span>}
                  </span>
                  <ChevronRightIcon size={17} aria-hidden />
                </button>
                {!listing && noticeFromPath(source.href) && <GroupCodes key={source.href} path={source.href} />}
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}

export default function Chat({ available }: { available: boolean }) {
  const { turns, text, setText, busy, notice, load, clear, submit, stop } = useChat(available);
  const [selection, setSelected] = useState<Citation>();
  const sources = selection && turns?.find(turn => turn.sources.includes(selection))?.sources;
  const selected = sources && selection;
  const opener = useRef<HTMLButtonElement>(null);
  const [confirming, setConfirming] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const hasTurns = !!turns?.length;

  useEffect(() => {
    const el = log.current;
    if (!el) {
      follow.current = true;
      return;
    }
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

  function ask(question: string, repeat = false) {
    if (busy || !available || !question) return;
    if (repeat && selected && turns?.at(-1)?.sources.includes(selected)) setSelected(undefined);
    follow.current = true;
    void submit(question, repeat);
    input.current?.focus();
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

  if (!turns) return (
    <section className={styles.workspace} aria-label="智能助手" aria-busy={!!busy}>
      <div className={`${styles.chat} items-center`} data-empty="true">
        {notice && <p className="text-sm text-secondary" role="alert">{notice}</p>}
        {busy ? <Loading text="正在加载对话…" size="small" /> : (
          <button type="button" className="text-sm text-brand" onClick={() => void load()}>重新加载</button>
        )}
      </div>
    </section>
  );

  const empty = !turns.length;
  return (
    <section className={styles.workspace} aria-label="智能助手" onKeyDown={event => {
      if (event.key === "Escape" && selected && !confirming) closePreview();
    }}>
      <div className={styles.chat} data-empty={empty}>
        <header className={styles.heading}>
          {empty && <Mark />}
          <h1>{empty ? "想查什么？" : "智能助手"}</h1>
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
                    <button type="button" className={styles.retry} onClick={() => ask(turn.question, true)}>
                      <RefreshIcon aria-hidden size={15} />{turn.error ? "重试" : "重新回答"}
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
        {notice && <p className="text-center text-sm text-secondary" role="alert">{notice}</p>}
        <form className={styles.composer} onSubmit={e => { e.preventDefault(); ask(text.trim()); }}>
          <textarea aria-label="向智能助手提问" rows={empty ? 2 : 1} ref={input} value={text} maxLength={questionLimit}
            disabled={!available || busy === "clearing"} placeholder={!available ? "智能助手尚未配置" : empty ? "例如，明天有什么课？这学期补退选什么时候结束？" : "继续提问…"}
            onChange={e => setText(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                ask(text.trim());
              }
            }} />
          {busy === "answering" ? (
            <button key="stop" type="button" aria-label="停止回答" title="停止回答" onClick={stop}>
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
        confirmOnEnter={false} closeBtn={false} confirmLoading={busy === "clearing"}
        focusable={{ defaultFocus: "cancel-button", focusTrap: true, focusTriggerAfterClose: true }}
        confirmBtn={{ content: "清空并开始", theme: "danger", tag: "button", disabled: !!busy }}
        cancelBtn={{ content: "取消", tag: "button", disabled: !!busy }}
        onClose={() => { if (!busy) setConfirming(false); }}
        onConfirm={() => void clear().finally(() => setConfirming(false))}>
        当前对话将被清空，清空后无法恢复。
      </Dialog>
    </section>
  );
}
