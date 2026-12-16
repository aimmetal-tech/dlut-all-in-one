import { createHash } from "node:crypto";
import type { IndexedNotice, NoticeIndex, NoticeVersion } from "../../notices/index.ts";
import { drain, enqueue, type Job } from "../../notices/jobs.ts";
import type { Model } from "../model.ts";
import { academicCalendar } from "../calendar.ts";
import { beijing, parseTime } from "./dates.ts";
import { extractFacts, extractor, FactError, schedule, type Facts } from "./facts.ts";
import { normalize, type Match } from "./match.ts";
import { recordSignal } from "./learning.ts";
import type { Assessment } from "./impact.ts";
import type { PushStore } from "./store.ts";

export type Matter = {
  id:string; version:number; key:string; facts:Facts; notice:IndexedNotice;
  state:string; observed:number; silent:number; change:string; ends:number|null;
};
export type Detail = Assessment & { reason:string; matches:(Match & {id:string;text:string})[];
  why:string; priority:number; rule:string; summary:string; advice:string;
};
export type Impact = {
  user:string; matter:string; version:number; state:string; seen:number|null; created:number;
  attending:number; detail:Detail;
};
export const hash = (data:unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
export function matterOf(row:Record<string,unknown>):Matter {
  return {...row,facts:JSON.parse(String(row.facts)),notice:JSON.parse(String(row.notice))} as Matter;
}

export async function getImpact(store:PushStore,user:string,matter:string):Promise<Impact|undefined> {
  const row = await store.db.get(`SELECT * FROM impacts WHERE "user"=$1 AND matter=$2`, user, matter);
  if (row) return {...row,detail:JSON.parse(String(row.detail))} as Impact;
}

export async function outcome(store:PushStore,user:string,matter:string,version:number,action:string,target:string,now:number) {
  await store.db.run(`INSERT INTO outcomes VALUES($1,$2,$3,$4,$5,$6)`, user, matter, version, action, target, now);
}

export async function finish(store:PushStore,user:string,id:string,state:string,now:number) {
  const {db}=store;
  const row = await db.get(`UPDATE impacts SET state=$1 WHERE "user"=$2 AND matter=$3 AND state='open' RETURNING version`, state, user, id);
  if (row) await outcome(store,user,id,Number(row.version),state,"",now);
  await store.cancel(user,state,id,now);
  await db.run(`UPDATE follows SET status='finished' WHERE "user"=$1 AND locked=$2 AND once_only=1`, user, id);
}

async function closeMatter(store:PushStore,id:string,state:string,now:number) {
  await store.db.run(`UPDATE matters SET state=$1 WHERE id=$2`, state, id);
  for (const {user} of await store.db.all(`SELECT "user" FROM impacts WHERE matter=$1`, id)) {
    await finish(store,String(user),id,state,now);
  }
}

export async function expire(store:PushStore,now:number) {
  const {db}=store;
  for (const {id} of await db.all(`SELECT id FROM matters WHERE state='open' AND ends<=$1`, now)) {
    await closeMatter(store,String(id),"已过期",now);
  }
  await db.run(`UPDATE follows SET status='finished' WHERE until_day!='' AND until_day<$1`, beijing(now));
  await db.run(`UPDATE agenda_queue SET state='expired',reason='已过期',stamp=$1 WHERE state='ready' AND expires<=$2`, now, now);
  await db.run(`UPDATE messages SET state='unknown',public_answer=NULL WHERE state='sending' AND stamp<=$1`, now-120000);
  await db.run(`UPDATE agenda_queue SET state='unknown',reason='回执超时',stamp=$1 WHERE state='sending'
    AND batch IN (SELECT id FROM messages WHERE state='unknown')`, now);
  await db.run(`UPDATE deliveries SET state='unknown' WHERE state='sending' AND claimed<=$1`, now-120000);
}

export async function dispose(store:PushStore,user:string,id:string,version:number,action:string,target:string,now:number) {
  const {db}=store;
  const impact = await getImpact(store,user,id);
  const row = await db.get(`SELECT * FROM matters WHERE id=$1 AND version=$2 AND state='open'`, id, version);
  if (!row || !impact || impact.version!==version || impact.state!=="open") return false;
  const m = matterOf(row);
  if (action==="已处理") {
    await recordSignal(store,user,m.facts.topic,action,now);
    await finish(store,user,id,action,now);
    return true;
  }
  if (action==="已读") {
    await db.run(`UPDATE evaluations SET seen=coalesce(seen,$1) WHERE "user"=$2 AND matter=$3 AND version=$4`, now, user, id, version);
    return !!await db.run(`UPDATE impacts SET seen=coalesce(seen,$1) WHERE "user"=$2 AND matter=$3`, now, user, id);
  }
  if (action==="稍后") {
    const next = await db.get(`SELECT id,available,expires FROM agenda_queue WHERE "user"=$1 AND matter=$2 AND state='ready'
      ORDER BY available LIMIT 1`, user, id);
    const time = Number(target);
    const limit=next?.expires??m.ends;
    if (!Number.isSafeInteger(time) || time<=Math.max(now,Number(next?.available??0)) ||
        (limit!==null && time>=Number(limit))) return false;
    if (next) await db.run(`UPDATE agenda_queue SET available=$1,reason='稍后提醒' WHERE id=$2`, time, next.id);
    else await db.run(`UPDATE impacts SET snooze=$1 WHERE "user"=$2 AND matter=$3`, time, user, id);
  } else if (action==="不相关") {
    if (target ? !impact.detail.matches.some(r=>r.id===target) : impact.detail.matches.length) return false;
    await store.cancel(user,"不相关",id,now);
    await db.run(`UPDATE follows SET locked=NULL WHERE "user"=$1 AND id=$2 AND locked=$3`, user, target, id);
    if (impact.detail.matches.length<=1) await db.run(`UPDATE impacts SET state='hidden' WHERE "user"=$1 AND matter=$2`, user, id);
  } else if (action==="关闭此类") {
    await db.run(`INSERT INTO muted VALUES($1,$2) ON CONFLICT DO NOTHING`, user, m.facts.category);
    for (const item of await db.all(`SELECT id FROM matters WHERE (facts::jsonb->>'category')=$1`, m.facts.category)) {
      await store.cancel(user,"已关闭此类",String(item.id),now);
      await db.run(`UPDATE impacts SET state='hidden' WHERE "user"=$1 AND matter=$2 AND state='open'`, user, item.id);
    }
    target=m.facts.category;
  } else if (action==="会参加" || action==="取消参加") {
    await db.run(`UPDATE impacts SET attending=$1 WHERE "user"=$2 AND matter=$3`, +(action==="会参加"), user, id);
  } else return false;
  if (["不相关","关闭此类","会参加"].includes(action)) await recordSignal(store,user,m.facts.topic,action,now);
  await outcome(store,user,id,version,action,target,now);
  return true;
}

export async function currentMatter(store:PushStore,index:NoticeIndex,id:string) {
  const rows=await store.db.all(`SELECT key,version FROM matter_sources WHERE matter=$1 AND current=1`, id);
  return rows.length>0 && (await Promise.all(rows.map(async r=>await index.current(String(r.key),Number(r.version))))).every(Boolean);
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

async function applyVersion(store:PushStore,v:NoticeVersion,notice:IndexedNotice|undefined,items:Facts[],now:number) {
  const {db}=store;
  const keys=await db.all(`SELECT matter FROM matter_sources WHERE key=$1 AND current=1`, v.key);
  const affected=new Set(keys.map(k=>String(k.matter)));
  const candidates=(await db.all(`SELECT * FROM matters WHERE state='open' OR key=$1 OR
    (state='已过期' AND ends>=$2)`, v.key, now-30*86400000)).map(matterOf);
  await db.run(`UPDATE matter_sources SET current=0 WHERE key=$1`, v.key);
  const assigned=new Set<string>();
  if (notice) for (const [i,facts] of items.entries()) {
    const same=candidates.filter(m=>affected.has(m.id) && related(m,notice,facts));
    const links=same.length?same:candidates.filter(m=>related(m,notice,facts));
    const prior=links.length===1 && !assigned.has(links[0].id)?links[0]:undefined;
    const id=prior?.id ?? hash([v.key,v.id,i]);
    assigned.add(id);
    affected.add(id);
    await db.run(`INSERT INTO matter_sources VALUES($1,$2,$3,$4,$5,1)`, id, v.key, v.id, JSON.stringify(facts), JSON.stringify(notice));
  }
  for (const id of affected) {
    const rows=(await db.all(`SELECT * FROM matter_sources WHERE matter=$1 AND current=1 ORDER BY
      (notice::jsonb->>'date'),version`, id)).map(matterOf);
    const latest=rows.at(-1);
    const prior=candidates.find(m=>m.id===id);
    if (!latest) {
      await closeMatter(store,id,"已撤回",now);
      continue;
    }
    const facts=rows.slice(1).reduce((f,r)=>combine(f,r.facts,r.notice),rows[0].facts);
    const cancelled=/撤回|撤销/.test(latest.notice.title);
    const calledOff=/取消(?:举办|本次|原定|考试|活动)|关于取消/.test(latest.notice.title);
    if (calledOff) facts.actions=[{text:latest.notice.title,times:[]}];
    const same=prior && prior.state==="open" && material(prior.facts)===material(facts) && !cancelled;
    const reason=calledOff?"安排取消":!prior?"首次发现":same?prior.change:cancelled?"已撤回":"事项变更";
    await db.run(`INSERT INTO matters(id,version,key,facts,notice,state,observed,silent,change,ends)
      VALUES($1,$2,$3,$4,$5,'open',$6,$7,$8,$9) ON CONFLICT (id) DO UPDATE SET version=excluded.version,key=excluded.key,facts=excluded.facts,notice=excluded.notice,state=excluded.state,observed=excluded.observed,silent=excluded.silent,change=excluded.change,ends=excluded.ends`, id, same?prior.version:v.id, latest.key, JSON.stringify(facts), JSON.stringify(latest.notice), same?prior.observed:v.observed, same?prior.silent:v.silent, reason, schedule(facts).end);
    if (cancelled) await closeMatter(store,id,"已撤回",now);
    else if (!same && prior) await db.run(`UPDATE agenda_queue SET state='cancelled',reason='事项变更',stamp=$1
      WHERE matter=$2 AND state='ready'`, now, id);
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

async function versionFacts(index:NoticeIndex,v:NoticeVersion,n:IndexedNotice,model:Model):Promise<Facts[]> {
  const attachment=await index.evidence(v.key,v.id);
  if (attachment) n.text+="\n"+attachment;
  try {
    const saved=await index.facts(v,extractor);
    if (saved) return JSON.parse(saved);
    const facts=await extractFacts(n,model);
    await index.facts(v,extractor,JSON.stringify(facts));
    return facts;
  } catch (error) {
    if (error instanceof FactError) throw error;
    throw new FactError("事项缓存异常");
  }
}

export async function updateMatters(store:PushStore,index:NoticeIndex,model:Model,now:number,target?:string|Job) {
  const {db}=store;
  const from = academicCalendar(new Date(now)).current?.start ?? beijing(now-90*86400000);
  const terms = (await db.all(`SELECT text FROM follows WHERE status='active'`))
    .flatMap(r=>normalize(String(r.text)).match(/[a-z]+\d*|[\u4e00-\u9fa5]{2,}/g)??[]);
  const claimed = typeof target==="object" ? target : undefined;
  const key = typeof target==="string" ? target : claimed?.key;
  for (const v of await index.versions(key,{extractor,lease:claimed?.lease})) {
    if (claimed && claimed.version!==v.id) continue;
    const n = await index.read(v.key);
    if (n && v.silent && !historicalCandidate(n,from,now,terms)) continue;

    const consumed = () => db.get("SELECT 1 FROM consumed WHERE key=$1 AND version=$2",v.key,v.id);
    const apply = async (job:Job) => {
      // 从扫描到领取之间，另一个进程可能已完成，或者原文已经换版。
      if (await consumed() || (n ? !await index.current(v.key,v.id) : v.kind!=="withdrawn")) return;
      const facts = n ? await versionFacts(index,v,n,model) : [];
      await store.transaction(async ()=>{
        await db.run("SELECT pg_advisory_xact_lock(12092161)");
        if (!await db.get("SELECT 1 FROM jobs WHERE id=$1 AND lease=$2 FOR UPDATE",job.id,job.lease) ||
            await consumed() || (await index.version(v.key))?.id!==v.id || (n && !await index.current(v.key,v.id))) return;
        await applyVersion(store,v,n,facts,now);
        await db.run("UPDATE notice_versions SET analyzed=$1 WHERE id=$2",Date.now(),v.id);
        await db.run(`INSERT INTO consumed VALUES($1,$2) ON CONFLICT (key) DO UPDATE SET version=excluded.version`, v.key, v.id);
      });
    };
    if (claimed) await apply(claimed);
    else {
      // 早期无用户或不匹配的历史通知可能已出队。补查也必须先取得同一份租约。
      await enqueue(db,"events",v.key,v.id,v.silent?0:10);
      await drain(db,"events",apply,{key:v.key,version:v.id});
    }
  }
}
