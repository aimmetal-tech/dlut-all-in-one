"use client";

import "tdesign-react/lib/_util/react-19-adapter";
import { useSearchParams } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { Button, Input, Radio, type InputRef } from "tdesign-react/lib";
import { BrowseIcon, BrowseOffIcon, LockOnIcon, TicketIcon, UserIcon } from "tdesign-icons-react";
import { signIn } from "@/lib/site/client";
import { passwordHint } from "@/lib/site/credentials";
import { notifySiteChange, safeReturnPath, siteChannel } from "@/lib/site/navigation";
import styles from "./sign-in.module.css";

function field(name: string) {
  return (ref: InputRef | null) => {
    if (!ref) return;
    const input = ref.inputElement;
    input.id = name;
    input.required = true;
    input.spellcheck = false;
    input.autocapitalize = "none";
  };
}

function PasswordField({ confirm = false, register, busy }: { confirm?: boolean; register: boolean; busy: boolean }) {
  const [visible, setVisible] = useState(false);
  const name = confirm ? "confirm" : "password";
  const label = confirm ? "确认密码" : "密码";
  return (
    <div>
      <label htmlFor={name} className="mb-2 block text-sm font-medium">{label}</label>
      <Input ref={field(name)} name={name} size="large" disabled={busy}
        type={visible ? "text" : "password"} autocomplete={register ? "new-password" : "current-password"}
        placeholder={confirm ? "再次输入密码" : register ? passwordHint : "输入工具箱密码"}
        prefixIcon={<LockOnIcon aria-hidden />} suffixIcon={
          <Button tag="button" type="button" variant="text" theme="default" shape="square" size="small"
            aria-label={(visible ? "隐藏" : "显示") + label} disabled={busy}
            icon={visible ? <BrowseIcon /> : <BrowseOffIcon />} onClick={() => setVisible(!visible)} />
        } />
    </div>
  );
}

export default function SignInForm() {
  const next = safeReturnPath(useSearchParams().get("next"));
  const [mode, setMode] = useState<"login" | "register">("login");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const register = mode === "register";

  useEffect(() => {
    const channel = siteChannel();
    const refresh = () => window.location.replace(next);
    channel.addEventListener("message", refresh);
    return () => channel.removeEventListener("message", refresh);
  }, [next]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    setError("");
    setBusy(true);
    try {
      const issue = await signIn(mode, form);
      if (issue) {
        setError(issue);
        setBusy(false);
        return;
      }
    } catch {
      setError("无法连接工具箱，请稍后重试。");
      setBusy(false);
      return;
    }
    notifySiteChange();
    window.location.replace(next);
  }

  return (
    <>
      <Radio.Group<typeof mode> className={styles.modes} aria-label="工具箱账号操作" size="large"
        theme="button" variant="default-filled" value={mode} disabled={busy}
        options={[{ value: "login", label: "登录" }, { value: "register", label: "邀请注册" }]}
        onChange={value => { setError(""); setMode(value); }} />
      <form key={mode} method="post" onSubmit={submit} className="mt-6 flex flex-col gap-5" aria-busy={busy}>
        {register && (
          <div>
            <label htmlFor="invite" className="mb-2 block text-sm font-medium">邀请码</label>
            <Input ref={field("invite")} name="invite" size="large" autocomplete="off"
              prefixIcon={<TicketIcon aria-hidden />} placeholder="输入邀请码" disabled={busy} />
          </div>
        )}
        <div>
          <label htmlFor="username" className="mb-2 block text-sm font-medium">工具箱账号</label>
          <Input ref={field("username")} name="username" size="large" autocomplete="username"
            prefixIcon={<UserIcon aria-hidden />} placeholder={register ? "设置用户名，3–32 个字符" : "输入用户名"} disabled={busy} />
        </div>
        <PasswordField register={register} busy={busy} />
        {register && <PasswordField confirm register busy={busy} />}
        {error && <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-sm text-danger dark:bg-red-400/10">{error}</p>}
        <Button tag="button" type="submit" size="large" block theme="primary" loading={busy} disabled={busy}>
          {register ? "注册并登录" : "登录"}
        </Button>
      </form>
    </>
  );
}
