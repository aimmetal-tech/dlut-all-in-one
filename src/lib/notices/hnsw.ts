import { createRequire } from "node:module";
import { dimensions } from "./embedding.ts";
import type { PassageIndex, Passage } from "./vectors.ts";

const loadNative = createRequire(import.meta.url);
const graphs = new WeakMap<PassageIndex, Graph | null>();

class Graph {
  private index;
  private ids = new Map<string, bigint[]>();
  private passages = new Map<bigint, Passage>();
  private next = 1n;

  constructor() {
    const { Index, MetricKind, ScalarKind } = loadNative("usearch") as typeof import("usearch");
    this.index = new Index({ dimensions, metric: MetricKind.IP, quantization: ScalarKind.F32,
      connectivity: 16, expansion_add: 128, expansion_search: 128, multi: false });
  }

  update(source: PassageIndex, keys: Iterable<string>) {
    for (const key of keys) {
      const previous = this.ids.get(key);
      if (previous) {
        this.index.remove(previous);
        for (const id of previous) this.passages.delete(id);
        this.ids.delete(key);
      }
      const rows = source.articles.get(key);
      if (rows) this.ids.set(key, rows.map(row => {
        const id = this.next++;
        this.index.add(id, row.vector, 1);
        this.passages.set(id, row);
        return id;
      }));
    }
    source.dirty.clear();
  }

  candidates(vector: Float32Array, count: number) {
    const articles = new Set<string>();
    for (const id of this.index.search(vector, count, 1).keys) {
      articles.add(this.passages.get(id)!.article.key);
    }
    return articles;
  }
}

// 图只提供候选篇目。精排重读该篇所有原始分片，保留同分时最早出现的段落。
export function candidates(source: PassageIndex, vector: Float32Array, count: number) {
  let graph = graphs.get(source);
  if (graph === null) return;
  try {
    if (!graph) {
      graph = new Graph();
      graph.update(source, source.articles.keys());
      graphs.set(source, graph);
    } else if (source.dirty.size) graph.update(source, source.dirty);
    return graph.candidates(vector, count);
  } catch (error) {
    // 原生库无法加载或图更新失败时丢弃整张图，原始向量仍可精确检索。
    graphs.set(source, null);
    console.warn("HNSW 不可用，切换到精确检索", error instanceof Error ? error.name : typeof error);
  }
}
