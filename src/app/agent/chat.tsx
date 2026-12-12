"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUpIcon, ChatAddIcon, DownloadIcon, RefreshIcon, StopIcon } from "tdesign-icons-react";
import { siteFetch } from "@/lib/site/navigation";
import { historyLimit, questionLimit, type ChatEvent, type Citation, type Exchange } from "@/lib/agent/chat";
import styles from "./chat.module.css";

type Turn = Exchange & {
  sources: Citation[];
  status?: string;
  warning?: string;
  error?: string;
};

function Mark() {
  return (
    <svg aria-hidden="true" width="40" height="40" viewBox="0 0 40 40" fill="currentColor">
      <path d="M17 4C20 15 22 17 33 20 22 23 20 25 17 36 14 25 12 23 1 20 12 17 14 15 17 4Z" />
      <path opacity=".65" d="M32 0Q33 7 40 8 33 9 32 16 31 9 24 8 31 7 32 0Z" />
    </svg>
  );
}

function Attachments({ files }: { files: Citation["files"] }) {
  const links = files.map(file => (
    <a key={file.href} href={file.href} download={file.name} className={styles.file}>
      <DownloadIcon size={16} aria-hidden />{file.name}
    </a>
  ));
  return files.length <= 1 ? links : (
    <details className={styles.attachments}>
      <summary>{files.length} 个附件</summary>
      {links}
    </details>
  );
}

function Answer({ turn }: { turn: Turn }) {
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
              return source && <a key={i} href={source.href} className={styles.number} target="_blank"
                rel="noopener noreferrer" title={source.title} aria-label={`引用 ${source.number}，${source.title}`}>{source.number}</a>;
            })}
          </p>
        )}
        {turn.warning && <p className="mt-2 text-sm text-muted" role="status">{turn.warning}</p>}
        {turn.sources.length > 0 && (
          <ol className={styles.sources} aria-label="引用通知">
            {turn.sources.map(source => (
              <li key={source.number}>
                <a className={styles.source} href={source.href} target="_blank" rel="noopener noreferrer">
                  <span className={styles.number}>{source.number}</span>
                  <span className="font-medium">{source.title}</span>
                  <time dateTime={source.date}>{source.date}</time>
                  {source.snippet && <span className={styles.snippet}>{source.snippet}</span>}
                </a>
                <Attachments files={source.files} />
              </li>
            ))}
          </ol>
        )}
      </div>
    </div>
  );
}

export default function Chat({ available }: { available: boolean }) {
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const current = useRef<AbortController | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);

  useEffect(() => () => current.current?.abort(), []);
  useEffect(() => {
    const el = log.current;
    if (!follow.current || !el) return;
    const latest = el.lastElementChild as HTMLElement;
    el.scrollTop = Math.min(el.scrollHeight, latest.offsetTop - 10);
  }, [turns]);

  function reset() {
    current.current?.abort();
    current.current = null;
    setBusy(false);
    setTurns([]);
    setText("");
    input.current?.focus();
  }

  async function submit(question: string, retry = false) {
    if (current.current || !available || !question) return;
    const controller = new AbortController();
    current.current = controller;
    follow.current = true;
    setBusy(true);
    if (!retry) setText("");
    const previous = retry ? turns.slice(0, -1) : turns;
    const history = previous.filter(turn => !turn.error).slice(-historyLimit)
      .map(({ question, answer, sources }) => ({
        question,
        answer: [answer, ...sources.map(s => `[${s.number}] ${s.date} ${s.title}`)].join("\n").slice(0, 8000),
      }));
    let turn: Turn = { question, answer: "", sources: [], status: "正在检索通知…" };
    function update(change: Partial<Turn>) {
      if (current.current !== controller) return;
      turn = { ...turn, status: undefined, ...change };
      setTurns([...previous, turn]);
    }
    update(turn);
    input.current?.focus();
    try {
      const response = await siteFetch("/api/agent/chat", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question, history }), signal: controller.signal,
      });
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
          if (event.type === "done") {
            update({ sources: event.sources, warning: event.warning });
            return;
          }
        }
      }
    } catch {
      update({ error: controller.signal.aborted ? "已停止回答" : "回答中断，请重试。" });
    } finally {
      if (current.current === controller) {
        current.current = null;
        setBusy(false);
      }
    }
  }

  const empty = !turns.length;
  return (
    <section className={styles.chat} data-empty={empty} aria-label="智能助手">
      <header className={styles.heading}>
        {empty && <Mark />}
        <h1>{empty ? "想查什么通知？" : "智能助手"}</h1>
        {!empty && (
          <button type="button" onClick={reset}>
            <ChatAddIcon aria-hidden size={18} />新对话
          </button>
        )}
      </header>
      {!empty && (
        <div ref={log} className={styles.log} role="log" aria-label="对话记录" aria-busy={busy}
          onScroll={e => {
            const el = e.currentTarget;
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
          }}>
          {turns.map((turn, i) => (
            <div key={i} className={styles.turn}>
              <p className={styles.question}>{turn.question}</p>
              <Answer turn={turn} />
              {!busy && i === turns.length - 1 && (
                <button type="button" className={styles.retry} onClick={() => submit(turn.question, true)}>
                  <RefreshIcon aria-hidden size={15} />{turn.error ? "重试" : "重新回答"}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      <form className={styles.composer} onSubmit={e => { e.preventDefault(); void submit(text.trim()); }}>
        <textarea aria-label="向智能助手提问" rows={empty ? 2 : 1} ref={input} value={text} maxLength={questionLimit}
          disabled={!available} placeholder={!available ? "智能助手尚未配置" : empty ? "例如，这学期本科生补退选什么时候结束？" : "继续提问…"}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (!busy) void submit(text.trim());
            }
          }} />
        {busy ? (
          <button key="stop" type="button" aria-label="停止回答" title="停止回答" onClick={() => current.current?.abort()}>
            <StopIcon aria-hidden size={20} />
          </button>
        ) : (
          <button key="send" type="submit" aria-label="发送" title="发送" disabled={!text.trim() || !available}>
            <ArrowUpIcon aria-hidden size={21} />
          </button>
        )}
      </form>
    </section>
  );
}
