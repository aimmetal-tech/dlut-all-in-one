#!/usr/bin/env bash
# 用临时文件模拟容器和签名，运行真实的命令分派、接收、切换及回滚代码。
set -euo pipefail
cd "$(dirname "$0")/.."
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
mkdir "$fixture/run" "$fixture/names"
first=$(printf 'a%.0s' {1..40})
second=$(printf 'b%.0s' {1..40})
third=$(printf 'c%.0s' {1..40})
expected_app=dlut-devzone-aio
repository=example-team/dlut-all-in-one
fixture_registry=acr-vpc.example.aliyuncs.com
printf '%s/%s\n' "$fixture_registry" "$repository" > "$fixture/acr-image"
chmod 640 "$fixture/acr-image"

digest() {
  local role=$1 sha=$2 padding
  case "$role" in
    gateway) padding=1 ;;
    frontend) padding=2 ;;
    backend) padding=3 ;;
    *) return 1 ;;
  esac
  printf 'sha256:%s%023d%s' "$padding" 0 "$sha"
}

reference() {
  printf '%s/%s@%s' "$fixture_registry" "$repository" "$(digest "$1" "$2")"
}

container_image() {
  local id=$1
  case "$id" in
    *-api|*-worker) reference backend "${id%%-*}" ;;
    *-web) reference frontend "${id%%-*}" ;;
    *) reference gateway "$id" ;;
  esac
}

fail() {
  printf '测试失败：%s\n' "$*" >&2
  cat "$fixture/log" "$fixture/out" >&2
  exit 1
}

packet() {
  local sha=$1 role
  {
    printf '%s\n' dlut-release-v1 "sha=$sha" "repository=${signed_repository:-$repository}" \
      "platform=${signed_platform:-linux/amd64}"
    for role in gateway frontend backend; do
      printf '%s=%s\n' "$role" "$(digest "$role" "$sha")"
    done
  } > "$fixture/images.txt"
  sha256sum < "$fixture/images.txt" > "$fixture/bundle"
  {
    wc -c < "$fixture/bundle"
    cat "$fixture/bundle" "$fixture/images.txt"
  } > "$fixture/packet"
}

# 模拟验证器只校验参数和测试载荷摘要，不替代真实的 GitHub 签名验证。
gh() {
  echo verify >> "$fixture/log"
  local args=" $* " source=aimmetal-tech/dlut-all-in-one
  [[ $1 == attestation && $2 == verify && $4 == --bundle ]] || return 1
  [[ $args == *" --repo $source "* &&
     $args == *" --signer-workflow $source/.github/workflows/deploy.yml "* &&
     $args == *" --source-ref refs/heads/main "* &&
     $args == *" --source-digest ${SSH_ORIGINAL_COMMAND##* } "* &&
     $args == *" --custom-trusted-root /etc/dlut-deploy/trusted-root.jsonl "* &&
     $args == *" --predicate-type https://slsa.dev/provenance/v1 "* &&
     $args == *" --deny-self-hosted-runners "* ]] || return 1
  sha256sum < "$3" | cmp -s - "$5"
}

# The timeout mock below invokes this function directly.
# shellcheck disable=SC2032
docker() {
  printf 'docker %s\n' "$*" >> "$fixture/log"
  local last=${!#} names="$fixture/names" running="$fixture/running"
  local sha=${SSH_ORIGINAL_COMMAND##* } role
  case "$1" in
    pull)
      [[ $2 == --platform && $3 == linux/amd64 ]] || return 1
      for role in backend frontend gateway; do
        if [[ $last == "$(reference "$role" "$sha")" ]]; then [[ $role != "${unavailable_role:-}" ]]; return; fi
      done
      return 1
      ;;
    image)
      if [[ $2 == rm ]]; then return 0; fi
      [[ $2 == inspect ]] || return 1
      case "$last" in
        "$(reference gateway "$sha")") role="gateway nginx" ;;
        "$(reference frontend "$sha")") role="frontend node" ;;
        "$(reference backend "$sha")") role="backend node" ;;
        *) return 1 ;;
      esac
      echo "https://github.com/aimmetal-tech/dlut-all-in-one $sha $role linux/amd64"
      ;;
    container)
      case "$2" in
        ls)
          if [[ $last == '{{.Image}}' ]]; then
            local file
            for file in "$names"/*; do
              if [[ -f $file ]]; then container_image "$(<"$file")"; printf '\n'; fi
            done
          else
            ls -1 "$names"
          fi
          ;;
        inspect) container_image "$(<"$names/$last")"; printf '\n' ;;
        *) return 1 ;;
      esac
      ;;
    exec)
      case "$2" in
        "$app-api"|"$app-web"|"$app-worker") [[ -e "$names/$2" ]] || return 1 ;;
        *) return 1 ;;
      esac
      [[ $2 != "$app-api" || -z ${api_unready:-} || $(<"$names/$2") != "$unhealthy-api" ]]
      ;;
    run)
      if [[ $last == import-sqlite ]]; then
        [[ ! -e $running && " $* " == *"src=$app-data,dst=/legacy,readonly "* &&
           " $* " == *"src=$app-pre-pg-"* && " $* " != *" --env-file $agent_env "* && -z ${reject_import:-} ]]
      elif [[ $last == --preserve-rollback ]]; then
        [[ -e $running && " $* " == *" python -m app.cli migrate --preserve-rollback "* && -z ${reject_migration:-} ]]
      else
        [[ ! -e $running && $last == migrate && -z ${reject_migration:-} ]]
      fi
      ;;
    create)
      [[ " $* " == *" --network ${app}_default "* && " $* " == *" --cap-drop=ALL "* &&
         " $* " == *" --security-opt=no-new-privileges "* ]] || return 1
      local alias=''
      if [[ " $* " == *" --publish 127.0.0.1:3000:3000 "* ]]; then
        [[ $last == "$(reference gateway "$sha")" && " $* " == *" --user nginx "* &&
           " $* " != *" --env-file "* ]] || return 1
      elif [[ " $* " == *" --network-alias dlut-web "* ]]; then
        [[ $last == "$(reference frontend "$sha")" && " $* " == *" --user node "* &&
           " $* " != *" --env-file "* ]] || return 1
        alias=-web
      else
        [[ " $* " != *" --publish "* && " $* " == *" --env-file $database_env "* &&
           " $* " == *" --mount type=volume,src=$app-files,dst=/files "* &&
           " $* " == *" --user node "* && " $* " == *" $(reference backend "$sha") "* ]] || return 1
        if [[ $last == app.workers.runner ]]; then
          alias=-worker
        else
          [[ " $* " == *" --mount type=volume,src=$app-data,dst=/home/node/.local/share/DLUT-DevZone-AIO "* ]] || return 1
          alias=-api
        fi
      fi
      echo "$sha$alias" | tee "$names/$sha$alias"
      ;;
    rename)
      [[ ! -e $names/$3 ]] || return 1
      mv "$names/$2" "$names/$3"
      ;;
    stop) if [[ $last == "$app-previous" ]]; then cmp -s "$names/$last" "$running" && rm "$running"; fi ;;
    start) if [[ $last == "$app" ]]; then [[ ! -e $running ]] && cp "$names/$last" "$running"; fi ;;
    rm)
      if [[ $2 == -f ]]; then
        # 按容器 ID 清理已改名的失败候选。
        local target
        target=$(grep -lFx "$last" "$names"/*) || return 1
        if cmp -s "$target" "$running"; then rm "$running"; fi
        rm "$target"
      else
        rm "$names/$last"
      fi
      ;;
    *) return 1 ;;
  esac
}

sleep() { :; }
timeout() {
  if [[ $1 == --kill-after=* && $3 == docker ]]; then
    shift 2
    "$@"
  else
    command timeout "$@"
  fi
}
curl() {
  if [[ ${!#} == http://127.0.0.1:3000/sign-in ]]; then return 0; fi
  [[ ${!#} == http://127.0.0.1:3000/api/health && $(<"$fixture/running") != "$unhealthy" ]] || return 1
  echo '{"ok":true}'
}

# 不把 main 放在 if/! 条件中，避免 Bash 隐式禁用脚本内部的 errexit。
invoke() {
  local expect=$1 requested=$2 unhealthy=${3:-} rc
  : > "$fixture/log"
  set +e
  (
    set -e
    source scripts/deploy.sh
    export XDG_RUNTIME_DIR="$fixture/run" SSH_ORIGINAL_COMMAND="$requested"
    agent_env="$fixture/agent.env"
    database_env="$fixture/database.env"
    acr_image_file="$fixture/acr-image"
    worker_limits_file="$fixture/worker-limits"
    # 临时文件由测试用户创建，只模拟所有者，权限仍取自文件。
    stat() {
      if [[ $2 == %u:%a && $3 == "$agent_env" ]]; then
        command stat -c "${agent_owner:-0}:%a" "$3"
      elif [[ $2 == %u:%a && ( $3 == "$acr_image_file" || $3 == "$worker_limits_file" ) ]]; then
        command stat -c '0:%a' "$3"
      else
        command stat "$@"
      fi
    }
    preflight() {
      check_agent_env
      check_acr_image
      check_worker_limits
      target_platform=linux/amd64
      printf '%s\n' "$target_platform"
    }
    main
  ) < "$fixture/packet" > "$fixture/out" 2>&1
  rc=$?
  set -e
  if [[ $expect == ok && $rc != 0 || $expect == reject && $rc == 0 ]]; then
    fail "命令 $requested 预期 $expect，实际退出码 $rc"
  fi
}

packet "$first"
(
  publish=$PWD/scripts/publish-acr.sh
  cd "$fixture"
  export ACR_IMAGE="acr-public.example.aliyuncs.com/$repository"
  export ACR_USERNAME=mock-ci-user ACR_PASSWORD=mock-ci-password
  # The publisher invokes this mock in its Bash process.
  # shellcheck disable=SC2329
  docker() {
    case "$1" in
      version) echo linux/amd64 ;;
      login)
        read -r password
        [[ $password == mock-ci-password && $2 == acr-public.example.aliyuncs.com &&
           $3 == --username && $4 == mock-ci-user && $5 == --password-stdin ]]
        ;;
      tag) [[ $2 == dlut-devzone-aio*":$GITHUB_SHA" && $3 == "$ACR_IMAGE:"*"$GITHUB_SHA" ]] ;;
      push)
        local tag=${2##*:} role=${2##*:}
        role=${role%%-*}
        [[ $2 == "$ACR_IMAGE:$role-$GITHUB_SHA" && ! -v ACR_USERNAME && ! -v ACR_PASSWORD ]] || return 1
        printf '%s: digest: %s size: 812\n' "$tag" "$(digest "$role" "$GITHUB_SHA")"
        ;;
      *) return 1 ;;
    esac
  }
  export -f docker digest
  cp images.txt expected.text
  GITHUB_SHA="$first" bash "$publish" >/dev/null
  cmp -s images.txt expected.text
)
# 用真实发送脚本接入模拟 SSH，确保客户端和服务端对输入帧的约定一致。
mkdir "$fixture/bin" "$fixture/release"
cat > "$fixture/bin/ssh" <<'MOCK'
#!/bin/bash
set -eu
[[ " $* " == *" StrictHostKeyChecking=yes "* && " $* " == *" deploy@localhost "* ]]
[[ ! -v PRIVATE_KEY && ! -v SSH_KNOWN_HOSTS ]]
case "${!#}" in
  check) echo linux/arm64 ;;
  "prepare $GITHUB_SHA"|"release $GITHUB_SHA") cat ;;
  *) exit 1 ;;
esac
MOCK
chmod +x "$fixture/bin/ssh"
cp "$fixture/bundle" "$fixture/release/bundle.jsonl"
cp "$fixture/images.txt" "$fixture/release/images.txt"
(
  sender=$PWD/scripts/dispatch-deploy.sh
  cd "$fixture"
  PATH="$fixture/bin:/usr/bin:/bin"
  export GITHUB_OUTPUT="$fixture/outputs" GITHUB_SHA="$first"
  export SERVER_PORT=22 SERVER_HOST=localhost PRIVATE_KEY=test SSH_KNOWN_HOSTS=test
  bash "$sender" check
  grep -Fxq 'runner=ubuntu-24.04-arm' "$GITHUB_OUTPUT"
  bash "$sender" release > "$fixture/from-client"
  cmp "$fixture/packet" "$fixture/from-client"
  bash "$sender" prepare > "$fixture/from-client"
  cmp "$fixture/packet" "$fixture/from-client"
)
invoke ok check
[[ $(<"$fixture/out") == linux/amd64 ]] || fail "架构输出错误"
printf 'https://wrong.example/%s\n' "$repository" > "$fixture/acr-image"
invoke reject check
printf '%s/%s\n' "$fixture_registry" "$repository" > "$fixture/acr-image"
printf '0 320\n' > "$fixture/worker-limits"
chmod 640 "$fixture/worker-limits"
invoke reject check
printf '0.50 320\n' > "$fixture/worker-limits"
invoke ok check
for invalid in '' 'docker ps' 'release main' "release $first extra" "release $first; true"; do
  invoke reject "$invalid"
  [[ ! -s $fixture/log ]] || fail "非法命令进入发布流程"
done

printf 'tampered' >> "$fixture/packet"
invoke reject "release $first"
[[ $(<"$fixture/log") == verify ]] || fail "验签失败后仍执行 Docker"
printf '100\ntruncated' > "$fixture/packet"
invoke reject "release $first"
[[ ! -s $fixture/log ]] || fail "截断的证明进入验签流程"

packet "$first"
invoke reject "release $first" "$first"
[[ ! -e $fixture/running && ! -e $fixture/names/$expected_app ]] || fail "首次发布失败后候选容器仍存在"
invoke ok "release $first"
if grep -Fq -- "--env-file $fixture/agent.env" "$fixture/log"; then fail "无模型配置时仍传入环境文件"; fi

packet "$second"
printf 'LLM_API_KEY=mock-secret\n' > "$fixture/agent.env"
chmod 640 "$fixture/agent.env"
invoke reject check
printf 'LLM_BASE_URL=https://example.invalid/v1\n' >> "$fixture/agent.env"
chmod 660 "$fixture/agent.env"
invoke reject "release $second"
chmod 640 "$fixture/agent.env"
agent_owner=1000 invoke reject check
invoke ok check
printf 'NODE_OPTIONS=unexpected\n' >> "$fixture/agent.env"
invoke reject "release $second"
[[ ! -s $fixture/log && $(<"$fixture/running") == "$first" ]] || fail "无效模型配置仍进入发布"
printf 'LLM_API_KEY=mock-secret\nLLM_BASE_URL=https://example.invalid\nLLM_MODEL=deepseek-flash\nEMBEDDING_API_KEY=mock-secret\n' > "$fixture/agent.env"
invoke reject check
printf 'LLM_API_KEY=mock-secret\nLLM_BASE_URL=https://example.invalid\nEMBEDDING_API_KEY=\n' > "$fixture/agent.env"
invoke reject check
printf 'LLM_API_KEY=mock-secret\nLLM_BASE_URL=https://example.invalid\nLLM_MODEL=deepseek-flash\nEMBEDDING_API_KEY=mock-vector-key\n' > "$fixture/agent.env"
printf 'EMBEDDING_API_KEY=another-key\n' >> "$fixture/agent.env"
invoke reject check
printf 'LLM_API_KEY=mock-secret\nLLM_BASE_URL=https://example.invalid\nDLUT_QQ_TOKEN=mock-secret\n' > "$fixture/agent.env"
invoke reject check
printf 'LLM_API_KEY=mock-secret\nLLM_BASE_URL=https://example.invalid\nLLM_MODEL=deepseek-flash\nEMBEDDING_API_KEY=mock-vector-key\n' > "$fixture/agent.env"
printf 'COZELOOP_TRACING=true\nCOZELOOP_API_TOKEN=mock-trace-key\n' >> "$fixture/agent.env"
invoke reject check
printf 'COZELOOP_WORKSPACE_ID=invalid\n' >> "$fixture/agent.env"
invoke reject check
sed -i '/^COZELOOP_\(WORKSPACE_ID\|API_TOKEN\)=/d' "$fixture/agent.env"
printf 'COZELOOP_WORKSPACE_ID=7512345678901234567\n' >> "$fixture/agent.env"
invoke reject check
for key in mock-secret mock-vector-key; do
  printf 'COZELOOP_API_TOKEN=%s\n' "$key" >> "$fixture/agent.env"
  invoke reject check
  sed -i '$d' "$fixture/agent.env"
done
printf 'COZELOOP_API_TOKEN=mock-trace-key\n' >> "$fixture/agent.env"
invoke ok check
for bad in COZELOOP_PROJECT=bad/label COZELOOP_PROJECT=mock-secret COZELOOP_ENVIRONMENT=mock-trace-key \
  COZELOOP_ENVIRONMENT=mock-vector-key COZELOOP_ENVIRONMENT=.hidden \
  COZELOOP_TRACING_SAMPLING_RATE=1.1 COZELOOP_TRACING_SAMPLING_RATE=invalid COZELOOP_TRACING=false \
  COZELOOP_CAPTURE_CONTENT=yes COZELOOP_API_BASE_URL=http://api.coze.cn COZELOOP_API_BASE_URL=https://api.coze.cn/v1 COZELOOP_UNEXPECTED=yes; do
  printf '%s\n' "$bad" >> "$fixture/agent.env"
  invoke reject check
  sed -i '$d' "$fixture/agent.env"
done
printf 'COZELOOP_PROJECT=dlut-devzone-aio\nCOZELOOP_ENVIRONMENT=production\nCOZELOOP_API_BASE_URL=https://api.coze.cn\nCOZELOOP_TRACING_SAMPLING_RATE=0.25\nCOZELOOP_CAPTURE_CONTENT=false\n' >> "$fixture/agent.env"
invoke ok "release $second"
limits=$(grep -F -- ' --cpus 0.50 --memory 320m --memory-swap 320m ' "$fixture/log")
[[ $limits == docker\ create*' python -m app.workers.runner' && $limits != *$'\n'* ]] ||
  fail "Worker 资源上限未准确应用到后台容器"
grep -Fq -- '--env DLUT_WORKER_RELEASE_GATE=/tmp/dlut-worker-enabled' "$fixture/log" || fail "后台允许在入口探活前处理任务"
gateway=$(awk -v app="$expected_app" '$0=="docker start " app {print NR}' "$fixture/log")
activation=$(awk -v app="$expected_app-worker" '$0=="docker exec " app " touch /tmp/dlut-worker-enabled" {print NR}' "$fixture/log")
[[ -n $gateway && -n $activation && $activation -gt $gateway ]] || fail "任务启动顺序错误"
if grep -Fq 'python -m app.cli import-sqlite' "$fixture/log"; then fail "多容器升级触发了历史导入"; fi
grep -Fq -- " --env-file $fixture/agent.env " "$fixture/log" || fail "未传入管理员的模型配置"
if grep -Eq 'mock-secret|mock-vector-key|mock-trace-key' "$fixture/log" "$fixture/out"; then fail "密钥出现在参数或日志中"; fi
[[ $(<"$fixture/running") == "$second" && $(<"$fixture/names/$expected_app-previous") == "$first" ]] ||
  fail "正常发布没有保留上一版"

packet "$third"
invoke ok "prepare $third"
[[ $(<"$fixture/running") == "$second" ]] || fail "预拉取动了旧容器"
[[ $(grep -c '^docker pull --platform linux/amd64 ' "$fixture/log") == 3 ]] || fail "没有拉取三只镜像"
if grep -Eq '^docker (image rm|create|stop|rename|run|start) ' "$fixture/log"; then fail "预拉取执行了切换"; fi

signed_repository=wrong/dlut-all-in-one packet "$third"
invoke reject "release $third"
[[ $(<"$fixture/log") == verify && $(<"$fixture/running") == "$second" ]] || fail "错误仓库进入拉取流程"
signed_platform=linux/arm64 packet "$third"
invoke reject "release $third"
[[ $(<"$fixture/log") == verify && $(<"$fixture/running") == "$second" ]] || fail "错误架构进入拉取流程"
packet "$third"
unavailable_role=frontend invoke reject "release $third"
[[ $(<"$fixture/running") == "$second" ]] || fail "拉取失败后旧服务失效"
if grep -Fq 'docker stop' "$fixture/log"; then fail "镜像未拉齐就停止了旧服务"; fi
invoke reject "release $third" "$third"
grep -Fq 'python -m app.cli migrate --preserve-rollback' "$fixture/log" || fail "升级前未检查数据库回退兼容性"
if grep -Eq 'python -m app.cli migrate$' "$fixture/log"; then fail "候选探活前执行了破坏性迁移"; fi
grep -Fxq "docker image rm $(reference gateway "$third")" "$fixture/log" || fail "失败版本的镜像没有清理"
if grep -Fxq "docker image rm $(reference gateway "$second")" "$fixture/log"; then fail "回滚版本被误删"; fi
[[ $(<"$fixture/running") == "$second" && $(<"$fixture/names/$expected_app") == "$second" ]] ||
  fail "健康检查失败后未恢复旧容器"
for role in web api worker; do
  [[ $(<"$fixture/names/$expected_app-$role") == "$second-$role" ]] || fail "未恢复 $role"
done
api_unready=1 invoke reject "release $third" "$third"
grep -Fq "就绪检查失败 $expected_app-api" "$fixture/out" || fail "缺少 API 启动失败标记"
if grep -Fq "docker rename $third-worker $expected_app-worker" "$fixture/log"; then
  fail "API 未就绪就启动了新 Worker"
fi
if grep -Fq 'touch /tmp/dlut-worker-enabled' "$fixture/log"; then fail "失败时仍放行后台任务"; fi
reject_migration=1 invoke reject "release $third"
[[ -e $fixture/running && $(<"$fixture/running") == "$second" ]] || fail "数据库兼容检查失败后旧服务中断"
if grep -Eq '^docker (stop|rename) ' "$fixture/log"; then fail "数据库兼容检查失败后仍尝试切换"; fi
# A pre-split installation only has the original application container.
for role in web api worker; do
  rm -- "$fixture/names/$expected_app-$role"
done
invoke reject "release $third" "$third"
[[ $(<"$fixture/running") == "$second" ]] || fail "未能恢复单容器版本"
grep -Fq "已恢复上一版本" "$fixture/out" || fail "回退至单容器时误判健康状态"
grep -Fq 'python -m app.cli import-sqlite' "$fixture/log" || fail "单容器升级未检查旧库"
reject_import=1 invoke reject "release $third"
[[ $(<"$fixture/running") == "$second" ]] || fail "导入失败后未恢复单容器版本"
echo '部署模拟测试通过'
