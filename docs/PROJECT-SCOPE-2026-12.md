# 校序维护范围调整（2026-12-14）

## 决策

校序暂时从综合校园管理平台收缩为轻量个人任务工作台。当前唯一维护范围：

- 滴答清单只读看板。
- Windows 微信本机读取与微信任务同步到滴答清单。
- WeChat Cloud 独立控制面（设备、群范围、策略、运行状态）。

滴答清单继续作为唯一任务库。校序网站不写入滴答任务；微信本机同步器才负责将经过规则筛选和去重的任务写入既有「微信读取」项目。

## 当前数据流

```text
Windows 微信客户端
  → collector.py（本机读取）
  → 本机规则筛选 / 去重 / 日期提取
  → ticktick_mcp.py（TickTick MCP 写入）
  → 滴答清单（唯一任务库）

Windows collector
  ↔ WeChat Cloud（仅设备配对、策略轮询、状态回报）

浏览器
  → 校序 owner auth
  → /api/v1/ticktick/readonly
  → TickTick MCP 只读查询
  → 滴答看板
```

## 冻结但保留的内容

Android 客户端、校园数据连接、课表、成绩、考试、第二课堂、公告、空教室、NFC、场景、天气、旧任务库、旧候选审核、D1/Room schema、历史迁移、备份格式和历史 PR 均保留。

这些内容暂时不新增、不主动重构、不批量删除。旧路由保留用于兼容，但网站默认入口和主导航只展示滴答看板。

公告归档工作流 `.github/workflows/collect-ncwu-notices.yml` 保留为手动工具，不再定时采集或因源码推送自动运行。手动触发默认只生成预览 artifact；只有用户明确要求发布并设置 `publish=true`，才会提交核验后的公告数据并触发 Cloudflare 部署。

常规 `.github/workflows/deploy-cloudflare.yml` 只发布当前 Pages 网站，不再自动迁移第二课堂会话密钥/Schema、旧 WeChat D1 控制面 Schema，也不再部署学习通 hourly Cron Worker。旧 Worker 的 Wrangler 配置保留 `crons: []`，仅用于下一次经明确批准的显式部署清除旧调度；本次不执行生产部署。

冻结的生产脚本均有显式 opt-in 门禁：第二课堂密钥、第二课堂 D1 Schema、旧 WeChat D1 控制面、学习通 hourly Worker 分别要求 `XIAOXU_ENABLE_LEGACY_SECOND_CLASS_SECRET_PROVISION`、`XIAOXU_ENABLE_LEGACY_SECOND_CLASS_SCHEMA_MIGRATION`、`XIAOXU_ENABLE_LEGACY_WECHAT_D1_CONTROL_MIGRATION`、`XIAOXU_ENABLE_LEGACY_CHAOXING_CRON_DEPLOY` 设置为 `true`。这只是技术门禁，不替代用户明确批准。

## 源码副本

- 精简前快照分支：`archive/pre-trim-2026-12-14`
- 快照基线：`525e5ebc823412558d7f3d2ae060d0678ab2aa29`
- 精简工作分支：`chore/ticktick-wechat-only-2026-12-14`

归档分支保存精简前的源码与 Git 历史，不包含 Cloudflare Secrets、生产 D1 数据、Windows 微信数据库、DPAPI 凭据或其他运行时私有数据。本次不读取、复制或修改这些运行时数据。

## 变更边界

- 不直接修改 main，不自动部署生产。
- 不自动关闭或合并历史 PR。
- 不删除旧模块或数据库迁移。
- 不修改独立 `07xh/wechat-cloud` 仓库的部署与凭据。
- 只在滴答看板或微信同步出现直接故障时处理对应代码。

## 测试范围

- 常规 Playwright 门禁只运行 `tests/e2e/active/` 中的滴答看板核心用例。
- 原 `tests/e2e/` 根目录下的校园模块测试完整保留，作为冻结模块的历史回归资料，不再阻塞当前轻量维护线。
- `npm run check` 与微信 Windows 调度合成测试仍按现有工作流执行。
