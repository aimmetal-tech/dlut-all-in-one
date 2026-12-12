"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { Avatar, Button } from "tdesign-react/lib";
import { ChevronDownIcon, UserIcon } from "tdesign-icons-react";
import type { AuthStatus } from "@/lib/auth/types";
import type { StudentProfile } from "@/lib/campus/types";

// 其他标签页可能退出或换号，回到页面时按当前会话重新读取。
function useAccountData<T>(url: string) {
  const [data, setData] = useState<T | null>(null);
  useEffect(() => {
    let request: AbortController | undefined;
    function sync() {
      request?.abort();
      if (document.hidden) {
        setData(null);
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
    return () => {
      request?.abort();
      document.removeEventListener("visibilitychange", sync);
    };
  }, [url]);
  return data;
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
  const stage = useAccountData<AuthStatus>("/api/auth")?.stage;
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
