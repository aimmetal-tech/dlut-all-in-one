"use client";

import Image from "next/image";
import { useEffect, useState, type FormEvent } from "react";
import type { AuthAction, AuthStatus } from "@/lib/auth/types";

async function requestAuth(action?: AuthAction | "logout"): Promise<AuthStatus> {
  const post = action && action !== "logout";
  const response = await fetch("/api/auth", {
    method: post ? "POST" : action === "logout" ? "DELETE" : "GET",
    headers: post ? { "Content-Type": "application/json" } : undefined,
    body: post ? JSON.stringify(action) : undefined,
    cache: "no-store",
  });
  if (response.status === 403) throw new Error("请从本机工具箱进入登录页面。");
  return response.json();
}

function SmsFields({ resendAt, busy, send }: {
  resendAt: number;
  busy: boolean;
  send: (code: string) => void;
}) {
  const [code, setCode] = useState("");
  const [image, setImage] = useState(0);
  const [failed, setFailed] = useState(false);
  const [now, setNow] = useState(Date.now);
  const delay = Math.min(60, Math.max(0, Math.ceil((resendAt - now) / 1000)));
  useEffect(() => {
    if (resendAt <= Date.now()) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= resendAt) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [resendAt]);

  return (
    <>
      <div>
        <label className="text-sm font-medium" htmlFor="captcha">图形验证码</label>
        <div className="mt-2 flex items-center gap-3">
          <div className="field h-12 min-w-0 flex-1">
            <input id="captcha" value={code} onChange={e => setCode(e.target.value)} autoComplete="off" placeholder="输入图片中的字符" />
          </div>
          <button type="button" aria-label="刷新图形验证码" title="换一张" disabled={busy}
            className="flex h-12 w-28 items-center justify-center overflow-hidden rounded-lg border border-line text-sm text-brand"
            onClick={() => { setImage(image + 1); setFailed(false); setCode(""); }}>
            {failed ? "加载失败，重试" : (
              <Image src={`/api/auth/captcha?v=${image}`} alt="图形验证码" width={112} height={48}
                unoptimized loading="eager" onError={() => setFailed(true)} />
            )}
          </button>
        </div>
      </div>
      <div>
        <label className="text-sm font-medium" htmlFor="sms">短信验证码</label>
        <div className="field mt-2 h-12">
          <input id="sms" name="sms" autoComplete="one-time-code" inputMode="numeric" required placeholder="输入短信验证码" />
          <button type="button" className="shrink-0 text-sm font-medium text-brand" disabled={busy || !!delay || !code.trim()}
            onClick={() => { send(code); setCode(""); }}>
            {delay ? `${delay}s 后重发` : resendAt ? "重新发送" : "获取验证码"}
          </button>
        </div>
      </div>
    </>
  );
}

export default function LoginForm({ home }: { home: string }) {
  const [status, setStatus] = useState<AuthStatus>({ stage: "idle" });
  const [busy, setBusy] = useState(true);
  const [visible, setVisible] = useState(false);
  const { stage, error } = status;

  useEffect(() => {
    let ignore = false;
    async function initialize() {
      const initial = await requestAuth();
      if (ignore) return;
      if (initial.error || ["saved", "sms", "device"].includes(initial.stage)) return initial;
      const start = await requestAuth({ action: "start" });
      if (initial.stage === "expired" && start.stage === "credentials") {
        start.error = "上次会话已过期，请重新登录。";
      }
      return start;
    }
    initialize().then(result => {
      if (!ignore && result) setStatus(result);
    }).catch(() => {
      if (!ignore) setStatus({ stage: "idle", error: "无法连接本机登录服务。" });
    }).finally(() => {
      if (!ignore) setBusy(false);
    });
    return () => { ignore = true; };
  }, []);

  async function submit(action: AuthAction | "logout") {
    setBusy(true);
    try {
      const result = await requestAuth(action);
      if (!result.error && (result.stage === "saved" || action === "logout")) {
        window.location.replace(home);
        return;
      }
      setStatus(result);
    } catch {
      setStatus({ ...status, error: "请求失败，请检查本机服务。" });
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    if (stage === "credentials") {
      void submit({ action: "credentials", username: String(data.get("username")), password: String(data.get("password")) });
      form.querySelector<HTMLInputElement>('[name="password"]')!.value = "";
      setVisible(false);
    } else if (stage === "sms") {
      void submit({ action: "sms", code: String(data.get("sms")) });
      form.querySelector<HTMLInputElement>('[name="sms"]')!.value = "";
    } else if (stage === "device") {
      void submit({ action: "device", trust: data.has("trust") });
    } else {
      void submit({ action: "start" });
    }
  }

  const title = { idle: "统一登录", credentials: "统一登录", sms: "短信验证", device: "设备确认", saved: "会话已保存", expired: "会话已失效" }[stage];
  const action = { idle: "重新连接", credentials: "登录", sms: "验证", device: "确认登录", saved: "验证会话", expired: "重新登录" }[stage];
  return (
    <div className="w-full max-w-[438px] rounded-3xl border border-[#e2eafa] bg-white px-6 py-8 shadow-[0_18px_58px_rgba(34,77,154,0.08)] sm:p-10">
      <div className="mb-7 text-center">
        <svg viewBox="0 0 48 48" fill="none" aria-hidden="true" className="mx-auto mb-4 size-14">
          <rect width="48" height="48" rx="15" fill="#ebf3ff" />
          <path d="m24 8 14 5v10c0 8-6 14-14 18C16 37 10 31 10 23V13Z" fill="#578bfa"/>
          <path d="M24 8v33c8-4 14-10 14-18V13Z" fill="#215ddb"/>
          <path d="m18 24 4 4 8-9" stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
        <h1 className="text-2xl font-bold">{title}</h1>
        {stage === "credentials" && <p className="mt-2 text-sm text-muted">大连理工大学 · 会话仅保存在本机</p>}
        {stage === "saved" && <p className="mt-2 text-sm text-muted">退出将清除工具箱在本机保存的学校会话。</p>}
      </div>
      <form method="post" onSubmit={onSubmit} className="space-y-5" aria-busy={busy}>
        {stage === "credentials" && (
          <>
            <label className="block text-sm font-medium">
              学号 / 教工号
              <span className="field mt-2 h-12 text-base font-normal">
                <input name="username" autoComplete="username" required spellCheck={false} placeholder="请输入统一身份认证账号" />
              </span>
            </label>
            <div>
              <label className="block text-sm font-medium" htmlFor="password">密码</label>
              <div className="field mt-2 h-12">
                <input id="password" name="password" type={visible ? "text" : "password"} autoComplete="current-password" required placeholder="请输入密码" />
                <button type="button" aria-label={visible ? "隐藏密码" : "显示密码"} className="shrink-0 p-1" onClick={() => setVisible(!visible)}>
                  <svg aria-hidden="true" className="size-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round">
                    <path d="M2 12Q12-3 22 12 12 27 2 12Z" /><circle cx="12" cy="12" r="3" />
                    {!visible && <path d="m4 4 16 16" />}
                  </svg>
                </button>
              </div>
            </div>
          </>
        )}
        {stage === "sms" && <SmsFields resendAt={status.resendAt ?? 0} busy={busy} send={code => void submit({ action: "sendSMS", code })} />}
        {stage === "device" && (
          <label className="flex items-center gap-2.5">
            <input type="checkbox" name="trust" className="size-4 accent-brand" />信任此设备
          </label>
        )}
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <button type="submit" disabled={busy} className="button-primary mt-2 h-12 w-full text-base">
          {busy ? "正在连接…" : action}
        </button>
        {(stage === "saved" || stage === "sms" || stage === "device" || (stage === "idle" && error)) && (
          <button type="button" className="block w-full text-sm text-muted hover:text-brand" disabled={busy}
            onClick={() => void submit("logout")}>
            {stage === "saved" ? "退出登录" : stage === "idle" ? "清除本机会话" : "取消本次验证"}
          </button>
        )}
      </form>
    </div>
  );
}
