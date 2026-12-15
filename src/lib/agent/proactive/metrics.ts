import type { PushStore } from "./store.ts";
import { day } from "./dates.ts";
import { diagnostics } from "./inbox.ts";

export const personalRules=["本人义务","课表冲突","日程变更","课程与年级"];
export const allRules=["明确关注",...personalRules,"偏好建议"];

export function enabled(store:PushStore,rule:string) {
  return rule==="明确关注" || (personalRules.includes(rule) &&
    !!store.db.prepare("SELECT enabled FROM rule_modes WHERE rule=?").get(rule)?.enabled);
}

export function setRule(store:PushStore,rule:string,on:boolean,now:number) {
  if (!personalRules.includes(rule)) return false;
  store.db.prepare("INSERT OR REPLACE INTO rule_modes VALUES(?,?,?)").run(rule,+on,now);
  if (!on) store.db.prepare(`UPDATE agenda_queue SET state='cancelled',reason='规则观察',stamp=?
    WHERE state='ready' AND EXISTS(SELECT 1 FROM impacts WHERE impacts.user=agenda_queue.user
      AND impacts.matter=agenda_queue.matter AND json_extract(detail,'$.rule')=?)`).run(now,rule);
  return true;
}

type Sample={id:number;rule:string;reason:string;level:string;mode:string;stamp:number;planned:number;deadline:number|null;
  topic:string;review:string|null;seen:number|null;done:number|null;sent:number|null;negative:number;closed:number;
  sends:number;duplicates:number;afterDone:number};

export function dashboard(store:PushStore,rule:string,days:number,now:number) {
  const {db}=store;
  const from=now-days*day;
  const samples=db.prepare(`WITH results AS (
    SELECT e.rowid id,e.user,e.matter,e.version,e.rule,e.reason,e.level,e.mode,e.stamp,e.planned,e.deadline,e.seen,e.review,
      json_extract(m.facts,'$.topic') topic,
      min(CASE WHEN o.action='已处理' THEN o.stamp END) done,
      max(CASE WHEN o.action='不相关' THEN 1 ELSE 0 END) negative,
      max(CASE WHEN o.action='关闭此类' THEN 1 ELSE 0 END) closed
    FROM evaluations e JOIN matters m ON e.matter=m.id
    LEFT JOIN outcomes o ON e.user=o.user AND e.matter=o.matter AND e.version=o.version
    WHERE e.stamp BETWEEN ? AND ? AND (?='' OR e.rule=?) GROUP BY e.rowid
  ) SELECT r.id,r.rule,r.reason,r.level,r.mode,r.stamp,r.planned,r.deadline,r.seen,r.review,r.topic,r.done,r.negative,r.closed,
      min(d.received) sent,count(d.batch) sends,count(d.batch)-count(DISTINCT q.id) duplicates,
      sum(CASE WHEN d.claimed>r.done THEN 1 ELSE 0 END) afterDone
    FROM results r LEFT JOIN agenda_queue q ON q.user=r.user AND q.matter=r.matter AND q.version=r.version
    LEFT JOIN deliveries d ON d.plan=q.id AND d.state='sent'
    GROUP BY r.id ORDER BY r.stamp DESC`).all(from,now,rule,rule) as Sample[];
  const total=samples.length;
  const count=(test:(s:Sample)=>boolean)=>samples.filter(test).length;
  const required=samples.filter(s=>s.level==="必办" && s.deadline!==null && s.deadline<=now && s.mode!=="观察");
  const completed=samples.flatMap(s=>s.sent && s.done && s.sent<=s.done?[s.done-s.sent]:[]);
  const sent=samples.reduce((a,b)=>a+b.sends,0);
  const changes=db.prepare(`SELECT count(*) total,sum(action='pause') paused FROM changes WHERE stamp BETWEEN ? AND ?`)
    .get(from,now)!;
  const ratio=(part:number,all:number)=>all?Math.round(part/all*1000)/10+"% ("+part+"/"+all+")":"—";
  return {
    rules:personalRules.map(name=>({name,enabled:enabled(store,name)})),
    samples:samples.slice(0,100),history:diagnostics(store,from,rule),
    metrics:{
      "必办截止前触达":ratio(required.filter(s=>[s.seen,s.done,s.sent].some(t=>t && t<s.deadline!)).length,required.length),
      "办结后仍提醒":ratio(count(s=>s.afterDone>0),count(s=>!!s.done)),
      "重复提醒":ratio(samples.reduce((a,b)=>a+b.duplicates,0),sent),
      "标记不相关":ratio(count(s=>!!s.negative),total),
      "关闭此类":ratio(count(s=>!!s.closed),total),
      "暂停占关注操作":ratio(Number(changes.paused),Number(changes.total)),
      "平台发送成功":count(s=>!!s.sent)+" 件","站内已查看":count(s=>!!s.seen)+" 件","确认已处理":count(s=>!!s.done)+" 件",
      "发送至处理均时":completed.length?Math.round(completed.reduce((a,b)=>a+b,0)/completed.length/60000)+" 分钟":"—",
      "抽检准确率":ratio(count(s=>s.review==="准确"),count(s=>!!s.review)),
    },
  };
}
