# 前后端与后台任务

## 本地运行

`pnpm dev` 和 `pnpm start` 通过 [stack.mjs](../scripts/stack.mjs) 启动 3000 同源入口，在回环地址转发页面到 3001，转发 API 到 8000。开发入口透传 Next.js 热更新连接。生产镜像使用 [Nginx](../deploy/nginx.conf)，仅发布宿主机回环地址的 3000 端口。

## 页面与请求

[frontend](../frontend/src) 使用一个根布局。公开组 `(public)` 负责工具箱登录。`(dashboard)` 包含 `(notices)`、`(account)`、`(campus)`、`(assistant)` 四个子组。括号只用于文件组织，浏览器中的页面地址没有变化。

- [Proxy](../frontend/src/proxy.ts) 和仪表盘布局通过 [serverRead](../frontend/src/api/server.ts) 请求 FastAPI 核实工具箱账号。只转发当前端口对应的登录 Cookie。后端暂时不可用时显示 503。
- 首页、详情和助手配置状态通过 SSR 请求读取。按功能组织的组件和 Hook 放在 [features](../frontend/src/features)，处理加载、取消、焦点、弹窗、切周和已加载数据的筛选。跨页面 UI 放在 [components](../frontend/src/components)。
- [统一解码](../frontend/src/api/response.ts) 检查 HTTP 状态和业务码。站点换号、学校登录恢复、聊天冲突各有独立处理流程。聊天分片按行解包，收到完成事件才替换历史。
- 后端响应模型和业务码注册表是契约来源。运行 `pnpm api:generate` 同步前端类型。页面与接口的对应关系见 [UI 回归清单](UI-COUPLING.md)。

## 应用与数据

[FastAPI 入口](../backend/app/main.py) 装配业务路由。账号、邀请、会话查询和清空、个人设置、收件箱、关注、处置、管理员规则和投递统计使用 Python 业务模块。[公共访问依赖](../backend/app/api/access.py)核验同源请求、工具箱用户和管理员身份。路由和传输格式见[接口文档](API.md)。

[数据层](../backend/app/db) 使用 SQLAlchemy 2 与 asyncpg。启动时从迁移校验过的 31 张业务表映射 29 个 ORM 实体，缺少主键的 `changes` 和 `outcomes` 使用 Core。迁移使用 psycopg 及 Alembic，原 SQL 在 [legacy](../backend/migrations/legacy) 中冻结。新迁移添加到 [versions](../backend/migrations/versions)。当前[健康检查](../backend/app/db/database.py)会核对 `remove_qq`。升级保留工具箱账号、会话、历史对话及通知数据。

[Worker](../backend/app/workers/runner.py) 使用 PostgreSQL 咨询锁（advisory lock）保证只有一套调度器。每分钟处理待执行队列，每五分钟检查源站，监听 `dlut_recheck` 触发偏好和关注变更后的复查。数据库仍是任务状态的依据。服务端不再通过打开页面启动定时器。

## Python 后端

[网页智能助手](../backend/app/modules/agent/service.py) 在 FastAPI 中运行一个工具循环，提供公开通知、教务、关注和智慧学工共 19 项工具。学工写入在获得用户确认后执行。[传统 RAG](../backend/app/modules/agent/rag.py)供离线对照。[通知模块](../backend/app/modules/notices)负责八个栏目的抓取、归档、全文和向量检索。Worker 分别处理索引、附件、事项抽取和站内提醒。

[学校认证](../backend/app/modules/school/session.py)读取现有 `session.json` 和 `tough-cookie` 序列化格式。[校园连接](../backend/app/modules/campus/connection.py)在教务、学工和门禁间隔离业务 Cookie。会话、校方连接和设备引用依赖进程内状态，API 只运行单实例单进程。Worker 不挂载学校会话卷。生产后端镜像只安装 Python 依赖。

`pnpm db:migrate`、`pnpm run invite` 和 SQLite 冷备导入使用 [Python CLI](../backend/app/cli.py)。[离线评测](../backend/scripts)复用后端模块。`pnpm test --backend` 运行 Python 回归测试，`pnpm test` 还运行前端逻辑单测。
