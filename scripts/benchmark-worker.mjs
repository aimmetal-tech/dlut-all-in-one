// 所有用例都在独立子进程和可丢弃的副本上执行。仅对 V1 从指定提交加载业务模块。
import { execFileSync } from "node:child_process";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { relative, sep } from "node:path";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { once } from "node:events";
import { setImmediate } from "node:timers/promises";
import assert from "node:assert/strict";

const [version, mode, scale] = process.argv.slice(2);
if (!process.send) throw Error("请通过 benchmark-retrieval.mjs 启动隔离进程");
if (version === "v1") {
  registerHooks({
    load(url, context, next) {
      if (url.startsWith("file:")) {
        const path = relative(process.cwd(), fileURLToPath(url)).split(sep).join("/");
        if (path.startsWith("src/lib/") && path.endsWith(".ts")) {
          const source = execFileSync("git", ["show", process.env.BASELINE + ":" + path], { encoding: "utf8" });
          return { format: "module", source: stripTypeScriptTypes(source), shortCircuit: true };
        }
      }
      return next(url, context);
    },
  });
}
const { dataDir } = await import("../src/lib/site/paths.ts");
const { NoticeIndex } = await import("../src/lib/notices/index.ts");
const { VectorStore } = await import("../src/lib/notices/vectors.ts");
const { noticeVectors, nearest } = await import("../src/lib/agent/semantic.ts");
const { embeddingVersion } = await import("../src/lib/notices/embedding.ts");
const { campus, software, clock } = await import("./benchmark-samples.mjs");
const { exact, paraphrase } = await import("./notice-samples.mjs");

// 仅固定问答中 new Date() 的校历上下文。超时和计时仍走真实时钟。
globalThis.Date = new Proxy(Date, {
  construct(target, args, newTarget) {
    return Reflect.construct(target, args.length ? args : [clock], newTarget);
  },
});

function timing(values) {
  const a = values.slice().sort((a, b) => a - b),
    n = a.length;
  return [(a[(n - 1) >> 1] + a[n >> 1]) / 2, a[Math.ceil(n * 0.95) - 1]].map(x => +x.toFixed(3));
}

function io() {
  if (process.platform !== "win32") {
    const { fsRead, fsWrite } = process.resourceUsage();
    return { fsRead, fsWrite };
  }
  const cmd =
    'Get-CimInstance Win32_Process -Filter "ProcessId=' +
    process.pid +
    '" | Select-Object ReadTransferCount,WriteTransferCount | ConvertTo-Json -Compress';
  return JSON.parse(
    execFileSync("powershell.exe", ["-NoProfile", "-Command", cmd], { encoding: "utf8", windowsHide: true }),
  );
}

async function benchmark(index) {
  const client = { version: embeddingVersion };
  let builds = 0;
  const snapshot = VectorStore.prototype.snapshot;
  VectorStore.prototype.snapshot = function (...args) {
    builds++;
    return snapshot.apply(this, args);
  };
  const get = () => noticeVectors(index, client).snapshot(embeddingVersion);
  const cold = performance.now();
  let previous = get();
  assert.equal(previous.length, 2424 * scale);
  const probe = previous[0].vector.slice();
  const coldSnapshot = performance.now() - cold;
  const terms = [...exact, ...paraphrase].slice(0, 21).map(([term]) => [term].flat());
  index.search({ terms: terms[0] });
  index.status();
  const stages = {};
  function measure(key, fn) {
    const start = performance.now();
    const result = fn();
    (stages[key] ??= []).push(performance.now() - start);
    return result;
  }
  const samples = [];
  const memory = () => {
    const { rss, external, arrayBuffers } = process.memoryUsage();
    samples.push([rss, external, arrayBuffers].map(n => +(n / 1048576).toFixed(2)));
  };
  const before = io(),
    cpu = process.cpuUsage();
  let hits = 0;
  const n = scale === "1" ? 100 : 21;
  memory();
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    const tick = setImmediate();
    const start = performance.now();
    const passages = measure("snapshot", get);
    if (passages === previous) hits++;
    previous = passages;
    measure("nearest", () => nearest(passages, probe, {}));
    (stages.vector ??= []).push(performance.now() - start);
    measure("bm25", () => index.search({ terms: terms[i % terms.length] }));
    measure("status", () => index.status());
    await tick;
    (stages.loopDelay ??= []).push(performance.now() - t);
    if ((i + 1) % 20 === 0 || i === n - 1) memory();
  }
  const used = process.cpuUsage(cpu),
    after = io();
  for (const k in after) after[k] -= before[k];
  const hot = {
    n,
    hits,
    builds,
    cpuMs: +((used.system + used.user) / 1000 / n).toFixed(3),
    io: after,
    samples,
    peakMiB: process.resourceUsage().maxRSS / 1024,
    ...Object.fromEntries(Object.entries(stages).map(([k, v]) => [k, timing(v)])),
  };
  if (version === "v2") {
    assert.equal(hits, n);
    assert.equal(builds, 1);
  }
  const concurrency = {};
  for (const count of [1, 2, 4]) {
    const latencies = [];
    for (let round = 0; round < 5; round++) {
      const start = performance.now();
      await Promise.all(
        Array.from({ length: count }, async (_, j) => {
          index.search({ terms: terms[round + j] });
          await setImmediate();
          nearest(get(), probe, {});
          index.status();
          latencies.push(performance.now() - start);
        }),
      );
    }
    concurrency[count] = timing(latencies);
  }
  // 保持旧快照存活，模拟请求尚未结束时另一连接提交了向量变化。
  const { DatabaseSync } = await import("node:sqlite");
  const { join } = await import("node:path");
  const { vectorFile } = await import("../src/lib/notices/vectors.ts");
  const db = new DatabaseSync(join(dataDir, vectorFile));
  db.exec("UPDATE chunks SET model_digest='tmp' WHERE rowid=(SELECT min(rowid) FROM chunks)");
  db.prepare("UPDATE chunks SET model_digest=? WHERE model_digest='tmp'").run(embeddingVersion);
  db.close();
  const refreshed = get();
  assert.equal(refreshed.length, previous.length);
  assert.notEqual(previous, refreshed);
  return { coldSnapshot, fts: index.searchStats, hot, concurrency, peakMiB: process.resourceUsage().maxRSS / 1024 };
}

async function rankings(index) {
  const { academicCalendar } = await import("../src/lib/agent/calendar.ts");
  const { buildHarness } = await import("../src/lib/agent/harness.ts");
  const { createRetrieval } = await import("../src/lib/agent/retrieval.ts");
  const { ragQuery, generateRag } = await import("../src/lib/agent/rag.ts");
  const now = new Date(),
    cal = academicCalendar(now),
    results = [];
  process.send("ready");
  const vectors = await new Promise(resolve => process.once("message", resolve));
  const backend = noticeVectors(index, {
    version: embeddingVersion,
    async embed([input]) {
      assert.ok(vectors.has(input), "检索文本发生变化");
      return [vectors.get(input)];
    },
  });
  for (const { id, question, sources } of [...campus, ...software]) {
    const harness = buildHarness({ question, history: [] }, cal, now);
    const { terms, source, identifierGroups } = ragQuery(harness);
    const events = [],
      signal = AbortSignal.timeout(10000);
    const tools = createRetrieval(index, harness, signal, e => events.push(e), backend, identifierGroups);
    const hits = await tools.lookup({ terms, source }, 1);
    assert.ok(["ok", "below-threshold"].includes(events[0].semantic?.status));
    await generateRag(
      harness,
      "",
      tools,
      {
        index,
        model: async ({ onText }) => {
          onText("NO_EVIDENCE");
          return [{ type: "text", text: "NO_EVIDENCE" }];
        },
      },
      signal,
      () => {},
    );
    const ranks = sources.map(group => hits.findIndex(h => group.includes(h.key)) + 1);
    const signature = createHash("sha256")
      .update(JSON.stringify([hits.map(h => [h.key, h.snippet]), [...tools.selected]]))
      .digest("hex");
    results.push({ id, ranks, signature, ms: events[0].ms });
  }
  return results;
}

// 通过本机 HTTP 直接调用站点路由处理器，隔离 Next 构建差异和后台学校同步。
async function http(index) {
  const { handleChat } = await import("../src/lib/agent/http.ts");
  const { createModel, modelConfig } = await import("../src/lib/agent/model.ts");
  const { bgeM3 } = await import("../src/lib/notices/embedding.ts");
  const { siteCookie } = await import("../src/lib/site/http.ts");
  const { siteStore } = await import("../src/lib/site/store.ts");
  const config = modelConfig(),
    client = bgeM3();
  assert.equal(config?.model, "deepseek-flash");
  assert.ok(client);
  const store = siteStore();
  const token = await store.register("benchmark", crypto.randomUUID(), store.issue(null));
  // 测试生产构建时关闭校方同步，防止冻结副本被当天目录覆盖。
  let app;
  if (mode === "next") {
    globalThis.dlutNoticeTask = Promise.resolve();
    const { default: next } = await import("next");
    app = next({ dev: false, hostname: "127.0.0.1" });
    await app.prepare();
  }
  const server = createServer(
    app
      ? app.getRequestHandler()
      : async (req, res) => {
          const body = [];
          for await (const part of req) body.push(part);
          const request = new Request("http://" + req.headers.host + req.url, {
            method: req.method,
            headers: req.headers,
            body: Buffer.concat(body),
          });
          const response = await handleChat(request, store, () => ({
            index,
            model: createModel(config),
            vectors: noticeVectors(index, client),
          }));
          res.writeHead(response.status, Object.fromEntries(response.headers));
          Readable.fromWeb(response.body).pipe(res);
        },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = "127.0.0.1:" + server.address().port;
  const origin = "http://" + host;
  const headers = { origin, cookie: siteCookie(host) + "=" + token, "Content-Type": "application/json" };
  const rows = [];
  let revision = 0;
  async function send(method, question) {
    const response = await fetch(origin + "/api/agent/chat", {
      method,
      headers,
      body: JSON.stringify({ revision, question }),
      signal: AbortSignal.timeout(95000),
    });
    assert.equal(response.status, 200);
    return response;
  }
  try {
    for (let i = 0; i < (scale === "5" ? 6 : 30); i++) {
      const { question, id } = (i % 2 ? software : campus)[i >> 1];
      const start = performance.now();
      const res = await send("POST", question);
      let first,
        pending = "",
        done;
      for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
        const lines = (pending + chunk).split("\n");
        pending = lines.pop();
        for (const line of lines) {
          const event = JSON.parse(line);
          if (event.type === "delta") first ??= performance.now() - start;
          if (event.type === "done") done = event;
        }
      }
      assert.ok(done && first && !pending, id + " 流式回答未完整返回");
      rows.push({
        id,
        first: Math.round(first),
        end: Math.round(performance.now() - start),
        refs: done.sources.length,
      });
      revision = done.revision;
      revision = (await (await send("DELETE")).json()).revision;
    }
  } finally {
    server.close();
    await app?.close();
    store.logout(token);
    store.close();
  }
  return {
    first: timing(rows.map(r => r.first)),
    end: timing(rows.map(r => r.end)),
    rows,
    peakMiB: process.resourceUsage().maxRSS / 1024,
  };
}

if (mode === "answers") {
  process.argv.length = 2;
  await import("./evaluate-answers.mjs");
} else {
  const index = new NoticeIndex(dataDir);
  try {
    const result =
      mode === "rank"
        ? await rankings(index)
        : ["http", "next"].includes(mode)
          ? await http(index)
          : await benchmark(index);
    process.send(result);
  } finally {
    index.close();
  }
}
