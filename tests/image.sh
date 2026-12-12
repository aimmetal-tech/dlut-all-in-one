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
docker exec "$container" sh -ec '
  test "$(id -u)" != 0
  test -d /app/.next/static
  test ! -f /app/.env.local
  test ! -S /var/run/docker.sock
  cd "$HOME/.local/share/DLUT-DevZone-AIO"
  test ! -f session.json
  echo ok > .probe
'
docker rm -f "$container" >/dev/null
container=
start
docker exec "$container" sh -ec 'test "$(cat "$HOME/.local/share/DLUT-DevZone-AIO/.probe")" = ok'
echo '健康检查、静态资源、非特权运行和重建后数据卷复用均通过'
