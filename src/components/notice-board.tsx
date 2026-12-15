"use client";

import { topicOf } from "@/lib/agent/proactive/topics";
import { siteFetch } from "@/lib/site/navigation";
import { loadArchive } from "@/lib/notices/client";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Alert, Button, Empty, Input, Loading, Tag } from "tdesign-react/lib";
import { ArrowRightUpIcon, ChatBubbleSmileIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, CloseIcon, FullscreenIcon, SearchIcon } from "tdesign-icons-react";
import { Pager } from "@/app/(campus)/shared";
import {
  filterNotices, isSoftware, isSourceFilter, matchesSource, noticePath, sourceIds, sourceLabel, sources, type Feed, type Notice,
} from "@/lib/notices/feed";
import NoticeContent, { useNoticeArticle } from "./notice-content";

const pageSize = 10;

function noticeKey(item: Notice) {
  return noticePath(item.url)?.slice("/notices/".length) ?? `wechat/${item.url.split("/").at(-1)}`;
}

function Preview({ item, query, close }: { item: Notice; query: string; close: () => void }) {
  const path = noticePath(item.url);
  const article = useNoticeArticle(path);

  return (
    <section className="notice-preview" aria-label="通知预览" tabIndex={-1}>
      <div className="preview-tools">
        <button className="preview-back" type="button" onClick={close}>
          <ChevronLeftIcon size={17} aria-hidden />返回列表
        </button>
        {path ? (
          <Link className="preview-detail" href={path + query} prefetch={false}>
            <FullscreenIcon size={16} aria-hidden />查看详情
          </Link>
        ) : (
          <a className="preview-detail" href={item.url} target="_blank" rel="noopener noreferrer">
            <ArrowRightUpIcon size={16} aria-hidden />查看微信原文
          </a>
        )}
        <Button className="preview-close" aria-label="关闭预览" title="关闭预览" theme="default" variant="text"
          shape="square" icon={<CloseIcon size={18} />} onClick={close} />
      </div>
      <div className="preview-scroll" tabIndex={0} aria-busy={!!path && article === undefined}>
        {!path ? (
          <>
            <h3 className="text-lg font-semibold">{item.title}</h3>
            <p className="mt-3 text-sm text-muted">{sources[item.source].label} · {item.date}</p>
            <p className="mt-5 border-t border-line pt-5">微信公众平台要求验证，请打开微信原文查看正文。</p>
          </>
        ) : article ? <NoticeContent article={article} compact /> : article === null ? (
          <div className="py-10 text-center text-sm">
            <p role="alert" className="mb-3">暂时无法读取通知正文</p>
            <a href={item.url} target="_blank" rel="noopener noreferrer" className="text-brand hover:underline">查看学校原文 ↗</a>
          </div>
        ) : <div role="status" className="flex justify-center py-14"><Loading size="small" text="正在加载正文…" /></div>}
      </div>
    </section>
  );
}

export default function NoticeBoard({ feeds }: { feeds: Feed[] }) {
  const params = useSearchParams();
  const source = params.get("source");
  const active = isSourceFilter(source) ? source : "all";
  const query = params.get("q") ?? "";
  const [archive, setArchive] = useState<Feed[] | null>();
  const [outgoing, setOutgoing] = useState<Notice>();
  const list = useRef<HTMLUListElement>(null);
  const previewKey = params.get("notice");

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    loadArchive(signal)
      .then(data => { if (!signal.aborted) setArchive(data); })
      .catch(() => { if (!signal.aborted) setArchive(null); });
    return () => controller.abort();
  }, []);

  const current = archive ?? feeds;
  const notices = filterNotices(current, active, query);
  const pages = Math.ceil(notices.length / pageSize);
  const requested = Number(params.get("page"));
  const page = Number.isSafeInteger(requested) && requested > 0 ? Math.max(1, Math.min(requested, pages)) : 1;
  const waiting = archive === undefined && requested > 1;
  const visible = waiting ? [] : notices.slice((page - 1) * pageSize, page * pageSize);
  const selected = visible.find(n => noticeKey(n) === previewKey);
  const preview = selected ?? outgoing;
  const state = new URLSearchParams();
  if (active !== "all") state.set("source", active);
  if (query) state.set("q", query);
  if (page > 1) state.set("page", String(page));

  function navigate(next: URLSearchParams, push = false) {
    const href = next.size ? `/?${next}` : "/";
    if (push) window.history.pushState(null, "", href);
    else window.history.replaceState(null, "", href);
  }

  function filter(field: "source" | "q", value: string) {
    // 连续切换栏目和输入关键词时，地址栏可能比上一轮渲染的筛选条件更新。
    const search = new URLSearchParams(window.location.search);
    search.delete("page");
    search.delete("notice");
    if (!value || (field === "source" && value === "all")) search.delete(field);
    else search.set(field, value);
    navigate(search);
  }

  function searchSignal() {
    const topic=topicOf(query);
    if (topic) void siteFetch("/api/agent/proactive",{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({action:"search",topic})}).catch(()=>console.warn("未能记录搜索主题"));
  }

  function open(item: Notice) {
    if (query) searchSignal();
    setOutgoing(undefined);
    const search = new URLSearchParams(state);
    search.set("notice", noticeKey(item));
    navigate(search, !selected);
  }

  function close() {
    const row = list.current?.querySelector<HTMLButtonElement>('[aria-expanded="true"]');
    if (window.matchMedia("(prefers-reduced-motion: no-preference)").matches) setOutgoing(selected);
    navigate(state);
    requestAnimationFrame(() => row?.focus({ preventScroll: true }));
  }

  function jump(n: number) {
    const search = new URLSearchParams(state);
    if (n > 1) search.set("page", String(n));
    else search.delete("page");
    if (selected) search.set("notice", noticeKey(notices[(n - 1) * pageSize]));
    navigate(search, true);
    list.current?.scrollTo({ top: 0 });
    document.getElementById("notice-board")?.scrollIntoView();
  }

  const selectedUrl = selected?.url;
  useEffect(() => {
    if (!selectedUrl) return;
    const panel = document.getElementById("notice-board")!;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    panel.scrollIntoView({ block: "start", behavior: reduced ? "instant" : "smooth" });
    panel.querySelector<HTMLElement>(".notice-preview")?.focus({ preventScroll: true });
    const feed = list.current!;
    const row = feed.querySelector('[aria-expanded="true"]')!;
    // 分栏收窄时标题会换行，只滚动列表，避免打断外层页面的平滑定位。
    const observer = new ResizeObserver(() => {
      if (!feed.clientHeight) return;
      const bounds = feed.getBoundingClientRect();
      const item = row.getBoundingClientRect();
      if (item.top < bounds.top) feed.scrollTop += item.top - bounds.top;
      else if (item.bottom > bounds.bottom) feed.scrollTop += item.bottom - bounds.bottom;
    });
    observer.observe(feed);
    return () => observer.disconnect();
  }, [selectedUrl]);

  return (
    <>
      <div className="notice-tools">
        <h2 className="section-title" id="notices">最新通知</h2>
        <div className="notice-sources">
          <select aria-label="通知来源" value={active} onChange={event => filter("source", event.target.value)}>
            <option value="all">全部来源</option>
            <option value="campus">{sources.campus.label}</option>
            <option value="courses">{sources.courses.label}</option>
            <optgroup label="软件学院">
              <option value="software">软件学院全部</option>
              {sourceIds.filter(isSoftware).map(id => <option key={id} value={id}>{sources[id].label}</option>)}
            </optgroup>
          </select>
          <ChevronDownIcon aria-hidden size={16} />
        </div>
        <Link href="/agent" className="notice-assistant">
          <ChatBubbleSmileIcon aria-hidden size={17} />问助手
        </Link>
        <label className="notice-search">
          <span className="sr-only">搜索通知</span>
          <Input type="search" clearable prefixIcon={<SearchIcon size={17} />} placeholder="搜索通知"
            value={query} onEnter={searchSignal} onChange={value => filter("q", String(value))} />
        </label>
      </div>
      {current.filter(feed => matchesSource(feed.source, active) && (feed.status !== "ok" || feed.partial)).map(feed => (
        <Alert key={feed.source} theme="warning" className="my-3" message={
          <>{sources[feed.source].label}{feed.partial ? "部分历史通知加载失败。" : feed.status === "stale" ? "更新失败，显示上次保存的通知。" : "暂时无法加载。"}
            <a href={sources[feed.source].url} target="_blank" rel="noopener noreferrer" className="ml-2 underline">查看原栏目</a>
          </>
        } />
      ))}
      {archive === null && <p role="alert" className="my-3 text-sm text-muted">历史通知暂时无法加载，当前仅显示最新通知。</p>}
      <div className={selected ? "notice-layout notice-split" : "notice-layout"} onKeyDown={e => {
        if (selected && e.key === "Escape") close();
      }}>
        <div className="notice-feed">
          <ul className="notice-list" ref={list}>
            {visible.map(item => (
              <li key={item.url}>
                <button type="button" className="notice-row" aria-expanded={item === selected} onClick={() => open(item)}>
                  <Tag theme={isSoftware(item.source) ? "default" : item.source === "campus" ? "primary" : "success"}
                    variant="light">{sourceLabel(item.source)}</Tag>
                  <span className="notice-title">{item.title}</span>
                  <time dateTime={item.date}>{item.date}</time>
                  <ChevronRightIcon size={16} aria-hidden />
                </button>
              </li>
            ))}
          </ul>
          {archive === undefined && (
            <div role="status" className="flex justify-center py-5"><Loading size="small" text="正在加载历史通知…" /></div>
          )}
          {archive !== undefined && !notices.length && current.some(feed => matchesSource(feed.source, active) && feed.notices.length > 0) && (
            <Empty className="py-12" description="没有匹配的通知" action={
              <Button theme="primary" variant="text" onClick={() => filter("q", "")}>清空搜索</Button>
            } />
          )}
          {archive !== undefined && <Pager page={page} pages={pages} onJump={jump} />}
        </div>
        {preview && (
          <div className="notice-pane" inert={!selected} onAnimationEnd={event => {
            if (event.target === event.currentTarget && !selected) setOutgoing(undefined);
          }}>
            <Preview key={preview.url} item={preview} query={state.size ? `?${state}` : ""} close={close} />
          </div>
        )}
      </div>
    </>
  );
}
