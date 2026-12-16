"use client";

import Image from "next/image";
import Link from "next/link";
import { useState } from "react";
import { Button, Empty, Input, Radio, Select, Tooltip } from "tdesign-react/lib";
import {
  HeartFilledIcon, HeartIcon, SearchIcon, TimeIcon, TrendingUpIcon,
} from "tdesign-icons-react";
import { services } from "@/components/service-links";
import { useCampusUrl } from "@/components/webvpn-link";
import type { AffairsApp } from "@/lib/campus/affairs-apps";
import { filterApps } from "@/lib/campus/app-catalog";
import { CampusState, PageHeading, RefreshButton } from "../shared";
import { useAppAccess, useAppCatalog } from "./use-app-catalog";

function AppLink({ app }: { app: AffairsApp }) {
  const campusUrl = useCampusUrl();
  const { state, url } = useAppAccess(app);
  const href = url ? campusUrl(url) : undefined;
  const period = app.window && [app.window.start, app.window.end].map(date => date.slice(0, 19).replace("T", " ")).join(" 至 ");
  return (
    <div className="min-w-0 flex-1">
      <a href={href} target="_blank" rel="noopener noreferrer" aria-disabled={!href}
        className={`block text-sm font-medium leading-5 wrap-anywhere ${href
          ? "after:absolute after:inset-0 after:rounded-xl hover:text-brand focus-visible:text-brand"
          : "text-muted"}`}>
        {app.name}
      </a>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted tabular-nums">
        <span className="inline-flex items-center gap-1">
          <TrendingUpIcon size={14} aria-hidden="true" /><span className="sr-only">热度</span>{app.hot}
        </span>
        {period && (
          <Tooltip trigger="click" content={`北京时间 ${period}`}>
            <button type="button" aria-label={`${app.name} 开放时段 北京时间 ${period}`}
              className="relative inline-flex items-center gap-0.5 rounded bg-[#fff3e3] px-1.5 py-0.5 text-[#a45100] dark:bg-amber-400/15 dark:text-amber-300">
              <TimeIcon size={13} aria-hidden="true" />{state === "early" ? "未开始" : state === "late" ? "已结束" : "限时"}
            </button>
          </Tooltip>
        )}
        {!app.url && <span>暂无入口</span>}
      </div>
    </div>
  );
}

export default function AppCatalog() {
  const { data, state, updating, refresh, saving, error, toggle } = useAppCatalog();
  const [scope, setScope] = useState<"all" | "favorites">("all");
  const [category, setCategory] = useState("");
  const [query, setQuery] = useState("");
  const groups = data?.groups ?? [];
  const { total, favorites, visible } = filterApps(groups, scope, category, query);
  const categories = [{ value: "", label: "全部分类" }, ...groups.map(group => ({ value: group.id, label: group.name }))];
  const search = query.trim();

  return (
    <>
      <PageHeading title={services.affairsApps.name}>
        {data && <RefreshButton updating={updating} onClick={refresh} disabled={!!saving} />}
        <Link href={services.affairs.url} className="hover:underline">{services.affairs.name}</Link>
      </PageHeading>
      <CampusState state={state} />
      {data && (
        <div className="surface campus-results @container p-4 sm:p-6" aria-busy={updating} inert={updating}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Radio.Group<typeof scope> theme="button" variant="default-filled" value={scope} onChange={setScope}
              aria-label="应用范围" options={[
                { value: "all", label: `全部应用 (${total})` },
                { value: "favorites", label: `我的收藏 (${favorites})` },
              ]} />
            <div className="flex min-w-0 gap-2 max-sm:w-full">
              <label className="w-30 shrink-0 sm:hidden">
                <span className="sr-only">应用分类</span>
                <Select options={categories} value={category} placeholder="全部分类" onChange={value => setCategory(String(value))} />
              </label>
              <label className="min-w-0 flex-1 sm:w-64">
                <span className="sr-only">搜索应用</span>
                <Input type="search" clearable prefixIcon={<SearchIcon aria-hidden="true" />} placeholder="搜索应用"
                  value={query} onChange={setQuery} />
              </label>
            </div>
          </div>
          <div role="group" aria-label="应用分类" className="mt-4 grid grid-cols-7 gap-1 max-sm:hidden @min-[67rem]:flex @min-[67rem]:flex-wrap">
            {categories.map(({ value, label }) => (
              <button key={value} type="button" aria-pressed={category === value} onClick={() => setCategory(value)}
                className="rounded-md py-1.5 text-sm text-secondary hover:bg-subtle aria-pressed:bg-accent-soft aria-pressed:font-medium aria-pressed:text-brand @min-[67rem]:px-2">
                {label}
              </button>
            ))}
          </div>
          <div className="mt-4 space-y-6 border-t border-line pt-5">
            {visible.map(group => (
              <section key={group.id} aria-label={group.name}>
                <h2 className="mb-3 flex items-center gap-2 font-semibold">
                  {group.name}<span className="text-sm font-normal text-muted">{group.apps.length}</span>
                </h2>
                <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,16rem),1fr))] gap-3">
                  {group.apps.map(app => (
                    <li key={app.id} className="relative rounded-xl border border-line p-3 transition-colors has-[a:hover]:border-brand/40 sm:py-4">
                      <div className="flex items-center gap-2.5">
                        <Image src={app.icon.startsWith("/") ? app.icon : `/api/v1/campus/affairs-apps/${encodeURIComponent(app.id)}/icon`}
                          alt="" width={40} height={40} unoptimized referrerPolicy="no-referrer"
                          className="size-10 shrink-0 rounded-[10px] object-contain"
                          onError={event => {
                            const image = event.currentTarget;
                            if (image.getAttribute("src") !== "/affairs-icons/default.png") image.src = "/affairs-icons/default.png";
                          }} />
                        <AppLink app={app} />
                        <Button tag="button" theme="default" variant="text" shape="square" className="relative shrink-0"
                          title={app.favorite ? "取消收藏" : "收藏"} aria-pressed={app.favorite}
                          aria-label={`${app.favorite ? "取消收藏" : "收藏"} · ${app.name}`}
                          icon={app.favorite ? <HeartFilledIcon size={19} className="text-[#d53c65] dark:text-rose-400" /> : <HeartIcon size={19} className="text-muted" />}
                          disabled={!!saving} loading={saving === app.id} onClick={() => void toggle(app)} />
                      </div>
                      {error && error.id === app.id && <p role="alert" className="mt-2 text-sm text-danger">{error.message}</p>}
                    </li>
                  ))}
                </ul>
              </section>
            ))}
            {!visible.length && (
              <Empty className="py-12" description={search ? "没有匹配的应用" : scope === "favorites" ? "暂无收藏的应用" : "暂无应用"}
                action={search ? <Button theme="primary" variant="text" onClick={() => setQuery("")}>清空搜索</Button> : undefined} />
            )}
          </div>
        </div>
      )}
    </>
  );
}
