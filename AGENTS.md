# 校序｜精简维护规则（2026-12-14）

## 一、唯一维护范围

当前只维护两项能力：

1. **滴答清单只读看板**：浏览器通过 `/api/v1/ticktick/readonly` 读取滴答任务；网站不创建、编辑、完成或删除任务。
2. **微信任务同步**：Windows 本机 `integrations/wechat/collector.py` 读取用户授权群聊，在本机完成规则筛选、去重和日期提取，再通过 `ticktick_mcp.py` 写入既有滴答「微信读取」项目。

滴答清单是唯一任务库。不要在校序 D1、Room 或其他服务中重新建立第二份任务列表。

## 二、固定架构

- Windows 本机负责微信读取、消息正文处理、规则筛选、去重、附件本机解析和 TickTick MCP 写入。
- 独立仓库 `07xh/wechat-cloud` 负责设备配对、授权群范围、采集策略和运行状态；不得将微信聊天正文、联系人、附件原文或 TickTick 任务正文上传到云端。
- 校序网站只通过服务端 Secret `TICKTICK_MCP_TOKEN` 只读查询滴答任务。
- 微信同步只写入已存在的「微信读取」项目和既有分栏；目标项目或分栏缺失时停止，不自动创建替代项目。
- 不恢复旧校序微信控制 API，不将微信候选正文写入 D1。

## 三、暂时冻结的模块

Android 原生客户端、课表、成绩、考试、学习通、第二课堂、校园公告、空教室、运动、电费、NFC、场景、天气、校序自有任务库及旧候选审核等功能暂时冻结。

冻结意味着不新增功能、不主动重构、不扩大维护范围；**不代表可以删除源码、数据库迁移、Room schema、用户数据、备份格式、兼容路由或历史工作流**。如果保留功能发生安全或数据完整性问题，先单独说明影响，再决定是否修复。

- `collect-ncwu-notices.yml` 仅允许手动触发，不得恢复 push/schedule 自动运行。手动触发默认只生成预览 artifact；只有用户明确要求发布并将 `publish=true` 时，才允许提交公告数据到 main 和触发 Cloudflare 部署。
- `deploy-cloudflare.yml` 只负责当前网站 Pages 发布与只读核验；不得重新加入第二课堂会话密钥/Schema 迁移、旧 WeChat D1 控制面迁移或 Chaoxing hourly Cron Worker 部署。旧 Worker 的 `crons` 必须保持空数组。
- 冻结的生产脚本必须显式 opt-in 且先获得用户批准才可运行：`ensure-school-session-key.mjs` 使用 `XIAOXU_ENABLE_LEGACY_SECOND_CLASS_SECRET_PROVISION=true`；`ensure-second-class-session-schema.mjs` 使用 `XIAOXU_ENABLE_LEGACY_SECOND_CLASS_SCHEMA_MIGRATION=true`；`ensure-wechat-device-control-schema.mjs` 使用 `XIAOXU_ENABLE_LEGACY_WECHAT_D1_CONTROL_MIGRATION=true`；`deploy-chaoxing-hourly-cron.mjs` 使用 `XIAOXU_ENABLE_LEGACY_CHAOXING_CRON_DEPLOY=true`。

旧网页路由暂时保留以兼容历史链接，但主导航和默认入口只展示滴答看板。不要把隐藏入口误当作重新开放的开发方向。

## 四、备份与变更纪律

- 精简前完整源码快照保存在 `archive/pre-trim-2026-12-14`，基线提交为 `525e5ebc823412558d7f3d2ae060d0678ab2aa29`。
- 当前精简工作分支为 `chore/ticktick-wechat-only-2026-12-14`。
- 不直接改写 `main`，先通过 PR 和 CI 验收；本次精简不自动部署生产。
- 不自动关闭、合并或重定向已有 PR。只在确实影响滴答看板或微信同步时审查相关改动，其他 PR 保持原样。
- 不批量删除旧文件，不清理历史 D1/Room 迁移，不执行生产数据库迁移，不修改独立 WeChat Cloud 的部署或 Secrets。

## 五、安全要求

- TickTick PAT 只允许保存在 Windows DPAPI 配置或 Cloudflare Pages Secret `TICKTICK_MCP_TOKEN`；禁止进入前端、日志、Git 或聊天。
- 微信读取仅限用户明确授权的群聊；不调用微信发送、群发、自动回复或模拟用户操作接口。
- 不上传聊天正文、联系人、消息 ID、附件原文、原始数据库或滴答任务正文到 WeChat Cloud / 校序 D1。
- 学校账号、Cookie、Ticket、Token、Access JWT 和原始 HAR 不得提交仓库。
- 看板只读；不得为图方便在网站增加任务写入按钮或绕过滴答清单作为唯一任务库的约束。

## 六、验收要求

- `npm run check`：现有逻辑与兼容性检查。
- `npm run test:e2e`：只运行 `tests/e2e/active/` 的当前产品核心回归；原 `tests/e2e/` 根目录下的旧校园功能用例保留，不进入常规门禁。
- `.github/workflows/wechat-ticktick-tests.yml`：微信/TickTick MCP Python 单元测试。
- 分别报告代码修改、PR CI、合并、生产部署和真实 Windows 同步验收；不得把构建通过说成真实账号端到端验收。
