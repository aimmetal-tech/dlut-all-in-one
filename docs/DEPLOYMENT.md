# 手动部署到 Rootless Docker

工作流 [Deploy](https://github.com/aimmetal-tech/dlut-all-in-one/actions/workflows/deploy.yml) 只响应手动运行，发布 `main` 选定的提交。推送、合并和定时任务均不会发起部署。服务仅发布到服务器的 `127.0.0.1:3000`。登录工具箱后才能使用面板，再由每位用户单独登录大工账号。

## 首次准备

1. 使用管理员账号登录服务器，保持当前终端可用。`deploy` 必须是本项目专用账号。**初始化成功后，此账号所有 SSH 连接都只能运行预检或发布命令，原有 Shell、SFTP、端口转发和原有公钥文件将不再用于登录。** 日常管理请使用独立账号。
2. 服务器需要 Linux AMD64 或 ARM64、systemd、OpenSSH、Bash、coreutils、util-linux、iproute2、curl、[GitHub CLI](https://github.com/cli/cli/blob/trunk/docs/install_linux.md) 及已安装并启用的 [Rootless Docker](https://docs.docker.com/engine/security/rootless/)。使用维护中的 Docker 版本，建议 28 以上，参见[回环端口发布说明](https://docs.docker.com/engine/network/port-publishing/)。GitHub 托管 Runner 需可达服务器的 SSH 端口。
3. 在仓库 Settings → Secrets and variables → Actions 核对以下四项。部署使用独立密钥。SSH 私钥和学校会话都不能放进仓库。

| Actions Secret | 内容 |
| --- | --- |
| `PRIVATE_KEY` | 允许非交互式使用的 SSH 私钥，保留完整多行格式 |
| `SERVER_HOST` | 服务器主机名或 IP，不含用户名、协议、端口 |
| `SERVER_PORT` | SSH 端口 |
| `SSH_KNOWN_HOSTS` | 已通过可信途径核对的主机公钥记录，非默认端口使用 `[主机]:端口` 格式 |

4. 管理员准备与 `PRIVATE_KEY` 配对的单行**公钥**文件 `/root/actions.pub`，可带注释，不能带 SSH 选项。`SSH_KNOWN_HOSTS` 保存的是服务器身份，不能代替这把客户端公钥。服务器无需保存部署私钥、GitHub 访问令牌或镜像仓库密码。

### 管理员检查

在服务器上以 root 执行。`deploy` 不得拥有 sudo 授权、特权组成员身份或对系统 Docker 套接字的写权限。

```bash
id deploy
sudo -l -U deploy
loginctl show-user deploy -p Linger
uid=$(id -u deploy)
runuser -u deploy -- env XDG_RUNTIME_DIR="/run/user/$uid" systemctl --user is-active docker
runuser -u deploy -- env XDG_RUNTIME_DIR="/run/user/$uid" systemctl --user is-enabled docker
runuser -u deploy -- docker --host "unix:///run/user/$uid/docker.sock" info --format '{{json .SecurityOptions}}'
```

预期结果包含 `Linger=yes`、`active`、`enabled` 和 `name=rootless`。如果未启用开机启动，执行 `loginctl enable-linger deploy` 后再以 deploy 的用户服务管理器启用 `docker.service`。UID 为 1002 时使用 `unix:///run/user/1002/docker.sock`，脚本会动态获取 UID。

### 安装受限入口

使用管理员审核过的仓库副本，确保目录和脚本均由管理员控制。可从客户端将同一提交的 `scripts/setup-server.sh` 和 `scripts/deploy.sh` 以 LF 换行复制到服务器的 `/root/dlut-release/scripts/`。检查两个文件后，在管理员会话中执行初始化脚本。

```bash
cd /root/dlut-release
bash scripts/setup-server.sh /root/actions.pub
```

脚本只复用已有 Rootless Docker。它检查权限和所需工具，使用系统安装的 `gh attestation trusted-root` 获取可信根。服务器不能联网获取信任根时，可在可信机器上运行 `gh attestation trusted-root > trusted-root.jsonl`，由管理员传到服务器，再以第二个参数指定 `/root/trusted-root.jsonl`。参见 [GitHub 离线验证说明](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations/verify-attestations-offline)。

以下文件由管理员安装并控制。

| 路径 | 用途 |
| --- | --- |
| `/usr/local/libexec/dlut-deploy` | 强制命令，始终以 deploy 运行 |
| `/etc/ssh/authorized_keys/deploy` | 仅包含专用部署公钥及限制选项 |
| `/etc/dlut-deploy/trusted-root.jsonl` | 验证构建证明的可信根 |
| `/etc/ssh/sshd_config` | 在文件末尾维护专属的 `Match User deploy` 块 |

脚本会验证 `sshd -t` 和 `sshd -T` 的生效规则，检查 root 的配置未变，通过后重新加载 `ssh.service` 或 `sshd.service`。为避免非交互 SSH 读取用户可改写的 Bash 启动文件，必要时会将 deploy 的登录 shell 更改为 `/bin/sh`。应用过程中失败会尝试恢复原文件及 shell。更新服务端入口、轮换公钥或刷新可信根时，用审核过的文件再次执行安装命令。普通工作流没有更新这些文件的权限。

保留管理员会话，另开终端使用**部署密钥**验证。将占位符替换成自己的路径、端口和主机名。

```bash
ssh -T -o StrictHostKeyChecking=yes -i <部署私钥路径> -p <SSH端口> deploy@<主机> check
ssh -T -o StrictHostKeyChecking=yes -i <部署私钥路径> -p <SSH端口> deploy@<主机> id
```

第一条应仅输出 `linux/amd64` 或 `linux/arm64`，第二条必须失败。首次运行前确认 `127.0.0.1:3000` 可用。若存在同名但无项目标签的容器，先由管理员处理冲突。

### 通知问答模型（可选）

管理员在服务器上单独配置模型。已部署旧版受限入口的服务器，先按上节更新 `scripts/deploy.sh` 的已安装副本。模型密钥只保存在服务器，不写入仓库、Actions Secrets、镜像或发布包。

在 root 的私有目录中准备 `/root/agent.env`，使用 LF 换行，直接填写值，不加引号或 `export`。用对应平台的密钥替换占位符。仅使用关键词检索时删除最后一行。

```dotenv
LLM_API_KEY=<模型密钥>
LLM_BASE_URL=https://api.deepseek.com/anthropic
LLM_MODEL=deepseek-flash
EMBEDDING_API_KEY=<硅基流动国内站独立密钥>
```

前两项必填。服务使用 Anthropic Messages 协议，基础地址可以带或不带末尾的 `/v1`。`LLM_MODEL` 省略时使用 `deepseek-flash`。

向量检索使用[硅基流动国内站](https://cloud.siliconflow.cn/account/ak)独立的 `EMBEDDING_API_KEY`，不能复用对话密钥。容器需能通过 HTTPS 访问 `api.siliconflow.cn`。应用固定调用 [BAAI/bge-m3](https://docs.siliconflow.cn/docs/api/embeddings-post)，无需部署 Ollama 或开放向量服务端口。不要添加额外的模型地址变量。**更新前先确认服务器上的受限入口已支持该变量**，旧版入口会在预检时拒绝它。按上文使用经审核的新版脚本安装，普通工作流不会替换服务器上的入口。

以 root 执行以下命令，`deploy` 组应仅包含部署账号。

```bash
install -o root -g deploy -m 0640 /root/agent.env /etc/dlut-deploy/agent.env
```

预检拒绝符号链接、非 root 所有、权限不符或包含额外变量的配置。服务器上的部署脚本在创建容器时通过 `--env-file` 传入配置，更新后重新发布才会生效。回滚会恢复旧容器创建时的配置。未安装此文件时仍可发布并使用普通通知检索，登录后访问 `POST /api/agent/chat` 返回 503。健康检查不调用模型。

首次启用时，后台将公开通知的栏目、标题、网页正文片段和附件名称发给向量服务，生成本地数据卷中的 `notice-vectors-bge-m3.sqlite`。旧版 Qwen 向量库独立保留。提问时发送检索文本及相关追问上下文，不上传附件文件、学校会话或历史回答全文。未配置向量密钥、索引未就绪、服务故障或查询超过 3 秒时，助手仍使用关键词检索。健康接口不验证向量服务，验收时还应检查新库和实际通知问答。不要将容器环境或密钥原文写入日志。

## 校园自动登录（可选）

管理员先从本次发布对应的仓库副本更新服务器上已安装的 `scripts/deploy.sh`。首次启用时在服务器 root 会话执行以下命令。密钥独立于模型配置、镜像和数据卷，沿用同一把密钥重建容器。已有配置时不要重新生成。

```bash
(
  set -euo pipefail
  umask 077
  test ! -e /etc/dlut-deploy/campus.env
  key=$(openssl rand -base64 32)
  printf 'CAMPUS_CREDENTIAL_KEY=%s\n' "$key" > /root/campus.env
  install -o root -g deploy -m 0640 /root/campus.env /etc/dlut-deploy/campus.env
)
```

文件只允许上述一行，须为 root 所有、deploy 可读、权限 0640 或 0440 的普通文件。发布时通过独立的 `--env-file` 注入，未配置时隐藏保存选项，仍可手动登录。不要将密钥写入 GitHub、构建参数、日志或数据卷。将密钥备份与数据卷分开保管。控制宿主机或应用进程的人有能力解密代登。

用户在大工登录时自愿勾选，完成全部验证后才保存至 `users/<UUID>/credentials.enc`。工具箱登录到期或退出工具箱保留授权。账号管理可以删除凭据，退出大工同时清除学校会话。响应和日志不含密码。卷备份仍可能包含历史凭据，恢复旧备份时应核对已撤销的授权。

验收时用自愿参与的账号确认默认未勾选、重建容器后恢复、学校会话过期后重新打开工具箱可显示档案、验证挑战由本人处理，最后删除凭据并退出大工。若提示凭据不可用，先核对原密钥并重新发布。回滚到不支持自动登录的版本前应停用该功能并处理已存凭据，旧版本无法删除它们，切回新版可能重新启用旧授权。

## 手动发布

在 GitHub → Actions → Deploy → Run workflow 中选择 `main` 并点击运行。工作流按顺序预检、构建、签名和发布，正在执行的部署不会被新一次运行取消。

- GitHub 选择同架构 Runner，使用 Node.js 24、pnpm 12.6.0 和锁文件在镜像中执行测试、Lint 及 Next.js Standalone 构建。本机 `pnpm dev` 和 `pnpm start` 沿用原配置。
- 临时容器验证健康接口、静态资源、非 root 身份及数据卷跨容器重建。镜像和证明作为当前运行的构件保留一天，超期后重新运行整个工作流。
- 只有签名任务获得 OIDC 和构建证明写权限。SSH 私钥仅用于预检和传输。SSH 严格校验固定主机记录。发布命令为 `release <40 位小写提交 SHA>`，标准输入依次为十进制证明长度及换行、对应字节的 JSONL 签名证明和压缩镜像。证明上限 4 MiB，压缩包上限 1 GiB。
- 服务器在 `docker load` 前用 [gh attestation verify](https://cli.github.com/manual/gh_attestation_verify) 离线校验压缩包内容、`aimmetal-tech/dlut-all-in-one`、`.github/workflows/deploy.yml`、`refs/heads/main` 和本次提交。拒绝自托管 Runner。验签能拦截伪造的发布包，不能阻止持有有效旧包和证明的人重放该版本。请保护 main 和工作流的写入权限。
- 运行容器名 `dlut-devzone-aio`，镜像标签为完整提交 SHA，使用 `node` 用户，移除全部 capabilities，禁止提权，配置 `unless-stopped`。服务只发布到宿主回环地址。容器内监听 `0.0.0.0:3000`，无需公网端口或反向代理。
- 原版本保留为 `dlut-devzone-aio-previous`。健康检查未通过时清理候选容器，自动恢复原版本并再次探活，工作流报告失败。首次部署失败时没有旧版本可恢复。清理只处理本项目使用的旧标签，不执行全局 prune。
- 命名卷 `dlut-devzone-aio-data` 挂载到 `/home/node/.local/share/DLUT-DevZone-AIO`。首次使用需要在服务器版工具箱里登录学校账号。切换版本不会删除数据卷，也不会回滚卷内数据。不要同时启动两个使用这一数据卷的实例。

在服务器本机执行 `curl -fsS http://127.0.0.1:3000/api/health`，应返回 `{"ok":true}`。该检查不访问学校或读取会话。如果预检失败，先检查 deploy 的用户级 systemd 服务、权限、主机记录和端口占用。如果验签失败，核对仓库、分支和可信根，禁止跳过验签。若自动回滚失败，用管理员账号核对两只容器的运行状态及端口占用，再恢复已知可用的版本。

## 首次创建工具箱管理员

部署含邀请注册功能的版本后，在服务器的管理员终端运行以下命令。它使用现有 deploy 用户的 Rootless Docker，不需要修改 SSH 强制命令，也无需新增 GitHub Secret。

```bash
runuser -u deploy -- docker --host "unix:///run/user/$(id -u deploy)/docker.sock" exec dlut-devzone-aio node scripts/invite.mjs
```

1. 在工具箱登录页选择「邀请注册」，用刚才生成的首码设置自己的用户名和密码。首码只允许创建一个管理员，7 天有效，重新签发会让旧首码失效。不要把首码放入公开日志或仓库。
2. 管理员在「个人生活 → 工具箱账号」生成、复制或撤销邀请码。普通邀请码只能注册一个普通账号，7 天内有效，完整内容仅在生成时展示。
3. 每位用户在面板中选择「大工统一登录」完成学校验证。首次升级后，旧单人版的学校会话不会分给新用户。退出工具箱仅结束当前浏览器的站点登录。如需删除学校会话，先在「大工账号管理」退出大工账号。

站点账号和会话位于现有命名卷的 `accounts.sqlite`，学校会话按用户存放在 `users/<UUID>/session.json`。备份时停服并保护整个卷，包括 SQLite 日志。不要将未设置登录保护的旧版本开放给其他用户。

本地开发环境使用独立的数据库。在项目目录运行 `pnpm run invite` 取得本机首码。不要把本机邀请码用在服务器。

## 本地检查

在 Linux 或 WSL 下执行脚本测试。镜像冒烟测试只会使用临时卷和随机回环端口。

```bash
actionlint .github/workflows/deploy.yml
shellcheck -x scripts/*.sh tests/*.sh
bash tests/deploy.sh
docker build --build-arg "GIT_SHA=$(git rev-parse HEAD)" -t dlut-devzone-aio:check .
bash tests/image.sh dlut-devzone-aio:check
```

部署模拟测试使用本地摘要和命令替身检查传输协议、错误输入、容器切换及回滚。正式 GitHub 签名和目标服务器的互通性在第一次手动发布时验证。
