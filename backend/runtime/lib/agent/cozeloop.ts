import { createHash, randomBytes } from "node:crypto";
import { noticeFromPath } from "../notices/feed.ts";
import { toolLabels, type Citation } from "./chat.ts";
import { modelConfig, type ModelMetrics } from "./model.ts";
import type { RetrievalTrace } from "./retrieval.ts";

type Stage = "bm25" | "bge-m3" | "semantic_search" | "rrf";
export type MeasureSearch = <T>(stage: Stage, work: () => T | Promise<T>, input?: Record<string, unknown>) => Promise<T>;
export type ChatTrace = ReturnType<typeof observeChat>;
export type Delivery = "saved" | "queued" | "conflict" | "inactive" | "timeout" | "cancelled" | "billing" | "error";

type Span = {
  trace_id: string;
  span_id: string;
  parent_id: string;
  span_name: string;
  span_type: "agent" | "model" | "tool" | "embedding" | "retriever" | "function";
  started_at_micros: number;
  duration_micros: number;
  status_code: 0 | 1;
  tags_string: Record<string, string>;
  tags_long: Record<string, number>;
  tags_bool: Record<string, boolean>;
  input: Record<string, unknown>;
  output: Record<string, unknown>;
};

const label = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const sensitiveKey = /^(?:authorization|cookie|set-cookie|password|passwd|secret|token|api[-_]?key|skey|pword|tgtinfo)$/i;

function sanitize(value: unknown, secrets: string[], depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    let text = value;
    for (const secret of secrets) {
      if (secret && text.includes(secret)) text = text.replaceAll(secret, "[REDACTED]");
    }
    return text;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  if (ArrayBuffer.isView(value)) {
    const length = "length" in value && typeof value.length === "number" ? value.length : value.byteLength;
    return { type: "vector", length };
  }
  if (depth >= 8) return "[TRUNCATED]";
  if (Array.isArray(value)) {
    if (value.length >= 64 && value.every(item => typeof item === "number")) {
      return { type: "vector", length: value.length };
    }
    return value.map(item => sanitize(item, secrets, depth + 1));
  }
  if (typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined || typeof item === "function") continue;
      result[key] = sensitiveKey.test(key) ? "[REDACTED]" : sanitize(item, secrets, depth + 1);
    }
    return result;
  }
  return String(value);
}

function compactHit(item: unknown) {
  if (!item || typeof item !== "object") return item;
  const hit = item as Record<string, unknown>;
  if (typeof hit.key !== "string") return item;
  return {
    key: hit.key, title: hit.title, date: hit.date, source: hit.source,
    matchType: hit.matchType, bm25: hit.bm25, similarity: hit.similarity, rrf: hit.rrf,
    ranks: hit.ranks, snippet: hit.snippet,
  };
}

function traceConfig() {
  if (process.env.COZELOOP_TRACING !== "true") return;
  const token = process.env.COZELOOP_API_TOKEN?.trim();
  const workspace = process.env.COZELOOP_WORKSPACE_ID?.trim();
  const project = process.env.COZELOOP_PROJECT || "dlut-devzone-aio";
  const environment = process.env.COZELOOP_ENVIRONMENT || process.env.NODE_ENV || "development";
  const captureRaw = process.env.COZELOOP_CAPTURE_CONTENT?.trim() ?? "";
  const credentials = [process.env.LLM_API_KEY, process.env.EMBEDDING_API_KEY, process.env.DLUT_QQ_TOKEN]
    .map(value => value?.trim());
  const rate = process.env.COZELOOP_TRACING_SAMPLING_RATE?.trim() || "1";
  const base = URL.parse(process.env.COZELOOP_API_BASE_URL?.trim() || "https://api.coze.cn");
  if (!token || credentials.includes(token)
    || (captureRaw !== "" && captureRaw !== "true" && captureRaw !== "false")
    || [project, environment].some(value => !label.test(value) || value === token || credentials.includes(value))
    || !workspace || !/^[1-9]\d{0,18}$/.test(workspace) || !/^(0(\.\d+)?|1(\.0+)?)$/.test(rate)
    || !base || base.username || base.password || base.search || base.hash || base.pathname !== "/"
    || !(base.protocol === "https:" || base.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname))) {
    console.warn("CozeLoop 配置无效，已跳过本轮追踪。");
    return;
  }
  const probability = Number(rate);
  if (!probability || probability < 1 && Math.random() >= probability) return;
  const secrets = [token, ...credentials].filter((value): value is string => !!value);
  return {
    token, workspace, project, environment, captureContent: captureRaw === "true", secrets,
    endpoint: new URL("/v1/loop/traces/ingest", base),
  };
}

// 直接提交 CozeLoop 的结构化 span；默认不采集模型消息、工具入参或问答正文，仅显式开启 COZELOOP_CAPTURE_CONTENT 时附加脱敏后的内容。每批上限 100 条。
async function upload({ token, workspace, project, endpoint }: NonNullable<ReturnType<typeof traceConfig>>, spans: Span[]) {
  const signal = AbortSignal.timeout(3000);
  const batchSize = 100;
  for (let i = 0; i < spans.length; i += batchSize) {
    const batch = spans.slice(i, i + batchSize).map(span => ({
      ...span, workspace_id: workspace, service_name: project, method: "",
      input: JSON.stringify(span.input), output: JSON.stringify(span.output), latency_first_resp: span.tags_long.latency_first_resp,
    }));
    const response = await fetch(endpoint, {
      method: "POST", signal, redirect: "error", cache: "no-store",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Agw-Js-Conv": "str" },
      body: JSON.stringify({ spans: batch }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error();
    }
    if ((await response.json()).code !== 0) throw Error();
  }
}

// 模型首段和 span 使用同一单调时钟，转换为 CozeLoop 的 Unix 微秒时间戳。
function micros(at = performance.now()) {
  return Math.round((performance.timeOrigin + at) * 1000);
}

function end(span: Span, error?: string) {
  span.duration_micros = micros() - span.started_at_micros;
  if (error) {
    span.status_code = 1;
    span.tags_string.error = error;
  }
}

function recordUsage(span: Span, metrics: ModelMetrics) {
  const { firstTokenAt, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } = metrics;
  const tags = span.tags_long;
  if (firstTokenAt !== undefined) {
    tags.start_time_first_resp = micros(firstTokenAt);
    tags.latency_first_resp = tags.start_time_first_resp - span.started_at_micros;
    tags.first_token_ms = Math.round(tags.latency_first_resp / 1000);
    span.tags_bool.stream = true;
  }
  if (input_tokens === undefined || output_tokens === undefined) return;
  tags.input_tokens = input_tokens + (cache_read_input_tokens ?? 0) + (cache_creation_input_tokens ?? 0);
  tags.output_tokens = output_tokens;
  tags.tokens = tags.input_tokens + output_tokens;
  if (cache_read_input_tokens !== undefined) tags.input_cached_tokens = cache_read_input_tokens;
  if (cache_creation_input_tokens !== undefined) tags.input_creation_cached_tokens = cache_creation_input_tokens;
}

export function observeChat(channel: "web" | "qq", identity: (string | number)[], retry = false, rootInput?: Record<string, unknown>) {
  const config = traceConfig();
  if (!config) return;
  // Capture labels once per trace, including every child span and batch.
  const { project, environment, captureContent, secrets } = config;
  const thread = createHash("sha256").update(JSON.stringify([project, environment, channel, ...identity])).digest("hex");
  const traceId = randomBytes(16).toString("hex");
  const spans: Span[] = [];
  function start(name: string, type: Span["span_type"], parent?: Span) {
    const span: Span = {
      trace_id: traceId, span_id: randomBytes(8).toString("hex"), parent_id: parent?.span_id ?? "0",
      span_name: name, span_type: type, started_at_micros: micros(), duration_micros: 0, status_code: 0,
      tags_string: { thread_id: thread, project, environment, channel },
      tags_long: {}, tags_bool: {}, input: {}, output: {},
    };
    spans.push(span);
    return span;
  }
  const root = start("agent.chat", "agent");
  root.tags_bool.retry = retry;
  if (captureContent) {
    root.tags_bool.capture_content = true;
    if (rootInput) root.input = sanitize(rootInput, secrets) as Record<string, unknown>;
  }

  // ReAct 按顺序调用模型与工具。工具内的检索可并发，各自捕获独立的子节点。
  let current: Span | undefined;
  let metrics: ModelMetrics | undefined;
  let reason: Extract<RetrievalTrace, { end: string }>["end"] | "replayed" = retry ? "replayed" : "error";
  let rounds = 0;
  let citations: { number: number; key?: string }[] = [];
  let firstVisible: number | undefined;
  function close(error?: string) {
    if (!current) return;
    if (metrics) recordUsage(current, metrics);
    end(current, error);
    metrics = undefined;
    current = undefined;
  }

  const measure: MeasureSearch = async (stage, work, input) => {
    const span = start(stage, stage === "bge-m3" ? "embedding" : stage === "rrf" ? "function" : "retriever", current ?? root);
    if (captureContent && input) span.input = sanitize(input, secrets) as Record<string, unknown>;
    try {
      const result = await work();
      if (Array.isArray(result)) {
        span.output.count = result.length;
        if (captureContent) span.output.hits = sanitize(result.map(compactHit), secrets);
      } else if (captureContent && result && typeof result === "object") {
        if ("vector" in result && ArrayBuffer.isView((result as { vector?: unknown }).vector)) {
          const encoded = result as { digest?: unknown; vector: Float32Array };
          span.output = sanitize({ digest: encoded.digest, dimensions: encoded.vector.length }, secrets) as Record<string, unknown>;
        } else {
          span.output = sanitize(result, secrets) as Record<string, unknown>;
        }
      }
      end(span);
      return result;
    } catch (error) {
      end(span, "retrieval_failed");
      throw error;
    }
  };

  return {
    measure,
    model(round: number, input?: { system: string; messages: unknown; tools: unknown }) {
      const model = modelConfig();
      const origin = model && URL.parse(model.baseURL)?.origin;
      current = start("agent.model", "model", root);
      current.tags_long.round = round;
      if (model) current.tags_string.model_name = model.model;
      current.tags_string.model_provider = origin === "https://api.deepseek.com" ? "deepseek" :
        origin === "https://api.anthropic.com" ? "anthropic" : "custom";
      if (captureContent && input) current.input = sanitize(input, secrets) as Record<string, unknown>;
      metrics = {};
      return metrics;
    },
    modelOutput(content: unknown) {
      if (captureContent && current) current.output.content = sanitize(content, secrets);
    },
    tool(round: number, name: string, reused: boolean, input?: unknown, cachedOutput?: unknown) {
      const tool = Object.hasOwn(toolLabels, name) ? name : "unknown";
      current = start(tool, "tool", root);
      current.tags_long.round = round;
      current.tags_bool.reused = reused;
      if (captureContent && input !== undefined) {
        current.input = typeof input === "object" && input !== null && !Array.isArray(input)
          ? sanitize(input, secrets) as Record<string, unknown>
          : { value: sanitize(input, secrets) };
      }
      if (captureContent && reused && cachedOutput !== undefined) {
        current.output.data = sanitize(cachedOutput, secrets);
      }
      if (reused || tool === "unknown") close(reused ? undefined : "unknown_tool");
    },
    toolOutput(data: unknown, answer?: string) {
      if (!captureContent || !current) return;
      current.output.data = sanitize(data, secrets);
      if (answer !== undefined) current.output.answer = sanitize(answer, secrets);
    },
    record(event: RetrievalTrace) {
      if ("end" in event) {
        reason = event.end;
        rounds = event.round;
      } else if (current) {
        if ("model" in event) {
          current.output.decision = event.model;
          close();
        } else if ("step" in event) {
          current.output.count = event.step.count;
          current.output.failed = !!event.step.failed;
          close(event.step.failed ? "tool_failed" : undefined);
        } else if ("invalid" in event) {
          current.output.invalid = true;
        } else if (event.tool === "search_notices") {
          current.output = { ...current.output, semantic: event.semantic, hits: event.hits };
        } else {
          current.output = { ...current.output, documents: event.documents };
        }
      }
    },
    visible() { firstVisible ??= Math.round((micros() - root.started_at_micros) / 1000); },
    sources(items: Citation[]) {
      citations = items.map(({ number, href }) => {
        const ref = noticeFromPath(href);
        return { number, key: ref ? ref.source + "/" + ref.id : undefined };
      });
    },
    finish(delivery: Delivery, answer?: string) {
      const failed = delivery !== "saved" && delivery !== "queued";
      const error = reason === "invalid-citation" || reason === "unavailable" ? reason
        : failed ? delivery : reason === "error" || reason === "cancelled" ? reason : undefined;
      close(error);
      end(root, error);
      root.output = {
        reason, delivery, rounds, citations, first_visible_ms: firstVisible,
        ...(captureContent && answer !== undefined ? { answer: sanitize(answer, secrets) } : {}),
      };
      root.tags_string.reason = reason;
      root.tags_string.delivery = delivery;
      if (firstVisible !== undefined) root.tags_long.first_visible_ms = firstVisible;
      void upload(config, spans).catch(() => console.warn("CozeLoop 追踪上报失败。"));
    },
  };
}
