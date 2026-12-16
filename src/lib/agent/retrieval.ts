import type { Citation, ToolStep } from "./chat.ts";
import { termScope } from "./calendar.ts";
import type { IndexedNotice, NoticeHit, NoticeIndex } from "../notices/index.ts";
import { isSourceFilter, noticePath, sourceIds, sourceLabel } from "../notices/feed.ts";
import { normalize, type Search, type TitleRules } from "../notices/bm25.ts";
import type { buildHarness } from "./harness.ts";
import type { Block, Tool } from "./model.ts";
import type { MeasureSearch } from "./langsmith.ts";
import { createHybridSearch, type SearchIndex, type SemanticBackend, type SemanticStatus } from "./semantic.ts";

export const attachmentRule = "仅当事项、适用对象及时间均匹配，且正文明确将所问安排指向附件时，通知本身就是有效依据。此时应说明已知安排、列出附件名并引用通知，告知具体细节需查看附件。仅使用标记为已解析附件的原文片段，注明文件名和位置。未解析的附件只提供名称，不得臆测内容。";

export const sourceGuide = "软件学院的安排不能直接当作全校安排。栏目对应关系为" +
  sourceIds.map(id => `${id}（${sourceLabel(id)}）`).join("、") + "。";
export const noticeScopePrompt = "你是大工工具箱的智能助手，只解答开发区校区教学、选课和软件学院公开通知、文件及创新实践问题。" + sourceGuide;

export const search: Tool = {
  name: "search_notices",
  description: "按具体主题检索标题、正文及公开附件。source 为 software 时查软件学院全部栏目，省略时查所有来源。合并 BM25、最新、校园别名与可用的语义结果，最多20篇。给出简短检索词，保留代码和缩写，浏览最新列表请调用 list_notices，日期只限制发布日期。",
  input_schema: {
    type: "object", required: ["terms"], additionalProperties: false,
    properties: {
      terms: { type: "array", items: { type: "string" }, maxItems: 8 },
      source: { type: "string", enum: [...sourceIds, "software"] },
      from: { type: "string", description: "最早发布日期 YYYY-MM-DD" },
      to: { type: "string", description: "最晚发布日期 YYYY-MM-DD" },
    },
  },
};
export const read: Tool = {
  name: "read_notice",
  description: "每次用本轮候选或已指定历史引用的 key 读取最多3篇，累计5篇。按 number 引用。证据有缺口时可继续搜索或阅读；确认没有可用证据时传空数组。",
  input_schema: {
    type: "object", required: ["keys"], additionalProperties: false,
    properties: { keys: { type: "array", items: { type: "string" }, maxItems: 3 } },
  },
};

export function validDate(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value);
}

type Invocation = Extract<Block, { type: "tool_use" }>;
export type RetrievalTrace = { round: number; ms: number } & (
  | { tool: "search_notices"; semantic?: SemanticStatus;
      hits: Pick<NoticeHit, "key" | "ranks" | "bm25" | "matchType" | "rrf" | "similarity">[] }
  | { tool: "read_notice"; documents: { key: string; number: number; reused: boolean }[] }
  | { tool: "search_notices" | "read_notice" | "unknown"; invalid: true }
  | { step: ToolStep }
  | { model: "tools" | "answer" | "forced" }
  | { end: "answered" | "budget" | "no-evidence" | "unavailable" | "cancelled" | "invalid-citation" | "error" }
);

export type Evidence = { article: IndexedNotice; number: number; snippet: string };

export function examGroups(candidates: NoticeHit[]) {
  const weekly = candidates.filter(hit => /第\s*\d+\s*周.*本科生?考试/.test(hit.title));
  const central = candidates.filter(hit => hit.title.includes("考试周") || hit.snippet.includes("考试周"));
  return { weekly, central };
}

export function titleScope({ term, exam, weekTerm, needUndergrad, needGraduate }: TitleRules) {
  const scope = term && termScope(term.name, term.strict);
  // 候选截断前排除明确冲突的周次，保留只写活动日期或提前发布的通知。
  return exam || weekTerm ? {
    strict: true,
    matches(title: string) {
      if (scope && !scope.matches(title)) return false;
      if (weekTerm) {
        const weeks = normalize(title).match(/第\d+周/g);
        if (weeks && !weeks.includes(weekTerm)) return false;
      }
      if (!exam) return true;
      if (!needUndergrad && title.includes("本科") && !title.includes("研究生")) return false;
      if (!needGraduate && title.includes("研究生") && !title.includes("本科")) return false;
      return true;
    },
  } : scope;
}

export function createRetrieval(
  index: Pick<NoticeIndex, "read"> & SearchIndex & Partial<Pick<NoticeIndex, "evidence">>, harness: ReturnType<typeof buildHarness>,
  signal: AbortSignal, trace?: (entry: RetrievalTrace) => void, vectors?: SemanticBackend, identifierGroups?: string[][],
  measure?: MeasureSearch,
) {
  const { question, reference, scope, weekTerm, weeklyExam } = harness;
  const hits = new Map<string, NoticeHit>();
  const selected = new Map<string, Evidence>();
  const exam = question.includes("考试周");
  const undergraduate = question.includes("本科");
  const graduate = question.includes("研究生");
  const needUndergrad = undergraduate || !graduate;
  const needGraduate = graduate || !undergraduate;
  let hybrid = createHybridSearch(index, harness, vectors, signal, identifierGroups, measure);
  const opened = new Set<string>();
  function localOnly() {
    if (vectors) {
      vectors = undefined;
      hybrid = createHybridSearch(index, harness, undefined, signal, identifierGroups, measure);
    }
  }
  const titleRules = {
    term: scope && !((exam || weekTerm) && !scope.strict && harness.data.semester)
      ? { name: scope.name, strict: scope.strict } : undefined,
    exam, weekTerm, needUndergrad, needGraduate,
  };
  const searchScope = titleScope(titleRules);
  let searched = false;
  let stopped = false;
  let checkedExamWeek = false;

  async function lookup({ terms, source, from, to }: Search, round: number) {
    const start = performance.now();
    // 仅分周考试可单独按周次召回，避免查询“下周形策”时混入同周的考试。
    if (weeklyExam && !terms.includes(weeklyExam.label)) terms = [...terms, weeklyExam.label];
    const query: Search = { terms, source, from, to, titleRules, scope: searchScope };
    // 按上一轮的真实编号定位，避免同名标题、标题修订或候选截断指向其他通知。
    const { results, semantic } = reference || (harness.data.followUp && harness.data.number)
      ? { results: reference ? await index.search({ ...query, terms: [], key: reference.key }, signal) : [],
        semantic: undefined }
      : await hybrid(query, gaps());
    searched = true;
    if (terms.length === 1 && terms[0] === "考试周" && !source && !from && !to) checkedExamWeek = true;
    if (weeklyExam) {
      const direct = (hit: NoticeHit) => hit.title.includes("考试") && normalize(hit.title).includes(weeklyExam.label);
      results.sort((a, b) => Number(direct(b)) - Number(direct(a)));
    }
    for (const hit of results) hits.set(hit.key, hit);
    trace?.({ round, ms: Math.round((performance.now() - start) * 100) / 100, tool: "search_notices", semantic,
      hits: results.map(({ key, ranks, bm25, matchType, similarity, rrf }) => ({ key, ranks, bm25, matchType, similarity, rrf })) });
    return results;
  }

  async function run({ name, input, id }: Invocation, round: number): Promise<Block> {
    const start = performance.now();
    const ms = () => Math.round((performance.now() - start) * 100) / 100;
    const result = (data: unknown): Block => ({ type: "tool_result", tool_use_id: id, content: JSON.stringify(data) });
    function invalid(message: string): Block {
      const tool = name === "search_notices" || name === "read_notice" ? name : "unknown";
      trace?.({ round, ms: ms(), tool, invalid: true });
      return { type: "tool_result", tool_use_id: id, content: message, is_error: true };
    }

    if (!input || typeof input !== "object" || Array.isArray(input)) return invalid("请提供工具参数。");
    if (name === search.name) {
      const { terms, source, from, to } = input as Record<string, unknown>;
      if (!Array.isArray(terms) || terms.length > 8 ||
          !terms.every(t => typeof t === "string" && t.trim() && t.length <= 64) ||
          (source !== undefined && !isSourceFilter(source)) ||
          !validDate(from) || !validDate(to) || (from && to && from > to)) return invalid("请检查关键词、栏目和发布日期。");
      const results = await lookup({ terms, source, from, to }, round);
      return result(results.map(({ key, source, title, date, snippet, matchedTerms, ranks, matchType }) =>
        ({ key, source, title, date, snippet, matchedTerms, ranks, matchType })));
    }

    if (name !== read.name || !("keys" in input) || !Array.isArray(input.keys)
        || !hits.size || input.keys.length > 3 || !input.keys.every(key => hits.has(key))) {
      return invalid("每次只能选择本轮搜索返回的最多3个 key。");
    }
    if (!input.keys.length) stopped = true;
    const documents = [];
    for (const key of new Set<string>(input.keys)) {
      const cached = selected.get(key);
      if (cached && opened.has(key)) {
        documents.push({ key, number: cached.number, reused: true });
        continue;
      }
      if (opened.size >= 5) break;
      const article = await index.read(key);
      if (!article || (searchScope?.strict && !searchScope.matches(article.title))) continue;
      const { snippet,version,matchedTerms } = hits.get(key)!;
      if (version && version !== article.version) continue;
      const number = cached?.number ?? selected.size + 1;
      opened.add(key);
      selected.set(key, { article, number, snippet });
      const { source, title, date, text, attachments } = article;
      const parsed=article.version && await index.evidence?.(key,article.version,[question,...matchedTerms]);
      documents.push({ key, number, source, title, date, snippet, text: text.slice(0, 12000),
        ...(parsed ? {已解析附件: parsed.slice(0,3000)} : {}),
        truncated: text.length > 12000, attachments: attachments.map(file => file.name), reused: false });
    }
    trace?.({ round, ms: ms(), tool: "read_notice",
      documents: documents.map(({ key, number, reused }) => ({ key, number, reused })) });
    return result({ documents, remaining: 5 - opened.size });
  }

  function gaps() {
    if (!opened.size) return [];
    const missing: string[] = [];
    const articles = [...selected.values()].map(entry => entry.article);
    if (scope && articles.every(a => !scope.matches(a.title))) {
      missing.push("已读的都是其他学期，请换词查目标学期。");
    }
    const candidates = [...hits.values()].filter(hit => !scope || scope.matches(hit.title))
      .sort((a, b) => b.date.localeCompare(a.date));
    const update = candidates.find(hit => !selected.has(hit.key) && /更正|补充通知|延期|修订/.test(hit.title)
      && articles.some(a => a.date <= hit.date && hit.matchedTerms.some(term =>
        term.length >= 2 && hit.title.toLowerCase().includes(term) && a.title.toLowerCase().includes(term))));
    if (update) missing.push(`可能有更新，先核对 ${update.key}。`);
    if (exam) {
      const { weekly, central } = examGroups(candidates);
      const relevant = [];
      if (needUndergrad) {
        relevant.push(central.find(hit => hit.title.includes("本科")), ...weekly.slice(0, 3));
      }
      if (needGraduate) {
        relevant.push(central.find(hit => hit.title.includes("研究生")));
      }
      if (!checkedExamWeek && ((needUndergrad && !weekly.length) || !central.length)) {
        missing.push("集中或分周证据缺失，请单独查“考试周”，不限制栏目和发布日期。");
      }
      const unread = relevant.flatMap(hit => hit && !selected.has(hit.key) ? [hit.key] : []);
      if (unread.length) missing.push(`待核对的考试通知：${unread.join("、")}，每次最多读3篇。`);
    }
    return missing;
  }

  return { hits, selected, opened, localOnly, lookup, run, gaps, get searched() { return searched; }, get stopped() { return stopped; } };
}

export function citation(item: IndexedNotice, snippet: string, number: number): Citation {
  const path = noticePath(item.url);
  return {
    number, title: item.title, date: item.date, snippet, href: path ?? item.url,
    files: path ? item.attachments.map(file => ({
      name: file.name, href: `/api${path}?file=${encodeURIComponent(file.id)}`,
    })) : [],
  };
}

// 在原文中定位回答所指的日期和问题中的关键词，避免只展示通知开头的通用段落。
export function excerpt(text: string, question: string, answer: string) {
  const conclusion = answer.split("\n", 1)[0];
  const dates = [...new Set(conclusion.match(/\d{1,2}月\d{1,2}日/g))];
  const words = new Set([...question.matchAll(/(?=(\p{L}{2}))/gu)].map(m => m[1]));
  const phrases = new Set([...conclusion.matchAll(/(?=(\p{L}{4}))/gu)].map(m => m[1]));
  let best = "", max = 0;
  for (const line of text.split("\n")) {
    let score = dates.filter(date => line.includes(date)).length * 3;
    for (const word of words) if (line.includes(word)) score++;
    for (const phrase of phrases) if (line.includes(phrase)) score++;
    if (score > max) {
      best = line.trim();
      max = score;
    }
  }
  return best.length <= 160 ? best : "";
}
