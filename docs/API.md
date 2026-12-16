# Web API 与业务码

浏览器从同源的 `/api/v1` 访问 FastAPI。生产环境禁止对外转发内部 QQ 入口。接口清单、请求体和响应类型见 [OpenAPI](../backend/openapi.json)，业务码表由 [Code](../backend/app/core/errors.py) 注册，前端读取 [生成的常量](../frontend/src/api/codes.ts)。

## 统一格式

成功示例

```json
{"errcode":0,"errmsg":"success","data":{"unread":0}}
```

需要本人重新登录的示例

```json
{"errcode":120003,"errmsg":"大工会话已失效，请重新登录。","data":{"stage":"expired","relogin":true}}
```

成功需要 HTTP 2xx 和整数 `errcode=0` 同时成立。失败保留 HTTP 语义，前端按业务码分支。名称、数值、默认 HTTP 状态、提示和处置建议在 OpenAPI 的 `x-business-codes` 中。除成功码外均为六位整数，前两位分别为公共 10、工具箱账号 11、大工登录 12、校园 13、门禁 14、通知 15、助手 16、主动助手 17、管理 18。新增错误使用对应模块的未分配编号。已发布编号不得更改用途。客户端不根据中文提示或校方原始状态决定行为。

| 场景 | HTTP | 业务码 | 客户端处置 |
|---|---|---|---|
| 未登录工具箱或换号 | 401 | 110001 | 转到工具箱登录并保留当前页面 |
| 工具箱用户名或密码错误 | 401 | 110002 | 保留登录表单并显示提示 |
| 尚未登录大工 | 401 | 120001 | 展示大工登录入口 |
| 大工只读请求可以恢复 | 401 | 120002 | 仅带 `X-School-Recover` 的只读请求可恢复一次，写请求禁止重放 |
| 大工必须重登 | 401 | 120003 | 保留验证状态，让用户主动重新登录 |
| 认证服务暂不可用 | 502 | 120005 | 有当前版本时保留资料，按需强制读取档案 |
| 对话版本已变化 | 409 | 160001 | 重新加载本次会话 |
| 模型未配置 | 503 | 160002 | 保留普通通知与搜索 |
| 事项或关注已变化 | 409 | 170001、170002 | 重新读取当前列表 |

所有新版 JSON 结果包含三个字段。无内容的成功使用 `data: null`。验证码、应用图标、附件和既有附件重定向保留原媒体格式。网关不可达或中途断连按传输失败处理。工具箱 Cookie 按浏览器入口端口区分。管理接口同时要求已登录和管理员权限。

## 路由

以下路径均相对 `/api/v1`。前端使用同源请求，注册和登录允许匿名访问，其余请求需要已登录的工具箱账号。管理员组另行验证管理员权限。查看校内个人数据和操作门禁还需要有效的大工登录。请求体与参数类型以 [OpenAPI](../backend/openapi.json) 为准。

### 工具箱账号

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/site/registrations` | 邀请注册并登录 |
| GET、POST、DELETE | `/site/session` | 查询、创建或退出工具箱会话 |

### 大工登录

| 方法 | 路径 | 用途 |
|---|---|---|
| GET、POST、DELETE | `/school/session` | 查询、开始或退出大工登录 |
| POST | `/school/session/cancel` | 取消当前验证 |
| POST | `/school/session/credentials` | 提交本人输入的登录信息 |
| GET、POST | `/school/session/captcha` | 读取验证图片或提交微哨图片验证码 |
| POST | `/school/session/sms/requests` | 请求发送短信 |
| POST | `/school/session/sms` | 提交短信验证码 |
| POST | `/school/session/device` | 提交设备确认 |
| POST | `/school/session/restore` | 按失败版本恢复只读连接 |

### 校内服务

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/campus/network` | 读取网络线路 |
| GET | `/campus/profile` | 读取本人档案 |
| GET | `/campus/courses` | 查询全校开课 |
| GET | `/campus/course-table` | 读取学期课表 |
| GET | `/campus/program` | 查看培养方案和进度 |
| GET | `/campus/affairs` | 查看学工公告和统计 |
| GET | `/campus/affairs-apps` | 读取可见应用和收藏 |
| GET | `/campus/affairs-apps/{app_id}/icon` | 读取当前用户可见的应用图标 |
| PATCH | `/campus/affairs-apps/{app_id}` | 设置收藏并回读目录 |

### 门禁

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/doors/devices` | 读取设备和一次性引用 |
| PATCH | `/doors/devices/{device_id}` | 修改置顶并回读 |
| POST | `/doors/devices/{device_id}/open` | 确认指定设备后提交一次开门 |

### 教学通知

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/notices` | 加载各栏首页 |
| GET | `/notices/archive` | 补齐历史列表 |
| GET | `/notices/{source}/{notice_id}` | 查看通知正文 |
| GET | `/notices/{source}/{notice_id}/groups` | 按需识别群码 |
| GET | `/notices/{source}/{notice_id}/attachments/{file_id}` | 下载本篇附件 |

### 智能助手

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/agent/capabilities` | 查询助手是否可用 |
| GET | `/agent/conversations` | 列出本人会话 |
| GET、DELETE | `/agent/conversations/{conversation_id}` | 读取或清空指定会话 |
| POST | `/agent/conversations/{conversation_id}/turns` | 提问或重答，成功时返回 NDJSON |

### 主动助手

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/proactive/unread` | 读取本人未读数 |
| GET | `/proactive/inbox` | 读取收件箱和相关设置 |
| GET | `/proactive/history` | 读取提醒与处置历史 |
| GET、POST、DELETE、PATCH | `/proactive/bindings/qq` | 查询、绑定、解绑或切换推送 |
| GET、PUT | `/proactive/preferences` | 读取偏好或更新个人设置 |
| PUT | `/proactive/preferences/learning` | 切换行为学习 |
| PUT | `/proactive/preferences/school` | 切换课表同步授权 |
| DELETE | `/proactive/muted/{category}` | 恢复该类提醒 |
| DELETE | `/proactive/memory` | 确认清除主动助手数据 |
| POST | `/proactive/signals` | 记录可识别的公开主题 |
| GET | `/proactive/suggestions` | 读取站内建议 |
| POST | `/proactive/suggestions/responses` | 接受或忽略建议 |
| GET、POST | `/proactive/follows` | 列出或新增关注 |
| PUT、PATCH、DELETE | `/proactive/follows/{follow_id}` | 编辑关注、切换暂停状态或取消关注 |
| POST | `/proactive/inbox/{matter_id}/outcomes` | 按事项版本提交处置 |

### 管理员

| 方法 | 路径 | 用途 |
|---|---|---|
| GET、POST | `/admin/invites` | 列出或签发普通邀请码 |
| DELETE | `/admin/invites/{invite_id}` | 撤销未使用的邀请码 |
| GET | `/admin/proactive/metrics` | 查看投递指标与异常 |
| PUT | `/admin/proactive/reviews/{sample_id}` | 标注判断样本 |
| PUT | `/admin/proactive/rules/{rule}` | 启用或停用个人影响规则 |
| POST | `/admin/proactive/extractions/{version}/retry` | 将已暂停的抽取任务重新排队 |

## 对话流

清空和提交新一轮都需要当前 `revision`。初始版本为 `0`。提问时同时提交 `question`，重答时加 `retry: true` 并保留原问题。升级前的单会话对应 `default`。打开流前的错误返回普通 JSON。打开流后每行是独立的 NDJSON 记录，事件类型在 `data.type`。进度、工具步骤、回答、完成分别使用 `status`、`step`、`delta`、`done`。只有收到 `done` 才更新本地已保存的对话和版本。流内错误与冲突使用非零业务码并终止流。

```json
{"errcode":0,"errmsg":"success","data":{"type":"delta","text":"你好！"}}
{"errcode":0,"errmsg":"success","data":{"type":"done","revision":1,"sources":[]}}
```

## 兼容入口与契约更新

- `GET /api/health` 供部署探活。就绪返回 HTTP 200 和 `{"ok":true}`，不可用时返回 HTTP 503 和 `{"ok":false}`。
- `/api/internal/qq/` 下保留机器人使用的 POST 操作 `outbox`、`receipts`、`chat`、`bind`，使用独立鉴权和原响应格式。旧绑定码操作只返回失败。网页绑定使用上表的 `/proactive/bindings/qq`。
- 旧 Web 接口不再提供服务。读取历史回答时，后端将已有附件链接转为新路径，原始记录保持不变。
- 修改后端路由、响应模型或业务码后，从仓库根目录运行 `pnpm api:generate`。同时提交 OpenAPI、[前端类型](../frontend/src/api/schema.d.ts)与[业务码](../frontend/src/api/codes.ts)。测试镜像构建时会重新生成并比对这三个文件。
