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
| `scripts/xiaoxu-auth-center-tests.mjs` | SQLite 迁移、邮件 Provider、默认关闭和隔离模式测试 |

## 账户行为（遵循已确认的 email 登录方式）

本原型采用**无密码邮箱验证码登录**：

1. 客户端请求 `POST /api/auth/email-otp/send-verification-otp`，body 为 `{ "email": "...", "type": "sign-in" }`。
2. Better Auth 生成 6 位验证码，5 分钟过期，最多 5 次验证尝试。
3. OTP 以哈希形式存储；每个 OTP 发送端点每分钟最多 3 次。
4. 客户端请求 `POST /api/auth/sign-in/email-otp`，body 为 `{ "email": "...", "otp": "..." }`。
5. 第一次成功验证会自动创建公开账户；已存在账户则建立新会话。邮箱由 OTP 持有证明。
6. 当前邮箱丢失后的账户恢复，依赖邮箱服务商的邮箱账户恢复，再通过同一 OTP 登录流程恢复校序会话。本原型不引入无意义的密码重置流程。

其他常用端点由 Better Auth 提供：`GET /api/auth/get-session`、`POST /api/auth/sign-out`。API 细节以 Better Auth 1.7.29 官方 Email OTP 文档为准。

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
4. 工作流会核对 Cloudflare D1 UUID、精确数据库名称和 Pages 当前生产绑定，拒绝生产数据库。
5. 仅当 staging 数据库为空时执行 `0001_academic_core.sql`；仅当 Auth Center 表全部缺失时执行 `0022_academic_auth_center_better_auth.sql`。
6. 遇到部分表或未知结构会停止并要求人工核对；完成后检查必需列、外键和 SQLite 完整性。

该工作流只初始化 staging 数据库结构，不读取用户行、不导入生产数据、不修改 Pages 绑定、不部署网站，也不配置任何 Secret。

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

缺少数据库、Secret、URL 或邮件配置时端点 fail closed，返回服务不可用，不会假装验证码已发送。

## 安全与兼容限制

- Better Auth 使用 Secure、HttpOnly、SameSite=Lax 的 `__Secure-xiaoxu_auth_session` Cookie。
- D1 中 OTP 使用 hashed storage；Better Auth 默认 session 表存储 session token 字段。它与旧 owner 会话仅保存 Token Hash 的方式不同。**这正是为什么当前只做独立原型，不切生产**；下一步需要评估 Better Auth session token 的数据库暴露风险、轮换与撤销行为。
- Rate limit 使用 D1 持久化存储，IP 来源仅信任 Cloudflare 设置的 `CF-Connecting-IP`。
- 不启用跨域 Cookie，不关闭 CSRF/Origin 检查，不接受任意回调 URL。
- TickTick 仍使用全局 `TICKTICK_MCP_TOKEN`。已在 Better Auth 模式下增加服务端所有者白名单：只有会话 userId 与 `ACADEMIC_SHARED_RESOURCE_OWNER_ID` 完全一致才可读取；未设置时全部拒绝。完成每用户独立授权前，不得向其他公开注册账户开放。
- 目前未实现 Web/Android 登录界面、设备管理 UI、账户绑定、生产邮件域名验证和生产迁移。

## 验收命令

```bash
npm run test:auth-center
npm run check
```

P1 原型通过源码与 CI 验证后，再进入 staging D1 验证；不得直接把本迁移应用到生产 D1。
