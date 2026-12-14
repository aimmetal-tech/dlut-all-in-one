"use client";

import { createElement, useEffect, useState, type ReactNode } from "react";
import { ArrowRightUpIcon, DownloadIcon, FileIcon } from "tdesign-icons-react";
import type { NoticeArticle, NoticeNode } from "@/lib/notices/article";
import { isSoftware, sourceLabel } from "@/lib/notices/feed";
import { siteFetch } from "@/lib/site/navigation";
import styles from "./notice-content.module.css";

export function useNoticeArticle(path: string | null) {
  const [article, setArticle] = useState<NoticeArticle | null>();
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const { signal } = controller;
    siteFetch("/api" + path, { signal }).then(res => res.ok ? res.json() : null)
      .then(data => { if (!signal.aborted) setArticle(data); })
      .catch(() => { if (!signal.aborted) setArticle(null); });
    return () => controller.abort();
  }, [path]);
  return article;
}

function renderNode(node: NoticeNode, key: number): ReactNode {
  if (typeof node === "string") return node;
  const { tag, align } = node;
  if (tag === "br" || tag === "hr") return createElement(tag, { key });
  if (tag === "img") {
    return createElement("img", { key, src: node.src, alt: node.alt ?? "", loading: "lazy", referrerPolicy: "no-referrer" });
  }

  const children = node.children.map(renderNode);
  if (tag === "a") return <a key={key} href={node.href} target="_blank" rel="noopener noreferrer">{children}</a>;
  if (tag === "table") {
    return (
      <div key={key} className={styles.table} tabIndex={0} role="region" aria-label="通知表格">
        <table>{children}</table>
      </div>
    );
  }
  return createElement(tag, {
    key,
    style: align && { textAlign: align },
    colSpan: node.colSpan,
    rowSpan: node.rowSpan,
  }, children);
}

export function NoticeAttachmentList({ article }: { article: NoticeArticle }) {
  return (
    <ul className="divide-y divide-line rounded-lg border border-line bg-subtle">
      {article.attachments.map(file => (
        <li key={file.id} className="flex items-center gap-2.5 px-3 py-2.5 text-sm">
          <FileIcon size={18} aria-hidden className="shrink-0 text-muted" />
          <span className="min-w-0 flex-1 wrap-anywhere">{file.name}</span>
          <a className="inline-flex h-8 shrink-0 items-center gap-1 rounded-md border border-control bg-surface px-2.5 text-brand hover:border-brand"
            href={`/api/notices/${article.source}/${article.id}?file=${encodeURIComponent(file.id)}`}
            target="_blank" rel="noopener noreferrer" title="如需验证码，请在学校页面完成验证"
            aria-label={`下载 ${file.name}（如需验证将打开学校页面）`}>
            <DownloadIcon size={16} aria-hidden />下载
          </a>
        </li>
      ))}
    </ul>
  );
}

export default function NoticeContent({ article, compact = false, showAttachments = true }: {
  article: NoticeArticle; compact?: boolean; showAttachments?: boolean;
}) {
  const Heading = compact ? "h3" : "h1";
  const Section = compact ? "h4" : "h2";
  const { source, title, date, url, body, attachments, stale } = article;
  return (
    <article className="min-w-0 text-ink">
      <header className="border-b border-line pb-4">
        <Heading className={`font-semibold leading-snug wrap-anywhere ${compact ? "text-lg" : "text-xl sm:text-2xl"}`}>
          {title}
        </Heading>
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-muted">
          <span className={`rounded px-2 py-0.5 text-xs font-medium ${isSoftware(source)
            ? "bg-[#f2edff] text-[#6543a5] dark:bg-[#352951] dark:text-[#cfbaff]" : source === "campus"
            ? "bg-accent-soft text-brand" : "bg-[#e1f7f1] text-[#06745e] dark:bg-[#153e3d] dark:text-[#68e0c4]"}`}>
            {sourceLabel(source)}
          </span>
          <time dateTime={date} className="tabular-nums">{date}</time>
          <a href={url} className="ml-auto inline-flex items-center gap-1 text-brand hover:underline"
            target="_blank" rel="noopener noreferrer">
            查看原文<ArrowRightUpIcon size={15} aria-hidden />
          </a>
        </div>
        {stale && <p role="status" className="mt-3 text-sm text-muted">更新失败，当前显示上次保存的通知。</p>}
      </header>
      {body.length > 0 && (
        <div className={`${styles.body} ${compact ? "text-[15px]" : "text-base"}`}>{body.map(renderNode)}</div>
      )}
      {showAttachments && attachments.length > 0 && (
        <section className="mt-6">
          <Section className="mb-2 text-base font-semibold">附件</Section>
          <NoticeAttachmentList article={article} />
        </section>
      )}
    </article>
  );
}
