import { DatabaseSync } from "node:sqlite";
import { matchesSource, type Filter, type Notice } from "./feed.ts";

export const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");

type Ranks = { relevance?: number; latest?: number; expansion?: number; semantic?: number };
export type NoticeHit = Notice & {
  key: string;
  snippet: string;
  matchedTerms: string[];
  ranks: Ranks;
  bm25: number | null;
  matchType: "exact" | "partial" | "alias" | "latest" | "semantic";
  similarity?: number;
  rrf?: number;
};
export type TitleRules = {
  term?: { name: string; strict: boolean };
  exam: boolean; weekTerm?: string; needUndergrad: boolean; needGraduate: boolean;
};
export type ArticleRules = {
  groups: string[][]; audience?: string; weeklyExam?: { label: string; start: string; end: string };
};
export type Search = {
  titleRules?: TitleRules; articleRules?: ArticleRules;
  terms: string[]; key?: string; source?: Exclude<Filter, "all">; from?: string; to?: string;
  scope?: { strict: boolean; matches: (title: string) => boolean };
  accepts?: (notice: Notice & { key: string }, compact: string, spaced: string) => boolean;
};
type Row = Notice & { key: string; text: string; attachments: string };

const aliases = {
  考试周: ["期末考试", "考试安排", "校内本科考试"],
  本科生考试: ["本科考试"],
  本科考试: ["本科生考试"],
  形策: ["形势与政策"],
  补退选: ["补选", "退选"],
};

// 每个 Unicode 字符对应一个十六进制位置词。标点也参与短语匹配，输入不能成为 MATCH 语法。
const tokens = (s: string) => Array.from(s, c => c.codePointAt(0)!.toString(16)).join(" ");

function parts(word: string) {
  const pairs = new Set<string>();
  if ((word.match(/\p{Script=Han}/gu)?.length ?? 0) >= 4) {
    // 只对模糊片段划分边界，完整短语照常检索。避免“下周的考试”拆出“周的”“的考”。
    const text = word.replaceAll("本科生考试", "本科考试")
      .replace(/的人(?:太|很)?[多少]/g, " 人数 ")
      .replace(/[上本这下]周|第\d+周|的|通知|安排|时间|公告|关于|工作|学期|截止/g, " ");
    for (const [, pair] of text.matchAll(/(?=(\p{Script=Han}{2}))/gu)) pairs.add(pair);
  }
  if (pairs.size < 2) return { word, pairs: [], ids: [] };
  const ids = word.match(/(?:\d{4}年)?\d{1,2}月\d{1,2}日|[a-z0-9]+(?:[-./_:][a-z0-9]+)*/g) ?? [];
  return { word, pairs: [...pairs], ids };
}

// 既允许 CCF CSP 与 CCFCSP，又不把 CSP 当作 CCSP、CS101 当作 CS1010。
export function literal(term: string) {
  const left = /^[a-z0-9]/.test(term) ? "(?<![a-z0-9])" : "";
  const right = /[a-z0-9]$/.test(term) ? "(?![a-z0-9])" : "";
  if (!left && !right) return (text: string) => text.includes(term);
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(left + escaped + right);
  return (text: string, spaced: string) => pattern.test(text) || pattern.test(spaced);
}

function snippet(text: string, terms: string[]) {
  const content = text.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (content.length <= 160) return content;
  const compact = normalize(content);
  let offset = 0, best = 0;
  for (const term of terms) {
    const at = compact.indexOf(term);
    if (at < 0) continue;
    const window = compact.slice(Math.max(0, at - 40), at + 110);
    const score = terms.filter(t => window.includes(t)).length;
    if (score > best || (score === best && at < offset)) {
      offset = at;
      best = score;
    }
  }
  let position = 0;
  while (offset > 0 && position < content.length) {
    if (content[position++] !== " ") offset--;
  }
  const start = Math.max(0, position - 40);
  return (start ? "…" : "") + content.slice(start, start + 160) + (start + 160 < content.length ? "…" : "");
}

function document({ text, attachments, ...notice }: Row) {
  const files = (JSON.parse(attachments) as { name: string }[]).map(f => f.name);
  const heading = normalize(notice.title), body = normalize(text), names = files.map(normalize).join("\n");
  const spaced = [notice.title, text, ...files].map(field => field.normalize("NFKC").toLowerCase()
    .replace(/\s+/g, " ").replace(/(?<![a-z0-9]) | (?![a-z0-9])/g, "")).join("\n");
  return { notice, heading, body, names, compact: [heading, body, names].join("\n"), spaced, excerpt: [text, ...files].join("\n") };
}

// 浏览按日期索引逐条取，编号追问直接走主键。过滤通过十篇后停止读取。
export function browse(db: DatabaseSync, { key, source, from, to, scope, accepts }: Search) {
  const conditions: string[] = [], values: string[] = [];
  if (key) { conditions.push("key=?"); values.push(key); }
  if (source && source !== "software") { conditions.push("source=?"); values.push(source); }
  if (from) { conditions.push("date>=?"); values.push(from); }
  if (to) { conditions.push("date<=?"); values.push(to); }
  const where = conditions.length ? "WHERE " + conditions.join(" AND ") : "";
  const rows = db.prepare(`SELECT key, source, title, date, url, text, attachments FROM notices
    ${where} ORDER BY date DESC, key DESC`).iterate(...values);
  const hits: NoticeHit[] = [];
  for (const row of rows as Iterable<Row>) {
    if (source && !matchesSource(row.source, source)) continue;
    if (scope?.strict && !scope.matches(row.title)) continue;
    const { notice, compact, spaced, excerpt } = document(row);
    if (accepts && !accepts(notice, compact, spaced)) continue;
    const rank = hits.length + 1;
    hits.push({ ...notice, snippet: snippet(excerpt, []), matchedTerms: [], bm25: null, matchType: "latest",
      ranks: rank <= 5 ? { relevance: rank, latest: rank } : { relevance: rank } });
    if (rank === 10) break;
  }
  if (scope && !scope.strict) hits.sort((a, b) => Number(scope.matches(b.title)) - Number(scope.matches(a.title)));
  return hits;
}

export class NoticeSearch {
  private db = new DatabaseSync(":memory:");
  private docs = new Map<number, Omit<ReturnType<typeof document>, "body" | "names">>();
  private ids = new Map<string, number>();
  private next = 1;
  readonly stats;

  constructor(source: DatabaseSync) {
    const start = performance.now();
    this.db.exec("CREATE VIRTUAL TABLE corpus USING fts5(heading, files, body)");
    this.update(source);
    const size = this.db.prepare("SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()").get()!;
    this.stats = { buildMs: performance.now() - start, sqliteBytes: Number(size.bytes), updated: 0 };
  }

  update(source: DatabaseSync, keys?: string[]) {
    const rows = source.prepare(`SELECT key, source, title, date, url, text, attachments FROM notices
      ${keys ? "WHERE key IN (SELECT value FROM json_each(?))" : ""}`)
      .iterate(...(keys ? [JSON.stringify(keys)] : [])) as Iterable<Row>;
    const insert = this.db.prepare("INSERT INTO corpus(rowid, heading, files, body) VALUES (?, ?, ?, ?)");
    const remove = this.db.prepare("DELETE FROM corpus WHERE rowid=?");
    const deleted = new Set(keys);
    this.db.exec("BEGIN");
    for (const key of deleted) {
      const id = this.ids.get(key);
      if (id !== undefined) {
        remove.run(id);
        this.docs.delete(id);
      }
    }
    for (const row of rows) {
      const id = this.ids.get(row.key) ?? this.next++;
      const { heading, names, body, ...doc } = document(row);
      insert.run(id, tokens(heading), tokens(names), tokens(body));
      this.ids.set(row.key, id);
      this.docs.set(id, { ...doc, heading });
      deleted.delete(row.key);
    }
    for (const key of deleted) this.ids.delete(key);
    this.db.exec("COMMIT");
    if (keys) this.stats.updated += keys.length;
  }

  close() { this.db.close(); }

  search({ terms, source, from, to, scope, accepts }: Search): NoticeHit[] {
    const words = [...new Set(terms.map(normalize).filter(Boolean))];
    const queries = words.map(parts);
    const aliasesUsed = [...new Set(words.flatMap(word => Object.entries(aliases).flatMap(([term, variants]) =>
      word.includes(term) ? variants.map(variant => word.replace(term, variant)) : [])))];
    const phrases = new Set(queries.flatMap(({ word, pairs, ids }) => [word, ...pairs, ...ids]));
    const checks = new Map([...phrases, ...aliasesUsed].map(p => [p, literal(p)]));
    const match = [...phrases].map(p => `"${tokens(p)}"`).join(" OR ");
    const rows = this.db.prepare("SELECT rowid, bm25(corpus, 5.0, 2.0, 1.0) AS score FROM corpus WHERE corpus MATCH ?")
      .all(match) as { rowid: number; score: number | null }[];

    // 别名只扩大候选集，不能改变原始查询的 BM25 分数。
    if (aliasesUsed.length) {
      const ids = new Set(rows.map(r => r.rowid));
      const aliases = aliasesUsed.map(p => `"${tokens(p)}"`).join(" OR ");
      for (const row of this.db.prepare("SELECT rowid FROM corpus WHERE corpus MATCH ?").iterate(aliases)) {
        const rowid = Number(row.rowid);
        if (!ids.has(rowid)) rows.push({ rowid, score: null });
      }
    }
    type Candidate = Pick<NoticeHit, "matchType" | "matchedTerms" | "bm25" | "ranks"> & {
      notice: Notice & { key: string }; excerpt: string; other: number; count: number; titles: number;
    };
    const candidates: Candidate[] = [];
    for (const { rowid, score } of rows) {
      const { notice, heading, compact, spaced, excerpt } = this.docs.get(rowid)!;
      if ((source && !matchesSource(notice.source, source)) || (from && notice.date < from) || (to && notice.date > to)) continue;
      if (accepts && !accepts(notice, compact, spaced)) continue;
      const other = scope && !scope.matches(notice.title) ? 1 : 0;
      if (other && scope?.strict) continue;
      const has = (term: string) => checks.get(term)!(compact, spaced);
      const aliases = aliasesUsed.filter(has);
      if (score === null && !aliases.length) continue;
      const exact = words.filter(has);
      const partial: string[] = [];
      if (!exact.length) {
        for (const { pairs, ids } of queries) {
          if (!pairs.length) continue;
          const matched = pairs.filter(has);
          if (matched.length >= 2 && ids.every(has)) partial.push(...matched, ...ids);
        }
      }
      if (!exact.length && !partial.length && !aliases.length) continue;
      const matchType: NoticeHit["matchType"] = exact.length ? "exact" : partial.length ? "partial" : "alias";
      const ranks: Ranks = {};
      candidates.push({ notice, excerpt, ranks, other, matchType, matchedTerms: [...new Set([...exact, ...partial, ...aliases])],
        bm25: matchType === "alias" ? null : score,
        count: aliases.length, titles: aliases.filter(a => heading.includes(a)).length });
    }

    // 增量更新后 rowid 与发布日期无关。先恢复 SQLite 的日期、编号倒序。
    candidates.sort(({ notice: a }, { notice: b }) => {
      if (a.date !== b.date) return a.date > b.date ? -1 : 1;
      return a.key > b.key ? -1 : a.key < b.key ? 1 : 0;
    });
    const merged = new Set<Candidate>();
    function take(lane: keyof Ranks, items: Candidate[], limit: number) {
      items.slice(0, limit).forEach((item, i) => {
        item.ranks[lane] = i + 1;
        merged.add(item);
      });
    }
    const full = candidates.filter(c => c.matchType === "exact");
    const relevant = candidates.filter(c => c.matchType !== "alias");
    relevant.sort((a, b) => a.other - b.other ||
      Number(a.matchType === "partial") - Number(b.matchType === "partial") || a.bm25! - b.bm25!);
    take("relevance", relevant, 10);
    take("latest", full, 5);
    take("expansion", candidates.filter(c => c.count).sort((a, b) =>
      a.other - b.other || b.count - a.count || b.titles - a.titles), 5);
    // 保留原词和校园别名的完整命中，再补充只匹配了片段的通知。
    const weak = (item: Candidate) => item.matchType === "partial" && !item.ranks.expansion;
    return [...merged].sort((a, b) => a.other - b.other || Number(weak(a)) - Number(weak(b)))
      .map(({ notice, matchedTerms, ranks, matchType, bm25, excerpt }) =>
        ({ ...notice, matchedTerms, ranks, matchType, bm25, snippet: snippet(excerpt, matchedTerms) }));
  }
}
