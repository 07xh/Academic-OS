# Academic-OS 微信本地读取引擎

## 上游与版本固定

Academic-OS 复用 [wechat-readonly-mcp](https://github.com/Sereneoned/wechat-readonly-mcp) 的本地读取实现，不再依赖旧的 wechat-cli-plus 0.2.4。

- 上游仓库：https://github.com/Sereneoned/wechat-readonly-mcp
- 固定提交：cebb358dd78c089e8a392f449844f28eafcce363
- 固定源码目录：%LOCALAPPDATA%\Academic-OS\vendor\wechat-readonly-mcp-cebb358dd78c\server
- 上游许可证：MIT（随固定源码包保留）
- 核心运行依赖固定：`pycryptodome==4.8.0`、`zstandard==0.26.0`

只下载固定提交，不跟随上游 main 自动更新。升级时必须先审查上游变更、更新提交锁定值并通过本仓库测试。

## 首次安装

在 Windows PowerShell 中进入 integrations\wechat：

    .\run.ps1 reader-setup

该命令只下载固定源码、逐个校验上游 Git blob SHA-1 并安装核心依赖及现有附件解析依赖。它不会扫描微信账号、提取密钥或读取聊天内容。

仍复用现有 Python 3.12 虚拟环境：

    %USERPROFILE%\.wechat-cli\py312-venv

不再要求存在 %USERPROFILE%\.wechat-cli\tool\entry.py，也不再导入 wechat_cli。

## 账号选择

- 只发现一个微信 4.x 账号时，自动固定到该账号。
- 首次使用时会在本机缓存根目录写入 active_account.json，将现有共享任务游标绑定到该账号。
- 后续发现多个账号时，优先复用本地绑定；没有绑定时默认失败关闭，不会猜测当前账号。
- 如需首次明确选择账号，在运行 PowerShell 会话中指定：

    $env:WECHAT_ACCOUNT = "目标账号的完整 account_id"
    .\run.ps1 preview

可以检查本机 xwechat_files 账号目录；不要把账号标识写入云端配置。切换到另一个账号目前不支持直接修改环境变量，因为任务游标仍是共享状态；必须先设计并执行独立游标迁移，不能直接删除绑定文件或复用旧游标。若账号目录不唯一或无法读取，采集器保留原游标。

## 首次密钥发现行为（Windows）

`reader-setup` 只下载固定源码并安装依赖，不会扫描微信账号、提取密钥或读取聊天内容。

首次运行 `preview`、`audit` 或 `sync` 时，如果所选账号没有有效的本地 `all_keys.json`，且无法从路径匹配的旧版配置安全迁移密钥，上游固定引擎会发现 `Weixin.exe` 进程，并使用 `OpenProcess(0x0410)`（`PROCESS_QUERY_INFORMATION | PROCESS_VM_READ`）、`VirtualQueryEx` 和 `ReadProcessMemory` 读取进程内存中的数据库密钥材料，再用数据库页头校验候选密钥。

这是只读进程内存访问，不是代码注入。当前固定提交的 Windows 路径未调用 `WriteProcessMemory`、`CreateRemoteThread`、`VirtualAllocEx` 或 `NtWriteVirtualMemory`。成功提取的密钥只写入账号隔离目录中的 `all_keys.json`；该目录 ACL 限制为当前 Windows 用户和 SYSTEM。若有效密钥文件已存在，则直接复用，不需要重新扫描进程。

## 本地持久化缓存

根目录：

    %LOCALAPPDATA%\Academic-OS\wechat-readonly\accounts\<账号目录名>\

主要内容：

- active_account.json：当前共享任务游标绑定的微信账号标识。
- all_keys.json：本地数据库解密密钥映射。
- db_cache\*.db：解密后的 SQLite 数据库副本。
- db_cache\_academic_os_mtimes.json：源数据库/WAL 快照和缓存提交状态。
- voice_cache\：上游引擎的本地语音缓存目录；当前 Academic-OS 任务采集尚未启用语音转写。

**这些文件属于敏感本地数据。** 目录 ACL 仅授予当前 Windows 用户和 SYSTEM；不写入仓库，不上传 Cloudflare、WeChat Cloud 或 TickTick，也不要手动复制到网盘或共享目录。既有云端控制协议仍会同步哈希群标识、配置的群名称/策略及状态统计，但不会上传聊天正文或解密数据库。

### 缓存一致性

1. 每个微信账号独立缓存目录和跨进程锁。
2. SQLite 解密副本通过临时文件构建，成功后原子替换。
3. 增量 WAL 仅在基础 DB 快照、WAL salts、已提交 WAL 位置的末段校验值及缓存文件一致时启用。
4. WAL 增量先复制现有解密库到临时文件，再应用新增帧；校验源 DB/WAL 未变化后才提交。
5. 源文件在构建期间变化时最多重试一次；仍变化则停止，不推进读取游标。
6. 解密后的 SQLite 使用只读 URI 打开；业务层不写入微信数据库。
7. 消息去重身份继续使用旧缓存路径身份规则，尽量保持升级前已保存的消息键和任务去重结果。

## 当前集成边界

已经切换的部分：

- 微信账号发现与明确账号固定。
- SQLCipher 数据库密钥发现由上游引擎负责；若旧版配置明确指向当前账号且密钥文件格式有效，会先将旧密钥安全迁移到账号隔离目录，避免不必要地重新扫描微信进程内存。
- 解密数据库缓存及 WAL 增量由本地适配器负责。
- 联系人、Name2Id、消息表和消息内容解析复用上游 WeChatReadonlyStore。
- Academic-OS 原有群白名单、任务规则、引用关联、游标、附件摘要缓存和滴答同步继续保留。

暂未切换的部分：

- 附件文本预览仍使用 Academic-OS 当前的受限解析器和 DPAPI 摘要缓存；没有直接开放上游文件解析器的全部 256 MiB 读取范围。
- 本地语音转写和图像解码尚未接入任务采集流程。
- 未修改 WeChat Cloud API、TickTick API、生产 D1、真实微信数据库或线上部署。云端控制协议保持原样：仅同步既有群名/哈希群标识、策略与状态统计；筛选后的任务候选仍按既有流程进入 TickTick。

## 运行与验收

安装后先运行：

    .\run.ps1 status
    .\run.ps1 preview

status 不读取微信消息；preview 才会初始化本地读取引擎并扫描已经选择的群。建议先预览，再执行 audit，确认后再运行 sync。

发生缓存锁冲突时，先确认没有另一个手动或计划任务采集进程正在运行，不要直接删除锁文件。若数据库/WAL 持续变化，等待微信空闲后重试。

CI 在 Linux 与 Windows 上使用合成 SQLite 数据库验证固定上游读取引擎、账号隔离、缓存和消息解析；测试不访问真实微信账号、进程或用户数据库。Windows 合成测试还核对密钥发现代码只使用查询/读取进程内存的接口，并检查安装脚本中的上游文件哈希与运行时锁定表一致。

本次改造只提交独立分支和 PR，不部署生产。
