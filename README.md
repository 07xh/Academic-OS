<div align="center">

<img src="public/icons/icon-192.png" alt="校序 Logo" width="88" />

# 校序 · 轻量任务工作台（Academic-OS）

**滴答清单只读看板与 Windows 本机微信 → 滴答任务同步工作台**

[![DORM OS CI](https://github.com/07xh/Academic-OS/actions/workflows/check.yml/badge.svg)](https://github.com/07xh/Academic-OS/actions/workflows/check.yml)
[![WeChat TickTick tests](https://github.com/07xh/Academic-OS/actions/workflows/wechat-ticktick-tests.yml/badge.svg)](https://github.com/07xh/Academic-OS/actions/workflows/wechat-ticktick-tests.yml)
![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)
![Cloudflare Pages](https://img.shields.io/badge/Cloudflare-Pages-F38020?logo=cloudflarepages&logoColor=white)

[项目简介](#项目简介) · [当前维护模块](#当前维护模块) · [系统架构与目录结构](#系统架构与目录结构) · [开发与验收](#开发与验收) · [冻结范围与归档恢复](#冻结范围与归档恢复) · [安全边界](#安全边界)

</div>

---

## 项目简介

`校序（Academic-OS）` 当前定位为聚焦**滴答清单只读看板**与**本机微信任务同步**的轻量任务工作台。

> [!IMPORTANT]
> **当前维护范围（2026-12-14 起）**：仅维护滴答清单只读看板与微信 → 滴答任务同步。其余校园模块暂时冻结，不做大规模删除；完整精简前源码快照保存在归档分支 [`archive/pre-trim-2026-12-14`](https://github.com/07xh/Academic-OS/tree/archive/pre-trim-2026-12-14)。

## 当前维护模块

### 1. 滴答清单只读看板
- **前端页面**：[`public/xiaoxu-ticktick-board.js`](public/xiaoxu-ticktick-board.js)、[`public/xiaoxu-ticktick-board.css`](public/xiaoxu-ticktick-board.css)
- **后端接口**：[`functions/api/v1/ticktick/readonly.js`](functions/api/v1/ticktick/readonly.js)
- **服务端读取层**：[`lib/ticktick-readonly.mjs`](lib/ticktick-readonly.mjs)
- **职责边界**：看板严格只读，仅展示项目、任务、状态与截止时间，不提供创建、编辑、完成或删除操作。**滴答清单是唯一任务库**，处理任务直接跳转滴答清单客户端。

### 2. 微信 → 滴答本机同步器
- **Windows 本机读取器**：[`integrations/wechat/collector.py`](integrations/wechat/collector.py)
- **规则筛选、日期识别与去重**：[`integrations/wechat/`](integrations/wechat/managed_sync.py)（含消息增强、附件文本提取与引用关联）
- **TickTick MCP 客户端**：[`integrations/wechat/ticktick_mcp.py`](integrations/wechat/ticktick_mcp.py)
- **写入约束**：新任务仅写入既有的「微信读取」项目及其既有分栏，不会自动新建第二个项目；微信消息读取、筛选与正文处理全部留在 Windows 本机完成。

### 3. 独立微信云端控制面
- **独立仓库**：[`07xh/wechat-cloud`](https://github.com/07xh/wechat-cloud)
- **职责解耦**：仅负责设备配对、授权群聊范围、采集策略下发与运行状态上报；不接收微信聊天正文、联系人、附件原文或滴答任务正文。校序本身不再充当微信设备控制面，也不维护第二份微信任务库。

## 系统架构与目录结构

```mermaid
flowchart TB
    WX["Windows 微信客户端"] --> Collector["本机 collector.py (规则筛选 / 去重)"]
    Collector <-->|"策略轮询 / 状态回报"| WC["WeChat Cloud (07xh/wechat-cloud)"]
    Collector -->|"TickTick MCP 写入"| TT["滴答清单 (唯一任务库)"]
    Browser["浏览器"] --> API["校序只读 API (functions/api/v1/ticktick/readonly.js)"]
    API -->|"TickTick MCP 只读查询"| TT
    API --> Board["滴答只读看板"]
```

```text
Academic-OS/
├── public/
│   ├── xiaoxu-ticktick-board.js   # 滴答清单只读看板前端脚本
│   ├── xiaoxu-ticktick-board.css  # 滴答清单只读看板样式
│   └── icons/                     # 站点图标资源
├── functions/
│   └── api/v1/ticktick/readonly.js # Cloudflare Pages Function 只读代理接口
├── lib/
│   └── ticktick-readonly.mjs      # TickTick MCP 只读查询封装
├── integrations/
│   └── wechat/                    # Windows 本机微信读取、筛选、去重、TickTick MCP 写入与测试
├── tests/
│   └── e2e/active/                # 滴答看板 Playwright 核心验收测试
├── scripts/                       # Node.js 单元测试与发布校验脚本
├── docs/                          # 微信本机配置、监控、部署及历史模块文档
├── apps/                          # （冻结）Android 原生客户端源码
├── workers/                       # （冻结）历史定时任务 Worker
├── migrations/                    # （冻结）历史 D1 数据库迁移
└── package.json                   # Node.js 脚本与依赖配置
```

## 开发与验收

### 环境要求

- Node.js `>= 20`
- Python `3.x`（运行 `integrations/wechat/` 本机同步器与单元测试）

### 安装与运行测试

```sh
npm install

# 运行 Node.js 核心与兼容性检查套件
npm run check

# 运行滴答看板 Playwright 浏览器回归测试（仅执行 tests/e2e/active/）
npm run test:e2e

# 运行全量检查（check + e2e）
npm run test:all
```

> [!NOTE]
> - `tests/e2e/` 根目录下的旧校园模块用例保留为冻结模块历史测试，不进入常规门禁。
> - 微信 / TickTick Python 单元测试由 [`.github/workflows/wechat-ticktick-tests.yml`](.github/workflows/wechat-ticktick-tests.yml) 自动执行。
> - 精简与迭代通过独立分支和 PR 验收，不直接修改 `main`，也不自动触发生产部署。

## 冻结范围与归档恢复

### 暂时冻结的模块

以下模块保留源码、历史记录与兼容入口，但不再作为当前产品主线，不新增功能、不主动重构、不批量删除：

- Android 原生客户端及其导航、课表、任务与个人中心页面
- 课表、成绩、考试、学习通、第二课堂及校园服务
- 校园公告、校历、空教室、运动、电费、NFC 与场景工具
- 校序自有任务库、旧候选审核、历史 D1 / Room 数据结构及迁移
- 与上述模块对应的历史 PR、测试、构建工作流与文档

网站默认进入滴答看板且主导航仅展示滴答看板；旧路由暂时保留以兼容历史链接，但不代表对应模块仍在维护。

### 归档快照说明

- **完整精简前源码快照**：[`archive/pre-trim-2026-12-14`](https://github.com/07xh/Academic-OS/tree/archive/pre-trim-2026-12-14)（基于提交 `525e5ebc823412558d7f3d2ae060d0678ab2aa29` 创建）
- **精简工作分支**：`chore/ticktick-wechat-only-2026-12-14`
- 归档分支仅包含 Git 源码与历史，不包含 Cloudflare Secrets、生产 D1 数据、Windows 本机微信数据库或 DPAPI 凭据。

## 安全边界

- **凭据隔离**：TickTick PAT 仅保存在 Windows DPAPI 本地配置或 Cloudflare Pages Secret `TICKTICK_MCP_TOKEN` 中，严禁提交至仓库。
- **读写分离**：网站看板严格只读；仅本机微信同步器可通过 TickTick MCP 写入微信任务。
- **数据最小化**：不向 D1、日志或公开仓库上传聊天正文、附件原文、联系人、Cookie、Token 或学校账号凭据。
- **只读与授权范围**：不调用微信发送接口，不读取未授权群聊。

## 相关文档

- [Windows 本机微信同步配置 (XIAOXU-WECHAT-PC-SETUP)](docs/XIAOXU-WECHAT-PC-SETUP.md)
- [微信云端监控说明 (XIAOXU-WECHAT-CLOUD-MONITOR)](docs/XIAOXU-WECHAT-CLOUD-MONITOR.md)
- [微信待办直连说明 (XIAOXU-WECHAT-TODO-DIRECT)](docs/XIAOXU-WECHAT-TODO-DIRECT.md)
- [微信消息增强说明 (XIAOXU-WECHAT-MESSAGE-ENRICHMENT)](docs/XIAOXU-WECHAT-MESSAGE-ENRICHMENT.md)
- [主分支 CI 后部署说明 (DEPLOY-AFTER-MAIN-CI)](docs/DEPLOY-AFTER-MAIN-CI.md)
