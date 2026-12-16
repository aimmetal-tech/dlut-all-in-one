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

### 数据库与存储

首次切换使用独立的 PostgreSQL 空库。旧版账号、登录状态、历史问答、关注和 QQ 绑定均不导入。原卷留作回退。首次发布后需要重新签发管理员首码、注册、登录大工和绑定 QQ。

管理员在服务器放置经审核的 `compose.yaml`。仅用生产配置启动同机数据库服务，不叠加开发端口配置。准备以下两个由 root 管理的文件，属组 deploy、权限 0640，使用同一个新生成的十六进制数据库口令。

- `/etc/dlut-deploy/postgres.env` 仅有 `POSTGRES_PASSWORD=<口令>`。
- `/etc/dlut-deploy/database.env` 仅有 `DATABASE_URL=postgresql://dlut:<口令>@postgres:5432/dlut`。

在 deploy 的 Rootless Docker 环境运行以下命令。数据库使用独立命名卷且不发布端口，默认网络为 `dlut-devzone-aio_default`。

```sh
docker compose -f compose.yaml --env-file /etc/dlut-deploy/postgres.env up -d --wait postgres
```

更新服务器已安装的受限入口。启动应用时先执行数据库迁移，再运行服务。健康接口会检查当前迁移及向量扩展，数据库不可用时返回 503。数据库启动独立于应用发布流程，回滚应用不会还原数据库。

保留管理员会话，另开终端使用**部署密钥**验证。将占位符替换成自己的路径、端口和主机。

```bash
ssh -T -o StrictHostKeyChecking=yes -i <部署私钥路径> -p <SSH端口> deploy@<主机> check
ssh -T -o StrictHostKeyChecking=yes -i <部署私钥路径> -p <SSH端口> deploy@<主机> id
```

第一条应仅输出 `linux/amd64` 或 `linux/arm64`，第二条必须失败。首次运行前确认 `127.0.0.1:3000` 可用。若存在同名但无项目标签的容器，先由管理员处理冲突。

### 通知问答模型（可选）

管理员在服务器上单独配置模型。已部署旧版受限入口的服务器，先按上节更新 `scripts/deploy.sh` 的已安装副本。模型密钥只保存在服务器，不写入仓库、Actions Secrets、镜像或发布包。

在 root 的私有目录中准备 `/root/agent.env`，使用 LF 换行，直接填写值，不加引号或 `export`。用对应平台的密钥替换占位符。仅使用关键词检索时删除 `EMBEDDING_API_KEY` 行。

```dotenv
LLM_API_KEY=<模型密钥>
LLM_BASE_URL=https://api.deepseek.com/anthropic
LLM_MODEL=deepseek-flash
EMBEDDING_API_KEY=<硅基流动国内站独立密钥>
DLUT_QQ_TOKEN=<工具箱和机器人共享的独立随机密钥>
```

前两项必填。服务使用 Anthropic Messages 协议，基础地址可以带或不带末尾的 `/v1`。`LLM_MODEL` 省略时使用 `deepseek-flash`。

CozeLoop（扣子罗盘）默认关闭。**从旧版升级时，即使不开启追踪，也要从 `agent.env` 删除全部 `LANGSMITH_*` 行，并更新服务器已安装的受限入口**，否则预检会拒绝不支持的字段。旧追踪数据不会迁移。

启用前按 [在线问答追踪](../README.md#cozeloop-在线问答追踪) 确认采集范围，按需追加以下配置至 `agent.env`。访问令牌须独立且有目标空间的 Trace 上报权限，不加 `Bearer`。容器需能出站访问 API 根地址，生产环境只接受 HTTPS。不要保留空白占位行。

```dotenv
COZELOOP_TRACING=true
COZELOOP_WORKSPACE_ID=<数字空间ID>
COZELOOP_API_TOKEN=<独立个人访问令牌>
COZELOOP_API_BASE_URL=https://api.coze.cn
COZELOOP_TRACING_SAMPLING_RATE=1
```

重新发布后用一轮网页问答检查目标空间的 `agent.chat`。采样率接受 0 到 1，省略时全量。停用时移除这组配置并重新发布。追踪失败只记录固定提示，不影响问答和健康检查。

不用 QQ 时删除 `DLUT_QQ_TOKEN` 行。启用前管理员须更新已安装的受限入口，在同机 nl_robot 配置相同的独立随机值并启用 `dlut_assistant` 插件。机器人通过宿主机 `127.0.0.1:3000/api/internal/qq/` 访问工具箱，反向代理应拒绝对外转发该路径。

机器人首次轮询 `outbox` 后，刷新「工具箱账号 → 主动助手」即可看到机器人 QQ 号。填入自己的 QQ 号并点击「绑定并开启推送」后，系统直接关联最近轮询的机器人，不校验号码归属。加机器人为好友后即可收发私聊。升级时只移除旧绑定码表，已有绑定、暂停状态、关注和对话保留。停用时先暂停推送，再禁用插件。

向量检索使用[硅基流动国内站](https://cloud.siliconflow.cn/account/ak)独立的 `EMBEDDING_API_KEY`，不能复用对话密钥。容器需能通过 HTTPS 访问 `api.siliconflow.cn`。应用固定调用 [BAAI/bge-m3](https://docs.siliconflow.cn/docs/api/embeddings-post)，无需部署 Ollama 或开放向量服务端口。不要添加额外的模型地址变量。**更新前先确认服务器上的受限入口已支持该变量**，旧版入口会在预检时拒绝它。按上文使用经审核的新版脚本安装，普通工作流不会替换服务器上的入口。

以 root 执行以下命令，`deploy` 组应仅包含部署账号。

```bash
install -o root -g deploy -m 0640 /root/agent.env /etc/dlut-deploy/agent.env
```

预检拒绝符号链接、非 root 所有、权限不符或包含额外变量的配置。服务器上的部署脚本在创建容器时通过 `--env-file` 传入配置，更新后重新发布才会生效。回滚会恢复旧容器创建时的配置。未安装此文件时仍可发布并使用普通通知检索，登录后访问 `POST /api/agent/chat` 返回 503。健康检查不调用模型。

后台每 5 分钟检查通知。附件写入独立的 `dlut-devzone-aio-files` 卷，挂载到 `/files`。原站验证受阻时保留下载入口，只有允许检索的公开正文和附件片段进入编码。pgvector 保存 1024 维 BGE-M3 向量。向量服务不可用时保留关键词检索，Wiki 或文件解析异常不阻塞新通知。

## 学校会话与旧版升级

服务按需使用已有的学校统一认证 Cookie 续期，无需校园密钥。学校要求重新输入密码、短信或设备验证时，由用户本人完成。重建容器后会从数据卷的 `users/<UUID>/session.json` 恢复学校会话和下次续期时间。

从密码托管版升级时，管理员按上文更新服务器上已安装的 `scripts/deploy.sh`，停用并移除旧的 `/etc/dlut-deploy/campus.env` 和相应的密钥副本。手动发布工作流不会替换服务器上的脚本。新版启动时会删除用户目录中的 `credentials.enc` 及其写入临时文件，保留学校会话。此清理在健康检查前执行，回滚容器不会恢复已删除的文件。

旧容器与备份可能仍含密钥或旧凭据。回滚到旧版时应使用不带校园密钥的容器，不要恢复旧凭据。验收时确认原会话可继续使用、学校要求重新验证时出现对应表单、退出大工后不会自行登录。

## 手动发布

在 GitHub → Actions → Deploy → Run workflow 中选择 `main` 并点击运行。工作流按顺序预检、构建、签名和发布，正在执行的部署不会被新一次运行取消。

- 同架构 Runner 按锁文件构建 Node 24 镜像。使用构建阶段镜像和一次性 pgvector 实例运行测试，Lint 和 standalone 构建无需数据库凭据。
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

备份时停服并分别保留 PostgreSQL 逻辑备份、`dlut-devzone-aio-files` 附件卷和 `dlut-devzone-aio-data` 学校会话卷。数据库、附件与会话应按同一恢复点恢复。保留旧版卷不等于迁移账号。降级至旧应用只会看到旧库中的记录。

本地开发环境使用独立的数据库。在项目目录运行 `pnpm run invite` 取得本机首码。不要把本机邀请码用在服务器。

## 本地检查

在 Linux 或 WSL 下执行脚本测试。镜像冒烟测试只会使用临时卷和随机回环端口。

```bash
actionlint .github/workflows/deploy.yml
shellcheck -x scripts/*.sh tests/*.sh
bash tests/deploy.sh
docker build --target build -t dlut-devzone-aio:test .
docker build --build-arg "GIT_SHA=$(git rev-parse HEAD)" -t dlut-devzone-aio:check .
bash tests/image.sh dlut-devzone-aio:check dlut-devzone-aio:test
```

部署模拟测试使用本地摘要和命令替身检查传输协议、错误输入、容器切换及回滚。正式 GitHub 签名和目标服务器的互通性在第一次手动发布时验证。
