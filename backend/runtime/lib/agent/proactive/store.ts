import { database, type Database } from "../../database.ts";
import type { Timetable } from "../../campus/types.ts";
import { recordSignal } from "./learning.ts";
import { beijing } from "./dates.ts";
import { defaults, type Follow, type Interest, type Profile } from "./match.ts";

export class PushStore {
  readonly db: Database;
  constructor(db = database()) { this.db = db; }

  async transaction<T>(work: () => Promise<T>) { return await this.db.transaction(work); }

  async profile(user: string): Promise<Profile> {
    const row = await this.db.get(`SELECT * FROM profiles WHERE "user"=$1`, user);
    return {
      level: String(row?.level ?? ""), major: String(row?.major ?? ""), preferences: String(row?.preferences ?? ""),
      campus:String(row?.campus??""),synced:!!row?.synced,updated:Number(row?.updated??0),revision:Number(row?.revision??0),
      year: row?.year ? String(row.year) : undefined,
      term: row?.term ? JSON.parse(String(row.term)) : undefined,
    };
  }

  async binding(user: string) {
    return await this.db.get(`SELECT * FROM bindings WHERE "user"=$1`, user) as
      { user: string; bot: string; qq: string; version: string; enabled: number; since: number; chat_epoch: number } | undefined;
  }

  async latestBot() {
    return (await this.db.get(`SELECT bot FROM robots ORDER BY seen DESC, bot DESC LIMIT 1`))?.bot as string | undefined;
  }

  async bind(user: string, qq: string, now: number) {
    return await this.transaction(async () => {
      const bot = await this.latestBot();
      if (!bot) return "no-bot";
      if (await this.binding(user)) return "already-bound";
      const inserted = await this.db.run(`INSERT INTO bindings("user",bot,qq,version,enabled,since)
        VALUES($1,$2,$3,$4,1,$5) ON CONFLICT(qq) DO NOTHING`, user, bot, qq, crypto.randomUUID(), now);
      return inserted ? "bound" : "occupied";
    });
  }

  async unlink(user: string) {
    await this.transaction(async () => {
      await this.db.run(`DELETE FROM incoming WHERE (bot,qq) IN (SELECT bot,qq FROM bindings WHERE "user"=$1)`, user);
      for (const table of ["bindings","messages"]) {
        await this.db.run(`DELETE FROM ${table} WHERE "user"=$1`, user);
      }
      await this.db.run(`DELETE FROM proposals WHERE channel='qq' AND "user"=$1`, user);
      await this.db.run(`DELETE FROM commands WHERE "user"=$1 AND token LIKE 'qq:%'`, user);
      await this.cancel(user,"已解绑");
    });
  }

  async preferences(user:string,{level,major,preferences,campus=""}:Pick<Profile,"major"|"level"|"preferences"> & {campus?:string}) {
    await this.db.run(`INSERT INTO profiles("user",level,major,preferences,campus) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT("user") DO UPDATE SET level=excluded.level,major=excluded.major,preferences=excluded.preferences,
      campus=excluded.campus,revision=profiles.revision+1`, user, level, major, preferences, campus);
  }

  async consent(user:string,enabled:boolean) {
    await this.db.run(`INSERT INTO profiles("user",synced) VALUES($1,$2) ON CONFLICT("user")
      DO UPDATE SET synced=excluded.synced,revision=profiles.revision+1`, user, +enabled);
    if (!enabled) await this.clearSchool(user,true);
  }

  async rememberYear(user:string, studentNumber:string) {
    const year=studentNumber.match(/^(?:19|20)\d{2}/)?.[0];
    if (!year) return false;
    return !!await this.db.run(`INSERT INTO profiles("user",year) VALUES($1,$2)
      ON CONFLICT("user") DO UPDATE SET year=excluded.year,revision=profiles.revision+1
      WHERE profiles.year IS DISTINCT FROM excluded.year`,user,year);
  }

  async clearSchool(user:string, keepYear=false) {
    await this.transaction(async()=>{
      await this.db.run('UPDATE profiles SET year=CASE WHEN $2 THEN year END,term=NULL,updated=0,revision=revision+1 WHERE "user"=$1',user,keepYear);
      const invalid=await this.db.all(`UPDATE impacts SET detail=(detail::jsonb ||
        '{"level":"不确定","reason":"需要刷新教务资料","priority":0,"codes":["资料失效"],"advice":"请重新核实教务资料。"}')::text
        WHERE "user"=$1 AND ((detail::jsonb->>'school')='true' OR (NOT $2 AND (detail::jsonb->>'codes') LIKE '%入学年份%'))
        RETURNING matter`,user,keepYear);
      if(invalid.length)await this.db.run(`UPDATE agenda_queue SET state='cancelled',reason='画像变化'
        WHERE "user"=$1 AND state='ready' AND matter=ANY($2::text[])`,user,invalid.map(r=>r.matter));
    });
  }

  async snapshot(user:string,number:string,table?:Timetable,now=Date.now()) {
    const year=number.match(/^(?:19|20)\d{2}/)?.[0]??null;
    const term=table && table.semester===table.currentSemester ? JSON.stringify({
      start:table.startDate.slice(0,10),end:table.endDate.slice(0,10),semester:table.semester,
      courses:table.courses.map(({name,code,classCode,teachers,published,exempt,needsSchedule})=>
        ({name,code,classCode,teachers,published,exempt,needsSchedule})),
      sessions:table.sessions,periods:table.periods,
    }) : null;
    return await this.db.run(`UPDATE profiles SET year=$1,term=$2,updated=$3,revision=profiles.revision+1
      WHERE "user"=$4 AND synced=1`, year, term, now, user);
  }

  async clearAssistant(user:string) {
    await this.transaction(async ()=>{
      await this.db.run(`DELETE FROM messages WHERE "user"=$1 AND id IN
        (SELECT batch FROM deliveries WHERE "user"=$2 UNION SELECT batch FROM agenda_queue WHERE "user"=$3)`, user, user, user);
      for (const table of ["profiles","follows","proposals","reviews","impacts","outcomes","muted",
        "agenda_queue","deliveries","commands","signals","learning","evaluations","changes"]) await this.db.run(`DELETE FROM ${table} WHERE "user"=$1`, user);
      await this.db.run(`UPDATE bindings SET enabled=0 WHERE "user"=$1`, user);

    });
  }

  async follows(user: string, now = Date.now(), all = false): Promise<Follow[]> {
    return (await this.db.all(`SELECT * FROM follows WHERE "user"=$1 AND ($2 OR (status='active' AND
      (until_day='' OR until_day>=$3))) ORDER BY created,id`, user, all, beijing(now))).map(r=>({
      ...defaults,...JSON.parse(String(r.policy)),id:String(r.id),text:String(r.text),once:!!r.once_only,
      until:String(r.until_day),created:Number(r.created),status:r.status,locked:r.locked,source:r.source,revision:r.revision,
    }));
  }

  async cancel(user:string, reason:string, matter?:string, now=Date.now()) {
    await this.db.run(`UPDATE agenda_queue SET state='cancelled',reason=$1,stamp=$2
      WHERE "user"=$3 AND state='ready' AND ($4::text IS NULL OR matter=$5)`, reason, now, user, matter??null, matter??null);
  }

  async change(user:string,remove:string,add?:Interest,now=Date.now(),source:Follow["source"]="user") {
    const old = await this.follows(user,now,true);
    const before = old.find(f=>f.id===remove);
    if (remove && !before) return false;
    const same = old.find(f=>f.text===add?.text);
    if (same && remove && same.id!==remove) return false;
    if (add) {
      const {include,exclude,digests,hours,urgent,qq,instant,eligibleOnly} = {...defaults,...before,...add};
      const policy = JSON.stringify({include,exclude,digests,hours,urgent,qq,instant,eligibleOnly});
      const id = before?.id ?? same?.id ?? crypto.randomUUID();
      await this.db.run(`INSERT INTO follows(id,"user",text,once_only,until_day,created,policy,source)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(id) DO UPDATE SET text=excluded.text,once_only=excluded.once_only,
        until_day=excluded.until_day,policy=excluded.policy,revision=follows.revision+1,
        locked=CASE WHEN follows.text=excluded.text AND excluded.once_only=1 AND follows.status!='finished' THEN follows.locked END,
        status=CASE WHEN follows.status='finished' THEN 'active' ELSE follows.status END`, id, user, add.text, +add.once, add.until, now, policy, source);
    } else {
      if (before) await recordSignal(this,user,before.text,"取消关注",now);
      await this.db.run(`DELETE FROM follows WHERE "user"=$1 AND id=$2`, user, remove);
      await this.db.run(`DELETE FROM reviews WHERE "user"=$1 AND concern=$2`, user, remove);
    }
    await this.db.run(`INSERT INTO changes VALUES($1,$2,$3)`, user, add?(before||same?"edit":"add"):"remove", now);
    if (before || same) await this.invalidate(user,(before??same)!.id,now);
    return true;
  }

  async invalidate(user:string,id:string,now:number) {
    const affected = await this.db.all(`SELECT matter FROM impacts WHERE "user"=$1 AND state='open'
      AND EXISTS(SELECT 1 FROM jsonb_array_elements(impacts.detail::jsonb->'matches') AS entries(value) WHERE (value::jsonb->>'id')=$2)`, user, id);
    for (const row of affected) await this.cancel(user,"关注已变化",String(row.matter),now);
  }

  async pause(user:string,id:string,paused:boolean,now=Date.now()) {
    const changed = await this.db.run(`UPDATE follows SET status=$1 WHERE "user"=$2 AND id=$3 AND status!='finished'`, paused?"paused":"active", user, id);
    if (changed) await this.db.run(`INSERT INTO changes VALUES($1,$2,$3)`, user, paused?"pause":"resume", now);
    if (paused) await this.invalidate(user,id,now);
    return !!changed;
  }
}

const local = globalThis as typeof globalThis & { dlutPush?: PushStore };
export function pushStore() {
  return local.dlutPush ??= new PushStore();
}
