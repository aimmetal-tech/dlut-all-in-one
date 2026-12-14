"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Avatar } from "tdesign-react/lib";
import { ChevronRightIcon, LoginIcon, UserIcon } from "tdesign-icons-react";
import { accountChannel, initialAccount, refreshAccount } from "@/lib/auth/account";
import { siteFetch } from "@/lib/site/navigation";

const AccountContext = createContext({ ...initialAccount, webvpn: false });

export function AccountProvider({ children }: { children: ReactNode }) {
  const path = usePathname();
  const [account, setAccount] = useState(initialAccount);
  const [webvpn, setWebvpn] = useState(false);

  useEffect(() => {
    const changes = new BroadcastChannel(accountChannel);
    let request: AbortController | undefined;
    function sync(event?: Event) {
      request?.abort();
      if (document.hidden) return;
      request = new AbortController();
      const { signal } = request;
      void refreshAccount(signal, setAccount, siteFetch, path !== "/login" && !(event instanceof MessageEvent));
      // 校内外探测与账号刷新并行，探测临时失败时沿用当前线路。
      siteFetch("/api/network", { signal, cache: "no-store" })
        .then(response => response.ok ? response.json() : null)
        .then(result => { if (!signal.aborted && result) setWebvpn(result.webvpn); })
        .catch(() => undefined);
    }
    changes.onmessage = event => {
      // 后台标签也要立即撤下旧账号，不能等到重新可见再清空。
      setAccount(initialAccount);
      sync(event);
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("online", sync);
    return () => {
      request?.abort();
      changes.close();
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("online", sync);
    };
  }, [path]);

  return <AccountContext value={{ ...account, webvpn }}>{children}</AccountContext>;
}

export function useWebVpn() {
  return useContext(AccountContext).webvpn;
}

export function useSchoolStatus() {
  return useContext(AccountContext).status;
}

export function StudentIdentity() {
  const { profile, loading } = useContext(AccountContext);
  if (loading) return (
    <span role="status" aria-label="正在加载账号信息" className="inline-flex flex-col gap-2 motion-safe:animate-pulse">
      <span className="h-3.5 w-14 rounded bg-line" />
      <span className="h-3 w-20 rounded bg-line" />
    </span>
  );
  if (!profile) return <>大工账号管理</>;
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="truncate font-semibold" title={profile.name}>{profile.name}</span>
      <span className="text-xs leading-4 font-normal text-muted tabular-nums">
        <span className="sr-only">学号 </span>{profile.studentNumber}
      </span>
    </span>
  );
}

export default function Account({ compact = false, onSelect }: { compact?: boolean; onSelect?: () => void }) {
  const { status, loading } = useContext(AccountContext);
  const path = usePathname();
  const params = useSearchParams();
  const stage = status?.stage;
  const saved = stage === "saved";
  const pending = stage === "sms" || stage === "device";
  const label = !status || saved ? "大工账号管理" : pending ? "继续验证" :
    status.autoLogin === "paused" || stage === "expired" ? "重新登录大工" : "大工统一登录";
  const query = params.size ? `?${params}` : "";
  const href = path === "/" || path === "/login" ? "/login" + query : `/login?back=${encodeURIComponent(path + query)}`;
  return (
    <Link href={href} className="account-link" title={label} onClick={onSelect}
      aria-current={path === "/login" ? "page" : undefined} aria-label={compact ? label : undefined}>
      <span className="account-avatar" data-saved={saved}>
        <Avatar size="36px" icon={!status || saved ? <UserIcon size={20} /> : <LoginIcon size={19} />} />
      </span>
      {!compact && <>
        {(saved || loading) ? <StudentIdentity /> : <span className="font-medium text-brand">{label}</span>}
        <ChevronRightIcon aria-hidden size={16} className="ml-auto shrink-0 text-muted" />
      </>}
    </Link>
  );
}
