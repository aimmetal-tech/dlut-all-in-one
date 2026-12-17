#!/bin/bash
# 仅在 GitHub Runner 执行，私钥不进入构建上下文或命令行参数。
set -euo pipefail
umask 077
: "${PRIVATE_KEY:?缺少 PRIVATE_KEY}" "${SSH_KNOWN_HOSTS:?缺少 SSH_KNOWN_HOSTS}"
: "${SERVER_HOST:?缺少 SERVER_HOST}" "${SERVER_PORT:?缺少 SERVER_PORT}"
[[ $SERVER_PORT =~ ^[0-9]{1,5}$ ]] && (( 10#$SERVER_PORT > 0 && 10#$SERVER_PORT <= 65535 )) || exit 1
[[ $SERVER_HOST =~ ^[a-zA-Z0-9_.:-]+$ ]] || exit 1
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
printf '%s\n' "$PRIVATE_KEY" | tr -d '\r' > "$dir/key"
printf '%s\n' "$SSH_KNOWN_HOSTS" | tr -d '\r' > "$dir/hosts"
unset PRIVATE_KEY SSH_KNOWN_HOSTS

remote() {
  ssh -F /dev/null -T -p "$SERVER_PORT" -i "$dir/key" \
    -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes \
    -o "UserKnownHostsFile=$dir/hosts" -o GlobalKnownHostsFile=/dev/null \
    -o ConnectTimeout=15 -o ServerAliveInterval=20 -o ServerAliveCountMax=3 \
    "deploy@$SERVER_HOST" "$1"
}

case "${1-}" in
  check)
    platform=$(remote check </dev/null)
    case "$platform" in
      linux/amd64) runner=ubuntu-24.04 ;;
      linux/arm64) runner=ubuntu-24.04-arm ;;
      *) echo "服务器预检未返回支持的 Docker 架构" >&2; exit 1 ;;
    esac
    echo "runner=$runner" >> "$GITHUB_OUTPUT"
    ;;
  prepare|release)
    [[ $GITHUB_SHA =~ ^[0-9a-f]{40}$ && -s release/bundle.jsonl && -s release/images.txt ]]
    [[ $(stat -c %s release/bundle.jsonl) -le 4194304 && $(stat -c %s release/images.txt) -le 4096 ]]
    {
      stat -c %s release/bundle.jsonl
      cat release/bundle.jsonl release/images.txt
    } | remote "$1 $GITHUB_SHA"
    ;;
  *) exit 1 ;;
esac
