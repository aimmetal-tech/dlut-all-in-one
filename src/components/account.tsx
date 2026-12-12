"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Avatar } from "tdesign-react/lib";
import { ChevronRightIcon, LoginIcon, UserIcon } from "tdesign-icons-react";
import type { AuthStatus } from "@/lib/auth/types";
import type { StudentProfile } from "@/lib/campus/types";

// 切回标签或恢复网络时重查账号，进入另一页面时也同步校内外线路。
function useAccountData<T>(url: string | null, path?: string) {
  const [data, setData] = useState<T | null>(null);
  useEffect(() => {
    if (!url) return;
    let request: AbortController | undefined;
    const sync = () => {
      request?.abort();
      if (document.hidden) {
        // 隐藏时清空身份信息，保留当前访问线路。
        if (url === "/api/campus/profile") setData(null);
        return;
      }
      request = new AbortController();
      const { signal } = request;
      fetch(url, { signal, cache: "no-store" })
        .then(response => response.ok ? response.json() : null)
        .then(value => { if (!signal.aborted) setData(value); })
        .catch(() => { if (!signal.aborted) setData(null); });
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("online", sync);
    return () => {
      request?.abort();
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("online", sync);
    };
  }, [url, path]);
  return url ? data : null;
}

const AccountContext = createContext<{ status: AuthStatus | null; profile: StudentProfile | null }>({
  status: null, profile: null,
});

export function AccountProvider({ children }: { children: ReactNode }) {
  const status = useAccountData<AuthStatus>("/api/auth", usePathname());
  const profile = useAccountData<StudentProfile>(status?.stage === "saved" ? "/api/campus/profile" : null);
  return <AccountContext value={{ status, profile }}>{children}</AccountContext>;
}

export function useWebVpn() {
  return useContext(AccountContext).status?.webvpn === true;
}

export function StudentIdentity() {
  const { profile } = useContext(AccountContext);
  if (!profile) return <>账号管理</>;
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
  const { status } = useContext(AccountContext);
  const path = usePathname();
  const params = useSearchParams();
  const stage = status?.stage;
  const saved = stage === "saved";
  const pending = stage === "sms" || stage === "device";
  const label = !status || saved ? "账号管理" : pending ? "继续验证" : stage === "expired" ? "重新登录" : "统一登录";
  const query = params.size ? `?${params}` : "";
  const href = path === "/" || path === "/login" ? "/login" + query : `/login?back=${encodeURIComponent(path + query)}`;
  return (
    <Link href={href} className="account-link" title={label} onClick={onSelect}
      aria-current={path === "/login" ? "page" : undefined} aria-label={compact ? label : undefined}>
      <span className="account-avatar" data-saved={saved}>
        <Avatar size="36px" icon={!status || saved ? <UserIcon size={20} /> : <LoginIcon size={19} />} />
      </span>
      {!compact && <>
        {saved ? <StudentIdentity /> : <span className="font-medium text-brand">{label}</span>}
        <ChevronRightIcon aria-hidden size={16} className="ml-auto shrink-0 text-muted" />
      </>}
    </Link>
  );
}
