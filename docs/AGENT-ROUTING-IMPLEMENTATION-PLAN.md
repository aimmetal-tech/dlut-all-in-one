# Agent 可靠性与网页分流实施计划

完善 ReAct 交付前的证据补查、共用模型客户端的有限重试和网页原生引用，并实现流程图中的网页请求分流。Router 通过语义意图分类将公开问答交给 RAG，将个人查询和任务交给 ReAct。两个流程共用 Harness 上下文并返回网页，各项分别验收。[评测基线](RAG-COMPARISON.md#2026-12-18-python-版对照)

## 目标一：让 Harness 把可补救的问题反馈给模型

### 已确认的问题

E03 询问四级停止入场时间。模型在两次 `search_notices` 后写出「09:00 起禁止入场」，但没有调用 `read_notice`。这时已有候选，尚无可引用的已读证据。交付校验直接将草稿替换为「暂未找到」并保存，模型没有机会补读。[E03 题目](../backend/datasets/browser-samples.json) · [当前交付校验](../backend/app/modules/agent/tools.py#L510)

当前判断还把句尾问号当成澄清信号。模拟调用中，将同一条未核验的事实写成问句就能通过无证据判断。工具失败已有 `tool_result` 反馈，最终引用缺失或无效会终止本轮。现有学期补查需要已经选入证据，无法处理 E03 这种只搜未读的情况。[工具结果回传](../backend/app/modules/agent/runtime/runtime.py#L263) · [学期与引用检查](../backend/app/modules/agent/retrieval.py#L235)

### 开发方向

- 让交付校验能够明确决定交付、继续补救或结束。区分「有候选但尚未读文」「证据已读但引用缺失或无效」和「没有足以支持结论的资料」。澄清通过明确的回复意图识别，句尾标点只参与文本呈现。
- 对可补救的草稿，把失败原因、可核对的候选 `key` 或已读来源，以及允许的下一步送回同一轮模型循环。以 E03 为例，提示模型先用 `read_notice` 核对 `campus/9893` 再作答。有合格的已读资料时，允许模型重新组织答案和引用，交付时使用该轮生效的引用协议。
- 补救使用现有预算。最多 6 次模型调用，第 6 次只作答，补读须在第 5 次或更早发起。每次最多读 3 篇，每轮最多新读 5 篇。补救后的正文仍须通过原文版本和引用校验才交付。没有证据或补救额度耗尽时，由现有错误或无依据答复结束该轮。[运行时预算](../backend/app/modules/agent/runtime/runtime.py#L185) · [读文上限](../backend/app/modules/agent/retrieval.py#L150)

### 验收标准

- 用固定模型响应复现 E03。模型先只搜索并提交草稿，校验反馈促使它补读 `campus/9893`。网页最终收到并保存「09:00 起禁止入场」及可点击的对应引用，草稿中的未验证文本不会提前交付。
- 已读有效来源但草稿遗漏引用时，模型可在预算内补齐引用。无依据、引用来源已失效且无法重新核对、预算耗尽时，本轮按对应结果结束，引用校验始终生效。
- 真实澄清问题可直接交付。把未核验的事实写成问句仍须通过事实答复的证据检查。

## 目标二：在模型客户端重试瞬时请求失败

### 已确认的问题

模拟连接失败和 HTTP 503 时，当前客户端都只发出一次请求并抛出 `ModelError`。ReAct 随即终止，本地 RAG 回放把失败计为 `model-error`。D06 已召回正确的补退选通知，第二次模型调用失败后没有进入读文。逐题记录只有错误分类，无法还原 D06 具体遇到的上游故障。[模型客户端](../backend/app/modules/agent/runtime/model.py#L159) · [ReAct 错误处理](../backend/app/modules/agent/runtime/runtime.py#L245) · [离线回放](../backend/scripts/replay.py#L182)

### 开发方向

- 在共用模型客户端处理重试，首批覆盖已经复现的连接失败和 HTTP 503。每次逻辑调用最多追加一次请求，重发同一个模型输入，沿用已完成的搜索与工具结果。把 ReAct 的模型轮次和实际发出的模型请求数分别统计。
- 重试和等待使用本轮剩余时间，遵守现有外层 90 秒时限。鉴权失败、余额不足及用户取消时终止。首版从收到模型正文前的失败入手，避免重发已经交付了部分内容的请求。
- 记录错误类别、尝试次数和重试结果，供本地评测与线上追踪定位。诊断元数据仅包含状态和计数。

### 验收标准

- 模拟连接失败或 503 后恢复，客户端共发出两次模型请求，第二次使用相同输入并成功推进当前轮。重试前后，已经完成的检索、读文和业务工具执行次数保持一致。
- 连续失败、剩余时间不足、余额不足或取消时，按各自终止条件结束，调用次数可核对。已开始交付正文的请求失败时，不会产生重复的正文增量。
- 用同一公开通知快照回放 60 道固定题，并重跑 8 轮网页验收。报告通过率、模型失败数、补救成功数、实际请求次数和时延，再抽查 CozeLoop 的最终正文与尝试次数。[回放和浏览器验收](RAG-COMPARISON.md#当前版本回放)

## 目标三：用 Messages API 原生引用渲染网页来源

### 当前链路

模型把 `[1]` 写进普通文本，Messages 解析器只保留文本块的 `type` 和 `text`。后端从正文提取编号，校验它对应本轮已读且当前有效的通知，再通过网页流的 `done.data.sources` 返回来源。网页把正文中的 `[1]` 渲染成通知预览按钮。CozeLoop 根 Span 的 `citations` 来自这些来源的编号和通知标识。[模型解析](../backend/app/modules/agent/runtime/model.py#L90) · [引用校验](../backend/app/modules/agent/retrieval.py#L267) · [网页流与追踪](../backend/app/modules/agent/service.py#L293) · [网页渲染](../frontend/src/features/assistant/agent/chat.tsx#L98)

这里的「站内文档」指工具箱已经读取的学校通知正文和符合现有规则的公开附件片段。以 E03 为例，工具箱把读到的 `campus/9893` 正文作为 `document` 块传入 Messages。Anthropic 可在回答文本块上返回 `char_location`，给出该文档下标和原文字符范围。工具箱据此定位站内通知并显示引用按钮。客户端可以直接传入文档，不需要启用 Web Search。[Anthropic 文档引用](https://platform.claude.com/docs/en/build-with-claude/citations)

Anthropic 也支持调用方传入 `search_result` 块，将自有搜索或 RAG 的结果作为证据，引用类型为 `search_result_location`。供应商内置联网搜索的引用为 `web_search_result_location`。本计划采用 `document` 引用，复用现有 `search_notices → read_notice` 流程。DeepSeek 公开契约支持文本 `document` 输入，当前说明的引用输出类型是 `web_search_result_location`。默认模型是否能返回站内文档的 `char_location` 仍待实测。[Anthropic 搜索结果引用](https://platform.claude.com/docs/en/build-with-claude/search-results) · [DeepSeek Messages 响应契约](https://api-docs.deepseek.com/api/create-message)

### 开发方向

- 将本轮已读且通过校验的通知证据作为启用 `citations.enabled` 的文档块提交。后端记录每次模型请求的文档顺序与本地通知和版本的映射。以 Anthropic 为例，`document_index` 对应当次请求中的文档顺序，字符范围指向源文档。引文在答案里的归属由返回的文本块确定。[Claude 原生引用](https://platform.claude.com/docs/en/build-with-claude/citations)
- 保留非流式响应的 `content[i].citations`。流式响应按事件的块索引将 `citations_delta` 汇入对应文本块。交付前校验引用类型、文档映射、引用范围与通知版本，形成供前端消费的结构化引用数据。保留本地来源关系和版本校验，以支持现有通知预览、附件入口和历史读回。[Claude 流式消息](https://platform.claude.com/docs/en/build-with-claude/streaming)
- 前端依据结构化引用及其所属文本块，在相应正文位置渲染引用按钮和显示编号。新回答正文里的普通 `[1]` 只作为文本或 Markdown 处理。已保存的旧会话继续使用原有文本和来源字段读回。
- 上线前用选定供应商和模型完成真实文档引用验收。项目当前默认 `deepseek-flash`。DeepSeek 的 Messages 文档仅为其内置 Web 工具说明了 `content[i].citations` 输出，不能据此认定本项目传入的通知文档可得到原生文档引用。若当前供应商无法返回项目所需的引用，上线依赖选定并验证兼容的供应商或模型。[DeepSeek Messages 兼容说明](https://api-docs.deepseek.com/guides/anthropic_api) · [DeepSeek Messages 响应格式](https://api-docs.deepseek.com/api/create-message)

### 验收标准

- 使用两篇已读通知进行真实流式测试。上游回复正文没有手写编号，后端能够还原文本块与各自的引用。网页在正确的位置显示引用按钮，点击打开对应通知，刷新后保留正文、位置和来源关系。
- 使用等价的非流式响应验证渲染一致。正文里的普通 `[1]`、代码里的方括号和 Markdown 链接均不会被识别成新链路的通知引用。旧会话的原引用仍能打开。
- 上游缺少有效引用、索引越界或来源版本失效时，前端不生成引用按钮。需要引用的公开事实由后端触发补证或返回无依据结果。CozeLoop 记录交付时实际采用的通知来源。

## 实施计划

基于 `main` 的 `6a2f7c5` 制订。建议先分别完成交付校验和模型请求重试，再让网页分流和独立重排走通，最后将 RAG 与 ReAct 的交付接入原生引用。供应商能力验证可以提前并行。若默认模型无法提供文档原生引用，证据补查、重试和网页分流可以先验收，原生引用使用兼容模型在隔离环境验证。

### 一、在 ReAct 循环内处理可补救的草稿

当前 `RuntimeHooks.validate_final` 用返回字典表示交付，用 `None` 表示继续。只有学期补查分支会写入新消息，直接答复和审批恢复也走同一个交付入口。先把处理结果明确为「交付」「补查」「终止」，由运行时统一决定下一步。补查结果携带固定原因、允许的动作和本轮可用的候选或证据编号。运行时将草稿和补查指令作为一对 Messages 消息加入当轮上下文，延续原来的检查点、轮数和工具结果。终止继续使用现有错误或无依据答复。直接答复由服务端标识，审批通过的业务动作不因补查再次执行。[运行循环与恢复](../backend/app/modules/agent/runtime/runtime.py#L174) · [交付校验](../backend/app/modules/agent/tools.py#L510)

| 交付前看到的情况 | 处理规则 |
| --- | --- |
| 有候选，但还没有读到可用证据 | 从本轮有效候选或明确指定的历史引用中挑出最多三个可读 key，提示只用 `read_notice`，执行时仍检查原有学期、来源、版本和读文上限。 |
| 已读证据有效，但草稿漏引或引用了错误编号 | 给出本轮仍然有效的来源编号，让模型重写。还有一轮即可补写，第 6 次只作答也能完成。 |
| 只引用了错误学期或已经失效的来源 | 合并到同一个补查决策。排除失效版本，有其他合格候选才继续读。首版沿用现有按 key 复用规则，不用新版本替换已读内容。 |
| 候选、可用证据或对应预算耗尽 | 结束补查。缺资料保留当前无依据答复，有事实草稿但引用始终无效时使用现有失败结果。通知库异常、校园身份变化沿用现有业务错误。 |
| 模型要向用户澄清 | 用终答的明确标记指出缺少的查询条件。Harness 按现有引用、事项和学期上下文核对该条件，交付时去掉标记。对已能确定对象和事项的事实问答继续检查证据，包括写成问句或加了澄清标记的草稿。 |

第 5 次及之前可以发起补读，读完仍能在第 6 次作答。因此只剩第 6 次时仅修订有证据的答案。补读轮只开放并校验允许的只读工具和候选，补写轮仅生成文本。搜索、已读取记录、工具回执和选入证据沿用本轮状态。保留直接通知列表、形策固定规则、纯个人资料、关注回执及考试附件提示的原有交付条件。混合事实仍按其公开依据核验。[读文限制与学期检查](../backend/app/modules/agent/retrieval.py#L150) · [直接答复分支](../backend/app/modules/agent/tools.py#L327)

用 E03 固定响应走通「两次搜索 → 草稿缺证据 → 第 4 次补读 `campus/9893` → 第 5 次交付 09:00 和引用」。分别断言 NDJSON 首条正文是通过校验的回答、当前会话只保存一条答复、引用可回读。补测第 5 次补读和第 6 次只补写、问句绕过、有效澄清、撤稿或换版、无候选、预算耗尽。复用登录和审批测试，核对暂停恢复、并发确认和重答不会重复产生写入。[接口测试入口](../backend/tests/test_contract.py#L526) · [审批运行时测试](../backend/tests/test_agent_runtime.py#L125)

### 二、在共用模型客户端限定可重试的请求

在 `AnthropicMessagesProvider.complete` 构造一次请求体，仅对建立连接失败（含连接超时）或读取正文前的 HTTP 503 追加一次 HTTP 尝试。每次逻辑模型调用至多追加一次，使用短等待。从调用入口传递现有超时的单调时钟截止时间，并用剩余时间约束等待和请求。网页和离线回放沿用 90 秒，Worker 的结构化抽取沿用 30 秒和现有任务重排规则。网页从登录或审批恢复时沿用该次 HTTP 流的时限，检查点中的逻辑轮数继续累计。[共用客户端](../backend/app/modules/agent/runtime/model.py#L159) · [网页时限](../backend/app/modules/agent/service.py#L255) · [回放时限](../backend/scripts/replay.py#L132) · [抽取时限](../backend/app/modules/proactive/facts.py#L53)

收到正文或工具参数后发生的读取失败、输出截断、格式错误、鉴权失败、余额不足及用户取消均沿现有终止路径处理。直接在模型客户端重复相同请求，运行时既不会重走工具，也不会重放补救前的草稿。测试要验证同一请求体、已完成工具调用次数、取消和失败后无重复正文。D06 的真实上游错误仍未知，使用模拟故障验证覆盖范围，重跑 D06 看实际结果。

将逻辑轮数与实际 HTTP 请求数分开。ReAct 的 6 个逻辑轮最多发出 12 次请求，仍受整段处理时间约束。每次请求记录稳定故障分类、是否重试、结果和上游实际返回的用量。取消、耗尽预算和最后失败也记录已发生的尝试。只有上游返回用量的请求计入 `usageCalls`。修正 `ObservedModel` 依赖 assistant 消息数推算轮次的方式，使用实际轮序。在回放逐题和汇总记补查数、补查后交付数、请求失败类别和次数。新增诊断字段只有状态和计数。[网页模型观测](../backend/app/modules/agent/service.py#L179) · [CozeLoop 用量](../backend/app/modules/agent/cozeloop.py#L173) · [离线计数](../backend/scripts/replay.py#L36)

用模拟 HTTP 传输覆盖连接失败/503 后恢复、连续失败、余额不足、剩余时间不足、等待时取消及 SSE 收到内容后失败。用已有 CozeLoop 模拟端点核对成功和终止时的尝试次数，用事项抽取测试核对强制工具选择和后台异常分类。[模型测试](../backend/tests/test_agent_model.py) · [追踪测试](../backend/tests/test_agent_trace.py) · [离线回放测试](../backend/tests/test_offline_replay.py)

### 三、按验证过的供应商启用网页原生引用

**先验证上游。** 用同一对公开通知，分别请求 SSE 和 JSON，检查确实返回来自请求内文档的 `char_location`、文档下标及源文范围，并验证一次含站内工具的多轮 Messages 请求。DeepSeek 文档支持用文本 `document` 做问答，其文本块响应只说明了 Web 工具来源的引用。本项目使用的模型组合仍待实测。若默认模型未通过，前两项照常交付，第三项使用兼容模型在隔离的 API 环境验收。生产切换另行决定。生产 API 和 Worker 共用模型配置，供应商切换若涉及 Worker，需要同时验证强制工具调用与事项抽取再切换。[Anthropic 引用](https://platform.claude.com/docs/en/build-with-claude/citations) · [DeepSeek 兼容说明](https://api-docs.deepseek.com/guides/anthropic_api) · [DeepSeek 响应契约](https://api-docs.deepseek.com/api/create-message) · [部署配置](../scripts/deploy.sh#L17)

1. **构造当次请求的证据。** 让在线 RAG 的最终证据、`read_notice` 已验证的证据和 `get_previous_answer` 重新核验后的证据共用原生引用构造。RAG 沿用自身合计文本预算，`read_notice` 沿用正文 12,000 字及已解析公开附件 3,000 字上限。保留定位所需的标题和附件位置。用同一份证据快照生成请求以及 `document_index → key、version、来源编号、实际发送文本` 映射，按实际消息文档顺序索引。候选片段仍用于挑选。教务、审批和其他私人工具结果沿原途径处理。保留检查点恢复所需的公开证据，续接时重核版本。改写直接列表时可重排已列条目，新增事实需先读原文，继续受 ReAct 的 5 篇上限约束。[固定 RAG 证据预算](../backend/app/modules/agent/rag.py#L58) · [读文结果](../backend/app/modules/agent/retrieval.py#L172) · [恢复状态](../backend/app/modules/agent/tools.py#L147) · [上条改写](../backend/app/modules/agent/tools.py#L471)
2. **解析并校验引用。** `runtime/model.py` 在 JSON 文本块保留 citations，在 SSE 按块索引合并引用增量。运行时把文本块和当次映射交给交付校验，分别核对类型、下标、源文范围及当前通知版本。学期校验用已验证的来源编号。源文字符范围用于服务端核验。答案锚点取自最终 Markdown 中引用所属文本块的末尾。公开事实缺引或错引走第一阶段的补查。直接列表用来源卡片，程序生成的考试附件提示直接生成本地锚点。[响应解析](../backend/app/modules/agent/runtime/model.py#L90) · [最终文本拼接](../backend/app/modules/agent/runtime/runtime.py#L203) · [学期与版本核验](../backend/app/modules/agent/retrieval.py#L235)
3. **在交付时保存锚点。** 建议增加可选 `citationAnchors: [{offset, numbers}]`，`offset` 为最终 `answer` 中从零开始的 UTF-16 偏移，`numbers` 指向已有 `sources[].number`。网页完成事件和历史 GET 返回同一锚点字段，`Turns.save` 写入现有 JSONB，无需数据库迁移。字段缺失的历史消息按旧编号渲染，`[]` 表示结构化模式且无行内引用。新轮次的普通 `[1]` 原样交给 Markdown。历史保留交付时的来源版本，预览仍走站内现有入口，后续改写和追问重新核对当前原文。[回合保存与事件](../backend/app/modules/agent/service.py#L121) · [历史接口](../backend/app/modules/agent/router.py#L95) · [前端事件类型](../frontend/src/lib/agent/chat.ts#L18)
4. **渲染整段 Markdown 并验证。** 在现有 Markdown 树里按锚点放置引用按钮，避免逐块解析把表格、格式或链接拆开。锚点落在代码、链接或 Markdown 语法边界时，放在相邻有效正文位置，避免嵌在链接里。复用来源卡片、通知预览、附件和群码。测试两个来源分块、多引和重复引用、中文及表情符号偏移、代码和链接、错误下标、版本变化、历史刷新和上条改写。更新 Tabbit 脚本实际点击行内引用并检查刷新后位置，CozeLoop 根 Span 核对的是最终采用的站内来源。[网页渲染](../frontend/src/features/assistant/agent/chat.tsx#L98) · [正文与锚点提交](../frontend/src/features/assistant/agent/use-chat.ts#L154) · [Markdown 测试](../tests/chat-sessions.test.ts) · [浏览器验收脚本](../scripts/agent-browser.tabbit.js)

### 四、实现网页 Router、RAG 和 ReAct 分流

网页 `/agent` 上的新请求当前默认启动 ReAct，固定单轮 RAG 通过离线回放调用。现有两个流程已经能使用同一份 Harness 校历、历史引用和筛选条件。拟以现有网页入口做服务端分流，复用混合检索、ReAct 工具循环、审批恢复和会话交付。网页问答进入固定的检索、重排和生成流程，任务继续在 ReAct 内根据工具结果判断下一步。[网页入口](../backend/app/modules/agent/router.py#L201) · [固定 RAG](../backend/app/modules/agent/rag.py#L116) · [共享上下文](../backend/app/modules/agent/harness.py#L109) · [混合检索](../backend/app/modules/agent/semantic.py#L176)

```mermaid
flowchart LR
    Web["网页请求"] --> Router{"Router：语义意图分类"}
    Router -- "纯公开问答" --> RAG["RAG：混合检索、模型重排、生成"]
    Router -- "个人资料或操作任务" --> Agent["ReAct"]
    Router -- "信息不足或低置信度" --> Clarify["向用户澄清"]
    Harness -.-> Router
    Harness["Harness 上下文"] -.-> RAG
    Harness -.-> Agent
    Agent --> Tool["调用工具"]
    Tool --> Result{"观察工具结果"}
    Result -- "继续" --> Agent
    Result -- "完成" --> Output["网页交付"]
    RAG --> Evidence{"交付校验"}
    Evidence -- "通过或无可补查线索" --> Output
    Evidence -- "缺证据且有明确线索，转一次" --> Agent
    Clarify --> Output
```

**已确认的路由范围。** 所有纯公开问答都进入 RAG，包括多事项、多来源及承接历史引用的公开追问。涉及本人资料、业务操作或混合诉求时走 ReAct 的现有业务工具。按网页真实路由，E03 核对四级停止入场时间，E02 同时核对六级入场和封楼期间的自习教室，分别验证单来源和双来源。E03 的 ReAct 补查仍由第一项测试单独覆盖。[E02、E03 验收题](../backend/datasets/browser-samples.json)

#### Router 的语义意图分类

**已确认由意图分类器判断语义。** Router 输入当前问题和理解追问所需的少量会话上下文，例如上一轮类别及相关公开来源标题。模型在读取个人档案、调用公开检索的向量服务及重排前给出意图类别。关键词、正则和现有 Harness 意图标记均不决定路由。Harness 继续提供时间范围和历史引用。登录或审批恢复沿用原检查点，已执行关注的重答沿用已保存答复。鉴权、业务权限与审批仍由原执行入口检查。[Harness 历史承接](../backend/app/modules/agent/harness.py#L109) · [网页请求入口](../backend/app/modules/agent/router.py#L201) · [工具执行与审批](../backend/app/modules/agent/runtime/executor.py#L32)

建议区分公开问答、个人查询、办理请求、混合请求、一般对话和信息不足。公开问答走 RAG，个人、办理和混合进入 ReAct，一般对话直接答复。信息不足或分类置信度低时先澄清，补齐信息后重新分类。即使数据库没收录某事项，询问该事项的公开信息仍属于公开问答，由 RAG 判断证据是否充分。分类分数用验证集校准，再评估模型在不同拒判阈值下的覆盖率和错分。分类服务不可用时建议用现有错误事件提示，公开检索在成功确定意图后才开始。

| 代表性输入 | 预期分支 |
| --- | --- |
| 「我可以在哪里看四级报名通知？」或「请假如何申请？」 | RAG，查询公开入口或流程。 |
| 「四级报名资格是什么？」或从上条公告追问「那个人缴费呢？」 | RAG，按公开规则或当前引用检索。 |
| 「我能报名四级吗？」或「会撞我的课吗？」 | ReAct，按需核对本人资料。 |
| 「帮我报名」或「查一下六级几点入场，通知更新时提醒我」 | ReAct，处理办理或混合诉求。 |
| 「我要怎么办？」且当轮与历史都缺少明确对象 | 先澄清。 |

目前的 `student_request` 会把「我可以在哪里看四级报名通知」和「我能报名四级吗」都标成需要档案。这组句子和「请假如何申请／帮我提交请假申请」作为最小对照样本。也要加上同一句追问在不同上文下需要不同动作的样本，例如「那我呢？」分别承接公开缴费方式或本人资格。[现有个人意图判断](../backend/app/modules/agent/student.py#L29)

**已确认本地与远端模型都可入选线上方案。** 本地候选在 CPU 上运行，可用轻量中文编码器 `hfl/rbt3` 初始化并微调序列分类头，也可冻结编码器后只训练线性分类头。远端候选通过 Messages，用固定标签和少量示例完成分类。服务端校验返回标签，缺少足够信息时模型可明确要求澄清。用同一套公开及合成输入评测各候选，默认线上使用表现合适的一种，不在同一回合常规重复分类。[中文 RBT3 模型卡](https://huggingface.co/hfl/rbt3) · [文本分类训练说明](https://huggingface.co/docs/transformers/tasks/sequence_classification) · [现有固定工具输出](../backend/app/modules/proactive/facts.py#L53)

**数据与选型。** 从模拟课表、报备、关注场景提取种子，补充人工标注的公开、个人、办理、混合、信息不足及同义改写。训练、阈值验证和最终测试按场景及会话分组，同一问题的改写和相邻轮不跨组。现有 60 道固定题和 8 轮网页题保留独立验收，补路由标签。专项覆盖否定、引用他人命令、礼貌套话、长消息末尾的第二项请求，以及「问公开信息但库里没有」的 N05–N08。先比较个人、办理或混合请求误送 RAG 的次数与纯公开覆盖率，再结合各类精确率、召回率、拒判去向、整轮 P95、请求量和运行资源选型。观测仅记录分支、模型版本、分类结果及耗时。上线前用封存题和两类路线的实际部署环境验收。[固定评测集](../backend/datasets/samples.json#L1343) · [模拟学工场景](../backend/tests/test_affairs_daily.py)

**远端输入和预算提案。** 两种候选使用相同的最小输入。线上远端请求发送当前问题、理解指代所需的公开标题或上一轮意图类别。个人档案、审批内容、私人历史消息和历史回答不拼入分类请求。公开上下文不足时让用户澄清。远端分类使用一次逻辑调用，计入整轮最多 6 次对话模型调用和 90 秒时限。若遇到已定义的瞬时故障，沿用每次逻辑调用最多一次重试，整轮最多 12 次对话模型 HTTP 请求。单列分类请求和耗时，方便与本地推理及生成成本对照。

**接入限制。** 若本地方案入选，在 API 进程初始化一份固定版本的模型和 tokenizer，Worker 不加载分类器。现有生产镜像为 Python 3.12 slim，新增运行依赖和模型产物前验证目标架构、冷启动、进程内存以及并发分类时的网页响应。分类之后再确定公开检索的能力。当前 `ChatTurn` 会用 `student_request` 等信号预先切到本地检索，在线分流需按语义结果启用公开 RAG 的外部检索，个人、混合和不确定请求沿用保护并在内容采集前标记。现有线上向量服务仅在公开意图确认后使用。[API 初始化](../backend/app/main.py#L36) · [生产镜像](../Dockerfile#L52) · [现有检索切换](../backend/app/modules/agent/tools.py#L135)

#### 检索、重排与证据补查

**RAG 的多事项证据。** 在线流程须让每个子问题找到各自的证据。以 E02 为例，入场通知和封楼通知可以分别命中，最终同时进入生成上下文。共享的学期和日期保留为问题级约束，独立事项的课程号、届次和其他标识只约束所属事项。现有固定 RAG 用整问提取标识并构造过滤器，在线分支需要验证多事项时不会漏掉只覆盖其中一项的通知。复用现有入口的校历、版本、会话和权限检查。审批恢复继续按已保存的 ReAct 检查点执行。[固定 RAG 查询构造](../backend/app/modules/agent/rag.py#L14) · [逐篇过滤](../backend/app/modules/agent/semantic.py#L42) · [审批恢复入口](../backend/app/modules/agent/router.py#L253)

**已确认独立重排，先做对照评测。** 现有实现用 RRF 融合 BM25 与向量结果，再按学期、最新和精确主题排序，融合后最多 20 篇。固定 RAG 最多选 10 篇拼接证据。在线 RAG 在融合之后、进入读文和生成之前调用独立模型，对问题或子问题与候选片段进行批量评分。重排遵守既有的学期、人群、版本和多事项覆盖约束。若重排异常，建议沿用本次已获取的融合顺序，生成和校验仍按已选证据执行。[融合排序](../backend/app/modules/agent/semantic.py#L140) · [固定 RAG 证据预算](../backend/app/modules/agent/rag.py#L58)

**对照口径。** 固定相同快照、问题、融合候选、生成模型和读文预算，对比「保留融合排序」及「使用独立模型重排」。报告最终读文范围内的标注来源召回、各子问题来源覆盖、事实和引用命中、无依据题、重排服务请求数和端到端 P50/P95。以 E02 两份来源同时进入证据为专项验收，并区分召回阶段漏掉与候选进入后被排序截断。根据对照结果决定默认启用。模型和服务选择留给实施时的验证，先用公开通知数据。

**已确认同轮补查一次。** RAG 只找到部分依据、且本轮仍有明确的候选或可核对的历史引用时，在正文事件发出前移交给 ReAct 一次。补查仅开放 `search_notices`、`read_notice` 等公开只读能力，沿用已核验的通知版本和来源编号，继续使用本轮 90 秒总时限和逻辑模型轮数的剩余额度。ReAct 可在剩余预算内完成查、读和交付，网页仅保存最终答复。没有线索或耗尽预算时只交付仍有有效依据的部分，并明确缺项。完全没有依据时按现有无依据或澄清规则结束。模型请求故障沿用重试和错误出口。[运行时预算](../backend/app/modules/agent/runtime/runtime.py#L185) · [会话交付](../backend/app/modules/agent/service.py#L255)

#### 网页分流的实施步骤

1. **接到现有网页入口。** 先冻结分类标签、评测集和模型对照，再根据选型接入推理。在 `router.py` 完成登录和会话版本校验后，由 `service.py` 在整轮时限内获取意图结果并选分支。用模拟分类器验证答案、追问、混合请求、拒判、超时和取消。两个分支都交给现有 NDJSON 和会话入口。关注重答的幂等路径和已挂起的登录/审批恢复沿原入口处理。[网页入口](../backend/app/modules/agent/router.py#L201) · [历史上下文](../backend/app/modules/agent/service.py#L80) · [运行时构造](../backend/app/modules/agent/service.py#L205)
2. **接通在线 RAG 与已读证据。** 在 `rag.py` 复用查询、混合检索和证据拼接，按多事项分配候选和读文位置。上线前补齐通知库等待、快照陈旧提示及账号守卫。现有离线 RAG 调用 `select` 后未登记 `opened`，在线路径应在拿到实际正文并核验版本后登记同一份可交付证据，让学期和引用检查知道文档已读。仅列出最新公告时复用现有列表排版，涉及归纳或事实时按公开证据校验。保留固定离线版用于对照。[RAG 证据构造](../backend/app/modules/agent/rag.py#L58) · [通知库前台等待](../backend/app/modules/agent/tools.py#L320) · [学期与引用校验](../backend/app/modules/agent/retrieval.py#L235)
3. **接通状态交接。** 共用一个回合截止时间，同一回合最多 6 次对话模型逻辑调用，远端语义分类和 RAG 生成也计入。RAG 交接时传递未确认的问题、可核对线索和已读且仍有效的证据，ReAct 继续使用第一阶段的补查校验。RAG 读文沿用在线证据预算，交接后的 ReAct 沿用每次最多读 3 篇、最多新读 5 篇的工具预算，RAG 已核验的文档直接复用。只有最终通过校验才发送正文并保存。测试 E02 在正常 RAG 路径和一次补查路径都能给出两份依据，并覆盖补查后仍缺项、版本失效、用户取消、预算耗尽和一次性保存。[读文规则](../backend/app/modules/agent/retrieval.py#L150) · [ReAct 循环](../backend/app/modules/agent/runtime/runtime.py#L185) · [会话写入](../backend/app/modules/agent/service.py#L121)
4. **接入模型重排并验证分流。** 在 `semantic.py` 的融合结果到 RAG 证据选择之间接入重排，记录首次分流、补查触发及失败原因、重排可用性和请求数。用同一批标注问题核对预期与实际分流，单测“帮我查公开通知”仍属于公开问答、本人课表和关注进入 ReAct、补查分支看不到业务写工具。逐题单列网页分流、重排对照和离线固定基线。使用 E02、E03、公开追问、纯列表、无依据和模拟审批检查网页实际链路与会话回读。[混合融合](../backend/app/modules/agent/semantic.py#L140) · [配对回放](../backend/scripts/replay.py#L296) · [网页接口验收](../backend/tests/test_contract.py)

### 验证顺序与交付记录

- 每个阶段先跑相关模拟和接口测试。提交前按仓库约定运行 `pnpm test`、`pnpm lint`、`pnpm build` 和相关格式检查，使用 Codex 审核提示词独立复核并修复。完成后分别提交。修改入口或数据流时同步项目 `AGENTS.md`。原生引用阶段同步 API 文档及 OpenAPI 定义，运行 `pnpm api:generate`，核对接口产物及仓库约定的类型与业务码文件。
- 前两阶段完成后，以同一公开库快照、固定北京时间 `2026-12-18T12:00:00+08:00`、相同模型和预热方式执行 `node scripts/backend.mjs replay evaluate compare --as-of 2026-12-18T12:00:00+08:00 --warmup 2`。核对快照摘要，重跑 8 轮 Tabbit 及 CozeLoop 核查。报告事实、引用命中和无依据题通过率，另报模型失败、补查成功、逻辑轮数、实际请求、P50/P95 及首段时间。以 53/60、50/60 和网页 7/8 为历史对照。差异定位到逐题结果，跟踪 E03、D06 和 D06 的追问。
- 网页分流完成后，用同一快照回放 60 题并重跑 8 轮网页。补充纯公开、个人、操作及混合请求的路由标注，用模拟账号、课表和业务工具覆盖私有路径。检查 E02 的两份来源、只读补查是否重用证据和预算、刷新是否仅回读一条答复。重排采用上文的同候选对照，按路由报告首次分流、错分、转交成功率、事实与引用命中及端到端 P95。
- 原生引用阶段额外执行供应商双文档流式及非流式验证，再用已验证配置重跑 8 轮网页。固定单轮 RAG 和现有离线回放继续使用文本编号作为对照。网页原生结果单列。如果更换模型，记录模型和供应商变动，便于解释通过率和时延差异。真实回放和浏览器验收均使用独立库和公开资料。[既有回放与报告口径](RAG-COMPARISON.md#当前版本回放)
