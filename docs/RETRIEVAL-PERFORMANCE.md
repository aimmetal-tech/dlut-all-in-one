# 通知检索性能基线

2026-12-14 的 Baseline V1 固定为 `78977b31facebaa4aa4df120b00e401e8ee9adeb`。本机 Windows、Ryzen 7 8845H、Node 24.22.1。1,048 篇公开通知，2,424 个 1024 维 Float32 分片，编码版本 `siliconflow:BAAI/bge-m3:dense:1024:v1`。按日期和键倒序导出的文档 SHA-256 为 `f40a5a26637265ffa03f9fda6532ac186515192d916704cc9c41f82abac00be6`。按键及分片序号升序累加分片哈希、向量原始字节的 SHA-256 为 `bffaa50a180dc0947b5e553acc51fa39f914ea233eb6175582263a406587c988`。

## 本机复测

从项目根目录运行。首次备份必须具备原始公开库，后续只校验已有副本。基线固定在本机数据目录的 `benchmarks/baseline-v1/`，不含账号、会话或密钥。每个子进程使用独立的可丢弃副本。V1 直接读取 Git 对象，需保留上述提交。为问答固定北京时间 2026-12-14 14:30，保留真实超时与计时。

```sh
node scripts/benchmark-samples.mjs
node scripts/benchmark-retrieval.mjs baseline
node scripts/benchmark-retrieval.mjs compare
```

`baseline` 或 `candidate` 单跑一版。`compare` 按 1、3、5 倍逐组轮换先后顺序。扩容只复制公开数据，更新唯一键和分片哈希，沿用对应向量。单进程预热后循环 100 次，扩容组各 21 次。使用已有文档向量测精确扫描，BM25 循环使用前 21 个固定检索词。另按 1、2、4 个任务同时提交，各 5 批。保留旧快照并用另一连接切换向量版本再恢复，检查重建。样本序列依次记录 RSS、外部内存、ArrayBuffer（MiB）。Windows 进程 I/O 为读取、写入传输字节，含缓存，其他平台使用系统报告的块 I/O 次数。loopDelay 为单轮检索期间排队的 setImmediate 等待时间。

以下命令调用真实模型，产生费用。rank 仅使用向量模型，另两项需要 deepseek-flash 和独立的向量密钥。查询向量只通过内存传递。

```sh
node --env-file-if-exists=.env.local scripts/benchmark-retrieval.mjs rank
node --env-file-if-exists=.env.local scripts/benchmark-retrieval.mjs answers
node --env-file-if-exists=.env.local scripts/benchmark-retrieval.mjs http
```

rank 对 46 道非追问有据题和 18 道学院题使用同一批查询向量，逐题比对候选编号、排序、命中片段和送入生成的引用证据摘要。answers 使用固定 60 题，每批两题，记录找齐全部标注组的题数及最终判分。http 在回环端口对真实 handleChat 发起 30 次串行请求，每组取前 15 题交替，使用临时账号，含鉴权、持久化及流式传输，排除 Next.js 和学校后台同步。P50 取中位数，P95 取升序第 ceil(0.95 × n) 项。

## 原始测量与补测

原始 1 倍快照 P50/P95 为 160.5/198.9 ms，余弦扫描 9.2/13.5 ms，BM25 3.5/8.4 ms，状态检查 20.2/25.2 ms。60 题混合检索 450/788 ms，证据覆盖 Top 10 和 Top 20 为 51/52 和 52/52，自动判分 58/60。独立题 Recall@10 为校区 98.91%、学院 100%。原始 Next.js HTTP 首段 786/1185 ms，完整 1341/1976 ms。

优化前补测结果如下。峰值包含并发和重建，I/O 为热区间累计值。下表与后续同轮对照分开报告。

| 倍数 | 每次 CPU ms | 峰值 MiB | 热区读取 / 写入 MiB | 热快照命中 | 事件循环等待 P50 / P95 ms |
|---|---:|---:|---:|---:|---:|
| 1 | 138.75 | 339.1 | 2345.9 / 213.9 | 0/100 | 119.126 / 130.202 |
| 3 | 383.19 | 463.4 | 1477.5 / 134.8 | 0/21 | 350.243 / 357.454 |
| 5 | 647.333 | 581.8 | 2462.1 / 224.8 | 0/21 | 570.943 / 598.376 |
