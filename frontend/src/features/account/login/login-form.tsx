"use client";

import Image from "next/image";
import { useEffect, useState } from "react";
import { Button, Checkbox, Input, Radio, type InputRef } from "tdesign-react/lib";
import { BrowseIcon, BrowseOffIcon, ErrorCircleIcon, LockOnIcon, UserIcon } from "tdesign-icons-react";
import { useAuthFlow } from "./use-auth-flow";
import { StudentIdentity } from "@/components/account";
import type { LoginMethod } from "@/lib/auth/types";

// TDesign 将额外属性传给外层容器，标签关联和原生校验需要设置在输入框上。
function nativeField(id: "username" | "password" | "captcha" | "captcha-code" | "sms") {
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
              <Image src={`/api/v1/school/session/captcha?v=${image}`} alt="图形验证码" width={112} height={48}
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
              onClick={() => send(code)}>
              {delay ? `${delay}s 后重发` : resendAt ? "重新发送" : "获取验证码"}
            </Button>
          } />
      </div>
    </>
  );
}

export default function LoginForm({ home }: { home: string }) {
  const flow = useAuthFlow(home);
  return <LoginFields key={flow.formKey} {...flow} />;
}

function LoginFields({ status, busy, signIn, sendSms, cancelOrLogout, clearError }: ReturnType<typeof useAuthFlow>) {
  const [visible, setVisible] = useState(false);
  const [password, setPassword] = useState("");
  const [sms, setSms] = useState("");
  const [method, setMethod] = useState<LoginMethod>("web");
  const [captchaValue, setCaptchaValue] = useState("");
  const [captchaImage, setCaptchaImage] = useState(0);
  const [captchaFailed, setCaptchaFailed] = useState(false);
  const { stage, error, relogin } = status;
  const whistleCaptcha = stage === "credentials" && !!status.captcha;
  const showCaptcha = whistleCaptcha || (stage === "credentials" && method === "web" && !!status.webCaptcha);
  const saved = stage === "saved";

  function refreshCaptcha() {
    setCaptchaValue("");
    setCaptchaFailed(false);
    setCaptchaImage(image => image + 1);
  }

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || relogin) return;
    const data = new FormData(event.currentTarget);
    if (stage === "credentials" && !whistleCaptcha) data.set("method", method);
    const request = signIn(data);
    setPassword("");
    setVisible(false);
    setSms("");
    setCaptchaValue("");
    if (showCaptcha) void request.then(refreshCaptcha);
  }

  const title = {
    idle: "大工统一登录", credentials: whistleCaptcha ? "i大工登录验证" : "大工统一登录",
    sms: "短信验证", device: "设备确认", saved: <StudentIdentity />, expired: "登录已过期",
  }[stage];
  const action = {
    idle: "重新连接", credentials: "登录", sms: "验证", device: "确认登录",
    saved: error ? "重新验证" : "验证登录状态", expired: "重新登录",
  }[stage];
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
      </div>
      <form method="post" onSubmit={onSubmit} onChange={clearError} className="flex flex-col gap-5" aria-busy={busy}>
        {stage === "credentials" && !whistleCaptcha && (
          <>
            <Radio.Group<LoginMethod> aria-label="登录方式" theme="button" variant="default-filled"
              className="w-full flex-nowrap [&_.t-radio-button]:flex-1 [&_.t-radio-button]:justify-center [&_.t-radio-button]:px-1 [&_.t-is-checked]:font-semibold [&_.t-is-checked]:text-brand"
              value={method} disabled={busy} onChange={value => { clearError(); setMethod(value); refreshCaptcha(); }}
              options={[{ value: "web", label: "常规网页登录" }, { value: "whistle", label: "i大工同款登录" }]} />
            <div>
              <label className="mb-2 block text-sm font-medium" htmlFor="username">学号 / 教工号</label>
              <Input ref={nativeField("username")} name="username" size="large" autocomplete="username"
                prefixIcon={<UserIcon />} disabled={busy} placeholder="请输入统一身份认证账号" />
            </div>
            <div>
              <label className="mb-2 block text-sm font-medium" htmlFor="password">密码</label>
              <Input ref={nativeField("password")} name="password" size="large" autocomplete="current-password"
                type={visible ? "text" : "password"} value={password} onChange={setPassword} disabled={busy}
                prefixIcon={<LockOnIcon />} placeholder="请输入统一身份认证密码"
                suffixIcon={
                  <Button tag="button" type="button" variant="text" theme="default" shape="square" size="small"
                    aria-label={visible ? "隐藏密码" : "显示密码"} disabled={busy}
                    icon={visible ? <BrowseIcon /> : <BrowseOffIcon />} onClick={() => setVisible(!visible)} />
                } />
            </div>
          </>
        )}
        {showCaptcha && (
          <div>
            <label className="mb-2 block text-sm font-medium" htmlFor="captcha-code">图片验证码</label>
            <div className="flex items-center gap-3">
              <Input ref={nativeField("captcha-code")} className="min-w-0 flex-1" name="captcha" size="large"
                autocomplete="off" disabled={busy || captchaFailed} placeholder="输入图片验证码" value={captchaValue}
                onChange={setCaptchaValue} />
              <button type="button" aria-label="刷新图形验证码" title="换一张" disabled={busy}
                className="flex h-10 w-24 shrink-0 items-center justify-center overflow-hidden rounded-md border border-line text-sm text-brand"
                onClick={() => { clearError(); refreshCaptcha(); }}>
                {captchaFailed ? "加载失败，重试" : (
                  <Image key={captchaImage} src={`/api/v1/school/session/captcha?v=${captchaImage}`} alt="图形验证码" width={112} height={48}
                    unoptimized loading="eager" onError={() => setCaptchaFailed(true)} />
                )}
              </button>
            </div>
          </div>
        )}
        {stage === "sms" && (
          <SmsFields resendAt={status.resendAt ?? 0} busy={busy} sms={sms} setSms={setSms}
            send={sendSms} />
        )}
        {stage === "device" && <Checkbox name="trust" disabled={busy}>信任此设备</Checkbox>}
        {error && (
          <div role="alert" className={`flex items-start gap-2 rounded-lg px-3 py-2.5 text-sm leading-5 ${saved
            ? "bg-amber-50 text-amber-900 dark:bg-amber-400/10 dark:text-amber-200"
            : "bg-danger/6 text-danger dark:bg-danger/10"}`}>
            <ErrorCircleIcon aria-hidden size={18} className="mt-px shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {!relogin && (
          <div className="flex flex-col gap-2">
            <Button tag="button" block type="submit" theme="primary" size="large" loading={busy}
              disabled={busy || (showCaptcha && captchaFailed)}>
              {busy ? "正在连接…" : action}
            </Button>
            {(stage === "sms" || stage === "device" || whistleCaptcha) && (
              <Button tag="button" block type="button" variant="text" theme="default"
                disabled={busy} onClick={cancelOrLogout}>取消本次验证</Button>
            )}
          </div>
        )}
        {(saved || relogin) && (
          <div className={relogin ? "text-center" : "border-t border-line pt-3 text-center"}>
            <Button tag="button" type="button" variant={relogin ? "outline" : "text"} theme="danger"
              block={relogin} className="dark:text-danger" aria-describedby="logout-effect"
              disabled={busy} onClick={cancelOrLogout}>
              {relogin ? (saved ? "退出并重新登录" : "清除后重新登录") : "退出大工账号"}
            </Button>
            <p id="logout-effect" className="mt-1 text-xs text-muted">此操作将清除工具箱保存的大工登录信息。</p>
          </div>
        )}
      </form>
    </div>
  );
}
