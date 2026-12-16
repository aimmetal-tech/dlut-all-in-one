import { beijing, day } from "./dates.ts";
import type { PushStore } from "./store.ts";
import { topicOf } from "./topics.ts";
import { normalize } from "./match.ts";

export async function learning(store:PushStore,user:string) {
  return !!await store.db.get(`SELECT 1 FROM learning WHERE "user"=$1 AND enabled=1`, user);
}

export async function setLearning(store:PushStore,user:string,enabled:boolean) {
  await store.db.run(`INSERT INTO learning VALUES($1,$2) ON CONFLICT ("user") DO UPDATE SET enabled=excluded.enabled`, user, +enabled);
  if (!enabled) await store.db.run(`DELETE FROM signals WHERE "user"=$1`, user);
}

export async function recordSignal(store:PushStore,user:string,text:string,action:string,now=Date.now()) {
  const topic=topicOf(text);
  if (!topic || !await learning(store,user)) return;
  await store.db.run(`INSERT INTO signals VALUES($1,$2,$3,$4,1) ON CONFLICT("user",topic,day,action)
    DO UPDATE SET count=signals.count+1`, user, topic, beijing(now), action);
  await store.db.run(`DELETE FROM signals WHERE "user"=$1 AND day<$2`, user, beijing(now-29*day));
}

export async function suggestions(store:PushStore,user:string,now:number) {
  if (!await learning(store,user)) return [];
  const interests=await store.follows(user,now,true);
  const muted=await store.db.all(`SELECT category FROM muted WHERE "user"=$1`, user);
  const rows=await store.db.all(`SELECT topic,count(DISTINCT CASE WHEN action IN ('提问','搜索','已处理','会参加') THEN day END) days
    FROM signals WHERE "user"=$1 AND day BETWEEN $2 AND $3 GROUP BY topic
    HAVING count(DISTINCT CASE WHEN action IN ('提问','搜索','已处理','会参加') THEN day END)>=3 AND count(*) FILTER (WHERE action IN ('忽略','不相关','关闭此类','接受','取消关注'))=0
    ORDER BY days DESC,topic`, user, beijing(now-29*day), beijing(now)) as {topic:string;days:number}[];
  return rows.filter(r=>!interests.some(f=>topicOf(f.text)===r.topic || normalize(f.text)===normalize(r.topic)) &&
    !muted.some(m=>r.topic.includes(String(m.category))));
}

export async function respondSuggestion(store:PushStore,user:string,topic:string,accept:boolean,now:number) {
  if (!(await suggestions(store,user,now)).some(r=>r.topic===topic)) return false;
  if (accept && !await store.change(user,"",{text:topic,once:false,until:""},now,"suggestion")) return false;
  await recordSignal(store,user,topic,accept?"接受":"忽略",now);
  return true;
}
