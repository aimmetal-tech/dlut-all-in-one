# 前端交互与接口回归清单

从仓库根目录运行 `pnpm test`。下表按用户操作列出回归重点，配合[项目结构](PROJECT-STRUCTURE.md)和[接口与业务码](API.md)定位。联调使用模拟数据，自动化不得发送真实短信、修改校方收藏或置顶、执行开门。

| 操作 | 当前实现 | 验收要点 |
|---|---|---|
| 注册与切换账号 | [表单](../frontend/src/features/site/sign-in/sign-in-form.tsx) · [账号模块](../backend/app/modules/site/service.py) | 两次密码只在表单比对。后端核销一次性邀请码，旧标签页不能以新账号提交。 |
| 恢复大工登录 | [登录流程](../frontend/src/features/account/login/use-auth-flow.ts) · [账号状态](../frontend/src/lib/auth/account.ts) | 换号清空旧资料。仅 `120002` 带恢复版本时尝试一次只读恢复。`110001` 返回工具箱登录，`120003` 提示本人重登大工。 |
| 校园查询与刷新 | [查询 Hook](../frontend/src/features/campus/use-campus-data.ts) · [校园客户端](../frontend/src/lib/campus/client.ts) | 翻页保留上一屏数据与参数，手动刷新才带刷新头。迟到响应不能覆盖新查询。 |
| 开课筛选 | [查询参数](../frontend/src/lib/campus/course-query.ts) · [教务查询](../backend/runtime/lib/campus/courses.ts) | 提交时清理空值与旧页码，服务端独立核验学分范围、关键词及教务提供的选项。 |
| 培养方案与课表 | [后端计算](../backend/app/modules/campus/service.py) · [本地筛选](../frontend/src/lib/campus/program-progress.ts) · [排课布局](../frontend/src/lib/campus/week.ts) | 合计含归入学分，进度不超过 100%，保留原始审核结论。课程状态依次判断无需排课、排课未发布、免听。切周不重新读取学校。 |
| 学工应用 | [目录交互](../frontend/src/features/campus/affairs-apps/use-app-catalog.ts) · [应用接口](../backend/app/modules/campus/router.py) | 起止时刻均可访问。收藏以服务端回读为准，失败不重放。 |
| 门禁 | [设备交互](../frontend/src/features/campus/doors/use-doors.ts) · [门禁路由](../backend/app/modules/doors/router.py) | 切到后台清空列表与选择。明确确认后才提交，结果未知时提示核实，不自动重试。 |
| 通知与引用 | [通知列表](../frontend/src/components/notice-board.tsx) · [通知接口](../backend/app/modules/notices/router.py) | 保留筛选、页码和预览选择。群码按需读取，下载地址以当前文章为准。 |
| 发送、停止、重答 | [对话 Hook](../frontend/src/features/assistant/agent/use-chat.ts) · [流式客户端](../frontend/src/lib/agent/client.ts) | 逐行解码。只有 `done` 更新已保存记录。重答失败保留原回答，流前和流内出现 `160001` 都重载会话。 |
| 主动助手 | [收件箱](../frontend/src/features/assistant/proactive/assistant-inbox.tsx) · [事项处置](../backend/app/modules/proactive/actions.py) | 未读数按本人统计。已读、会参加和已处理分别记录。关闭学习会清除统计，普通用户不能访问投递管理。 |

## 测试入口

- [响应解码](../tests/api-response.test.ts)与[交互流程](../tests/client-flows.test.ts)覆盖 HTTP 与业务码组合、分片、冲突和取消。
- [账号回归](../tests/account.test.ts)覆盖跨标签切换、离线和学校只读恢复。
- [后端契约](../backend/tests/test_contract.py)覆盖迁移兼容、模拟模型和 QQ、权限与事项流转。
- [镜像验收](../tests/image.sh)通过同源网关检查登录、SSR、Worker 和重建后的数据卷。运行步骤见[部署说明](DEPLOYMENT.md#本地检查)。
