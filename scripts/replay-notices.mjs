// 仅使用固定公开问题和现有的只读通知库，不经过站点会话或对话持久化接口。
import { answerNotices } from "../src/lib/agent/assistant.ts";
import { createModel, modelConfig } from "../src/lib/agent/model.ts";
import { NoticeIndex } from "../src/lib/notices/index.ts";
import { dataDir } from "../src/lib/site/paths.ts";

const config = modelConfig();
if (!config) throw new Error("请配置 LLM_API_KEY 和 LLM_BASE_URL。");
const model = createModel(config);
const index = new NoticeIndex(dataDir, { readOnly: true });

async function replay(question, scenario) {
  let answer = "";
  let sources = [];
  const trace = [];
  try {
    await answerNotices({ question, history: [] }, { index, model, trace: event => trace.push(event) },
      AbortSignal.timeout(90_000), event => {
        if (event.type === "delta") answer += event.text;
        if (event.type === "done") sources = event.sources;
      });
  } catch (error) {
    console.error(JSON.stringify({ scenario, trace }));
    throw error;
  }
  const citations = sources.map(s => s.href.startsWith("/notices/") ? s.href.slice(9) : "wechat");
  const searchMs = trace.filter(e => e.tool === "search_notices").reduce((sum, e) => sum + e.ms, 0);
  const summary = { scenario, ...trace.at(-1), searchMs: +searchMs.toFixed(2), citations };
  if (scenario.startsWith("exam")) {
    summary.weeks = [...new Set([...answer.matchAll(/第\s*(\d+)\s*周/g)].map(m => Number(m[1])))];
    summary.audiences = ["本科", "研究生"].filter(word => answer.includes(word));
    summary.files = sources.filter(s => s.files.some(f => answer.includes(f.name))).length;
  }
  console.log(JSON.stringify({ trace, summary }));
  return summary;
}

try {
  if (!index.hasContent()) throw new Error("请先启动工具箱并完成通知同步。");
  console.log(JSON.stringify(index.status()));
  const runs = [];
  for (let i = 1; i <= 5; i++) runs.push(await replay("看一下最近一次考试周的安排。", "exam-" + i));
  const ordinary = await replay("第44次CSP个人缴费报名截止到什么时候？", "csp");
  const citations = new Set(runs.flatMap(r => r.citations));
  const counts = Object.fromEntries([...citations].map(key => [key, runs.filter(r => r.citations.includes(key)).length]));
  console.log(JSON.stringify({ counts, runs, ordinary }));
  if ([...runs, ordinary].some(r => r.round > 6 || !r.citations.length)) process.exitCode = 1;
} finally {
  index.close();
}
