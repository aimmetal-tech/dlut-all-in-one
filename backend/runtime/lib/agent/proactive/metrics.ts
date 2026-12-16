import type { PushStore } from "./store.ts";
import { day } from "./dates.ts";
import { diagnostics } from "./inbox.ts";

export const personalRules=["本人义务","本人考试","课表冲突","日程变更","课程与年级"];
export const allRules=["明确关注",...personalRules,"偏好建议"];

export async function enabled(store:PushStore,rule:string) {
  return rule==="明确关注" || (personalRules.includes(rule) &&
    !!(await store.db.get(`SELECT enabled FROM rule_modes WHERE rule=$1`, rule))?.enabled);
}

export async function setRule(store:PushStore,rule:string,on:boolean,now:number) {
  if (!personalRules.includes(rule)) return false;
  await store.db.run(`INSERT INTO rule_modes VALUES($1,$2,$3) ON CONFLICT (rule) DO UPDATE SET enabled=excluded.enabled,stamp=excluded.stamp`, rule, +on, now);
  if (!on) await store.db.run(`UPDATE agenda_queue SET state='cancelled',reason='规则观察',stamp=$1
    WHERE state='ready' AND EXISTS(SELECT 1 FROM impacts WHERE impacts."user"=agenda_queue."user"
      AND impacts.matter=agenda_queue.matter AND (detail::jsonb->>'rule')=$2)`, now, rule);
  return true;
}

type Sample={id:number;rule:string;reason:string;level:string;mode:string;stamp:number;planned:number;deadline:number|null;
  topic:string;review:string|null;seen:number|null;done:number|null;sent:number|null;negative:number;closed:number;
  sends:number;duplicates:number;afterDone:number};

export async function dashboard(store:PushStore,rule:string,days:number,now:number) {
  const {db}=store;
  const from=now-days*day;
  const samples=await db.all(`WITH results AS (
    SELECT e.id id,e."user",e.matter,e.version,e.rule,e.reason,e.level,e.mode,e.stamp,e.planned,e.deadline,e.seen,e.review,
      (m.facts::jsonb->>'topic') topic,
      min(CASE WHEN o.action='已处理' THEN o.stamp END) done,
      max(CASE WHEN o.action='不相关' THEN 1 ELSE 0 END) negative,
      max(CASE WHEN o.action='关闭此类' THEN 1 ELSE 0 END) closed
    FROM evaluations e JOIN matters m ON e.matter=m.id
    LEFT JOIN outcomes o ON e."user"=o."user" AND e.matter=o.matter AND e.version=o.version
    WHERE e.stamp BETWEEN $1 AND $2 AND ($3='' OR e.rule=$4) GROUP BY e.id,e."user",e.matter,e.version,e.rule,e.reason,e.level,e.mode,e.stamp,e.planned,e.deadline,e.seen,e.review,m.facts
  ) SELECT r.id,r.rule,r.reason,r.level,r.mode,r.stamp,r.planned,r.deadline,r.seen,r.review,r.topic,r.done,r.negative,r.closed,
      min(d.received) sent,count(d.batch) sends,count(d.batch)-count(DISTINCT q.id) duplicates,
      sum(CASE WHEN d.claimed>r.done THEN 1 ELSE 0 END) afterDone
    FROM results r LEFT JOIN agenda_queue q ON q."user"=r."user" AND q.matter=r.matter AND q.version=r.version
    LEFT JOIN deliveries d ON d.plan=q.id AND d.state='sent'
    GROUP BY r.id,r.rule,r.reason,r.level,r.mode,r.stamp,r.planned,r.deadline,r.seen,r.review,r.topic,r.done,r.negative,r.closed ORDER BY r.stamp DESC`, from, now, rule, rule) as Sample[];
  const total=samples.length;
  const count=(test:(s:Sample)=>boolean)=>samples.filter(test).length;
  const required=samples.filter(s=>s.level==="必办" && s.deadline!==null && s.deadline<=now && s.mode!=="观察");
  const completed=samples.flatMap(s=>s.sent && s.done && s.sent<=s.done?[s.done-s.sent]:[]);
  const sent=samples.reduce((a,b)=>a+b.sends,0);
  const changes=(await db.get(`SELECT count(*) total,count(*) FILTER (WHERE action='pause') paused FROM changes WHERE stamp BETWEEN $1 AND $2`, from, now))!;
  const timing=await db.get(`SELECT avg(observed-listed)::float AS capture,
      avg(analyzed-observed)::float AS analysis FROM notice_versions
      WHERE silent=0 AND observed BETWEEN $1 AND $2 AND listed IS NOT NULL`,from,now);
  const delay=(ms:number|null)=>ms===null?"—":Math.round(ms)+" ms";
  const deadlines=required.filter(s=>s.mode==="QQ");
  const ratio=(part:number,all:number)=>all?Math.round(part/all*1000)/10+"% ("+part+"/"+all+")":"—";
  return {
    rules:await Promise.all(personalRules.map(async name=>({name,enabled:await enabled(store,name)}))),
    samples:samples.slice(0,100),history:await diagnostics(store,from,rule),
    paused:await db.all<{key:string;version:number;attempts:number;failure:string}>(
      `SELECT key,version,attempts,failure FROM jobs WHERE task='events' AND available IS NULL
       ORDER BY priority DESC,version DESC LIMIT 100`),
    metrics:{
      "发现至正文入库均时":delay(timing!.capture),
      "正文入库至分析均时":delay(timing!.analysis),
      "必办截止前 QQ 送达":ratio(deadlines.filter(s=>s.sent && s.sent<s.deadline!).length,deadlines.length),
      "抽检误报率":ratio(count(s=>s.review==="误判"),count(s=>!!s.review)),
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
