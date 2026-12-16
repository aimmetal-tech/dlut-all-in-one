import type { Database } from "../database.ts";
import { matchesSource, type Filter, type Notice } from "./feed.ts";

export const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, "");

type Ranks = { relevance?: number; latest?: number; expansion?: number; semantic?: number };
export type NoticeHit = Notice & {
  key: string;
  version?: number;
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
type Row = Notice & { key: string; text: string; attachments: {name:string}[] };

const aliases = {
  考试周: ["期末考试", "考试安排", "校内本科考试"],
  本科生考试: ["本科考试"],
  本科考试: ["本科生考试"],
  形策: ["形势与政策"],
  补退选: ["补选", "退选"],
};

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
  const files = attachments.map(f => f.name);
  const heading = normalize(notice.title), body = normalize(text), names = files.map(normalize).join("\n");
  const spaced = [notice.title, text, ...files].map(field => field.normalize("NFKC").toLowerCase()
    .replace(/\s+/g, " ").replace(/(?<![a-z0-9]) | (?![a-z0-9])/g, "")).join("\n");
  return { notice, heading, body, names, compact: [heading, body, names].join("\n"), spaced, excerpt: [text, ...files].join("\n") };
}


// 倒排索引仅缩小候选。完整短语、标识符边界和字段权重由下方复核。
export function termsFor(text:string) {
  const chars=Array.from(normalize(text));
  const terms=new Set(chars);
  for(let i=1;i<chars.length;i++) terms.add(chars[i-1]+chars[i]);
  return [...terms];
}

export function probes(phrases:Iterable<string>) {
  return [...new Set(Array.from(phrases,p=>Array.from(normalize(p)).slice(0,2).join("")).filter(Boolean))];
}

export async function search(db:Database, input: Search, signal?: AbortSignal):Promise<NoticeHit[]> {
    const {terms,source,from,to,scope,accepts,key}=input;
    signal?.throwIfAborted();
    const words = [...new Set(terms.map(normalize).filter(Boolean))];
    const queries = words.map(parts);
    const aliasesUsed = [...new Set(words.flatMap(word => Object.entries(aliases).flatMap(([term, variants]) =>
      word.includes(term) ? variants.map(variant => word.replace(term, variant)) : [])))];
    const phrases = new Set(queries.flatMap(({ word, pairs, ids }) => [word, ...pairs, ...ids]));
    const checks = new Map([...phrases, ...aliasesUsed].map(p => [p, literal(p)]));
    const seeds=probes(checks.keys());
    const filtered=seeds.length && !key;
    const rows=await db.all<Row & { supplement:string|null }>(`
      SELECT n.key,n.title,n.source,n.date,n.url,n.text,n.attachments,n.version,
        (SELECT string_agg(p.location||' '||p.body, E'\\n' ORDER BY p.position) FROM passages p
          WHERE p.key=n.key AND p.version=n.version AND p.part<>'body' AND p.terms && $1::text[]) AS supplement
      FROM notices n WHERE ($2::text IS NULL OR n.key=$2)
        AND ($3::text IS NULL OR n.source=$3 OR ($3='software' AND n.source LIKE 'ss-%'))
        AND n.date BETWEEN $4 AND $5
        ${filtered?"AND (n.terms && $1::text[] OR (n.key,n.version) IN (SELECT key,version FROM passages WHERE part<>'body' AND terms && $1::text[]))":""}
      ORDER BY n.date DESC,n.key DESC`,seeds,key??null,source??null,from??"",to??"9999-12-31");
    signal?.throwIfAborted();
    const docs=rows.map(({supplement,...row})=>document({...row,text:supplement?row.text+"\n"+supplement:row.text}));
    if(!filtered){
      const hits:NoticeHit[]=[];
      for(const {notice,compact,spaced,excerpt} of docs){
        if(source&&!matchesSource(notice.source,source) || scope?.strict&&!scope.matches(notice.title) || accepts&&!accepts(notice,compact,spaced))continue;
        const rank=hits.length+1;
        hits.push({...notice,snippet:snippet(excerpt,[]),matchedTerms:[],bm25:null,matchType:"latest",
          ranks:rank<=5?{relevance:rank,latest:rank}:{relevance:rank}});
        if(hits.length===10) break;
      }
      if(scope&&!scope.strict)hits.sort((a,b)=>Number(scope.matches(b.title))-Number(scope.matches(a.title)));
      return hits;
    }
    const stats=await db.get("SELECT count(*) AS total, coalesce(avg(size),1)::float AS average FROM notices");
    const frequencies=new Map<string,number>();
    const entries=docs.map(doc=>{
      const counts=new Map<string,number>();
      for(const phrase of phrases) {
        const count=5*(doc.heading.split(phrase).length-1)+2*(doc.names.split(phrase).length-1)+doc.body.split(phrase).length-1;
        if(count>0){
          counts.set(phrase,count);
          frequencies.set(phrase,(frequencies.get(phrase)??0)+1);
        }
      }
      return {doc,counts};
    });
    const ranked=entries.map(({doc,counts})=>{
      let value=0;
      for(const [phrase,tf] of counts){
        const df=frequencies.get(phrase)!;
        const idf=Math.max(1e-6,Math.log((Math.max(df,stats!.total)-df+0.5)/(df+0.5)));
        value-=idf*tf*2.2/(tf+1.2*(0.25+0.75*doc.compact.length/Math.max(stats!.average,1)));
      }
      return {doc,score:counts.size?value:null};
    });
    type Candidate = Pick<NoticeHit, "matchType" | "matchedTerms" | "bm25" | "ranks"> & {
      notice: Notice & { key: string }; excerpt: string; other: number; count: number; titles: number;
    };
    const candidates: Candidate[] = [];
    for (const { doc, score } of ranked) {
      const { notice, heading, compact, spaced, excerpt } = doc;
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

    // 各路候选在相关性相同时按日期和编号倒序。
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
