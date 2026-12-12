"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Avatar, Button } from "tdesign-react/lib";
import { ChevronDownIcon, UserIcon } from "tdesign-icons-react";
import type { AuthStatus } from "@/lib/auth/types";
import type { StudentProfile } from "@/lib/campus/types";

// 切回标签或恢复网络时重查账号，进入另一页面时也同步校内外线路。
function useAccountData<T>(url: string, path?: string) {
  const [data, setData] = useState<T | null>(null);
  useEffect(() => {
    let request: AbortController | undefined;
    function sync() {
      request?.abort();
      if (document.hidden) {
        // 隐藏时清空身份信息，保留线路以免后台的学工图标回切直连。
        if (url === "/api/campus/profile") setData(null);
        return;
      }
      request = new AbortController();
      const { signal } = request;
      fetch(url, { signal, cache: "no-store" })
        .then(response => response.ok ? response.json() : null)
        .then(value => { if (!signal.aborted) setData(value); })
        .catch(() => { if (!signal.aborted) setData(null); });
    }
    sync();
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("online", sync);
    return () => {
      request?.abort();
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("online", sync);
    };
  }, [url, path]);
  return data;
}

const AccountContext = createContext<AuthStatus | null>(null);

export function AccountProvider({ children }: { children: ReactNode }) {
  const status = useAccountData<AuthStatus>("/api/auth", usePathname());
  return <AccountContext value={status}>{children}</AccountContext>;
}

export function useWebVpn() {
  return useContext(AccountContext)?.webvpn === true;
}

export function StudentIdentity() {
  const profile = useAccountData<StudentProfile>("/api/campus/profile");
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

export default function Account() {
  const stage = useContext(AccountContext)?.stage;
  const path = usePathname();
  const params = useSearchParams();
  const query = params.size ? `?${params}` : "";
  const href = path === "/" ? "/login" + query : `/login?back=${encodeURIComponent(path + query)}`;
  if (stage === "saved") {
    return (
      <Link href={href} className="account-link" title="管理登录会话">
        <span className="account-avatar">
          <Avatar size="32px" icon={<UserIcon size={18} />} />
        </span>
        <StudentIdentity />
        <ChevronDownIcon size={16} className="text-muted" />
      </Link>
    );
  }
  const pending = stage === "sms" || stage === "device";
  return (
    <Button className="account-signin" href={href} theme="primary">
      {pending ? "继续验证" : stage === "expired" ? "重新登录" : "统一登录"}
    </Button>
  );
}
