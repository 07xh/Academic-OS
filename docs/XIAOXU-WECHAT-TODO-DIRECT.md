# 校序微信 → 滴答清单直连方案

## 最终架构

```text
Windows 微信客户端
  → 校序现有 collector.py（复用已安装 wechat-cli-plus 读取器）
  → 校序本机规则筛选、提取日期和来源
  → 本机 ticktick_mcp.py（MCP over HTTP，不运行 AI）
  → https://mcp.dida365.com
  → 滴答清单（唯一任务库）

ChatGPT（独立定时任务）
  → 读取已连接的滴答清单
  → 审核带「微信待审核」标签的任务
  → 输出重复、日期、改期、取消和信息缺失报告
  → 用户确认后在滴答清单管理

校序网站（旁路）
  → 管理 Windows 采集设备、群聊范围、运行日期/时间、暂停/恢复
  → 通过服务端只读 MCP 展示滴答清单
```

## 明确不做

- Windows 电脑不安装、不运行 GPT、Claude、AI Agent 或 Skills。
- 不替换校序现有微信读取器，不再安装第二套微信读取工具。
- 微信任务正文不上传校序 Cloudflare Functions / D1。
- 不在校序建立微信候选表、审核队列或第二份任务数据库。
- 不由校序网站创建、修改、完成或删除滴答任务。
- 不运行本机 AI handoff（ai-prepare / ai-check / ai-submit）。
- 不使用原版 wechat-todo Skill 作为本机运行时；它依赖 AI Agent，与本项目「电脑无 AI」的决定冲突。

## 复用范围

保留校序原有读取器：
- `collector.py` 继续调用已安装 `wechat-cli-plus` 的 `AppContext`、`resolve_chat_context`、`_query_messages` 和解压/解析逻辑。
- 保留用户显式选择的群聊、增量游标、24 小时重叠读取、消息类型筛选、关键词规则、日期提取和链接安全过滤。
- 规则筛选是保守候选提取，不等于 AI 语义理解；复杂改期/取消仍交给 ChatGPT 后续审核。

复用成熟源码与上游约定：
- [校序原有读取器](https://github.com/07xh/dorm-os)：保留 `collector.py`，直接调用已安装的 `wechat-cli-plus`，不重写微信数据库读取和解压逻辑。
- [maomao3334/wechat-cli-plus](https://github.com/maomao3334/wechat-cli-plus)：固定兼容上游 `0.2.4`（源码提交 `75a322dd09c7c498536d10ff6935c5d52fd5fd2b`），许可证 Apache-2.0。运行时复用其 `AppContext`、联系人映射、`resolve_chat_context`、`_iter_table_contexts`、`_query_messages`、`Name2Id` 发言人解析、消息解压与群消息解析；不复制或维护第二套解密/数据库读取实现。
- [syskuku/wechat-todo](https://github.com/syskuku/wechat-todo)：复用其微信→待办→滴答的工作流规则、MCP Endpoint/PAT 接入约定和去重思路；不把依赖 AI Agent 的 Skill 安装到 Windows。该项目的安装器/Skill 为 MIT，上游捆绑的 wechat-cli-plus 为 Apache-2.0；本仓库不复制其安装器或 Skill 源码。
- CI 安装上游 `wechat-cli-plus` 并校验运行时版本为 `0.2.4`；合成 SQLite 集成测试调用真实上游 SQL 查询、聊天上下文、Name2Id 和消息解析 API，不连接真实微信或读取真实账号。
- 滴答 Endpoint：`https://mcp.dida365.com`；协议为 MCP over HTTP，使用 `Authorization: Bearer <Personal Access Token>`。
- 任务写入使用上游工具契约：`list_projects` / `create_project` / `create_task`，每个任务必须携带有效 `projectId`。
- 远端 `search` 可能返回空结果，不作为幂等性依据；优先检查未完成任务、已完成任务中的稳定消息标识，列表缺少正文时仅对同标题任务调用 `get_task_by_id(id)` 展开核验。
- 不安装原版 AI Skill；由本机 Python 采集器直接调用 MCP 工具。

## 本机凭据

- 微信设备管理凭据仍由 Windows DPAPI 保护，仅用于网站下发群聊/时段策略和回报运行状态。
- 滴答 MCP PAT 单独由 Windows DPAPI 保护，保存在本机 `~/.wechat-cli/xiaoxu-bridge.json`。
- 已完成旧版 setup 的电脑可运行 `run.ps1 ticktick-token` 录入一次 PAT，不需要重新绑定设备或重选群。
- ChatGPT 的滴答清单连接凭据与本机 PAT 是两套独立授权；ChatGPT 连接器的内部凭据不能导出给 Windows。可在本机和 Cloudflare Secret 中使用同一个滴答 PAT，不需要再创建 OAuth 应用。
- 不得把 PAT 提交 Git、放进前端或上传到校序 D1。

## 任务格式与去重

每条创建到滴答清单的任务：
- 目标清单：`微信待确认`。首次同步先按名称查询；不存在时创建一次，并将返回的 `projectId` 写入每条任务。
- 标签：`微信来源`（永久保留）和 `微信待审核`（待审核期间保留）。
- 用户确认后可以移除 `微信待审核`，但不得移除 `微信来源`；这样跨项目移动后的未完成微信任务仍能进入每日总结。
- 正文包含来源群聊、发言人、北京时间发送时间、脱敏后的消息摘要、链接卡片和附件元数据/可提取文本摘要、稳定消息标识。
- 采集记录同时保留 `sentAtTs` Unix 秒级时间戳；排序使用原始时间戳，稳定消息去重键仍包含源消息时间戳，不依赖格式化后的显示时间。
- 规则提取到明确日期时设置截止日期；不明确时不臆造日期。
- 稳定消息标识只写在滴答任务正文中，用于重试幂等性；校序本机只保存每个群的读取游标，不保存任务副本。

每轮同步：
1. 确认「微信待确认」清单、「微信来源」永久标签和「微信待审核」临时标签存在。
2. 查询滴答未完成和已放弃任务，避免用户忽略的候选在重试时重新出现。
3. 查询最近 365 天已完成任务。
4. 在客户端按稳定消息标识核对任务正文；若列表未返回正文，只对同标题记录调用 `get_task_by_id(id)` 核验。
5. 已存在则跳过；不存在才创建，并且必须携带 `projectId`。
6. 所有任务均确认创建/已存在后才推进本机群聊游标。若中途失败，游标不推进；重试先按稳定消息标识查重。

## 网站能力边界

- 微信管理页只管理已绑定 Windows 设备、群聊白名单、运行星期/时段、间隔、暂停/恢复和健康回报。
- 本机运行器主动轮询网站配置；网站不能远程启动电脑或保证电脑关机时运行。
- 滴答清单看板是只读的，只能 list/search/get，不提供创建、编辑、完成或删除按钮。
- 网站只读看板使用 Cloudflare Secret `TICKTICK_MCP_TOKEN`；令牌仅在 Pages Functions 服务端读取。
- 微信任务内容、标题、消息标识、截止日期不进入校序 D1。设备控制仅上传群聊标签、设备状态和按群统计数量。

## GPT 定时审核 V2

ChatGPT 只配置一项独立定时任务，不依赖 Windows 在线；执行时间固定为北京时间 **23:10（Asia/Shanghai，UTC+08:00）**：

- **每日日报范围**：当天新增的全部「微信来源」任务（不因用户已移除「微信待审核」标签而漏掉），以及所有历史未完成的微信任务，包括「微信待确认」项目中的未完成任务和跨项目保留「微信来源」标签的未完成任务。
- 按任务 ID 去重；分别标记仍待审核、已确认、逾期和日期待确认，不重复报告同一任务。
- 核对重复通知、相对日期、改期、取消、发言人、来源群聊、链接卡片和附件信息。
- 「微信待审核」只表示尚未确认；用户确认后可以移除此标签。「微信来源」是长期来源标记，不得因确认或移动项目而删除。
- 只生成报告、提醒和整理建议，不擅自删除、完成或改写正式任务。
- **仅保留 23:10 这一项；不增加 08:00 晨间任务。** ChatGPT 自动化尚未创建，必须等 P0–P3 开发、Windows 真机同步和网站部署验收完成后再配置。

## 旧链路停用

- 旧 `/api/v1/wechat/ingest`、`/candidates` 和候选审核接口停用，不再接收或写入候选。
- 历史 D1 迁移和记录保留用于审计，不批量迁移旧候选，避免重复创建。
- Android/网页中的旧微信候选审核入口移除或显示停用提示。
