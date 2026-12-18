# 大连理工大学开发区校区工具箱

在一个页面里查看校区通知、选课公告和软件学院的通知与文件。支持按来源筛选、搜索标题、预览正文和下载附件。配置智能助手后，还可以用自然语言提问，并从回答跳转到通知原文。

登录大工账号后，可查看个人课表、全校开课信息、培养方案完成情况，使用智慧学工和门禁服务。工具箱保存学校会话并在使用时按需续期，不保存大工账号密码。学校要求重新登录或验证时，请本人完成。

## 运行前准备

- 安装 Node.js 24、pnpm 12.6.0、Python 3.12、uv 和 Docker。使用同机 PostgreSQL 17 与 pgvector，生产环境数据库端口只在容器网络内可达。
- 读取通知和使用校内服务需要联网。校外访问教务、学工和门禁时，工具箱会自动切换到学校 WebVPN。

## 本地启动

在仓库根目录操作。首次安装时复制 `.env.example` 为 `.env.local`，将两处 `CHANGE_ME` 替换为同一个随机十六进制口令。模型配置可留空。

**已有实例升级**时保留原配置、数据库和文件卷。停止旧服务，备份数据库、学校会话和附件后再运行下列命令。`pnpm db:migrate` 会检查 `schema_migrations` 中的版本 1–5 和实际表结构，补齐缺失版本并登记 Alembic 基线 `legacy_5`。已有账号请跳过签发首码。生产环境仍为 SQLite 单容器时，先按[旧库升级说明](docs/DEPLOYMENT.md#从-sqlite-单容器发布到-postgresql)准备，单独运行 `pnpm db:migrate` 只处理 PostgreSQL。

```sh
pnpm install --frozen-lockfile
uv sync --project backend --frozen --python 3.12
pnpm db:start
pnpm db:migrate
pnpm run invite  # 仅空库首次注册管理员时执行
pnpm dev
```

`pnpm dev` 同时启动 Next.js、FastAPI、后台 Worker 和本地转发入口。浏览器使用 3000 端口。3001 和 8000 分别供前端、API 内部通信，均限回环地址。Web 接口使用 `/api/v1`，见[接口与业务码](docs/API.md)。

FastAPI 和 Worker 均使用 Python。Node.js 用于 Next.js、前端单测和本地命令编排，生产后端镜像只安装 Python 依赖。

打开 [http://127.0.0.1:3000](http://127.0.0.1:3000)，首次安装时选择「邀请注册」，输入终端输出的邀请码，创建第一个工具箱管理员账号。登录后即可浏览公开通知。查看课表等个人信息时，再选择「大工统一登录」。

「常规网页登录」遇到学校要求的图形验证时，密码框下方会出现验证码，填写后与学号、密码一起提交。「i大工同款登录」在独立步骤填写验证码。看不清或图片加载失败时，点击图片即可换一张。

管理员邀请码仅在尚无账号时签发，7 天内有效，只能使用一次。重新签发会使旧码失效。其他用户的邀请码由管理员在「账号管理」中生成。

开发数据库只监听 `127.0.0.1:55432`。之后启动时确认数据库运行，执行 `pnpm dev`。本机验证生产构建时依次运行 `pnpm build`、`pnpm db:migrate` 和 `pnpm start`。

## 可选配置

数据库连接由 `DATABASE_URL` 指定。下表中的可选配置写入 `.env.local`，修改后重启服务。

| 环境变量 | 用途 |
| --- | --- |
| `LLM_API_KEY`、`LLM_BASE_URL` | 同时配置后启用智能助手。模型服务需兼容 Anthropic Messages API |
| `LLM_MODEL` | 对话模型名称，默认使用 `deepseek-flash` |
| `LLM_ROUTER_MODEL` | 远端语义分类模型，留空时复用 `LLM_MODEL`。网页默认由 Router 将公开问答分给 RAG，将个人、任务和混合请求分给 ReAct |
| `LLM_ROUTER_LOCAL_DIR` | 可选的本地语义分类器目录，需安装 `uv sync --project backend --frozen --extra intent-local`。包含 `encoder.onnx`、`tokenizer.json`、`linear.npz` |
| `NOTICE_MODEL_PROVIDER` | `ollama`（默认）使用本地千问嵌入与重排，`siliconflow` 使用原云端 BGE-M3 嵌入与 BGE 重排 |
| `NOTICE_RERANK` | 网页 RAG 默认调用当前后端重排。设为 `false` 时使用融合顺序 |
| `LLM_NATIVE_CITATIONS` | 使用已通过文档引用验收的 Messages 端点时可设为 `true`，为网页新回答启用结构化引用 |
| `OLLAMA_BASE_URL` | 宿主机 Ollama 的地址，省略时为 `http://127.0.0.1:11434`。通知嵌入使用 `qwen3-embedding:0.6b`，留空或服务暂不可用时保留关键词检索 |
| `EMBEDDING_API_KEY` | 切到 `siliconflow` 时，向量和重排共用独立的硅基流动密钥 |
| `COZELOOP_TRACING`、`COZELOOP_WORKSPACE_ID`、`COZELOOP_API_TOKEN` | [在线问答追踪](#cozeloop-在线问答追踪)默认关闭。开启需设为 `true` 并填写数字空间 ID 和独立访问令牌 |
| `COZELOOP_CAPTURE_CONTENT` | 默认 `false`（仅报结构化元数据）；设为 `true` 时在 网页在线问答中额外上报 `input`/提示词/回答正文与工具入参出参（仍过滤密钥、Cookie 与浮点向量） |
| `COZELOOP_PROJECT`、`COZELOOP_ENVIRONMENT` | 追踪的项目和环境标签，默认项目 `dlut-devzone-aio`，本地默认 `development`，生产镜像默认 `production` |
| `COZELOOP_API_BASE_URL` | 默认使用扣子罗盘 API 根地址 `https://api.coze.cn` |
| `COZELOOP_TRACING_SAMPLING_RATE` | 按整次问答抽样，默认 `1` 全量，`0.1` 约为 10%，`0` 不采集 |

在宿主机启动 `ollama serve` 后，执行 `ollama pull qwen3-embedding:0.6b` 和 `ollama pull qwen3:4b`。在另一终端按正常方式启动工具箱。默认由前一个模型编码，后一个模型给通知候选排序。API 和 Worker 通过本机 HTTP 使用 Ollama，应用镜像只包含调用代码。切换到 `siliconflow` 后使用原来的云端入口。Worker 启动时将旧版向量加入重建队列，新旧模型的向量按版本区分。

服务每 5 分钟检查公开栏目，优先分析新通知。pgvector 按当前通知和嵌入模型版本检索。没有可用向量时仍能查关键词。

站内下载和后台归档遇到校方图形验证码时，自动在本次校方会话中取图、本地识别并提交，错误后换图重试；自动验证未通过时仍保留学校原站入口。归档默认在数据目录下的 `attachments/`，可用 `ATTACHMENT_DIR` 指定独立挂载点。相同内容只存一份，失效原件退出下载与检索。公开规则和安排的 PDF、Word、Excel 在本地提取，符合范围的片段可发给模型服务。名单、成绩和含个人标识的附件只归档。

登录大工后，可直接问助手“我是哪一级的？”“明天有什么课？”或“这个讲座和我的课表冲突吗？”。姓名和学号由服务端直接回答。对话模型会按提问需要收到入学年份或教务当前学期的课表摘要。问答记录保存在当前工具箱账号下，可在会话列表中切换和删除。

## 智能助手

网页智能助手使用 ReAct Agent。模型根据提问选择浏览列表、搜索通知、读原文、查个人资料或管理关注。网页可展开执行步骤。查询“最近有啥通知”默认按日期列出最新 10 篇，可以继续问“第二条具体怎么报名”。明确要求改写上一条公开回答时会复核引用，涉及个人资料的回答不能作为改写材料。

网页回答支持 Markdown 标题、强调、表格、列表和代码块，点击引用编号可查看原文。「新对话」会保留旧记录，首轮成功后会话自动以首问命名。桌面使用左侧会话列表，小屏点击「会话列表」。删除会话前会提示确认。

验证真实模型工具选择可用 `node scripts/backend.mjs replay replay agentic`，会产生对话及向量调用费用。

### CozeLoop 在线问答追踪

1. 按 [CozeLoop 授权说明](https://loop.coze.cn/open/docs/cozeloop/authentication-for-sdk) 获取目标空间 ID 和具有 Trace 上报权限的个人访问令牌（PAT）。单独签发令牌，不要复用模型或向量密钥。
2. 在本机 `.env.local` 填写 `COZELOOP_WORKSPACE_ID`、`COZELOOP_API_TOKEN`（只填令牌，不加 `Bearer`），设置 `COZELOOP_TRACING=true` 并重启服务。如需同时在 CozeLoop 中查看 `input`、提示词、回答正文与工具入参/出参，可额外设置 `COZELOOP_CAPTURE_CONTENT=true`（仍会自动过滤密钥、Cookie 与浮点向量）。
3. 默认全量采样。在同一网页会话提问后追问一次，在目标空间的 [Trace 列表](https://loop.coze.cn/open/docs/cozeloop/trace_integrate) 中查看两条 `agent.chat`。两轮的 `trace_id` 不同，`thread_id` 相同。

同一工作空间可按项目和环境筛选。服务端给每个 Span 设置 `service_name` 和 `tags_string.project` 为项目名，`tags_string.environment` 为环境名。使用 `channel=web`。项目和环境名以英文字母或数字开头，只使用英文字母、数字、点、下划线和连字符，最长 64 位。请勿填入凭据或个人资料。

在 Trace 列表用字符串字段 `project` 等于 `dlut-devzone-aio` 且 `environment` 等于 `production` 筛选生产数据，开发环境改选 `development`。其他项目需要按同样的字段名上报。标签用于检索，同一空间的访问权限保持不变。会话摘要包含项目、环境和渠道，切换后新 Trace 使用新分组，历史记录不补写。

服务端在问答结束后异步调用 `POST /v1/loop/traces/ingest`。上报失败不重试，不影响问答。自建服务请将 `COZELOOP_API_BASE_URL` 设为 HTTPS 根地址，不附加接口路径。本机调试也可使用 `http://127.0.0.1:8888`。

- `reason` 表示 Agent 的结束原因，`delivery` 表示服务端处理结果。网页 `saved` 表示保存成功，`conflict` 表示版本冲突。
- `agent.model` 记录轮次、决策、上游返回的 Token 用量和流式首个输出时间。根节点的 `first_visible_ms` 从本次问答开始计到服务端向网页发出第一段可展示的文字。检索工具下按实际执行情况查看 `bm25`、`bge-m3`、`semantic_search` 和 `rrf`，编码和关键词检索可并行。
- 仅上传匿名会话分组、工具名、耗时、数量、公开通知编号、排名分数及状态等结构化信息。不会上传问答正文、提示词、原始工具参数与结果、教务资料、查询向量或异常原文。删除网页会话后使用新分组，已上传的追踪按 CozeLoop 空间策略保留。

主动助手后台、离线回放与评测不参与。只想本机验证时运行 `pnpm test --backend tests/test_agent_trace.py`，使用临时数据库与本地模拟接收端，无需云端令牌。

## 主动助手

在网页说「下次学院统一代缴 CSP 认证费的时候提醒我，个人缴费的不用提醒」。明确的指令直接生效，回复「撤销」可在 5 分钟内撤销上次操作。要求不明确时助手会追问。「仅下一件」持续跟踪首件匹配事项的后续变化，直至办结、过期或撤回。

收件箱展示相关原因、下一步、时间及原文。本人必办、考试、已确认日程的重大变更、报名开放和 24 小时内截止优先推送。普通关注默认北京时间 09:00 和 18:00 汇总，最多三件一批。可按关注指定「命中即提醒」或「仅确认符合条件时推送」。未确定其他资格时，普通关注会提示核实。默认截止前 24 小时另提醒，22:00 至次日 08:00 安静，夜间紧急例外须本人开启。

登录大工并取得教务档案后，助手按学号前四位保存入学年份。退出大工、换号或确认会话失效后清除。课表需单独开启同步，只保留当学期必要信息，24 小时后或学期结束时失效。

延期、补充通知有明确关联时归入原事项，多个来源可以分别预览。已办事项只有在需要重新行动时才重新进入收件箱。清除主动助手数据会暂停推送并清除本人设置、快照、关注、建议和提醒记录，保留工具箱账号和网页对话。

「偏好与记忆」里的行为学习默认关闭。开启后，已识别的公开主题在最近 30 天内有 3 个不同日期的提问、搜索或处置记录时，会在站内提出关注建议。只统计主题和日期等计数信息，关闭即清除。忽略或标记不相关的主题在窗口内不再推荐。

管理员在「投递管理」核对样本、误判和投递异常。本人义务、本人考试和日程变更默认开启，其他个人规则先观察。平台回执、站内查看和处理分开统计。

事项抽取失败时，服务端写入 `notice_extraction_failed` 单行 JSON，包含通知编号、版本、抽取器版本、尝试次数、固定失败分类、暂停状态和最早重试时间（`retryAt` 为毫秒时间戳，暂停时为 `null`），不含正文、模型返回或异常原文。后台队列和全量补查共用重试计数，前两次失败后至少等待 1、2 分钟，第三次失败暂停该版本。通知换版、抽取器升级时可重新尝试；已成功的版本不重跑。排除故障后，管理员可在「投递管理 → 已暂停的事项抽取」对单条任务点击「重新排队」，重置尝试次数。这可能产生模型调用费用。兴趣建议只在站内展示。

已读只标记查阅，已处理停止当前待办。已报名或会参加单独记入日程。暂停关注会停止对应的站内提醒计划。模型只使用关注条件及公开通知复核匹配，偏好关键词只用于站内建议。

## 开发与部署

开发时可按[项目结构与 UI 数据流](docs/PROJECT-STRUCTURE.md)定位页面、请求和业务规则。交互与接口联调见 [UI 回归清单](docs/UI-COUPLING.md)。

`pnpm api:generate` 从 FastAPI 导出 OpenAPI 和 TypeScript 接口类型、业务码。更改契约后需同步提交生成文件。`pnpm test` 自动创建一次性 pgvector 容器，也可提供仅用于测试的 `TEST_DATABASE_URL`。测试通过临时 schema 隔离数据，校方和对话模型响应均为模拟。只运行后端测试可用 `pnpm test --backend`。`node scripts/backend.mjs proactive` 回放已标注的时效场景。提交前运行 `pnpm lint`、`pnpm build`，发布与回滚见[部署说明](docs/DEPLOYMENT.md)。
