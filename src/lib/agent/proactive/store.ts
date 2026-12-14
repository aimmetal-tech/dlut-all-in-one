import { mkdirSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Timetable } from "../../campus/types.ts";
import { dataDir } from "../../site/paths.ts";
import { beijing, type Follow, type Profile } from "./match.ts";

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
      CREATE TABLE IF NOT EXISTS codes (
        user TEXT PRIMARY KEY, digest TEXT UNIQUE, expires INTEGER, bot TEXT, qq TEXT
      );
      CREATE TABLE IF NOT EXISTS robots (bot TEXT PRIMARY KEY, seen INTEGER);
      CREATE TABLE IF NOT EXISTS bindings (
        user TEXT PRIMARY KEY, bot TEXT, qq TEXT UNIQUE, version TEXT UNIQUE, enabled INTEGER, since INTEGER
      );
      CREATE TABLE IF NOT EXISTS queue (
        user TEXT, key TEXT, discovered INTEGER, reasons TEXT, state TEXT DEFAULT 'ready',
        attempts INTEGER DEFAULT 0, available INTEGER DEFAULT 0, batch TEXT, PRIMARY KEY(user,key)
      );
      CREATE INDEX IF NOT EXISTS pending ON queue(state,available);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, user TEXT, bot TEXT, qq TEXT, question TEXT, refs TEXT, message TEXT,
        state TEXT, stamp INTEGER, UNIQUE(bot,qq,message)
      );
      CREATE TABLE IF NOT EXISTS incoming (
        bot TEXT, qq TEXT, message TEXT, PRIMARY KEY(bot,qq,message)
      );
    `);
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
      year: row?.year ? String(row.year) : undefined,
      term: row?.term ? JSON.parse(String(row.term)) : undefined,
    };
  }

  binding(user: string) {
    return this.db.prepare("SELECT * FROM bindings WHERE user=?").get(user) as
      { user: string; bot: string; qq: string; version: string; enabled: number; since: number } | undefined;
  }

  issue(user: string, now: number) {
    const code = "DLUT-" + randomBytes(8).toString("hex").toUpperCase();
    this.db.prepare("INSERT OR REPLACE INTO codes(user,digest,expires) VALUES(?,?,?)")
      .run(user, createHash("sha256").update(code).digest("hex"), now + 300_000);
    return code;
  }

  identify(bot: string, qq: string, code: string, now: number) {
    return !!this.db.prepare("UPDATE codes SET bot=?,qq=?,digest=NULL WHERE digest=? AND expires>?")
      .run(bot, qq, createHash("sha256").update(code).digest("hex"), now).changes;
  }

  confirm(user: string, qq: string, now: number) {
    return this.transaction(() => {
      const inserted = this.db.prepare(`INSERT OR IGNORE INTO bindings
        SELECT user,bot,qq,?,1,? FROM codes WHERE user=? AND qq=? AND expires>?`)
        .run(crypto.randomUUID(), now, user, qq, now).changes;
      if (inserted) this.db.prepare("DELETE FROM codes WHERE user=?").run(user);
      return !!inserted;
    });
  }

  unlink(user: string) {
    this.transaction(() => {
      this.db.prepare("DELETE FROM incoming WHERE (bot,qq) IN (SELECT bot,qq FROM bindings WHERE user=?)").run(user);
      for (const table of ["bindings","codes","queue","messages"]) {
        this.db.prepare("DELETE FROM " + table + " WHERE user=?").run(user);
      }
      this.db.prepare("DELETE FROM proposals WHERE channel='qq' AND user=?").run(user);
      this.clearSchool(user);
    });
  }

  preferences(user: string, { level, major, preferences }: Profile) {
    this.db.prepare(`INSERT INTO profiles(user,level,major,preferences) VALUES (?,?,?,?)
      ON CONFLICT(user) DO UPDATE SET level=excluded.level,major=excluded.major,preferences=excluded.preferences`)
      .run(user, level, major, preferences);
  }

  clearSchool(user: string) {
    this.db.prepare("UPDATE profiles SET year=NULL,term=NULL WHERE user=?").run(user);
  }

  snapshot(user: string, number: string, table?: Pick<Timetable,"startDate"|"endDate"|"courses"|"currentSemester"|"semester">) {
    const year = number.match(/^(?:19|20)\d{2}/)?.[0] ?? null;
    const term = table && table.semester === table.currentSemester ? JSON.stringify({
      start: table.startDate.slice(0,10), end: table.endDate.slice(0,10),
      courses: [...new Set(table.courses.flatMap(c => [c.name, c.code]).filter(Boolean))],
    }) : null;
    this.db.prepare(`INSERT INTO profiles(user,year,term) VALUES (?,?,?)
      ON CONFLICT(user) DO UPDATE SET year=excluded.year,term=COALESCE(excluded.term,term)`).run(user, year, term);
  }

  follows(user: string, now = Date.now()): Follow[] {
    return this.db.prepare(`SELECT * FROM follows WHERE user=? AND (until_day='' OR until_day>=?) ORDER BY created,rowid`)
      .all(user, beijing(now)).map(r => ({ id: String(r.id), text: String(r.text), once: !!r.once_only,
        until: String(r.until_day), created: Number(r.created) }));
  }

  change(user: string, remove: string, add?: Pick<Follow,"text"|"once"|"until">, now = Date.now()) {
    if (remove && add && this.db.prepare("SELECT 1 FROM follows WHERE user=? AND text=? AND id<>?").get(user,add.text,remove)) return false;
    if (remove && !this.db.prepare("DELETE FROM follows WHERE id=? AND user=?").run(remove, user).changes) return false;
    if (add) this.db.prepare(`INSERT INTO follows VALUES(?,?,?,?,?,?)
      ON CONFLICT(user,text) DO UPDATE SET id=excluded.id,once_only=excluded.once_only,
      until_day=excluded.until_day,created=excluded.created`).run(crypto.randomUUID(), user, add.text, +add.once, add.until, now);
    return true;
  }
}

const local = globalThis as typeof globalThis & { dlutPush?: PushStore };
export function pushStore() {
  return local.dlutPush ??= new PushStore(dataDir);
}
