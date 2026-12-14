"use client";

import { useEffect, useRef, useState } from "react";
import { Button, Dialog, Loading, Tag } from "tdesign-react/lib";
import { AddIcon, RefreshIcon } from "tdesign-icons-react";
import { siteFetch } from "@/lib/site/navigation";
import { useSchoolSignedIn } from "@/components/account";
import { duration } from "@/lib/agent/proactive/follow";
import type { Follow, Profile } from "@/lib/agent/proactive/match";

type Settings = Profile & {
  configured: boolean;
  today: string;
  pending?: { qq: string | null; expires: number };
  qq?: string;
  bot?: string;
  enabled: boolean;
  follows: Follow[];
  code?: string;
};
type Edit = { action: "unlink" | "remove" | "preferences" | "follow"; item?: Follow };
const field = "mt-1.5 block min-h-10 w-full rounded-md border border-control bg-surface px-3 text-ink focus:border-brand focus:outline-none";
const path = "/api/agent/proactive";

export default function ProactivePanel() {
  const signedIn = useSchoolSignedIn();
  const [settings,setSettings] = useState<Settings>();
  const [edit,setEdit] = useState<Edit>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [copied,setCopied] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const request = useRef<AbortController | null>(null);

  async function update(input?: Record<string,unknown>, syncProfile = false) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setError("");
    try {
      const result = await siteFetch(path, input ? { method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify(input),signal } : { signal,cache:"no-store" });
      const data = await result.json();
      if (signal.aborted) return;
      if (!result.ok) return setError(data.error);
      setSettings(previous => ({ ...data, code: data.code ?? (data.pending && !data.pending.qq &&
        data.pending.expires === previous?.pending?.expires ? previous?.code : undefined) }));
      if (input) {
        setEdit(undefined);
        setCopied(false);
        if (syncProfile) {
          void siteFetch("/api/campus/profile",{signal}).then(r => {
            if (!r.ok && !signal.aborted) setError("未能同步教务资料，请检查大工登录。");
          }).catch(() => { if (!signal.aborted) setError("未能同步教务资料，请刷新页面。"); });
        }
      }
    } catch {
      if (!signal.aborted) setError("无法读取主动助手设置，请重试。");
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    const timer = setTimeout(() => void update(),0);
    return () => { clearTimeout(timer); request.current?.abort(); };
  }, []);
  useEffect(() => {
    if (!settings?.pending || busy || edit || error) return;
    const timer = setTimeout(() => void update(),settings.pending.qq ? Math.max(0,settings.pending.expires-Date.now())+200 : 3000);
    return () => clearTimeout(timer);
  }, [settings,busy,edit,error]);

  function submit() {
    if (!edit || busy || !form.current?.reportValidity()) return;
    const values = Object.fromEntries(new FormData(form.current));
    void update({ action:edit.action, id:edit.item?.id ?? "", ...values, once:values.once === "on" });
  }

  const destructive = edit?.action === "unlink" || edit?.action === "remove";
  const title = edit?.action === "unlink" ? "解除 QQ 绑定" : edit?.action === "remove" ? "取消关注" :
    edit?.action === "preferences" ? "个人偏好" : edit?.item ? "修改关注" : "添加关注";
  const s = settings;
  return (
    <section className="surface px-4 text-sm sm:px-6" aria-labelledby="proactive-title">
      <div className="flex items-center justify-between gap-3 py-5">
        <h2 className="section-title" id="proactive-title">主动助手</h2>
        <div className="flex items-center gap-2">
          {s?.qq && <Tag theme={s.enabled ? "success" : "default"} variant="light">{s.enabled ? "推送中" : "已暂停"}</Tag>}
          <Button tag="button" shape="square" theme="default" variant="text" aria-label="刷新助手设置"
            icon={<RefreshIcon />} disabled={busy} onClick={() => void update()} />
        </div>
      </div>
      {!s && busy && <div className="pb-5"><Loading size="small" text="正在加载…" /></div>}
      {error && !edit && <p role="alert" className="pb-3 text-danger">{error}</p>}
      {s && <>
        <div className="mb-4 rounded-lg bg-subtle p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <strong className="font-medium">{s.qq ? "QQ " + s.qq : "QQ 私聊"}</strong>
            {s.qq ? <div className="flex gap-2">
              <Button tag="button" variant="outline" theme="default" disabled={busy}
                onClick={() => void update({action:"enabled",enabled:!s.enabled},signedIn && !s.enabled)}>{s.enabled ? "暂停推送" : "恢复推送"}</Button>
              <Button tag="button" variant="text" theme="danger" disabled={busy}
                onClick={() => setEdit({action:"unlink"})}>解绑</Button>
            </div> : s.configured ? <Button tag="button" theme={s.pending ? "default" : "primary"}
              disabled={busy} onClick={() => void update({action:"issue"})}>{s.pending ? "重新生成" : "生成绑定码"}</Button>
              : <span className="text-muted">服务未配置</span>}
          </div>
          {s.pending?.qq ? <div className="mt-3 space-y-3">
            <strong>请核对你的 QQ 号 {s.pending.qq}</strong>
            <p className="leading-6 text-secondary">绑定后，该 QQ 可查询你的姓名、完整学号和课表。工具箱会保存入学年份和当学期课程，用于匹配通知。</p>
            <Button tag="button" disabled={busy} onClick={() => void update({action:"confirm",qq:s.pending?.qq},signedIn)}>确认绑定并开启推送</Button>
          </div> : s.code ? <div className="mt-3 space-y-2">
            <p>请在 5 分钟内将绑定码私聊发送给机器人{s.bot && " " + s.bot}，再回到这里确认。</p>
            <div className="flex flex-wrap items-center gap-2">
              <code className="select-all font-mono text-base font-semibold text-brand">{s.code}</code>
              <Button tag="button" variant="text" onClick={async () => {
                try { await navigator.clipboard.writeText(s.code!); setCopied(true); }
                catch { setError("请选中绑定码手动复制。"); }
              }}>{copied ? "已复制" : "复制"}</Button>
            </div>
          </div> : s.pending && <p className="mt-2 text-secondary">等待机器人收到绑定码</p>}
        </div>
        <div className="flex items-center justify-between gap-3 border-b border-line pb-4">
          <div className="min-w-0"><strong className="font-medium">个人偏好</strong>
            <p className="mt-1 break-all text-xs text-muted">{[s.year && s.year + " 级",s.level,s.major,s.preferences].filter(Boolean).join(" · ") || "未设置"}</p>
          </div>
          <Button tag="button" variant="text" onClick={() => setEdit({action:"preferences"})}>编辑偏好</Button>
        </div>
        <div className="flex items-center justify-between gap-2 py-4">
          <strong className="font-medium">我的关注</strong>
          <Button tag="button" variant="outline" icon={<AddIcon />} onClick={() => setEdit({action:"follow"})}>添加关注</Button>
        </div>
        <ul className="divide-y divide-line">
          {s.follows.map(item => <li key={item.id} className="flex flex-wrap items-center gap-2 py-3 first:pt-0">
            <div className="min-w-32 flex-1 break-all">{item.text}<p className="mt-1 text-xs text-muted">{duration(item)}</p></div>
            <Button tag="button" size="small" variant="text" onClick={() => setEdit({action:"follow",item})}>修改</Button>
            <Button tag="button" size="small" variant="text" theme="danger" onClick={() => setEdit({action:"remove",item})}>取消关注</Button>
          </li>)}
        </ul>
        <Dialog visible={!!edit} header={title} width="min(440px,calc(100vw - 32px))" confirmOnEnter={false}
          closeBtn={false} confirmLoading={busy} onConfirm={submit} onClose={() => { if (!busy) { setEdit(undefined); setError(""); } }}
          confirmBtn={{content:destructive ? "确认" + title : "确认保存", theme:destructive ? "danger" : "primary",tag:"button"}}
          cancelBtn={{content:"取消",tag:"button",disabled:busy}}>
          {edit && <form ref={form} aria-label={title} className="space-y-4 text-sm" onSubmit={e => {e.preventDefault(); submit();}}>
            {edit.action === "unlink" ? <p>解绑后将停止 QQ 问答和推送，清除 QQ 对话与待发消息。已保存的关注会保留。</p>
              : edit.action === "remove" ? <p>取消后将不再按「{edit.item?.text}」发送提醒。</p>
              : edit.action === "preferences" ? <>
                <label className="block">培养层次<select className={field} name="level" defaultValue={s.level}>
                  <option value="">未设置</option>{["本科生","硕士生","博士生","研究生"].map(l => <option key={l}>{l}</option>)}
                </select></label>
                <label className="block">专业<input className={field} name="major" maxLength={60} defaultValue={s.major} /></label>
                <label className="block">偏好关键词<input className={field} name="preferences" maxLength={200} defaultValue={s.preferences} placeholder="多个关键词用逗号分隔" /></label>
              </> : <>
                <label className="block">关注事项<input name="text" className={field} required minLength={2} maxLength={200} defaultValue={edit.item?.text} placeholder="例如 CSP 报名" /></label>
                <label className="block">截止日期（可选）<input className={field} name="until" type="date" min={s.today} defaultValue={edit.item?.until} /></label>
                <label className="flex items-center gap-2"><input type="checkbox" name="once" defaultChecked={edit.item?.once} />仅提醒下一次</label>
              </>}
            {error && <p role="alert" className="text-danger">{error}</p>}
          </form>}
        </Dialog>
      </>}
    </section>
  );
}
