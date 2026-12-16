"use client";

import { authRequired } from "@/api/response";
import type { useCampusData } from "./use-campus-data";
import { usePathname, useSearchParams } from "next/navigation";
import type { ReactNode } from "react";
import { Button, Loading } from "tdesign-react/lib";
import { ChevronLeftIcon, ChevronRightIcon, RefreshIcon } from "tdesign-icons-react";
import { campusOriginals } from "@/components/service-links";
import { useCampusUrl, WebVpnActions } from "@/components/webvpn-link";

export function PageHeading({ title, children }: { title: string; children?: ReactNode }) {
  const campusUrl = useCampusUrl();
  const original = campusUrl(campusOriginals[usePathname()]);
  return (
    <div className="mb-5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 max-sm:mb-3">
      <h1 className="section-title">{title}</h1>
      <div className="flex flex-wrap items-center gap-4 text-sm text-brand max-sm:gap-3">
        {children}
        <a href={original} className="hover:underline" target="_blank" rel="noopener noreferrer">查看原站 ↗</a>
      </div>
    </div>
  );
}

export function RefreshButton({ updating, onClick, disabled }: {
  updating: boolean; onClick: () => void; disabled?: boolean;
}) {
  return (
    <Button tag="button" aria-label="刷新数据" title="从学校重新获取数据" disabled={updating || disabled}
      theme="default" variant="outline" shape="square" onClick={onClick}
      icon={<RefreshIcon size={16} className={updating ? "motion-safe:animate-spin" : ""} />} />
  );
}

export function CampusState({ state }: { state: ReturnType<typeof useCampusData>["state"] }) {
  if (!state) return null;
  if (state === "loading") return (
    <div role="status" className="surface flex items-center justify-center py-20">
      <Loading size="small" text="正在读取学校数据…" />
    </div>
  );
  const { error, status, url, hasQuery } = state;
  const needsLogin = authRequired(state.errcode ?? 0);
  const showVpn = !status || status === 502 || status === 504;
  return (
    <div className="surface px-5 py-16 text-center">
      <p role="alert" className="font-medium">{error}</p>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-4">
        {needsLogin && <Button href={`/login?back=${encodeURIComponent(url)}`} theme="primary">统一登录</Button>}
        {showVpn && <WebVpnActions />}
        {!needsLogin && hasQuery && <Button theme="default" variant="outline" onClick={() => updateQuery(new URLSearchParams())}>清空筛选</Button>}
        <Button theme="primary" variant="text" onClick={() => window.location.reload()}>重新加载</Button>
      </div>
    </div>
  );
}

export function updateQuery(params: URLSearchParams) {
  const query = params.size ? `?${params}` : "";
  window.history.pushState(null, "", location.pathname + query);
}

export function Pager({ page, pages, onJump }: { page: number; pages: number; onJump?: (n: number) => void }) {
  const params = useSearchParams();
  if (pages < 2) return null;
  function jump(n: number) {
    if (onJump) return onJump(n);
    const query = new URLSearchParams(params);
    if (n === 1) query.delete("page");
    else query.set("page", String(n));
    updateQuery(query);
    window.scrollTo({ top: 0 });
  }
  return (
    <nav aria-label="分页" className="mt-6 flex flex-wrap items-center justify-center gap-3 text-sm">
      <Button tag="button" theme="default" variant="outline" disabled={page <= 1} onClick={() => jump(page - 1)}>
        <span className="flex items-center"><ChevronLeftIcon size={15} aria-hidden />上一页</span>
      </Button>
      <form key={page} className="flex items-center gap-2 text-muted" onSubmit={e => {
        e.preventDefault();
        jump(Number(new FormData(e.currentTarget).get("page")));
      }}>
        <input name="page" aria-label="跳至页码" type="number" min="1" max={pages} required
          className="h-8 w-14 rounded-md border border-control bg-surface text-center text-ink focus:outline-brand" defaultValue={page} />
        / {pages}
      </form>
      <Button tag="button" theme="default" variant="outline" disabled={page >= pages} onClick={() => jump(page + 1)}>
        <span className="flex items-center">下一页<ChevronRightIcon size={15} aria-hidden /></span>
      </Button>
    </nav>
  );
}
