"use client";

import { useEffect, useRef, useState } from "react";
import { Button, Dialog, Loading, Tag } from "tdesign-react/lib";
import Link from "next/link";
import { RefreshIcon } from "tdesign-icons-react";
import { siteFetch } from "@/lib/site/navigation";
import { useSchoolSignedIn } from "@/components/account";


type Settings = {
  configured: boolean;
  today: string;
  qq?: string;
  bot?: string;
  enabled: boolean;
};
type Edit = { action: "unlink" };
const field = "mt-1.5 block min-h-10 w-full rounded-md border border-control bg-surface px-3 text-ink focus:border-brand focus:outline-none";
const path = "/api/agent/proactive";

export default function ProactivePanel() {
  const signedIn = useSchoolSignedIn();
  const [settings,setSettings] = useState<Settings>();
  const [edit,setEdit] = useState<Edit>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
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
      setSettings(data);
      if (input) {
        setEdit(undefined);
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
            <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
              <strong className="font-medium">{s.qq ? "我的 QQ " + s.qq : "QQ 私聊"}</strong>
              {!s.configured ? <span className="text-muted">QQ 机器人未配置</span>
                : s.bot ? <span className="text-secondary">机器人 QQ <span className="select-all font-medium tabular-nums text-ink">{s.bot}</span></span>
                : <span className="text-muted">尚无 QQ 机器人接入，请稍后刷新。</span>}
            </div>
            {s.qq && <div className="flex gap-2">
              <Button tag="button" variant="outline" theme="default" disabled={busy}
                onClick={() => void update({action:"enabled",enabled:!s.enabled},signedIn && !s.enabled)}>{s.enabled ? "暂停推送" : "恢复推送"}</Button>
              <Button tag="button" variant="text" theme="danger" disabled={busy}
                onClick={() => setEdit({action:"unlink"})}>解绑</Button>
            </div>}
          </div>
          {!s.qq && s.configured && s.bot && <form className="mt-2" onSubmit={event => {
            event.preventDefault();
            if (busy) return;
            const qq = String(new FormData(event.currentTarget).get("qq")).trim();
            void update({action:"bind",qq},signedIn);
          }}>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <input className={field} name="qq" inputMode="numeric" autoComplete="off" required disabled={busy}
                aria-label="我的 QQ 号" aria-describedby="qq-permissions" placeholder="输入自己的 QQ 号" />
              <Button tag="button" type="submit" theme="primary" size="large" disabled={busy}>绑定并开启推送</Button>
            </div>
            <p id="qq-permissions" className="mt-2 text-xs leading-5 text-secondary">
              绑定后，该 QQ 可查询你的姓名、完整学号和课表，管理关注并接收通知。请核对号码。
            </p>
          </form>}
        </div>
        <Link href="/proactive" className="block pb-4 text-brand">查看收件箱和管理关注 →</Link>
        <Dialog visible={!!edit} header="解除 QQ 绑定" confirmOnEnter={false} confirmLoading={busy}
          onConfirm={()=>void update({action:"unlink"})} onClose={()=>setEdit(undefined)}
          confirmBtn={{content:"确认解绑",theme:"danger",tag:"button"}}>
          解绑会停止 QQ 问答和推送并清除 QQ 对话。站内事项、偏好和关注会保留。
          {error && <p role="alert" className="text-danger">{error}</p>}
        </Dialog>
      </>}
    </section>
  );
}
