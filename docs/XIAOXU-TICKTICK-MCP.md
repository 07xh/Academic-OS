# 校序 × 滴答清单（官方 MCP）

## 来源与边界

本集成复用 syskuku/wechat-todo 安装器使用的官方远程 MCP 地址：

- Endpoint: https://mcp.dida365.com
- Authentication: Authorization: Bearer <API 口令>
- Transport: MCP Streamable HTTP
- Upstream project: https://github.com/syskuku/wechat-todo

上游安装器本身只负责把远程 MCP 地址和个人访问令牌写入 AI 客户端配置；真正的任务能力由远程 MCP 服务提供。校序在此基础上实现服务端 MCP 客户端和原生 Android 连接界面，不复制微信 CLI、不另建任务数据库。

## 凭据获取

滴答清单官方文档给出的 Bearer Token 获取路径：网页版头像 → 设置 → 账户与安全 → API 口令。该口令是敏感凭据，只在校序 Android 连接卡片中粘贴，不要发送到聊天或提交到 Git 仓库。

**ChatGPT 连接隔离：** 用户在 ChatGPT 中连接的 TickTick 账号只授权给 ChatGPT 的连接器使用。该授权不会向第三方应用、Cloudflare Worker 或校序开放，也不能从 ChatGPT 连接器导出令牌。因此，ChatGPT 连接可用于在对话中检查真实清单和任务字段，但校序服务端仍需用户单独提供滴答清单 API 口令；两套授权彼此独立。

## 当前同步方向

第一阶段只做单向手动同步：

校序 D1 中人工审核通过的微信任务 → 滴答清单选定项目

- 不读取原始微信数据库；只使用校序现有的人工审核候选、脱敏摘要和已验证链接。
- 不同步 needs_review 或已驳回候选。
- 不将滴答任务反向导入校序。
- 不把校序本地完成状态自动写回滴答清单。
- 不配置 Cron，不做后台定时同步。
- 不删除滴答清单已有任务。

## 去重和异常处理

客户端按官方工具目录调用 list_projects、filter_tasks、list_completed_tasks_by_date、create_task 和 batch_add_tasks。少量任务走 create_task；达到远端批量工具的最小数量（默认 3 条，若服务端 schema 明确声明则按其约束）后，按 schema 分批调用 batch_add_tasks。日期任务以 Asia/Shanghai 全天任务提交，使用带时区的 ISO 8601 dueDate。

每条待同步任务均核对：

1. 目标项目未完成任务。
2. 目标项目已完成任务。

去重只依赖目标项目内完整的未完成和已完成任务集合，并在本地按标题、日期和项目 ID 比对；不把远端关键词搜索作为正确性依据。标题与日期唯一匹配时关联现有任务；已完成任务标记为已完成；同名但日期不同或结果含糊时标记冲突，不自动创建。批量创建响应超时、缺少远端任务 ID 等情况标记为待核对，下次同步先重新读取目标清单的完整未完成和已完成集合再核对，不盲目重试。

每次最多处理 50 条已审核任务。超过上限时返回 truncated=true，用户可再次手动同步。

## 凭据保护

- 只接受滴答个人访问令牌，不收集滴答账号密码。
- 令牌通过现有校序本人会话提交。
- 服务端使用 SCHOOL_SESSION_KEY 派生独立 HKDF 密钥，并以 AES-256-GCM 加密后写入 D1。
- 每条密文使用独立随机 IV，并把校序 owner ID 绑定为 AEAD 附加数据。
- D1 不保存明文令牌；Android 不把令牌写入 SharedPreferences。
- 更换令牌时清除旧的任务映射，不触碰滴答端任务。
- 断开连接只删除校序端凭据和映射，不删除滴答端任务。

## Android 操作

1. 打开「我的 → 数据连接」。
2. 先连接校序云端。
3. 在「滴答清单」卡片粘贴个人访问令牌并验证。
4. 刷新清单，选择目标项目。
5. 点击「同步已审核微信任务」。
6. 查看新建、关联、已完成、跳过、冲突和待核对数量。

## API

- GET /api/v1/ticktick：读取本人连接状态。
- POST /api/v1/ticktick：验证并保存个人访问令牌。
- DELETE /api/v1/ticktick：断开本人连接。
- GET /api/v1/ticktick/projects：读取滴答清单项目。
- POST /api/v1/ticktick/sync：手动同步指定项目。

所有路由复用现有校序 owner session 和 D1。服务端不得接受客户端指定的上游 URL。

## 数据库迁移

新增 migrations/0021_academic_ticktick.sql。生产迁移通过 GitHub Actions 的手动工作流执行；必须选择 approve_ticktick_migration=true，脚本会核验 Pages 生产 D1 绑定、检查既有微信表、执行只新增表的迁移，并运行外键与 SQLite 完整性检查。不会部署 Pages，也不会写入任何滴答任务。

## 尚未覆盖

- 滴答任务完成状态反向同步。
- 滴答端任务编辑、删除和双向冲突合并。
- OAuth 授权流程（当前使用个人访问令牌）。
- 实际用户令牌下的线上 MCP 联调与真实清单验收。
