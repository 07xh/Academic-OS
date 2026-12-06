# 校序 Auth Center：Yuvix 1.9.91 静态研究与实施方案

> 状态：研究分支；只记录分析结论与实施约束，不改变生产认证，不执行数据库迁移。  
> 基线：Academic-OS `main`，提交 `ac90cceb7f7f8baa21021ddcaaba287911ff0203`。  
> 参考对象：用户提供的 `YuvixLearningAssistant-1.9.91_Setup.exe`。本次对安装包做静态提取与代码/字节码检查，没有运行安装器、启动程序、连接其认证服务器或使用真实账户。

## 1. 结论摘要

1. Yuvix 不是“本地 Python 程序直接完成账号认证”。它采用 Electron 前端 + 本地 Flask/Python 服务 + 远程统一认证 API 的三层结构。
2. Yuvix 的本地后端主要是认证 API 客户端和本机业务协调层。账号密码、邮箱验证码、注册、登录、改密、重置密码等请求被转发到远程服务；远程服务的实现不在安装包内。
3. Yuvix 已经设计了邮箱注册/验证、邮箱验证码登录、密码找回、Bearer Token、会话管理、设备管理、会员状态等完整客户端流程。它的账号中心值得借鉴的是职责拆分和 API 契约，不是可直接复用的服务器端认证实现。
4. 校序已有多用户业务数据模型和统一鉴权入口，但生产启用的 `owner_password` 模式仍然是单所有者口令。不能把“表中有 user_id”误认为“已经支持公开注册”。
5. 建议先用 Better Auth 做独立 D1 原型验证，再决定是否替换/承接当前会话实现。原有 `academic_users.id` 必须保持稳定；任何迁移都不能把现有个人数据搬到新 user_id 或覆盖原记录。
6. 开放注册前必须处理 TickTick 全局令牌问题：当前只读接口从环境变量读取一个全局 `TICKTICK_MCP_TOKEN`，没有按 user_id 隔离。未改造前不能把该接口开放给所有注册用户。

## 2. Yuvix 1.9.91：确认的架构

安装包为 NSIS 安装器，内部包含应用资源包。提取后的目录显示：

- Electron 客户端资源：`resources/app.asar`
- Python 后端可执行文件：`resources/backend/yufeng-backend.exe`
- Flask 页面与静态资源：`resources/backend/templates/`、`resources/backend/static/`
- Python 运行时为 3.12；后端包含 Flask 3.1.3、Werkzeug 及 Requests 相关模块。

逻辑关系：

```text
Electron UI (app.js / preload / main)
        |
        | 本机 HTTP API + Bearer Token
        v
Flask / Python 本地服务
        |
        | HTTPS + App Key + Device ID + Bearer Token
        v
远程统一认证 API
        |
        +-- 账号、邮箱验证、密码、会话、设备、会员等
```

本地服务绑定回环地址（代码中可见 127.0.0.1），职责包括本地状态、学习通连接、轮询、脚本桥接、AI 代理、更新检查和认证 API 转发。远程认证服务负责最终账号身份判断。

## 3. Yuvix：认证流程与 API 契约

### 3.1 登录

从 `resources/backend/static/js/app.js` 可确认：

1. 登录页要求账号、密码、邮箱验证码及用户协议确认。
2. 点击发送验证码时，前端调用本地 `/api/auth/login/send-code`，提交 username/password。
3. 本地后端调用远程认证客户端的 `POST /auth/login/send-code`。
4. 登录提交时，前端调用本地 `/api/auth/login`，提交 username、password、emailCode。
5. 本地后端转发至远程 `POST /auth/login`。客户端也支持传递 totpCode，但当前静态页面的普通登录请求没有填入该字段。
6. 成功响应中提取 token/accessToken，后续请求使用 `Authorization: Bearer <token>`。

### 3.2 注册、找回与改密

- 注册：username、password、email、emailCode；inviterCode 为可选字段。
- 注册邮箱验证码：本地 `/api/email/send-code`，场景为 register。
- 密码找回：邮箱、验证码、新密码；验证码场景为 reset。
- 登录验证码：账号密码验证后，向已绑定邮箱发送验证码。
- 修改密码：旧密码、新密码、邮箱验证码。
- 远程 API 客户端还暴露 logout、session-check、profile、sessions、devices、bindings、membership 等方法。

### 3.3 会话与设备管理

远程 API 客户端包含：

- `GET /account/sessions`
- `DELETE /account/sessions/{session_id}`
- `POST /account/sessions/revoke-others`
- `GET /account/devices`

本地轮询器会定期执行 session-check，并区分 TOKEN_INVALID、SESSION_REVOKED、SESSION_EXPIRED、SESSION_IDLE_TIMEOUT、DEVICE_REMOVED、PASSWORD_CHANGED、ACCOUNT_BANNED 等状态。只有明确的认证失效/账号封禁状态才清理本地 Token；限流、维护和网络故障不应被误判为登录失效。

### 3.4 本地凭据保存与边界

- Electron 主进程使用 Electron safeStorage 读写本地认证 Token 文件；静态代码显示加密不可用时存在原始数据回退路径，因此不能把该回退视为等价的安全加密。
- Python 包含 DPAPI-backed JSON store，使用 Windows CryptProtectData/CryptUnprotectData，并提供原有明文 JSON 迁移读取。
- 客户端包含一个设备标识，并通过请求头传递给远程 API。
- 安装包内含应用签名/封条检查逻辑。该逻辑用于本地应用配置完整性校验，不等于账号认证；嵌入客户端的校验材料不能被当成服务器端秘密。

### 3.5 无法从安装包证明的事项

远程统一认证服务的源代码、数据库和运行配置没有包含在安装包中。因此本次不能确认：

- 服务端密码哈希算法、参数与密码策略；
- 邮箱验证码的生成、存储、原子消费、过期与服务端限流；
- 远程 Token 的实际有效期、刷新策略与数据库存储形式；
- 服务端如何执行设备上限、风控、IP 策略及账号封禁；
- 远程 API 的数据保留、隐私与运维安全情况。

因此，本报告只描述安装包可见的客户端协议和本地实现，不把远程服务端能力推断成已验证事实。

## 4. 校序现有认证底座

### 4.1 已有实现

- `lib/academic-access.mjs`：统一认证入口，支持 Cloudflare Access JWT 与显式启用的 owner_password 模式。
- `lib/academic-owner-login.mjs`：单所有者口令验证、D1 限流、会话创建与退出。
- `lib/academic-owner-session.mjs`：读取 `__Host-xiaoxu_session`，只用 SHA-256 Token Hash 查询服务端会话，并检查撤销与过期。
- `migrations/0010_academic_owner_auth.sql`：`academic_auth_identities`、`academic_auth_sessions`、`academic_auth_login_attempts`。
- Web：`public/xiaoxu-owner-auth-ui.js` 和 `public/login/`。
- Android：`CloudClient.kt` 在 Android Keystore 中生成 AES-GCM 密钥，加密保存会话 Token；当前 UI 仍是单一“校序个人口令”输入框。

当前 owner_password 模式将所有所有者会话映射到固定 `local-owner-v1`，并不是公开邮箱账户体系。当前 identity 表没有邮箱验证字段或个人密码凭据表。

### 4.2 已有数据隔离基础

`academic_users` 已存在；课程、任务、学校连接、可信快照、提醒、第二课堂、微信设备等数据采用 user_id 作用域。私有 API 主要通过 `authorize()` 或直接调用 `verifyAcademicAccess()`，并将认证得到的 userId 传入查询/写入。浏览器提交的 userId、邮箱或学校账号不能作为身份依据。

学校连接会话存储也按 `(user_id, provider)` 绑定；不得把校序账户 Token 与学校 Cookie 混用。

### 4.3 多用户上线前的阻断项

**TickTick 连接不是用户级授权。**

`functions/api/v1/ticktick/readonly.js` 在校序认证后调用 `readTickTickBoard(context.env)`；`lib/ticktick-readonly.mjs` 从 `env.TICKTICK_MCP_TOKEN` 读取单个全局 Token，函数没有 userId 参数，也没有 user_id 级连接记录。多用户注册后，这可能让不同校序账户读取同一 TickTick 账户内容。

处理方式二选一：
- 第一阶段将 TickTick 看板严格限制为 `local-owner-v1` 所有者；
- 后续实现每用户独立 OAuth/Token 加密存储、授权撤销和连接状态。

在此问题关闭前，不得宣称所有集成功能都已完成多租户隔离。

## 5. Better Auth 原型评估

官方资料确认：

- Better Auth 1.5 发布说明加入 Cloudflare D1 原生支持，直接将 D1 binding 传给数据库配置；D1 不支持交互式事务，Better Auth 使用 batch 处理原子写入。  
  https://better-auth.com/blog/1-5
- Email OTP 插件支持邮箱验证码登录、邮箱验证、密码重置；文档给出的默认 OTP 有效期为 300 秒、默认最多 3 次尝试，并允许配置哈希存储。必须显式选择 hashed OTP 存储，不接受默认明文存储。  
  https://better-auth.com/docs/plugins/email-otp
- 邮箱密码登录支持要求验证邮箱，并可配置密码重置邮件。  
  https://better-auth.com/docs/authentication/email-password
- Cloudflare 官方提供 Workers + Resend 发信方案，并要求将 API Key 放入 Secrets，而不是源码。  
  https://developers.cloudflare.com/workers/tutorials/send-emails-with-resend/

### 5.1 采用原则

先做独立原型，不直接替换生产认证：

1. Better Auth 负责 email/password、email verification、OTP、密码重置、会话生命周期。
2. 校序现有 `verifyAcademicAccess()` 保持统一业务入口；原型中新增 Better Auth Session 适配器，统一返回 `{ok,userId}`。
3. `academic_users.id` 是业务数据的稳定主键。新账户创建时先确保对应 academic_users 行存在；认证用户 ID 与业务 user_id 的映射必须显式、唯一、可测试。
4. 不删除 `academic_auth_identities` / `academic_auth_sessions`，旧 owner_password 会话保留为迁移与回滚通道，直到新认证完成验收。
5. 先验证 Better Auth D1 schema、cookie、会话 Token 存储、Pages Functions 运行时和 Android 原生客户端兼容性；未验证前不做生产切换。

### 5.2 邮件 Provider

第一候选为 Resend，做成可替换的 EmailProvider 接口。生产密钥使用 Cloudflare Secret。发信域名必须完成 DNS 验证；邮件发送失败不得返回“验证码已发送”的成功状态。

Cloudflare Email Service 可作为后续替代，但其官方文档说明 Workers Free 计划目前只能向账户中已验证的目标地址发送邮件，因此不能未经验证就把它作为面向所有用户的生产注册发信方案。  
https://developers.cloudflare.com/email-service/get-started/send-emails/

## 6. 目标账户体验

第一阶段建议：

- 注册：邮箱 + 密码 + 邮箱验证码；邮箱验证完成后才允许创建可登录账户。
- 登录：邮箱 + 密码；新设备/高风险登录可追加邮箱 OTP，不必每次都强制发验证码。
- 找回密码：邮箱 OTP + 新密码；重置后撤销该账户全部旧会话。
- 设备中心：显示设备名称、平台、首次登录、最近活动、当前设备；可撤销单设备或全部其他设备。
- 会话安全：随机高熵 Session Token；数据库只保存 Token Hash；Cookie 使用 Secure、HttpOnly、SameSite 和正确的 Path/Host 属性；退出时服务端撤销。
- 账户状态：active、locked、disabled 等状态必须服务端校验，不能只靠前端隐藏按钮。
- 注册策略：默认开启邮箱验证；后续可增加邀请码/注册开关，但不能让客户端自报身份或跳过邮箱验证。
- 学校账号：继续作为独立 Provider Connection，不作为校序登录凭据。

## 7. 数据兼容与迁移

### 7.1 现有所有者账户

现有 `local-owner-v1` 及其任务、课程、成绩、提醒和学校会话不得重建或换 ID。迁移流程应是：

1. 用户先用现有 owner_password 登录；
2. 验证新邮箱；
3. 将新的已验证登录身份关联到原 `local-owner-v1`；
4. 新登录成功后仍返回 `local-owner-v1` 作为业务 userId；
5. 验证新旧登录读取到同一批数据后，再考虑关闭旧口令入口。

不得通过“新建一个账户再复制全部 D1 行”的方式迁移现有所有者数据。

### 7.2 Cloudflare Access 用户

如果生产中仍有 Access 身份对应的个人数据，必须提供已认证状态下的账户绑定流程，将邮箱身份关联到原 Access-derived userId。不能仅按邮箱文本猜测两个账户属于同一人。

### 7.3 数据库迁移原则

- 只新增表/列/索引，不删除或重建业务表。
- 先在本地 SQLite 与 Cloudflare D1 staging 验证迁移。
- 对已有 identity/session 行做只读快照与计数核对。
- 生产迁移必须由显式工作流执行，不能在普通请求中自动 ALTER TABLE。
- 回滚只切换认证模式/路由，不删除新旧会话表或个人数据。

## 8. 实施阶段与验收门槛

| 阶段 | 工作 | 必须通过的验收 |
|---|---|---|
| P0 | Yuvix 认证客户端研究、校序路由与数据隔离审计 | 远程服务未知边界明确；全量私有路由有认证分类；TickTick 阻断项登记 |
| P1 | Better Auth + D1 独立原型 | Pages Functions 可启动；D1 migration 可重复检查；cookie/session 可验证与撤销 |
| P2 | Email Provider + OTP | 注册验证、OTP 哈希/过期/次数限制、发信失败状态、找回密码、枚举保护 |
| P3 | 统一鉴权适配 | 所有私有 API 仍只从服务端会话得到 userId；跨账户读取/写入测试通过 |
| P4 | Web + Android | 浏览器与 Android 登录/恢复/退出；Android Keystore 保存；多设备撤销可生效 |
| P5 | 兼容迁移 | 原 local-owner-v1 数据不变；Access 账户可安全绑定；旧登录可回滚 |
| P6 | Release 验收 | 匿名拒绝、CSRF/origin、限流、OTP 重放、密码重置撤销、跨账户隔离、生产 schema 与真机验收 |

### 必须具备的自动化测试

- 用户 A 不能读取、修改或删除用户 B 的任务、课程、成绩、提醒、学校会话或设备。
- 伪造 body/query/header 中的 userId 不改变服务端身份。
- 未验证邮箱不能登录；过期 OTP、错误 OTP、已使用 OTP 均失败。
- OTP 重复并发提交不能产生两次成功。
- 密码重置后旧 Session 全部失效。
- 撤销一个设备只影响对应会话；撤销其他设备不退出当前设备。
- 退出后 Web、Android 与私有 API 都不再显示旧账户缓存。
- TickTick 在用户级隔离完成前，只允许原所有者访问。
- 任何邮件、数据库或认证服务故障均 fail closed，不显示虚假的“已登录/已发送”。

## 9. 当前状态

- [x] Yuvix 安装包静态提取与技术栈确认
- [x] Yuvix 前端登录、注册、邮箱验证码、找回密码流程梳理
- [x] Yuvix 远程 API 客户端方法与会话/设备管理能力梳理
- [x] 校序当前 owner_password、D1 session、统一鉴权入口审查
- [x] 校序多用户数据表和主要私有 API 的 user_id 作用域审查
- [x] 识别 TickTick 全局 Token 多用户隔离阻断项
- [x] Better Auth D1、Email OTP 与邮件 Provider 官方资料复核
- [ ] Better Auth Pages Functions + D1 原型
- [ ] Android 与 Better Auth Cookie/Token 兼容性验证
- [ ] 邮件 Provider 生产配置
- [ ] 生产数据库迁移与 Release 验收

**本分支仅为研究与原型基线。没有改动 main，没有触发生产迁移，没有创建或修改 Cloudflare Secrets。**
