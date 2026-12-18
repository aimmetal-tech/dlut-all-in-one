# Agent baseline-v3 评测

评测对象是 Git 提交 `3f41909` 的网页 Agent。v2 对照为 Git 标签 `baseline-v2` 指向的 `d00e0b54`。v2 的网页公开问答可配对对照。Router、个人教务、主动关注和学工工具在 v2 记为不适用。

## 语料和环境

- 两版使用 1,048 篇冻结的公开通知与 2,424 个正文分片。时钟固定为北京时间 2026-12-14 14:30。V2 内容摘要为 `f40a5a26637265ffa03f9fda6532ac186515192d916704cc9c41f82abac00be6`，BGE 向量摘要为 `bffaa50a180dc0947b5e553acc51fa39f914ea233eb6175582263a406587c988`。
- v2 使用 SQLite 和硅基流动 BGE-M3。v3 默认使用 PostgreSQL、Qwen3-Embedding 0.6B 和 Qwen3 4B 重排。控制组复用全部 2,424 段 BGE 向量，关闭 v3 重排。冻结快照含附件名，附件原件及全文提取要另做覆盖测试。
- 两版回答均调用官方 `deepseek-flash`。评测 v3 使用 FastAPI 的同源聊天和恢复接口，学校连接替换为模拟服务。关注仅写入当前评测的临时 PostgreSQL schema。v2 经过原版回答调用链，计时范围从调用回答到终止，省去站点登录和持久化开销。
- 测试主机使用 Windows、Node.js 24.22.1、Python 3.12.12、Ollama 0.40.13、RTX 4060 Laptop GPU。v3 运行在独立 pgvector PostgreSQL 17 容器。
- NDJSON 保留题号、模型用量、检索候选、可公开引用、工具步骤、审批结果和 Trace。CozeLoop 只上传选中的结构化 Trace，并验证根 Span 和预期子 Span。固定题库和评分入口位于仓库内。

## 指标定义

| 指标 | 计算方式 |
| --- | --- |
| Router | 140 道封存题，每类 20 道。报告准确率、Macro-F1、逐类 Precision/Recall 和混淆矩阵，超时及服务错误计入分母。 |
| 检索召回 | 对有依据题逐题计算 Top K 命中的必要证据组比例。组内任意一篇入选即命中，组和题各自等权。报告融合候选、重排后候选和进入回答的证据。 |
| 检索精确率 | Precision@K 的分子是前 K 条中有独立标注或被证据组确认的相关项，分母为 K。未判断候选单列，存在未判断项时该值表示精确率下界。 |
| 公开问答 | 同 60 道历史题，按事实、引用和附件要求评分。误答、错误、超时记失败，专门统计无据题。两版在组内交替先跑，追问使用各自的前置结果。 |
| Agent 工具 | 40 个场景。等价工具路径可通过。检查成功工具调用、必要参数、最终答案、引用、审批及数据库副作用。工具执行经过真实 Agent，教务和学工读取合成数据，学工提交使用演练。 |
| 耗时 | 服务端首段可展示内容、整轮完成和阶段 P50/P95。P95 使用最近名次。无正文的中断、错误不进入首段统计。审批前后使用独立 Trace，自动测试不引入人为等待。 |
| 成本 | 每次调用按上游返回的非缓存输入、缓存写入、缓存命中与输出分别计价。失败、缺失用量、重试不计为零，单列用量覆盖和预算预留。本轮 [DeepSeek 标价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) 峰时输入 ¥2、缓存命中 ¥0.04、输出 ¥8 每百万 Token，空闲时减半。[硅基流动 BGE-M3](https://www.siliconflow.cn/models/BAAI%2Fbge-m3) 为免费模型，本地 Ollama 耗时单列，未计电费和设备成本。 |

## 运行

使用单独的空白本地 pgvector PostgreSQL，配置 `TEST_DATABASE_URL`。模型配置沿用 `.env.local` 和环境变量。为 CozeLoop 准备可上报且具有 [`listLoopTrace` 读取权限](https://docs.coze.cn/cozeloop_spans_search) 的令牌。本次冻结语料默认在数据目录的 `benchmarks/baseline-v1`，v2 校验脚本会核对原始摘要。

```text
git worktree add --detach <v2-worktree> baseline-v2
pnpm --dir <v2-worktree> install --frozen-lockfile
node scripts/backend.mjs baseline_corpus <legacy> <qwen-snapshot>
node scripts/backend.mjs baseline_corpus <legacy> <bge-snapshot> --bge

node scripts/backend.mjs baseline router --run baseline-v3-router-pilot --pilot --budget 0.5
node scripts/backend.mjs baseline router --run baseline-v3-router --budget 2
node scripts/backend.mjs baseline rank --run baseline-v3-rank --budget 0.1 --snapshot <qwen-snapshot> --v2 <v2-worktree> --legacy <legacy>
node scripts/backend.mjs baseline rank --run baseline-v3-rank-bge --budget 0.1 --bge --snapshot <bge-snapshot> --v2 <v2-worktree> --legacy <legacy>
node scripts/backend.mjs baseline pair --run baseline-v3-pair --budget 6 --snapshot <qwen-snapshot> --v2 <v2-worktree> --legacy <legacy> --trace-cases D01
node scripts/backend.mjs baseline agent --run baseline-v3-agent --budget 8 --snapshot <qwen-snapshot> --trace-cases A17,A38
```

将标准输出重定向到工作区外的 NDJSON。先以 `--pilot` 验证问答、计费、混合工具和审批 Trace，再运行完整批次。为每次调用预留峰时费用，冒烟、重跑和后续批次预算总和不得超过本轮上限 ¥20。每条命令的 `--budget` 是该批次的上限。可用 `--cases` 指定题号。分开复跑追问时同时列出其前置题。检索的 `--judgments` 接受题号到 `{通知编号: 是否相关}` 的 JSON 映射。

用 `node scripts/backend.mjs baseline rescore --rank-input <NDJSON>` 对现有候选重新判分，无需重新请求模型或数据库。默认使用 `backend/datasets/baseline-v3-judgments.json`。候选相关性规则是能直接提供所问事实或入口，并与学期、地点和人群相符。

用 `node scripts/backend.mjs baseline trace-check --run <环境名> --trace-input <NDJSON> --trace-cases A17,A38` 对已上传 Trace 逐条回读，无需调用模型。

## Router 实测

| 意图 | 正确 / 样本 | Precision | Recall |
| --- | ---: | ---: | ---: |
| 公开问答 | 20 / 20 | 100% | 100% |
| 个人 | 20 / 20 | 80% | 100% |
| 办理 | 15 / 20 | 100% | 75% |
| 混合 | 19 / 20 | 95% | 95% |
| 改写 | 20 / 20 | 100% | 100% |
| 直接答复 | 20 / 20 | 100% | 100% |
| 澄清 | 20 / 20 | 100% | 100% |

总准确率 **95.71%（134/140）**，Macro-F1 **95.66%**。办理被分为个人 4 次、混合 1 次，混合被分为个人 1 次。60 条个人、办理和混合样本中，0 条被送入公开 RAG。分类服务 P50/P95 为 614.38/1,087.61 ms，本批 140 次调用的已观察费用为 ¥0.09107。另有 7 题冒烟费用 ¥0.00456。

## 检索实测

72 道题中有 62 道有依据，10 道无依据。召回以 62 道题的必要证据组计。精确率使用 Q01–Q10 的人工相关性判断，合并两版与控制组的 Top 10 候选，按通知编号排序后标注，共 115 个题目–候选对。短列表按固定 K 作分母。

| 配置与阶段 | Recall@10 | Recall@20 | MRR | Precision@5（10 题） | Precision@10（10 题） |
| --- | ---: | ---: | ---: | ---: | ---: |
| v2 BGE-M3 融合 | 98.39% | 99.19% | 0.9059 | 22% | 11% |
| v3 默认，重排前 | 99.19% | 99.19% | 0.8836 | 24% | 12% |
| v3 默认，重排后 | **100%** | **100%** | **0.9188** | **24%** | **12%** |
| v3 BGE-M3，关闭重排 | 98.39% | 98.39% | 0.8898 | 22% | 11% |

v2 实际送入回答的证据组 Recall@10 为 98.39%。v3 默认实际送入回答的证据组 Recall@10 为 100%。默认组尝试 73 次重排，5 道题至少一次重排失败并使用原排序。混合样本 M04 的自习教室通知在 v2 落在 Top 10 之外，v3 能带入回答证据。控制组的结果说明当前差异涉及向量模型、重排和检索实现，不能单独归因给迁移 PostgreSQL。

全 62 道有依据题的 Precision@10 下界为 v2 13.06%、v3 重排后 13.39%。平均每题分别有 6.24 和 5.73 条 Top 10 结果尚未标注。上表精确率只使用候选已完全标注的 10 道题。

## 公开问答配对结果

| 指标 | v2 | v3 默认 |
| --- | ---: | ---: |
| 通过 | **57/60** | **53/60** |
| 有依据题通过 | 49/52 | 47/52 |
| 无依据题正确拒答 | 8/8 | 6/8 |
| 首段 P50 / P95 | 806 / 1,490 ms | 3,758 / 7,266 ms |
| 完成 P50 / P95 | 1,073 / 1,819 ms | 3,713 / 7,193 ms |
| Router / 回答请求 | 0 / 58 | 60 / 70 |
| 已观察云端费用 | ¥0.27692 | ¥0.39414 |
| 每题已观察云端费用 | ¥0.00462 | ¥0.00657 |

v3 的 7 个失败中，O08、M03、T05 没交付所需引用，O09、M05、N01、N03 返回 `160004`。T05 被分为澄清，O09 被分为个人查询。v2 的 D08、O10、M04 缺少必需引用。v3 的首段分母为 56，v2 为 60，完成耗时纳入全部 60 道题。v3 两次回答请求缺少上游用量，金额为按可观测部分计算的估计。两版的完整延迟包含不同边界，v3 经过 FastAPI，v2 使用原生产回答函数。

| Trace 阶段 | v2 单次跨度 P50 / P95 | v3 单次跨度 P50 / P95 |
| --- | ---: | ---: |
| 意图分流 | 不适用 | 649 / 1,016 ms |
| 混合检索 | 350 / 599 ms | 406 / 562 ms |
| 查询嵌入，包含在混合检索中 | 无独立计时 | 62 / 328 ms |
| 重排 | 不适用 | 1,359 / 2,203 ms |
| 读文 | 0.65 / 1.26 ms | 94 / 125 ms |
| 生成与补查模型请求 | 736 / 1,273 ms | 930 / 1,454 ms |

v3 的 6 道题触发从 RAG 到补查工具的移交。重排是中位单阶段耗时最长的环节。Router 的已观察费用为 ¥0.04007，回答与补查模型费用为 ¥0.35407。同一题可能有多次查询或模型请求，表内各阶段的 P95 使用本阶段跨度，无法按行求和得到整轮 P95。

## Agent 工具实测

| 场景 | 通过 |
| --- | ---: |
| 个人教务 | 8/8 |
| 学工查询 | 7/8 |
| 公开资料与个人任务组合 | 6/8 |
| 关注 | 3/8 |
| 审批和澄清 | 5/8 |
| 合计 | **29/40** |

7 个添加关注场景有 2 个完成并产生预期记录，单独的禁止关注场景通过。A35、A36 正确显示登录中断。A37 拒绝审批后没有提交，A38 确认返校和 A39 留校报备通过审批与参数校验。A40 的本科事假请求返回 `160004`，未进入审批。40 道题均没有触发校方写请求。10 道题设有明确参数断言，7 道满足参数断言，其中 3 道仍因关注状态未符合预期而整题失败。

工具任务的完成耗时 P50/P95 为 2,498/4,803 ms，首段为 2,578/5,266 ms（34 题）。每次 Router、对话模型和实际工具执行跨度的 P95 分别为 1,125、1,688 和 141 ms。工具是合成服务，不能用这 141 ms 估算校方 HTTP 延迟。工具批次的已观察云端费用为 ¥0.16311，4 次请求缺少用量。

## CozeLoop 回读及整轮费用

| 代表题 | 检查结果 | Trace ID |
| --- | --- | --- |
| Router 单题 | Router 和根 Span 均读回 | `953fc037303a1096523fddf8ebfdd4c5` |
| D01 公开 RAG | Router、嵌入、融合、读文和生成均读回 | `ef09f7cbf820e746100941405f8a30f2` |
| A17 通知与个人课表 | 检索、读文和课表工具均读回 | `4fb87e1e61600fd14b7fddb335c4ae78` |
| A38 确认返校 | 审批前后两段 Trace 均完整读回 | `c12d8ecef3a5ab07787ca1e11a6ab168`、`63e9b3e182fb5785ea0b465cfac4e30d` |

首轮批量回读时，A38 审批前的部分 Span 尚未可查询。随后用已保存的 Trace ID 逐条查询，所有代表性根 Span 和子 Span 均读回，期间未重新调用模型。

正式 Router、配对问答和工具批次合计已观察云端模型费用 **¥0.92523**。计入冒烟、一次中断的配对批次和工具初测后，累计可核算费用 **¥1.93938**。首次配对在 Windows 输出特殊字符时中断，丢失了当题的用量记录。即使将该中断批次按全部 ¥6 上限计入，并把其他缺失用量按预留额计入，整轮预算仍低于 ¥20。
