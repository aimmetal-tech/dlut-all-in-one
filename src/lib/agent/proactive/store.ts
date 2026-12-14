import { mkdirSync } from "node:fs";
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
