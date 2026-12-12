import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataDir } from "../site/paths.ts";
import { noticePath, sources, type Feed, type Notice, type Source } from "./feed.ts";

export type NoticeHit = Notice & { key: string; snippet: string };
export type IndexedNotice = Notice & {
  key: string;
  text: string;
  attachments: { id: string; name: string }[];
};
type Search = { terms: string[]; source?: Source; from?: string; to?: string };
type Row = Omit<IndexedNotice, "attachments"> & { attachments: string };

const day = 86_400_000;
export const pollInterval = 600_000;
const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");

function snippet(text: string, terms: string[]) {
  const content = text.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (content.length <= 160) return content;
  const compact = normalize(content);
  const matches = terms.map(term => compact.indexOf(term)).filter(i => i >= 0);
  let offset = matches.length ? Math.min(...matches) : 0;
  let position = 0;
  while (offset > 0 && position < content.length) {
    if (content[position++] !== " ") offset--;
  }
  const start = Math.max(0, position - 40);
  return (start ? "…" : "") + content.slice(start, start + 160) + (start + 160 < content.length ? "…" : "");
}

export class NoticeIndex {
  private db: DatabaseSync;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, "notices.sqlite"));
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS feeds (
        source TEXT PRIMARY KEY, checked INTEGER NOT NULL, archived INTEGER,
        partial INTEGER NOT NULL, stale INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notices (
        key TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT NOT NULL, date TEXT NOT NULL,
        url TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', attachments TEXT NOT NULL DEFAULT '[]',
        heading TEXT NOT NULL, content TEXT NOT NULL DEFAULT '', fetched INTEGER, stale INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  close() { this.db.close(); }

  search({ terms, source, from, to }: Search): NoticeHit[] {
    const words = [...new Set(terms.map(normalize).filter(Boolean))];
    // 中文单字和两字词也要精确命中。空关键词按发布时间列出。
    const rows = this.db.prepare(`
      SELECT n.key, source, title, date, url, text, attachments
      FROM notices n, json_each(?) term
      WHERE (? IS NULL OR source = ?) AND date BETWEEN ? AND ?
        AND (instr(heading, term.value) > 0 OR instr(content, term.value) > 0)
      GROUP BY n.key
      ORDER BY count(*) DESC, sum(instr(heading, term.value) > 0) DESC, date DESC, n.key DESC
      LIMIT 10`).all(JSON.stringify(words.length ? words : [""]), source ?? null, source ?? null,
        from ?? "", to ?? "9999-12-31") as Row[];
    return rows.map(({ text, attachments, ...notice }) => {
      const files: IndexedNotice["attachments"] = JSON.parse(attachments);
      return { ...notice, snippet: snippet([text, ...files.map(file => file.name)].join("\n"), words) };
    });
  }

  read(key: string): IndexedNotice | undefined {
    const row = this.db.prepare(`SELECT key, source, title, date, url, text, attachments
      FROM notices WHERE key = ?`).get(key) as Row | undefined;
    if (row) return { ...row, attachments: JSON.parse(row.attachments) };
  }

  hasContent() {
    return !!this.db.prepare("SELECT 1 FROM notices WHERE fetched IS NOT NULL OR key LIKE 'wechat/%' LIMIT 1").get();
  }

  status() {
    const feeds = this.db.prepare("SELECT * FROM feeds").all();
    const articles = this.db.prepare(`SELECT max(fetched IS NULL) AS missing, max(stale) AS stale
      FROM notices WHERE key NOT LIKE 'wechat/%'`).get()!;
    return {
      partial: feeds.length < Object.keys(sources).length ||
        feeds.some(f => f.archived === null || f.partial) || !!articles.missing,
      stale: feeds.some(f => f.stale || Number(f.checked) < Date.now() - 2 * pollInterval) || !!articles.stale,
    };
  }

  archiveDue() {
    const row = this.db.prepare("SELECT count(*) AS fresh FROM feeds WHERE archived > ?").get(Date.now() - day)!;
    return row.fresh !== Object.keys(sources).length;
  }

  merge(feeds: Feed[], archive: boolean) {
    const upsert = this.db.prepare(`
      INSERT INTO notices (key, source, title, date, url, heading) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET source=excluded.source, title=excluded.title, date=excluded.date,
        url=excluded.url, heading=excluded.heading, stale=1
      WHERE title<>excluded.title OR date<>excluded.date OR source<>excluded.source OR url<>excluded.url`);
    const record = this.db.prepare(`
      INSERT INTO feeds (source, checked, archived, partial, stale) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET checked=excluded.checked, partial=excluded.partial,
        stale=excluded.stale, archived=CASE WHEN ? THEN excluded.archived ELSE archived END`);
    const prune = this.db.prepare("DELETE FROM notices WHERE source=? AND key NOT IN (SELECT value FROM json_each(?))");
    const seen = new Set<string>();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const now = Date.now();
      for (const feed of feeds) {
        const keys = feed.notices.map(({ source, title, date, url }) => {
          const key = noticePath(url)?.slice("/notices/".length) ?? `wechat/${url.split("/").at(-1)}`;
          upsert.run(key, source, title, date, url, normalize(title));
          seen.add(key);
          return key;
        });
        // 只用完整且新鲜的整栏快照判定撤稿，首页滚动和缺页都不能删掉历史数据。
        const complete = archive && feed.status === "ok" && !feed.partial && keys.length > 0;
        if (complete) prune.run(feed.source, JSON.stringify(keys));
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

  save(key: string, text: string, attachments: IndexedNotice["attachments"]) {
    const content = [text, ...attachments.map(file => file.name)].map(normalize).join("\n");
    this.db.prepare(`UPDATE notices SET text=?, attachments=?, content=?, fetched=?, stale=0 WHERE key=?`)
      .run(text, JSON.stringify(attachments), content, Date.now(), key);
  }

  markStale(key: string) {
    this.db.prepare("UPDATE notices SET stale=1 WHERE key=?").run(key);
  }
}

const local = globalThis as typeof globalThis & { dlutNoticeIndex?: NoticeIndex };
export function noticeIndex() {
  return local.dlutNoticeIndex ??= new NoticeIndex(dataDir);
}
