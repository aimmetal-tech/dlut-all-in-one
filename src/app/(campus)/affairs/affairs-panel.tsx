"use client";

import type { getAffairs } from "@/lib/campus/affairs";
import { PageHeading, Pager, useCampusData } from "../shared";

export default function AffairsPanel() {
  const { data, params, state, updating, refreshButton } = useCampusData<Awaited<ReturnType<typeof getAffairs>>>();
  return (
    <>
      <PageHeading title="智慧学工" original="http://dutxg.dlut.edu.cn/">
        {refreshButton}
        <a className="hover:underline" href="https://portal.dlut.edu.cn/tp/" target="_blank" rel="noopener noreferrer">校园门户 ↗</a>
      </PageHeading>
      {state}
      {data && (
        <div className="campus-results" aria-busy={updating} inert={updating}>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4 sm:gap-5">
            {data.counts.map(item => (
              <div key={item.label} className="rounded-2xl bg-[#f4f7fd] px-5 py-4 first:bg-[#edf4ff] sm:p-6">
                <dt className="text-sm text-muted">{item.label}</dt>
                <dd className="mt-2 text-3xl font-semibold tabular-nums text-brand">{item.value}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-10 flex items-center justify-between border-b border-line pb-4">
            <h2 className="text-lg font-bold">通知公告</h2>
            <span className="text-sm text-muted">共 {data.total} 条</span>
          </div>
          {data.notices.map((notice, index) => (
            <details key={`${notice.date}-${notice.title}-${index}`} className="group border-b border-line">
              <summary className="flex cursor-pointer list-none items-center gap-4 py-5 hover:text-brand">
                <span className="flex-1 text-[15px] leading-relaxed sm:text-base">{notice.title}</span>
                <time className="text-xs text-muted tabular-nums sm:text-sm">{notice.date}</time>
                <svg aria-hidden="true" className="size-4 shrink-0 text-muted group-open:rotate-180" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </summary>
              <div className="mb-5 rounded-xl bg-[#f7f9fd] p-5 text-[15px] leading-8 whitespace-pre-wrap wrap-anywhere">
                {notice.text || "请在智慧学工原站查看该公告。"}
              </div>
            </details>
          ))}
          {!data.notices.length && <p role="status" className="py-12 text-center text-muted">暂无学工公告</p>}
          <Pager page={Number(params.get("page") || 1)} pages={data.pages} />
        </div>
      )}
    </>
  );
}
