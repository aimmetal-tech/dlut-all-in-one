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

4. 管理员准备与 `PRIVATE_KEY` 配对的单行**公钥**文件 `/root/actions.pub`，可带注释，不能带 SSH 选项。`SSH_KNOWN_HOSTS` 保存服务器主机公钥记录。服务器只需部署公钥、构建证明的可信根以及 ACR 拉取凭据。

### 准备阿里云 ACR

在阿里云控制台选择 ACR 实例，创建私有仓库，例如 `dlut-all-in-one`。代码源选「本地仓库」。同一个仓库存放网关、前端和后端镜像，标签分别为 `gateway-<完整提交SHA>`、`frontend-<完整提交SHA>`、`backend-<完整提交SHA>`。GitHub Actions 构建并推送，ECS 拉取。ECS 可访问同实例的 VPC 端点时，优先使用该端点。[个人版推送与拉取](https://help.aliyun.com/zh/acr/user-guide/use-a-container-registry-personal-edition-instance-to-push-and-pull-images/)

在 GitHub 仓库 Settings → Secrets and variables → Actions 新增以下三项。公网端点需能从托管 Runner 访问。

| 配置 | 内容 |
| --- | --- |
| `ACR_IMAGE` | 完整公网仓库路径，格式为 `域名/命名空间/仓库`，可存为 Secret 或 Variable |
| `ACR_USERNAME` | 有对应仓库推送权限的 Registry 登录用户名，存为 Secret |
| `ACR_PASSWORD` | 上述用户在 ACR「访问凭证」设置的 Registry 密码，存为 Secret |

以服务器管理员身份创建 `/etc/dlut-deploy/acr-image`，所有者为 `root:deploy`，权限为 `0640`。文件只有一行，格式为 `拉取域名/命名空间/仓库`，无协议和标签。公网仓库与服务器拉取仓库的命名空间及仓库名应一致。域名使用 ECS 能访问的同一 ACR 实例端点。

让 `deploy` 用户登录对应端点。使用具备拉取权限的凭据，并在终端提示时输入 Registry 密码。可在控制台「访问凭证」查看 `docker login` 显示的完整用户名。

```bash
sudo -H -u deploy docker --host "unix:///run/user/$(id -u deploy)/docker.sock" \
  login '<拉取域名>' --username '<Registry 登录用户名>'
```

Docker 凭据由 `deploy` 用户管理。安装受限入口前，先准备本节文件和下文的数据库配置。更新仓库或轮换密码后，同步相应的 GitHub 配置或服务器登录凭据。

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
| `/etc/dlut-deploy/acr-image` | 服务器允许拉取的 ACR 仓库 |
| `/etc/dlut-deploy/worker-limits` | 可选的 Worker CPU 和内存上限 |
| `/etc/ssh/sshd_config` | 在文件末尾维护专属的 `Match User deploy` 块 |

脚本会验证 `sshd -t` 和 `sshd -T` 的生效规则，检查 root 的配置未变，通过后重新加载 `ssh.service` 或 `sshd.service`。为避免非交互 SSH 读取用户可改写的 Bash 启动文件，必要时会将 deploy 的登录 shell 更改为 `/bin/sh`。应用过程中失败会尝试恢复原文件及 shell。更新服务端入口、轮换公钥或刷新可信根时，用审核过的文件再次执行安装命令。普通工作流没有更新这些文件的权限。

### 数据库与存储

全新安装使用空库。已使用 PostgreSQL 且 `schema_migrations` 登记版本为 1–5 的实例沿用数据库和数据卷，保留账号、历史、绑定及有效会话。切换前由管理员更新服务器上的受限入口，并对数据库、学校会话和附件卷做一致备份。服务器上的入口版本需要支持 ACR 清单协议。

管理员在服务器放置经审核的 `compose.yaml`。仅用生产配置启动同机数据库服务，不叠加开发端口配置。准备以下两个由 root 管理的文件，属组 deploy、权限 0640，首次安装时使用同一个随机十六进制口令。已有实例应保留数据库正在使用的口令。

- `/etc/dlut-deploy/postgres.env` 仅有 `POSTGRES_PASSWORD=<口令>`。
- `/etc/dlut-deploy/database.env` 仅有 `DATABASE_URL=postgresql://dlut:<口令>@postgres:5432/dlut`。

在 deploy 的 Rootless Docker 环境运行以下命令。数据库使用独立命名卷且不发布端口，默认网络为 `dlut-devzone-aio_default`。

```sh
docker compose -f compose.yaml --env-file /etc/dlut-deploy/postgres.env up -d --wait postgres
```

数据库独立于应用发布流程启动。受限入口用后端镜像执行一次迁移，检查已有表结构及迁移版本后才启动应用。数据库不可用时健康接口返回 503。

保留管理员会话，另开终端使用**部署密钥**验证。将占位符替换成自己的路径、端口和主机。

```bash
ssh -T -o StrictHostKeyChecking=yes -i <部署私钥路径> -p <SSH端口> deploy@<主机> check
ssh -T -o StrictHostKeyChecking=yes -i <部署私钥路径> -p <SSH端口> deploy@<主机> id
```

第一条应仅输出 `linux/amd64` 或 `linux/arm64`，第二条必须失败。首次运行前确认 `127.0.0.1:3000` 可用。若存在同名但无项目标签的容器，先由管理员处理冲突。

### 从 SQLite 单容器发布到 PostgreSQL

已有 SQLite 实例时，先备份旧卷并启动独立的空 PostgreSQL。保留名为 `dlut-devzone-aio` 的旧容器供受限发布脚本识别。不要在新库提前注册账号或生成首码。首次切换时需短暂停服，旧容器停止后才复制数据。

1. 发布脚本在一次性容器内完成 Alembic 迁移。仅单容器升级才只读挂载旧数据卷，在本机新建 `dlut-devzone-aio-pre-pg-*` 快照卷。快照含私有数据，按生产备份管理。
2. [导入入口](../backend/app/db/import_sqlite.py) `python -m app.cli import-sqlite` 检查五个 SQLite 库，将账号、邀请码、有效登录摘要、对话、偏好和关注写入 PostgreSQL。旧对话归入 `default`。保留学校会话卷，原课表快照和待确认操作不导入，课表同步需要重新授权。
3. 通知以静默版本写入，匹配当前模型、内容摘要和位置的向量可复用。旧附件只保存编号和名称，后续从每篇最新原文补齐下载链接。导入不调用模型。上线后 Worker 依配置进行正常的规则、事项、附件和向量处理。
4. 发现待处理的旧队列、非空目标库或导入错误时停止切换。导入事务失败会回滚，部署脚本尝试恢复旧服务。若导入已提交而后续探活失败，应先核对数据库与回退期间的写入，再安排重试，禁止直接覆盖已有记录。

首次发布后核对迁移汇总、应用健康、登录页及 Worker。保留旧容器和备份至验收完成，不要把备份复制到开发机或提交到仓库。

### 升级到 Python 后端

升级前备份 PostgreSQL 和文件卷。数据库早于 `add_agent_checkpoints` 时，先用该过渡版本对应的受限入口发布经过签名的过渡镜像并确认健康，再安装本版受限入口。已处于 `add_agent_checkpoints` 或 `remove_qq` 的部署可直接更新入口。切换到 Python 后端前，从服务器的 `agent.env` 移除旧机器人令牌配置。API 和 Worker 使用 Python 后端镜像。学校会话继续使用原卷路径及 `session.json` 格式。

对于已有 PostgreSQL 多容器部署，入口在停服前运行 `python -m app.cli migrate --preserve-rollback`。Python 候选支持上述两个版本，切换过程保留当前版本和旧表，失败时可直接重启上一组容器。全新部署和从 SQLite 首次升级直接使用 `remove_qq`。

验收通过且回退窗口结束后，管理员安排短暂停服，备份数据库和文件卷，以当前后端镜像及数据库配置运行 `python -m app.cli migrate`，再重启 API 和 Worker。`remove_qq` 永久删除机器人绑定、对话和回执。执行后若需要恢复依赖 QQ 表的旧版本，应按备份恢复流程处理当前写入和原数据库。

### 通知问答模型（可选）

管理员在服务器上单独配置模型。模型密钥只保存在服务器，不写入仓库、Actions Secrets、镜像或发布包。

在 root 的私有目录中准备 `/root/agent.env`，使用 LF 换行，直接填写值，不加引号或 `export`。用对应平台的密钥替换占位符。

```dotenv
LLM_API_KEY=<模型密钥>
LLM_BASE_URL=https://api.deepseek.com/anthropic
LLM_MODEL=deepseek-flash
NOTICE_MODEL_PROVIDER=ollama
OLLAMA_BASE_URL=http://<容器可访问的宿主机地址>:11434
```

前两项必填。服务使用 Anthropic Messages 协议，基础地址可以带或不带末尾的 `/v1`。`LLM_MODEL` 省略时使用 `deepseek-flash`。

网页默认运行语义 Router。远端分类复用 `LLM_MODEL`、Messages 连接和整轮超时，可用 `LLM_ROUTER_MODEL` 指定其他分类模型。在线 RAG 使用 Ollama 重排。重排暂时不可用或设置 `NOTICE_RERANK=false` 时沿用融合顺序。

仅在当前 Messages 端点通过文档引用的流式和非流式验收后，追加 `LLM_NATIVE_CITATIONS=true`。DeepSeek 默认模式继续使用文本编号。更改容器上的模型前，按隔离验收流程检查问答和 Worker 的结构化工具调用。

CozeLoop（扣子罗盘）默认关闭。`agent.env` 只接受本节列出的字段。预检会拒绝遗留的 `LANGSMITH_*` 配置。

启用前按 [在线问答追踪](../README.md#cozeloop-在线问答追踪) 确认采集范围，按需追加以下配置至 `agent.env`。访问令牌须独立且有目标空间的 Trace 上报权限，不加 `Bearer`。容器需能出站访问 API 根地址，生产环境只接受 HTTPS。不要保留空白占位行。

```dotenv
COZELOOP_TRACING=true
COZELOOP_PROJECT=dlut-devzone-aio
COZELOOP_ENVIRONMENT=production
COZELOOP_WORKSPACE_ID=<数字空间ID>
COZELOOP_API_TOKEN=<独立个人访问令牌>
COZELOOP_API_BASE_URL=https://api.coze.cn
COZELOOP_TRACING_SAMPLING_RATE=1
```

项目和环境标签均可省略，生产镜像默认上报 `dlut-devzone-aio` 和 `production`。同一镜像部署到预发布环境时应显式填写 `COZELOOP_ENVIRONMENT=staging`。重新发布后用一轮网页问答检查目标空间的 `agent.chat` 和子 Span，按 `project`、`environment` 筛选。采样率接受 0 到 1，省略时全量。停用时移除这组配置并重新发布。追踪失败只记录固定提示，不影响问答和健康检查。

Ollama 在宿主机独立运行，先拉取 `qwen3-embedding:0.6b` 和 `qwen3:4b`。容器内的 `127.0.0.1` 指向容器自身，因此容器部署时用 `OLLAMA_HOST` 绑定容器可达的宿主机私有接口，再把该地址写入 `OLLAMA_BASE_URL`。用 API 或 Worker 容器请求该地址的 `/api/version` 验证连接。开发环境的 API 与 Ollama 都在同一宿主机时，默认使用 `http://127.0.0.1:11434`。使用云端入口时，设置 `NOTICE_MODEL_PROVIDER=siliconflow` 和独立的 `EMBEDDING_API_KEY`，由硅基流动提供 `BAAI/bge-m3` 嵌入及 `BAAI/bge-reranker-v2-m3` 重排。

以 root 执行以下命令，`deploy` 组应仅包含部署账号。

```bash
install -o root -g deploy -m 0640 /root/agent.env /etc/dlut-deploy/agent.env
```

预检拒绝符号链接、非 root 所有、权限不符或包含额外变量的配置。服务器上的部署脚本在创建容器时通过 `--env-file` 传入配置，更新后重新发布才会生效。回滚会恢复旧容器创建时的配置。未安装此文件时仍可发布并使用普通通知检索，登录后提交符合当前会话版本的提问时返回 HTTP 503 和业务码 `160002`。健康检查不调用模型。

后台每 5 分钟检查通知。附件写入独立的 `dlut-devzone-aio-files` 卷，挂载到 `/files`。原站验证受阻时保留下载入口，只有允许检索的公开正文和附件片段进入编码。pgvector 保存 1024 维向量。Worker 在启动后重新排队旧模型和缺失的向量，本轮查询仅使用匹配模型的向量。向量服务不可用时保留关键词检索，文件解析异常不阻塞新通知。

回退到尚无向量重建检查的旧镜像时，容器回退不会恢复已替换的 BGE-M3 向量。若要在回退时保持云端语义检索，先用本版 Worker 切到 `NOTICE_MODEL_PROVIDER=siliconflow` 并完成旧模型向量重建，再运行旧版。紧急回退时仍可使用关键词检索。

## 学校会话与旧版升级

服务按需使用已有的学校统一认证 Cookie 续期，无需校园密钥。学校要求重新输入密码、短信或设备验证时，由用户本人完成。重建容器后会从数据卷的 `users/<UUID>/session.json` 恢复学校会话和下次续期时间。

从密码托管版升级时，管理员按上文更新服务器上已安装的 `scripts/deploy.sh`，停用并移除旧的 `/etc/dlut-deploy/campus.env` 和相应的密钥副本。手动发布工作流不会替换服务器上的脚本。新版启动时会删除用户目录中的 `credentials.enc` 及其写入临时文件，保留学校会话。此清理在健康检查前执行，回滚容器不会恢复已删除的文件。

旧容器与备份可能仍含密钥或旧凭据。回滚到旧版时应使用不带校园密钥的容器，不要恢复旧凭据。验收时确认原会话可继续使用、学校要求重新验证时出现对应表单、退出大工后不会自行登录。

## 手动发布

在 GitHub → Actions → Deploy → Run workflow 中选择 `main`。首次验证 ACR 时勾选 `prepare_only`，服务器完成验签和预拉取，原容器继续运行。正式切换时按默认值运行，工作流按顺序预检、构建和推送、签名和发布，正在执行的部署不会被新一次运行取消。

- 同架构 Runner 按锁文件构建 frontend、backend 和 gateway，完成测试和镜像验收后推送到 ACR。推送步骤记录三个镜像的实际摘要，签名任务对包含提交、仓库路径、架构和摘要的文本清单生成构建证明。
- ACR 保存镜像。GitHub 构件保存文本清单与证明，期限为一天。镜像保留策略需覆盖部署和回退窗口。
- 只有签名任务获得 OIDC 和构建证明写权限。SSH 严格核对固定主机记录。预拉取命令为 `prepare <40 位小写提交 SHA>`，发布命令为 `release <40 位小写提交 SHA>`。标准输入依次为十进制证明长度及换行、对应字节的 JSONL 证明和镜像清单。证明上限 4 MiB，清单上限 4 KiB。
- 服务器用 [gh attestation verify](https://cli.github.com/manual/gh_attestation_verify) 离线核对清单、`aimmetal-tech/dlut-all-in-one`、`.github/workflows/deploy.yml`、`refs/heads/main` 和指定提交。然后根据管理员配置的仓库逐一按 `sha256` 摘要拉取并验证镜像。三只镜像就绪后才停止旧服务。现有签名证明在允许范围内可被重放，继续保护 main 和工作流的写入权限。
- 网关 `dlut-devzone-aio` 使用 nginx 用户，仅发布 `127.0.0.1:3000`。另三个容器名带 `-web`、`-api`、`-worker` 后缀，以非 root 身份运行。仅 API 和 Worker 接收模型及数据库配置。API 和 Worker 共用后端镜像，Next.js 与网关没有数据库或学校会话卷。
- 受限入口核对全部镜像的来源、角色、SHA 及运行用户。已有 PostgreSQL 部署先检查当前数据库版本，再创建候选组和停止旧入口。首次部署在启动新组前运行后端镜像中的 `python -m app.cli migrate`。迁移核对旧表结构及版本，在同一事务中登记 Alembic 基线。不要手动 stamp 未核实的数据库。
- 按 API、前端、Worker、网关的顺序启动并检查各容器。Worker 先连接数据库、写入心跳，入口的 `/api/health` 和 `/sign-in` 通过后才开始同步和处理队列。启动失败时记录失败容器的状态、退出码和 OOM 标记。迁移或启动失败会清理候选组，恢复所有重命名为 `-previous` 的旧容器。支持从单容器首次升级。回退不会回滚数据库写入，后续数据库迁移需要保持向后兼容。
- 在启用 cgroup v2、systemd 和 CPU、内存委托的 Rootless Docker 主机上，可由管理员设置 `/etc/dlut-deploy/worker-limits`，所有者为 `root:deploy`，权限为 `0640`。文件格式为单行 CPU 核数和内存 MiB，例如 `0.50 320`。限制仅应用于新创建的 Worker 容器，并关闭该容器的 swap 额度。[Rootless Docker 资源限制说明](https://docs.docker.com/engine/security/rootless/tips/#limiting-resources)
- 命名卷 `dlut-devzone-aio-data` 挂载到 `/home/node/.local/share/DLUT-DevZone-AIO`。首次使用需要在服务器版工具箱里登录学校账号。切换版本不会删除数据卷，也不会回滚卷内数据。不要同时启动两个使用这一数据卷的实例。

在服务器本机执行 `curl -fsS http://127.0.0.1:3000/api/health`，应返回 `{"ok":true}`。该接口只检查 API 内部运行进程、数据库、Alembic 基线和向量扩展。单独请求它不会检查前端或 Worker，也不会访问学校或读取会话。如果预检失败，先检查 deploy 的用户级 systemd 服务、权限、主机记录和端口占用。如果验签失败，核对仓库、分支和可信根，禁止跳过验签。若自动回滚失败，用管理员账号核对各组容器的运行状态及端口占用，再恢复已知可用的版本。

## 首次创建工具箱管理员

仅在数据库中没有工具箱账号时，在服务器的管理员终端运行以下命令。它使用现有 deploy 用户的 Rootless Docker，不需要修改 SSH 强制命令，也无需新增 GitHub Secret。

```bash
runuser -u deploy -- docker --host "unix:///run/user/$(id -u deploy)/docker.sock" exec dlut-devzone-aio-api python -m app.cli invite
```

1. 在工具箱登录页选择「邀请注册」，用刚才生成的首码设置自己的用户名和密码。首码只允许创建一个管理员，7 天有效，重新签发会让旧首码失效。不要把首码放入公开日志或仓库。
2. 管理员在「个人生活 → 工具箱账号」生成、复制或撤销邀请码。普通邀请码只能注册一个普通账号，7 天内有效，完整内容仅在生成时展示。
3. 每位用户在面板中选择「大工统一登录」完成学校验证。退出工具箱仅结束当前浏览器的站点登录。如需清除本人学校会话，先在账号管理页退出大工账号。

备份时停服并分别保留 PostgreSQL 逻辑备份、`dlut-devzone-aio-files` 附件卷和 `dlut-devzone-aio-data` 学校会话卷。数据库、附件与会话应按同一恢复点恢复。回退时只允许一组服务访问学校会话卷。

本地开发环境使用独立的数据库。在项目目录运行 `pnpm run invite` 取得本机首码。不要把本机邀请码用在服务器。

## 本地检查

在有 Docker 访问权限的 Linux 或 WSL 中，从仓库根目录执行。`build` 为测试镜像，其余三个为发布镜像。`tests/image.sh` 从网关镜像名和标签推导 `-frontend` 和 `-backend` 镜像，使用隔离网络、临时卷和随机回环端口。

```bash
actionlint .github/workflows/deploy.yml
shellcheck -x scripts/*.sh tests/*.sh
bash tests/deploy.sh
docker build --target build -t dlut-devzone-aio:test .
docker build --target frontend -t dlut-devzone-aio-frontend:check .
docker build --target backend -t dlut-devzone-aio-backend:check .
docker build --target gateway -t dlut-devzone-aio:check .
bash tests/image.sh dlut-devzone-aio:check dlut-devzone-aio:test
```

部署模拟测试使用本地摘要和命令替身检查传输协议、错误输入、容器切换及回滚。正式 GitHub 签名和目标服务器的互通性在第一次手动发布时验证。
