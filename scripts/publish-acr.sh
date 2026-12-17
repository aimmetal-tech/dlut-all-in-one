#!/bin/bash
# 只推送已经通过镜像验收的本地镜像，并记录实际推送的清单摘要。
set -euo pipefail
umask 077
: "${ACR_IMAGE:?缺少 ACR_IMAGE}" "${ACR_USERNAME:?缺少 ACR_USERNAME}" "${ACR_PASSWORD:?缺少 ACR_PASSWORD}"
[[ $ACR_IMAGE =~ ^[a-z0-9][a-z0-9.-]*/[a-z0-9][a-z0-9_.-]*/[a-z0-9][a-z0-9_.-]*$ ]] ||
  { echo "ACR_IMAGE 必须是 ACR 公网域名/命名空间/仓库" >&2; exit 1; }
[[ ${GITHUB_SHA:-} =~ ^[0-9a-f]{40}$ ]] || exit 1
platform=$(docker version --format '{{.Server.Os}}/{{.Server.Arch}}')
[[ $platform == linux/amd64 || $platform == linux/arm64 ]] || exit 1

registry=${ACR_IMAGE%%/*}
[[ $registry == *.aliyuncs.com ]] || { echo "推送端点必须使用 ACR 官方域名" >&2; exit 1; }
export DOCKER_CONFIG
DOCKER_CONFIG=$(mktemp -d)
trap 'rm -rf -- "$DOCKER_CONFIG"' EXIT
printf '%s\n' "$ACR_PASSWORD" | docker login "$registry" --username "$ACR_USERNAME" --password-stdin
unset ACR_PASSWORD ACR_USERNAME

manifest="$DOCKER_CONFIG/images.txt"
printf '%s\n' dlut-release-v1 "sha=$GITHUB_SHA" "repository=${ACR_IMAGE#*/}" "platform=$platform" > "$manifest"
for role in gateway frontend backend; do
  local_image=dlut-devzone-aio
  if [[ $role != gateway ]]; then local_image+="-$role"; fi
  tag="$role-$GITHUB_SHA"
  reference="$ACR_IMAGE:$tag"
  docker tag "$local_image:$GITHUB_SHA" "$reference"
  docker push "$reference" | tee "$DOCKER_CONFIG/push.log"
  digest=$(awk -v tag="$tag:" '$1==tag && $2=="digest:" && $4=="size:" {print $3}' "$DOCKER_CONFIG/push.log")
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "推送结果缺少唯一镜像摘要 $role" >&2; exit 1; }
  printf '%s=%s\n' "$role" "$digest" >> "$manifest"
done
cp -- "$manifest" images.txt
