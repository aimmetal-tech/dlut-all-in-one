"use client";

import { useEffect, useState } from "react";
import { Button, Dialog } from "tdesign-react/lib";
import { siteFetch } from "@/lib/site/navigation";
import type { dashboard } from "@/lib/agent/proactive/metrics";

type Report=Awaited<ReturnType<typeof dashboard>>;
const time=(value:number)=>new Date(value).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",dateStyle:"short",timeStyle:"short"});

export default function Administration() {
  const [report,setReport]=useState<Report>();
  const [rule,setRule]=useState("");
  const [days,setDays]=useState("30");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const [opening,setOpening]=useState("");
  const url="/api/agent/proactive/admin?"+new URLSearchParams({days,rule});

  async function update(url:string,signal?:AbortSignal,input?:Record<string,unknown>) {
    setBusy(true);
    setError("");
    try {
      const response=await siteFetch(url,input?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(input)}:{signal});
      const data=await response.json();
      if (signal?.aborted) return;
      if (response.ok) setReport(data);
      else setError(data.error);
    } catch {
      if (!signal?.aborted) setError("管理数据更新失败。");
    } finally {
      if (!signal?.aborted) {setBusy(false);setOpening("");}
    }
  }
  useEffect(()=>{
    const c=new AbortController();
    const timer=setTimeout(()=>void update(url,c.signal),0);
    return ()=>{c.abort();clearTimeout(timer);};
  },[url]);

  return <>
    <div className="flex flex-wrap gap-3">
      <select aria-label="规则" className="rounded-md border border-control bg-surface px-3 py-2" value={rule}
        disabled={busy} onChange={e=>setRule(e.target.value)}>
        <option value="">全部规则</option>
        {["明确关注","偏好建议",...(report?.rules.map(r=>r.name)??[])].map(r=><option key={r}>{r}</option>)}
      </select>
      <select aria-label="统计周期" className="rounded-md border border-control bg-surface px-3 py-2" value={days}
        disabled={busy} onChange={e=>setDays(e.target.value)}>
        {["7","30","90"].map(n=><option key={n} value={n}>最近 {n} 天</option>)}
      </select>
    </div>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {report && <>
      <dl className="surface grid grid-cols-2 gap-5 p-5 md:grid-cols-4">
        {Object.entries(report.metrics).map(([name,value])=><div key={name}>
          <dt className="text-secondary">{name}</dt><dd className="mt-1 text-lg font-semibold tabular-nums">{value}</dd>
        </div>)}
      </dl>
      {report.paused.length>0 && <section className="surface divide-y divide-line px-5">
        <h2 className="section-title py-4">已暂停的事项抽取</h2>
        <p className="py-3 text-sm text-secondary">重试将重新排队，可能产生模型调用费用。最多显示 100 条。</p>
        {report.paused.map(item=><div key={item.version} className="flex items-center justify-between gap-3 py-3">
          <div>
            <strong>{item.key} · 版本 {item.version}</strong>
            <p className="text-secondary">{item.failure} · 已尝试 {item.attempts} 次</p>
          </div>
          <Button size="small" variant="outline" disabled={busy}
            onClick={()=>void update(url,undefined,{action:"retryExtraction",version:item.version})}>重新排队</Button>
        </div>)}
      </section>}
      <section className="surface divide-y divide-line px-5">
        <h2 className="section-title py-4">个人影响规则</h2>
        {report.rules.map(item=><div key={item.name} className="flex items-center justify-between gap-3 py-3">
          <span>{item.name} · {item.enabled?"已启用":"观察中"}</span>
          <Button size="small" variant="outline" disabled={busy} onClick={()=>item.enabled?
            void update(url,undefined,{action:"mode",rule:item.name,enabled:false}):setOpening(item.name)}>
            {item.enabled?"退回观察":"审核启用"}</Button>
        </div>)}
      </section>
      <section className="surface divide-y divide-line px-5">
        <h2 className="section-title py-4">判断样本</h2>
        {!report.samples.length && <p className="py-5 text-muted">暂无样本</p>}
        {report.samples.map(sample=><div className="flex flex-wrap items-center gap-3 py-4" key={sample.id}>
          <div className="min-w-44 flex-1">
            <strong>{sample.topic}</strong>
            <p className="my-1 text-secondary">{sample.rule} · {sample.level} · {sample.reason}</p>
            <p className="text-xs text-muted">{sample.mode} · {time(sample.planned)}{sample.negative?" · 已标记不相关":""}</p>
          </div>
          {["准确","误判"].map(review=><Button size="small" key={review} theme={sample.review===review?"primary":"default"}
            disabled={busy} onClick={()=>void update(url,undefined,{action:"review",id:sample.id,review})}>{review}</Button>)}
        </div>)}
      </section>
      <section className="surface divide-y divide-line px-5">
        <h2 className="section-title py-4">异常与取消</h2>
        {!report.history.length && <p className="py-5 text-muted">暂无记录</p>}
        {report.history.map((item,i)=><div key={i} className="py-3">
          <strong>{String(item.topic??item.purpose)}</strong>
          <p className="text-secondary">{time(Number(item.stamp))} · {item.state==="unknown"?"结果未知":item.state==="failed"?"失败":"已取消"}
            {item.reason?" · "+String(item.reason):""} · 尝试 {String(item.attempts)} 次</p>
        </div>)}
      </section>
    </>}
    <Dialog visible={!!opening} header="启用 QQ 投递" confirmLoading={busy} onClose={()=>setOpening("")}
      onConfirm={()=>void update(url,undefined,{action:"mode",rule:opening,enabled:true})}>
      确认已核对「{opening}」样本，允许向开启推送的用户发送此类提醒？
    </Dialog>
  </>;
}
