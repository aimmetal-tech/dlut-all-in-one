#!/bin/bash
# 只由管理员在服务器的可信副本中执行。保留当前 SSH 连接，另开连接验证后再退出。
set -euo pipefail
export PATH=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
umask 077

fail() { printf '初始化失败。%s\n' "$*" >&2; exit 1; }

(( EUID == 0 )) || fail "请以 root 运行。"
(( $# == 1 || $# == 2 )) || fail "用法：bash scripts/setup-server.sh 部署公钥文件 [可信根文件]"
[[ -f $1 && -s $1 ]] || fail "需要独立的 Actions SSH 公钥文件。"
source_script=$(dirname -- "$(realpath "$0")")/deploy.sh
[[ -f $source_script ]] || fail "同目录下缺少 deploy.sh。"
bash -n "$source_script"
for utility in sshd ssh-keygen systemctl loginctl runuser usermod docker curl flock gh; do
  command -v "$utility" >/dev/null || fail "请先安装 $utility。"
done

exec 9>/run/dlut-deploy-setup.lock
flock -n 9 || fail "另一个初始化进程正在执行。"
uid=$(id -u deploy) || fail "缺少 deploy 用户。"
(( uid > 0 )) || fail "deploy 不能使用 root 的 UID。"
groups=$(id -nG deploy)
if grep -Eq '(^| )(root|sudo|wheel|docker|disk|lxd|incus-admin)( |$)' <<<"$groups"; then
  fail "请先撤销 deploy 所在的特权组，再重新运行。"
fi
if command -v sudo >/dev/null; then
  # Debian 上 root 使用 -l -U 列出未授权账号也可能返回 0，以明确的拒绝结果为准。
  policy=$(sudo -n -l -U deploy 2>&1) || [[ $? == 1 ]] || fail "无法读取 sudo 策略。"
  grep -Eq '^User deploy is not allowed to run sudo on [^[:space:]]+\.$' <<<"$policy" ||
    fail "请用 sudo -l -U deploy 确认并撤销 deploy 的 sudo 授权。"
fi
if runuser -u deploy -- test -w /var/run/docker.sock; then
  fail "deploy 仍可写入系统 Docker 套接字，请检查 ACL 和用户组。"
fi

# sshd 会用登录 shell 的 -c 执行 ForceCommand，避免非交互 Bash 读取用户可写的 ~/.bashrc。
old_shell=$(getent passwd deploy | cut -d: -f7)
case $(realpath /bin/sh) in
  */dash|*/bash) ;;
  *) fail "请先确认 /bin/sh 指向 dash 或 bash。" ;;
esac
[[ $(loginctl show-user deploy -p Linger --value) == yes ]] ||
  fail "请先以 root 执行 loginctl enable-linger deploy，再确认用户级 Docker 服务已启动。"

config=/etc/ssh/sshd_config
entry=/usr/local/libexec/dlut-deploy
keys=/etc/ssh/authorized_keys/deploy
trust=/etc/dlut-deploy/trusted-root.jsonl
unit=ssh.service
if ! systemctl is-active --quiet "$unit"; then
  unit=sshd.service
  systemctl is-active --quiet "$unit" || fail "没有运行中的 ssh 或 sshd 系统服务。"
fi
sshd -t -f "$config"
work=$(mktemp -d /run/dlut-setup.XXXXXXXX)
targets=("$entry" "$trust" "$keys" "$config")
changed=0
rollback() {
  local rc=$? f
  set +e
  if (( changed )); then
    printf '恢复原有 SSH 配置和部署文件。\n' >&2
    if [[ $(getent passwd deploy | cut -d: -f7) != "$old_shell" ]]; then
      usermod -s "$old_shell" deploy || printf '请手动恢复 deploy 登录 shell。\n' >&2
    fi
    for f in "${targets[@]}"; do
      if [[ -f $work/${f##*/} ]]; then
        cp -aT "$work/${f##*/}" "$f" || printf '无法还原 %s\n' "$f" >&2
      else
        rm -f -- "$f"
      fi
    done
    sshd -t -f "$config" && systemctl reload "$unit" ||
      printf '恢复 SSH 服务失败，请保持当前管理员连接并手动检查。\n' >&2
  fi
  rm -rf -- "$work"
  exit "$rc"
}
trap rollback EXIT
trap 'exit 1' HUP INT TERM

# 只允许一条无选项的公钥，丢弃注释，避免把用户提交的 SSH 选项装入授权文件。
mapfile -t lines < "$1"
(( ${#lines[@]} == 1 )) || fail "公钥文件必须恰好包含一条公钥。"
read -r algorithm data _ <<<"${lines[0]%$'\r'}"
[[ $algorithm =~ ^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521))$ ]] ||
  fail "仅接受无选项的 Ed25519、RSA 或 ECDSA 公钥。"
printf '%s %s\n' "$algorithm" "$data" > "$work/public"
ssh-keygen -l -f "$work/public" >/dev/null || fail "公钥无效。"
printf 'restrict,command="%s" %s %s\n' "$entry" "$algorithm" "$data" > "$work/new-key"

# 可信根只来自管理员提供的文件或管理员运行的官方 GitHub CLI。
gh_path=$(command -v gh)
[[ $gh_path == /usr/bin/gh || $gh_path == /usr/local/bin/gh ]] || fail "请安装系统版 GitHub CLI。"
[[ $(stat -Lc %u "$gh_path") == 0 ]] || fail "GitHub CLI 必须由 root 安装并管理。"
help=$(gh attestation verify --help)
for flag in --bundle --custom-trusted-root --source-ref --source-digest --signer-workflow --predicate-type --deny-self-hosted-runners; do
  [[ $help == *"$flag"* ]] || fail "gh 缺少 $flag，请升级 GitHub CLI。"
done
if (( $# == 2 )); then
  [[ -f $2 ]] || fail "可信根文件不存在。"
  cp -- "$2" "$work/new-trust"
else
  gh attestation trusted-root > "$work/new-trust" ||
    fail "请在受信任机器上运行 gh attestation trusted-root 并用第二参数提供输出文件。"
fi
if ! grep -q '"certificateAuthorities"' "$work/new-trust" || ! grep -q '"tlogs"' "$work/new-trust"; then
  fail "可信根文件缺少证书或透明日志。"
fi

# 只在主配置末尾维护专属块，不让 Match 上下文泄漏到其他 Include。
begin='# BEGIN dlut-devzone-aio deploy'
end='# END dlut-devzone-aio deploy'
awk -v b="$begin" -v e="$end" '
  $0 == b { if (seen++) exit 1; block=1; next }
  $0 == e { if (!block) exit 1; block=0; next }
  !block { print }
  END { if (block) exit 1 }
' "$config" > "$work/new-config" || fail "已有部署配置的边界不完整。"
cat >> "$work/new-config" <<EOF
$begin
Match User deploy
    AuthenticationMethods publickey
    PubkeyAuthentication yes
    PasswordAuthentication no
    KbdInteractiveAuthentication no
    PermitTTY no
    PermitTunnel no
    DisableForwarding yes
    PermitUserRC no
    AuthorizedKeysCommand none
    TrustedUserCAKeys none
    AuthorizedKeysFile $keys
    ForceCommand $entry
$end
EOF

sshd -t -f "$work/new-config"
settings() { sshd -T -f "$1" -C "user=$2,host=localhost,addr=127.0.0.1"; }
before=$(settings "$config" root)
[[ $(settings "$work/new-config" root) == "$before" ]] || fail "管理员的 SSH 配置将发生变化。"
effective=$(settings "$work/new-config" deploy)
for rule in 'authenticationmethods publickey' 'pubkeyauthentication yes' 'passwordauthentication no' \
  'kbdinteractiveauthentication no' 'permittty no' 'permittunnel no' 'disableforwarding yes' \
  'permituserrc no' 'permituserenvironment no' 'authorizedkeyscommand none' 'trustedusercakeys none' \
  "authorizedkeysfile $keys" "forcecommand $entry"; do
  grep -Fxq "$rule" <<<"$effective" || fail "SSH 配置冲突，未生效的规则为 $rule。"
done
if grep '^acceptenv ' <<<"$effective" | grep -Ev '^acceptenv (LANG|LANGUAGE|LC_[A-Za-z_*]+|COLORTERM)( (LANG|LANGUAGE|LC_[A-Za-z_*]+|COLORTERM))*$'; then
  fail "请检查 deploy 的 AcceptEnv，限制为语言或终端颜色设置。"
fi

for dir in /usr/local/libexec /etc/ssh/authorized_keys /etc/dlut-deploy; do
  [[ -d $dir ]] || install -d -o root -g root -m 0755 "$dir"
done
for f in "${targets[@]}"; do
  [[ ! -L $f ]] || fail "目标不能是符号链接 $f。"
  parent=${f%/*}
  while [[ -n $parent ]]; do
    if [[ -L $parent || $(stat -c %u "$parent") != 0 ]] || runuser -u deploy -- test -w "$parent"; then
      fail "目录必须由 root 控制 $parent。"
    fi
    parent=${parent%/*}
  done
  if [[ -e $f ]]; then
    [[ -f $f ]] || fail "目标不是普通文件 $f。"
    cp -aT -- "$f" "$work/${f##*/}"
  fi
done

changed=1
install -o root -g root -m 0755 -T "$source_script" "$entry"
install -o root -g root -m 0644 -T "$work/new-key" "$keys"
install -o root -g root -m 0644 -T "$work/new-trust" "$trust"
runuser -u deploy -- test -r "$keys"
runuser -u deploy -- env -i PATH="$PATH" HOME="$(getent passwd deploy | cut -d: -f6)" \
  USER=deploy LOGNAME=deploy SSH_ORIGINAL_COMMAND=check "$entry"
install -o root -g root -m "$(stat -c %a "$config")" -T "$work/new-config" "$config"
sshd -t -f "$config"
[[ $(settings "$config" deploy) == "$effective" ]] || fail "安装后的 SSH 规则不符合预期。"
systemctl reload "$unit"
if [[ $old_shell != /bin/sh && $old_shell != /bin/dash ]]; then
  usermod -s /bin/sh deploy
fi
changed=0
printf '初始化完成。保留当前管理员会话，在另一终端以部署密钥执行 ssh deploy@主机 check 验证。\n'
