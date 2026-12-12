"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import WebVpnLink from "@/components/webvpn-link";

const tabs = [
  ["/courses", "全校开课查询"],
  ["/program", "培养方案完成情况"],
  ["/affairs", "智慧学工"],
];

export function CampusTabs() {
  const path = usePathname();
  return (
    <nav aria-label="校内服务" className="flex gap-4 border-b border-line text-[13px] font-semibold text-muted sm:gap-9 sm:text-base">
      {tabs.map(([url, label]) => (
        <Link key={url} href={url} aria-current={url === path ? "page" : undefined}
          className="-mb-px border-b-[3px] border-transparent py-3 hover:text-brand aria-[current=page]:border-brand aria-[current=page]:text-brand">
          {label}
        </Link>
      ))}
    </nav>
  );
}

export function PageHeading({ title, original, children }: { title: string; original: string; children?: ReactNode }) {
  return (
    <div className="mt-7 mb-5 flex flex-wrap items-center justify-between gap-3">
      <h1 className="section-title">{title}</h1>
      <div className="flex items-center gap-4 text-sm text-brand">
        {children}
        <a href={original} className="hover:underline" target="_blank" rel="noopener noreferrer">查看原站 ↗</a>
      </div>
    </div>
  );
}

type Result<T> = { url: string; data?: T; error?: string; status?: number };

export function useCampusData<T>() {
  const path = usePathname();
  const params = useSearchParams();
  const url = path + (params.size ? `?${params}` : "");
  const [result, setResult] = useState<Result<T>>();
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const res = await fetch(`/api/campus${url}`, { cache: "no-store", signal: controller.signal });
      const payload = await res.json();
      if (!controller.signal.aborted) {
        setResult(res.ok ? { url, data: payload } : { url, error: payload.error, status: res.status });
      }
    }
    queueMicrotask(() => {
      if (!controller.signal.aborted) void load().catch(() => {
        if (!controller.signal.aborted) setResult({ url, error: "连接工具箱失败，请重新加载。" });
      });
    });
    return () => controller.abort();
  }, [url]);

  const current = result?.url === url ? result : undefined;
  const showVpn = current?.status === 502 || current?.status === 504;
  const state = current?.error ? (
    <div className="my-9 rounded-2xl bg-[#f5f8ff] px-5 py-12 text-center">
      <p role="alert" className="font-medium">{current.error}</p>
      {showVpn && (
        <p className="mt-2 text-sm text-muted">
          {path === "/affairs"
            ? "校外可从 WebVPN 的「校内资源快速通道」进入智慧学工。"
            : "校外可从 WebVPN 的「校园门户」进入教务系统。"}
        </p>
      )}
      <div className="mt-5 flex flex-wrap items-center justify-center gap-4">
        {current.status === 401 && <Link href={`/login?back=${encodeURIComponent(url)}`} className="button-primary">统一登录</Link>}
        {showVpn && <WebVpnLink action />}
        {current.status !== 401 && params.size > 0 && <button className="secondary" onClick={() => updateQuery(new URLSearchParams())}>清空筛选</button>}
        <button className="text-sm font-semibold text-brand" onClick={() => window.location.reload()}>重新加载</button>
      </div>
    </div>
  ) : !current ? (
    <div role="status" className="flex items-center justify-center gap-3 py-20 text-sm text-muted">
      <span className="size-5 animate-spin rounded-full border-2 border-blue-100 border-t-brand" />
      正在读取学校数据…
    </div>
  ) : null;
  return { data: current?.data, params, state };
}

export function updateQuery(params: URLSearchParams) {
  const query = params.size ? `?${params}` : "";
  window.history.pushState(null, "", location.pathname + query);
}

export function Pager({ page, pages }: { page: number; pages: number }) {
  const params = useSearchParams();
  if (pages < 2) return null;
  function jump(n: number) {
    const query = new URLSearchParams(params);
    if (n === 1) query.delete("page");
    else query.set("page", String(n));
    updateQuery(query);
    window.scrollTo({ top: 0 });
  }
  return (
    <div className="mt-6 flex flex-wrap items-center justify-center gap-4 text-sm">
      <button className="secondary" disabled={page <= 1} onClick={() => jump(page - 1)}>上一页</button>
      <form className="flex items-center gap-2 text-muted" onSubmit={e => {
        e.preventDefault();
        jump(Number(new FormData(e.currentTarget).get("page")));
      }}>
        <input name="page" aria-label="跳至页码" type="number" min="1" max={pages} required
          className="h-9 w-16 rounded-lg border border-line text-center text-ink" defaultValue={page} />
        / {pages}
      </form>
      <button className="secondary" disabled={page >= pages} onClick={() => jump(page + 1)}>下一页</button>
    </div>
  );
}
