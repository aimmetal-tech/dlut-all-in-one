"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Button } from "tdesign-react/lib";
import type { SiteUser } from "@/lib/site/store";
import { notifySiteChange, siteChannel, siteFetch } from "@/lib/site/navigation";

const SiteContext = createContext<SiteUser | null>(null);

export function SiteSession({ user, children }: { user: SiteUser; children: ReactNode }) {
  useEffect(() => {
    const channel = siteChannel();
    const changed = () => window.location.replace("/sign-in");
    channel.addEventListener("message", changed);
    function restore(event: PageTransitionEvent) {
      if (event.persisted) window.location.reload();
    }
    window.addEventListener("pageshow", restore);
    return () => {
      channel.removeEventListener("message", changed);
      window.removeEventListener("pageshow", restore);
    };
  }, []);
  return <SiteContext value={user}>{children}</SiteContext>;
}

export function useSiteUser() {
  const user = useContext(SiteContext);
  if (!user) throw new Error("缺少工具箱登录状态");
  return user;
}

export function SiteLogout() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function logout() {
    setBusy(true);
    try {
      const response = await siteFetch("/api/site/session", { method: "DELETE" });
      if (!response.ok) throw new Error();
      notifySiteChange();
      window.location.replace("/sign-in");
    } catch {
      setError(true);
      setBusy(false);
    }
  }
  return (
    <div>
      <Button tag="button" variant="outline" theme="default" disabled={busy} loading={busy} onClick={logout}>
        退出工具箱
      </Button>
      {error && <p role="alert" className="mt-1 text-sm text-danger">退出失败，请重试</p>}
    </div>
  );
}
