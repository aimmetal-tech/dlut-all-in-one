#!/bin/bash -p
# 由 sshd ForceCommand 以 deploy 身份执行。本文件由管理员安装，工作流不能覆盖。
set -euo pipefail
umask 077
export LC_ALL=C PATH=/usr/local/bin:/usr/bin:/bin
unset DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH DOCKER_API_VERSION
XDG_RUNTIME_DIR="/run/user/$(id -u)"
export XDG_RUNTIME_DIR
export DOCKER_HOST="unix://$XDG_RUNTIME_DIR/docker.sock"

app=dlut-devzone-aio
declare -gA ids=() saved=()
declare -gA release_images=()
service_names=("$app-api" "$app-worker" "$app-web" "$app")
repo=aimmetal-tech/dlut-all-in-one
trusted_root=/etc/dlut-deploy/trusted-root.jsonl
agent_env=/etc/dlut-deploy/agent.env
database_env=/etc/dlut-deploy/database.env
acr_image_file=/etc/dlut-deploy/acr-image
worker_limits_file=/etc/dlut-deploy/worker-limits
acr_image=
target_platform=
env_args=()
worker_limits=()
work=
new_images=()
retired=()

fail() { echo "$*" >&2; exit 1; }

check_agent_env() {
  [[ -e $agent_env || -L $agent_env ]] || return 0
  [[ -f $agent_env && ! -L $agent_env && -r $agent_env && $(stat -c %u:%a "$agent_env") =~ ^0:[46]40$ ]] ||
    fail "agent.env 必须由 root 管理，权限为 0640 或 0440，且 deploy 可读"
  # 不执行文件内容，也不允许覆盖容器启动参数或从宿主环境继承变量。
  awk -F= '
    /^$/ || /^#/ { next }
    /^(LLM_(API_KEY|BASE_URL|MODEL|ROUTER_MODEL|NATIVE_CITATIONS)|NOTICE_(MODEL_PROVIDER|RERANK)|OLLAMA_BASE_URL|EMBEDDING_API_KEY|COZELOOP_(TRACING|CAPTURE_CONTENT|API_TOKEN|WORKSPACE_ID|API_BASE_URL|TRACING_SAMPLING_RATE|PROJECT|ENVIRONMENT))=[^[:space:]]+$/ && !seen[$1]++ {
      keys[$1] = substr($0, length($1) + 2)
      next
    }
    { invalid = 1 }
    function invalid_label(key, value) {
      if (!seen[key]) return 0
      value=keys[key]
      return (length(value)>64 || value !~ /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/ ||
              value==keys["COZELOOP_API_TOKEN"] || value==keys["LLM_API_KEY"] ||
              value==keys["EMBEDDING_API_KEY"])
    }
    END { exit (invalid_label("COZELOOP_PROJECT") || invalid_label("COZELOOP_ENVIRONMENT") || invalid || !seen["LLM_API_KEY"] || !seen["LLM_BASE_URL"] ||
                (seen["NOTICE_RERANK"] && keys["NOTICE_RERANK"] !~ /^(true|false)$/) ||
                (seen["NOTICE_MODEL_PROVIDER"] && keys["NOTICE_MODEL_PROVIDER"] !~ /^(ollama|siliconflow)$/) ||
                (seen["OLLAMA_BASE_URL"] && keys["OLLAMA_BASE_URL"] !~ /^https?:\/\/[a-zA-Z0-9.-]+(:[0-9]+)?\/?$/) ||
                (seen["LLM_NATIVE_CITATIONS"] && keys["LLM_NATIVE_CITATIONS"] !~ /^(true|false)$/) ||
                (seen["COZELOOP_TRACING"] && keys["COZELOOP_TRACING"] !~ /^(true|false)$/) ||
                (seen["COZELOOP_CAPTURE_CONTENT"] && keys["COZELOOP_CAPTURE_CONTENT"] !~ /^(true|false)$/) ||
                (keys["COZELOOP_TRACING"] == "true" && (!seen["COZELOOP_API_TOKEN"] || !seen["COZELOOP_WORKSPACE_ID"])) ||
                (seen["COZELOOP_WORKSPACE_ID"] && (keys["COZELOOP_WORKSPACE_ID"] !~ /^[1-9][0-9]*$/ || length(keys["COZELOOP_WORKSPACE_ID"]) > 19)) ||
                (seen["COZELOOP_TRACING_SAMPLING_RATE"] && keys["COZELOOP_TRACING_SAMPLING_RATE"] !~ /^(0([.][0-9]+)?|1([.]0+)?)$/) ||
                (seen["COZELOOP_API_BASE_URL"] && keys["COZELOOP_API_BASE_URL"] !~ /^https:\/\/[a-zA-Z0-9.-]+(:[0-9]+)?\/?$/) ||
                (seen["COZELOOP_API_TOKEN"] && (keys["COZELOOP_API_TOKEN"] == keys["LLM_API_KEY"] ||
                  keys["COZELOOP_API_TOKEN"] == keys["EMBEDDING_API_KEY"])) ||
                (seen["EMBEDDING_API_KEY"] && keys["EMBEDDING_API_KEY"] == keys["LLM_API_KEY"])) }
  ' "$agent_env" || fail "请按部署说明检查 agent.env 的字段、独立密钥、CozeLoop 开关、项目、环境、空间 ID、地址及采样率，每项一行且不得重复"
  env_args+=(--env-file "$agent_env")
}

check_acr_image() {
  [[ -f $acr_image_file && ! -L $acr_image_file && -r $acr_image_file &&
     $(stat -c %u:%a "$acr_image_file") =~ ^0:[46]40$ ]] ||
    fail "需要管理员配置 acr-image，权限为 0640 或 0440"
  local -a lines
  mapfile -t lines < "$acr_image_file"
  [[ ${#lines[@]} == 1 && ${lines[0]} =~ ^[a-z0-9][a-z0-9.-]*/[a-z0-9][a-z0-9_.-]*/[a-z0-9][a-z0-9_.-]*$ ]] ||
    fail "acr-image 只能有一行 ACR 域名/命名空间/仓库"
  acr_image=${lines[0]}
  [[ ${acr_image%%/*} == *.aliyuncs.com ]] || fail "拉取端点必须使用 ACR 官方域名"
}

check_worker_limits() {
  worker_limits=()
  [[ -e $worker_limits_file || -L $worker_limits_file ]] || return 0
  [[ -f $worker_limits_file && ! -L $worker_limits_file && -r $worker_limits_file &&
     $(stat -c %u:%a "$worker_limits_file") =~ ^0:[46]40$ ]] ||
    fail "worker-limits 必须由 root 管理，权限为 0640 或 0440，且 deploy 可读"
  local -a lines
  local pattern='^([0-9]{1,4}([.][0-9]{1,3})?) ([1-9][0-9]{2,5})$'
  mapfile -t lines < "$worker_limits_file"
  [[ ${#lines[@]} == 1 && ${lines[0]} =~ $pattern ]] || fail "worker-limits 格式为 CPU 核数和内存 MiB，例如 0.50 320"
  local cpus=${BASH_REMATCH[1]} memory=${BASH_REMATCH[3]}
  [[ $cpus =~ [1-9] ]] || fail "Worker CPU 核数必须大于零"
  worker_limits=(--cpus "$cpus" --memory "${memory}m" --memory-swap "${memory}m")
}

preflight() {
  [[ $(id -un) == deploy && $EUID != 0 ]] || fail "必须以 deploy 身份运行"
  [[ ! -w /var/run/docker.sock ]] || fail "deploy 可以操作系统 Docker，拒绝继续"
  [[ -S $XDG_RUNTIME_DIR/docker.sock && -O $XDG_RUNTIME_DIR/docker.sock ]] || fail "未找到本人的 Rootless Docker 套接字"
  [[ -s $trusted_root && ! -w $trusted_root ]] || fail "缺少管理员维护的可信根"
  [[ -f $database_env && ! -L $database_env && -r $database_env && $(stat -c %u:%a "$database_env") =~ ^0:[46]40$ ]] ||
    fail "需要管理员配置 database.env，权限为 0640 或 0440"
  awk '/^DATABASE_URL=postgresql:\/\/[^[:space:]]+$/ {n++; next} {bad=1} END {exit (n!=1 || bad)}' "$database_env" ||
    fail "database.env 只能有一行 DATABASE_URL"
  check_agent_env
  check_acr_image
  check_worker_limits
  local tool security
  for tool in docker gh systemctl loginctl flock ss curl timeout; do
    command -v "$tool" >/dev/null || fail "缺少依赖 $tool"
  done
  [[ $(loginctl show-user deploy -p Linger --value) == yes ]] || fail "deploy 未启用 linger"
  systemctl --user is-enabled --quiet docker.service || fail "用户级 Docker 未开启自启动"
  systemctl --user is-active --quiet docker.service || fail "用户级 Docker 未运行"
  security=$(docker info --format '{{json .SecurityOptions}}')
  [[ $security == *'"name=rootless"'* ]] || fail "目标 Docker 未启用 Rootless 模式"
  target_platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')
  case "$target_platform" in
    linux/amd64|linux/arm64) ;;
    *) fail "不支持的服务器架构" ;;
  esac
  docker network inspect "${app}_default" >/dev/null || fail "请先启动 PostgreSQL 容器"
  local containers name owner listeners
  containers=$(docker container ls --all --format '{{.Names}}')
  for name in "${service_names[@]}" "${service_names[@]/%/-previous}"; do
    if grep -Fxq "$name" <<<"$containers"; then
      owner=$(docker container inspect -f '{{index .Config.Labels "dlut.service"}}' "$name")
      [[ $owner == "$app" ]] || fail "$name 已被其他服务占用"
    fi
  done
  listeners=$(ss -H -lnt 'sport = :3000')
  if [[ -n $listeners ]] && ! grep -Fxq "$app" <<<"$containers"; then
    fail "端口 3000 已被其他服务占用"
  fi
  printf '%s\n' "$target_platform"
}

remove_unused_image() {
  local image=$1 used
  if [[ ! $image =~ ^dlut-devzone-aio(-frontend|-backend)?:[0-9a-f]{40}$ ]]; then
    [[ -n $acr_image && $image == "$acr_image"@* && ${image##*@} =~ ^sha256:[0-9a-f]{64}$ ]] || return 0
  fi
  used=$(docker container ls --all --format '{{.Image}}') || return 0
  if ! grep -Fxq "$image" <<<"$used"; then
    docker image rm "$image" >/dev/null || echo "未能清理旧镜像 $image" >&2
  fi
}

cleanup() {
  local status=$? name tag rollback=0
  trap - EXIT HUP INT TERM
  set +e
  for name in "${service_names[@]}"; do
    if [[ -n ${ids[$name]:-} ]]; then
      docker rm -f "${ids[$name]}" >/dev/null || echo "新容器清理失败 $name" >&2
    fi
  done
  for name in "${service_names[@]}"; do
    if [[ -n ${saved[$name]:-} ]]; then
      rollback=1
      docker rename "$name-previous" "$name" && docker start "$name" >/dev/null || echo "容器回退失败 $name" >&2
    fi
  done
  ids=()
  if (( rollback )); then
    if wait_ready "$app" healthy; then echo "已恢复上一版本" >&2; else echo "回滚失败，需管理员检查" >&2; fi
  fi
  for tag in "${new_images[@]}" "${retired[@]}"; do remove_unused_image "$tag"; done
  if [[ -n $work ]]; then rm -rf -- "$work"; fi
  exit "$status"
}

receive_release() {
  local length
  # SSH 只接收证明和小型文本清单。
  IFS= read -r -t 15 -n 9 length || fail "缺少证明长度"
  [[ $length =~ ^[1-9][0-9]{0,6}$ && $length -le 4194304 ]] || fail "证明长度无效"
  timeout 45 head -c "$length" > "$work/bundle.jsonl"
  [[ $(stat -c %s "$work/bundle.jsonl") == "$length" ]] || fail "证明不完整"
  timeout 15 head -c 4097 > "$work/images.txt"
  [[ -s $work/images.txt && $(stat -c %s "$work/images.txt") -le 4096 ]] || fail "镜像清单长度无效"
}

read_manifest() {
  local sha=$1 role line digest i
  local -a lines roles=(gateway frontend backend)
  mapfile -t lines < "$work/images.txt"
  [[ ${#lines[@]} == 7 && ${lines[0]} == dlut-release-v1 && ${lines[1]} == "sha=$sha" &&
     ${lines[2]} == "repository=${acr_image#*/}" && ${lines[3]} == "platform=$target_platform" ]] ||
    fail "镜像清单的版本、仓库或架构不匹配"
  for i in "${!roles[@]}"; do
    role=${roles[i]}
    line=${lines[4+i]}
    digest=${line#"$role="}
    [[ $line == "$role="* && $digest =~ ^sha256:[0-9a-f]{64}$ ]] || fail "镜像摘要无效 $role"
    release_images[$role]="$acr_image@$digest"
  done
}

gateway_ready() {
  local result
  result=$(curl -q --noproxy '*' -fs --max-time 2 http://127.0.0.1:3000/api/health) &&
    [[ $result == '{"ok":true}' ]] &&
    curl -q --noproxy '*' -fs --max-time 3 http://127.0.0.1:3000/sign-in >/dev/null
}

worker_ready() {
  timeout --kill-after=2s 4s docker exec "$app-worker" python -c 'from pathlib import Path; import time; assert time.time()-int(Path("/tmp/dlut-worker").read_text())<125'
}

healthy() {
  gateway_ready &&
    { [[ -z ${ids[$app-worker]:-} && -z ${saved[$app-worker]:-} ]] || worker_ready; }
}

wait_ready() {
  local service=$1
  shift
  for _ in {1..45}; do
    if "$@" 2>/dev/null; then
      echo "服务已就绪 $service"
      return 0
    fi
    sleep 1
  done
  echo "就绪检查失败 $service" >&2
  timeout --kill-after=2s 4s docker inspect \
    --format '{{.Name}} state={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} restarts={{.RestartCount}}' \
    "$service" >&2 || :
  return 1
}

api_ready() {
  timeout --kill-after=2s 4s docker exec "$app-api" python -c 'from urllib.request import urlopen; assert urlopen("http://127.0.0.1:8000/api/health",timeout=2).read()==b"{\"ok\":true}"'
}

frontend_ready() {
  timeout --kill-after=2s 4s docker exec "$app-web" node -e 'fetch("http://127.0.0.1:3001/sign-in",{signal:AbortSignal.timeout(2500),redirect:"manual"}).then(r=>{if(r.status!==200)process.exit(1);return r.body.cancel()}).catch(()=>process.exit(1))'
}

start_candidate() {
  local service=$1
  docker rename "${ids[$service]}" "$service"
  docker start "$service" >/dev/null
  shift
  wait_ready "$service" "$@"
}

verify_image() {
  local image=$1 sha=$2 role=$3 user=$4 metadata
  metadata=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.source"}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{index .Config.Labels "dlut.role"}} {{.Config.User}} {{.Os}}/{{.Architecture}}' "$image")
  [[ $metadata == "https://github.com/$repo $sha $role $user $target_platform" ]] || fail "镜像来源、角色、版本、运行用户或架构不匹配"
}

prepare_images() {
  local sha=$1 role image
  receive_release
  gh attestation verify "$work/images.txt" --bundle "$work/bundle.jsonl" \
    --custom-trusted-root "$trusted_root" --repo "$repo" \
    --signer-workflow "$repo/.github/workflows/deploy.yml" \
    --source-ref refs/heads/main --source-digest "$sha" \
    --predicate-type https://slsa.dev/provenance/v1 --deny-self-hosted-runners

  read_manifest "$sha"
  # 完成所有拉取与核验后才停止旧服务。
  for role in backend frontend gateway; do
    image=${release_images[$role]}
    timeout --kill-after=10s 600s docker pull --platform "$target_platform" "$image"
    new_images+=("$image")
  done
  verify_image "${release_images[gateway]}" "$sha" gateway nginx
  verify_image "${release_images[frontend]}" "$sha" frontend node
  verify_image "${release_images[backend]}" "$sha" backend node
}

release() {
  local sha=$1 gateway=${release_images[gateway]} web=${release_images[frontend]}
  local backend=${release_images[backend]} containers name id
  local -a security=(--cap-drop=ALL --security-opt=no-new-privileges --network "${app}_default")
  local -a common=(--label "dlut.service=$app" --restart=unless-stopped "${security[@]}")
  local -a files=(--mount "type=volume,src=$app-files,dst=/files")
  containers=$(docker container ls --all --format '{{.Names}}')
  if grep -Fxq "$app-api" <<<"$containers"; then
    # Keep the live database at a revision the previous API can still use.
    docker run --rm "${security[@]}" --user node --env-file "$database_env" \
      "$backend" python -m app.cli migrate --preserve-rollback
  fi
  id=$(docker create "${common[@]}" --network-alias dlut-api --user node "${files[@]}" \
    --mount "type=volume,src=$app-data,dst=/home/node/.local/share/DLUT-DevZone-AIO" \
    --env-file "$database_env" "${env_args[@]}" "$backend")
  ids[$app-api]=$id
  id=$(docker create "${common[@]}" "${worker_limits[@]}" --user node "${files[@]}" --env-file "$database_env" \
    "${env_args[@]}" --env DLUT_HEARTBEAT=/tmp/dlut-worker \
    --env DLUT_WORKER_RELEASE_GATE=/tmp/dlut-worker-enabled "$backend" python -m app.workers.runner)
  ids[$app-worker]=$id
  id=$(docker create "${common[@]}" --network-alias dlut-web --user node "$web")
  ids[$app-web]=$id
  id=$(docker create "${common[@]}" --publish 127.0.0.1:3000:3000 --user nginx "$gateway")
  ids[$app]=$id

  # Old deployments may contain only the monolith. Stop ingress and the old scheduler first.
  for name in "$app" "$app-worker" "$app-api" "$app-web"; do
    if grep -Fxq "$name" <<<"$containers"; then
      if grep -Fxq "$name-previous" <<<"$containers"; then
        retired+=("$(docker container inspect -f '{{.Config.Image}}' "$name-previous")")
        docker rm "$name-previous" >/dev/null
      fi
      docker rename "$name" "$name-previous"
      saved[$name]=yes
      docker stop --time 20 "$name-previous" >/dev/null
    fi
  done
  if [[ -z ${saved[$app-api]:-} ]]; then
    docker run --rm "${security[@]}" --user node --env-file "$database_env" "$backend" python -m app.cli migrate
  fi
  if [[ -n ${saved[$app]:-} && -z ${saved[$app-api]:-} ]]; then
    # Only a single-container predecessor may have SQLite. Keep a cold snapshot on this host.
    local snapshot="$app-pre-pg-${work##*.}"
    docker run --rm "${security[@]}" --user node --env-file "$database_env" \
      --mount "type=volume,src=$app-data,dst=/legacy,readonly" \
      --mount "type=volume,src=$snapshot,dst=/home/node/.local/share/DLUT-DevZone-AIO" \
      "$backend" python -m app.cli import-sqlite
    echo "切换前的快照卷 $snapshot"
  fi
  start_candidate "$app-api" api_ready
  start_candidate "$app-web" frontend_ready
  start_candidate "$app-worker" worker_ready
  start_candidate "$app" healthy
  timeout --kill-after=2s 4s docker exec "$app-worker" touch /tmp/dlut-worker-enabled
  ids=()
  saved=()
  new_images=()
  echo "发布成功 $sha"
}

main() {
  local command=${SSH_ORIGINAL_COMMAND-} mode sha
  if [[ $command == check ]]; then
    preflight
    return
  fi
  [[ $command =~ ^(prepare|release)\ ([0-9a-f]{40})$ ]] || fail "仅允许 check、prepare <commit> 或 release <commit>"
  mode=${BASH_REMATCH[1]}
  sha=${BASH_REMATCH[2]}
  exec 9>"$XDG_RUNTIME_DIR/dlut-deploy.lock"
  flock -n 9 || fail "已有发布正在进行"
  preflight >/dev/null
  work=$(mktemp -d /var/tmp/dlut-release.XXXXXXXX)
  trap cleanup EXIT
  trap 'exit 1' HUP INT TERM
  prepare_images "$sha"
  if [[ $mode == prepare ]]; then
    new_images=()
    echo "镜像预拉取与验签通过 $sha"
    return
  fi
  release "$sha"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main; fi
