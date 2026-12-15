import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Timetable } from "../../campus/types.ts";
import { dataDir } from "../../site/paths.ts";
import { recordSignal } from "./learning.ts";
import { beijing } from "./dates.ts";
import { defaults, type Follow, type Interest, type Profile } from "./match.ts";

export class PushStore {
  readonly db: DatabaseSync;
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, "proactive.sqlite"));
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS profiles (
        user TEXT PRIMARY KEY, level TEXT DEFAULT '', major TEXT DEFAULT '', preferences TEXT DEFAULT '',
        year TEXT, term TEXT
      );
      CREATE TABLE IF NOT EXISTS follows (
        id TEXT PRIMARY KEY, user TEXT NOT NULL, text TEXT NOT NULL, once_only INTEGER NOT NULL,
        until_day TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(user,text)
      );
      CREATE TABLE IF NOT EXISTS proposals (
        user TEXT, channel TEXT, change TEXT, expires INTEGER, PRIMARY KEY(user,channel)
      );
      DROP TABLE IF EXISTS codes;
      CREATE TABLE IF NOT EXISTS robots (bot TEXT PRIMARY KEY, seen INTEGER);
      CREATE TABLE IF NOT EXISTS bindings (
        user TEXT PRIMARY KEY, bot TEXT, qq TEXT UNIQUE, version TEXT UNIQUE, enabled INTEGER, since INTEGER
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, user TEXT, bot TEXT, qq TEXT, question TEXT, refs TEXT, message TEXT,
        state TEXT, stamp INTEGER, UNIQUE(bot,qq,message)
      );
      CREATE TABLE IF NOT EXISTS incoming (
        bot TEXT, qq TEXT, message TEXT, PRIMARY KEY(bot,qq,message)
      );
      CREATE TABLE IF NOT EXISTS consumed (key TEXT PRIMARY KEY, version INTEGER);
      CREATE TABLE IF NOT EXISTS matters (
        id TEXT PRIMARY KEY, version INTEGER, key TEXT, facts TEXT, notice TEXT, state TEXT,
        observed INTEGER, silent INTEGER, change TEXT, ends INTEGER
      );
      CREATE TABLE IF NOT EXISTS matter_sources (
        matter TEXT, key TEXT, version INTEGER, facts TEXT, notice TEXT, current INTEGER,
        PRIMARY KEY(matter,key,version)
      );
      CREATE INDEX IF NOT EXISTS source_changes ON matter_sources(key,current);
      CREATE TABLE IF NOT EXISTS reviews (
        user TEXT, concern TEXT, revision INTEGER, matter TEXT, version INTEGER, result TEXT,
        PRIMARY KEY(user,concern,revision,matter,version)
      );
      CREATE TABLE IF NOT EXISTS impacts (
        user TEXT, matter TEXT, version INTEGER, detail TEXT, state TEXT, created INTEGER,
        seen INTEGER, attending INTEGER DEFAULT 0, PRIMARY KEY(user,matter)
      );
      CREATE TABLE IF NOT EXISTS outcomes (
        user TEXT, matter TEXT, version INTEGER, action TEXT, target TEXT, stamp INTEGER
      );
      CREATE INDEX IF NOT EXISTS outcome_lookup ON outcomes(user,matter,action);
      CREATE TABLE IF NOT EXISTS muted (user TEXT,category TEXT,PRIMARY KEY(user,category));
      CREATE TABLE IF NOT EXISTS commands (user TEXT, token TEXT, response TEXT, PRIMARY KEY(user,token));
      CREATE TABLE IF NOT EXISTS agenda_queue (
        id TEXT PRIMARY KEY, user TEXT, matter TEXT, version INTEGER, purpose TEXT, planned INTEGER,
        available INTEGER, expires INTEGER, state TEXT, reason TEXT, batch TEXT, attempts INTEGER DEFAULT 0,
        policy INTEGER DEFAULT 1, binding TEXT, stamp INTEGER
      );
      CREATE INDEX IF NOT EXISTS due_agenda ON agenda_queue(state,available);
      CREATE INDEX IF NOT EXISTS user_agenda ON agenda_queue(user,matter);
      CREATE TABLE IF NOT EXISTS learning (user TEXT PRIMARY KEY, enabled INTEGER);
      CREATE TABLE IF NOT EXISTS signals (
        user TEXT,topic TEXT,day TEXT,action TEXT,count INTEGER,PRIMARY KEY(user,topic,day,action)
      );
      CREATE TABLE IF NOT EXISTS rule_modes (rule TEXT PRIMARY KEY, enabled INTEGER, stamp INTEGER);
      CREATE TABLE IF NOT EXISTS evaluations (
        user TEXT,matter TEXT,version INTEGER,rule TEXT,level TEXT,reason TEXT,mode TEXT,
        planned INTEGER,deadline INTEGER,stamp INTEGER,seen INTEGER,review TEXT,
        PRIMARY KEY(user,matter,version,rule)
      );
      CREATE INDEX IF NOT EXISTS rule_time ON evaluations(rule,stamp);
      CREATE TABLE IF NOT EXISTS changes (user TEXT,action TEXT,stamp INTEGER);
      CREATE TABLE IF NOT EXISTS deliveries (
        user TEXT, plan TEXT, batch TEXT, state TEXT, claimed INTEGER, received INTEGER,
        PRIMARY KEY(plan,batch)
      );
    `);
    this.transaction(()=>{
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('impacts') WHERE name='snooze'").get()) {
        this.db.exec("ALTER TABLE impacts ADD COLUMN snooze INTEGER");
      }
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('profiles') WHERE name='synced'").get()) {
        this.db.exec(`ALTER TABLE profiles ADD COLUMN synced INTEGER DEFAULT 0;
          ALTER TABLE profiles ADD COLUMN updated INTEGER DEFAULT 0;
          ALTER TABLE profiles ADD COLUMN revision INTEGER DEFAULT 1;
          ALTER TABLE profiles ADD COLUMN campus TEXT DEFAULT '';
          UPDATE profiles SET year=NULL,term=NULL;
          INSERT OR IGNORE INTO matter_sources SELECT id,key,version,facts,notice,state!='已撤回' FROM matters;`);
      }
      if (!this.db.prepare("SELECT 1 FROM pragma_table_info('follows') WHERE name='policy'").get()) {
        this.db.exec(`ALTER TABLE follows ADD COLUMN policy TEXT DEFAULT '{}';
          ALTER TABLE follows ADD COLUMN status TEXT DEFAULT 'active';
          ALTER TABLE follows ADD COLUMN locked TEXT;
          ALTER TABLE follows ADD COLUMN source TEXT DEFAULT 'user';
          ALTER TABLE follows ADD COLUMN revision INTEGER DEFAULT 1;
          DELETE FROM proposals;`);
      }
      if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='queue'").get()) {
        this.db.exec(`INSERT OR IGNORE INTO agenda_queue(id,user,matter,version,purpose,planned,available,state,reason,batch,attempts,stamp)
          SELECT 'old:'||user||':'||key,user,key,0,'旧通知',discovered,available,
          CASE state WHEN 'sending' THEN 'unknown' WHEN 'ready' THEN 'cancelled' ELSE state END,
          '旧版投递记录',batch,attempts,discovered FROM queue;
          ALTER TABLE queue RENAME TO legacy_queue;`);
      }
    });
  }

  transaction<T>(work: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  profile(user: string): Profile {
    const row = this.db.prepare("SELECT * FROM profiles WHERE user=?").get(user);
    return {
      level: String(row?.level ?? ""), major: String(row?.major ?? ""), preferences: String(row?.preferences ?? ""),
      campus:String(row?.campus??""),synced:!!row?.synced,updated:Number(row?.updated??0),revision:Number(row?.revision??0),
      year: row?.year ? String(row.year) : undefined,
      term: row?.term ? JSON.parse(String(row.term)) : undefined,
    };
  }

  binding(user: string) {
    return this.db.prepare("SELECT * FROM bindings WHERE user=?").get(user) as
      { user: string; bot: string; qq: string; version: string; enabled: number; since: number } | undefined;
  }

  latestBot() {
    return this.db.prepare("SELECT bot FROM robots ORDER BY seen DESC, rowid DESC LIMIT 1").get()?.bot as string | undefined;
  }

  bind(user: string, qq: string, now: number) {
    return this.transaction(() => {
      const bot = this.latestBot();
      if (!bot) return "no-bot";
      if (this.binding(user)) return "already-bound";
      const inserted = this.db.prepare(`INSERT INTO bindings(user,bot,qq,version,enabled,since)
        VALUES(?,?,?,?,1,?) ON CONFLICT(qq) DO NOTHING`).run(user,bot,qq,crypto.randomUUID(),now);
      return inserted.changes ? "bound" : "occupied";
    });
  }

  unlink(user: string) {
    this.transaction(() => {
      this.db.prepare("DELETE FROM incoming WHERE (bot,qq) IN (SELECT bot,qq FROM bindings WHERE user=?)").run(user);
      for (const table of ["bindings","messages"]) {
        this.db.prepare("DELETE FROM " + table + " WHERE user=?").run(user);
      }
      this.db.prepare("DELETE FROM proposals WHERE channel='qq' AND user=?").run(user);
      this.db.prepare("DELETE FROM commands WHERE user=? AND token LIKE 'qq:%'").run(user);
      this.cancel(user,"已解绑");
    });
  }

  preferences(user:string,{level,major,preferences,campus=""}:Pick<Profile,"major"|"level"|"preferences"> & {campus?:string}) {
    this.db.prepare(`INSERT INTO profiles(user,level,major,preferences,campus) VALUES (?,?,?,?,?)
      ON CONFLICT(user) DO UPDATE SET level=excluded.level,major=excluded.major,preferences=excluded.preferences,
      campus=excluded.campus,revision=revision+1`).run(user,level,major,preferences,campus);
  }

  consent(user:string,enabled:boolean) {
    this.db.prepare(`INSERT INTO profiles(user,synced) VALUES(?,?) ON CONFLICT(user)
      DO UPDATE SET synced=excluded.synced,revision=revision+1`).run(user,+enabled);
    if (!enabled) this.clearSchool(user);
  }

  clearSchool(user:string) {
    this.db.prepare("UPDATE profiles SET year=NULL,term=NULL,updated=0,revision=revision+1 WHERE user=?").run(user);
    this.db.prepare(`UPDATE impacts SET detail=json_set(detail,'$.level','不确定','$.reason','需要刷新教务资料',
      '$.priority',0,'$.codes',json('["资料失效"]')) WHERE user=? AND json_extract(detail,'$.school')=1`).run(user);
    this.db.prepare(`UPDATE agenda_queue SET state='cancelled',reason='画像变化' WHERE user=? AND state='ready'
      AND matter IN (SELECT matter FROM impacts WHERE user=? AND json_extract(detail,'$.school')=1)`).run(user,user);
  }

  snapshot(user:string,number:string,table?:Timetable,now=Date.now()) {
    const year=number.match(/^(?:19|20)\d{2}/)?.[0]??null;
    const term=table && table.semester===table.currentSemester ? JSON.stringify({
      start:table.startDate.slice(0,10),end:table.endDate.slice(0,10),semester:table.semester,
      courses:table.courses.map(({name,code,classCode,teachers,published,exempt,needsSchedule})=>
        ({name,code,classCode,teachers,published,exempt,needsSchedule})),
      sessions:table.sessions,periods:table.periods,
    }) : null;
    return this.db.prepare(`UPDATE profiles SET year=?,term=?,updated=?,revision=revision+1
      WHERE user=? AND synced=1`).run(year,term,now,user).changes;
  }

  clearAssistant(user:string) {
    this.transaction(()=>{
      this.db.prepare(`DELETE FROM messages WHERE user=? AND id IN
        (SELECT batch FROM deliveries WHERE user=? UNION SELECT batch FROM agenda_queue WHERE user=?)`).run(user,user,user);
      for (const table of ["profiles","follows","proposals","reviews","impacts","outcomes","muted",
        "agenda_queue","deliveries","commands","signals","learning","evaluations","changes"]) this.db.prepare("DELETE FROM "+table+" WHERE user=?").run(user);
      this.db.prepare("UPDATE bindings SET enabled=0 WHERE user=?").run(user);
      if (this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='legacy_queue'").get()) {
        this.db.prepare("DELETE FROM legacy_queue WHERE user=?").run(user);
      }
    });
  }

  follows(user: string, now = Date.now(), all = false): Follow[] {
    return this.db.prepare(`SELECT * FROM follows WHERE user=? AND (? OR (status='active' AND
      (until_day='' OR until_day>=?))) ORDER BY created,rowid`).all(user,+all,beijing(now)).map(r=>({
      ...defaults,...JSON.parse(String(r.policy)),id:String(r.id),text:String(r.text),once:!!r.once_only,
      until:String(r.until_day),created:Number(r.created),status:r.status,locked:r.locked,source:r.source,revision:r.revision,
    }));
  }

  cancel(user:string, reason:string, matter?:string, now=Date.now()) {
    this.db.prepare(`UPDATE agenda_queue SET state='cancelled',reason=?,stamp=?
      WHERE user=? AND state='ready' AND (? IS NULL OR matter=?)`).run(reason,now,user,matter??null,matter??null);
  }

  change(user:string,remove:string,add?:Interest,now=Date.now(),source:Follow["source"]="user") {
    const old = this.follows(user,now,true);
    const before = old.find(f=>f.id===remove);
    if (remove && !before) return false;
    const same = old.find(f=>f.text===add?.text);
    if (same && remove && same.id!==remove) return false;
    if (add) {
      const {include,exclude,digests,hours,urgent,qq} = {...defaults,...before,...add};
      const policy = JSON.stringify({include,exclude,digests,hours,urgent,qq});
      const id = before?.id ?? same?.id ?? crypto.randomUUID();
      this.db.prepare(`INSERT INTO follows(id,user,text,once_only,until_day,created,policy,source)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET text=excluded.text,once_only=excluded.once_only,
        until_day=excluded.until_day,policy=excluded.policy,revision=revision+1,
        locked=CASE WHEN text=excluded.text AND excluded.once_only AND status!='finished' THEN locked END,
        status=CASE WHEN status='finished' THEN 'active' ELSE status END`)
        .run(id,user,add.text,+add.once,add.until,now,policy,source);
    } else {
      if (before) recordSignal(this,user,before.text,"取消关注",now);
      this.db.prepare("DELETE FROM follows WHERE user=? AND id=?").run(user,remove);
      this.db.prepare("DELETE FROM reviews WHERE user=? AND concern=?").run(user,remove);
    }
    this.db.prepare("INSERT INTO changes VALUES(?,?,?)").run(user,add?(before||same?"edit":"add"):"remove",now);
    if (before || same) this.invalidate(user,(before??same)!.id,now);
    return true;
  }

  invalidate(user:string,id:string,now:number) {
    const affected = this.db.prepare(`SELECT matter FROM impacts WHERE user=? AND state='open'
      AND EXISTS(SELECT 1 FROM json_each(impacts.detail,'$.matches') WHERE json_extract(value,'$.id')=?)`).all(user,id);
    for (const row of affected) this.cancel(user,"关注已变化",String(row.matter),now);
  }

  pause(user:string,id:string,paused:boolean,now=Date.now()) {
    const changed = this.db.prepare(`UPDATE follows SET status=? WHERE user=? AND id=? AND status!='finished'`)
      .run(paused?"paused":"active",user,id).changes;
    if (changed) this.db.prepare("INSERT INTO changes VALUES(?,?,?)").run(user,paused?"pause":"resume",now);
    if (paused) this.invalidate(user,id,now);
    return !!changed;
  }
}

const local = globalThis as typeof globalThis & { dlutPush?: PushStore };
export function pushStore() {
  return local.dlutPush ??= new PushStore(dataDir);
}
