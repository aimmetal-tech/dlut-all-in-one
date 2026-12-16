"use client";

import Link from "next/link";
import { Tag } from "tdesign-react/lib";
import { ChevronDownIcon, FileEditIcon, MailIcon, TaskIcon, TaskTimeIcon, ViewModuleIcon } from "tdesign-icons-react";
import type { components } from "@/api/schema";
type Affairs=components["schemas"]["Affairs"];
import { portalHome, services } from "@/components/service-links";
import { useCampusUrl } from "@/components/webvpn-link";
import { CampusState, PageHeading, Pager, RefreshButton } from "../shared";
import { useCampusData } from "../use-campus-data";

const indicators = [
  { icon: TaskTimeIcon, color: "bg-accent-soft text-brand" },
  { icon: TaskIcon, color: "bg-[#e2f7f1] text-[#007d68] dark:bg-teal-400/15 dark:text-teal-300" },
  { icon: FileEditIcon, color: "bg-[#fff1df] text-[#bc6000] dark:bg-amber-400/15 dark:text-amber-300" },
  { icon: MailIcon, color: "bg-[#f0edff] text-[#7254bf] dark:bg-violet-400/15 dark:text-violet-300" },
];

export default function AffairsPanel() {
  const campusUrl = useCampusUrl();
  const { data, params, state, updating, refresh } = useCampusData<Affairs>();
  return (
    <>
      <PageHeading title="智慧学工">
        {data && <RefreshButton updating={updating} onClick={refresh} />}
        <Link className="inline-flex items-center gap-1 font-medium hover:underline" href={services.affairsApps.url}>
          <ViewModuleIcon aria-hidden size={17} />{services.affairsApps.name}
        </Link>
        <a className="hover:underline" href={campusUrl(portalHome)} target="_blank" rel="noopener noreferrer">校园门户 ↗</a>
      </PageHeading>
      <CampusState state={state} />
      {data && (
        <div className="campus-results space-y-4 sm:space-y-5" aria-busy={updating} inert={updating}>
          <dl className="grid grid-cols-2 gap-3 sm:gap-4 md:grid-cols-4">
            {data.counts.map((item, index) => {
              const { icon: Icon, color } = indicators[index];
              return (
                <div key={item.label} className="surface relative flex min-w-0 flex-col gap-1.5 p-4 sm:p-5 xl:p-6">
                  <dt className="flex items-center justify-between text-sm text-muted">
                    {item.label}
                    <span className={`absolute top-1/2 right-3 grid size-8 -translate-y-1/2 place-items-center rounded-lg sm:right-5 sm:size-10 xl:right-6 xl:size-12 ${color}`}>
                      <Icon aria-hidden="true" size="1.5em" />
                    </span>
                  </dt>
                  <dd className="text-2xl font-semibold text-ink tabular-nums sm:text-3xl">{item.value}</dd>
                </div>
              );
            })}
          </dl>
          <section className="surface px-4 pb-3 sm:px-6 sm:pb-5" aria-labelledby="affairs-notices">
            <div className="flex items-center gap-3 py-5">
              <h2 id="affairs-notices" className="text-lg font-semibold">通知公告</h2>
              <Tag theme="default" variant="light" size="small">共 {data.total} 条</Tag>
            </div>
            {data.notices.map((notice, index) => (
              <details key={`${notice.date}-${notice.title}-${index}`} className="group border-t border-line">
                <summary className="grid cursor-pointer list-none grid-cols-[1fr_auto] items-center gap-x-4 gap-y-1 py-4 hover:text-brand sm:grid-cols-[1fr_auto_auto] [&::-webkit-details-marker]:hidden">
                  <span className="leading-relaxed wrap-anywhere group-open:font-medium group-open:text-brand">{notice.title}</span>
                  <time dateTime={notice.date} className="text-xs text-muted tabular-nums max-sm:col-start-1 sm:text-sm">{notice.date}</time>
                  <ChevronDownIcon aria-hidden="true" size={17} className="text-muted transition-transform group-open:rotate-180 max-sm:col-start-2 max-sm:row-span-2 max-sm:row-start-1" />
                </summary>
                <div className="mb-5 rounded-lg bg-subtle px-4 py-3 text-sm leading-7 whitespace-pre-wrap wrap-anywhere sm:px-5 sm:py-4 sm:text-[15px]">
                  {notice.text || "请在智慧学工原站查看该公告。"}
                </div>
              </details>
            ))}
            {!data.notices.length && <p role="status" className="border-t border-line py-12 text-center text-sm text-muted">暂无学工公告</p>}
            <Pager page={Number(params.get("page") || 1)} pages={data.pages} />
          </section>
        </div>
      )}
    </>
  );
}
