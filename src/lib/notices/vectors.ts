import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dataDir } from "../site/paths.ts";
import { dimensions, embeddingModel, EmbeddingError, ollama, type Embedder } from "./embedding.ts";
import { sources } from "./feed.ts";
import type { IndexedNotice, NoticeIndex } from "./index.ts";

const chunkSize = 500, overlap = 60, batchSize = 8;
const format = [embeddingModel, dimensions, chunkSize, overlap, "notice-v1"].join(":");
type Catalog = Pick<NoticeIndex, "vectorDocuments">;
type Chunk = { key: string; position: number; hash: string; text: string; input: string };
type Stored = { notice_key: string; chunk_index: number; content_hash: string; model_digest: string;
  chunk_text: string; vector: Uint8Array };

export function chunks(article: IndexedNotice): Chunk[] {
  const { key, title, source, text, attachments } = article;
  const wechat = key.startsWith("wechat/");
  const content = wechat ? title : [text, ...attachments.map(f => f.name)].filter(Boolean).join("\n") || title;
  const result: Chunk[] = [];
  for (let start = 0; start < content.length;) {
    let end = Math.min(content.length, start + chunkSize);
    if (end < content.length) {
      const boundary = content.lastIndexOf("\n", end - 1);
      if (boundary > start + chunkSize / 2) end = boundary + 1;
      if (/[\uD800-\uDBFF]/.test(content[end - 1])) end--;
    }
    const part = content.slice(start, end).trim();
    const input = wechat ? title : `${sources[source].label} · ${title}\n${part}`;
    const hash = createHash("sha256").update(`${format}\0${key}\0${result.length}\0`).update(input).digest("hex");
    result.push({ key, position: result.length, hash, text: part, input });
    if (end === content.length) break;
    start = end - overlap;
    if (/[\uDC00-\uDFFF]/.test(content[start])) start--;
  }
  return result;
}

export class VectorStore {
  private db: DatabaseSync;

  constructor(directory: string, readOnly = false) {
    this.db = new DatabaseSync(join(directory, "notice-vectors.sqlite"), { readOnly });
    if (!readOnly) this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS chunks (
        notice_key TEXT NOT NULL, chunk_index INTEGER NOT NULL, content_hash TEXT NOT NULL,
        model_digest TEXT NOT NULL, chunk_text TEXT NOT NULL, vector BLOB NOT NULL,
        PRIMARY KEY (notice_key, chunk_index)
      );
    `);
  }

  close() { this.db.close(); }

  async sync(index: Catalog, client: Embedder, signal = new AbortController().signal) {
    signal.throwIfAborted();
    const all = index.vectorDocuments().flatMap(chunks);
    this.db.prepare(`DELETE FROM chunks WHERE content_hash NOT IN (SELECT value FROM json_each(?))`)
      .run(JSON.stringify(all.map(c => c.hash)));
    const digest = await client.digest(AbortSignal.any([signal, AbortSignal.timeout(3000)]));
    const old = this.db.prepare(`SELECT notice_key, chunk_index, content_hash FROM chunks
      WHERE model_digest=? AND length(vector)=?`).all(digest, dimensions * 4);
    const hashes = new Map(old.map(r => [`${r.notice_key}:${r.chunk_index}`, r.content_hash]));
    const pending = all.filter(c => hashes.get(`${c.key}:${c.position}`) !== c.hash);
    const put = this.db.prepare(`INSERT OR REPLACE INTO chunks
      (notice_key, chunk_index, content_hash, model_digest, chunk_text, vector) VALUES (?, ?, ?, ?, ?, ?)`);
    for (let offset = 0; offset < pending.length; offset += batchSize) {
      const batch = pending.slice(offset, offset + batchSize);
      const vectors = await client.embed(batch.map(c => c.input), AbortSignal.any([signal, AbortSignal.timeout(120_000)]));
      if (await client.digest(AbortSignal.any([signal, AbortSignal.timeout(3000)])) !== digest) {
        throw new EmbeddingError("model-changed");
      }
      // 每批单独提交，重启后按内容哈希从未完成的片段继续。
      this.db.exec("BEGIN IMMEDIATE");
      try {
        batch.forEach((c, i) => put.run(c.key, c.position, c.hash, digest, c.text, new Uint8Array(vectors[i].buffer)));
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    return { chunks: all.length, embedded: pending.length };
  }

  // 只在通知、切分规则和模型摘要均一致时使用整份向量索引。
  snapshot(index: Catalog, digest: string) {
    const rows = this.db.prepare("SELECT * FROM chunks WHERE model_digest=?").all(digest) as Stored[];
    const stored = new Map(rows.map(r => [`${r.notice_key}:${r.chunk_index}`, r]));
    const result = [];
    for (const article of index.vectorDocuments()) {
      for (const c of chunks(article)) {
        const row = stored.get(`${c.key}:${c.position}`);
        if (!row || row.content_hash !== c.hash || row.vector.byteLength !== dimensions * 4) return;
        result.push({ article, text: row.chunk_text, vector: new Float32Array(row.vector.slice().buffer) });
      }
    }
    return result;
  }
}

let building: Promise<void> | undefined;
async function refresh(index: Catalog) {
  const store = new VectorStore(dataDir);
  try {
    await store.sync(index, ollama());
  } finally {
    store.close();
  }
}

export function updateVectors(index: Catalog) {
  if (building) return building;
  building = refresh(index).catch(error => {
    if (!(error instanceof EmbeddingError) || error.message !== "offline") {
      console.warn("本地通知向量同步未完成", error instanceof EmbeddingError ? error.message : error.name);
    }
  }).finally(() => {
    building = undefined;
  });
  return building;
}
