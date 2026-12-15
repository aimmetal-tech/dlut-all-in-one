import type { PushStore } from "./store.ts";
import { expire, matterOf, type Detail } from "./ledger.ts";

export function inbox(store:PushStore,user:string,now:number) {
  const {db}=store;
  store.transaction(()=>expire(store,now));
  const cards=db.prepare(`SELECT m.*,i.detail,i.seen,i.attending,i.created,
    (SELECT min(available) FROM agenda_queue WHERE user=i.user AND matter=m.id AND state='ready') AS next
    FROM impacts i JOIN matters m ON m.id=i.matter AND i.version=m.version
    WHERE i.user=? AND i.state='open' AND m.state='open'
    ORDER BY json_extract(i.detail,'$.priority') DESC,m.ends IS NULL,m.ends,i.created DESC`).all(user).map(row=>({
      ...matterOf(row),detail:JSON.parse(String(row.detail)) as Detail,seen:!!row.seen,
      attending:!!row.attending,next:row.next as number|null,
    }));
  const history=db.prepare(`SELECT q.purpose action,q.state,q.reason,q.stamp,q.planned,
      coalesce(json_extract(m.facts,'$.topic'),q.matter) topic FROM agenda_queue q LEFT JOIN matters m ON q.matter=m.id
      WHERE q.user=? UNION ALL SELECT o.action,'outcome','',o.stamp,NULL,json_extract(m.facts,'$.topic')
      FROM outcomes o JOIN matters m ON o.matter=m.id WHERE o.user=? ORDER BY stamp DESC LIMIT 200`).all(user,user);
  const muted = db.prepare("SELECT category FROM muted WHERE user=?").all(user).map(r=>String(r.category));
  return {cards,history,muted};
}

export function diagnostics(store:PushStore) {
  return store.db.prepare(`SELECT q.state,q.stamp,q.reason,q.purpose,q.attempts,json_extract(m.facts,'$.topic') topic
    FROM agenda_queue q LEFT JOIN matters m ON q.matter=m.id WHERE q.state IN ('failed','unknown','cancelled')
    ORDER BY q.stamp DESC LIMIT 100`).all();
}
