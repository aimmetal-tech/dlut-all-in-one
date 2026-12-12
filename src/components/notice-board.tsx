"use client";

import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { filterNotices, sources, type Feed, type Filter } from "@/lib/notices/feed";

const tabs = [
  ["all", "全部"],
  ["campus", sources.campus.label],
  ["courses", sources.courses.label],
] as const;

export default function NoticeBoard({ feeds }: { feeds: Feed[] }) {
  const params = useSearchParams();
  const source = params.get("source");
  const [active, setActive] = useState<Filter>(source === "campus" || source === "courses" ? source : "all");
  const [query, setQuery] = useState(params.get("q") ?? "");
  const notices = filterNotices(feeds, active, query);

  function filter(next: Filter, text: string) {
    setActive(next);
    setQuery(text);
    const params = new URLSearchParams();
    if (next !== "all") params.set("source", next);
    if (text) params.set("q", text);
    window.history.replaceState(null, "", params.size ? `/?${params}` : "/");
  }

  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <h2 className="section-title shrink-0" id="notices">最新通知</h2>
        <label className="field h-10 w-[54%] max-w-[264px] text-sm">
          <svg aria-hidden="true" viewBox="0 0 24 24" className="size-[18px] shrink-0" stroke="currentColor" strokeWidth="1.9" fill="none" strokeLinecap="round">
            <circle cx="10.5" cy="10.5" r="7.5" /><path d="m16 16 5 5"/>
          </svg>
          <input type="search" placeholder="搜索通知" aria-label="搜索通知" value={query}
            onChange={(event) => filter(active, event.target.value)} />
        </label>
      </div>
      <div className="mt-2 flex gap-7 border-b border-line sm:gap-9" role="group" aria-label="通知来源">
        {tabs.map(([id, name]) => (
          <button key={id} aria-pressed={id === active} onClick={() => filter(id, query)}
            className="relative py-3 text-sm text-muted transition-colors hover:text-brand aria-pressed:font-semibold aria-pressed:text-brand sm:py-4 sm:text-[15px]">
            {name}
            {id === active && <span className="absolute inset-x-0 -bottom-px h-[3px] rounded-full bg-brand" />}
          </button>
        ))}
      </div>
      {feeds.filter(({ source, status }) => (active === "all" || active === source) && status !== "ok").map(({ source, status }) => (
        <p role="status" key={source} className="mt-4 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-900">
          {sources[source].label}{status === "stale" ? "更新失败，正显示上次的通知。" : "暂时无法加载。"}
          <a href={sources[source].url} target="_blank" rel="noopener noreferrer" className="ml-2 underline underline-offset-4">查看原栏目</a>
        </p>
      ))}
      <ul>
        {notices.map(({ title, url, source, date }) => (
          <li key={url} className="border-b border-line">
            <a href={url} target="_blank" rel="noopener noreferrer"
              className="group grid grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-2 py-[17px] sm:grid-cols-[auto_1fr_auto_auto] sm:gap-x-5 sm:py-[18px]">
              <span className={`w-fit rounded-md px-2 py-1 text-[12px] leading-4 font-medium sm:px-2.5 sm:py-[5px] sm:text-[13px] ${
                source === "campus" ? "bg-[#edf4ff] text-[#215bc4]" : "bg-[#e5f7f2] text-[#057569]"
              }`}>{sources[source].label}</span>
              <span className="col-span-full row-start-1 text-[15px] leading-relaxed transition-colors group-hover:text-brand sm:col-auto sm:row-auto sm:text-base">
                {title}
              </span>
              <time dateTime={date} className="text-xs text-muted tabular-nums sm:text-sm">{date}</time>
              <svg aria-hidden="true" viewBox="0 0 24 24" className="size-4 text-[#a3aec0] group-hover:text-brand" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round">
                <path d="m9 6 6 6-6 6" />
              </svg>
            </a>
          </li>
        ))}
      </ul>
      {!notices.length && feeds.some((feed) => (active === "all" || active === feed.source) && feed.notices.length > 0) && (
        <p role="status" className="py-16 text-center text-sm text-muted">
          没有匹配的通知
          <button className="ml-3 font-semibold text-brand" onClick={() => filter(active, "")}>清空搜索</button>
        </p>
      )}
    </>
  );
}
