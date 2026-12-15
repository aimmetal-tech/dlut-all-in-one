import type { IndexedNotice, NoticeIndex } from "../../notices/index.ts";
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

function enqueue(store:PushStore,user:string,m:Matter,detail:Detail,active:Follow[],now:number) {
  const {db}=store;
  const binding=store.binding(user);
  const eligible=detail.rule==="明确关注" ? active.filter(f=>f.qq) : [defaults];
  const observed=!enabled(store,detail.rule);
  const reason=detail.level==="不确定"?"资料不足":observed?"规则观察":!eligible.length?"仅站内":!binding?.enabled?"QQ 未启用":"";
  const {deadlines,events}=schedule(m.facts);
  const end=deadlines.find(d=>d>now) ?? events.map(t=>t.at!).filter(d=>d>now).sort((a,b)=>a-b)[0] ?? m.ends;
  const urgent=eligible.some(f=>f.urgent);
  const initial = Math.min(...eligible.map(f=>digest(now,f.digests)));
  const first=detail.priority>=2 || !eligible.length || (end!==null && initial>=end) ? now : initial;
  // 审核样本只保存本地理由代码，排除关注原文、学号、课次及聊天记录。
  db.prepare(`INSERT INTO evaluations(user,matter,version,rule,level,reason,mode,planned,deadline,stamp)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user,matter,version,rule) DO UPDATE SET
    level=excluded.level,reason=excluded.reason,mode=excluded.mode WHERE evaluations.mode!=excluded.mode
    OR evaluations.level!=excluded.level`).run(user,m.id,m.version,detail.rule,detail.level,
    detail.codes.join(" · ")||detail.rule,observed?"观察":reason||"QQ",quiet(first,end,urgent)??first,end,now);
  const plans = [{purpose:detail.why,at:first,expires:end}];
  if (detail.advance && detail.advance>now && detail.advance!==first && (!end || detail.advance<end)) {
    plans.push({purpose:"提前处理",at:detail.advance,expires:end});
  }
  for (const deadline of deadlines) {
    for (const h of new Set(eligible.flatMap(f=>f.hours))) {
      const at=deadline-h*3600000;
      if (at>now && at!==first) plans.push({purpose:"截止前 "+h+" 小时",at,expires:deadline});
    }
  }
  const put=db.prepare(`INSERT INTO agenda_queue(id,user,matter,version,purpose,planned,available,expires,state,reason,binding,stamp)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,reason=excluded.reason,
    planned=excluded.planned,available=excluded.available,binding=excluded.binding,stamp=excluded.stamp
    WHERE (agenda_queue.state='skipped' AND agenda_queue.reason IN ('仅站内','QQ 未启用','资料不足','规则观察') AND excluded.state='ready')
      OR agenda_queue.state='cancelled' AND agenda_queue.reason IN ('关注已变化','不相关','画像变化','事项变更','推送已暂停','已解绑','已关闭此类','规则观察')`);
  for (const {purpose,at,expires} of plans) {
    const available=quiet(at,expires,urgent);
    const skip=reason || (available===null ? "安静时段内截止" : "");
    put.run(hash([user,m.id,m.version,purpose,expires]),user,m.id,m.version,purpose,at,available??at,expires,
      skip?"skipped":"ready",skip,binding?.version??null,now);
  }
}

function allowed(store:PushStore,user:string,m:Matter,now:number) {
  const excluded=store.db.prepare("SELECT target FROM outcomes WHERE user=? AND matter=? AND action='不相关'").all(user,m.id);
  const {deadlines}=schedule(m.facts);
  return store.follows(user,now).filter(f=>(!f.locked || f.locked===m.id) && !excluded.some(r=>r.target===f.id) &&
    (f.locked===m.id || (m.observed>=f.created && !m.silent) || (m.ends!==null && m.ends>now &&
      (!/报名|缴费|提交|申请/.test(f.text) || !deadlines.length || deadlines.some(d=>d>now)))));
}

async function assess(store:PushStore,index:NoticeIndex,model:Model,user:string,m:Matter,now:number) {
  const {db}=store;
  if (db.prepare("SELECT 1 FROM muted WHERE user=? AND category=?").get(user,m.facts.category)) return;
  const matches:Detail["matches"]=[];
  const reviewed=new Map<string,number>();
  for (const f of allowed(store,user,m,now)) {
    const key=[user,f.id,f.revision,m.id,m.version] as const;
    const cached=db.prepare("SELECT result FROM reviews WHERE user=? AND concern=? AND revision=? AND matter=? AND version=?").get(...key);
    let review:Match;
    try {
      review=cached ? JSON.parse(String(cached.result)) : await followsNotice(f,m.notice,m.facts,model);
    } catch {
      console.warn("关注语义复核未完成",m.key,m.version);
      continue;
    }
    if (!cached && store.follows(user,now).some(c=>c.id===f.id && c.revision===f.revision)) {
      db.prepare("INSERT OR IGNORE INTO reviews VALUES(?,?,?,?,?,?)").run(...key,JSON.stringify(review));
    }
    reviewed.set(f.id,f.revision);
    if (review.match) matches.push({...review,id:f.id,text:f.text});
  }
  if (!currentMatter(store,index,m.id)) return;
  store.transaction(()=>{
    if (!db.prepare("SELECT 1 FROM matters WHERE id=? AND version=? AND state='open'").get(m.id,m.version) ||
        db.prepare("SELECT 1 FROM muted WHERE user=? AND category=?").get(user,m.facts.category)) return;
    const prior=getImpact(store,user,m.id);
    const scheduledChange=!!prior?.attending && (m.change==="安排取消" ||
      (m.change==="事项变更" && /更换|调整|改为|更改|变更|延期/.test(m.notice.title+" "+m.notice.text)));
    const needsAction=prior?.version!==m.version && (scheduledChange ||
      /重新提交|重新报名|重新确认|须重新|务必重新/.test(m.facts.actions.map(a=>a.text).join(" ")+m.facts.actions.flatMap(a=>a.times.map(t=>t.raw)).join(" ")));
    if (prior?.state==="已处理" && !needsAction) return;
    const active=allowed(store,user,m,now).filter(f=>reviewed.get(f.id)===f.revision && matches.some(r=>r.id===f.id && r.text===f.text));
    const current=matches.filter(r=>active.some(f=>f.id===r.id));
    const profile=store.profile(user);
    const pref=!m.silent && preference(profile,m.facts);
    const rejected=db.prepare("SELECT 1 FROM outcomes WHERE user=? AND matter=? AND action='不相关' AND target=''").get(user,m.id);
    const calendar=db.prepare(`SELECT m.facts FROM impacts i JOIN matters m ON i.matter=m.id WHERE user=? AND m.id!=?
      AND m.state='open' AND (attending OR (json_extract(m.facts,'$.category')='考试'
        AND json_extract(i.detail,'$.level')='必办' AND i.state='open'))`).all(user,m.id)
      .flatMap(r=>intervals(JSON.parse(String(r.facts))));
    const assessment=assessImpact(profile,m.facts,now,!!current.length,!!prior?.attending,calendar);
    const personal=assessment.level==="必办" || assessment.level==="相关" || (prior?.detail.school && assessment.level==="不确定");
    const reopen=(needsAction && prior?.state==="已处理" && (prior.attending || prior.detail.matches.length)) ||
      (prior?.state==="open" && prior.version===m.version && prior.detail.why==="需要重新办理");
    if (assessment.level==="无关" || (!current.length && (!personal && !pref || rejected || m.silent) && !reopen)) {
      if (prior?.state==="open") {
        store.cancel(user,"关注已变化",m.id,now);
        db.prepare("UPDATE impacts SET state='hidden' WHERE user=? AND matter=?").run(user,m.id);
      }
      return;
    }
    const reasons=[current.length?"你关注了"+current.map(f=>"「"+f.text+"」").join("、"):"",
      !current.length && pref?"匹配偏好「"+pref+"」":"",...assessment.codes];
    if (reopen) {
      reasons.push(scheduledChange?"已确认的日程发生变化":"已办事项要求重新办理");
      if (assessment.level==="仅建议") assessment.level="相关";
    }
    const rule=current.length?"明确关注":assessment.level==="仅建议"?"偏好建议":
      assessment.codes.some(c=>c.includes("冲突"))?"课表冲突":assessment.level==="必办"?"本人义务":
      scheduledChange?"日程变更":"课程与年级";
    const summary=assessment.level==="仅建议"?"":m.facts.actions
      .filter(a=>!a.times.length || a.times.some(t=>t.at===null || (t.end??t.at)>now))
      .map(a=>a.text).join(" · ").slice(0,240);
    const detail:Detail={...assessment,rule,summary,matches:current,why:reopen && !scheduledChange?"需要重新办理":m.change,
      reason:reasons.filter(Boolean).join(" · "),
      priority:assessment.level==="不确定"?0:assessment.level==="必办"?3:
        m.change==="事项变更" || m.change==="安排取消"?2:current.length?1:0,
    };
    if (prior && prior.version!==m.version) store.cancel(user,"事项变更",m.id,now);
    if (prior && prior.detail.eligibility!==detail.eligibility) store.cancel(user,"画像变化",m.id,now);
    db.prepare(`INSERT INTO impacts(user,matter,version,detail,state,created) VALUES (?,?,?,?,'open',?)
      ON CONFLICT(user,matter) DO UPDATE SET version=excluded.version,detail=excluded.detail,state='open',
      snooze=CASE WHEN impacts.version=excluded.version THEN snooze END,
      seen=CASE WHEN impacts.version=excluded.version THEN seen END`).run(user,m.id,m.version,JSON.stringify(detail),now);
    for (const f of active) if (f.once && detail.eligibility==="满足") db.prepare("UPDATE follows SET locked=? WHERE id=? AND locked IS NULL").run(m.id,f.id);
    const legacy=db.prepare(`SELECT 1 FROM agenda_queue WHERE user=? AND matter=? AND version=0
      AND state IN ('sent','unknown')`).get(user,m.key);
    if (!legacy || !m.silent) enqueue(store,user,m,detail,active,now);
  });
}

export async function processEvents(store:PushStore,index:NoticeIndex,model:Model,now=Date.now()) {
  const {db}=store;
  const users=db.prepare(`SELECT user FROM profiles UNION SELECT user FROM follows UNION SELECT user FROM impacts`).all();
  store.transaction(()=>expire(store,now));
  if (!users.length) return;
  await updateMatters(store,index,model,now);
  store.transaction(()=>expire(store,now));
  const matters=db.prepare(`SELECT * FROM matters WHERE state='open' ORDER BY silent,observed,ends,id`).all().map(matterOf);
  for (const m of matters) {
    if (!currentMatter(store,index,m.id)) continue;
    for (const {user} of users) await assess(store,index,model,String(user),m,now);
  }
}

export function reference(n: IndexedNotice, number: number): Reference {
  return { key: n.key, date: n.date, title: n.title, files: n.attachments.map(a => a.name), number };
}

export function outgoing(store: PushStore, bot: string, qq: string, user: string, question: string,
  refs: Reference[], text: string, now: number) {
  const id = crypto.randomUUID();
  store.db.prepare("INSERT INTO messages VALUES(?,?,?,?,?,?,NULL,'sending',?)")
    .run(id,user,bot,qq,question,JSON.stringify(refs),now);
  return { id, qq, text };
}

type Job = {id:string;user:string;matter:string;version:number;purpose:string;expires:number|null;qq:string;binding:string};
export function claim(store:PushStore,index:NoticeIndex,bot:string,now=Date.now()) {
  const {db}=store;
  return store.transaction(()=>{
    expire(store,now);
    const jobs=db.prepare(`SELECT q.*,b.qq FROM agenda_queue q JOIN bindings b ON q.user=b.user AND q.binding=b.version
      JOIN impacts i ON i.user=q.user AND i.matter=q.matter
      WHERE q.state='ready' AND q.available<=? AND b.bot=? AND b.enabled=1
      AND NOT EXISTS(SELECT 1 FROM agenda_queue busy WHERE busy.user=q.user AND busy.state='sending')
      ORDER BY json_extract(i.detail,'$.priority') DESC,q.expires IS NULL,q.expires,q.available,q.rowid`).all(now,bot) as Job[];
    const selected=new Map<string,{job:Job;m:Matter;detail:Detail}>();
    let user="";
    for (const job of jobs) {
      if (user && user!==job.user) continue;
      const update=(state:string,why:string)=>db.prepare("UPDATE agenda_queue SET state=?,reason=?,stamp=? WHERE id=?")
        .run(state,why,now,job.id);
      const row=db.prepare("SELECT * FROM matters WHERE id=? AND version=? AND state='open'").get(job.matter,job.version);
      const impact=getImpact(store,job.user,job.matter);
      if (!row || !impact || impact.state!=="open" || impact.version!==job.version) {
        update("cancelled","事项失效");
        continue;
      }
      const m=matterOf(row);
      if (!currentMatter(store,index,m.id)) {
        continue;
      }
      const {detail}=impact;
      const profile=store.profile(job.user);
      if (detail.profileVersion!==profile.revision || (detail.school && !validSchool(profile,now)) ||
          detail.eligibility!=="满足") {
        update("cancelled","画像变化");
        continue;
      }
      const active=allowed(store,job.user,m,now).filter(f=>f.qq && detail.matches.some(r=>r.id===f.id));
      if (!enabled(store,detail.rule) || (detail.rule==="明确关注" && !active.length)) {
        update("cancelled","关注已变化");
        continue;
      }
      const due=quiet(now,job.expires,active.some(f=>f.urgent));
      if (due===null) update("skipped","安静时段内截止");
      else if (due>now) db.prepare("UPDATE agenda_queue SET available=? WHERE id=?").run(due,job.id);
      else if (selected.has(m.id)) update("skipped","合并同一事项");
      else if (selected.size===3) update("skipped","汇总限量，仅站内");
      else {
        user=job.user;
        selected.set(m.id,{job,m,detail});
      }
    }
    if (!selected.size) return;
    const items=[...selected.values()];
    const refs=items.map(({m},i)=>reference(m.notice,i+1));
    const text=items.map(({m,detail,job},i)=>{
      const action=m.facts.actions.find(a=>a.times.some(t=>t.at===job.expires)) ?? m.facts.actions[0];
      const when=action?.times.filter(t=>t.kind!=="原定").map(t=>t.kind+" "+t.raw);
      return [(items.length>1?(i+1)+". ":"")+m.facts.topic,detail.reason+" · "+job.purpose,
        action?.text.slice(0,100),...new Set(when),m.notice.url].filter(Boolean).join("\n");
    }).join("\n\n");
    const result=outgoing(store,bot,items[0].job.qq,user,refs.map(r=>r.title).join("、"),refs,text,now);
    for (const {job} of items) {
      db.prepare("UPDATE agenda_queue SET state='sending',batch=?,attempts=attempts+1,stamp=? WHERE id=?").run(result.id,now,job.id);
      db.prepare("INSERT INTO deliveries VALUES(?,?,?,'sending',?,NULL)").run(user,job.id,result.id,now);
    }
    return result;
  });
}

export function receipt(store:PushStore,bot:string,id:string,status:"sent"|"failed"|"unknown",message:string|null,now=Date.now()) {
  const {db}=store;
  store.transaction(()=>{
    const row=db.prepare("SELECT * FROM messages WHERE id=? AND bot=?").get(id,bot);
    if (!row || row.state==="sent" || row.state==="failed" || (row.state==="unknown" && status!=="sent")) return;
    db.prepare("UPDATE messages SET message=?,state=?,stamp=? WHERE id=?").run(message,status,now,id);
    db.prepare("UPDATE deliveries SET state=?,received=? WHERE batch=?").run(status,now,id);
    db.prepare(`UPDATE agenda_queue SET state=CASE WHEN ?='failed' AND attempts<3
      AND EXISTS(SELECT 1 FROM impacts WHERE user=agenda_queue.user AND matter=agenda_queue.matter
        AND version=agenda_queue.version AND state='open')
      AND EXISTS(SELECT 1 FROM bindings WHERE version=agenda_queue.binding AND enabled=1)
      THEN 'ready' ELSE ? END,available=?,stamp=?,reason='' WHERE batch=?`).run(status,status,now+60000,now,id);
  });
}
