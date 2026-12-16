import Link from "next/link";
import { notFound } from "next/navigation";
import NoticeContent from "@/components/notice-content";
import { isSourceFilter, noticeRef } from "@/lib/notices/feed";
import { serverData } from "@/api/server";
import type { NoticeArticle } from "@/lib/notices/article";

export const metadata = { title: "通知详情" };

export default async function NoticePage({ params, searchParams }: {
  params: Promise<{ source: string; id: string }>;
  searchParams: Promise<{ source?: string; q?: string; page?: string }>;
}) {
  const { source, id } = await params;
  const ref = noticeRef(source, id);
  if (!ref) notFound();
  const [article, state] = await Promise.all([serverData<NoticeArticle>(`notices/${ref.source}/${ref.id}`).catch(() => null), searchParams]);
  const query = new URLSearchParams();
  if (isSourceFilter(state.source)) query.set("source", state.source);
  if (typeof state.q === "string" && state.q) query.set("q", state.q);
  if (typeof state.page === "string" && /^[1-9]\d*$/.test(state.page)) query.set("page", state.page);
  const back = query.size ? `/?${query}#notice-board` : "/#notice-board";
  return (
    <div className="mx-auto max-w-[940px]">
      <Link href={back} className="mb-4 inline-flex items-center gap-1 text-sm text-muted hover:text-brand">
        <span aria-hidden>←</span> 返回通知列表
      </Link>
      <div className="surface px-5 py-6 sm:px-10 sm:py-9 lg:px-14">
        {article ? <NoticeContent article={article} /> : (
          <div className="py-12 text-center">
            <h1 className="mb-4 font-medium" role="alert">暂时无法读取通知正文</h1>
            <a href={ref.url} target="_blank" rel="noopener noreferrer" className="text-sm text-brand hover:underline">查看学校原文 ↗</a>
          </div>
        )}
      </div>
    </div>
  );
}
