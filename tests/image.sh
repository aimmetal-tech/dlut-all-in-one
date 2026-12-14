#!/bin/bash
# 使用临时卷和随机回环端口，不接触已部署的服务及真实会话。
set -euo pipefail
image=${1:?需要指定镜像}
volume=$(docker volume create)
container=
cleanup() {
  if [[ -n $container ]]; then docker rm -f "$container" >/dev/null; fi
  docker volume rm "$volume" >/dev/null
}
trap cleanup EXIT

start() {
  container=$(docker run -d --publish 127.0.0.1::3000 --cap-drop=ALL --security-opt=no-new-privileges \
    --mount "type=volume,src=$volume,dst=/home/node/.local/share/DLUT-DevZone-AIO" "$image")
  local address
  address=$(docker port "$container" 3000/tcp)
  [[ $address =~ ^127\.0\.0\.1:[0-9]+$ ]]
  for _ in {1..30}; do
    if [[ $(curl -fs --noproxy '*' --max-time 2 "http://$address/api/health") == '{"ok":true}' ]]; then
      curl -fsS --noproxy '*' --max-time 5 "http://$address/campus.svg" >/dev/null
      return
    fi
    sleep 1
  done
  echo '容器健康检查失败' >&2
  exit 1
}

start
# 在最终镜像中用独立目录检验 Worker、FTS5、原生 HNSW 和离线精排。
docker exec -i "$container" node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import { NoticeIndex } from "./src/lib/notices/index.ts";
import { noticeRef } from "./src/lib/notices/feed.ts";
const dir = await mkdtemp("/tmp/retrieval-");
const index = new NoticeIndex(dir);
const docs = Array.from({ length: 520 }, (_, i) => ({
  source: "campus", title: "教学通知" + i, date: "2026-12-01", url: noticeRef("campus", String(i)).url,
}));
index.merge([{ source: "campus", notices: docs, status: "ok" }], true);
for (const [i, doc] of docs.entries()) index.save("campus/" + i, doc.title, []);
const vector = new Float32Array(1024);
vector[0] = 1;
await index.syncVectors({ version: "fixture", embed: async texts => texts.map(() => vector) });
const worker = new Worker("/app/src/lib/agent/search-worker.ts", { workerData: { directory: dir }, execArgv: [] });
try {
  for (const id of [1, 2]) {
    const response = once(worker, "message", { signal: AbortSignal.timeout(30000) });
    worker.postMessage({ id, search: { terms: ["教学"] }, cancelled: new Int32Array(new SharedArrayBuffer(4)),
      encoded: id === 2 ? { vector, digest: "fixture" } : undefined });
    const [message] = await response;
    if (message.error) throw message.error;
    assert.ok(message.result.hits.length >= 10 && message.result.hits.length <= (id === 1 ? 15 : 10));
    if (id === 2) assert.equal(message.result.path, "hnsw");
  }
} finally {
  await worker.terminate();
  index.close();
  await rm(dir, { recursive: true });
}
console.log("镜像内 Worker、FTS5 和 HNSW 检索通过");
JS
docker exec -i "$container" node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
const origin = "http://127.0.0.1:3000";
const login = await fetch(origin + "/login", { redirect: "manual" });
assert.equal(login.status, 307);
assert.equal(new URL(login.headers.get("location"), origin).pathname, "/sign-in");
for (const path of ["/api/auth", "/api/auth/captcha", "/api/campus/profile", "/api/doors", "/api/notices", "/api/network", "/api/agent/chat"]) {
  const result = await fetch(origin + path, { headers: { "Sec-Fetch-Site": "same-origin" } });
  assert.equal(result.status, 401, path);
}
function chat(cookie) {
  return fetch(origin + "/api/agent/chat", {
    method: "POST", headers: { origin, "content-type": "application/json", cookie },
    body: JSON.stringify({ question: "最近的通知", revision: 0 }),
  });
}
assert.equal((await chat("")).status, 401);
const invite = execFileSync(process.execPath, ["scripts/invite.mjs"], { encoding: "utf8" }).trim().split("\n").at(-1);
const result = await fetch(origin + "/api/site/register", {
  method: "POST", headers: { origin, "content-type": "application/json" },
  body: JSON.stringify({ username: "smoke-admin", password: randomUUID(), invite }),
});
assert.equal(result.status, 201);
const cookie = result.headers.get("set-cookie").split(";")[0];
assert.equal((await chat(cookie)).status, 503);
const history = await fetch(origin + "/api/agent/chat", { headers: { origin, cookie } });
assert.equal(history.status, 200);
assert.deepEqual(await history.json(), { revision: 0, turns: [] });
const school = await fetch(origin + "/api/auth", { headers: { origin, cookie } });
assert.equal(school.status, 200);
assert.deepEqual(await school.json(), { stage: "idle" });
// 临时测试卷模拟升级，验证保留工具箱会话并清理旧版大工凭据。
const { writeFileSync } = await import("node:fs");
writeFileSync(process.env.HOME + "/.local/share/DLUT-DevZone-AIO/.test-cookie", cookie, { mode: 0o600 });
JS
docker exec "$container" sh -ec '
  test "$(id -u)" != 0
  test -d /app/.next/static
  test ! -f /app/.env.local
  test ! -S /var/run/docker.sock
  cd "$HOME/.local/share/DLUT-DevZone-AIO"
  test ! -f session.json
  mkdir -p users/00000000-0000-4000-8000-000000000001
  echo fixture > users/00000000-0000-4000-8000-000000000001/credentials.enc
  echo ok > .probe
'
docker rm -f "$container" >/dev/null
container=
start
docker exec "$container" sh -ec 'test ! -e "$HOME/.local/share/DLUT-DevZone-AIO/users/00000000-0000-4000-8000-000000000001/credentials.enc"'
docker exec -i "$container" node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { readFileSync, unlinkSync } from "node:fs";
const file = process.env.HOME + "/.local/share/DLUT-DevZone-AIO/.test-cookie";
const cookie = readFileSync(file, "utf8");
unlinkSync(file);
const origin = "http://127.0.0.1:3000";
const result = await fetch(origin + "/api/auth", { headers: { origin, cookie } });
assert.equal(result.status, 200);
assert.deepEqual(await result.json(), { stage: "idle" });
JS
docker exec "$container" sh -ec 'cd "$HOME/.local/share/DLUT-DevZone-AIO" && test -s accounts.sqlite && test -s conversations.sqlite && test "$(cat .probe)" = ok'
echo '健康检查、静态资源、非特权运行和重建后数据卷复用均通过'
