import { useEffect, useRef } from "react";
import { Loading } from "tdesign-react/lib";
import { ArrowRightUpIcon, AttachIcon, ChevronDownIcon, CloseIcon } from "tdesign-icons-react";
import NoticeContent, { NoticeAttachmentList, useNoticeArticle } from "@/components/notice-content";
import type { Citation } from "@/lib/agent/chat";
import { noticeRef } from "@/lib/notices/feed";
import styles from "./chat.module.css";

function PreviewContent({ source }: { source: Citation }) {
  const match = /^\/notices\/(campus|courses)\/(\d+)$/.exec(source.href);
  const ref = match && noticeRef(match[1], match[2]);
  const article = useNoticeArticle(ref && source.href);
  if (ref && article === undefined) {
    return <div role="status" className="flex justify-center py-12"><Loading size="small" text="正在加载正文…" /></div>;
  }
  if (!article) {
    return (
      <div className={styles.reading}>
        <h3 className="text-lg leading-snug font-semibold wrap-anywhere">{source.title}</h3>
        <time className="mt-3 block text-sm text-muted" dateTime={source.date}>{source.date}</time>
        {source.snippet && <p className="my-5 leading-7 wrap-anywhere">{source.snippet}</p>}
        <p className="mt-5 text-sm text-secondary" role={ref ? "alert" : undefined}>
          {ref ? "暂时无法读取通知正文，请查看学校原文。" : "微信转发通知，正文需在微信原文中查看。"}
        </p>
        <a href={ref?.url ?? source.href} target="_blank" rel="noopener noreferrer"
          className="mt-3 inline-flex items-center gap-1 text-sm text-brand hover:underline">
          {ref ? "查看学校原文" : "查看微信原文"}<ArrowRightUpIcon aria-hidden size={16} />
        </a>
      </div>
    );
  }
  return (
    <>
      <div className={styles.reading} tabIndex={0} role="region" aria-label="通知正文">
        <NoticeContent article={article} compact showAttachments={false} />
      </div>
      {article.attachments.length > 0 && (
        <details className={styles.files} open>
          <summary>
            <AttachIcon aria-hidden size={18} />附件
            <span>{article.attachments.length}</span>
            <ChevronDownIcon aria-hidden size={18} />
          </summary>
          <div className={styles.fileList}>
            <NoticeAttachmentList article={article} />
          </div>
        </details>
      )}
    </>
  );
}

export default function CitationPreview({ source, sources, select, close }: {
  source: Citation; sources: Citation[]; select: (item: Citation) => void; close: () => void;
}) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.focus({ preventScroll: true }); }, []);

  return (
    <aside className={styles.panel} aria-label="通知预览" id="citation-preview" ref={panel} tabIndex={-1}>
      <header className={styles.panelTools}>
        <h2>通知预览</h2>
        {sources.length > 1 && (
          <div role="group" aria-label="切换引用通知" className={styles.switcher}>
            {sources.map(item => (
              <button key={item.number} type="button" aria-pressed={source === item} title={item.title}
                aria-label={`预览引用 ${item.number}，${item.title}`} onClick={() => select(item)}>
                {item.number}
              </button>
            ))}
          </div>
        )}
        <button type="button" className={styles.close} aria-label="关闭预览" title="关闭预览" onClick={close}>
          <CloseIcon size={20} aria-hidden />
        </button>
      </header>
      <PreviewContent key={source.href} source={source} />
    </aside>
  );
}
