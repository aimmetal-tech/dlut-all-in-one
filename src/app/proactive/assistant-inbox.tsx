"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Button, Dialog, Drawer, Loading, Tag } from "tdesign-react/lib";
import { AddIcon, RefreshIcon, TaskCheckedIcon } from "tdesign-icons-react";
import { useSiteUser } from "@/components/site-session";
import { siteFetch } from "@/lib/site/navigation";
import { noticePath } from "@/lib/notices/feed";
import { defaults, type Follow, type Profile } from "@/lib/agent/proactive/match";
import type { inbox } from "@/lib/agent/proactive/inbox";
import type { Citation } from "@/lib/agent/chat";
import Administration from "./administration";
import CitationPreview from "../agent/citation-preview";

type Card = Awaited<ReturnType<typeof inbox>>["cards"][number];
type History = {stamp:number;topic:string;reason:string;action?:string;purpose?:string;state:string;planned:number;attempts?:number};
type Data = Omit<Profile,"term"> & {learning:boolean;suggestions:{topic:string;days:number}[];term?:{start:string;end:string;courses:string[]};fresh:boolean;cards:Card[];muted:string[];history:History[];follows:Follow[];qq?:string;enabled:boolean;today:string;now:number};
const field="mt-1 block w-full rounded-md border border-control bg-surface px-3 py-2 text-sm text-ink";
const block="surface p-4 sm:p-6";
const plain="text-sm text-brand hover:underline";
const states:Record<string,string>={ready:"待发送",sending:"发送中",unknown:"结果未知",skipped:"已跳过",sent:"已发送",
  failed:"发送失败",cancelled:"已取消",expired:"已过期",outcome:"已记录"};
const time=(value:number)=>new Date(value).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",month:"numeric",
  day:"numeric",hour:"2-digit",minute:"2-digit",hour12:false});
const split=(value:FormDataEntryValue|null)=>String(value??"").split(/[,，、\n]/).map(s=>s.trim()).filter(Boolean);

function HistoryList({items}:{items:History[]}) {
  return <ul className="surface divide-y divide-line px-5">{items.length===0 && <li className="py-12 text-center text-muted">暂无记录</li>}
    {items.map((item,i)=><li className="flex flex-wrap justify-between gap-3 py-4" key={i}>
      <div><strong>{item.topic}</strong>
        <div className="mt-1 text-secondary">{[item.action??item.purpose,item.reason,item.action==="稍后" && item.planned && time(item.planned),item.attempts && "尝试 "+item.attempts+" 次"].filter(Boolean).join(" · ")}</div>
      </div>
      <div className="text-right"><span className={["failed","unknown"].includes(item.state)?"text-danger":"text-secondary"}>{states[item.state]}</span>
        <div className="mt-1 text-xs text-muted">{time(item.state==="ready"?item.planned:item.stamp)}</div></div>
    </li>)}
  </ul>;
}

export default function AssistantInbox() {
  const {admin}=useSiteUser();
  const [tab,setTab]=useState("收件箱");
  const [filter,setFilter]=useState("全部");
  const [data,setData]=useState<Data>();
  const [adminVersion,setAdminVersion]=useState(0);
  const [busy,setBusy]=useState(true);
  const [error,setError]=useState("");
  const [edit,setEdit]=useState<Follow|null>();
  const [preview,setPreview]=useState<Citation>();
  const [later,setLater]=useState<Card>();
  const [confirm,setConfirm]=useState<{title:string;body:Record<string,unknown>}>();
  const request=useRef<AbortController|null>(null);
  const tabs=["收件箱","我的关注","提醒历史","偏好与记忆",...(admin?["投递管理"]:[])];

  async function load(input?:Record<string,unknown>,adminView=false) {
    if (adminView) {setAdminVersion(v=>v+1);return;}
    request.current?.abort();
    const controller=new AbortController();
    request.current=controller;
    const {signal}=controller;
    setBusy(true);
    setError("");
    try {
      const result=await siteFetch("/api/agent/proactive?inbox=1",
        input ? {method:"POST",body:JSON.stringify(input),headers:{"content-type":"application/json"},signal}:{signal,cache:"no-store"});
      const value=await result.json();
      if (signal.aborted) return;
      if (!result.ok) return setError(value.error);
      setData(value);
      if(input)window.dispatchEvent(new Event("dlut-inbox-change"));
      setConfirm(undefined);
      setEdit(undefined);
      setLater(undefined);
    } catch {
      if (!signal.aborted) setError("无法更新主动助手，请刷新重试。");
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }
  async function syncSchool() {
    setBusy(true);
    setError("");
    try {
      const r=await siteFetch("/api/campus/profile",{headers:{"X-Campus-Refresh":"1","X-Assistant-Sync":"1"}});
      if (!r.ok) return setError("无法同步，请检查大工登录和教务连接。");
      await load();
    } catch {
      setError("教务资料同步失败。");
    } finally {setBusy(false);}
  }
  useEffect(()=>{
    const timer=setTimeout(()=>void load(),0);
    return ()=>{clearTimeout(timer);request.current?.abort();};
  },[]);
  useEffect(()=>{
    if(tab!=="收件箱" || edit!==undefined || later || confirm || preview || busy)return;
    const controller=new AbortController();
    const refresh=async()=>{
      if(document.hidden)return;
      try {
        const result=await siteFetch("/api/agent/proactive?inbox=1",{signal:controller.signal,cache:"no-store"});
        if(result.ok) {
          const next=await result.json();
          if(!controller.signal.aborted)setData(next);
        }
      } catch {
        // 静默刷新失败保留在读的卡片，手动刷新仍显示错误。
      }
    };
    const timer=setInterval(refresh,60_000);
    document.addEventListener("visibilitychange",refresh);
    return ()=>{clearInterval(timer);controller.abort();document.removeEventListener("visibilitychange",refresh);};
  },[tab,edit,later,confirm,preview,busy]);
  const op=(c:Card,operation:string,target="")=>({action:"outcome",id:c.id,version:c.version,operation,target});
  function open(c:Card,n=c.notice) {
    setPreview({number:1,title:n.title,date:n.date,href:noticePath(n.url)??n.url,files:[],snippet:c.facts.evidence[0].text});
    if (!c.seen) void load(op(c,"已读"));
  }
  const shown=data?.cards.filter(c=>filter==="全部" || (filter==="临近截止" ? c.facts.actions.some(a=>a.times.some(t=>t.kind==="截止" && t.at && t.at>data.now && t.at<=data.now+3*86400000))
    :filter==="重大变更"?c.change!=="首次发现":filter==="待确认"?c.detail.level==="不确定":c.detail.level==="仅建议"));
  return <div className="mx-auto max-w-[1000px] space-y-4 text-sm">
    <div className="flex items-center justify-between gap-2">
      <h1 className="text-xl font-semibold">主动助手</h1>
      <div className="flex items-center gap-2">
        <Button shape="square" theme="default" variant="text" aria-label="刷新" icon={<RefreshIcon/>}
          disabled={busy} onClick={()=>void load(undefined,tab==="投递管理")}/>
        <Link className="rounded-md bg-brand px-4 py-2 font-medium text-white dark:text-surface" href="/agent">和助手聊聊</Link>
      </div>
    </div>
    <nav aria-label="主动助手" className="flex flex-wrap justify-between gap-x-2 border-b border-line text-[13px] sm:justify-start sm:gap-x-6 sm:text-sm">
      {tabs.map(t=><button key={t} disabled={busy} aria-current={t===tab?"page":undefined}
        className={"shrink-0 border-b-2 py-3 "+(t===tab?"border-brand font-semibold text-brand":"border-transparent text-secondary hover:text-brand")}
        onClick={()=>setTab(t)}>{t}</button>)}
    </nav>
    {error && <p role="alert" className="text-danger">{error}</p>}
    {!data && busy && <Loading text="正在加载…" />}
    {data && tab==="收件箱" && <>
      <div className="flex flex-wrap justify-between gap-0.5 text-[13px] sm:justify-start sm:gap-2 sm:text-sm">{["全部","临近截止","重大变更","待确认","建议"].map(f=>
        <button key={f} aria-pressed={filter===f} onClick={()=>setFilter(f)}
          className={"rounded-full px-1.5 py-2 sm:px-3 "+(filter===f?"bg-accent-soft font-medium text-brand":"text-secondary hover:bg-hover")}>
          {f}{f==="全部"?" "+data.cards.length:""}</button>)}</div>
      {["全部","建议"].includes(filter) && data.suggestions.map(s=><article className={block+" flex flex-wrap items-center gap-3"} key={s.topic}>
        <div className="basis-full sm:basis-auto sm:flex-1">
          <strong className="text-base">要关注「{s.topic}」吗？</strong>
          <p className="mt-1 text-secondary">近 30 天有 {s.days} 天关注过这个主题</p>
        </div>
        <Button disabled={busy} onClick={()=>void load({action:"suggestion",topic:s.topic,accept:true})}>确认关注</Button>
        <button className="text-secondary" disabled={busy} onClick={()=>void load({action:"suggestion",topic:s.topic,accept:false})}>忽略</button>
      </article>)}
      {!shown?.length && !(["全部","建议"].includes(filter) && data.suggestions.length) && <section className="surface flex flex-col items-center gap-3 py-16">
        <TaskCheckedIcon size={42} className="text-brand"/><h2 className="text-base font-medium">暂无待办</h2>
        <button className={plain} onClick={()=>setEdit(null)}>添加关注</button></section>}
      {shown?.map(c=><article className={block} key={c.id}>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Tag theme={c.detail.priority>=2?"warning":"primary"} variant="light">{c.detail.level}</Tag>
          <span className="text-secondary">{c.detail.why}</span>
          {!c.seen && <span className="size-2 rounded-full bg-brand" aria-label="未读"/>}
          {c.next && <span className="ml-auto text-xs text-muted">{time(c.next)} 提醒</span>}
        </div>
        <h2 className="section-title wrap-anywhere">{c.facts.topic}</h2>
        <p className="my-2 text-secondary">{c.detail.reason}</p>
        {c.detail.advice && <p className="my-2 whitespace-pre-line leading-6">{c.detail.advice}</p>}
        {c.facts.actions.map((a,i)=><div key={i} className="my-2 leading-6 wrap-anywhere">
          {c.detail.advice ? null : a.text}
          <div className="flex flex-wrap gap-x-4 text-sm font-medium">
            {[...new Set(a.times.filter(t=>t.kind!=="原定").map(t=>t.kind+" "+t.raw))].map(t=>
              <span key={t} className={t.startsWith("截止")?"text-danger":"text-secondary"}>{t}</span>)}
          </div>
        </div>)}
        <div className="my-4 rounded-lg bg-subtle p-3 leading-6 text-secondary">
          {[...new Set([...c.detail.matches.flatMap(m=>m.evidence),c.facts.evidence[0].text])]
            .filter(q=>q!==c.facts.topic && !c.facts.actions.some(a=>a.text===q)).slice(0,2)
            .map(q=><p key={q} className="line-clamp-3 wrap-anywhere">{q}</p>)}
          {c.sources.map(s=><button key={String(s.key)} className={"mt-1 block text-left "+plain}
            onClick={()=>open(c,{...c.notice,url:String(s.url),title:String(s.title),date:String(s.date)})}>
            {String(s.date)} · {String(s.title)} ↗</button>)}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button disabled={busy} onClick={()=>void load(op(c,"已处理"))}>已处理</Button>
          <Button theme="default" disabled={busy} onClick={()=>setLater(c)}>稍后</Button>
          <button className={plain} disabled={busy} onClick={()=>void load(op(c,c.attending?"取消参加":"会参加"))}>
            {c.attending?"移出日程":"已报名／会参加"}</button>
          <div className="flex basis-full items-center gap-4 sm:basis-auto sm:ml-auto">
          {c.detail.matches.length>1 ? <select aria-label="标记不相关的关注" value="" disabled={busy}
            onChange={e=>void load(op(c,"不相关",e.target.value))}>
            <option value="" disabled>不相关</option>{c.detail.matches.map(f=><option key={f.id} value={f.id}>{f.text}</option>)}</select>
            : <button className="text-secondary" disabled={busy} onClick={()=>void load(op(c,"不相关",c.detail.matches[0]?.id))}>不相关</button>}
          <button className="py-2 text-secondary" disabled={busy} onClick={()=>setConfirm({title:"关闭全部「"+c.facts.category+"」提醒",body:op(c,"关闭此类")})}>关闭此类</button>
          </div>
        </div>
      </article>)}
    </>}
    {data && tab==="我的关注" && <section className={block}>
      <div className="mb-3 flex items-center justify-between"><h2 className="section-title">我的关注</h2>
        <Button icon={<AddIcon/>} onClick={()=>setEdit(null)}>添加关注</Button></div>
      {!data.follows.length && <p className="py-8 text-center text-muted">暂无关注事项</p>}
      {data.follows.map(f=><div className="flex flex-wrap items-center gap-3 border-t border-line py-4" key={f.id}>
        <div className="min-w-48 flex-1 wrap-anywhere"><strong>{f.text}</strong>
          <div className="mt-1 text-secondary">{[f.source==="user"?"本人设置":"已接受建议",f.once?"仅下一件":"持续关注",
            f.until && "截至 "+f.until,f.qq?f.instant?"即时提醒":f.digests.join("、")+" 汇总":"仅站内",f.hours.length && "提前 "+f.hours.join("、")+" 小时",
            f.status==="finished"?"已结束":f.status==="paused"?"已暂停":""].filter(Boolean).join(" · ")}</div></div>
        {f.status!=="finished" && <button className={plain} disabled={busy} onClick={()=>void load({action:"pause",id:f.id,enabled:f.status==="paused"})}>
          {f.status==="paused"?"恢复":"暂停"}</button>}
        <button className={plain} onClick={()=>setEdit(f)}>编辑</button>
        <button className="text-danger" onClick={()=>setConfirm({title:"取消关注「"+f.text+"」并停止相关提醒",body:{action:"remove",id:f.id}})}>取消关注</button>
      </div>)}
      {data.muted.map(category=><button className={"mr-3 "+plain} key={category}
        onClick={()=>void load({action:"unmute",id:category})}>恢复「{category}」提醒</button>)}
    </section>}
    {tab==="提醒历史" && data && <HistoryList items={data.history}/>}
    {tab==="投递管理" && admin && <Administration key={adminVersion}/>}
    {tab==="偏好与记忆" && data && <>
      <form className={block+" space-y-4"} onSubmit={e=>{
        e.preventDefault(); void load({action:"preferences",...Object.fromEntries(new FormData(e.currentTarget))});
      }}>
        <h2 className="section-title">本人设置{data.year && <span className="ml-2 text-sm text-secondary">{data.year} 级</span>}</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          <label>培养层次<select className={field} name="level" defaultValue={data.level}><option value="">未设置</option>
            {["本科生","硕士生","博士生","研究生"].map(l=><option key={l}>{l}</option>)}</select></label>
          <label>校区<select name="campus" className={field} defaultValue={data.campus}>
            <option value="">未设置</option>{["开发区校区","主校区","凌水校区","盘锦校区"].map(c=><option key={c}>{c}</option>)}
          </select></label>
          <label>专业<input className={field} name="major" maxLength={60} defaultValue={data.major}/></label>
        </div>
        <label className="block">偏好关键词<input className={field} name="preferences" maxLength={200} defaultValue={data.preferences} placeholder="多个关键词用逗号分隔"/></label>
        <Button type="submit" disabled={busy}>保存偏好</Button>
      </form>
      <section className={block+" space-y-4"}>
        <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="section-title">教务同步</h2>
          {data.synced ? <div className="flex gap-4">
            <button className={plain} disabled={busy} onClick={()=>void syncSchool()}>刷新课表</button>
            <button className="text-danger" onClick={()=>setConfirm({title:"停止课表同步并删除课程快照",body:{action:"school",enabled:false}})}>停止并删除</button>
          </div> : <button disabled={busy} className={plain} onClick={()=>void load({action:"school",enabled:true})}>开启同步</button>}
        </div>
        {data.synced && data.updated>0 && <div>
          <div className="mb-2 font-medium">{data.year && data.year+" 级 · "}{time(data.updated)} 更新 · {data.fresh?"有效":"已过期"}</div>
          {data.term && <p className="leading-6">{data.term.start} 至 {data.term.end}<br/>{data.term.courses.join("、")}</p>}
        </div>}
        <p className="text-secondary">登录大工后按学号前四位识别入学年份。课表单独授权，24 小时后或学期结束时失效。</p>
      </section>
      <section className={block}>
        <div className="flex items-center justify-between"><h2 className="section-title">关注建议</h2>
          <button className={plain} disabled={busy} onClick={()=>data.learning?
            setConfirm({title:"关闭行为学习并清除主题统计？",body:{action:"learning",enabled:false}}):
            void load({action:"learning",enabled:true})}>{data.learning?"关闭并清除":"开启行为学习"}</button>
        </div>
        <p className="mt-3 text-secondary">仅按主题统计最近 30 天的提问、搜索和处置，不额外保存原文。</p>
      </section>
      <Link href="/account" className={block+" flex justify-between"}>QQ 私聊推送<span className="text-brand">{data.enabled?"已开启":data.qq?"已暂停":"去绑定"} →</span></Link>
      <button className="text-danger" onClick={()=>setConfirm({title:"清除本人所有关注、偏好、教务快照和提醒记录，并暂停 QQ 推送？此操作无法恢复。",body:{action:"clear",confirm:true}})}>清除主动助手数据</button>
    </>}
    <Dialog visible={edit!==undefined} header={edit?"编辑关注":"添加关注"} width="min(480px, calc(100vw - 32px))"
      footer={false} onClose={()=>setEdit(undefined)} destroyOnClose>
      {edit!==undefined && <form className="space-y-3 text-sm" onSubmit={e=>{
        e.preventDefault();
        const f=new FormData(e.currentTarget);
        void load({action:"follow",id:edit?.id??"",text:f.get("text"),until:f.get("until"),once:f.has("once"),
          policy:{include:split(f.get("include")),exclude:split(f.get("exclude")),digests:split(f.get("digests")),
            hours:split(f.get("hours")).map(Number),urgent:f.has("urgent"),qq:f.has("qq"),instant:f.has("instant"),eligibleOnly:f.has("eligibleOnly")}});
      }}>
        <label className="block">关注主题<input required minLength={2} maxLength={200} className={field} name="text" defaultValue={edit?.text}/></label>
        <div className="grid grid-cols-2 gap-3">{[["include","包含条件"],["exclude","排除条件"],["digests","汇总时段"],["hours","截止前提醒（小时）"]].map(([name,label])=>
          <label key={name}>{label}<input name={name} className={field} placeholder="多项用逗号分隔"
            defaultValue={(edit??defaults)[name as "include"|"exclude"|"digests"|"hours"].join("，")}/></label>)}</div>
        <label className="block">有效期至<input name="until" type="date" min={data?.today} className={field} defaultValue={edit?.until}/></label>
        <div className="flex flex-wrap gap-3">
          <label><input type="checkbox" name="once" defaultChecked={edit?.once}/> 仅下一件</label>
          <label><input type="checkbox" name="qq" defaultChecked={edit?.qq??true}/> QQ 提醒</label>
          <label><input type="checkbox" name="instant" defaultChecked={edit?.instant}/> 命中即提醒</label>
          <label><input type="checkbox" name="eligibleOnly" defaultChecked={edit?.eligibleOnly}/> 仅确认符合条件时推送</label>
          <label><input type="checkbox" name="urgent" defaultChecked={edit?.urgent}/> 紧急时允许夜间提醒</label>
        </div>
        {error && <p role="alert" className="text-danger">{error}</p>}
        <Button type="submit" disabled={busy}>保存关注</Button>
      </form>}
    </Dialog>
    <Dialog visible={!!confirm} header={confirm?.title} onClose={()=>setConfirm(undefined)} confirmLoading={busy}
      onConfirm={()=>void load(confirm!.body)} confirmBtn={{content:"确认",theme:"danger"}}/>
    <Dialog visible={!!later} header="稍后提醒" footer={false} onClose={()=>setLater(undefined)}>
      {later && <form className="space-y-3" onSubmit={e=>{
        e.preventDefault();const value=new FormData(e.currentTarget).get("time");
        void load(op(later,"稍后",String(Date.parse(value+":00+08:00"))));
      }}>
        <label>{later.next?"调整下次提醒（北京时间）":"重新显示待办（北京时间）"}<input className={field} name="time" type="datetime-local" required
          min={new Date(Math.max(later.next??0,data!.now)+8*3600000+60000).toISOString().slice(0,16)}/></label>
        {error && <p role="alert" className="text-danger">{error}</p>}
        <Button type="submit" disabled={busy}>确认时间</Button>
      </form>}
    </Dialog>
    <Drawer visible={!!preview} header={false} footer={false} size="min(620px, 100vw)" onClose={()=>setPreview(undefined)} destroyOnClose>
      {preview && <div className="flex h-full [&>aside]:w-full"><CitationPreview source={preview} sources={[preview]} select={setPreview} close={()=>setPreview(undefined)}/></div>}
    </Drawer>
  </div>;
}
