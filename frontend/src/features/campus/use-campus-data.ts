"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { loadCampus } from "@/lib/campus/client";

type Result<T> = { url: string; revision: number; data?: T; error?: string; status?: number; errcode?:number };

export function useCampusData<T>() {
  const path = usePathname();
  const params = useSearchParams();
  const url = path + (params.size ? `?${params}` : "");
  const [result, setResult] = useState<Result<T>>();
  const [revision, setRevision] = useState(0);
  const sentRevision = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const refresh = sentRevision.current !== revision;
      sentRevision.current = revision;
      const payload = await loadCampus<T>(url, refresh, controller.signal);
      if (!controller.signal.aborted) setResult({ url, revision, ...payload });
    }
    queueMicrotask(() => {
      if (!controller.signal.aborted) void load().catch(() => {
        if (!controller.signal.aborted) setResult({ url, revision, error: "连接工具箱失败，请重新加载。" });
      });
    });
    return () => controller.abort();
  }, [url, revision]);

  const current = result?.url === url && result.revision === revision ? result : undefined;
  const updating = !current && !!result?.data;
  const state = current?.error
    ? { error: current.error, status: current.status, errcode:current.errcode, url, hasQuery: params.size > 0 }
    : !current && !updating ? "loading" as const : null;
  // 翻页时沿用上一屏的参数和内容，等新结果到达后一起替换。
  const shownParams = updating ? new URLSearchParams(result.url.split("?")[1]) : params;
  function replaceData(data: T) {
    setResult(previous => previous === current ? { url, revision, data } : previous);
  }
  return { data: result?.data, params: shownParams, state, updating, refresh: () => setRevision(n => n + 1), replaceData };
}
