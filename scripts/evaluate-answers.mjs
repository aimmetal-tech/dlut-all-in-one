// 真实问答回放。只读公开通知，题目和答案不写日志，标注不传给模型。
import { createHash } from "node:crypto";
import { answerNotices } from "../backend/runtime/lib/agent/assistant.ts";
import { createModel, modelConfig } from "../backend/runtime/lib/agent/model.ts";
import { lookupWiki } from "../backend/runtime/lib/agent/wiki.ts";
import { noticeVectors } from "../backend/runtime/lib/agent/semantic.ts";
import { bgeM3 } from "../backend/runtime/lib/notices/embedding.ts";
import { NoticeIndex } from "../backend/runtime/lib/notices/index.ts";
import { cases, covers, grade, groups } from "./answer-cases.mjs";

const option = process.argv[2];
if (option && !["--compare", "--agentic"].includes(option)) throw new Error("可选参数为 --compare 或 --agentic。");
const modes = option === "--compare" ? ["rag", "agentic"] : [option === "--agentic" ? "agentic" : "rag"];
const config = modelConfig();
if (!config) throw new Error("真实回放需要配置对话模型。");
const model = createModel(config);
const client = bgeM3();
if (!client) throw new Error("请配置独立的 EMBEDDING_API_KEY。");
const index = new NoticeIndex();
const documents=()=>index.db.all("SELECT key,title,source,date,text,attachments,version FROM notices ORDER BY key");
const fingerprint = docs => createHash("sha256").update(JSON.stringify(docs)).digest("hex");
const histories = new Map(modes.map(mode => [mode, new Map()]));

async function run(sample, mode) {
  const history = histories.get(mode);
  const { id, question, parent } = sample;
  const events = [];
  const inputs = [];
  let encoding = 0;
  let answer = "", references = [], embeddings = 0, done = false, calls = 0;
  const signal = AbortSignal.timeout(90_000);
  const vectors = noticeVectors(index, {
    version: client.version,
    async embed(input, abort) {
      embeddings++;
      const started = performance.now();
      try {
        return await client.embed(input, abort);
      } finally {
        encoding += performance.now() - started;
      }
    },
  });
  let firstMs;
  const start = performance.now();
  try {
    await answerNotices({ question, history: parent && history.has(parent) ? [history.get(parent)] : [] }, {
      index, vectors, wiki:question=>lookupWiki(index,question), model: args => {
        calls++;
        inputs.push(fingerprint([args.system, args.messages]));
        return model(args);
      }, trace: e => events.push(e),
    }, signal, event => {
      if (event.type === "delta") {
        firstMs ??= Math.round(performance.now() - start);
        answer += event.text;
      }
      if (event.type !== "done") return;
      done = true;
      references = event.sources.map(({ href, number, title, date, files }) => ({
        key: href.startsWith("/notices/") ? href.slice(9) : "wechat/" + href.split("/").at(-1),
        number, title, date, files: files.map(f => f.name),
      }));
    }, mode);
  } catch (error) {
    // 与线上一样，失败的轮次不产生历史。按失败计入分母，不重跑挑选答案。
    if (!(error instanceof Error) || error instanceof TypeError || error instanceof ReferenceError) throw error;
  }
  if (done) history.set(id, { question, references });
  const { end, ms } = events.at(-1);
  const searches = events.filter(e => e.hits);
  const top = k => searches.flatMap(e => e.hits.slice(0, k).map(h => h.key));
  const read = events.flatMap(e => e.documents?.map(d => d.key) ?? []);
  const semantic = searches.map(e => e.semantic?.status ?? "reference");
  const sum = entries => Math.round(entries.reduce((n, e) => n + e.ms, 0));
  const result = { id, mode, end, ms, firstMs: done ? firstMs : undefined, calls, embeddings, semantic,
    encodingMs: Math.round(encoding), inputDigest: fingerprint(inputs),
    searchMs: sum(searches), readMs: sum(events.filter(e => e.documents)), modelMs: sum(events.filter(e => e.model)),
    ids: references.map(r => r.key) };
  if (!sample.absent) {
    result.top10 = covers(sample, top(10));
    result.retrieved = covers(sample, top(20));
    result.read = covers(sample, read);
  }
  if (!done) return { ...result, pass: false, reason: signal.aborted ? "timeout" : "error" };
  const score = grade(sample, answer, references, end);
  if (!sample.absent && !score.pass) {
    if (!result.retrieved) score.reason = "retrieval";
    else if (!result.read) score.reason = "read";
  }
  return { ...result, ...score };
}

function summarize(rows) {
  const count = flag => rows.filter(r => r[flag]).length;
  return { total: rows.length, pass: count("pass"),
    failed: rows.filter(r => !r.pass).map(r => r.id), rate: +(100 * count("pass") / rows.length).toFixed(2) };
}

function timing(rows, key) {
  const times = rows.map(row => row[key]).filter(ms => ms !== undefined).sort((a, b) => a - b);
  const n = times.length;
  if (!n) return null;
  return { n, meanMs: Math.round(times.reduce((sum, ms) => sum + ms, 0) / n),
    medianMs: (times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2,
    p95Ms: times[Math.ceil(n * 0.95) - 1] };
}

function report(results) {
  const positive = results.filter(r => r.retrieved !== undefined);
  const count = flag => positive.filter(r => r[flag]).length;
  return {
    overall: summarize(results), answerable: summarize(positive),
    groups: Object.fromEntries(Object.entries(groups).map(([id, name]) =>
      [name, summarize(results.filter(r => r.id.startsWith(id)))])),
    counts: { top10: count("top10"), retrieved: count("retrieved"), read: count("read"),
      facts: count("facts"), cited: count("cited") },
    calls: results.reduce((n, r) => n + r.calls, 0), embeddings: results.reduce((n, r) => n + r.embeddings, 0),
    maxCalls: Math.max(...results.map(r => r.calls)), maxEmbeddings: Math.max(...results.map(r => r.embeddings)),
    degraded: results.filter(r => r.semantic.some(s => !["ok", "below-threshold", "reference", "browse", "budget"].includes(s))).length,
    ...timing(results, "ms"), first: timing(results, "firstMs"), positive: timing(positive, "ms"),
    search: timing(results, "searchMs"), encoding: timing(results.filter(r => r.embeddings), "encodingMs"),
    read: timing(results, "readMs"), model: timing(results, "modelMs"),
  };
}

try {
  const docs = await documents();
  const hash = fingerprint(docs);
  const passages=await index.db.get("SELECT count(*) AS length,bool_and(model IS NOT DISTINCT FROM $1) AS ready FROM passages JOIN notices USING(key,version)",client.version);
  if ((await index.status()).partial || !passages.length || !passages.ready) throw new Error("请等待全部公开栏目和本机向量库同步完毕。");
  for (const sample of cases) {
    const targets = await Promise.all(sample.sources.flat().map(k => index.read(k)));
    if (targets.some(t => !t) || (sample.file && !targets.some(t => t.attachments.some(f => f.name === sample.file))) ||
        (sample.absent && docs.some(d => [d.title, d.text, ...d.attachments.map(f => f.name)].some(s => s.includes(sample.absent))))) {
      throw new Error(sample.id + " 的标注和本机通知不符，请先复核测试集。");
    }
  }
  console.log(JSON.stringify({ model: config.model, documents: docs.length, chunks: passages.length,
    hash, embeddingVersion: client.version, status: (await index.status()), started: new Date().toISOString() }));
  // 对照时预热共享的检索服务。相邻两题在同一模式下并发运行，逐批轮换先后顺序。
  if (modes.length > 1) {
    await index.search({ terms: ["教学通知"] });
    await client.embed(["教学通知"], AbortSignal.timeout(120_000));
  }
  const results = new Map(modes.map(mode => [mode, []]));
  let pairs = 0;
  for (const batch of [cases.filter(s => !s.parent), cases.filter(s => s.parent)]) {
    for (let i = 0; i < batch.length; i += 2) {
      const order = pairs++ % 2 ? [...modes].reverse() : modes;
      for (const mode of order) {
        const rows = await Promise.all(batch.slice(i, i + 2).map(sample => run(sample, mode)));
        for (const r of rows) console.log(JSON.stringify(r));
        results.get(mode).push(...rows);
      }
    }
  }
  if (fingerprint(await documents()) !== hash) {
    throw new Error("测试期间通知发生变化，请在同步结束后重新测试。");
  }
  for (const [mode, rows] of results) {
    const summary = report(rows);
    console.log(JSON.stringify({ mode, ...summary }));
    if (summary.maxCalls > (mode === "rag" ? 1 : 6) || summary.maxEmbeddings > (mode === "rag" ? 1 : 2)
        || rows.some(r => ["error", "timeout"].includes(r.reason))) process.exitCode = 1;
  }
} finally {
  await index.db.close();
}
