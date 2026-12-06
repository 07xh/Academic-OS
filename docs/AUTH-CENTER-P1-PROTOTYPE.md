# Auth Center P1：Better Auth + D1 原型

## 当前边界

- 分支：`research/auth-center-yuvix-better-auth`
- 基线：`main` / `ac90cceb7f7f8baa21021ddcaaba287911ff0203`
- Better Auth：精确锁定 `1.7.29`，使用官方 Email OTP 插件与原生 Cloudflare D1/Kysely 支持。
- 本原型是独立入口 `/api/auth/*`，旧的 `/api/v1/auth/*` owner-password 登录不被覆盖。
- `AUTH_CENTER_ENABLED` 默认未设置；只有明确设置为 `true` 才会启用新认证端点。
- `ACADEMIC_AUTH_MODE=better_auth` 才会让私有业务 API 使用新认证适配器；当前生产模式不变。
- 新增迁移 `0022_academic_auth_center_better_auth.sql` 只在仓库中，未应用到任何 D1 数据库。

## 已实现的 P1 原型代码

| 文件 | 用途 |
|---|---|
| `lib/academic-auth-center.mjs` | Better Auth 配置、Resend 邮件 Provider、OTP 策略 |
| `functions/api/auth/[[path]].js` | Cloudflare Pages Auth Handler，默认关闭 |
| `lib/academic-better-auth-access.mjs` | 通过 Better Auth Session 解析业务 userId |
| `lib/academic-access.mjs` | 新增显式 `better_auth` 模式，保留旧模式 |
| `migrations/0022_academic_auth_center_better_auth.sql` | 独立的 auth_center_* 表 |
| `scripts/xiaoxu-auth-center-tests.mjs` | SQLite 迁移、真实 Better Auth 注册/验证/登录/重置集成测试 |
| `public/account/index.html` | Web 邮箱登录、注册、找回密码、当前会话状态与退出 |
| `public/reset-password/index.html` | Web 邮件链接密码重置表单 |
| `functions/api/v1/auth/me.js` | 按认证模式兼容旧 owner-password 与 Better Auth 的工作台会话状态 |
| `public/xiaoxu-owner-auth-ui.js` | 工作台识别 Better Auth 会话，保留旧 owner-password 兼容入口 |
| `apps/xiaoxu-android/.../CloudClient.kt` | Android 端邮箱密码认证、加密 Session 持久化与服务端校验 |
| `apps/xiaoxu-android/.../CloudPanels.kt` | Android 登录、注册、忘记密码交互 |

## 账户行为（已确认：邮箱 + 密码）

账户唯一登录标识为邮箱；不提供邮箱验证码免密登录。

1. 注册：客户端调用 `POST /api/auth/sign-up/email`，提交 `name`、`email`、`password`。密码长度为 12–128 个字符，使用 Better Auth 默认 Scrypt 哈希，不存储明文。
2. 邮箱验证：注册后自动发送一次性验证链接；链接有效期 1 小时。邮箱未验证前不能建立登录 Session。登录不再自动重发验证邮件；由 Web/Android 的「重发验证邮件」显式调用 `/api/auth/send-verification-email`，统一受独立限流约束。
3. 登录：客户端调用 `POST /api/auth/sign-in/email`，提交邮箱和密码。只有邮箱已验证的账户才能获得 Session。
4. 忘记密码：客户端调用 `POST /api/auth/request-password-reset`。不论邮箱是否存在，接口均返回相同的成功响应，避免账户枚举。真实账户会收到一次性重置链接。
5. 重置密码：邮件链接先经过 Better Auth 的 `GET /api/auth/reset-password/:token`，再跳转到前端重置页；前端提交 `POST /api/auth/reset-password`，设置新密码。重置链接有效期 30 分钟，成功后撤销该用户的全部既有数据库 Session。
6. 退出登录：`POST /api/auth/sign-out` 撤销当前 Session。私有业务 API 每次都从 D1 验证 Session，不使用 Cookie Cache。

敏感端点均启用 D1 持久化限流：注册、登录、邮箱验证、重置邮件和重置提交分别设置更严格的路径级规则。密码不要求不必要的字符组合规则，建议用户使用唯一的长密码。

## D1 数据映射

- Better Auth 表统一命名为 `auth_center_user`、`auth_center_session`、`auth_center_account`、`auth_center_verification`、`auth_center_rate_limit`，避免与现有项目表重名。
- 新账户的 Better Auth `user.id` 同时作为新的 `academic_users.id`。创建用户后使用幂等 `INSERT OR IGNORE` 建立业务用户投影；受保护 API 鉴权时还会修复中断的投影。
- 旧 `local-owner-v1` 不会自动绑定到新邮箱身份；旧账户绑定必须在后续阶段通过旧身份已认证的显式流程完成。
- 所有私有 API 继续只从服务端会话推导 userId，不接受 body、query 或 header 中的 userId。

## staging D1 准备流程

已增加手动工作流 `.github/workflows/auth-center-staging-d1.yml`，但不会自动运行，也不会创建数据库。

1. 在 Cloudflare 中单独创建 D1，名称必须是 `dorm-os-auth-staging`，不要复用 Pages 生产 D1。
2. 在 GitHub 配置变量 `AUTH_CENTER_STAGING_DATABASE_ID`，填入该 staging D1 UUID；为 `auth-center-staging` Environment 配置 Cloudflare API 凭据，并建议设置 Required reviewers。
3. PR 审查期间，只有仓库所有者 `07xh` 添加 `auth-center-staging-approved` 标签才会触发 staging 工作流；也可在工作流进入默认分支后通过手动 dispatch 执行，并再次勾选确认。
4. 工作流会核对 Cloudflare D1 UUID、精确数据库名称、Pages Production 的 `ACADEMIC_DB` 绑定，并要求 Pages Preview 的 `ACADEMIC_DB` UUID 与 staging D1 完全一致；拒绝生产数据库或 Preview 未绑定/绑定错误。
5. 仅当 staging 数据库为空时执行 `0001_academic_core.sql`；仅当 Auth Center 表全部缺失时执行 `0022_academic_auth_center_better_auth.sql`。
6. 遇到部分表或未知结构会停止并要求人工核对；完成后检查必需列、外键和 SQLite 完整性。

该工作流只初始化 staging 数据库结构，不读取用户行、不导入生产数据、不修改 Pages 绑定、不部署网站，也不配置任何 Secret。

## staging Preview 部署与真实邮件验收

已增加手动工作流 `.github/workflows/deploy-auth-center-staging.yml`，只部署 Cloudflare Pages Preview 分支 `auth-staging`，绝不部署 `main`。它先运行 `npm run check` 和完整桌面/移动端 E2E，再执行上述 staging D1 身份/绑定/Schema 核验，最后运行只读线上 smoke。它不会自动创建账户或发送邮件。

触发前必须完成以下配置：

1. Cloudflare Pages 项目 `dorm-os` → Settings → Bindings → **Preview**：添加 D1 binding `ACADEMIC_DB`，指向 `dorm-os-auth-staging`。Production 的同名绑定保持原样。
2. Cloudflare Pages → Settings → Variables and Secrets → **Preview**：设置 `AUTH_CENTER_ENABLED=true`、`ACADEMIC_AUTH_MODE=better_auth`、`BETTER_AUTH_URL`（必须与下方 staging URL 完全一致）、`BETTER_AUTH_SECRET`（至少 32 字符高熵值）、`RESEND_API_KEY`、`AUTH_EMAIL_FROM`（Resend 已验证域名的发件人）。如需额外来源，再设置 `BETTER_AUTH_TRUSTED_ORIGINS`。这些值只配置在 Preview，不改 Production。
3. Preview 不配置 `ACADEMIC_SHARED_RESOURCE_OWNER_ID` 或生产 `TICKTICK_MCP_TOKEN`；staging 不接入共享 TickTick 凭据。
4. GitHub → Settings → Environments → `auth-center-staging`：配置 `CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID` 两个 Secrets；配置 `AUTH_CENTER_STAGING_DATABASE_ID`、`AUTH_CENTER_STAGING_URL` 两个 Variables，并启用 Required reviewers。URL 必须是 Cloudflare 为 `auth-staging` 分支提供的稳定 HTTPS Preview URL，例如 `https://auth-staging.dorm-os-dk9.pages.dev`；Cloudflare Pages 的 `BETTER_AUTH_URL` 必须逐字一致。
5. 在 GitHub Actions 手动运行 **Deploy Auth Center isolated staging preview**，选择分支 `research/auth-center-yuvix-better-auth`，勾选明确授权。工作流在部署前验证 Preview 的 `ACADEMIC_DB` UUID 与 staging UUID 完全相同，部署后验证两个账户页面、Better Auth Session API、匿名访问边界及 `no-store` 响应。
6. Smoke 通过后，在 staging URL 的 `/account/` 使用专用测试邮箱注册；检查真实收件箱并点击邮箱验证链接。再验证邮箱密码登录、退出、忘记密码邮件、重置链接、使用新密码登录。不要把密码、Resend API Key 或 Cloudflare Token 发到聊天或提交到仓库。
7. 真实投递以测试邮箱实际收到验证邮件和重置邮件为准；Resend API 接受请求本身不等于邮件已进入收件箱。注册与重置均使用一次性测试邮箱/测试账户，不使用生产账户。

线上 smoke 是只读的，不会创建用户或触发邮件。真实邮件测试需要你在 staging 页面主动注册并点击邮件链接；旧会话撤销和多用户隔离仍由独立 D1 集成测试覆盖。

## 必需的 Cloudflare 配置（仅 staging）

以下变量需要在 staging Pages 环境配置；本次没有创建、读取或修改任何 Secrets：

| 变量 | 说明 |
|---|---|
| `AUTH_CENTER_ENABLED` | 只有值为 `true` 才启用 Auth Center |
| `ACADEMIC_AUTH_MODE` | 仅在完成隔离验收后设置为 `better_auth` |
| `ACADEMIC_SHARED_RESOURCE_OWNER_ID` | Better Auth 模式下唯一允许读取现有全局 TickTick MCP Token 的用户 ID；未设置时所有新账户均被拒绝 |
| `ACADEMIC_DB` | 现有 D1 binding |
| `BETTER_AUTH_SECRET` | 至少 32 字符的高熵 Secret |
| `BETTER_AUTH_URL` | staging 的规范 HTTPS origin |
| `BETTER_AUTH_TRUSTED_ORIGINS` | 可选，逗号分隔的额外精确 HTTPS origins |
| `RESEND_API_KEY` | Resend API Secret |
| `AUTH_EMAIL_FROM` | 已验证发信域名的发件人 |

缺少数据库、Secret、URL 或邮件配置时端点 fail closed，返回服务不可用，不会假装验证邮件或密码重置邮件已发送。

## 安全与兼容限制

- Better Auth 使用 Secure、HttpOnly、SameSite=Lax 的 `__Secure-xiaoxu_auth_session` Cookie。
- 不再使用 Email OTP。Better Auth 负责密码 Scrypt 哈希、邮箱验证链接与密码重置令牌；默认 session 表存储 session token 字段。它与旧 owner 会话仅保存 Token Hash 的方式不同。**这正是为什么当前只做独立原型，不切生产**；上线前必须评估 Better Auth session token 的数据库暴露风险、轮换与撤销行为。
- Rate limit 使用 D1 持久化存储，IP 来源仅信任 Cloudflare 设置的 `CF-Connecting-IP`。
- 不启用跨域 Cookie，不关闭 CSRF/Origin 检查，不接受任意回调 URL。
- TickTick 仍使用全局 `TICKTICK_MCP_TOKEN`。已在 Better Auth 模式下增加服务端所有者白名单：只有会话 userId 与 `ACADEMIC_SHARED_RESOURCE_OWNER_ID` 完全一致才可读取；未设置时全部拒绝。完成每用户独立授权前，不得向其他公开注册账户开放。
- 已新增 Web 公共账户入口 `/account/`、密码重置页 `/reset-password/`，Android 仅显式认证测试构建启用邮箱/密码登录、注册与找回密码；默认 Debug 与 Release 保留原个人口令及旧会话。旧 `/login/` owner-password 页面和 `/api/v1/auth/*` 后端继续保留，页面内增加了公共账户入口链接。
- 仍未实现设备管理 UI、旧 owner 账户自动绑定、生产邮件域名验证和生产迁移。

## Android 环境隔离和 Owner 迁移门禁

- 默认构建（包括 Release）仍使用生产站点、`/api/v1/auth/*`、旧 Cookie、原 Keystore alias 和原本地存储，避免更新安装后丢失会话。
- 在 `apps/xiaoxu-android` 目录执行 `./gradlew :app:assembleDebug -PxiaoxuAuthStaging=true` 才生成独立认证测试 App。它使用 `.authstaging` applicationId、独立 deep-link host、固定 HTTPS `https://auth-staging.dorm-os-dk9.pages.dev`、Better Auth Cookie 和单独存储。此构建不走旧生产学校授权网页 handoff；生产 Release 不读取该开关。
- 签名 Cookie 原样保存/发送（不解码、不丢弃点号或百分号），拒绝空白、分号、控制字符及超长值。HTTPS 的 Secure Cookie 保持开启；仅已经允许的 loopback HTTP 调试关闭 Secure。
- 原 Owner 历史数据迁移尚未执行。后续设计优先让经双重身份验证的旧 Owner 与新 verified-email 用户建立服务端显式、一对一、不可由普通公开注册用户创建的业务身份映射；不要通过客户端 userId、邮箱相等、批量替换外键或自动认领 Owner。先清点所有用户归属表与密钥/会话绑定，确定唯一性、审计、事务/幂等与回滚策略，再用合成数据验收。正式绑定前生产数据不动，TickTick 共享凭据继续独立授权。

## 验收命令

```bash
npm run test:auth-center
npm run check
```

P1 原型通过源码与 CI 验证后，再进入 staging D1 验证；不得直接把本迁移应用到生产 D1。
