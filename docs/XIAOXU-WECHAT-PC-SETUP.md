# Windows 微信读取器 → WeChat Cloud 控制面 + 滴答清单直连

## 目标架构

- Windows 微信客户端保持正常登录。
- 本地 `collector.py` 复用已安装的 `wechat-cli-plus` 读取代码，按本机选择的群聊和游标读取消息。
- 原有本地规则筛选器提取任务候选、明确日期和安全链接。
- `ticktick_mcp.py` 通过滴答清单 MCP 将新任务统一写入既有 `微信读取` 项目及对应分栏；所有同名 `微信待确认` 旧项目仅作为历史查重来源。
- 滴答清单是唯一任务库。校序网站不再接收微信消息正文、不再保存候选任务副本。
- ChatGPT 独立读取已连接的滴答清单，按单独配置的定时任务审核；电脑不需要安装 GPT、AI Agent 或 Skills。

## WeChat Cloud 独立控制服务

Windows 本地读取器可以继续复用本机微信读取、规则筛选和 TickTick MCP 同步链路；设备配对、采集策略轮询和运行状态回报可切换到独立的 WeChat Cloud，不再依赖校序网站在线。

- API：`https://wechat-cloud-dev.3267597860.workers.dev`
- 本地读取、解密、HMAC 群标识生成和 TickTick 任务内容仍留在电脑。
- WeChat Cloud 只保存设备信息、用户选择的群显示标签/不可逆 HMAC 群标识、采集策略和运行状态。
- 当前云端不接收微信消息正文、联系人、消息 ID、附件、原始数据库或 TickTick 任务内容。

### 新电脑首次绑定

管理员需要先在 WeChat Cloud 管理端签发一个 10 分钟有效的一次性配对码，然后在 Windows 项目目录执行：

```powershell
& .\\integrations\\wechat\\run.ps1 cloud-setup
```

程序会先让用户选择本机允许读取的群并验证 TickTick MCP PAT，再提示输入一次性配对码。配对码输入不回显；服务端只保存其 SHA-256 摘要。配对成功后，设备令牌通过 Windows DPAPI 加密保存在本机配置中；远程管理默认暂停，不会自动开始读取或同步。检查本机群范围和云端策略后，显式运行 `manage-enable` 才启用。

### 已有校序设备迁移

如果电脑已经有 `xiaoxu-bridge.json`，使用：

```powershell
& .\\integrations\\wechat\\run.ps1 migrate-cloud
```

迁移会保留原有群白名单、HMAC 密钥、TickTick PAT 和本机读取游标，只替换云端地址、设备 ID 与设备令牌。迁移后远程管理默认暂停；检查新策略后显式运行 `manage-enable` 才恢复。旧校序云端设备不会自动撤销；确认新控制通道验收通过后，再到原管理端单独撤销旧设备。

迁移后，`managed_sync.py` 会自动将控制轮询和状态回报发送到 `/v1/devices/me/control`。原校序站点配置仍可继续使用旧 `/api/v1/wechat/control` 路径，保持向后兼容。

### 迁移后验收

```powershell
& .\\integrations\\wechat\\run.ps1 status
& .\\integrations\\wechat\\run.ps1 verify
& .\\integrations\\wechat\\run.ps1 preview
& .\\integrations\\wechat\\run.ps1 audit
```

确认群范围、规则和 TickTick 结果后，再手动执行 `sync`。首次迁移只验证设备控制和状态回报，不会把历史聊天记录上传到云端。

## 电脑准备

用户已安装 PC 微信、wechat-cli-plus（由 syskuku/wechat-todo 安装器铺设到 `%USERPROFILE%\\.wechat-cli\\tool`）和 Python 3.12。运行桥接程序时沿用这份上游源码，不安装第二套微信读取工具。

### 首次准备 Python 3.12 运行环境

上游安装器提供的是 `tool/` 源码和架构依赖目录；校序桥接器使用隔离的 Python 3.12 虚拟环境，避免把预编译依赖目录混入其他 Python 环境。只需执行一次：

```powershell
$cliHome = Join-Path $env:USERPROFILE ".wechat-cli"
py -3.12 -m venv (Join-Path $cliHome "py312-venv")
$python = Join-Path $cliHome "py312-venv\Scripts\python.exe"
& $python -m pip install --upgrade pip
& $python -m pip install "click>=8.1,<9" "pycryptodome>=3.19,<4" "zstandard>=0.22,<1"
```

若 `py -3.12` 不可用，先安装 Python 3.12 并启用 Python Launcher。此步骤只安装上游 CLI 所需 Python 依赖，不会重新提取密钥、覆盖 `all_keys.json` 或重置同步游标。

`run.ps1` 的命令：

| 命令 | 用途 |
|---|---|
| `setup` | 旧版校序设备绑定；新设备请使用 `cloud-setup` |
| `cloud-setup` / `migrate-cloud` | 新建 WeChat Cloud 设备或迁移已有设备；`ticktick-token` 仍可单独更新滴答 PAT |
| `verify` | 只检查滴答 MCP 连接和工具列表，不读取微信、不写任务 |
| `status` | 显示已选群、游标数量和滴答配置状态 |
| `preview` | 本机读取和规则预览；`待远端查重` 仅表示候选动作，不代表远端没有同一任务 |
| `audit` | 连接滴答 MCP，只读执行与正式同步相同的去重匹配；显示已存在、未匹配和需人工核对项，不创建/更新/删除任务、不推进游标 |
| `sync` | 读取授权群并直连滴答 MCP 写入任务；应先完成 `audit` |
| `manage-enable` / `manage-disable` | 本机启用或停止网站控制策略 |
| `manage-groups` | 在电脑上重新选择允许读取的群 |
| `scheduled` | 供 Windows 计划任务使用，先检查网站控制策略 |

## 初始化

1. 在校序网站的「微信采集管理」页面创建 Windows 设备，复制设备 ID 和一次性设备凭据。
2. 在 Windows 项目目录执行：

```powershell
& .\integrations\wechat\run.ps1 setup
```

3. 输入设备 ID、一次性凭据，逐个输入允许读取的微信群名。
4. 按提示输入滴答 MCP Personal Access Token（PAT）。输入不会回显，凭据通过当前 Windows 用户 DPAPI 加密保存在 `%USERPROFILE%\.wechat-cli\xiaoxu-bridge.json`。
5. 已有旧版校序设备配置的电脑不需要重新绑定，执行：

```powershell
& .\integrations\wechat\run.ps1 ticktick-token
```

## 首次验证

```powershell
& .\integrations\wechat\run.ps1 status
& .\integrations\wechat\run.ps1 verify
& .\integrations\wechat\run.ps1 preview
& .\integrations\wechat\run.ps1 audit
```

确认群聊范围、候选标题、分栏和日期识别符合预期后，再手动执行：

```powershell
& .\integrations\wechat\run.ps1 sync
```

同步完成后，在滴答清单的「微信读取」项目检查任务是否进入正确分栏，并核对来源群聊、消息时间、截止日期和脱敏后的消息摘要。只有确实不确定的事项才应进入「待确认」分栏；不再附加「微信待审核」标签。首次验收建议先只选一个本人正常参与的课程群。

## 用户范围与发言人角色

在网站「微信采集管理」中展开「个人适用范围与职务」：

- 学校、校区、年级、专业、班级可填写多个别名，用中文逗号分隔。
- 「本人职务」填写自己实际承担的职责，例如学习委员；通知中明确涉及该职务时会标为高优先级。
- 「明确排除词」只填写能够确定不适用的通知短语。
- 范围不明确的消息不会被自动丢弃，进入「微信读取」项目内的「待确认」分栏；不创建独立审核标签。

在「发言人角色与任务优先级」中按群聊和微信显示名添加映射：

- 老师/上级：中优先级。
- 班委/班长：低优先级。
- 普通同学/其他：不额外提升优先级。
- 本人职务关键词匹配：高优先级。

角色匹配必须人工配置，不根据姓名、头像或群名猜测身份。TickTick 优先级值为 0（无）、1（低）、3（中）、5（高）。

## 任务目标、去重与失败保护

- **唯一写入项目为「微信读取」**，新任务按类别写入「待确认」「作业学习」「活动通知」「考试安排」四个分栏。程序不会自动创建项目；目标项目或必要分栏不存在时停止写入。
- 「微信待确认」只作为旧项目历史查重来源。若账号内存在多个同名旧项目（包括已关闭和仍开启的遗留项目），程序会收集全部项目 ID 一并查重，不把它们作为新任务写入目标。若同一来源同时存在于「微信读取」与旧项目，`audit` 会列出历史副本，但不会自动删除、关闭或修改副本；若任务只存在于某个旧项目且唯一匹配，正式 `sync` 才按受控逻辑迁移到「微信读取」。旧项目中已放弃的记录保持归档，不会被重新激活。
- 新任务正文不写入微信消息 ID、通知 ID、任务键或群键。稳定消息键只在本机处理期间使用；旧版本留下的内部标记仅作向后兼容，更新旧任务时会清理。
- 幂等性通过来源群聊、原始消息文本、事项标题及截止周期进行核对；同时兼容旧任务中已有的内部标记。对于历史任务正文已被整理、未保留原始消息的情况，额外以来源群、发言人和发送时间（精确到分钟）辅助确认同一条来源消息。
- `preview` 不访问滴答清单；必须运行 `audit` 才能看到远端去重结果。`audit` 与正式同步共用 `_find_existing_task`，但只执行项目/任务读取，不创建项目、分栏、标签或任务，也不更新现有任务、不推进游标。
- 对旧归档项目中带有“已合并到「微信读取」中的对应任务；此记录仅作历史保留。”标记的记录，只有来源群聊与原始消息文本同时匹配才会拦截重复创建。
- 已存在的唯一匹配任务跳过创建；旧项目中仍有效的任务按受控逻辑迁移，已放弃记录不迁移；多个候选匹配或截止周期不明确时停止本轮，避免误更新。
- 每轮检查「微信读取」的未完成/已放弃任务、最近 365 天已完成任务，以及所有同名「微信待确认」项目（开放或关闭）的历史任务。
- 只有所有任务均确认创建或已存在后才推进本机游标；中途失败不推进，重试时再次查重。

## 自动同步

手动预览和同步验收通过后，才选择启用 Windows 计划任务：

```powershell
& .\integrations\wechat\schedule.ps1 status
& .\integrations\wechat\schedule.ps1 install
```

计划任务每 15 分钟检查一次；默认北京时间 07:00–23:00。启用网站管理后，实际群聊和时段以电脑主动拉取的网页策略为准。电脑关机、休眠或 Windows 用户未登录时无法读取新消息。

排查重复采集时，先看 `schedule.ps1 status` 的任务状态和执行入口。Windows 可能保留旧任务名；同一仓库的 `run.ps1 scheduled` 是直达入口，不等于另一个读取器，也不能仅凭它推断时段。`Disabled` 不会自动触发。状态检查不会读取聊天、推进游标或安装任务。

关闭：

```powershell
& .\integrations\wechat\schedule.ps1 remove
```

## Cloudflare Pages 滴答只读看板 Secret 配置

部署到正式 Pages 项目 `dorm-os` 前，需要单独配置服务端 Secret：

**Cloudflare 控制台方式**
1. 打开 Cloudflare → Workers & Pages → Pages → `dorm-os`。
2. 进入 Settings → Variables and Secrets → Production。
3. 新增 Secret，名称必须为 `TICKTICK_MCP_TOKEN`。
4. 值使用滴答清单 MCP 的 Personal Access Token（PAT），不要使用 ChatGPT 连接器内部凭据。
5. 保存后触发一次正式 Pages 部署，使生产环境应用该 Secret。

**已有 Wrangler 环境的命令行方式**

在已登录且指向正确 Cloudflare 账号的终端执行：

```powershell
npx wrangler@4 pages secret put TICKTICK_MCP_TOKEN --project-name=dorm-os
```

按提示在终端输入 PAT；不要把 PAT 写进命令参数、PowerShell 历史、仓库文件或聊天。该命令只设置 Secret，不会自动部署当前 Git 分支。

部署后由只读生产配置审计检查 Secret 名称是否存在；它不会读取、回显或验证 PAT 本身。最终有效性必须通过校序网站登录后的「滴答清单」看板实际读取确认。未配置时接口应返回 `ticktick_not_configured`，不得显示假数据。

## 校序网站

- 「微信采集管理」只管理设备绑定、群聊白名单、运行星期/时段、间隔、暂停/恢复、单次同步请求及设备健康状态。
- Windows 运行器主动轮询控制策略；网站的单次同步按钮只登记一次请求；电脑在线且进入已配置的允许运行时段后才会领取执行，网页不能远程启动电脑。
- 「滴答清单」页面通过 Cloudflare Pages Function 使用服务端 Secret `TICKTICK_MCP_TOKEN` 只读查询清单和任务。
- 滴答看板不提供创建、编辑、完成、删除操作。
- Cloudflare D1 不保存微信任务正文、标题、消息标识或截止日期。

## 安全要求

- 微信设备凭据与滴答 PAT 分别由 Windows DPAPI 保护。
- PAT 不得写入 Git、前端代码、日志、聊天或校序 D1。
- 设备控制仅发送群聊不透明标识、显示标签、策略版本和每群计数。
- 不读取未授权群聊，不调用微信发送接口。
- 规则筛选只是保守候选提取，并不具备 AI 语义理解；改期、取消和复杂日期由 ChatGPT 后续审核，重复由本机 TickTick 同步器和只读 `audit` 按来源与事项周期核对。
- 历史 D1 候选记录及迁移保留用于审计，不自动迁移到滴答清单，避免重复任务。
- 新部署只初始化 `academic_wechat_devices` 与 `academic_wechat_controls`；历史迁移 `0017/0018` 保留，不再由常规部署执行。已有候选表和记录不删除、不改写。

## 当前未完成的验收

- [ ] Windows 电脑配置滴答 MCP PAT 并通过 `verify`
- [ ] 单个授权群 `preview` 核对本机候选
- [ ] `audit` 确认已存在任务全部匹配，未匹配项逐条核对后再决定是否同步
- [ ] 首次 `sync` 在滴答清单实际出现任务
- [ ] 相同消息重复运行不产生重复任务
- [ ] 网络中断后重试且游标安全
- [ ] Cloudflare Pages 设置 `TICKTICK_MCP_TOKEN` Secret
- [ ] 网站登录后只读看板实际读取成功
- [ ] Windows 定时任务按网站策略运行
- [ ] ChatGPT 独立定时审核任务单独配置并验收
