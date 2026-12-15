import { createHash } from "node:crypto";
import type { IndexedNotice, NoticeIndex, NoticeVersion } from "../../notices/index.ts";
import type { Model } from "../model.ts";
import { academicCalendar } from "../calendar.ts";
import { beijing, parseTime } from "./dates.ts";
import { extractFacts, extractor, schedule, type Facts } from "./facts.ts";
import { normalize, type Match } from "./match.ts";
import { recordSignal } from "./learning.ts";
import type { Assessment } from "./impact.ts";
import type { PushStore } from "./store.ts";

export type Matter = {
  id:string; version:number; key:string; facts:Facts; notice:IndexedNotice;
  state:string; observed:number; silent:number; change:string; ends:number|null;
};
export type Detail = Assessment & { reason:string; matches:(Match & {id:string;text:string})[];
  why:string; priority:number; rule:string; summary:string;
};
export type Impact = {
  user:string; matter:string; version:number; state:string; seen:number|null; created:number;
  attending:number; detail:Detail;
};
export const hash = (data:unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
export function matterOf(row:Record<string,unknown>):Matter {
  return {...row,facts:JSON.parse(String(row.facts)),notice:JSON.parse(String(row.notice))} as Matter;
}

export function getImpact(store:PushStore,user:string,matter:string):Impact|undefined {
  const row = store.db.prepare("SELECT * FROM impacts WHERE user=? AND matter=?").get(user,matter);
  if (row) return {...row,detail:JSON.parse(String(row.detail))} as Impact;
}

export function outcome(store:PushStore,user:string,matter:string,version:number,action:string,target:string,now:number) {
  store.db.prepare("INSERT INTO outcomes VALUES(?,?,?,?,?,?)").run(user,matter,version,action,target,now);
}

export function finish(store:PushStore,user:string,id:string,state:string,now:number) {
  const {db}=store;
  const row = db.prepare(`UPDATE impacts SET state=? WHERE user=? AND matter=? AND state='open' RETURNING version`)
    .get(state,user,id);
  if (row) outcome(store,user,id,Number(row.version),state,"",now);
  store.cancel(user,state,id,now);
  db.prepare("UPDATE follows SET status='finished' WHERE user=? AND locked=? AND once_only=1").run(user,id);
}

function closeMatter(store:PushStore,id:string,state:string,now:number) {
  store.db.prepare("UPDATE matters SET state=? WHERE id=?").run(state,id);
  for (const {user} of store.db.prepare("SELECT user FROM impacts WHERE matter=?").all(id)) {
    finish(store,String(user),id,state,now);
  }
}

export function expire(store:PushStore,now:number) {
  const {db}=store;
  for (const {id} of db.prepare("SELECT id FROM matters WHERE state='open' AND ends<=?").all(now)) {
    closeMatter(store,String(id),"已过期",now);
  }
  db.prepare("UPDATE follows SET status='finished' WHERE until_day!='' AND until_day<?").run(beijing(now));
  db.prepare("UPDATE agenda_queue SET state='expired',reason='已过期',stamp=? WHERE state='ready' AND expires<=?").run(now,now);
  db.prepare("UPDATE messages SET state='unknown' WHERE state='sending' AND stamp<=?").run(now-120000);
  db.prepare(`UPDATE agenda_queue SET state='unknown',reason='回执超时',stamp=? WHERE state='sending'
    AND batch IN (SELECT id FROM messages WHERE state='unknown')`).run(now);
  db.prepare(`UPDATE deliveries SET state='unknown' WHERE state='sending' AND claimed<=?`).run(now-120000);
}

export function dispose(store:PushStore,user:string,id:string,version:number,action:string,target:string,now:number) {
  const {db}=store;
  const impact = getImpact(store,user,id);
  const row = db.prepare("SELECT * FROM matters WHERE id=? AND version=? AND state='open'").get(id,version);
  if (!row || !impact || impact.version!==version || impact.state!=="open") return false;
  const m = matterOf(row);
  if (action==="已处理") {
    recordSignal(store,user,m.facts.topic,action,now);
    finish(store,user,id,action,now);
    return true;
  }
  if (action==="已读") {
    db.prepare("UPDATE evaluations SET seen=coalesce(seen,?) WHERE user=? AND matter=? AND version=?").run(now,user,id,version);
    return !!db.prepare("UPDATE impacts SET seen=coalesce(seen,?) WHERE user=? AND matter=?").run(now,user,id).changes;
  }
  if (action==="稍后") {
    const next = db.prepare(`SELECT id,available,expires FROM agenda_queue WHERE user=? AND matter=? AND state='ready'
      ORDER BY available LIMIT 1`).get(user,id);
    const time = Number(target);
    const limit=next?.expires??m.ends;
    if (!Number.isSafeInteger(time) || time<=Math.max(now,Number(next?.available??0)) ||
        (limit!==null && time>=Number(limit))) return false;
    if (next) db.prepare("UPDATE agenda_queue SET available=?,reason='稍后提醒' WHERE id=?").run(time,next.id);
    else db.prepare("UPDATE impacts SET snooze=? WHERE user=? AND matter=?").run(time,user,id);
  } else if (action==="不相关") {
    if (target ? !impact.detail.matches.some(r=>r.id===target) : impact.detail.matches.length) return false;
    store.cancel(user,"不相关",id,now);
    db.prepare("UPDATE follows SET locked=NULL WHERE user=? AND id=? AND locked=?").run(user,target,id);
    if (impact.detail.matches.length<=1) db.prepare("UPDATE impacts SET state='hidden' WHERE user=? AND matter=?").run(user,id);
  } else if (action==="关闭此类") {
    db.prepare("INSERT OR IGNORE INTO muted VALUES(?,?)").run(user,m.facts.category);
    for (const item of db.prepare(`SELECT id FROM matters WHERE json_extract(facts,'$.category')=?`).all(m.facts.category)) {
      store.cancel(user,"已关闭此类",String(item.id),now);
      db.prepare("UPDATE impacts SET state='hidden' WHERE user=? AND matter=? AND state='open'").run(user,item.id);
    }
    target=m.facts.category;
  } else if (action==="会参加" || action==="取消参加") {
    db.prepare("UPDATE impacts SET attending=? WHERE user=? AND matter=?").run(+(action==="会参加"),user,id);
  } else return false;
  if (["不相关","关闭此类","会参加"].includes(action)) recordSignal(store,user,m.facts.topic,action,now);
  outcome(store,user,id,version,action,target,now);
  return true;
}

export function currentMatter(store:PushStore,index:NoticeIndex,id:string) {
  const rows=store.db.prepare("SELECT key,version FROM matter_sources WHERE matter=? AND current=1").all(id);
  return rows.length>0 && rows.every(r=>index.current(String(r.key),Number(r.version)));
}

const keyName=(topic:string)=>normalize(topic).replace(/关于|的?通知|补充|延期|延长|更正|调整|变更|取消|撤销|撤回|[《》“”()]/g,"")
  .replace(/(?:截止)?时间的?$/,"");
const amendment=/延期|延长|补充|更正|调整|变更|原定|撤销|撤回|取消|重新提交|改为/;

function related(prior:Matter,n:IndexedNotice,f:Facts) {
  const a=prior.facts,b=f;
  const left=normalize(prior.notice.title+" "+a.topic);
  const right=normalize(n.title+" "+b.topic);
  if (a.category!==b.category && !amendment.test(right)) return false;
  for (const marker of [/第[一二三四五六七八九十百\d]+[次届轮场批周期]/g,/\d{4}年(?:春|夏|秋|冬)?/g,
    /\d{4}-\d{4}学年(?:第[一二三]学期)?/g,/(?:开发区|盘锦|主)校区/g]) {
    const one=left.match(marker),two=right.match(marker);
    if (one && two && !one.some(x=>two.includes(x))) return false;
  }
  if (a.courses.length && b.courses.length && !a.courses.some(c=>b.courses.includes(c))) return false;
  const actors=(facts:Facts)=>facts.evidence.map(q=>q.text).join(" ").match(/主办(?:单位|方)?[：:][^，。\s]+/g);
  const orgA=actors(a),orgB=actors(b);
  if (orgA && orgB && !orgA.some(x=>orgB.includes(x))) return false;
  if (n.key===prior.key) return keyName(a.topic)===keyName(b.topic);
  if (n.date===prior.notice.date && normalize(a.topic)===normalize(b.topic) &&
      normalize(n.text)===normalize(prior.notice.text)) return true;
  const reference=n.text.includes(prior.notice.url) || n.text.includes("《"+prior.notice.title+"》");
  if (reference) return true;
  if (!amendment.test(right+" "+b.actions.map(a=>a.text).join(" "))) return false;
  const name=keyName(a.topic);
  const anchor=/第[一二三四五六七八九十百\d]+[次届轮场批周期]|\d{4}年|[a-z]{2,}\d+/.test(name);
  return name===keyName(b.topic) && (anchor || (name.length>=6 && !!orgA && !!orgB));
}

function combine(earlier:Facts,next:Facts,notice:IndexedNotice):Facts {
  const news=notice.title+" "+next.actions.map(a=>a.text).join(" ");
  if (!amendment.test(news)) return next;
  const changed=next.actions.flatMap(a=>a.times).map(t=>t.kind);
  const carried=earlier.actions.flatMap(a=>{
    const times=a.times.filter(t=>!changed.includes(t.kind));
    if (!times.length && (a.times.length || next.actions.some(b=>b.text===a.text))) return [];
    return [{...a,times}];
  });
  return {...next,actions:[...next.actions,...carried],
    courses:next.courses.length?next.courses:earlier.courses,
    audience:next.audience.length?next.audience:earlier.audience,
    evidence:[...next.evidence,...earlier.evidence]};
}

function material(f:Facts) {
  return hash([keyName(f.topic),f.category,f.audience,f.courses,f.actions.map(a=>[normalize(a.text),a.times]),
    f.evidence.filter(e=>/地点|考场|教室|改为|重新提交/.test(e.text)).map(e=>normalize(e.text))]);
}

function applyVersion(store:PushStore,v:NoticeVersion,notice:IndexedNotice|undefined,items:Facts[],now:number) {
  const {db}=store;
  const keys=db.prepare("SELECT matter FROM matter_sources WHERE key=? AND current=1").all(v.key);
  const affected=new Set(keys.map(k=>String(k.matter)));
  const candidates=db.prepare(`SELECT * FROM matters WHERE state='open' OR key=? OR
    (state='已过期' AND ends>=?)`).all(v.key,now-30*86400000).map(matterOf);
  db.prepare("UPDATE matter_sources SET current=0 WHERE key=?").run(v.key);
  const assigned=new Set<string>();
  if (notice) for (const [i,facts] of items.entries()) {
    const same=candidates.filter(m=>affected.has(m.id) && related(m,notice,facts));
    const links=same.length?same:candidates.filter(m=>related(m,notice,facts));
    const prior=links.length===1 && !assigned.has(links[0].id)?links[0]:undefined;
    const id=prior?.id ?? hash([v.key,v.id,i]);
    assigned.add(id);
    affected.add(id);
    db.prepare("INSERT INTO matter_sources VALUES(?,?,?,?,?,1)")
      .run(id,v.key,v.id,JSON.stringify(facts),JSON.stringify(notice));
  }
  for (const id of affected) {
    const rows=db.prepare(`SELECT * FROM matter_sources WHERE matter=? AND current=1 ORDER BY
      json_extract(notice,'$.date'),version`).all(id).map(matterOf);
    const latest=rows.at(-1);
    const prior=candidates.find(m=>m.id===id);
    if (!latest) {
      closeMatter(store,id,"已撤回",now);
      continue;
    }
    const facts=rows.slice(1).reduce((f,r)=>combine(f,r.facts,r.notice),rows[0].facts);
    const cancelled=/撤回|撤销/.test(latest.notice.title);
    const calledOff=/取消(?:举办|本次|原定|考试|活动)|关于取消/.test(latest.notice.title);
    if (calledOff) facts.actions=[{text:latest.notice.title,times:[]}];
    const same=prior && prior.state==="open" && material(prior.facts)===material(facts) && !cancelled;
    const reason=calledOff?"安排取消":!prior?"首次发现":same?prior.change:cancelled?"已撤回":"事项变更";
    db.prepare(`INSERT OR REPLACE INTO matters(id,version,key,facts,notice,state,observed,silent,change,ends)
      VALUES(?,?,?,?,?,'open',?,?,?,?)`).run(id,same?prior.version:v.id,latest.key,JSON.stringify(facts),
      JSON.stringify(latest.notice),same?prior.observed:v.observed,same?prior.silent:v.silent,reason,schedule(facts).end);
    if (cancelled) closeMatter(store,id,"已撤回",now);
    else if (!same && prior) db.prepare(`UPDATE agenda_queue SET state='cancelled',reason='事项变更',stamp=?
      WHERE matter=? AND state='ready'`).run(now,id);
  }
}

function historicalCandidate(n:IndexedNotice,from:string,today:number,terms:string[]) {
  if (n.date>=from) return true;
  const doc = normalize(n.title+n.text);
  if (terms.some(t=>doc.includes(t))) return true;
  for (const [date] of n.text.matchAll(/(?:\d{4}[年./-])?\d{1,2}[月./-]\d{1,2}日?/g)) {
    if (parseTime(date,"截止",n.date).some(t=>t.at && t.at>=today)) return true;
  }
  return false;
}

export async function updateMatters(store:PushStore,index:NoticeIndex,model:Model,now:number) {
  const {db}=store;
  const from = academicCalendar(new Date(now)).current?.start ?? beijing(now-90*86400000);
  const terms = db.prepare("SELECT text FROM follows WHERE status='active'").all()
    .flatMap(r=>normalize(String(r.text)).match(/[a-z]+\d*|[\u4e00-\u9fa5]{2,}/g)??[]);
  const processed = db.prepare("SELECT version FROM consumed WHERE key=?");
  for (const v of index.versions()) {
    if (processed.get(v.key)?.version===v.id) continue;
    const n = index.read(v.key);
    if (n && v.silent && !historicalCandidate(n,from,now,terms)) continue;
    let facts:Facts[]=[];
    if (n) {
      const saved=index.facts(v,extractor);
      try {
        facts = saved ? JSON.parse(saved) : await extractFacts(n,model);
        if (!saved) index.facts(v,extractor,JSON.stringify(facts));
      } catch {
        console.warn("事项抽取未完成",v.key,v.id);
        continue;
      }
    }
    if (index.version(v.key)?.id!==v.id || (n && !index.current(v.key,v.id))) continue;
    store.transaction(()=>{
      if (processed.get(v.key)?.version===v.id) return;
      applyVersion(store,v,n,facts,now);
      db.prepare("INSERT OR REPLACE INTO consumed VALUES(?,?)").run(v.key,v.id);
    });
  }
}
