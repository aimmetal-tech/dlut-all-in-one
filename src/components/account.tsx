"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { Avatar, Button } from "tdesign-react/lib";
import { ChevronDownIcon, UserIcon } from "tdesign-icons-react";
import type { AuthStatus } from "@/lib/auth/types";

export default function Account() {
  const [stage, setStage] = useState<AuthStatus["stage"]>("idle");
  const path = usePathname();
  const params = useSearchParams();
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/auth", { signal: controller.signal, cache: "no-store" })
      .then(response => response.json())
      .then((status: AuthStatus) => setStage(status.stage))
      .catch(() => {
        if (!controller.signal.aborted) setStage("idle");
      });
    return () => controller.abort();
  }, []);

  const query = params.size ? `?${params}` : "";
  const href = path === "/" ? "/login" + query : `/login?back=${encodeURIComponent(path + query)}`;
  if (stage === "saved") {
    return (
      <Link href={href} className="account-link" aria-label="会话已保存" title="管理登录会话">
        <span className="account-avatar">
          <Avatar size="32px" icon={<UserIcon size={18} />} />
        </span>
        <span className="hidden sm:block">会话已保存</span>
        <ChevronDownIcon size={16} className="hidden text-muted sm:block" />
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
