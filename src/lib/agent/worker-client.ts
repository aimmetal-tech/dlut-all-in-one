import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { Search, NoticeHit } from "../notices/bm25.ts";
import type { NoticeIndex } from "../notices/index.ts";
import type { Embedder } from "../notices/embedding.ts";
import { dataDir } from "../site/paths.ts";
import { noticeVectors } from "./semantic.ts";
import type { Assistant } from "./assistant.ts";

type Encoded = { digest: string; vector: Float32Array };
export type Job = {
  id: number; cancelled: Int32Array; search?: Omit<Search, "scope" | "accepts">; encoded?: Encoded;
};
export type Result = {
  hits?: NoticeHit[]; path?: "hnsw" | "exact" | "fallback"; scanned?: number; changed?: number;
  fts?: NoticeIndex["searchStats"]; snapshotMs?: number;
};
type Response = { id: number; result: Result; started: number; finished: number; error?: Error; code?: string };
type Timed = Result & { queueMs: number; waitMs: number; workMs: number; receiveMs: number };

export class SearchWorker {
  readonly directory: string;
  private thread?: Worker;
  private next = 0;
  private lastFinished = 0;
  private pending = new Map<number, (response: Response) => void>();

  constructor(directory: string) { this.directory = directory; }

  private start() {
    const thread = new Worker(join(process.cwd(), "src/lib/agent/search-worker.ts"), { workerData: { directory: this.directory } });
    thread.on("message", (response: Response) => this.pending.get(response.id)?.(response));
    const fail = (error: Error) => {
      if (thread !== this.thread) return;
      this.thread = undefined;
      for (const [id, done] of this.pending) done({ id, error, result: {}, started: 0, finished: 0 });
    };
    thread.once("error", fail);
    thread.once("exit", code => fail(new Error("检索线程已退出 " + code)));
    return thread;
  }

  async close() { await this.thread?.terminate(); }

  async run(input?: Search, encoded?: Encoded, signal?: AbortSignal): Promise<Timed> {
    signal?.throwIfAborted();
    const sent = performance.now();
    const thread = this.thread ??= this.start();
    const id = ++this.next;
    const cancelled = new Int32Array(new SharedArrayBuffer(4));
    const search = input && { ...input, scope: undefined, accepts: undefined };
    const { promise, resolve, reject } = Promise.withResolvers<Timed>();
    const abort = () => {
      Atomics.store(cancelled, 0, 1);
      reject(signal!.reason);
    };
    this.pending.set(id, ({ result, started, finished, error, code }) => {
      if (error) reject(code ? Object.assign(error, { code }) : error);
      else {
        const queueMs = Math.max(0, this.lastFinished - sent);
        this.lastFinished = finished;
        resolve({ ...result, queueMs, waitMs: started - sent, workMs: finished - started, receiveMs: performance.now() - finished });
      }
    });
    signal?.addEventListener("abort", abort, { once: true });
    thread.ref();
    try {
      thread.postMessage({ id, cancelled, search, encoded } satisfies Job);
      return await promise;
    } finally {
      signal?.removeEventListener("abort", abort);
      this.pending.delete(id);
      if (!this.pending.size) thread.unref();
    }
  }
}

const local = globalThis as typeof globalThis & { dlutSearchWorker?: SearchWorker };
export function searchWorker() {
  return local.dlutSearchWorker ??= new SearchWorker(dataDir);
}

export function workerRetrieval(index: NoticeIndex, client?: Embedder,
  worker = searchWorker()): Pick<Assistant, "index" | "vectors"> {
  return {
    index: {
      read: key => index.read(key), status: () => index.status(), hasContent: () => index.hasContent(),
      async search(input, signal) { return (await worker.run(input, undefined, signal)).hits!; },
    },
    vectors: client && {
      ...noticeVectors(index, client, worker.directory),
      async rank(digest, vector, input, signal) {
        return (await worker.run(input, { digest, vector }, signal)).hits;
      },
    },
  };
}
