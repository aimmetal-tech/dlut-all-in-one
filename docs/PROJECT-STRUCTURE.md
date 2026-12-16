# 项目结构与 UI 数据流

本次拆分涉及[重构前清单](UI-COUPLING.md)中的九处职责。定位问题时，界面呈现先看 TSX，异步操作先看对应的 Hook，参数、响应和计算规则先看 `src/lib` 下的业务目录。服务端保留鉴权、权限复核、持久化和对校方的请求。

## 目录

以下列出与本轮改动相关的入口。完整目录、环境约定和服务说明见 [AGENTS.md](../AGENTS.md)。

```text
.
|-- src/
|   |-- proxy.ts                       # 工具箱登录检查和返回地址
|   |-- instrumentation.ts             # 启动公开通知同步
|   |-- app/
|   |   |-- layout.tsx                 # 服务端读取站点用户和主题
|   |   |-- page.tsx                   # 首页首批通知
|   |   |-- sign-in/sign-in-form.tsx   # 工具箱登录与邀请注册
|   |   |-- account/account-panel.tsx  # 管理邀请码、退出工具箱和进入大工登录页
|   |   |-- agent/
|   |   |   |-- chat.tsx               # 输入、滚动、确认框与引用交互
|   |   |   |-- citation-preview.tsx   # 正文与附件预览
|   |   |   `-- use-chat.ts           # 会话列表、切换、草稿、停止、重答和版本冲突恢复
|   |   |-- login/
|   |   |   |-- login-form.tsx         # 认证表单、验证码与授权确认
|   |   |   `-- use-auth-flow.ts      # 认证初始化、提交、换号和返回
|   |   |-- (campus)/
|   |   |   |-- shared.tsx             # 页头、刷新按钮、加载和错误状态、分页
|   |   |   |-- use-campus-data.ts     # 五个校园页面共用的查询状态
|   |   |   |-- affairs/               # 智慧学工
|   |   |   |-- affairs-apps/
|   |   |   |   |-- app-catalog.tsx    # 应用列表和操作控件
|   |   |   |   `-- use-app-catalog.ts # 开放时段定时更新、收藏与回读
|   |   |   |-- program/               # 培养方案
|   |   |   |-- courses/               # 全校开课查询
|   |   |   |-- course-table/          # 我的课表
|   |   |   `-- doors/
|   |   |       |-- door-list.tsx      # 设备列表和开门确认
|   |   |       `-- use-doors.ts      # 选择、失效、提交互斥和列表更新
|   |   `-- api/                      # 同源接口，按业务调用服务端模块
|   |-- components/                    # 账号、布局、通知列表和正文等共享组件
|   `-- lib/
|       |-- database.ts                # PostgreSQL 异步连接池和事务
|       |-- agent/                     # 对话协议、客户端、服务端会话与检索
|       |-- auth/                      # 大工认证、账号恢复与学校会话
|       |-- campus/                    # 校内服务请求、共享计算及学校数据解析
|       |-- doors/                     # 门禁浏览器请求、权限复核与校方通信
|       |-- notices/                   # 公开通知列表、正文、群码及索引
|       `-- site/                      # 工具箱账号、注册规则、站点会话与存储
|-- tests/                             # 离线行为测试和容器验收
|-- scripts/invite.mjs                 # 独立运行的首次管理员邀请码脚本
`-- Dockerfile                         # Standalone 应用及首码脚本依赖
```

## 九处职责现在在哪里

| 需求或故障 | 首先查看 | 分工 |
| --- | --- | --- |
| 聊天重答、停止和冲突 | [useChat](../src/app/agent/use-chat.ts) · [对话请求](../src/lib/agent/client.ts) | 客户端把分片还原为事件。Hook 收到 `done` 后才替换已保存记录，冲突时重新加载。 |
| 大工登录阶段与换号 | [useAuthFlow](../src/app/login/use-auth-flow.ts) · [认证参数](../src/lib/auth/client.ts) | Hook 选择初始化或恢复，换号时重建表单。输入值和密码可见性由表单维护。 |
| 门禁列表和操作 | [useDoors](../src/app/%28campus%29/doors/use-doors.ts) · [门禁请求](../src/lib/doors/client.ts) | 切后台撤下列表和选择，迟到结果不能覆盖新列表。读请求可以恢复，写请求只发送一次。 |
| 统一加载、刷新和错误显示 | [useCampusData](../src/app/%28campus%29/use-campus-data.ts) · [共享界面](../src/app/%28campus%29/shared.tsx) | Hook 只返回数据、参数、状态和操作。组件决定刷新按钮及登录、WebVPN、清空筛选等入口。 |
| 培养方案筛选和学分 | [program-progress.ts](../src/lib/campus/program-progress.ts) · [教务数据解析](../src/lib/campus/program.ts) | 用稳定的筛选值选择课程。教务已完成学分和通过结论保留原值，工具箱进度计入已通过的归入学分。 |
| 学工应用开放区间和收藏 | [app-catalog.ts](../src/lib/campus/app-catalog.ts) · [目录 Hook](../src/app/%28campus%29/affairs-apps/use-app-catalog.ts) | 规则返回当前可用链接与下次变更时间。Hook 安排定时更新，收藏成功后采用服务端回读目录。 |
| 注册输入规则 | [credentials.ts](../src/lib/site/credentials.ts) · [站点客户端](../src/lib/site/client.ts) | 前后端共用用户名、密码长度和邀请码非空规则。确认密码留在浏览器，邀请码核销由服务端事务完成。 |
| 开课查询 | [course-query.ts](../src/lib/campus/course-query.ts) · [courses.ts](../src/lib/campus/courses.ts) | 表单只提交允许的字段。两端共用关键词上限和学分比较，教务参数映射及选项合法性留在服务端。 |
| 课表状态 | [week.ts](../src/lib/campus/week.ts) | `courseStatus` 按无需排课、排课未发布、免听的优先级返回结果，详情和课程列表共用。 |

## 请求如何流转

六个业务目录各有一个 `client.ts`，集中管理浏览器请求。复杂流程由相邻 Hook 协调，简单的登录、退出、邀请码和通知预览可以直接调用客户端函数。图片和附件仍使用浏览器原生的 `src`、`href`。服务端页面可以直接调用服务端模块，例如首页调用 `getFeeds`。

以开课查询为例，提交新筛选后会去掉旧页码。查询期间保留上一次的结果及对应参数，避免新页码配上旧内容。

```text
course-search.tsx
  -> courseQuery(values) -> updateQuery(params)
  -> useCampusData<CoursePage>()
  -> campus/client.ts -> readSchool(siteFetch, ...)
  -> GET /api/campus/courses
  -> app/api/campus/[view]/route.ts -> campus/courses.ts
  -> useCampusData 更新结果 -> CampusState / 课程列表
```

- [站点请求](../src/lib/site/navigation.ts)处理工具箱会话过期和换号。服务端 [auth/session.ts](../src/lib/auth/session.ts) 在状态查询和校园读取时按需检查登录并记录票据到期时间的变化。认证暂不可用且仍有登录版本时，[auth/account.ts](../src/lib/auth/account.ts) 强制读取一次教务档案。仅可恢复的校园读取按失败版本重试一次，收藏、置顶和开门均不走这条重试路径。
- [通知客户端](../src/lib/notices/client.ts)负责历史列表、单篇正文和群码。首页和助手共用 [useNoticeArticle](../src/components/notice-content.tsx)。群码仍在引用接近可视区后加载。
- [首码脚本](../scripts/invite.mjs)在运行镜像中直接加载 `site/store.ts`，还需 `site/paths.ts` 和 `site/credentials.ts`。修改其依赖时检查 [Dockerfile](../Dockerfile) 和 [容器验收](../tests/image.sh)。

## 通知索引与缓存

服务每五分钟检查八个栏目的首页。新原文、改稿和撤稿按版本写入 PostgreSQL，后台任务分别进行事项评估、附件归档、规则整理和文档编码。历史回填优先级低于新通知，QQ 每批最多三件。

网页与 QQ 调用相同的 ReAct 循环。模型可直接回答、澄清或选择读取工具。列表使用按日期限量的 SQL，具体通知由关键词和向量检索后核对原文，Wiki 返回有效条款。服务端复核来源版本、教务权限和写操作授权。网页按会话保存原始文本、引用和步骤，渲染 Markdown 时跳过代码和链接内的编号。步骤不展示耗时。QQ 在收到平台成功回执后可用最近的公开回答改写，关联仅限本人的同一绑定。私聊 /clear 在模型调用前处理，清空该绑定的上下文并阻止旧请求写回。

## 验证入口

- [检索性能评测](RETRIEVAL-PERFORMANCE.md) 使用只含公开资料的 PostgreSQL 快照。
- [client-flows.test.ts](../tests/client-flows.test.ts) 覆盖聊天分片、冲突、断流和取消，认证阶段选择及门禁写入失败。
- [campus.test.ts](../tests/campus.test.ts)、[affairs-apps.test.ts](../tests/affairs-apps.test.ts)、[timetable.test.ts](../tests/timetable.test.ts) 覆盖查询参数、刷新、学分、目录时段、收藏和排课状态。
- [site-store.test.ts](../tests/site-store.test.ts) 和 [site-http.test.ts](../tests/site-http.test.ts) 覆盖注册边界、站点访问权限及邀请码核销。

以 `e7d6430` 为基线，TSX 中直接调用 `fetch`、`siteFetch`、`readSchool` 的位置由 11 个文件中的 16 处降为 0 处。该数字只衡量请求代码的位置。可在项目根目录运行下列命令复核，无匹配时 `git grep` 返回 1。

```sh
git grep -nE '(siteFetch|\bfetch|readSchool)\(' HEAD -- 'src/app/*.tsx' 'src/components/*.tsx'
```
