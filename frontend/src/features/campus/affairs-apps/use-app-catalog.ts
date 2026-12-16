"use client";

import { useEffect, useState } from "react";
import type { AffairsApp, AffairsApps } from "@/lib/campus/affairs-apps";
import { appAccess } from "@/lib/campus/app-catalog";
import { toggleFavorite } from "@/lib/campus/client";
import { useCampusData } from "../use-campus-data";

export function useAppAccess(app: AffairsApp) {
  const [now, setNow] = useState(Date.now);
  const access = appAccess(app, now);
  const { next } = access;
  useEffect(() => {
    if (next === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(next - Date.now(), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [next, now]);

  return access;
}

export function useAppCatalog() {
  const { data, state, updating, refresh, replaceData } = useCampusData<AffairsApps>();
  const [saving, setSaving] = useState<string>();
  const [error, setError] = useState<{ id: string; message: string }>();

  async function toggle(app: AffairsApp) {
    if (saving || updating) return;
    setSaving(app.id);
    setError(undefined);
    try {
      const result = await toggleFavorite(app);
      if ("error" in result) setError({ id: app.id, message: result.error });
      else replaceData(result);
    } catch {
      setError({ id: app.id, message: "收藏状态未知，请刷新应用。" });
    } finally {
      setSaving(undefined);
    }
  }

  return {
    data, state, updating, saving, error, toggle,
    refresh: () => {
      setError(undefined);
      refresh();
    },
  };
}
