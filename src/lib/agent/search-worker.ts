import { parentPort, workerData } from "node:worker_threads";
import { NoticeIndex } from "../notices/index.ts";
import { updateVectors } from "../notices/vectors.ts";
import { articleFilter, ranked } from "./semantic.ts";
import { titleScope } from "./retrieval.ts";
import type { Job, Result } from "./worker-client.ts";

const port = parentPort!;
const { directory }: { directory: string } = workerData;
const index = new NoticeIndex(directory);

async function execute({ search, encoded }: Job): Promise<Result> {
  if (!search) {
    await updateVectors(index);
    return {};
  }
  const input = { ...search, scope: search.titleRules && titleScope(search.titleRules),
    accepts: search.articleRules && articleFilter(search.articleRules) };
  if (!encoded) return { hits: index.search(input), fts: index.searchStats };
  const start = performance.now();
  const data = index.vectorIndex(directory, encoded.digest);
  if (!data?.count) return {};
  const snapshotMs = performance.now() - start;
  return { changed: data.dirty.size, ...ranked(data, encoded.vector, input, index), snapshotMs };
}

port.on("message", async (job: Job) => {
  const { id, cancelled } = job;
  if (Atomics.load(cancelled, 0)) return;
  const started = performance.now();
  try {
    const result = await execute(job);
    if (!Atomics.load(cancelled, 0)) port.postMessage({ id, result, started, finished: performance.now() });
  } catch (error) {
    port.postMessage({ id, error, code: error instanceof Error && "code" in error ? error.code : undefined });
  }
});
