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
previous=$app-previous
repo=aimmetal-tech/dlut-all-in-one
trusted_root=/etc/dlut-deploy/trusted-root.jsonl
agent_env=/etc/dlut-deploy/agent.env
database_env=/etc/dlut-deploy/database.env
env_args=()
work=
candidate=
new_image=
retired_image=
restore=false

fail() { echo "$*" >&2; exit 1; }

check_agent_env() {
  [[ -e $agent_env || -L $agent_env ]] || return 0
  [[ -f $agent_env && ! -L $agent_env && -r $agent_env && $(stat -c %u:%a "$agent_env") =~ ^0:[46]40$ ]] ||
    fail "agent.env 必须由 root 管理，权限为 0640 或 0440，且 deploy 可读"
  # 不执行文件内容，也不允许覆盖容器启动参数或从宿主环境继承变量。
  awk -F= '
    /^$/ || /^#/ { next }
    /^(LLM_(API_KEY|BASE_URL|MODEL)|EMBEDDING_API_KEY|DLUT_QQ_TOKEN|COZELOOP_(TRACING|API_TOKEN|WORKSPACE_ID|API_BASE_URL|TRACING_SAMPLING_RATE))=[^[:space:]]+$/ && !seen[$1]++ {
      keys[$1] = substr($0, length($1) + 2)
      next
    }
    { invalid = 1 }
    END { exit (invalid || !seen["LLM_API_KEY"] || !seen["LLM_BASE_URL"] ||
                (seen["COZELOOP_TRACING"] && keys["COZELOOP_TRACING"] !~ /^(true|false)$/) ||
                (keys["COZELOOP_TRACING"] == "true" && (!seen["COZELOOP_API_TOKEN"] || !seen["COZELOOP_WORKSPACE_ID"])) ||
                (seen["COZELOOP_WORKSPACE_ID"] && (keys["COZELOOP_WORKSPACE_ID"] !~ /^[1-9][0-9]*$/ || length(keys["COZELOOP_WORKSPACE_ID"]) > 19)) ||
                (seen["COZELOOP_TRACING_SAMPLING_RATE"] && keys["COZELOOP_TRACING_SAMPLING_RATE"] !~ /^(0([.][0-9]+)?|1([.]0+)?)$/) ||
                (seen["COZELOOP_API_BASE_URL"] && keys["COZELOOP_API_BASE_URL"] !~ /^https:\/\/[a-zA-Z0-9.-]+(:[0-9]+)?\/?$/) ||
                (seen["COZELOOP_API_TOKEN"] && (keys["COZELOOP_API_TOKEN"] == keys["LLM_API_KEY"] ||
                  keys["COZELOOP_API_TOKEN"] == keys["EMBEDDING_API_KEY"] || keys["COZELOOP_API_TOKEN"] == keys["DLUT_QQ_TOKEN"])) ||
                (seen["DLUT_QQ_TOKEN"] && (keys["DLUT_QQ_TOKEN"] == keys["LLM_API_KEY"] ||
                  keys["DLUT_QQ_TOKEN"] == keys["EMBEDDING_API_KEY"])) ||
                (seen["EMBEDDING_API_KEY"] && keys["EMBEDDING_API_KEY"] == keys["LLM_API_KEY"])) }
  ' "$agent_env" || fail "请按部署说明检查 agent.env 的字段、独立密钥、CozeLoop 开关、空间 ID、地址及采样率，每项一行且不得重复"
  env_args+=(--env-file "$agent_env")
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
  local tool platform security
  for tool in docker gh systemctl loginctl flock ss curl timeout; do
    command -v "$tool" >/dev/null || fail "缺少依赖 $tool"
  done
  [[ $(loginctl show-user deploy -p Linger --value) == yes ]] || fail "deploy 未启用 linger"
  systemctl --user is-enabled --quiet docker.service || fail "用户级 Docker 未开启自启动"
  systemctl --user is-active --quiet docker.service || fail "用户级 Docker 未运行"
  security=$(docker info --format '{{json .SecurityOptions}}')
  [[ $security == *'"name=rootless"'* ]] || fail "目标 Docker 未启用 Rootless 模式"
  platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')
  case "$platform" in
    linux/amd64|linux/arm64) ;;
    *) fail "不支持的服务器架构" ;;
  esac
  docker network inspect "${app}_default" >/dev/null || fail "请先启动 PostgreSQL 容器"
  local containers name owner listeners
  containers=$(docker container ls --all --format '{{.Names}}')
  for name in "$app" "$previous"; do
    if grep -Fxq "$name" <<<"$containers"; then
      owner=$(docker container inspect -f '{{index .Config.Labels "dlut.service"}}' "$name")
      [[ $owner == "$app" ]] || fail "$name 已被其他服务占用"
    fi
  done
  listeners=$(ss -H -lnt 'sport = :3000')
  if [[ -n $listeners ]] && ! grep -Fxq "$app" <<<"$containers"; then
    fail "端口 3000 已被其他服务占用"
  fi
  printf '%s\n' "$platform"
}

remove_unused_tag() {
  local tag=$1 used
  [[ $tag =~ ^dlut-devzone-aio:[0-9a-f]{40}$ ]] || return 0
  used=$(docker container ls --all --format '{{.Image}}') || return 0
  if ! grep -Fxq "$tag" <<<"$used"; then
    docker image rm "$tag" >/dev/null || echo "未能清理旧镜像 $tag" >&2
  fi
}

cleanup() {
  local status=$?
  trap - EXIT HUP INT TERM
  set +e
  if [[ -n $candidate ]]; then
    docker rm -f "$candidate" >/dev/null || echo "新容器清理失败" >&2
  fi
  if [[ $restore == true ]]; then
    if docker rename "$previous" "$app" && docker start "$app" >/dev/null && healthy; then
      echo "已恢复上一版本" >&2
    else
      echo "回滚失败，需管理员检查容器状态" >&2
    fi
  fi
  remove_unused_tag "$new_image"
  remove_unused_tag "$retired_image"
  if [[ -n $work ]]; then rm -rf -- "$work"; fi
  exit "$status"
}

receive_release() {
  local length
  # 只读定长证明和镜像流，不解包 SSH 发送方提供的文件路径。
  IFS= read -r -t 15 -n 9 length || fail "缺少证明长度"
  [[ $length =~ ^[1-9][0-9]{0,6}$ && $length -le 4194304 ]] || fail "证明长度无效"
  timeout 45 head -c "$length" > "$work/bundle.jsonl"
  [[ $(stat -c %s "$work/bundle.jsonl") == "$length" ]] || fail "证明不完整"
  timeout 600 head -c 1073741825 > "$work/image.tar.gz"
  [[ -s $work/image.tar.gz && $(stat -c %s "$work/image.tar.gz") -le 1073741824 ]] || fail "镜像长度无效"
}

healthy() {
  local result
  for _ in {1..30}; do
    if result=$(curl -q --noproxy '*' -fs --max-time 2 http://127.0.0.1:3000/api/health) &&
        [[ $result == '{"ok":true}' ]]; then
      return 0
    fi
    sleep 1
  done
  return 1
}

release() {
  local sha=$1 image="$app:$1" containers metadata
  receive_release
  gh attestation verify "$work/image.tar.gz" --bundle "$work/bundle.jsonl" \
    --custom-trusted-root "$trusted_root" --repo "$repo" \
    --signer-workflow "$repo/.github/workflows/deploy.yml" \
    --source-ref refs/heads/main --source-digest "$sha" \
    --predicate-type https://slsa.dev/provenance/v1 --deny-self-hosted-runners

  docker load --input "$work/image.tar.gz"
  metadata=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.source"}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{.Config.User}}' "$image")
  [[ $metadata == "https://github.com/$repo $sha node" ]] || fail "镜像来源、版本或运行用户不匹配"
  new_image=$image

  # 在切换前完成创建，任何失败都不影响原服务。
  containers=$(docker container ls --all --format '{{.Names}}')
  candidate=$(docker create --label "dlut.service=$app" --restart=unless-stopped \
    --publish 127.0.0.1:3000:3000 --user node --cap-drop=ALL \
    --security-opt=no-new-privileges --mount "type=volume,src=$app-data,dst=/home/node/.local/share/DLUT-DevZone-AIO" \
    --mount "type=volume,src=$app-files,dst=/files" --network "${app}_default" \
    --env-file "$database_env" "${env_args[@]}" "$image")
  if grep -Fxq "$app" <<<"$containers"; then
    if grep -Fxq "$previous" <<<"$containers"; then
      retired_image=$(docker container inspect -f '{{.Config.Image}}' "$previous")
      docker rm "$previous" >/dev/null
    fi
    docker rename "$app" "$previous"
    restore=true
    docker stop --time 20 "$previous" >/dev/null
  fi
  docker rename "$candidate" "$app"
  docker start "$app" >/dev/null
  healthy || fail "新版本健康检查未通过"
  restore=false
  candidate=
  new_image=
  echo "发布成功 $sha"
}

main() {
  local command=${SSH_ORIGINAL_COMMAND-} sha
  if [[ $command == check ]]; then
    preflight
    return
  fi
  [[ $command =~ ^release\ ([0-9a-f]{40})$ ]] || fail "仅允许 check 或 release <commit>"
  sha=${BASH_REMATCH[1]}
  exec 9>"$XDG_RUNTIME_DIR/dlut-deploy.lock"
  flock -n 9 || fail "已有发布正在进行"
  preflight >/dev/null
  work=$(mktemp -d /var/tmp/dlut-release.XXXXXXXX)
  trap cleanup EXIT
  trap 'exit 1' HUP INT TERM
  release "$sha"
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then main; fi
