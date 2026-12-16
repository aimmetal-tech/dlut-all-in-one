"use client";

import { useEffect, useRef, useState } from "react";
import { accountChannel } from "@/lib/auth/account";
import { initialAction, loginAction, requestAuth } from "@/lib/auth/client";
import type { AuthAction, AuthStatus } from "@/lib/auth/types";

export function useAuthFlow(home: string) {
  const [status, setStatus] = useState<AuthStatus>({ stage: "idle" });
  const [busy, setBusy] = useState(true);
  const [formKey, setFormKey] = useState(0);
  const changes = useRef<BroadcastChannel | null>(null);
  const { stage } = status;
  const captcha = stage === "credentials" && !!status.captcha;

  useEffect(() => {
    const channel = new BroadcastChannel(accountChannel);
    changes.current = channel;
    let revision = 0;
    async function initialize(start: boolean) {
      const current = ++revision;
      try {
        const initial = await requestAuth();
        if (current !== revision) return;
        const action = start && initialAction(initial);
        if (!action) {
          setStatus(initial);
          return;
        }
        const next = await requestAuth(action);
        if (current !== revision) return;
        if (next.stage === "saved") channel.postMessage(null);
        if (initial.stage === "expired" && next.stage === "credentials") {
          next.error = "上次会话已过期，请重新登录。";
        }
        setStatus(next);
      } catch {
        if (current === revision) setStatus({ stage: "idle", error: "无法连接工具箱，请稍后重试。" });
      } finally {
        if (current === revision) setBusy(false);
      }
    }
    channel.onmessage = () => {
      setFormKey(key => key + 1);
      setBusy(true);
      void initialize(false);
    };
    void initialize(true);
    return () => {
      revision++;
      channel.close();
      changes.current = null;
    };
  }, []);

  function clearError() {
    if (status.error) setStatus({ ...status, error: undefined });
  }

  async function submit(action: AuthAction | "logout") {
    setBusy(true);
    clearError();
    try {
      const result = await requestAuth(action);
      const done = !result.error && (result.stage === "saved" || action === "logout" || action.action === "cancel");
      if (done || (stage === "saved" && result.stage !== "saved")) {
        changes.current?.postMessage(null);
      }
      if (done) {
        if (action === "logout" && status.relogin) window.location.reload();
        else window.location.replace(home);
        return;
      }
      setStatus(result);
    } catch {
      setStatus({ ...status, error: "无法连接工具箱，请稍后重试。" });
    } finally {
      setBusy(false);
    }
  }

  return {
    status, busy, formKey, clearError,
    signIn: (data: FormData) => submit(loginAction(stage, data, captcha)),
    sendSms: (code: string) => submit({ action: "sendSMS", code }),
    cancelOrLogout: () => submit(captcha || stage === "sms" || stage === "device" ? { action: "cancel" } : "logout"),
  };
}
