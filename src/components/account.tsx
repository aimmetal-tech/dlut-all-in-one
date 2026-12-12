"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import type { AuthStatus } from "@/lib/auth/types";

export default function Account() {
  const [stage, setStage] = useState<AuthStatus["stage"]>("idle");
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
  const saved = stage === "saved";
  const pending = stage === "sms" || stage === "device";
  return (
    <Link href={params.size ? `/login?${params}` : "/login"}
      className="button-primary shrink-0 max-sm:gap-1.5 max-sm:px-3 max-sm:py-2 max-sm:text-[13px]">
      <svg aria-hidden="true" className="size-[17px] max-[360px]:hidden" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        {saved ? <path d="m4 12 5 5L20 6"/> : <><circle cx="12" cy="7.5" r="4" /><path d="M4 21v-2a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v2"/></>}
      </svg>
      {saved ? "会话已保存" : pending ? "继续验证" : stage === "expired" ? "重新登录" : "统一登录"}
    </Link>
  );
}
