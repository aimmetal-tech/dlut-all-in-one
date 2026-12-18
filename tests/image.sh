#!/usr/bin/env bash
# Run against private temporary volumes only. The internal network has no upstream route.
set -euo pipefail
export MSYS_NO_PATHCONV=1
image=${1:?需要指定网关镜像}
tag=${image##*:}
repo=${image%:*}
api_image=${3:-"$repo-backend:$tag"}
web_image=${4:-"$repo-frontend:$tag"}
network=$(docker network create --internal "dlut-smoke-$$")
data=$(docker volume create)
files=$(docker volume create)
db='' api='' web='' gateway='' worker=''
cleanup() {
  for id in "$gateway" "$web" "$worker" "$api" "$db"; do
    if [[ -n $id ]]; then docker rm -f "$id" >/dev/null || true; fi
  done
  docker volume rm "$data" "$files" >/dev/null
  docker network rm "$network" >/dev/null
}
trap cleanup EXIT
db=$(docker run --rm -d --network "$network" --network-alias postgres --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_PASSWORD=fixture pgvector/pgvector:pg17-bookworm)
for _ in {1..60}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; then break; fi
  sleep 1
done
url=postgresql://postgres:fixture@postgres:5432/postgres
if [[ -n ${2:-} ]]; then
  docker run --rm --network "$network" -e TEST_DATABASE_URL="$url" "$2" node scripts/test.mjs
fi
common=(--cap-drop=ALL --security-opt=no-new-privileges --network "$network")
db_args=(-e DATABASE_URL="$url")
volumes=(--mount "type=volume,src=$data,dst=/home/node/.local/share/DLUT-DevZone-AIO" --mount "type=volume,src=$files,dst=/files")
migrate() {
  docker run --rm "${common[@]}" "${db_args[@]}" "$api_image" python -m app.cli migrate
}
start_api() {
  api=$(docker run -d "${common[@]}" "${db_args[@]}" "${volumes[@]}" --network-alias dlut-api "$api_image")
}
wait_ready() {
  for _ in {1..60}; do
    if docker exec "$api" python -c 'import http.client as h
c=h.HTTPConnection("gateway",3000,timeout=3)
for path in ("/api/health","/sign-in"):
    c.request("GET",path,headers={"Host":"127.0.0.1:3000"})
    r=c.getresponse()
    assert r.status==200
    data=r.read()
    assert path!="/api/health" or data==b"{\"ok\":true}"' >/dev/null 2>&1; then return; fi
    sleep 1
  done
  docker logs --tail 10 "$api" >&2
  docker logs --tail 10 "$web" >&2
  docker logs --tail 10 "$gateway" >&2
  exit 1
}
migrate
start_api
# This job finishes without upstream calls. It must stay queued until the gateway is ready.
docker exec "$db" psql -X -U postgres -v ON_ERROR_STOP=1 \
  -c "INSERT INTO jobs(task,key,version,priority) VALUES('archive','release-gate-smoke',1,0)" >/dev/null
queued_smoke() {
  docker exec "$db" psql -X -U postgres -Atc "SELECT count(*) FROM jobs WHERE key='release-gate-smoke'"
}
worker=$(docker run -d "${common[@]}" "${db_args[@]}" --mount "type=volume,src=$files,dst=/files" \
  -e DLUT_HEARTBEAT=/tmp/dlut-worker -e DLUT_WORKER_RELEASE_GATE=/tmp/dlut-worker-enabled \
  "$api_image" python -m app.workers.runner)
web=$(docker run -d "${common[@]}" --network-alias dlut-web "$web_image")
gateway=$(docker run -d --cap-drop=ALL --security-opt=no-new-privileges --network bridge \
  --publish 127.0.0.1::3000 "$image")
docker network connect --alias gateway "$network" "$gateway"
[[ $(docker port "$gateway" 3000/tcp) =~ ^127\.0\.0\.1:[0-9]+$ ]]
wait_ready
for _ in {1..25}; do
  docker exec "$worker" test -f /tmp/dlut-worker && break
  sleep 1
done
docker exec "$worker" test -f /tmp/dlut-worker
# The scheduler must exclude another scheduler without blocking the ledger.
[[ $(docker exec "$db" psql -U postgres -Atc 'SELECT pg_try_advisory_lock(12092161,1),pg_try_advisory_xact_lock(12092161)') == 'f|t' ]]
[[ $(queued_smoke) == 1 ]]
docker exec "$worker" touch /tmp/dlut-worker-enabled
for _ in {1..25}; do
  [[ $(queued_smoke) == 0 ]] && break
  sleep 1
done
[[ $(queued_smoke) == 0 ]]
docker exec "$web" node -e 'if(process.getuid()===0 || process.env.DATABASE_URL || process.env.LLM_API_KEY)process.exit(1)'
docker exec -i "$api" python - <<'PY'
from pathlib import Path
import os, secrets, shutil, subprocess, sys
import httpx

assert os.getuid()!=0 and not Path("/var/run/docker.sock").exists()
assert not Path("/app/.env.local").exists()
assert shutil.which("node") is None
assert not Path("/app/node_modules").exists()
assert Path("app/modules/notices/captcha_model.bin.gz").is_file()
client=httpx.Client(base_url="http://gateway:3000",trust_env=False,
    headers={"Host":"127.0.0.1:3000","Origin":"http://127.0.0.1:3000"})
assert client.get("/login").status_code==307
for group in ("school/session","campus/profile","doors/devices","agent/conversations","proactive/unread","notices"):
    r=client.get("/api/v1/"+group)
    assert r.status_code==401 and r.json()["errcode"]==110001
invite=subprocess.check_output([sys.executable,"-m","app.cli","invite"]).decode().strip().splitlines()[-1]
r=client.post("/api/v1/site/registrations",json={"username":"smoke-admin","password":secrets.token_urlsafe(16),"invite":invite})
assert r.status_code==201 and r.json()["errcode"]==0
cookie=r.headers["set-cookie"].split(";")[0]
client.headers["Cookie"]=cookie
for path in ("/account","/agent","/proactive"):
    r=client.get(path)
    assert r.status_code==200 and "data-site-user" in r.text, (path,r.status_code)
    assert "绑定 QQ" not in r.text and "/proactive/bindings/qq" not in r.text
assert client.get("/api/v1/proactive/bindings/qq").status_code==404
r=client.post("/api/v1/agent/conversations/default/turns",json={"question":"test","revision":0})
assert r.status_code==503 and r.json()["errcode"]==160002
assert client.get("/api/v1/school/session").json()["data"]["stage"]=="idle"
home=Path.home()/".local/share/DLUT-DevZone-AIO"
(home/".test-cookie").write_text(cookie)
folder=home/"users"/"00000000-0000-4000-8000-000000000001"
folder.mkdir(parents=True)
(folder/"credentials.enc").write_text("fixture")
Path("/files/.probe").write_text("ok")
PY
docker rm -f "$api" >/dev/null
api=''
migrate
start_api
wait_ready
docker exec -i "$api" python - <<'PY'
from pathlib import Path
import httpx

home=Path.home()/".local/share/DLUT-DevZone-AIO"
assert not list(home.glob("users/*/credentials.enc"))
assert Path("/files/.probe").read_text()=="ok"
r=httpx.get("http://gateway:3000/api/v1/site/session",headers={"Host":"127.0.0.1:3000","Sec-Fetch-Site":"same-origin","Cookie":(home/".test-cookie").read_text()})
assert r.json()["data"]["admin"]
PY
echo "镜像组、按端口登录、服务端页面、Worker、数据卷和重建验收通过"
