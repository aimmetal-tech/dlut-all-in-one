"use client";

import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { Alert, Button, Empty, Input, Radio, Tag } from "tdesign-react/lib";
import { ChevronRightIcon, SearchIcon } from "tdesign-icons-react";
import { filterNotices, sources, type Feed, type Filter } from "@/lib/notices/feed";

const filters = [
  { value: "all", label: "全部" },
  { value: "campus", label: sources.campus.label },
  { value: "courses", label: sources.courses.label },
];

export default function NoticeBoard({ feeds }: { feeds: Feed[] }) {
  const params = useSearchParams();
  const source = params.get("source");
  const active = source === "campus" || source === "courses" ? source : "all";
  const [query, setQuery] = useState(params.get("q") ?? "");
  const notices = filterNotices(feeds, active, query);

  function filter(next: Filter, text: string) {
    setQuery(text);
    const search = new URLSearchParams();
    if (next !== "all") search.set("source", next);
    if (text) search.set("q", text);
    window.history.replaceState(null, "", search.size ? `/?${search}` : "/");
  }

  return (
    <>
      <div className="notice-tools">
        <h2 className="section-title" id="notices">最新通知</h2>
        <Radio.Group aria-label="通知来源" theme="button" variant="default-filled" className="notice-sources"
          options={filters} value={active} onChange={value => filter(value as Filter, query)} />
        <label className="notice-search">
          <span className="sr-only">搜索通知</span>
          <Input type="search" clearable prefixIcon={<SearchIcon size={17} />} placeholder="搜索通知"
            value={query} onChange={value => filter(active, String(value))} />
        </label>
      </div>
      {feeds.filter(({ source, status }) => (active === "all" || active === source) && status !== "ok").map(({ source, status }) => (
        <Alert key={source} theme="warning" className="my-3" message={
          <>{sources[source].label}{status === "stale" ? "更新失败，正显示上次的通知。" : "暂时无法加载。"}
            <a href={sources[source].url} target="_blank" rel="noopener noreferrer" className="ml-2 underline">查看原栏目</a>
          </>
        } />
      ))}
      <ul className="notice-list">
        {notices.map(({ title, url, source, date }) => (
          <li key={url}>
            <a href={url} target="_blank" rel="noopener noreferrer" className="notice-row">
              <Tag theme={source === "campus" ? "primary" : "success"} variant="light">{sources[source].label}</Tag>
              <span className="notice-title">{title}</span>
              <time dateTime={date}>{date}</time>
              <ChevronRightIcon size={16} />
            </a>
          </li>
        ))}
      </ul>
      {!notices.length && feeds.some(feed => (active === "all" || active === feed.source) && feed.notices.length > 0) && (
        <Empty className="py-12" description="没有匹配的通知" action={
          <Button theme="primary" variant="text" onClick={() => filter(active, "")}>清空搜索</Button>
        } />
      )}
    </>
  );
}
