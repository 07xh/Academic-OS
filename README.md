# 校序 · 轻量任务工作台

> **当前维护范围（2026-12-14）：只维护滴答清单只读看板与微信任务同步。** 其他校园功能暂时冻结，不做大规模删除；完整源码快照保存在归档分支。

## 当前保留

### 1. 滴答清单看板

- 页面：`public/xiaoxu-ticktick-board.js`、`public/xiaoxu-ticktick-board.css`
- API：`functions/api/v1/ticktick/readonly.js`
- 服务端读取：`lib/ticktick-readonly.mjs`
- 看板只读：读取项目、任务、状态和截止时间；不创建、编辑、完成或删除任务。
- **滴答清单是唯一任务库**；需要处理任务时跳转滴答清单本身。

### 2. 微信 → 滴答同步

- Windows 本机读取器：`integrations/wechat/collector.py`
- 规则筛选、日期识别、去重和写入：`integrations/wechat/`
- TickTick MCP 客户端：`integrations/wechat/ticktick_mcp.py`
- 新任务只写入已有的「微信读取」项目及其既有分栏；不会自动创建第二个项目。
- 微信消息读取、筛选和任务正文处理留在 Windows 本机完成。

### 3. 独立微信云端控制

- 独立仓库：[`07xh/wechat-cloud`](https://github.com/07xh/wechat-cloud)
- 只负责设备配对、授权群范围、采集策略和运行状态。
- 不接收微信聊天正文、联系人、附件原文或滴答任务正文。
- 校序不再充当微信设备控制面，也不维护第二份微信任务库。

## 架构

```text
Windows 微信客户端
    │
    ▼
本机 collector.py → 本机规则筛选 / 去重 → TickTick MCP 写入
    │                                      │
    └── 策略轮询 / 状态回报 ── WeChat Cloud │
                                           ▼
                                      滴答清单
                                           ▲
浏览器 → 校序只读 API → TickTick MCP 只读查询
                                           │
                                           ▼
                                      滴答看板
```

## 暂时冻结的范围

以下模块保留源码、历史记录和兼容入口，但不再作为当前产品主线，不新增功能、不主动重构、不批量删除：

- Android 原生客户端及其导航、课表、任务和个人中心页面
- 课表、成绩、考试、学习通、第二课堂及校园服务
- 校园公告、校历、空教室、运动、电费、NFC 与场景工具
- 校序自有任务库、旧候选审核、历史 D1/Room 数据结构及迁移
- 与上述模块对应的历史 PR、测试、构建工作流和文档

网站默认进入滴答看板；主导航只展示滴答看板。旧路由暂时保留以兼容历史链接，但不代表这些模块仍在维护。

## 归档与恢复

- 完整精简前源码快照：[`archive/pre-trim-2026-12-14`](https://github.com/07xh/Academic-OS/tree/archive/pre-trim-2026-12-14)
- 精简工作分支：`chore/ticktick-wechat-only-2026-12-14`
- 归档分支基于精简前 `main` 提交 `525e5ebc823412558d7f3d2ae060d0678ab2aa29` 创建。
- 归档分支保存 Git 源码和历史，不包含 Cloudflare Secrets、生产 D1 内容、Windows 本机微信数据库或 DPAPI 凭据；这些运行时数据不在本次操作范围内。

## 开发与验收

- Node.js：`npm run check`
- 浏览器回归：`npm run test:e2e`（当前只运行 `tests/e2e/active/` 的滴答看板核心验收；原 `tests/e2e/` 根目录下的校园模块用例保留为冻结模块历史测试，不进入常规门禁）
- 微信/TickTick Python 单元测试：由 `.github/workflows/wechat-ticktick-tests.yml` 执行。
- `.github/workflows/deploy-cloudflare.yml` 只发布当前 Pages 网站并执行只读核验；冻结的校园会话 Schema、旧 WeChat D1 控制面和学习通 hourly Cron Worker 不再进入常规部署。
- 本次精简通过独立分支和 PR 验收；不直接修改 `main`，不自动部署生产。

## 安全边界

- TickTick PAT 仅保存在 Windows DPAPI 配置或 Cloudflare Pages Secret `TICKTICK_MCP_TOKEN`，不得提交仓库。
- 网站看板只读；只有本机微信同步器可以通过 TickTick MCP 写入微信任务。
- 不把聊天正文、附件原文、联系人、Cookie、Token 或学校账号凭据上传到 D1、日志或公开仓库。
- 不调用微信发送接口，不读取未授权群聊。
