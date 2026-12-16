export class ModelBillingError extends Error {
  constructor() { super("服务端内部错误"); }
}

export class ModelTruncatedError extends Error {
  constructor() { super("模型输出未完成"); }
}

export type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };
export type Message = { role: "user" | "assistant"; content: Block[] };
export type Tool = { name: string; description: string; input_schema: Record<string, unknown> };
export type ModelMetrics = {
  firstTokenAt?: number; // performance.now()，与追踪耗时共用单调时钟。
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
};
export type Model = (args: {
  system: string;
  messages: Message[];
  tools: Tool[];
  choice?: { type: "tool"; name: string } | { type: "any" };
  signal: AbortSignal;
  onText: (text: string) => void;
  metrics?: ModelMetrics;
}) => Promise<Block[]>;

export function modelConfig() {
  const apiKey = process.env.LLM_API_KEY?.trim();
  const baseURL = process.env.LLM_BASE_URL?.trim();
  const model = process.env.LLM_MODEL?.trim() || "deepseek-flash";
  return apiKey && baseURL ? { apiKey, baseURL, model } : null;
}

function parse(data: string) {
  try {
    return JSON.parse(data);
  } catch {
    // 原生 JSON 错误可能包含模型响应或工具参数片段。
    throw new Error("模型响应格式错误。");
  }
}

async function* events(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new ModelTruncatedError();
      const frames = (pending + decoder.decode(value, { stream: true })).split(/\r?\n\r?\n/);
      pending = frames.pop()!;
      for (const frame of frames) {
        const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:"))
          .map(line => line.slice(5)).join("\n");
        if (data) yield parse(data);
      }
    }
  } finally {
    await reader.cancel();
  }
}

function output(block: Block, onText: (text: string) => void): Block | undefined {
  if (block.type === "text") {
    if (typeof block.text !== "string") throw new Error("模型文本无效");
    if (block.text) onText(block.text);
    return { type: block.type, text: block.text };
  }
  if (block.type === "tool_use") {
    const { id, name, input } = block;
    if (typeof id !== "string" || !id || typeof name !== "string" || !name) throw new Error("工具调用无效");
    return { type: block.type, id, name, input };
  }
}

function finish(blocks: Block[], reason: unknown) {
  const expected = blocks.some(block => block.type === "tool_use") ? "tool_use" : "end_turn";
  if (reason === "max_tokens" || reason === "model_context_window_exceeded") throw new ModelTruncatedError();
  if (!blocks.length || reason !== expected) throw new Error("模型输出未完成");
  return blocks;
}

async function readMessage(response: Response, signal: AbortSignal, onText: (text: string) => void, metrics?: ModelMetrics) {
  const blocks: Block[] = [];
  // message_delta 是累计计数，不能与 message_start 的初值相加。
  function usage(value: Record<string, unknown> | undefined) {
    if (!metrics || !value) return;
    for (const key of ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"] as const) {
      const n = value[key];
      if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) metrics[key] = n;
    }
  }
  if (response.headers.get("content-type")?.includes("application/json")) {
    const message = parse(await response.text());
    signal.throwIfAborted();
    usage(message.usage);
    for (const raw of message.content) {
      const block = output(raw, onText);
      if (block) blocks.push(block);
    }
    return finish(blocks, message.stop_reason);
  }
  // 工具 JSON 可能在输出达到上限时被截断；先检查后续 message_delta 的结束原因。
  const inputs: { block: Extract<Block, {type:"tool_use"}>; input: string }[] = [];
  let index = 0;
  let current: { block?: Block; input: string } | undefined;
  let reason: unknown;
  for await (const event of events(response.body!)) {
    signal.throwIfAborted();
    if (event.type === "error") throw new Error("模型流异常");
    if (event.type === "message_start") {
      usage(event.message?.usage);
    } else if (event.type === "content_block_start") {
      if (current || event.index !== index) throw new Error("模型内容顺序无效");
      current = { block: output(event.content_block, onText), input: "" };
      if (metrics && (current.block?.type === "tool_use" || current.block?.type === "text" && current.block.text))
        metrics.firstTokenAt ??= performance.now();
    } else if (event.type === "content_block_delta") {
      if (!current || event.index !== index) throw new Error("模型增量顺序无效");
      const { block } = current;
      const { delta } = event;
      if (metrics && (delta.text || delta.partial_json)) metrics.firstTokenAt ??= performance.now();
      if (delta.type === "text_delta") {
        if (block?.type !== "text" || typeof delta.text !== "string") throw new Error("模型文本增量无效");
        block.text += delta.text;
        if (delta.text) onText(delta.text);
      } else if (delta.type === "input_json_delta") {
        if (block?.type !== "tool_use" || typeof delta.partial_json !== "string") throw new Error("工具参数无效");
        current.input += delta.partial_json;
      }
    } else if (event.type === "content_block_stop") {
      if (!current || event.index !== index) throw new Error("模型内容不完整");
      const { block, input } = current;
      if (block?.type === "tool_use" && input) inputs.push({block,input});
      if (block) blocks.push(block);
      current = undefined;
      index++;
    } else if (event.type === "message_delta") {
      usage(event.usage);
      if (event.delta.stop_reason) reason = event.delta.stop_reason;
    } else if (event.type === "message_stop") {
      if (current) throw new ModelTruncatedError();
      finish(blocks, reason);
      for (const {block,input} of inputs) block.input = parse(input);
      return blocks;
    }
  }
  throw new ModelTruncatedError();
}

export function createModel(config: NonNullable<ReturnType<typeof modelConfig>>, request = fetch): Model {
  const endpoint = URL.parse(config.baseURL);
  if (!endpoint || !["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash) throw new Error("模型服务地址无效。");
  let prefix = endpoint.pathname.replace(/(?:\/v1)?\/*$/, "");
  if (!prefix && endpoint.origin === "https://api.deepseek.com") prefix = "/anthropic";
  endpoint.pathname = prefix + "/v1/messages";
  return async ({ system, messages, tools, choice, signal, onText, metrics }) => {
    signal.throwIfAborted();
    let response;
    try {
      response = await request(endpoint.href, {
        method: "POST", cache: "no-store", redirect: "error", signal,
        headers: {
          "content-type": "application/json", "x-api-key": config.apiKey, "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: config.model, max_tokens: 2048, stream: true, thinking: { type: "disabled" }, system, messages,
          tools: tools.length ? tools : undefined, tool_choice: choice,
        }),
      });
    } catch {
      signal.throwIfAborted();
      throw new Error("暂时无法连接模型服务。");
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      if(response.status===402)throw new ModelBillingError();
      throw new Error("模型服务响应异常，请稍后重试。");
    }
    return readMessage(response, signal, onText, metrics);
  };
}
