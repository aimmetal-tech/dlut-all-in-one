import { createHash } from "node:crypto";
import { Client, RunTree } from "langsmith";
import type { RunCreate } from "langsmith/schemas";
import { noticeFromPath } from "../notices/feed.ts";
import { toolLabels, type Citation } from "./chat.ts";
import { modelConfig, type ModelMetrics } from "./model.ts";
import type { RetrievalTrace } from "./retrieval.ts";

type Stage = "bm25" | "bge-m3" | "semantic_search" | "rrf";
export type MeasureSearch = <T>(stage: Stage, work: () => T | Promise<T>) => Promise<T>;
export type ChatTrace = ReturnType<typeof observeChat>;
export type Delivery = "saved" | "queued" | "conflict" | "inactive" | "timeout" | "cancelled" | "billing" | "error";

let shared: { key: string; endpoint: string; client: Client } | undefined;

function tracingClient(key: string, endpoint: string) {
  if (shared?.key === key && shared.endpoint === endpoint) return shared.client;
  const client = new Client({
    apiKey: key, apiUrl: endpoint, omitTracedRuntimeInfo: true, debug: false, tracingSamplingRate: 1,
    timeout_ms: 3000, callerOptions: { maxRetries: 0 }, fetchOptions: { redirect: "error", cache: "no-store" },
  });
  shared = { key, endpoint, client };
  return client;
}

// 整轮完成后一次提交。网络错误只记录固定提示，避免 SDK 记录上游响应或请求内容。
async function upload(root: RunTree) {
  const runCreates: RunCreate[] = [root.toJSON()];
  for (const run of runCreates) {
    if (run.child_runs) runCreates.push(...run.child_runs);
    delete run.child_runs;
  }
  await root.client.batchIngestRuns({ runCreates });
}

function recordUsage(run: RunTree, metrics: ModelMetrics) {
  const { firstTokenAt, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } = metrics;
  if (firstTokenAt !== undefined) {
    run.addEvent({ name: "new_token", time: new Date(firstTokenAt).toISOString() });
    run.metadata.first_token_ms = firstTokenAt - run.start_time;
  }
  if (input_tokens === undefined || output_tokens === undefined) return;
  const input = input_tokens + (cache_read_input_tokens ?? 0) + (cache_creation_input_tokens ?? 0);
  run.metadata.usage_metadata = {
    input_tokens: input, output_tokens, total_tokens: input + output_tokens,
    input_token_details: { cache_read: cache_read_input_tokens, cache_creation: cache_creation_input_tokens },
  };
}

export function observeChat(channel: "web" | "qq", identity: (string | number)[], retry = false) {
  if (process.env.LANGSMITH_TRACING !== "true") return;
  const key = process.env.LANGSMITH_API_KEY?.trim();
  const rate = Number(process.env.LANGSMITH_TRACING_SAMPLING_RATE?.trim() || "1");
  const endpoint = URL.parse(process.env.LANGSMITH_ENDPOINT?.trim() || "https://api.smith.langchain.com");
  if (!key || [process.env.LLM_API_KEY, process.env.EMBEDDING_API_KEY, process.env.DLUT_QQ_TOKEN].some(k => k?.trim() === key)
    || !(rate >= 0 && rate <= 1) || !endpoint || endpoint.username || endpoint.password || endpoint.search || endpoint.hash
    || !(endpoint.protocol === "https:" || endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1")) {
    console.warn("LangSmith 配置无效，已跳过本轮追踪。");
    return;
  }
  if (!rate || rate < 1 && Math.random() >= rate) return;

  const thread = createHash("sha256").update(JSON.stringify([channel, ...identity])).digest("hex");
  const environment = process.env.NODE_ENV || "development";
  let root: RunTree;
  try {
    root = new RunTree({
      name: "agent.chat", run_type: "chain", inputs: { channel, retry },
      client: tracingClient(key, endpoint.href.replace(/\/$/, "")),
      project_name: process.env.LANGSMITH_PROJECT?.trim() || "dlut-devzone-aio",
      metadata: { thread_id: thread, channel, environment, retry }, tags: [channel, environment],
    });
  } catch {
    console.warn("LangSmith 初始化失败，已跳过本轮追踪。");
    return;
  }

  // ReAct 按顺序调用模型与工具。工具内的检索可并发，各自捕获独立的子节点。
  let current: RunTree | undefined;
  let metrics: ModelMetrics | undefined;
  let reason: Extract<RetrievalTrace, { end: string }>["end"] | "replayed" = retry ? "replayed" : "error";
  let rounds = 0;
  let citations: { number: number; key?: string }[] = [];
  let firstVisible: number | undefined;
  function close(error?: string) {
    if (!current) return;
    if (metrics) recordUsage(current, metrics);
    current.end_time = Date.now();
    current.error = error;
    metrics = undefined;
    current = undefined;
  }

  const measure: MeasureSearch = async (stage, work) => {
    const run = current!.createChild({
      name: stage, run_type: stage === "bge-m3" ? "embedding" : stage === "rrf" ? "chain" : "retriever", inputs: {},
    });
    const start = performance.now();
    try {
      const result = await work();
      run.outputs = Array.isArray(result) ? { count: result.length } : {};
      return result;
    } catch (error) {
      run.error = "retrieval_failed";
      throw error;
    } finally {
      run.end_time = Date.now();
      run.metadata.duration_ms = Math.round((performance.now() - start) * 100) / 100;
    }
  };

  return {
    measure,
    model(round: number) {
      const config = modelConfig();
      const origin = config && URL.parse(config.baseURL)?.origin;
      const provider = origin === "https://api.deepseek.com" ? "deepseek" :
        origin === "https://api.anthropic.com" ? "anthropic" : "custom";
      current = root.createChild({ name: "agent.model", run_type: "llm", inputs: { round },
        metadata: { round, ls_model_name: config?.model, ls_provider: provider } });
      metrics = {};
      return metrics;
    },
    tool(round: number, name: string, reused: boolean) {
      const tool = Object.hasOwn(toolLabels, name) ? name : "unknown";
      current = root.createChild({ name: tool, run_type: "tool", inputs: { round }, metadata: { round, reused } });
      if (reused || tool === "unknown") close(reused ? undefined : "unknown_tool");
    },
    record(event: RetrievalTrace) {
      if ("end" in event) {
        reason = event.end;
        rounds = event.round;
      } else if (current) {
        if ("model" in event) {
          current.outputs = { decision: event.model };
          close();
        } else if ("step" in event) {
          current.outputs = { ...current.outputs, count: event.step.count, failed: !!event.step.failed };
          close(event.step.failed ? "tool_failed" : undefined);
        } else if ("invalid" in event) {
          current.outputs = { invalid: true };
        } else if (event.tool === "search_notices") {
          current.outputs = { semantic: event.semantic, hits: event.hits };
        } else {
          current.outputs = { documents: event.documents };
        }
      }
    },
    visible() { firstVisible ??= Date.now() - root.start_time; },
    sources(items: Citation[]) {
      citations = items.map(({number,href}) => {
        const ref = noticeFromPath(href);
        return { number, key: ref ? ref.source + "/" + ref.id : undefined };
      });
    },
    finish(delivery: Delivery) {
      const failed = delivery !== "saved" && delivery !== "queued";
      const error = reason === "invalid-citation" || reason === "unavailable" ? reason
        : failed ? delivery : reason === "error" || reason === "cancelled" ? reason : undefined;
      close(error);
      root.end_time = Date.now();
      root.outputs = { reason, delivery, rounds, citations, first_visible_ms: firstVisible };
      root.metadata = { reason, delivery, first_visible_ms: firstVisible };
      root.error = error;
      if (delivery === "cancelled") root.status = "cancelled";
      void upload(root).catch(() => console.warn("LangSmith 追踪上报失败。"));
    },
  };
}
