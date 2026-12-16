import { runAgent } from "./react.ts";
import { generalRule, type WikiRule } from "./wiki.ts";
import { setTimeout as delay } from "node:timers/promises";
import { noticePath } from "../notices/feed.ts";
import type { NoticeIndex } from "../notices/index.ts";
import type { AnswerEvent, ChatInput, Citation } from "./chat.ts";
import { academicCalendar } from "./calendar.ts";
import { buildHarness } from "./harness.ts";
import type { Model } from "./model.ts";
import type { ChatTrace } from "./langsmith.ts";
import { generateRag, ragQuery } from "./rag.ts";
import { citation, createRetrieval, excerpt, type RetrievalTrace } from "./retrieval.ts";
import type { SemanticBackend, SearchIndex } from "./semantic.ts";
import { studentContext, type StudentData, type StudentRequest } from "./student.ts";

type Index = Pick<NoticeIndex, "read" | "status" | "hasContent"> & SearchIndex & Partial<Pick<NoticeIndex,"list"|"evidence"|"current">>;
export type Assistant = {
  index: Index;
  model: Model;
  wiki?: (question:string)=>Promise<WikiRule[]>;
  vectors?: SemanticBackend;
  follow?: (input: Record<string,unknown>) => Promise<string | undefined>;
  student?: (request: StudentRequest) => Promise<StudentData>;
  sync?: Promise<void> | (() => Promise<void> | undefined);
  trace?: (event: RetrievalTrace) => void;
  observation?: ChatTrace;
};

export async function answerNotices(
  { question, history, pinned, channel }: ChatInput,
  assistant: Assistant,
  signal: AbortSignal,
  emit: (event: AnswerEvent) => void,
  mode: "rag" | "agentic" = "agentic",
) {
  if (mode==="agentic") return runAgent({question, history, pinned, channel},assistant,signal,emit);
  const { index, trace } = assistant;
  const sync=typeof assistant.sync==="function"?assistant.sync():assistant.sync;
  const start = performance.now();
  let round = 0;
  let end: Extract<RetrievalTrace, { end: string }>["end"] = "error";
  try {
    const now = new Date();
    const calendar = academicCalendar(now);
    const harness = buildHarness({ question, history, pinned }, calendar, now);
    let personalPrompt = "";
    if (harness.student && assistant.student) {
      const request = harness.student;
      emit({ type: "status", text: request.timetable ? "正在读取课表…" : "正在读取教务档案…" });
      const data = await assistant.student(request);
      signal.throwIfAborted();
      const { summary, prompt } = studentContext(request, data, question, now);
      if (request.personal) {
        let text = summary;
        if (data.unavailable) text = data.unavailable;
        else if (data.timetable) {
          emit({ type: "status", text: "正在核对排课…" });
          const started = performance.now();
          round = 1;
          const blocks = await assistant.model({
            system: `你是大工工具箱的智能助手。仅根据本人课表与校历回答课程、时间和空闲问题。缺少信息时明确说明。用简洁中文纯文本，不输出通知编号或链接。
${calendar.prompt}${prompt}`,
            messages: [{ role: "user", content: [{ type: "text", text: JSON.stringify({
              question, previous: harness.data.previous,
            }) }] }], tools: [], signal, onText() {},
          });
          signal.throwIfAborted();
          trace?.({ round, ms: Math.round(performance.now() - started), model: "answer" });
          const result = blocks.flatMap(b => b.type === "text" ? [b.text] : []).join("").trim();
          if (!result || /\[\d+\]/.test(result) || blocks.some(b => b.type === "tool_use")) {
            throw new Error("课表回答格式无效");
          }
          text = [summary, result].filter(Boolean).join("\n");
        }
        emit({ type: "delta", text });
        emit({ type: "done", sources: [] });
        end = data.unavailable ? "unavailable" : "answered";
        return;
      }
      personalPrompt = prompt;
    }
    const wiki = assistant.wiki && !harness.reference && !harness.data.followUp
      && !/最新|近期|最近|名单|公示|截止时间|第.{1,6}周|附件下载/.test(question) ? await assistant.wiki(question) : [];
    signal.throwIfAborted();
    if (wiki.length && generalRule(question) && !harness.student && !harness.attendance && !harness.data.identifiers.length) {
      const sources:Citation[]=[];
      const lines:string[]=[];
      for(const rule of wiki) {
        if(index.current && !await index.current(rule.evidence.key,rule.evidence.version)) continue;
        const number=sources.length+1;
        sources.push(citation(rule.article,rule.evidence.location+" · "+rule.rule,number));
        lines.push((rule.scope?rule.scope+"，":"")+rule.rule+" ["+number+"]");
      }
      if(lines.length) {
        emit({type:"delta",text:lines.join("\n")});
        emit({type:"done",sources});
        end="answered";
        return;
      }
    }
    let preparing = false;
    if (sync && !await index.hasContent() && (await index.status()).partial) {
      emit({ type: "status", text: "正在同步通知…" });
      // 首次回填可能很慢，等待时间计入本轮预算，取消提问不影响共享同步任务。
      preparing = await Promise.race([sync.then(() => false), delay(15_000, true, { signal, ref: false })]);
    }
    if (!await index.hasContent()) {
      emit({ type: "error", text: preparing ? "通知正在同步，请稍后重试。" : "暂时无法同步学校通知，请稍后重试。" });
      end = "unavailable";
      return;
    }
    const { scope, weekTerm } = harness;
    const time = calendar.prompt + personalPrompt + (weekTerm
      ? `\n本次查询的目标是${harness.data.period}，即${harness.data.semester?.name}的${weekTerm}。标题或正文中的该周次可确认时间，不要求列出日期。只回答目标周，不能混入其他周的安排。`
      : "");
    const query = ragQuery(harness);
    const tools = createRetrieval(index,harness,signal,trace,assistant.vectors,query.identifierGroups);
    const {hits,selected} = tools;
    let answer = "";
    emit({ type: "status", text: "正在检索通知…" });
    await tools.lookup({ terms: query.terms, source: query.source }, 1);
    signal.throwIfAborted();
    if (hits.size) {
      round = 1;
      answer = await generateRag(harness, time, tools, assistant, signal, emit, wiki);
    }

    const { partial, stale } = await index.status();
    const warning = [partial && (preparing ? "历史通知正在同步。" : "部分通知同步失败。"),
      stale && "通知更新延迟，结果可能已过期。"].filter(Boolean).join("") || undefined;
    // 模型拒答时，只补回标题直接覆盖所问事项、正文明确指向附件的目标周通知。
    if (!answer && weekTerm && !harness.reference) {
      const subject = question.replace(/[上本这下]周|通知|的|[\s。？?]/g, "");
      const notice = [...selected.values()].find(({ article }) =>
        subject.length >= 2 && article.title.includes(subject) && article.title.includes(weekTerm) &&
        article.text.includes("附件") && article.attachments.length && noticePath(article.url));
      if (notice) {
        const { article, number } = notice;
        const files = article.attachments.map(file => `《${file.name}》`).join("、");
        answer = `${harness.data.period}是${weekTerm}。已查到《${article.title}》，具体安排请查看附件${files}[${number}]。`;
        emit({ type: "delta", text: answer });
      }
    }
    if (!answer) {
      if (partial && !hits.size) {
        emit({ type: "error", text: preparing ? "历史通知正在同步，请稍后重试。" : "部分通知同步失败，暂未找到相关内容。" });
        end = "unavailable";
        return;
      }
      let text = "暂未找到能回答这个问题的通知。可以补充学期、年级或事项名称吗？";
      if (!tools.searched) text = "我可以帮你查校区通知、选课安排和软件学院信息。请告诉我想查的事项或学期。";
      else if (scope?.strict) {
        text = `在已收录的公告中，暂未找到${scope.name}的相关通知。`;
      }
      emit({ type: "delta", text });
      emit({ type: "done", sources: [], warning });
      end = "no-evidence";
      return;
    }

    const numbers = new Set([...answer.matchAll(/\[(\d+)\]/g)].map(match => Number(match[1])));
    // 只有服务端提供的听课规则原句可以单独作答，新增的通知事实仍需本轮引用。
    if ((!numbers.size && answer.trim() !== harness.attendance) || [...numbers].some(n => n < 1 || n > selected.size)) {
      end = "invalid-citation";
      throw new Error("回答引用无效");
    }
    for (const {article,number} of selected.values()) {
      if(numbers.has(number) && article.version && index.current && !await index.current(article.key,article.version))throw Error("来源已更新");
    }
    const sources = [...selected.values()].flatMap(({ article, number, snippet }) => {
      if (!numbers.has(number)) return [];
      return [citation(article, excerpt(article.text, question, answer) || snippet, number)];
    });
    emit({ type: "done", sources, warning });
    end = "answered";
  } finally {
    trace?.({ round, ms: Math.round(performance.now() - start), end: signal.aborted ? "cancelled" : end });
  }
}
