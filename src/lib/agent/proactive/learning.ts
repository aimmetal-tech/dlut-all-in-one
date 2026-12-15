import { beijing, day } from "./dates.ts";
import type { PushStore } from "./store.ts";
import { topicOf } from "./topics.ts";
import { normalize } from "./match.ts";

export function learning(store:PushStore,user:string) {
  return !!store.db.prepare("SELECT 1 FROM learning WHERE user=? AND enabled=1").get(user);
}

export function setLearning(store:PushStore,user:string,enabled:boolean) {
  store.db.prepare("INSERT OR REPLACE INTO learning VALUES(?,?)").run(user,+enabled);
  if (!enabled) store.db.prepare("DELETE FROM signals WHERE user=?").run(user);
}

export function recordSignal(store:PushStore,user:string,text:string,action:string,now=Date.now()) {
  const topic=topicOf(text);
  if (!topic || !learning(store,user)) return;
  store.db.prepare(`INSERT INTO signals VALUES(?,?,?,?,1) ON CONFLICT(user,topic,day,action)
    DO UPDATE SET count=count+1`).run(user,topic,beijing(now),action);
  store.db.prepare("DELETE FROM signals WHERE user=? AND day<?").run(user,beijing(now-29*day));
}

export function suggestions(store:PushStore,user:string,now:number) {
  if (!learning(store,user)) return [];
  const interests=store.follows(user,now,true);
  const muted=store.db.prepare("SELECT category FROM muted WHERE user=?").all(user);
  const rows=store.db.prepare(`SELECT topic,count(DISTINCT CASE WHEN action IN ('提问','搜索','已处理','会参加') THEN day END) days
    FROM signals WHERE user=? AND day BETWEEN ? AND ? GROUP BY topic
    HAVING days>=3 AND sum(action IN ('忽略','不相关','关闭此类','接受','取消关注'))=0
    ORDER BY days DESC,topic`).all(user,beijing(now-29*day),beijing(now)) as {topic:string;days:number}[];
  return rows.filter(r=>!interests.some(f=>topicOf(f.text)===r.topic || normalize(f.text)===normalize(r.topic)) &&
    !muted.some(m=>r.topic.includes(String(m.category))));
}

export function respondSuggestion(store:PushStore,user:string,topic:string,accept:boolean,now:number) {
  if (!suggestions(store,user,now).some(r=>r.topic===topic)) return false;
  if (accept && !store.change(user,"",{text:topic,once:false,until:""},now,"suggestion")) return false;
  recordSignal(store,user,topic,accept?"接受":"忽略",now);
  return true;
}
