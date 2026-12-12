"use client";

import { siteFetch } from "@/lib/site/navigation";
import Image from "next/image";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Button, Empty, Input, Radio, Select, Tooltip } from "tdesign-react/lib";
import {
  HeartFilledIcon, HeartIcon, SearchIcon, TimeIcon, TrendingUpIcon,
} from "tdesign-icons-react";
import { services } from "@/components/service-links";
import { useCampusUrl } from "@/components/webvpn-link";
import type { AffairsApp, AffairsApps } from "@/lib/campus/affairs-apps";
import { PageHeading, useCampusData } from "../shared";

function AppLink({ app }: { app: AffairsApp }) {
  const campusUrl = useCampusUrl();
  const [now, setNow] = useState(Date.now);
  const start = app.window && Date.parse(app.window.start);
  const end = app.window && Date.parse(app.window.end);
  const early = start !== null && now < start;
  const late = end !== null && now > end;
  const next = early ? start : end !== null && !late ? end + 1 : null;
  useEffect(() => {
    if (next === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(next - Date.now(), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [next, now]);

  const href = early || late || !app.url ? undefined : campusUrl(app.url);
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
              <TimeIcon size={13} aria-hidden="true" />{early ? "未开始" : late ? "已结束" : "限时"}
            </button>
          </Tooltip>
        )}
        {!app.url && <span>暂无入口</span>}
      </div>
    </div>
  );
}

export default function AppCatalog() {
  const { data, state, updating, refreshButton, replaceData } = useCampusData<AffairsApps>();
  const [scope, setScope] = useState<"all" | "favorites">("all");
  const [category, setCategory] = useState("");
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState<string>();
  const [error, setError] = useState<{ id: string; message: string }>();

  async function toggle({ id, favorite }: AffairsApp) {
    if (saving || updating) return;
    setSaving(id);
    setError(undefined);
    try {
      const response = await siteFetch("/api/campus/affairs-apps", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, favorite: !favorite }),
      });
      const result = await response.json();
      if (response.ok) replaceData(result);
      else setError({ id, message: result.error });
    } catch {
      setError({ id, message: "收藏状态未知，请刷新应用。" });
    } finally {
      setSaving(undefined);
    }
  }

  const groups = data?.groups ?? [];
  const apps = groups.flatMap(group => group.apps);
  const favorites = apps.filter(app => app.favorite);
  const categories = [{ value: "", label: "全部分类" }, ...groups.map(group => ({ value: group.id, label: group.name }))];
  const search = query.trim().toLowerCase();
  const visible = groups.filter(group => !category || group.id === category).map(group => ({
    ...group,
    apps: group.apps.filter(app => (scope === "all" || app.favorite) && app.name.toLowerCase().includes(search)),
  })).filter(group => group.apps.length);

  return (
    <>
      <PageHeading title={services.affairsApps.name}>
        {refreshButton && <span className="flex" inert={!!saving} onClick={() => setError(undefined)}>{refreshButton}</span>}
        <Link href={services.affairs.url} className="hover:underline">{services.affairs.name}</Link>
      </PageHeading>
      {state}
      {data && (
        <div className="surface campus-results @container p-4 sm:p-6" aria-busy={updating} inert={updating}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Radio.Group<typeof scope> theme="button" variant="default-filled" value={scope} onChange={setScope}
              aria-label="应用范围" options={[
                { value: "all", label: `全部应用 (${apps.length})` },
                { value: "favorites", label: `我的收藏 (${favorites.length})` },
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
                        <Image src={app.icon.startsWith("/") ? app.icon : `/api/campus/affairs-icon?id=${encodeURIComponent(app.id)}`}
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
