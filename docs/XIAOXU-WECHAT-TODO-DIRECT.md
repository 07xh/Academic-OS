# 校序微信任务：上游 wechat-todo 直连滴答清单

## 架构决定

微信任务链路必须绕过校序：

```text
本机微信 → 上游 wechat-cli → 上游 wechat-todo Skill / AI Agent
          → 滴答清单 MCP（https://mcp.dida365.com）
          → 滴答清单（唯一任务库）
```

校序网站是旁路管理端，不是消息中转站、任务写入代理或第二任务库：

- 不接收微信消息正文作为待办候选。
- 不创建 academic_assignments 任务副本。
- 不审核、确认、完成或删除微信待办。
- 不实现第二套去重、改期和任务状态机。
- 不把 AI Agent 的任务操作转发到滴答清单。

网站后续只允许提供两类能力：
1. 微信自动化运行配置与运行健康状态（本机 Agent/运行器主动读取配置；网站不处理任务内容）。
2. 通过**只读**滴答 MCP 工具展示任务、截止日期和完成状态。网站不得调用 create/update/complete/delete 工具。

## 复用范围

此目录下的 `upstream/skills` 是从 `syskuku/wechat-todo` 原样引入的上游文件：
- `wechat-todo`：全量会话扫描、增量断点、任务分类、日期/改期处理、Markdown 工作区和滴答 MCP 工作流。
- `wechat-local`：本机微信查询、导出、压缩消息检索脚本及命令参考。

上游项目本身通过 MCP over HTTP 连接滴答清单：
- Endpoint: `https://mcp.dida365.com`
- Authorization: `Bearer <Personal Access Token>`
- 工具由本机 AI Agent 调用；不是 Cloudflare Functions 代理。
- 上游 Skill 要求创建前同时检查未完成列表、已完成列表和关键词搜索，避免重复创建。

上游源仓库： https://github.com/syskuku/wechat-todo

## 本机安装

在仓库根目录的 PowerShell 执行：

```powershell
& .\integrations\wechat\install-upstream-skills.ps1
```

该脚本只安装上游 Skill 文件，不替换已安装的 `~/.wechat-cli` 工具链，不覆盖微信密钥、数据库配置、Python 环境或现有 MCP 凭据。完成后在支持 Skills 与 MCP 的本机 AI Agent 中重载 Skills，并从专用工作区运行“更新待办”。

如果 AI Agent 尚未连接滴答 MCP，按上游 `SKILL.md` 的首次使用说明配置一次。复用现有 Personal Access Token；不得把令牌写入 Git、校序 D1 或前端代码。

## 旧校序候选系统处置

本分支首先移除网页任务页、数据连接页和采集管理页的微信候选审核和定时查询。数据连接页保留电脑绑定与撤销，采集管理页保留已授权群、运行时段、暂停和设备回执。学习通的待核实消息仍走原来的入口。

生产切换依赖 Windows 上的上游流程完成真实数据验收。届时停用旧采集器向 `/api/v1/wechat/ingest` 上传，以及 App 和旧客户端对 `/api/v1/wechat/candidates` 的审核调用，再移除对应服务端逻辑。历史 D1 记录与既有迁移保持可追溯，旧候选不批量复制到滴答清单。

## 只读展示的边界与未完成项

Cloudflare Pages 无法直接读取本机 AI Agent 的 MCP 会话。网站只读任务视图需要在服务端建立一个**受限 MCP 只读客户端**，或使用已存在的安全只读连接；它必须只允许 list/search/get 类工具。此功能需要把同一个现有滴答 Personal Access Token 作为 Cloudflare Secret 配置，不能复用 ChatGPT 连接状态，也不能把令牌下发浏览器。

在只读 MCP 客户端和真实接口验收完成前，网站不得显示“已连接”或伪造任务列表。此项与微信→滴答的直接同步链路相互独立。
