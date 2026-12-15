import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataDir } from "../site/paths.ts";
import { noticePath, sources, type Feed, type Notice } from "./feed.ts";
import { browse, normalize, NoticeSearch, type Search } from "./bm25.ts";
import { PassageIndex, VectorStore } from "./vectors.ts";
import type { Embedder } from "./embedding.ts";

export type { NoticeHit } from "./bm25.ts";
export type IndexedNotice = Notice & {
  key: string;
  text: string;
  attachments: { id: string; name: string }[];
};
export type NoticeVersion = {
  id: number; key: string; hash: string; observed: number;
  kind: "new" | "changed" | "withdrawn"; silent: number;
};
type Row = Omit<IndexedNotice, "attachments"> & { attachments: string };

const day = 86_400_000;
export const pollInterval = 600_000;

// 栏目轮询和正文抓取时间不影响内容版本。每个键只保留最后的变化，撤稿也能增量清理。
const changedText = `OLD.title IS NOT NEW.title OR OLD.source IS NOT NEW.source OR
  OLD.date IS NOT NEW.date OR OLD.url IS NOT NEW.url OR OLD.text IS NOT NEW.text OR
  OLD.attachments IS NOT NEW.attachments`;
const changedState = "OLD.stale != NEW.stale OR (OLD.fetched IS NULL) != (NEW.fetched IS NULL)";
const triggers = ["INSERT", "DELETE", "UPDATE"].map(event => {
  const key = event === "DELETE" ? "OLD.key" : "NEW.key";
  const update = event === "UPDATE";
  return `CREATE TRIGGER IF NOT EXISTS notice_revision_${event} AFTER ${event} ON notices
    ${update ? "WHEN " + changedText + " OR " + changedState : ""}
    BEGIN
      UPDATE notice_revision SET vectors=vectors+1,
        lexical=lexical+(${update ? changedText : 1}), state=state+(${update ? changedState : 1});
      INSERT INTO vector_changes(key, revision) VALUES (${key}, (SELECT vectors FROM notice_revision))
        ON CONFLICT(key) DO UPDATE SET revision=excluded.revision;
    END;`;
}).join("\n");

export class NoticeIndex {
  private db: DatabaseSync;
  private readonly directory: string;
  private readonly versioned: boolean;
  private writer?: VectorStore;
  private articles?: { version: number; missing: boolean; stale: boolean };
  private cache?: { version: number; cursor: number; engine: NoticeSearch };
  private vectors?: {
    directory: string;
    reader: VectorStore;
    snapshot?: { notices: number; vectors: number; digest: string; cursor?: number; passages: PassageIndex };
    incomplete?: { notices: number; vectors: number; digest: string };
  };

  constructor(directory: string, { readOnly = false } = {}) {
    this.directory = directory;
    if (!readOnly) mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, "notices.sqlite"), { readOnly });
    if (readOnly) {
      this.versioned = !!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='notice_revision'").get();
      return;
    }
    this.versioned = true;
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS feeds (
        source TEXT PRIMARY KEY, checked INTEGER NOT NULL, archived INTEGER,
        partial INTEGER NOT NULL, stale INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notices (
        key TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT NOT NULL, date TEXT NOT NULL,
        url TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', attachments TEXT NOT NULL DEFAULT '[]',
        heading TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', fetched INTEGER, stale INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS notices_date ON notices(date DESC, key DESC);
      CREATE INDEX IF NOT EXISTS notices_source_date ON notices(source, date DESC, key DESC);
      CREATE TABLE IF NOT EXISTS notice_baselines (source TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS notice_versions (
        id INTEGER PRIMARY KEY, key TEXT NOT NULL, hash TEXT NOT NULL, observed INTEGER NOT NULL,
        kind TEXT NOT NULL, silent INTEGER NOT NULL, snapshot TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS by_notice_version ON notice_versions(key,id DESC);
      CREATE TABLE IF NOT EXISTS notice_discovery (key TEXT PRIMARY KEY, live INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS notice_facts (
        key TEXT, hash TEXT, extractor INTEGER, facts TEXT NOT NULL, PRIMARY KEY(key,hash,extractor)
      );
      CREATE TABLE IF NOT EXISTS notice_revision (
        id INTEGER PRIMARY KEY CHECK(id=1), lexical INTEGER NOT NULL, vectors INTEGER NOT NULL, state INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO notice_revision VALUES (1,0,0,0);
      CREATE TABLE IF NOT EXISTS vector_changes (key TEXT PRIMARY KEY, revision INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS vector_changes_revision ON vector_changes(revision);
      ${triggers}
    `);
    try {
      const old = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='notice_events'").get();
      if (old) {
        this.db.exec(`INSERT OR IGNORE INTO notice_discovery SELECT key,1 FROM notice_events WHERE state='pending';
          DROP TABLE notice_events;`);
      }
      const missing = this.db.prepare(`SELECT key FROM notices n WHERE (key LIKE 'wechat/%' OR (fetched IS NOT NULL AND stale=0))
        AND NOT EXISTS(SELECT 1 FROM notice_versions v WHERE v.key=n.key)`).all();
      for (const row of missing) this.recordVersion(String(row.key));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close() {
    this.cache?.engine.close();
    this.cache = undefined;
    this.vectors?.reader.close();
    this.vectors = undefined;
    this.writer?.close();
    this.writer = undefined;
    this.db.close();
  }

  revision(field: "lexical" | "vectors" | "state") {
    if (!this.versioned) return Number(this.db.prepare("PRAGMA data_version").get()!.data_version);
    return Number(this.db.prepare("SELECT lexical,vectors,state FROM notice_revision").get()![field]);
  }

  vectorChanges(since: number) {
    if (!this.versioned) return;
    return this.db.prepare("SELECT key FROM vector_changes WHERE revision>?").all(since).map(row => String(row.key));
  }

  syncVectors(client: Embedder) {
    this.writer ??= new VectorStore(this.directory);
    return this.writer.sync(this, client);
  }

  // 同一索引下的请求共享只读连接。data_version 只能在同一连接的不同时刻比较。
  vectorSnapshot(directory: string, digest: string) {
    return this.vectorIndex(directory, digest)?.all();
  }

  vectorIndex(directory: string, digest: string): PassageIndex | undefined {
    const notices = this.revision("vectors");
    if (this.vectors?.directory !== directory) {
      this.vectors?.reader.close();
      this.vectors = undefined;
      this.vectors = { directory, reader: new VectorStore(directory, true) };
    }
    const { reader, snapshot } = this.vectors;
    const vectors = reader.dataVersion();
    if (snapshot && snapshot.notices === notices && snapshot.vectors === vectors && snapshot.digest === digest) {
      return snapshot.passages;
    }
    const { incomplete } = this.vectors;
    if (incomplete?.notices === notices && incomplete.vectors === vectors && incomplete.digest === digest) return;
    const cursor = reader.cursor();
    let keys: string[] | undefined;
    if (snapshot?.digest === digest && this.versioned) {
      const changed = this.vectorChanges(snapshot.notices)!;
      if (snapshot.vectors === vectors) keys = changed;
      else if (snapshot.cursor !== undefined && cursor !== undefined && cursor > snapshot.cursor) {
        keys = [...new Set([...changed, ...reader.changed(snapshot.cursor)])];
      }
    }
    const rows = reader.snapshot(this, digest, keys);
    if (notices !== this.revision("vectors") || vectors !== reader.dataVersion()) return;
    if (!rows) {
      // 只保留上次完整版本作增量基线，不允许检索到变更前的分片。
      this.vectors.incomplete = { notices, vectors, digest };
      return;
    }
    const passages = keys ? snapshot!.passages : new PassageIndex();
    passages.replace(rows, keys);
    this.vectors.snapshot = { notices, vectors, digest, cursor, passages };
    this.vectors.incomplete = undefined;
    return passages;
  }

  search(query: Search) {
    if (query.key || !query.terms.some(t => normalize(t))) return browse(this.db, query);
    const version = this.revision("lexical");
    if (this.cache?.version !== version) {
      const cursor = this.revision("vectors");
      const keys = this.cache && this.vectorChanges(this.cache.cursor);
      if (this.cache && keys) {
        try {
          this.cache.engine.update(this.db, keys);
          Object.assign(this.cache, { version, cursor });
        } catch (error) {
          // 内存表及 JS 映射必须一起丢弃。
          this.cache.engine.close();
          this.cache = undefined;
          throw error;
        }
      } else {
        const engine = new NoticeSearch(this.db);
        this.cache?.engine.close();
        this.cache = { version, cursor, engine };
      }
    }
    return this.cache.engine.search(query);
  }

  get searchStats() { return this.cache?.engine.stats; }

  read(key: string): IndexedNotice | undefined {
    const row = this.db.prepare(`SELECT key, source, title, date, url, text, attachments
      FROM notices WHERE key = ?`).get(key) as Row | undefined;
    if (row) return { ...row, attachments: JSON.parse(row.attachments) };
  }

  rangeKeys({ source, from, to }: Search) {
    const column = source && source !== "software" ? "source=? AND " : "";
    const sql = `SELECT key FROM notices WHERE ${column}date BETWEEN ? AND ?
      ${source === "software" ? "AND source LIKE 'ss-%'" : ""}`;
    return this.db.prepare(sql).all(...(column ? [source!] : []), from ?? "", to ?? "9999-12-31")
      .map(row => String(row.key));
  }

  vectorDocuments(keys?: string[]): IndexedNotice[] {
    const rows = this.db.prepare(`SELECT key, source, title, date, url, text, attachments FROM notices
      WHERE ((stale=0 AND fetched IS NOT NULL) OR key LIKE 'wechat/%')
      ${keys ? "AND key IN (SELECT value FROM json_each(?))" : ""} ORDER BY date DESC, key DESC`)
      .all(...(keys ? [JSON.stringify(keys)] : [])) as Row[];
    return rows.map(row => ({ ...row, attachments: JSON.parse(row.attachments) }));
  }

  hasContent() {
    return !!this.db.prepare("SELECT 1 FROM notices WHERE fetched IS NOT NULL OR key LIKE 'wechat/%' LIMIT 1").get();
  }

  status() {
    const feeds = this.db.prepare("SELECT * FROM feeds").all();
    const version = this.revision("state");
    if (this.articles?.version !== version) {
      const row = this.db.prepare(`SELECT max(fetched IS NULL) AS missing, max(stale) AS stale
        FROM notices WHERE key NOT LIKE 'wechat/%'`).get()!;
      this.articles = { version, missing: !!row.missing, stale: !!row.stale };
    }
    return {
      partial: feeds.length < Object.keys(sources).length ||
        feeds.some(f => f.archived === null || f.partial) || this.articles.missing,
      stale: feeds.some(f => f.stale || Number(f.checked) < Date.now() - 2 * pollInterval) || this.articles.stale,
    };
  }

  archiveDue() {
    const row = this.db.prepare("SELECT count(*) AS fresh FROM feeds WHERE archived > ?").get(Date.now() - day)!;
    return row.fresh !== Object.keys(sources).length;
  }

  private recordVersion(key: string, withdrawn = false) {
    const previous = this.version(key);
    const live = this.db.prepare("DELETE FROM notice_discovery WHERE key=? RETURNING live").get(key)?.live;
    const notice = this.read(key);
    if (!notice) return;
    const snapshot = JSON.stringify(notice);
    const hash = createHash("sha256").update(snapshot).digest("hex");
    if (withdrawn ? previous?.kind === "withdrawn" : previous?.kind !== "withdrawn" && previous?.hash === hash) return;
    const kind = withdrawn ? "withdrawn" : previous && previous.kind !== "withdrawn" ? "changed" : "new";
    this.db.prepare("INSERT INTO notice_versions(key,hash,observed,kind,silent,snapshot) VALUES (?,?,?,?,?,?)")
      .run(key,hash,Date.now(),kind,Number(!previous && !live),snapshot);
  }

  version(key: string) {
    return this.db.prepare(`SELECT id,key,hash,observed,kind,silent FROM notice_versions
      WHERE key=? ORDER BY id DESC LIMIT 1`).get(key) as NoticeVersion | undefined;
  }

  versions() {
    return this.db.prepare(`SELECT id,v.key,hash,observed,kind,silent FROM notice_versions v
      LEFT JOIN notices n ON v.key=n.key WHERE id=(SELECT max(id) FROM notice_versions WHERE key=v.key)
      AND (kind='withdrawn' OR n.stale=0 OR n.key LIKE 'wechat/%') ORDER BY silent,id`).all() as NoticeVersion[];
  }

  current(key: string, version: number) {
    return !!this.db.prepare(`SELECT 1 FROM notices WHERE key=? AND (stale=0 OR key LIKE 'wechat/%')
      AND (SELECT max(id) FROM notice_versions WHERE key=?)=?`).get(key,key,version);
  }

  facts(v: NoticeVersion, extractor: number, value?: string) {
    if (value) this.db.prepare("INSERT OR IGNORE INTO notice_facts VALUES (?,?,?,?)").run(v.key,v.hash,extractor,value);
    return this.db.prepare("SELECT facts FROM notice_facts WHERE key=? AND hash=? AND extractor=?")
      .get(v.key,v.hash,extractor)?.facts as string | undefined;
  }

  merge(feeds: Feed[], archive: boolean) {
    const baseline = this.db.prepare("INSERT OR IGNORE INTO notice_baselines VALUES (?)");
    const remember = this.db.prepare("INSERT OR IGNORE INTO notice_discovery VALUES (?,?)");
    const upsert = this.db.prepare(`
      INSERT INTO notices (key, source, title, date, url, heading) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET source=excluded.source, title=excluded.title, date=excluded.date,
        url=excluded.url, heading=excluded.heading, stale=1
      WHERE (title<>excluded.title AND NOT (excluded.source LIKE 'ss-%' AND substr(excluded.title,-3)='...'
        AND instr(title,substr(excluded.title,1,length(excluded.title)-3))=1))
        OR date<>excluded.date OR source<>excluded.source OR url<>excluded.url`);
    const record = this.db.prepare(`
      INSERT INTO feeds (source, checked, archived, partial, stale) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET checked=excluded.checked, partial=excluded.partial,
        stale=excluded.stale, archived=CASE WHEN ? THEN excluded.archived ELSE archived END`);
    const prune = this.db.prepare("SELECT key FROM notices WHERE source=? AND key NOT IN (SELECT value FROM json_each(?))");
    const seen = new Set<string>();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const now = Date.now();
      for (const feed of feeds) {
        const fresh = !archive && feed.status === "ok" && !feed.partial && feed.notices.length > 0;
        const notify = fresh && !baseline.run(feed.source).changes;
        const keys = feed.notices.map(({ source, title, date, url }) => {
          const key = noticePath(url)?.slice("/notices/".length) ?? `wechat/${url.split("/").at(-1)}`;
          const result = upsert.run(key, source, title, date, url, normalize(title));
          if (result.changes) {
            remember.run(key,Number(notify));
            if (key.startsWith("wechat/")) this.recordVersion(key);
          }
          seen.add(key);
          return key;
        });
        // 只用完整且新鲜的整栏快照判定撤稿，首页滚动和缺页都不能删掉历史数据。
        const complete = archive && feed.status === "ok" && !feed.partial && keys.length > 0;
        if (complete) {
          for (const row of prune.all(feed.source,JSON.stringify(keys))) {
            this.recordVersion(String(row.key),true);
            this.db.prepare("DELETE FROM notices WHERE key=?").run(row.key);
          }
        }
        record.run(feed.source, now, complete ? now : null,
          Number(!!feed.partial || !keys.length), Number(feed.status !== "ok"), Number(archive));
      }
      this.db.exec("COMMIT");
      return seen;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  pending() {
    return this.db.prepare(`SELECT key FROM notices WHERE key NOT LIKE 'wechat/%'
      AND (fetched IS NULL OR stale=1 OR fetched<=?) ORDER BY date DESC, key DESC`)
      .all(Date.now() - day).map(row => String(row.key));
  }

  save(key: string, text: string, attachments: IndexedNotice["attachments"], fullTitle?: string) {
    const content = [text, ...attachments.map(file => file.name)].map(normalize).join("\n");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db.prepare(`UPDATE notices SET text=?, attachments=?, content=?, fetched=?, stale=0,
        title=coalesce(?,title), heading=coalesce(?,heading) WHERE key=?`)
        .run(text, JSON.stringify(attachments), content, Date.now(), fullTitle ?? null, fullTitle ? normalize(fullTitle) : null, key);
      if (result.changes) this.recordVersion(key);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  markStale(key: string) {
    this.db.prepare("UPDATE notices SET stale=1 WHERE key=?").run(key);
  }
}

// 热更新时重新加载检索逻辑。后台同步和请求通过同一份 WAL 数据库共享数据。
let currentIndex: NoticeIndex | undefined;
export function noticeIndex() {
  return currentIndex ??= new NoticeIndex(dataDir);
}
