// Run the checked-out v2 implementation using the exact frozen public corpus.
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2]);
const source = resolve(process.argv[3]);
const clock = process.argv[4];
const load = (file) => import(pathToFileURL(join(root, file)));
const [
  { verify }, { NoticeIndex }, { answerNotices }, { createModel, modelConfig },
  { noticeVectors }, { bgeM3 },
] = await Promise.all([
  load("scripts/benchmark-samples.mjs"), load("src/lib/notices/index.ts"),
  load("src/lib/agent/assistant.ts"), load("src/lib/agent/model.ts"),
  load("src/lib/agent/semantic.ts"), load("src/lib/notices/embedding.ts"),
]);

const digest = verify(source);
const index = new NoticeIndex(source, { readOnly: true });
const embedding = bgeM3();
if (!embedding) throw Error("V2 需要独立的 BGE-M3 密钥");
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) {
    super(...(args.length ? args : [clock]));
  }
};

const vectors = noticeVectors(index, embedding);
const config = modelConfig();
const usageKeys = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"];

async function recordUsage(response, usage) {
  const collect = (value) => {
    for (const key of usageKeys) {
      if (Number.isInteger(value?.[key]) && value[key] >= 0) usage[key] = value[key];
    }
  };
  if (response.headers.get("content-type")?.includes("application/json")) {
    collect((await response.json()).usage);
    return;
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const lines = (buffer + value).split(/\r?\n/);
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const event = JSON.parse(line.slice(5));
        collect(event.message?.usage);
        collect(event.usage);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function rounded(value) {
  return Math.round(value * 100) / 100;
}

async function run({ question, history, rank, remaining }) {
  let first = null;
  let answer = "";
  let sources = [];
  let usageTask;
  let allowance = 0;
  let failed = false;
  const usage = {};
  const trace = [];
  const chargedAt = RealDate.now() / 1000;
  const model = rank
    ? async () => [{ type: "text", text: "NO_EVIDENCE" }]
    : createModel(config, async (url, options) => {
        const body = JSON.parse(options.body);
        const cost = ((Buffer.byteLength(options.body) + 4096) * 2 + body.max_tokens * 8) / 1_000_000;
        if (allowance + cost > remaining) throw Error("预算不足");
        allowance += cost;
        const response = await fetch(url, options);
        if (response.ok) usageTask = recordUsage(response.clone(), usage);
        return response;
      });
  const started = performance.now();
  try {
    await answerNotices({ question, history }, { index, model, vectors, trace: (e) => trace.push(e) },
      AbortSignal.timeout(90_000), (event) => {
        if (event.type === "delta") {
          first ??= rounded(performance.now() - started);
          answer += event.text;
        }
        if (event.type === "done") sources = event.sources;
        if (event.type === "error") failed = true;
      });
  } catch {
    failed = true;
  }
  const elapsedMs = rounded(performance.now() - started);
  if (usageTask) {
    try { await usageTask; } catch { failed = true; }
  }
  return {
    failed, elapsedMs, firstMs: first, answer, sources, usage, chargedAt, allowance,
    search: trace.find((e) => e.tool === "search_notices") ?? null,
    evidence: trace.find((e) => e.tool === "read_notice")?.documents?.map((doc) => doc.key) ?? [],
    end: trace.at(-1)?.end ?? "error",
    spans: trace.filter((e) => Number.isFinite(e.ms)).map(({ tool, model, ms }) => ({ tool, model, ms })),
  };
}

try {
  console.log(JSON.stringify({ digest, version: embedding.version }));
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    console.log(JSON.stringify(await run(JSON.parse(line))));
  }
} finally {
  globalThis.Date = RealDate;
  index.close();
}
