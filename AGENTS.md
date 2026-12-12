# 大连理工大学（开发区校区）工具箱

本项目旨在将大工的各项服务整合起来，为了更方便地找到通知和服务入口。首版先考虑开发区校区的通知和服务。

## 项目结构

```text
.
|-- src/
|   |-- app/                 # App Router 首页、布局、样式和图标
|   |-- components/          # 页头、服务入口及插图、通知筛选与搜索
|   `-- lib/notices/         # 栏目定义、服务端抓取与缓存、列表排序和筛选
|-- tests/                   # Node.js 测试及公开页面片段
|-- package.json             # pnpm 脚本及依赖
|-- pnpm-lock.yaml
`-- AGENTS.md
```

使用 Node.js 24 和 pnpm 12.6.0。运行 `pnpm install --frozen-lockfile` 后，使用 `pnpm dev` 启动本机开发服务。提交前运行 `pnpm test`、`pnpm lint`、`pnpm build`。构建产物位于 `.next/`，生产模式使用 `pnpm start`。两种模式均只监听 `127.0.0.1`。

首页在服务端并行获取两个公开栏目，每栏在进程内独立缓存 10 分钟，更新失败保留旧列表。浏览器对当前列表执行搜索与筛选，标题和常用服务均直接打开学校原站。
