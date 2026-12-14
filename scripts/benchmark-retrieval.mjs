// 只在本机运行。每个子进程独占临时库，V2 从 Git 对象加载，不切换工作区。
import { fork } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { campus, clock, copyPublic, sampleDir, software, verify } from "./benchmark-samples.mjs";
import { NoticeIndex } from "../src/lib/notices/index.ts";
import { chunks, vectorFile } from "../src/lib/notices/vectors.ts";
import { bgeM3 } from "../src/lib/notices/embedding.ts";
import { buildHarness } from "../src/lib/agent/harness.ts";
import { academicCalendar } from "../src/lib/agent/calendar.ts";
import { ragQuery } from "../src/lib/agent/rag.ts";

const baseline = "2f02e14ea9541f22eb45e53278241d0d2fc65b33";
function expand(dir, scale) {
  const index = new NoticeIndex(dir, { readOnly: true });
  const docs = index.vectorDocuments();
  index.close();
  const db = new DatabaseSync(join(dir, "notices.sqlite"));
  const v = new DatabaseSync(join(dir, vectorFile));
  try {
    db.exec("BEGIN");
    v.exec("BEGIN");
    const cp = db.prepare(
      "INSERT INTO notices SELECT key||?,source,title,date,url,text,attachments,heading,content,fetched,stale FROM notices WHERE instr(key,'~')=0",
    );
    const insert = v.prepare(
      "INSERT INTO chunks SELECT ?,chunk_index,?,model_digest,chunk_text,vector FROM chunks WHERE notice_key=? AND chunk_index=?",
    );
    for (let i = 1; i < scale; i++) {
      cp.run("~" + i);
      for (const doc of docs)
        for (const c of chunks({ ...doc, key: doc.key + "~" + i })) insert.run(c.key, c.hash, doc.key, c.position);
    }
    db.exec("COMMIT");
    v.exec("COMMIT");
  } finally {
    db.close();
    v.close();
  }
}

async function run(version, mode, scale = 1, queries) {
  const root = mkdtempSync(join(tmpdir(), "dlut-benchmark-"));
  const dir = join(root, "DLUT-DevZone-AIO");
  try {
    mkdirSync(dir);
    await copyPublic(sampleDir, dir);
    if (scale > 1) expand(dir, scale);
    return await new Promise((resolve, reject) => {
      let result;
      const child = fork(new URL("./benchmark-worker.mjs", import.meta.url), [version, mode, String(scale)], {
        env: { ...process.env, LOCALAPPDATA: root, BASELINE: baseline },
        serialization: "advanced",
      });
      child.on("error", reject);
      child.on("message", value => {
        if (value === "ready") child.send(queries);
        else result = value;
      });
      child.on("exit", code => {
        if (code !== 0 || (!result && mode !== "answers"))
          reject(Error(version + " " + mode + " 失败，退出码 " + code));
        else resolve(result);
      });
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function rank() {
  const now = new Date(clock),
    cal = academicCalendar(now),
    client = bgeM3();
  if (!client) throw Error("请配置向量服务");
  const queries = new Map();
  for (const { question } of [...campus, ...software]) {
    const h = buildHarness({ question, history: [] }, cal, now);
    const { terms } = ragQuery(h);
    if (h.weeklyExam && !terms.includes(h.weeklyExam.label)) terms.push(h.weeklyExam.label);
    const input = h.query(terms);
    queries.set(input, (await client.embed([input], AbortSignal.timeout(30000)))[0]);
  }
  const a = await run("v2", "rank", 1, queries),
    b = await run("v3", "rank", 1, queries);
  let regressions = 0;
  for (const [i, row] of b.entries()) {
    const old = a[i];
    assert.equal(row.id, old.id);
    const lost = [];
    for (const k of [10, 20]) old.ranks.forEach((rank, group) => {
      if (rank && rank <= k && (!row.ranks[group] || row.ranks[group] > k)) lost.push({ k, group });
    });
    regressions += lost.length;
    const changed = row.hits.filter(([key, hash]) => old.hits.some(([other, prev]) => key === other && hash !== prev));
    console.log(JSON.stringify({ id: row.id, before: old.ranks, after: row.ranks, lost, path: row.path,
      order: row.hits.map(h => h[0]).join() === old.hits.map(h => h[0]).join() ? "same" :
        [old, row].map(r => r.hits.map(h => h[0])),
      snippetsChanged: changed.map(([key]) => key),
      evidence: old.signature === row.signature ? "same" : [old.evidence, row.evidence] }));
  }
  assert.equal(regressions, 0, "标注证据退出原有 Top 10/20");
  for (const [name, rows] of [
    ["campus", b.slice(0, campus.length)],
    ["software", b.slice(campus.length)],
  ]) {
    const recall = k =>
      rows.reduce((s, { ranks }) => s + ranks.filter(r => r > 0 && r <= k).length / ranks.length, 0) / rows.length;
    console.log(JSON.stringify({ name, n: rows.length, recall: [1, 5, 10, 20].map(recall), regressions }));
    assert.ok(recall(10) >= (name === "campus" ? 0.9891 : 1) && recall(20) === 1);
  }
}

const mode = process.argv[2];
console.log(JSON.stringify({ baseline, vectors: verify(sampleDir), clock, node: process.version }));
if (mode === "rank") await rank();
else if (mode === "smoke") console.log(JSON.stringify(await run("v3", mode)));
else if (mode === "next") {
  for (const scale of [1, 5]) console.log(JSON.stringify({ scale, ...(await run("v3", mode, scale)) }));
} else if (mode === "answers" || mode === "http") {
  for (const version of mode === "http" || process.argv[3] === "--reverse" ? ["v3", "v2"] : ["v2", "v3"]) {
    console.log(version);
    const result = await run(version, mode);
    if (result) console.log(JSON.stringify(result));
  }
} else if (["baseline", "compare", "candidate"].includes(mode)) {
  for (const scale of [1, 3, 5]) {
    const order = scale === 3 ? ["v3", "v2"] : ["v2", "v3"];
    const pair = {};
    for (const version of order) {
      if ((mode === "baseline" && version === "v3") || (mode === "candidate" && version === "v2")) continue;
      pair[version] = await run(version, mode, scale);
      console.log(JSON.stringify({ scale, version, ...pair[version] }));
    }
    if (mode === "compare") {
      const { hot, peakMiB } = pair.v3;
      const checks = {
        snapshot: hot.snapshot[0] <= 1 && hot.snapshot[1] <= 3,
        status: hot.status[0] <= 1,
        ann: hot.fallback === 0 && hot.hnsw === hot.n,
      };
      if (scale === 1) checks.bm25 = hot.bm25[0] <= 2;
      if (scale !== 3) {
        checks.vector = hot.vector[0] <= (scale === 1 ? 4 : 10);
        checks.peak = peakMiB <= (scale === 1 ? 350 : 500);
      }
      if (scale === 5) checks.loop = hot.loopDelay[1] <= 5;
      console.log(JSON.stringify({ scale, checks }));
      if (!Object.values(checks).every(Boolean)) process.exitCode = 1;
    }
  }
} else throw Error("使用 baseline、candidate、compare、rank、answers、http、smoke 或 next");
