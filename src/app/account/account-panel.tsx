"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Button, Dialog, Loading, Tag } from "tdesign-react/lib";
import {
  AddIcon, CheckIcon, ChevronRightIcon, CopyIcon, EducationIcon, RefreshIcon, UserIcon,
} from "tdesign-icons-react";
import { SiteLogout, useSiteUser } from "@/components/site-session";
import { siteFetch } from "@/lib/site/navigation";
import { useSchoolStatus } from "@/components/account";
import { notifyAccountChange } from "@/lib/auth/account";

type Invite = {
  id: string;
  hint: string;
  createdAt: number;
  expiresAt: number;
  state: "active" | "used" | "expired" | "revoked";
};

const states = { active: "可使用", used: "已使用", expired: "已过期", revoked: "已撤销" };
const date = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
});

function InvitePanel() {
  const [invites, setInvites] = useState<Invite[]>();
  const [busy, setBusy] = useState<"GET" | "POST" | "DELETE" | null>("GET");
  const [error, setError] = useState("");
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  const [selected, setSelected] = useState<Invite>();

  async function update(method: "GET" | "POST" | "DELETE", id?: string, signal?: AbortSignal) {
    setBusy(method);
    setError("");
    try {
      const response = await siteFetch("/api/site/invites", {
        method, signal, cache: "no-store",
        ...(method !== "GET" && { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id }) }),
      });
      const result = await response.json();
      if (signal?.aborted) return;
      if (!response.ok) {
        setError(result.error);
        return;
      }
      setInvites(result.invites);
      if (method === "POST") {
        setCode(result.code);
        setCopied(false);
      }
    } catch {
      if (!signal?.aborted) setError("无法确认邀请码状态，请刷新列表。");
    } finally {
      if (!signal?.aborted) {
        setBusy(null);
        setSelected(undefined);
      }
    }
  }

  useEffect(() => {
    const request = new AbortController();
    queueMicrotask(() => {
      if (!request.signal.aborted) void update("GET", undefined, request.signal);
    });
    return () => request.abort();
  }, []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      setError("复制失败，请选中邀请码手动复制。");
    }
  }

  return (
    <section className="surface px-4 sm:px-6" aria-labelledby="invite-title" aria-busy={!!busy}>
      <div className="flex flex-wrap items-center justify-between gap-3 py-5">
        <h2 id="invite-title" className="section-title">邀请码</h2>
        <div className="flex gap-2">
          <Button tag="button" theme="default" variant="outline" shape="square" title="刷新列表"
            aria-label="刷新邀请码" icon={<RefreshIcon size={16} />} disabled={!!busy} onClick={() => void update("GET")} />
          <Button tag="button" theme="primary" icon={<AddIcon size={17} />} disabled={!!busy}
            loading={busy === "POST"} onClick={() => void update("POST")}>生成邀请码</Button>
        </div>
      </div>
      {code && invites?.some(item => item.state === "active" && code.endsWith(item.hint)) && (
        <div className="mb-4 rounded-lg bg-accent-soft p-4" role="status">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <code className="min-w-0 select-all font-mono text-base font-semibold break-all">{code}</code>
            <Button tag="button" theme="primary" variant="outline"
              icon={copied ? <CheckIcon /> : <CopyIcon />} onClick={() => void copy()}>{copied ? "已复制" : "复制邀请码"}</Button>
          </div>
          <p className="mt-2 text-sm text-secondary">完整邀请码仅本次显示，7 天内可注册一个账号。</p>
        </div>
      )}
      {error && <p role="alert" className="mb-4 text-sm text-danger">{error}</p>}
      {!invites && busy && <div className="flex justify-center pb-6"><Loading size="small" text="正在加载邀请码…" /></div>}
      {invites?.length === 0 && <p className="border-t border-line py-10 text-center text-sm text-muted">暂无邀请码</p>}
      {invites && invites.length > 0 && (
        <ul className="divide-y divide-line border-t border-line">
          {invites.map(invite => (
            <li key={invite.id} className="flex items-center gap-2 py-4 text-sm">
              <div className="flex flex-1 flex-wrap items-center gap-x-3 gap-y-1">
                <code className="font-mono">•••• {invite.hint}</code>
                <Tag size="small" theme={invite.state === "active" ? "success" : "default"} variant="light">
                  {states[invite.state]}
                </Tag>
                <span className="w-full text-xs text-muted tabular-nums sm:ml-auto sm:w-auto sm:text-sm">
                  {invite.state === "active" ? `${date.format(invite.expiresAt)} 到期` : `${date.format(invite.createdAt)} 创建`}
                </span>
              </div>
              <div className="w-14 shrink-0 text-right">
                {invite.state === "active" && (
                  <Button tag="button" theme="danger" variant="text" size="small" disabled={!!busy}
                    aria-label={`撤销邀请码 ${invite.hint}`} onClick={() => setSelected(invite)}>撤销</Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <Dialog visible={!!selected} header="撤销邀请码" theme="warning" width="min(400px, calc(100vw - 32px))"
        confirmOnEnter={false} closeBtn={false} confirmLoading={!!busy}
        focusable={{ defaultFocus: "cancel-button", focusTrap: true, focusTriggerAfterClose: true }}
        confirmBtn={{ content: "确认撤销", theme: "danger", tag: "button", disabled: !!busy }}
        cancelBtn={{ content: "取消", tag: "button", disabled: !!busy }}
        onClose={() => { if (!busy) setSelected(undefined); }}
        onConfirm={() => { if (selected && !busy) void update("DELETE", selected.id); }}>
        撤销后，尾号为 {selected?.hint} 的邀请码将立即失效，无法再用于注册。
      </Dialog>
    </section>
  );
}

export default function AccountPanel() {
  const { username, admin } = useSiteUser();
  const auto = useSchoolStatus()?.autoLogin;
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function forget() {
    setBusy(true);
    try {
      const response = await siteFetch("/api/auth", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "forget" }),
      });
      if (!response.ok) throw new Error("无法删除凭据");
      setConfirm(false);
      notifyAccountChange();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mx-auto max-w-[820px] space-y-4 sm:space-y-5">
      <h1 className="section-title">工具箱账号</h1>
      <section className="surface px-4 sm:px-6">
        <div className="flex flex-wrap items-center gap-3 py-5">
          <span className="grid size-11 shrink-0 place-items-center rounded-full bg-accent-soft text-brand">
            <UserIcon size={23} aria-hidden />
          </span>
          <div className="flex min-w-24 flex-1 flex-wrap items-center gap-2">
            <strong className="text-lg font-semibold wrap-anywhere">{username}</strong>
            {admin && <Tag theme="primary" variant="light" size="small">管理员</Tag>}
          </div>
          <SiteLogout />
        </div>
        <Link href="/login?back=/account" className="flex items-center gap-3 border-t border-line py-4 text-sm font-medium hover:text-brand">
          <EducationIcon className="text-brand" size={20} aria-hidden />大工统一登录
          <ChevronRightIcon className="ml-auto text-muted" size={17} aria-hidden />
        </Link>
        {auto && (
          <div className="flex flex-wrap items-center gap-3 border-t border-line py-4 text-sm">
            <span>大工自动登录</span>
            <span className="text-muted">{{ on: "已开启", paused: "已暂停", unavailable: "凭据不可用", off: "未开启" }[auto]}</span>
            {auto !== "off" && <Button className="ml-auto" variant="text" theme="danger" size="small"
              onClick={() => { setFailed(false); setConfirm(true); }}>删除已存凭据</Button>}
          </div>
        )}
        <Dialog visible={confirm} header="关闭大工自动登录？" theme="warning" width="min(400px, calc(100vw - 32px))"
          confirmOnEnter={false} confirmLoading={busy} confirmBtn={{ content: "关闭并删除", theme: "danger" }}
          onClose={() => { if (!busy) setConfirm(false); }} onConfirm={() => void forget()}>
          将删除服务器保存的大工账号和密码，保留当前学校会话。下次登录需重新输入密码。
          {failed && <p role="alert" className="text-danger">删除失败，请重试。</p>}
        </Dialog>
      </section>
      {admin && <InvitePanel />}
    </div>
  );
}
