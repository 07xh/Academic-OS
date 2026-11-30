# 微信待办上游功能覆盖审计

审计基线（固定版本，不跟随上游 main 漂移）：

- 原作者工作流：syskuku/wechat-todo，审计源码提交 0f6740ff7c8b3cc2d61ba191aaf97c2441ff3ea4，包版本 2.1.0；Skill / 安装器许可证 MIT。
- 微信读取底层：maomao3334/wechat-cli-plus，审计源码提交 75a322dd09c7c498536d10ff6935c5d52fd5fd2b，版本 0.2.4；许可证 Apache-2.0。
- 校序实现：本 PR 当前分支。以下“已覆盖”只表示有对应实现或测试，不等于已在用户 Windows 真机完成验收。

状态定义：**已覆盖** = 当前代码具备且有测试；**部分覆盖** = 只覆盖了限定路径或替代实现；**未覆盖** = 当前没有对应能力；**有意不复刻** = 与已确认的“Windows 不运行 AI、TickTick 为唯一任务库、只读取用户明确授权群”架构冲突。

## 1. wechat-cli-plus 0.2.4 读取接口核对

| 上游能力 / API | 校序当前实现 | 验证证据 | 状态 |
|---|---|---|---|
| 版本固定与依赖安装 | CI 安装固定的 0.2.4，并断言运行时版本 | CI 安装步骤；test_wechat_cli_integration.py | 已覆盖 |
| AppContext、微信进程发现、密钥提取、解密缓存初始化 | 运行时调用上游 AppContext；合成测试用临时 AppContext / Cache 替身，不触碰真实微信进程 | test_wechat_cli_integration.py | 部分覆盖：未做真机解密验收 |
| 会话名称到 username 的解析 | 调用 resolve_chat_context；合成测试替身化 resolve_username | test_wechat_cli_integration.py | 部分覆盖 |
| 数据库 / 消息表枚举 | 调用 _iter_table_contexts；合成 SQLite 覆盖两个 message_*.db 分片中同一群聊表的发现与遍历 | test_wechat_cli_integration.py | 已覆盖（合成多分片；真机仍待验收） |
| 消息 SQL 查询与 offset 分页 | 调用 _query_messages；测试把 PAGE 临时设为 2，强制 3 条记录跨两页读取 | test_wechat_cli_integration.py | 已覆盖 |
| zstd 压缩消息解压（WCDB_CT_message_content=4） | 调用上游 decompress_content；测试将压缩后的 BLOB 写入合成 SQLite，再走 collector 全链路 | test_wechat_cli_integration.py | 已覆盖 |
| Name2Id rowid → wxid 映射 | 使用上游 _load_name2id_maps 和真实合成 Name2Id 表 | test_wechat_cli_integration.py | 已覆盖 |
| 群聊发送人前缀解析、发送人显示名 | 使用上游 _parse_message_content / _resolve_sender_label；联系人名称与 username 解析边界由测试替身提供 | test_wechat_cli_integration.py | 部分覆盖 |
| 文本消息 | 读取 local_type 基础类型 1 | test_wechat_cli_integration.py | 已覆盖 |
| appmsg 文件 / 链接卡片 | 读取 type 49，覆盖 appmsg 子类型 6（文件）与 5（链接） | test_wechat_cli_integration.py | 已覆盖 |
| 微信图片、语音、视频、表情、位置、通话、系统消息 | 当前任务采集器只读取基础类型 1 与 49；不对这些类型建立候选 | collector.py | 未覆盖 |
| CLI sessions / history / search / export / contacts / stats / unread / new-messages / members / favorites / init | 校序没有通过 shell 调用这些 CLI 命令；直接调用上游 Python 读取 API。history 的底层查询路径已覆盖；contacts 只复用联系人映射，不复刻联系人搜索 / 详情命令 | collector.py；上游 commands.md | 部分覆盖：不是 11 个命令的逐项 CLI 兼容层 |

### 读取集成测试边界

合成集成测试会真实执行上游 0.2.4 的聊天上下文解析、消息表枚举、SQL 查询、分页、Name2Id 映射、压缩解压和群消息内容解析；只替换操作系统相关的 AppContext / 缓存发现，以及联系人名称和群 username 的外部发现边界。测试不读取个人微信账号、真实密钥或真实聊天库。

当前测试没有覆盖：真实 Windows 进程密钥提取、真实解密缓存重建、多账号选择、非文本与 appmsg 之外的媒体类型。以上不得标记为“真实接口全功能已验收”。

## 2. 原作者 wechat-local Skill 功能覆盖

| 原作者功能 | 校序当前实现 | 状态 |
|---|---|---|
| init 初始化、密钥失效恢复 | 依赖电脑已安装并初始化的 wechat-cli-plus；校序不重写密钥提取 | 有意复用；真机恢复流程待验收 |
| sessions 全量会话列表 | 用户在校序明确选择 1–36 个群；不自动扫描全部活跃会话，也不自动纳入新群 | 有意不复刻：授权群白名单；功能差异明确 |
| history 时间范围、会话消息读取 | 对选中群按本机游标和重叠窗口读取；直接调用上游 SQL API | 已覆盖（限选中群、限本轮安全上限） |
| history 的 limit / offset 分页 | 上游 SQL offset 分页 | 已覆盖 |
| search 普通关键词检索 | 采集器读取增量消息后执行本地规则筛选；没有通用历史搜索命令 | 部分覆盖 |
| search_all.py 全库关键词补盲 | 增量读取中会解压 ct=4 消息；没有跨全部历史库、全部会话的独立全量补盲扫描 | 部分覆盖：压缩解压已覆盖，历史补盲未覆盖 |
| export Markdown / TXT | 不生成聊天导出文件 | 未覆盖 |
| contacts 搜索 / 详情 | 只取得联系人映射以显示发言人；不提供联系人查询功能 | 部分覆盖 |
| stats、unread、members、favorites、new-messages | 当前任务链不提供这些独立查询能力 | 未覆盖 |
| 图片 / 语音 / 视频 / 位置等媒体读取 | 不提取媒体内容，不做图片 OCR | 未覆盖 |
| 本地离线处理 | 微信消息读取、规则分类、附件文本提取在 Windows 本机执行；同步到 TickTick 的候选内容属于用户授权的外部任务同步 | 已覆盖（外传范围另见安全边界） |

## 3. 原作者 wechat-todo Skill 工作流逐项核对

| 原作者工作流 / 铁律 | 校序当前实现 | 状态 |
|---|---|---|
| 首次创建专用工作区、README、必盯群清单 | 不创建第二份 Markdown 任务工作区；TickTick 是唯一任务库 | 有意不复刻 |
| 读取所有活跃会话并自动发现新群 / 私聊 | 只扫描用户显式选择的群；私聊和新群不会自动加入 | 有意不复刻：需要用户授权 |
| 断点时间、增量读取、重叠窗口、防漏读 | 每群本地时间游标 + 24 小时重叠；读取失败或 TickTick 同步失败不推进游标 | 已覆盖 |
| 多关键词 search_all 补盲 | 无全库补盲；只对增量消息运行规则 | 未覆盖 |
| 新待办关键词分类 | 本机规则识别作业、考试、报名、活动等候选 | 部分覆盖：规则识别，不是语义 AI |
| 已完成 / 作废 / 纯通知 / 闲聊完整分类台账 | 候选过滤与取消 / 改期 / 更正动作已实现；没有原 Skill 那套完整分类台账与历史状态文件 | 部分覆盖 |
| 同一事项多条通知合并、资源消息关联 | 按主题 / 日期去重；按发言人、时间窗关联补充消息、文件和链接 | 已覆盖（规则边界内） |
| 最新改期、取消、更正 | 解析 create / cancel / reschedule / correct；更新现有任务时不自动删除或完成原任务 | 已覆盖（模糊日期仍需人工审核） |
| 绝对 / 相对日期解析 | 支持明确日期与常见相对日期；“下周”“本月”等不确定范围标为 ambiguous，不臆造具体日期 | 已覆盖（限定表达式） |
| 单任务单日期、跨日期拆分 | 每条记录只有一个解析后的 dueDate；当前没有把一个消息中的多个日期自动拆成多个独立任务 | 部分覆盖 |
| 用户范围限定（校区、年级、职务、身份） | 没有个人范围配置和按范围自动作废机制 | 未覆盖 |
| 发言人角色 | 可配置 senderRoles，并把匹配角色带入候选记录 | 部分覆盖：未等同于个人范围过滤 |
| 角色优先级排序 | 当前未按“本人组织职务 > 老师 / 上级 > 其他”形成统一 TickTick priority / 排序 | 未覆盖 |
| TickTick 项目与标签 | 自动确保“微信待确认”项目、“微信来源”和“微信待审核”标签 | 已覆盖 |
| 新建前去重、避免重试重复 | 查询未完成 / 放弃任务与已完成任务，并按稳定消息标识、通知标识、任务标识核验；不依赖不稳定的远端 search 结果 | 部分覆盖：未实现原 Skill 的三查（含关键词搜索）原样流程 |
| 已完成任务不重复创建 | 已完成列表参与幂等性核验；不会因为原消息再次出现而重建 | 已覆盖 |
| 新任务写入、截止日期 | 通过 TickTick MCP 创建任务；有明确日期才设置 dueDate，不明确时不臆造 | 已覆盖 |
| 原文逐字附在任务末尾 | 当前写入经过脱敏、截断、合并的消息摘要，不保证逐字保留完整原文 | 有意不复刻：隐私最小化；功能差异 |
| 用户勾选完成后同步回 Markdown 总表 | 没有 Markdown 总表；读取完成任务仅用于幂等性判断 | 有意不复刻 |
| 今日待办 / 倒序总表 / 每日纪要 / 原始消息导出 | 不生成本地 Markdown 工作区，改用 TickTick 项目、标签和任务作为唯一记录 | 有意不复刻 |
| 文件内容读取 | 支持 PDF、DOCX、PPTX、XLSX、TXT 的受限本地文本提取；只写入受限摘要 / 元数据 | 部分覆盖 |
| 新文件归档、重复文件比对、移动到分类目录 | 不复制、移动或归档用户附件 | 未覆盖 |
| 文件名、发送人、消息时间与正文关联 | 附件元数据与附近候选消息关联；合成测试覆盖文件 / 链接卡片关联 | 已覆盖（限支持的 appmsg 类型） |
| 完整日报、近三天 Top 3、衔接校验报告 | 当前同步只输出新增 / 更新 / 重复计数；未实现原 Skill 的完整报告结构 | 未覆盖 |
| AI Agent 理解原文并执行工作流 | Windows 端不运行 GPT / Agent；后续由 ChatGPT 通过 TickTick 连接器独立审核 | 有意不复刻：电脑端不接 AI |
| AI 审核后的用户确认 | 任务带“微信待审核”标签；实际审核与确认流程依赖 ChatGPT / TickTick 连接，尚未完成端到端验收 | 部分覆盖 |

## 4. 当前功能覆盖结论

1. **读取主链路已具备可重复的合成接口验证**：0.2.4 版本固定；上游 SQL 查询、分页、压缩消息解压、Name2Id、发言人解析、文件与链接消息进入校序候选流程。
2. **不能宣称完整复刻 wechat-local**：校序不是 11 个命令的 CLI 替代品；它只复用任务采集需要的读取 API。
3. **不能宣称完整复刻 wechat-todo**：目前最明显的差异是全会话扫描 / search_all 补盲、用户范围过滤、角色优先级、原始消息逐字留存、Markdown 工作区、附件归档和完整日报。
4. 这些差异中，明确授权的群聊白名单、Windows 不运行 AI、TickTick 单一任务库、消息内容脱敏是架构边界；全历史补盲、用户范围规则、优先级、附件归档和完整报告则属于真实功能缺口，不能用“架构不同”掩盖。
5. **不使用单一百分比掩盖差异**：CLI 命令、读取 API、工作流铁律是不同粒度，简单合并成一个百分比会误导。后续按本表逐项验收；所有“部分覆盖 / 未覆盖”均不得计入已完成。

## 5. 本轮集成测试验收边界

- 测试文件：integrations/wechat/test_wechat_cli_integration.py
- 数据：临时目录、两个合成 SQLite 消息分片、合成 Name2Id、合成 DOCX；不连接真实微信。
- 真实调用：上游 0.2.4 的 resolve_chat_context、_iter_table_contexts、_query_messages、decompress_content、_load_name2id_maps、_parse_message_content、_resolve_sender_label。
- 替身边界：AppContext / 解密缓存定位、联系人名称数据和 username 解析。
- 第一项测试强制 PAGE=2，使 3 条合成消息跨两页；第一条消息使用 ct=4 的 zstd 压缩 BLOB。第二项测试强制 PAGE=1，在两个 message_*.db 分片中各放入同一群聊的一条消息，验证上游数据库发现、表枚举、逐分片查询、发言人映射和最大时间游标。
- CI 仍需通过完整 DORM OS CI 与 Android JVM Regression；本地合成测试通过不等于 Windows 真机微信解密 / TickTick 真实账户写入验收。
