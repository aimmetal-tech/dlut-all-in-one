#!/bin/bash
# 使用临时卷和随机回环端口，不接触已部署的服务及真实会话。
set -euo pipefail
image=${1:?需要指定镜像}
volume=$(docker volume create)
files=$(docker volume create)
network=$(docker network create "dlut-smoke-$$")
database=
container=
cleanup() {
  if [[ -n $container ]]; then docker rm -f "$container" >/dev/null; fi
  if [[ -n $database ]]; then docker rm -f "$database" >/dev/null; fi
  docker volume rm "$volume" "$files" >/dev/null
  docker network rm "$network" >/dev/null
}
trap cleanup EXIT
database=$(docker run -d --network "$network" --network-alias postgres --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_PASSWORD=fixture pgvector/pgvector:pg17-bookworm)
for _ in {1..60}; do
  if docker exec "$database" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  sleep 1
done
url=postgresql://postgres:fixture@postgres:5432/postgres
if [[ -n ${2:-} ]]; then
  docker run --rm --network "$network" -e TEST_DATABASE_URL="$url" "$2" node scripts/test.mjs
fi

start() {
  container=$(docker run -d --publish 127.0.0.1::3000 --cap-drop=ALL --security-opt=no-new-privileges \
    --network "$network" -e DATABASE_URL="$url" --mount "type=volume,src=$files,dst=/files" \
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
docker exec -i "$container" node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { database } from "./src/lib/database.ts";
import { extract } from "@xberg-io/xberg";
const db=database();
const row=await db.get("SELECT '[1,0]'::vector <=> '[0,1]'::vector AS distance");
assert.equal(row.distance,1);
assert.equal(typeof extract,"function");
await db.close();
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
  echo files > /files/.probe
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
docker exec "$container" sh -ec 'cd "$HOME/.local/share/DLUT-DevZone-AIO" && test "$(cat /files/.probe)" = files && test "$(cat .probe)" = ok'
echo '健康检查、静态资源、非特权运行和重建后数据卷复用均通过'
