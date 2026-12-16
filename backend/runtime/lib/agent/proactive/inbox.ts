import { validSchool } from "./impact.ts";
import type { PushStore } from "./store.ts";
import { expire, matterOf, type Detail } from "./ledger.ts";

export async function inbox(store:PushStore,user:string,now:number) {
  const {db}=store;
  await store.transaction(async ()=>await expire(store,now));
  const profile=await store.profile(user);
  await db.run(`UPDATE impacts SET snooze=NULL,seen=NULL WHERE "user"=$1 AND snooze<=$2`, user, now);
  const cards=(await db.all(`SELECT m.*,i.detail,i.seen,i.attending,i.created,
    (SELECT min(available) FROM agenda_queue WHERE "user"=i."user" AND matter=m.id AND state='ready') AS next
    FROM impacts i JOIN matters m ON m.id=i.matter AND i.version=m.version
    WHERE i."user"=$1 AND i.state='open' AND m.state='open' AND i.snooze IS NULL
    ORDER BY (i.detail::jsonb->>'priority') DESC,m.ends IS NULL,m.ends,i.created DESC`, user)).map(row=>({
      ...matterOf(row),detail:JSON.parse(String(row.detail)) as Detail,seen:!!row.seen,
      attending:!!row.attending,next:row.next as number|null,
    })).map(async card=>{
      const {detail,notice}=card;
      if (detail.school && !validSchool(profile,now)) {
        detail.level="不确定";
        detail.reason="需要刷新教务资料";
        detail.codes=["资料失效"];
      }
      const sources=await db.all(`SELECT key,version,(notice::jsonb->>'title') title,(notice::jsonb->>'url') url,
        (notice::jsonb->>'date') date,(facts::jsonb->>'topic') alias FROM matter_sources
        WHERE matter=$1 AND current=1 ORDER BY version DESC`, card.id);
      return {...card,notice:{...notice,text:""},sources};
    });
  const history=await db.all(`SELECT q.purpose action,q.state,q.reason,q.stamp,q.planned,
      coalesce((m.facts::jsonb->>'topic'),q.matter) topic FROM agenda_queue q LEFT JOIN matters m ON q.matter=m.id
      WHERE q."user"=$1 UNION ALL SELECT o.action,'outcome','',o.stamp,CASE WHEN o.action='稍后' THEN cast(o.target AS bigint) END,(m.facts::jsonb->>'topic')
      FROM outcomes o JOIN matters m ON o.matter=m.id WHERE o."user"=$2 ORDER BY stamp DESC LIMIT 200`, user, user);
  const muted = (await db.all(`SELECT category FROM muted WHERE "user"=$1`, user)).map(r=>String(r.category));
  return {cards:await Promise.all(cards),history,muted};
}

export async function diagnostics(store:PushStore,from:number,rule:string) {
  return await store.db.all(`SELECT q.state,q.stamp,q.reason,q.purpose,q.attempts,(m.facts::jsonb->>'topic') topic
    FROM agenda_queue q LEFT JOIN matters m ON q.matter=m.id WHERE q.state IN ('failed','unknown','cancelled')
    AND q.stamp>=$1 AND ($2='' OR EXISTS(SELECT 1 FROM evaluations e WHERE e."user"=q."user" AND e.matter=q.matter
      AND e.version=q.version AND e.rule=$3)) ORDER BY q.stamp DESC LIMIT 100`, from, rule, rule);
}
