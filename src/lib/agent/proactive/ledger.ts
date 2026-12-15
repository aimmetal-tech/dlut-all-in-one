import { createHash } from "node:crypto";
import type { IndexedNotice, NoticeIndex, NoticeVersion } from "../../notices/index.ts";
import type { Model } from "../model.ts";
import { academicCalendar } from "../calendar.ts";
import { beijing, parseTime } from "./dates.ts";
import { extractFacts, extractor, schedule, type Facts } from "./facts.ts";
import { normalize, type Match } from "./match.ts";
import type { PushStore } from "./store.ts";

export type Matter = {
  id:string; version:number; key:string; facts:Facts; notice:IndexedNotice;
  state:string; observed:number; silent:number; change:string; ends:number|null;
};
export type Detail = {
  level:string; reason:string; matches:(Match & {id:string;text:string})[];
  why:string; priority:number;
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
    finish(store,user,id,action,now);
    return true;
  }
  if (action==="已读") {
    return !!db.prepare("UPDATE impacts SET seen=coalesce(seen,?) WHERE user=? AND matter=?").run(now,user,id).changes;
  }
  if (action==="稍后") {
    const next = db.prepare(`SELECT id,available,expires FROM agenda_queue WHERE user=? AND matter=? AND state='ready'
      ORDER BY available LIMIT 1`).get(user,id);
    const time = Number(target);
    if (!next || !Number.isSafeInteger(time) || time<=Math.max(now,Number(next.available)) ||
        (next.expires!==null && time>=Number(next.expires))) return false;
    db.prepare("UPDATE agenda_queue SET available=?,reason='稍后提醒' WHERE id=?").run(time,next.id);
  } else if (action==="不相关") {
    if (target ? !impact.detail.matches.some(r=>r.id===target) : impact.detail.matches.length) return false;
    store.cancel(user,"不相关",id,now);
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
  outcome(store,user,id,version,action,target,now);
  return true;
}

function applyVersion(store:PushStore,v:NoticeVersion,notice:IndexedNotice|undefined,items:Facts[],now:number) {
  const {db}=store;
  const old = db.prepare("SELECT * FROM matters WHERE key=?").all(v.key).map(matterOf);
  const remaining = new Set(old.map(m=>m.id));
  const put = db.prepare(`INSERT OR REPLACE INTO matters(id,version,key,facts,notice,state,observed,silent,change,ends)
    VALUES(?,?,?,?,?,'open',?,?,?,?)`);
  if (notice) for (const [i,facts] of items.entries()) {
    const prior = old.find(m=>remaining.has(m.id) && normalize(m.facts.topic)===normalize(facts.topic)) ??
      (old.length===1 && items.length===1 ? old[0] : undefined);
    const id = prior?.id ?? hash([v.key,v.id,i]);
    remaining.delete(id);
    const change = prior ? "事项变更" : "首次发现";
    put.run(id,v.id,v.key,JSON.stringify(facts),JSON.stringify(notice),v.observed,v.silent,change,schedule(facts).end);
  }
  for (const id of remaining) closeMatter(store,id,"已撤回",now);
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
