// 仅使用固定公开问题和现有的只读通知库，不经过站点会话或对话持久化接口。
import { answerNotices } from "../backend/runtime/lib/agent/assistant.ts";
import { createModel, modelConfig } from "../backend/runtime/lib/agent/model.ts";
import { noticeVectors } from "../backend/runtime/lib/agent/semantic.ts";
import { bgeM3 } from "../backend/runtime/lib/notices/embedding.ts";
import { NoticeIndex } from "../backend/runtime/lib/notices/index.ts";
import { weekly } from "./notice-samples.mjs";

const config = modelConfig();
if (!config) throw new Error("请配置 LLM_API_KEY 和 LLM_BASE_URL。");
const model = createModel(config);
const client = bgeM3();
if (!client) throw new Error("请配置独立的 EMBEDDING_API_KEY。");
const index = new NoticeIndex();

async function replay(question, scenario) {
  let answer = "";
  let sources = [];
  let embeddingCalls = 0;
  const vectors = noticeVectors(index, { version: client.version, embed(input, signal) {
    embeddingCalls++;
    return client.embed(input, signal);
  } });
  const trace = [];
  try {
    await answerNotices({ question, history: [] }, { index, model, vectors, trace: event => trace.push(event) },
      AbortSignal.timeout(90_000), event => {
        if (event.type === "delta") answer += event.text;
        if (event.type === "done") sources = event.sources;
      }, "rag");
  } catch (error) {
    console.error(JSON.stringify({ scenario, trace }));
    throw error;
  }
  const citations = sources.map(s => s.href.startsWith("/notices/") ? s.href.slice(9) : "wechat");
  const searches = trace.filter(e => e.tool === "search_notices");
  const searchMs = searches.reduce((sum, e) => sum + e.ms, 0);
  const summary = { scenario, ...trace.at(-1), searchMs: +searchMs.toFixed(2), embeddingCalls,
    semantic: searches.map(e => e.semantic?.status), citations };
  if (scenario.startsWith("exam")) {
    summary.weeks = [...new Set([...answer.matchAll(/第\s*(\d+)\s*周/g)].map(m => Number(m[1])))];
    summary.audiences = ["本科", "研究生"].filter(word => answer.includes(word));
    summary.files = sources.filter(s => s.files.some(f => answer.includes(f.name))).length;
  }
  console.log(JSON.stringify({ trace, summary }));
  return summary;
}

try {
  if (!await index.hasContent()) throw new Error("请先启动工具箱并完成通知同步。");
  console.log(JSON.stringify((await index.status())));
  const runs = [];
  for (let i = 1; i <= 5; i++) runs.push(await replay("看一下最近一次考试周的安排。", "exam-" + i));
  const ordinary = await replay("第44次CSP个人缴费报名截止到什么时候？", "csp");
  const citations = new Set(runs.flatMap(r => r.citations));
  const counts = Object.fromEntries([...citations].map(key => [key, runs.filter(r => r.citations.includes(key)).length]));
  console.log(JSON.stringify({ counts, runs, ordinary }));
  const covered = runs.every(r => ["courses/8913", ...weekly].every(key => r.citations.includes(key))
    && [19, 16, 15, 14].every(week => r.weeks.includes(week)) && r.audiences.length === 2);
  if (!covered || !ordinary.citations.includes("campus/9773") ||
      [...runs, ordinary].some(r => r.round !== 1 || r.embeddingCalls !== 1 || !r.semantic.includes("ok"))) process.exitCode = 1;
} finally {
  await index.db.close();
}
