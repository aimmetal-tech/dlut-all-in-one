import type { IndexedNotice, NoticeIndex } from "../../notices/index.ts";
import type { Job as NoticeJob } from "../../notices/jobs.ts";
import type { Reference } from "../chat.ts";
import type { Model } from "../model.ts";
import { beijing, day } from "./dates.ts";
import { schedule } from "./facts.ts";
import { enabled } from "./metrics.ts";
import { defaults, followsNotice, preference, type Follow, type Match } from "./match.ts";
import { assessImpact, intervals, validSchool } from "./impact.ts";
import { currentMatter, expire, getImpact, hash, matterOf, updateMatters, type Detail, type Matter } from "./ledger.ts";
import type { PushStore } from "./store.ts";

export function quiet(now:number,expires:number|null,urgent:boolean) {
  const start=Date.parse(beijing(now)+"T00:00:00+08:00");
  const hour=(now-start)/3600000;
  if (hour>=8 && hour<22) return now;
  const morning=start+8*3600000+(hour>=22 ? day : 0);
  if (expires!==null && morning>=expires) return urgent ? now : null;
  return morning;
}

function digest(now:number,times:string[]) {
  return Math.min(...times.map(time=>{
    const at=Date.parse(beijing(now)+"T"+time+":00+08:00");
    return at>=now ? at : at+day;
  }));
}

async function enqueue(store:PushStore,user:string,m:Matter,detail:Detail,active:Follow[],now:number) {
  const {db}=store;
  const binding=await store.binding(user);
  const eligible=detail.rule==="明确关注" ? active.filter(f=>f.qq && (!f.eligibleOnly || detail.eligibility==="满足")) : [defaults];
  const observed=!await enabled(store,detail.rule);
  const reason=detail.level==="不确定" && (!eligible.length || detail.rule!=="明确关注")?"资料不足":observed?"规则观察":!eligible.length?"仅站内":!binding?.enabled?"QQ 未启用":"";
  const {deadlines,events}=schedule(m.facts);
  const end=deadlines.find(d=>d>now) ?? events.map(t=>t.at!).filter(d=>d>now).sort((a,b)=>a-b)[0] ?? m.ends;
  const urgent=eligible.some(f=>f.urgent);
  const initial = Math.min(...eligible.map(f=>digest(now,f.digests)));
  const starts=m.facts.actions.flatMap(a=>a.times.filter(t=>t.kind==="开始" && t.at!==null).map(t=>t.at!));
  const registration=/报名|申请开放|抢报|选课开始/.test(m.facts.topic+" "+m.facts.actions.map(a=>a.text).join(" "));
  const opening=registration && starts.length?Math.min(...starts):
    registration && /即日起|报名已开放|现可报名|开始报名/.test(m.notice.text)?now:null;
  const immediate=detail.priority>=2 || eligible.some(f=>f.instant) || (registration && opening!==null && opening<=now)
    || (end!==null && (initial>=end || end-now<=day));
  const first=immediate || !eligible.length ? now : initial;
  // 审核样本只保存本地理由代码，排除关注原文、学号、课次及聊天记录。
  await db.run(`INSERT INTO evaluations("user",matter,version,rule,level,reason,mode,planned,deadline,stamp)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT("user",matter,version,rule) DO UPDATE SET
    level=excluded.level,reason=excluded.reason,mode=excluded.mode WHERE evaluations.mode!=excluded.mode
    OR evaluations.level!=excluded.level`, user, m.id, m.version, detail.rule, detail.level, detail.codes.join(" · ")||detail.rule, observed?"观察":reason||"QQ", quiet(first,end,urgent)??first, end, now);
  const plans = [{purpose:detail.why,at:first,expires:end}];
  if(opening!==null && opening>now && opening!==first && (!end || opening<end)){
    if(opening<first)plans[0]={purpose:"报名开放",at:opening,expires:end};
    else plans.push({purpose:"报名开放",at:opening,expires:end});
  }
  if (detail.advance && detail.advance>now && detail.advance!==first && (!end || detail.advance<end)) {
    plans.push({purpose:"提前处理",at:detail.advance,expires:end});
  }
  for (const deadline of deadlines) {
    for (const h of new Set(eligible.flatMap(f=>f.hours))) {
      const at=deadline-h*3600000;
      if (at>now && at!==first) plans.push({purpose:"截止前 "+h+" 小时",at,expires:deadline});
    }
  }
  const put=async (...values:unknown[])=>await db.run(`INSERT INTO agenda_queue(id,"user",matter,version,purpose,planned,available,expires,state,reason,binding,stamp)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(id) DO UPDATE SET state=excluded.state,reason=excluded.reason,
    planned=excluded.planned,available=excluded.available,binding=excluded.binding,stamp=excluded.stamp
    WHERE (agenda_queue.state='skipped' AND agenda_queue.reason IN ('仅站内','QQ 未启用','资料不足','规则观察') AND excluded.state='ready')
      OR agenda_queue.state='cancelled' AND agenda_queue.reason IN ('关注已变化','不相关','画像变化','事项变更','推送已暂停','已解绑','已关闭此类','规则观察')`, ...values);
  for (const {purpose,at,expires} of plans) {
    const available=quiet(at,expires,urgent);
    const skip=reason || (available===null ? "安静时段内截止" : "");
    await put(hash([user,m.id,m.version,purpose,expires]),user,m.id,m.version,purpose,at,available??at,expires,
      skip?"skipped":"ready",skip,binding?.version??null,now);
  }
}

async function allowed(store:PushStore,user:string,m:Matter,now:number) {
  const excluded=await store.db.all(`SELECT target FROM outcomes WHERE "user"=$1 AND matter=$2 AND action='不相关'`, user, m.id);
  const {deadlines}=schedule(m.facts);
  return (await store.follows(user,now)).filter(f=>(!f.locked || f.locked===m.id) && !excluded.some(r=>r.target===f.id) &&
    (f.locked===m.id || (m.observed>=f.created && !m.silent) || (m.ends!==null && m.ends>now &&
      (!/报名|缴费|提交|申请/.test(f.text) || !deadlines.length || deadlines.some(d=>d>now)))));
}

async function assess(store:PushStore,index:NoticeIndex,model:Model,user:string,m:Matter,now:number) {
  const {db}=store;
  if (await db.get(`SELECT 1 FROM muted WHERE "user"=$1 AND category=$2`, user, m.facts.category)) return;
  const matches:Detail["matches"]=[];
  const reviewed=new Map<string,number>();
  for (const f of await allowed(store,user,m,now)) {
    const key=[user,f.id,f.revision,m.id,m.version] as const;
    const cached=await db.get(`SELECT result FROM reviews WHERE "user"=$1 AND concern=$2 AND revision=$3 AND matter=$4 AND version=$5`, ...key);
    let review:Match;
    try {
      review=cached ? JSON.parse(String(cached.result)) : await followsNotice(f,m.notice,m.facts,model);
    } catch {
      console.warn("关注语义复核未完成",m.key,m.version);
      continue;
    }
    if (!cached && (await store.follows(user,now)).some(c=>c.id===f.id && c.revision===f.revision)) {
      await db.run(`INSERT INTO reviews VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, ...key, JSON.stringify(review));
    }
    reviewed.set(f.id,f.revision);
    if (review.match) matches.push({...review,id:f.id,text:f.text});
  }
  if (!await currentMatter(store,index,m.id)) return;
  await store.transaction(async ()=>{
    if (!await db.get(`SELECT 1 FROM matters WHERE id=$1 AND version=$2 AND state='open' FOR UPDATE`, m.id, m.version) ||
        await db.get(`SELECT 1 FROM muted WHERE "user"=$1 AND category=$2`, user, m.facts.category)) return;
    const prior=await getImpact(store,user,m.id);
    const scheduledChange=!!prior?.attending && (m.change==="安排取消" ||
      (m.change==="事项变更" && /更换|调整|改为|更改|变更|延期/.test(m.notice.title+" "+m.notice.text)));
    const needsAction=prior?.version!==m.version && (scheduledChange ||
      /重新提交|重新报名|重新确认|须重新|务必重新/.test(m.facts.actions.map(a=>a.text).join(" ")+m.facts.actions.flatMap(a=>a.times.map(t=>t.raw)).join(" ")));
    if (prior?.state==="已处理" && !needsAction) return;
    const active=(await allowed(store,user,m,now)).filter(f=>reviewed.get(f.id)===f.revision && matches.some(r=>r.id===f.id && r.text===f.text));
    const current=matches.filter(r=>active.some(f=>f.id===r.id));
    const profile=await store.profile(user);
    const pref=!m.silent && preference(profile,m.facts);
    const rejected=await db.get(`SELECT 1 FROM outcomes WHERE "user"=$1 AND matter=$2 AND action='不相关' AND target=''`, user, m.id);
    const calendar=(await db.all(`SELECT m.facts FROM impacts i JOIN matters m ON i.matter=m.id WHERE "user"=$1 AND m.id!=$2
      AND m.state='open' AND (attending=1 OR ((m.facts::jsonb->>'category')='考试'
        AND (i.detail::jsonb->>'level')='必办' AND i.state='open'))`, user, m.id))
      .flatMap(r=>intervals(JSON.parse(String(r.facts))));
    const assessment=assessImpact(profile,m.facts,now,!!current.length,!!prior?.attending,calendar);
    const personal=assessment.level==="必办" || assessment.level==="相关" || (prior?.detail.school && assessment.level==="不确定");
    const reopen=(needsAction && prior?.state==="已处理" && (prior.attending || prior.detail.matches.length)) ||
      (prior?.state==="open" && prior.version===m.version && prior.detail.why==="需要重新办理");
    if (assessment.level==="无关" || (!current.length && (!personal && !pref || rejected || m.silent) && !reopen)) {
      if (prior?.state==="open") {
        await store.cancel(user,"关注已变化",m.id,now);
        await db.run(`UPDATE impacts SET state='hidden' WHERE "user"=$1 AND matter=$2`, user, m.id);
      }
      return;
    }
    const reasons=[current.length?"你关注了"+current.map(f=>"「"+f.text+"」").join("、"):"",
      !current.length && pref?"匹配偏好「"+pref+"」":"",...assessment.codes];
    if (reopen) {
      reasons.push(scheduledChange?"已确认的日程发生变化":"已办事项要求重新办理");
      if (assessment.level==="仅建议") assessment.level="相关";
    }
    const exam=m.facts.category==="考试" && assessment.codes.includes("课程匹配");
    const rule=current.length?"明确关注":scheduledChange?"日程变更":exam?"本人考试":
      assessment.level==="仅建议"?"偏好建议":assessment.codes.includes("原文明确要求办理")?"本人义务":
      assessment.codes.some(c=>c.includes("冲突"))?"课表冲突":"课程与年级";
    const summary=m.facts.actions
      .filter(a=>!a.times.length || a.times.some(t=>t.kind!=="原定" && (t.at===null || (t.end??t.at)>now || t.kind==="开始" && (!m.ends||m.ends>now))))
      .map(a=>a.text).join(" · ").slice(0,240);
    const unknown=assessment.eligibility==="信息不足";
    const nextStep=exam?"请核对本人考场和考试时间":
      m.change==="事项变更"?"请按新安排更新日程":
      /报名|申请/.test(m.facts.topic+summary)?"请先核对适用条件，再按对应方式提交":
      /材料|提交|上传/.test(summary)?"请提前准备并提交材料":
      /缴费/.test(summary)?"请核对缴费方式和截止时间":"请核对以下安排";
    const advice=[
      m.change==="安排取消"?"取消原安排，请核对最新通知。":summary?nextStep+"。"+summary:"请查看原文和所列附件，核对办理要求。",
      unknown?"请先核实资格。"+assessment.codes.filter(c=>/待核实|待更新/.test(c)).join("、"):"",
      assessment.codes.some(c=>c.includes("冲突"))?"与已知日程冲突，建议尽早联系通知中的负责部门。":"",
    ].filter(Boolean).join("\n");
    const detail:Detail={...assessment,rule,summary,advice,matches:current,why:reopen && !scheduledChange?"需要重新办理":m.change,
      reason:reasons.filter(Boolean).join(" · "),
      priority:exam || assessment.level==="必办"?3:
        m.change==="事项变更" || m.change==="安排取消"?2:current.length?1:0,
    };
    if (prior && prior.version!==m.version) await store.cancel(user,"事项变更",m.id,now);
    if (prior && prior.detail.eligibility!==detail.eligibility) await store.cancel(user,"画像变化",m.id,now);
    await db.run(`INSERT INTO impacts("user",matter,version,detail,state,created) VALUES ($1,$2,$3,$4,'open',$5)
      ON CONFLICT("user",matter) DO UPDATE SET version=excluded.version,detail=excluded.detail,state='open',
      snooze=CASE WHEN impacts.version=excluded.version THEN impacts.snooze END,
      seen=CASE WHEN impacts.version=excluded.version THEN impacts.seen END`, user, m.id, m.version, JSON.stringify(detail), now);
    for (const f of active) if (f.once && (!f.eligibleOnly || detail.eligibility==="满足")) await db.run(`UPDATE follows SET locked=$1 WHERE id=$2 AND locked IS NULL`, m.id, f.id);
    await enqueue(store,user,m,detail,active,now);
  });
}

export async function processEvents(store:PushStore,index:NoticeIndex,model:Model,now=Date.now(),target?:string|NoticeJob) {
  const key = typeof target==="string" ? target : target?.key;
  const {db}=store;
  const users=await db.all(`SELECT "user" FROM profiles UNION SELECT "user" FROM follows UNION SELECT "user" FROM impacts`);
  await store.transaction(async ()=>await expire(store,now));
  if (!users.length) return;
  await updateMatters(store,index,model,now,target);
  await store.transaction(async ()=>await expire(store,now));
  const matters=(await db.all(`SELECT * FROM matters WHERE state='open' AND ($1::text IS NULL OR id IN (SELECT matter FROM matter_sources WHERE key=$1)) ORDER BY silent,observed,ends,id`,key??null)).map(matterOf);
  for (const m of matters) {
    if (!await currentMatter(store,index,m.id)) continue;
    for (const {user} of users) await assess(store,index,model,String(user),m,now);
  }
}

export function reference(n: IndexedNotice, number: number): Reference {
  return { key: n.key, version:n.version, date: n.date, title: n.title, files: n.attachments.map(a => a.name), number };
}

export async function outgoing(store: PushStore, bot: string, qq: string, user: string, question: string | null,
  refs: Reference[], text: string, now: number, publicAnswer?:string) {
  const id = crypto.randomUUID();
  await store.db.run(`INSERT INTO messages(id,"user",bot,qq,question,refs,state,stamp,public_answer)
    VALUES($1,$2,$3,$4,$5,$6,'sending',$7,$8)`, id, user, bot, qq, question, JSON.stringify(refs), now, publicAnswer??null);
  return { id, qq, text };
}

type Job = {id:string;user:string;matter:string;version:number;purpose:string;expires:number|null;qq:string;binding:string};
export async function claim(store:PushStore,index:NoticeIndex,bot:string,now=Date.now()) {
  const {db}=store;
  return await store.transaction(async ()=>{
    await db.run("SELECT pg_advisory_xact_lock(12092160)");
    await expire(store,now);
    const jobs=await db.all(`SELECT q.*,b.qq FROM agenda_queue q JOIN bindings b ON q."user"=b."user" AND q.binding=b.version
      JOIN impacts i ON i."user"=q."user" AND i.matter=q.matter
      WHERE q.state='ready' AND q.available<=$1 AND b.bot=$2 AND b.enabled=1
      AND NOT EXISTS(SELECT 1 FROM agenda_queue busy WHERE busy."user"=q."user" AND busy.state='sending')
      ORDER BY (i.detail::jsonb->>'priority') DESC,q.expires IS NULL,q.expires,q.available,q.id FOR UPDATE OF q`, now, bot) as Job[];
    const selected=new Map<string,{job:Job;m:Matter;detail:Detail}>();
    let user="";
    for (const job of jobs) {
      if (user && user!==job.user) continue;
      const update=async (state:string,why:string)=>await db.run(`UPDATE agenda_queue SET state=$1,reason=$2,stamp=$3 WHERE id=$4`, state, why, now, job.id);
      const row=await db.get(`SELECT * FROM matters WHERE id=$1 AND version=$2 AND state='open'`, job.matter, job.version);
      const impact=await getImpact(store,job.user,job.matter);
      if (!row || !impact || impact.state!=="open" || impact.version!==job.version) {
        await update("cancelled","事项失效");
        continue;
      }
      const m=matterOf(row);
      if (!await currentMatter(store,index,m.id)) {
        continue;
      }
      const {detail}=impact;
      const profile=await store.profile(job.user);
      if (detail.profileVersion!==profile.revision || (detail.school && !validSchool(profile,now) && detail.eligibility==="满足") ||
          (detail.rule!=="明确关注" && detail.eligibility!=="满足")) {
        await update("cancelled","画像变化");
        continue;
      }
      const active=(await allowed(store,job.user,m,now)).filter(f=>f.qq && (!f.eligibleOnly || detail.eligibility==="满足") && detail.matches.some(r=>r.id===f.id));
      if (!await enabled(store,detail.rule) || (detail.rule==="明确关注" && !active.length)) {
        await update("cancelled","关注已变化");
        continue;
      }
      const due=quiet(now,job.expires,active.some(f=>f.urgent));
      if (due===null) await update("skipped","安静时段内截止");
      else if (due>now) await db.run(`UPDATE agenda_queue SET available=$1 WHERE id=$2`, due, job.id);
      else if (selected.has(m.id)) await update("skipped","合并同一事项");
      else if (selected.size===3) continue;
      else {
        user=job.user;
        selected.set(m.id,{job,m,detail});
      }
    }
    if (!selected.size) return;
    const items=[...selected.values()];
    const refs=items.map(({m},i)=>reference(m.notice,i+1));
    const text=items.map(({m,detail,job},i)=>{
      const actions=m.facts.actions.filter(a=>!a.times.length||a.times.some(t=>t.kind!=="原定" && (!t.at||(t.end??t.at)>now)));
      const when=actions.flatMap(a=>a.times.filter(t=>t.kind!=="原定"&&(!t.at||(t.end??t.at)>now)).map(t=>
        (actions.length>1?a.text.slice(0,55)+" · ":"")+t.kind+" "+t.raw));
      return [(items.length>1?(i+1)+". ":"")+m.facts.topic,detail.reason+" · "+job.purpose,
        detail.advice,...new Set(when),m.notice.attachments.map(f=>f.name).slice(0,3).join("、"),m.notice.url].filter(Boolean).join("\n");
    }).join("\n\n");
    const result=await outgoing(store,bot,items[0].job.qq,user,refs.map(r=>r.title).join("、"),refs,text,now);
    for (const {job} of items) {
      await db.run(`UPDATE agenda_queue SET state='sending',batch=$1,attempts=attempts+1,stamp=$2 WHERE id=$3`, result.id, now, job.id);
      await db.run(`INSERT INTO deliveries VALUES($1,$2,$3,'sending',$4,NULL)`, user, job.id, result.id, now);
    }
    return result;
  });
}

export async function receipt(store:PushStore,bot:string,id:string,status:"sent"|"failed"|"unknown",message:string|null,now=Date.now()) {
  const {db}=store;
  await store.transaction(async ()=>{
    const row=await db.get(`SELECT * FROM messages WHERE id=$1 AND bot=$2 FOR UPDATE`, id, bot);
    if (!row || row.state==="sent" || row.state==="failed" || (row.state==="unknown" && status!=="sent")) return;
    await db.run(`UPDATE messages SET message=$1,state=$2,stamp=$3 WHERE id=$4`, message, status, now, id);
    if(status==="sent" && row.question!==null) await db.run(`UPDATE messages SET public_answer=NULL
      WHERE "user"=$1 AND bot=$2 AND qq=$3 AND id<>$4 AND state='sent' AND public_answer IS NOT NULL`,row.user,bot,row.qq,id);
    else await db.run("UPDATE messages SET public_answer=NULL WHERE id=$1",id);
    await db.run(`UPDATE deliveries SET state=$1,received=$2 WHERE batch=$3`, status, now, id);
    await db.run(`UPDATE agenda_queue SET state=CASE WHEN $1='failed' AND attempts<3
      AND EXISTS(SELECT 1 FROM impacts WHERE "user"=agenda_queue."user" AND matter=agenda_queue.matter
        AND version=agenda_queue.version AND state='open')
      AND EXISTS(SELECT 1 FROM bindings WHERE version=agenda_queue.binding AND enabled=1)
      THEN 'ready' ELSE $2 END,available=$3,stamp=$4,reason='' WHERE batch=$5`, status, status, now+60000, now, id);
  });
}
