import { createHash } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bgeM3, dimensions, embeddingModel, EmbeddingError, type Embedder } from "./embedding.ts";
import { sourceLabel } from "./feed.ts";
import type { IndexedNotice, NoticeIndex } from "./index.ts";

export const vectorFile = "notice-vectors-bge-m3.sqlite";
const chunkSize = 500, overlap = 60, batchSize = 8;
const format = [embeddingModel, dimensions, chunkSize, overlap, "notice-v1"].join(":");
type Catalog = Pick<NoticeIndex, "vectorDocuments" | "revision" | "vectorChanges">;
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
    const input = wechat ? title : `${sourceLabel(source)} · ${title}\n${part}`;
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
  private complete?: { index: Catalog; digest: string; notices: number; vectors: number; count: number };

  constructor(directory: string, readOnly = false) {
    this.db = new DatabaseSync(join(directory, vectorFile), { readOnly });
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

  close() {
    this.complete = undefined;
    this.db.close();
  }

  dataVersion() {
    return Number(this.db.prepare("PRAGMA data_version").get()!.data_version);
  }

  async sync(index: Catalog, client: Embedder, signal = new AbortController().signal) {
    signal.throwIfAborted();
    const digest = client.version;
    const notices = index.revision("vectors"), vectors = this.dataVersion();
    const prev = this.complete;
    let keys: string[] | undefined;
    if (prev?.index === index && prev.digest === digest && prev.vectors === vectors) {
      if (prev.notices === notices) return { chunks: prev.count, embedded: 0 };
      keys = index.vectorChanges(prev.notices);
    }
    // 中途失败、重启或其他连接修改向量库后，下一轮完整核对已提交的批次。
    this.complete = undefined;
    const all = index.vectorDocuments(keys).flatMap(chunks);
    const scope = keys ? "notice_key IN (SELECT value FROM json_each(?)) AND " : "";
    const args = keys ? [JSON.stringify(keys)] : [];
    const old = this.db.prepare(`SELECT notice_key, chunk_index, content_hash FROM chunks
      WHERE ${scope}model_digest=? AND length(vector)=?`).all(...args, digest, dimensions * 4);
    this.db.prepare(`DELETE FROM chunks WHERE ${scope}content_hash NOT IN (SELECT value FROM json_each(?))`)
      .run(...args, JSON.stringify(all.map(c => c.hash)));
    const hashes = new Map(old.map(r => [`${r.notice_key}:${r.chunk_index}`, r.content_hash]));
    const pending = all.filter(c => hashes.get(`${c.key}:${c.position}`) !== c.hash);
    const put = this.db.prepare(`INSERT OR REPLACE INTO chunks
      (notice_key, chunk_index, content_hash, model_digest, chunk_text, vector) VALUES (?, ?, ?, ?, ?, ?)`);
    for (let offset = 0; offset < pending.length; offset += batchSize) {
      const batch = pending.slice(offset, offset + batchSize);
      const encoded = await client.embed(batch.map(c => c.input), AbortSignal.any([signal, AbortSignal.timeout(120_000)]));
      signal.throwIfAborted();
      if (notices !== index.revision("vectors")) throw new EmbeddingError("catalog-changed");
      // 每批单独提交，重启后按内容哈希从未完成的片段继续。
      this.db.exec("BEGIN IMMEDIATE");
      try {
        batch.forEach((c, i) => put.run(c.key, c.position, c.hash, digest, c.text, new Uint8Array(encoded[i].buffer)));
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    const count = keys ? prev!.count - old.length + all.length : all.length;
    if (notices === index.revision("vectors") && vectors === this.dataVersion()) {
      this.complete = { index, notices, vectors, digest, count };
    }
    return { chunks: count, embedded: pending.length };
  }

  // 只在通知、切分规则和模型版本均一致时使用整份向量索引。
  snapshot(index: Catalog, digest: string) {
    // 先按通知顺序确定位置。逐行复制 BLOB，避免整库二进制副本与新快照同时驻留。
    const offsets = new Map<string, number>();
    const expected: { article: IndexedNotice; hash: string; text: string }[] = [];
    for (const article of index.vectorDocuments()) {
      offsets.set(article.key, expected.length);
      for (const c of chunks(article)) {
        expected.push({ article, hash: c.hash, text: c.text });
      }
    }
    const values = new Float32Array(expected.length * dimensions);
    const bytes = new Uint8Array(values.buffer);
    const stride = dimensions * Float32Array.BYTES_PER_ELEMENT;
    let remaining = expected.length;
    const rows = this.db.prepare("SELECT * FROM chunks WHERE model_digest=?").iterate(digest);
    for (const row of rows as Iterable<Stored>) {
      const start = offsets.get(row.notice_key);
      if (start === undefined) continue;
      const i = start + row.chunk_index;
      const chunk = expected[i];
      if (!chunk || chunk.article.key !== row.notice_key) continue;
      if (row.content_hash !== chunk.hash || row.chunk_text !== chunk.text || row.vector.byteLength !== stride) return;
      bytes.set(row.vector, i * stride);
      remaining--;
    }
    if (remaining) return;
    return expected.map(({ article, text }, i) => ({
      article, text, vector: values.subarray(i * dimensions, (i + 1) * dimensions),
    }));
  }
}

let building: Promise<void> | undefined;
let queued: NoticeIndex | undefined;
async function refresh(index: NoticeIndex) {
  const client = bgeM3();
  if (!client) return;
  await index.syncVectors(client);
}

export function updateVectors(index: NoticeIndex) {
  queued = index;
  building ??= (async () => {
    while (queued) {
      const next = queued;
      queued = undefined;
      try {
        await refresh(next);
      } catch (error) {
        console.warn("BGE-M3 通知向量同步未完成", error instanceof EmbeddingError ? error.message
          : error instanceof Error ? error.name : typeof error);
      }
    }
    building = undefined;
  })();
  return building;
}
