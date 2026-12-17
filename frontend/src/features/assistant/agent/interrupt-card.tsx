"use client";

import { useState } from "react";
import { Button, Input, Tag } from "tdesign-react/lib";
import type { AgentInterrupt, ResumeInput } from "@/lib/agent/chat";

type Props = {
  interrupt: AgentInterrupt;
  busy: boolean;
  resume: (response: Pick<ResumeInput, "action" | "data">) => void;
};

const show = (value: unknown) => {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "是" : "否";
  return String(value);
};

function Approval({ interrupt, busy, resume }: Props) {
  const fields = interrupt.payload.fields ?? [];
  const [editing, setEditing] = useState(false);
  const [values, setValues] = useState<Record<string, string>>(
    () => Object.fromEntries(fields.map(f => [f.name, show(f.value) === "—" ? "" : String(f.value)])));
  const changed = fields.some(f => values[f.name] !== (f.value == null ? "" : String(f.value)));

  function submit() {
    const original = Object.fromEntries(fields.map(f => [f.name, f.value]));
    const edited = Object.fromEntries(fields.map(f => [f.name, f.editable ? values[f.name] : f.value]));
    // 数值与布尔字段保持原类型，避免编辑后被当成字符串。
    for (const f of fields) {
      if (typeof original[f.name] === "number") edited[f.name] = Number(edited[f.name]);
      if (typeof original[f.name] === "boolean") edited[f.name] = ["是", "true", "1"].includes(String(edited[f.name]).trim().toLowerCase());
    }
    if (editing && changed) resume({ action: "edit", data: { arguments: edited } });
    else resume({ action: "approve" });
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">{interrupt.title}</h2>
        {interrupt.payload.dryRun && <Tag theme="warning" variant="light" size="small">演练模式 · 不会真实提交</Tag>}
      </div>
      <p className="mt-1 text-sm text-secondary">{interrupt.message}</p>
      <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
        {fields.map(f => (
          <div key={f.name} className="contents">
            <dt className="text-muted">{f.label}</dt>
            <dd className="min-w-0 wrap-anywhere">
              {editing && f.editable
                ? <Input size="small" value={values[f.name]} aria-label={f.label}
                    onChange={value => setValues(v => ({ ...v, [f.name]: String(value) }))} />
                : (editing ? values[f.name] : show(f.value)) || "—"}
            </dd>
          </div>
        ))}
      </dl>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button theme="primary" disabled={busy} onClick={submit}>
          {editing && changed ? "保存修改并提交" : interrupt.payload.dryRun ? "确认（演练）" : "确认提交"}
        </Button>
        <Button theme="default" variant="outline" disabled={busy} onClick={() => setEditing(e => !e)}>
          {editing ? "取消修改" : "修改内容"}
        </Button>
        <Button theme="default" variant="text" disabled={busy}
          onClick={() => resume({ action: "reject", data: { reason: "用户取消" } })}>取消办理</Button>
      </div>
    </>
  );
}

function Login({ interrupt, busy, resume }: Props) {
  return (
    <>
      <h2 className="font-semibold">{interrupt.title}</h2>
      <p className="mt-1 text-sm text-secondary">{interrupt.message}</p>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button theme="default" variant="outline" tag="a" href={interrupt.payload.metadata?.href ?? "/account"}
          target="_blank" rel="noopener noreferrer">前往账号管理</Button>
        <Button theme="primary" disabled={busy} onClick={() => resume({ action: "retry" })}>已登录，继续</Button>
        <Button theme="default" variant="text" disabled={busy} onClick={() => resume({ action: "cancel" })}>取消</Button>
      </div>
    </>
  );
}

export default function InterruptCard(props: Props) {
  return (
    <section aria-label="待确认操作" role="group" className="surface mt-3 max-w-xl rounded-xl border border-line p-4">
      {props.interrupt.kind === "approval" ? <Approval key={props.interrupt.id} {...props} /> : <Login {...props} />}
    </section>
  );
}
