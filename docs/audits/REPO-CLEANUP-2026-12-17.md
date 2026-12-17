# 校序仓库全面清理审计（2026-12-17）

## 审计基线

- 仓库：`07xh/Academic-OS`
- 基线分支：`main`
- 基线提交：`b3779b8a8c9085cf44f10c27bc136f1b696e21d2`
- 当前维护范围：滴答清单只读看板、Windows 微信任务同步；WeChat Cloud 继续作为独立控制面。
- 本审计是静态仓库盘点，不等同于真实 Windows、微信账号或生产环境验收。

## 仓库规模

| 项目 | 数量 |
|---|---:|
| Git 树路径 | 918 |
| 跟踪文件 | 797 |
| 当前跟踪文件总大小 | 约 9.61 MiB |
| `.agents` | 约 4.46 MiB |
| `apps` | 约 2.18 MiB |
| `scripts` | 111 个文件 |
| `docs` | 123 个文件 |
| GitHub Actions 工作流 | 15 个 |
| 测试文件 | 63 个 |
| 冻结模块历史 E2E | 61 个 |
| 当前 active E2E | 1 个 |

GitHub 仓库页面报告的仓库大小约 45.7 MB，明显高于当前跟踪文件树的约 9.61 MiB。不能假设删除当前文件就能等比例缩小仓库；Git 历史和对象占用需要单独评估。未经明确授权，不执行历史重写或 force-push。

## 保留项：不得按体积误删

1. `.agents/skills/design-taste-frontend` 与 `.agents/skills/impeccable` 是有意引入的开发技能，`.claude/skills` 通过符号链接引用它们；保留技能源码、素材库、脚本和第三方许可。
2. `apps/xiaoxu-android`、旧校园功能、`functions` 中的兼容路由、D1/Room schema、`migrations`、历史测试和构建工作流属于冻结但保留范围。
3. `docs` 中的审计、实验、发布和验收材料属于历史证据，不按“过期文档”批量删除。
4. `scripts/xiaoxu-second-class-shape.mjs` 虽未被 npm scripts 或工作流引用，但它是本机 JSON 结构检查工具，不是已确认的死代码。
5. 两个已跟踪的 `.pem` 文件以 `BEGIN CERTIFICATE` 开头，是公开证书；不能用全局 `*.pem` 忽略规则将其误排除。

## 静态检查结果

- 对当前 Git 树所有 blob SHA 进行精确重复检查：未发现完全相同的重复文件。
- 111 个 `scripts/` 文件中，只有本机 JSON 结构检查工具未被 package scripts 或 workflow 直接引用；它仍有独立手动用途。
- `tests/` 共 63 个文件：61 个冻结模块历史 E2E、1 个当前 TickTick 看板 E2E、1 个 owner session 单测。
- 根目录没有 `package-lock.json`；CI 使用 `npm install`，直接依赖版本固定，但传递依赖没有仓库锁文件约束。
- GitHub 仓库元数据未识别到根目录许可证（`license=null`），且根目录没有 `LICENSE` 文件。仓库为公开仓库，但许可证选择属于作者决策，本次不擅自添加 MIT/Apache 等许可。
- 已检查当前树中的常见密钥文件名与两个 PEM 文件；这不是完整的历史 secret scan，不能据此宣称整个 Git 历史绝无凭据。

## 本轮已实施的低风险清理

1. `.gitignore` 增加 Python bytecode/虚拟环境、SQLite/DB/WAL、微信解密密钥与账号绑定文件、Cloudflare `.dev.vars`、P12/PFX/mobileprovision 等本机产物和凭据忽略规则。公开 `.pem` 证书继续纳入版本控制。
2. `collect-ncwu-notices.yml` 移除 push 与 schedule 自动触发，仅保留手动触发。
3. 公告工作流增加 `publish` 布尔输入，默认 `false`：默认只生成短期预览 artifact；只有明确设置 `publish=true` 才提交公告数据到 `main` 并触发 Cloudflare 部署。
4. 更新 `scripts/xiaoxu-deploy-workflow-tests.mjs`，验证公告采集工作流没有 push/schedule 触发、默认 dry-run，以及显式发布门禁。
5. 从常规 `deploy-cloudflare.yml` 移除第二课堂会话密钥/Schema 迁移、旧 WeChat D1 控制面迁移及 Chaoxing hourly Cron Worker 部署；Pages 发布和只读审计保留。
6. 将旧 Worker 的 Wrangler `crons` 设为空数组，并为直接运行的旧 Cron 部署脚本增加显式环境变量门禁；回归测试确保常规 Pages 部署不再触发这些冻结模块。
7. 为第二课堂密钥 provision、第二课堂 D1 Schema、旧 WeChat D1 控制面迁移增加独立 opt-in 门禁；保留原有纯函数与合成迁移测试。
8. 回归测试同时检查本机数据库/密钥/虚拟环境忽略规则，并确保公开 PEM 证书不被全局忽略。
9. 修正 Windows 同尺寸数据库改写测试夹具，显式推进 mtime，避免文件系统时间戳粒度导致测试误报。
10. `AGENTS.md`、README 和项目范围文档同步记录冻结自动化边界。

## 分支与 PR 清理边界

- 完整分支分页盘点共发现 559 个 refs；当前 47 个开放 PR（37 Draft、10 Ready），467 个已关闭 PR（396 merged、71 closed-unmerged）。
- 29 个分支名带 backup/archive/old/temp 等特征；3 组重复 HEAD SHA 均与 main diverged，不能按重复 SHA 删除。
- 321 个分支满足“当前 HEAD 与已合并到 main 的 PR head SHA 完全相同、不是开放 PR head/base、名称无明显归档提示”的 Git 层面删除候选，其中 38 个名称含 TickTick/WeChat，先保留审查。完整清单见 [分支盘点报告](./BRANCH-INVENTORY-2026-12-17.md) 与 [候选 CSV](./BRANCH-DELETE-CANDIDATES-2026-12-17.csv)。
- 所有分支 refs 的 `protected` 均为 false，包括 `main`；建议单独评估 main branch protection，但本轮未修改。
- PR #528 的 head 是 PR #526 head 的后代，#528 已包含 #526 的提交和改动；后续集成时应明确合并顺序，避免重复合并。
- 不自动关闭、合并或删除任何 PR/分支。候选清单仅供所有者审查，不是删除授权。

## 活跃代码清理阶段性结果（2026-12-17）

1. **PR #527（TickTick 边界）**：修正只读路由的 Access 鉴权路径；微信同步目标分栏 ID 缺失、无效或重复映射时失败关闭，不创建替代分栏。最初 CI 暴露两条测试错误消息断言写反，已修正测试而未放宽生产逻辑；WeChat/TickTick 单元测试与 DORM OS CI 均通过。
2. **PR #528（微信只读读取引擎）**：该分支是 #526 的后代，已包含 #526 的附件解析与缓存改动，因此两者不是独立待合并功能。后续应以 #528 为微信整合主线，避免重复合并 #526。
3. #528 固定上游提交 `cebb358dd78c089e8a392f449844f28eafcce363`，核心依赖固定为 `pycryptodome==4.8.0`、`zstandard==0.26.0`；Linux 与 Windows CI 均使用合成 SQLite 数据库运行真实上游 Store 集成测试，不访问真实微信账号、进程或用户数据库。
4. Windows 首次密钥发现路径使用 `OpenProcess(0x0410)`、`VirtualQueryEx`、`ReadProcessMemory` 只读访问进程内存；合成测试静态核验固定源码不含常见进程写入/远程线程 API。有效本地密钥存在时直接复用，不需重新扫描。
5. Windows ACL 回归测试发现并修复了递归 `icacls /T` 对文件应用目录继承标志、导致既有缓存文件失去有效读取权限的问题。现在逐级加固目录并清除宽泛用户组授权；测试覆盖已有文件、新文件及其 ACL。
6. #528 的 WeChat/TickTick Linux + Windows 专项测试及完整 DORM OS CI 均已通过（head `3cd8b7fa755adf144f4bf1102033e8553eb5b337`）。#527 的 WeChat/TickTick 专项测试与 DORM OS CI 均已通过；#529 最新审计文档提交对应的 WeChat/TickTick 专项测试与完整 DORM OS CI 也均已通过。
7. 数据边界保持：聊天正文、密钥与解密数据库留在本机；WeChat Cloud 接收现有群标识/配置及状态统计；筛选后的任务候选仍按原流程进入 TickTick。没有执行生产部署或访问真实微信数据。

以上 PR 均未合并到 `main`；#526、#527、#528、#529 仍须按各自审查结果决定集成时机。

## 待处理事项

1. **许可证决策**：由仓库作者选择是否授权他人使用、修改和再分发，以及具体许可证类型。
2. **依赖可复现性**：在可联网的受控环境生成并审查 `package-lock.json`，再将 CI 改为 `npm ci`；不要手工猜测传递依赖版本。
3. **分支整理**：先输出逐分支的 open PR / merged PR / archive / backup / unique commits 对照表，再决定删除。
4. **测试入口治理**：保留当前全量兼容性测试；如要拆分 active 与 frozen suites，必须确保默认 CI 和历史模块 PR 的门禁语义不被无意改变。
5. **活跃代码收尾**：等待 #528 完整 DORM OS CI 通过，再复核最终合并差异；#526 作为已包含在 #528 中的前置 PR，不应重复合并。

## Cloudflare 线上状态限制

仓库部署链路曾自动部署 `dorm-os-chaoxing-cron`，代码配置原先每小时触发。只读 Cloudflare Worker 架构查询在当前连接可访问的账户中未找到该 Worker；这不能证明其他账户或旧部署不存在。本轮只修改仓库配置和部署工作流，没有向 Cloudflare 发布，也没有删除线上 Cron Trigger。后续若要确认或停用真实线上调度，必须在拥有该 Worker 的 Cloudflare 账户中核实后单独执行。

## 本轮未做

- 未删除冻结模块、历史文档、数据库迁移、Room schema、备份或兼容路由。
- 未删除任何分支或关闭任何 PR。
- 未改写 Git 历史、未 force-push。
- 未修改 Cloudflare Secrets、生产 D1、真实微信数据库或线上部署。
