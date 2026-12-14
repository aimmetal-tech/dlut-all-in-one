"use client";

import { siteFetch } from "@/lib/site/navigation";
import Image from "next/image";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, Checkbox, Dialog, Input, Tooltip, type InputRef } from "tdesign-react/lib";
import { BrowseIcon, BrowseOffIcon, InfoCircleIcon, LockOnIcon, UserIcon } from "tdesign-icons-react";
import type { AuthAction, AuthStatus } from "@/lib/auth/types";
import { accountChannel } from "@/lib/auth/account";
import { StudentIdentity } from "@/components/account";

const rememberDialog = {
  role: "alertdialog",
  "aria-modal": true,
  "aria-labelledby": "remember-title",
  "aria-describedby": "remember-detail",
};

async function requestAuth(action?: AuthAction | "logout"): Promise<AuthStatus> {
  const post = action && action !== "logout";
  const response = await siteFetch("/api/auth", {
    method: post ? "POST" : action === "logout" ? "DELETE" : "GET",
    headers: post ? { "Content-Type": "application/json" } : undefined,
    body: post ? JSON.stringify(action) : undefined,
    cache: "no-store",
  });
  if (response.status === 403) throw new Error("请从本机工具箱进入登录页面。");
  return response.json();
}

// TDesign 将额外属性传给外层容器，标签关联和原生校验需要设置在输入框上。
function nativeField(id: "username" | "password" | "captcha" | "sms") {
  return (ref: InputRef | null) => {
    if (!ref) return;
    const input = ref.inputElement;
    input.id = id;
    input.required = id !== "captcha";
    if (id === "sms") input.inputMode = "numeric";
    if (id === "username") input.spellcheck = false;
  };
}

function SmsFields({ resendAt, busy, send, sms, setSms }: {
  resendAt: number;
  busy: boolean;
  send: (code: string) => void;
  sms: string;
  setSms: (value: string) => void;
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
        <label className="mb-2 block text-sm font-medium" htmlFor="captcha">图形验证码</label>
        <div className="flex items-center gap-3">
          <Input ref={nativeField("captcha")} className="min-w-0 flex-1" size="large"
            value={code} onChange={setCode} autocomplete="off" disabled={busy} placeholder="输入图形验证码" />
          <button type="button" aria-label="刷新图形验证码" title="换一张" disabled={busy}
            className="flex h-10 w-24 shrink-0 items-center justify-center overflow-hidden rounded-md border border-line text-sm text-brand"
            onClick={() => { setImage(image + 1); setFailed(false); setCode(""); }}>
            {failed ? "加载失败，重试" : (
              <Image src={`/api/auth/captcha?v=${image}`} alt="图形验证码" width={112} height={48}
                unoptimized loading="eager" onError={() => setFailed(true)} />
            )}
          </button>
        </div>
      </div>
      <div>
        <label className="mb-2 block text-sm font-medium" htmlFor="sms">短信验证码</label>
        <Input ref={nativeField("sms")} name="sms" size="large" autocomplete="one-time-code"
          placeholder="输入短信验证码" value={sms} onChange={setSms} disabled={busy}
          suffix={
            <Button tag="button" type="button" size="small" variant="text" theme="primary" disabled={busy || !!delay || !code.trim()}
              onClick={() => { send(code); setCode(""); }}>
              {delay ? `${delay}s 后重发` : resendAt ? "重新发送" : "获取验证码"}
            </Button>
          } />
      </div>
    </>
  );
}

export default function LoginForm({ home }: { home: string }) {
  const [status, setStatus] = useState<AuthStatus>({ stage: "idle" });
  const [busy, setBusy] = useState(true);
  const [visible, setVisible] = useState(false);
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState<"off" | "confirming" | "confirmed">("off");
  const [sms, setSms] = useState("");
  const changes = useRef<BroadcastChannel | null>(null);
  const { stage, error } = status;

  useEffect(() => {
    const channel = new BroadcastChannel(accountChannel);
    changes.current = channel;
    let revision = 0;
    async function initialize(start: boolean) {
      const current = ++revision;
      try {
        const initial = await requestAuth();
        if (current !== revision) return;
        if (!start || initial.error || ["saved", "sms", "device"].includes(initial.stage)) {
          setStatus(initial);
          return;
        }
        const next = await requestAuth({ action: initial.autoLogin === "on" ? "restore" : "start" });
        if (current !== revision) return;
        if (next.stage === "saved") channel.postMessage(null);
        if (initial.stage === "expired" && next.stage === "credentials") {
          next.error = "上次会话已过期，请重新登录。";
        }
        setStatus(next);
      } catch {
        if (current === revision) setStatus({ stage: "idle", error: "无法连接本机登录服务。" });
      } finally {
        if (current === revision) setBusy(false);
      }
    }
    channel.onmessage = () => {
      setPassword("");
      setRemember("off");
      setSms("");
      setVisible(false);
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

  async function submit(action: AuthAction | "logout") {
    setBusy(true);
    try {
      const result = await requestAuth(action);
      const done = !result.error && (result.stage === "saved" || action === "logout" || action.action === "cancel");
      if (done || (stage === "saved" && result.stage !== "saved")) {
        changes.current?.postMessage(null);
      }
      if (done) {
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
    if (busy || remember === "confirming") return;
    const data = new FormData(event.currentTarget);
    if (stage === "credentials") {
      void submit({ action: "credentials", username: String(data.get("username")), password: String(data.get("password")),
        remember: remember === "confirmed" });
      setRemember("off");
      setPassword("");
      setVisible(false);
    } else if (stage === "sms") {
      void submit({ action: "sms", code: String(data.get("sms")) });
      setSms("");
    } else if (stage === "device") {
      void submit({ action: "device", trust: data.has("trust") });
    } else {
      void submit({ action: "start" });
    }
  }

  const title = { idle: "大工统一登录", credentials: "大工统一登录", sms: "短信验证", device: "设备确认", saved: <StudentIdentity />, expired: "会话已失效" }[stage];
  const action = { idle: "重新连接", credentials: "登录", sms: "验证", device: "确认登录", saved: "验证会话", expired: "重新登录" }[stage];
  return (
    <div className="surface w-full max-w-[420px] px-5 py-7 shadow-[0_8px_32px_rgba(26,56,110,0.05)] sm:p-9">
      <div className="mb-7 text-center" aria-live="polite">
        <svg viewBox="0 0 48 48" fill="none" aria-hidden="true" className="mx-auto mb-4 size-13">
          <rect width="48" height="48" rx="12" fill="var(--color-accent-soft)" />
          <path d="m24 8 14 5v10c0 8-6 14-14 18C16 37 10 31 10 23V13Z" fill="#4787f0"/>
          <path d="M24 8v33c8-4 14-10 14-18V13Z" fill="var(--td-brand-color)"/>
          <path d="m18 24 4 4 8-9" stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"/>
        </svg>
        <h1 className="text-[22px] leading-8 font-semibold text-ink">{title}</h1>
        {stage === "credentials" && <p className="mt-2 text-sm text-muted">使用大连理工大学统一身份认证账号</p>}
        {stage === "saved" && <p className="mt-2 text-sm text-muted">退出后将清除学校会话和已保存的大工账号密码。</p>}
      </div>
      <form method="post" onSubmit={onSubmit} className="flex flex-col gap-5" aria-busy={busy}>
        {stage === "credentials" && (
          <>
            <div>
              <label className="mb-2 block text-sm font-medium" htmlFor="username">学号 / 教工号</label>
              <Input ref={nativeField("username")} name="username" size="large" autocomplete="username"
                prefixIcon={<UserIcon />} disabled={busy} placeholder="请输入统一身份认证账号" />
            </div>
            <div>
              <label className="mb-2 block text-sm font-medium" htmlFor="password">密码</label>
              <Input ref={nativeField("password")} name="password" size="large" autocomplete="current-password"
                type={visible ? "text" : "password"} value={password} onChange={setPassword} disabled={busy}
                prefixIcon={<LockOnIcon />} placeholder="请输入密码"
                suffixIcon={
                  <Button tag="button" type="button" variant="text" theme="default" shape="square" size="small"
                    aria-label={visible ? "隐藏密码" : "显示密码"} disabled={busy}
                    icon={visible ? <BrowseIcon /> : <BrowseOffIcon />} onClick={() => setVisible(!visible)} />
                } />
            </div>
          </>
        )}
        {stage === "credentials" && status.autoLogin && status.autoLogin !== "unavailable" && (
          <div className="flex items-center gap-1">
            <Checkbox name="remember" disabled={busy} checked={remember === "confirmed"}
              onChange={checked => setRemember(checked ? "confirming" : "off")}>
              保存账号密码并自动登录
            </Checkbox>
            <Tooltip trigger="click" content="登录成功后，工具箱服务器会加密保存大工账号和密码，需要重新登录时可解密使用。">
              <button type="button" className="p-1 text-muted" aria-label="了解服务器如何保存和使用密码">
                <InfoCircleIcon size={16} aria-hidden />
              </button>
            </Tooltip>
          </div>
        )}
        {status.autoLogin === "unavailable" && <p role="status" className="text-sm text-muted">已保存的凭据无法解密，可手动登录。</p>}
        {status.autoLogin === "paused" && !error && stage === "credentials" &&
          <p role="status" className="text-sm text-muted">自动登录已暂停，请重新登录并选择是否保存密码。</p>}
        {stage === "sms" && (
          <SmsFields resendAt={status.resendAt ?? 0} busy={busy} sms={sms} setSms={setSms}
            send={code => void submit({ action: "sendSMS", code })} />
        )}
        {stage === "device" && <Checkbox name="trust" disabled={busy}>信任此设备</Checkbox>}
        {error && <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-danger dark:bg-red-400/10">{error}</p>}
        <div className="mt-1 flex flex-col gap-2">
          <Button tag="button" block type="submit" theme="primary" size="large" loading={busy} disabled={busy}>
            {busy ? "正在连接…" : action}
          </Button>
          {(stage === "saved" || stage === "sms" || stage === "device" || (stage === "idle" && error)) && (
            <Button tag="button" block type="button" variant="text" theme={stage === "saved" ? "danger" : "default"}
              disabled={busy} onClick={() => void submit(stage === "sms" || stage === "device" ? { action: "cancel" } : "logout")}>
              {stage === "saved" ? "退出大工账号" : stage === "idle" ? "清除学校会话和已存凭据" : "取消本次验证"}
            </Button>
          )}
        </div>
      </form>
      <Dialog {...rememberDialog} visible={remember === "confirming"} theme="warning" placement="center"
        width="min(460px, calc(100vw - 32px))" header={<span id="remember-title">开启大工自动登录？</span>}
        focusable={{ defaultFocus: "cancel-button", focusTrap: true, focusTriggerAfterClose: true }}
        confirmOnEnter={false} cancelBtn={{ content: "取消", tag: "button" }}
        confirmBtn={{ content: "保存并开启", theme: "primary", tag: "button" }}
        onClose={() => setRemember("off")} onConfirm={() => setRemember("confirmed")}>
        <div id="remember-detail" className="space-y-3 text-sm leading-6">
          <p>本次登录成功后，工具箱服务器会加密保存你的大工账号和密码。学校登录失效时，服务器可解密密码并代你登录。</p>
          <p className="text-ink">他人若能登录你的工具箱账号，就可能以你的身份使用校内服务。若加密数据和密钥同时泄露，他人可还原你的大工密码。</p>
          <p><strong className="font-semibold text-ink">退出工具箱不会删除密码。</strong>可在「工具箱账号」中选择「删除已存凭据」，或退出大工账号。</p>
        </div>
      </Dialog>
    </div>
  );
}
