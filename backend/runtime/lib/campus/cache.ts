import type { SchoolConnection } from "./connection.ts";

type Bucket<T> = {
  values: Map<string, { data: T; expires: number }>;
  pending: Map<string, Promise<T>>;
};

// 每个业务连接独享缓存。只保留解析成功的结果，按最近访问顺序淘汰。
export function cachedRead<T>(
  ttlMs: number,
  limit: number,
  load: (client: SchoolConnection, path: string) => Promise<T>,
) {
  const buckets = new WeakMap<SchoolConnection, Bucket<T>>();
  function read(client: SchoolConnection, path: string, refresh = false): Promise<T> {
    let bucket = buckets.get(client);
    if (!bucket) {
      bucket = { values: new Map(), pending: new Map() };
      buckets.set(client, bucket);
    }
    const { values, pending } = bucket;
    const active = pending.get(path);
    if (active) return active;
    const hit = values.get(path);
    if (hit) {
      values.delete(path);
      if (!refresh && hit.expires > Date.now()) {
        values.set(path, hit);
        return Promise.resolve(hit.data);
      }
    }

    const request = load(client, path).then(data => {
      if (values.size >= limit) values.delete(values.keys().next().value!);
      values.set(path, { data, expires: Date.now() + ttlMs });
      return data;
    }).finally(() => pending.delete(path));
    pending.set(path, request);
    return request;
  }

  read.peek = (client: SchoolConnection, path: string) => {
    const hit = buckets.get(client)?.values.get(path);
    return hit && hit.expires > Date.now() ? hit.data : undefined;
  };
  return read;
}
