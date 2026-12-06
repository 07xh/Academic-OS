import { betterAuth } from "better-auth";

const EMAIL_TEMPLATES = Object.freeze({
  "email-verification": {
    subject: "验证你的校序邮箱",
    heading: "验证邮箱地址",
    purpose: "你正在注册校序账户。请验证此邮箱地址以启用账户。",
    action: "验证邮箱",
    expiry: "此链接将在 1 小时后失效。"
  },
  "password-reset": {
    subject: "重置你的校序密码",
    heading: "重置账户密码",
    purpose: "我们收到了重置校序账户密码的请求。如果是你本人操作，请使用下面的链接设置新密码。",
    action: "重置密码",
    expiry: "此链接将在 30 分钟后失效。"
  }
});

export class AuthCenterConfigurationError extends Error {
  constructor(code) {
    super(code);
    this.name = "AuthCenterConfigurationError";
    this.code = code;
  }
}

function trustedOrigin(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new AuthCenterConfigurationError("invalid_trusted_origin");
  }
  const localHttp = url.protocol === "http:" &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((!localHttp && url.protocol !== "https:") ||
      url.username || url.password || url.pathname !== "/" ||
      url.search || url.hash) {
    throw new AuthCenterConfigurationError("invalid_trusted_origin");
  }
  return url.origin;
}

function requiredEnvironment(env) {
  if (env?.AUTH_CENTER_ENABLED !== "true") {
    throw new AuthCenterConfigurationError("auth_center_disabled");
  }
  if (!env?.ACADEMIC_DB?.prepare || !env?.ACADEMIC_DB?.batch || !env?.ACADEMIC_DB?.exec) {
    throw new AuthCenterConfigurationError("database_not_configured");
  }
  if (typeof env.BETTER_AUTH_SECRET !== "string" ||
      env.BETTER_AUTH_SECRET.length < 32) {
    throw new AuthCenterConfigurationError("auth_secret_not_configured");
  }
  if (typeof env.BETTER_AUTH_URL !== "string") {
    throw new AuthCenterConfigurationError("auth_url_not_configured");
  }
  if (typeof env.RESEND_API_KEY !== "string" ||
      !env.RESEND_API_KEY.trim() ||
      typeof env.AUTH_EMAIL_FROM !== "string" ||
      !env.AUTH_EMAIL_FROM.includes("@") ||
      /[\r\n]/.test(env.AUTH_EMAIL_FROM)) {
    throw new AuthCenterConfigurationError("email_provider_not_configured");
  }
  const baseOrigin = trustedOrigin(env.BETTER_AUTH_URL.endsWith("/")
    ? env.BETTER_AUTH_URL
    : env.BETTER_AUTH_URL + "/");
  const additional = typeof env.BETTER_AUTH_TRUSTED_ORIGINS === "string"
    ? env.BETTER_AUTH_TRUSTED_ORIGINS.split(",").map(value => value.trim()).filter(Boolean)
    : [];
  return {
    baseOrigin,
    trustedOrigins: [...new Set([baseOrigin, ...additional.map(trustedOrigin)])]
  };
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

/**
 * Sends only Better Auth-generated, same-origin action URLs.
 * Tokens are never logged or returned to callers.
 */
export async function sendAuthActionEmail(env, {
  email, url, type
}, fetcher = fetch) {
  if (typeof email !== "string" || email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      typeof url !== "string" || url.length > 4096 ||
      !Object.hasOwn(EMAIL_TEMPLATES, type)) {
    throw new Error("invalid_auth_email_payload");
  }

  const { baseOrigin } = requiredEnvironment(env);
  let actionUrl;
  try {
    actionUrl = new URL(url);
  } catch {
    throw new Error("invalid_auth_action_url");
  }
  if (actionUrl.origin !== baseOrigin ||
      !actionUrl.pathname.startsWith("/api/auth/") ||
      actionUrl.username || actionUrl.password ||
      (actionUrl.protocol !== "https:" &&
       !(actionUrl.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(actionUrl.hostname)))) {
    throw new Error("untrusted_auth_action_url");
  }

  const template = EMAIL_TEMPLATES[type];
  const safeUrl = escapeHtml(actionUrl.href);
  const text = [
    "校序 Academic OS",
    "",
    template.purpose,
    "",
    template.action + "：" + actionUrl.href,
    template.expiry,
    "",
    "如果这不是你发起的操作，请忽略此邮件。"
  ].join("\n");
  const html = [
    "<div style=\"font-family:Arial,sans-serif;line-height:1.7;color:#172033;max-width:560px\">",
    "<h2>校序 Academic OS</h2>",
    "<h3>", template.heading, "</h3>",
    "<p>", template.purpose, "</p>",
    "<p><a href=\"", safeUrl,
    "\" style=\"display:inline-block;padding:12px 20px;background:#263b63;color:#fff;text-decoration:none;border-radius:8px\">",
    template.action, "</a></p>",
    "<p>", template.expiry, "</p>",
    "<p>如果这不是你发起的操作，请忽略此邮件。</p>",
    "</div>"
  ].join("");

  const response = await fetcher("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      authorization: "Bearer " + env.RESEND_API_KEY,
      "content-type": "application/json",
      accept: "application/json"
    },
    body: JSON.stringify({
      from: env.AUTH_EMAIL_FROM,
      to: [email],
      subject: template.subject,
      text,
      html
    })
  });
  if (!response.ok) {
    // Never log the email address, action URL, token, provider body or API key.
    console.error("[auth-center] email provider rejected delivery", response.status);
    throw new Error("auth_email_delivery_failed");
  }
  return true;
}

/**
 * Email/password Auth Center.
 * New public accounts must verify email before a session can be created.
 * Password reset links are short-lived and revoke all existing sessions.
 * This instance remains isolated from legacy /api/v1/auth/* owner-password routes.
 */
export function createAuthCenter(env, { waitUntil } = {}) {
  const config = requiredEnvironment(env);

  const options = {
    appName: "校序",
    baseURL: config.baseOrigin,
    basePath: "/api/auth",
    trustedOrigins: config.trustedOrigins,
    database: env.ACADEMIC_DB,
    user: {
      modelName: "auth_center_user"
    },
    session: {
      modelName: "auth_center_session",
      expiresIn: 7 * 24 * 60 * 60,
      // Revocation must be checked against D1 on every private API request.
      cookieCache: {
        enabled: false
      }
    },
    account: {
      modelName: "auth_center_account"
    },
    verification: {
      modelName: "auth_center_verification"
    },
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      autoSignIn: false,
      minPasswordLength: 12,
      maxPasswordLength: 128,
      resetPasswordTokenExpiresIn: 30 * 60,
      revokeSessionsOnPasswordReset: true,
      async sendResetPassword({ user, url }) {
        await sendAuthActionEmail(env, {
          email: user.email,
          url,
          type: "password-reset"
        });
      }
    },
    emailVerification: {
      sendOnSignUp: true,
      sendOnSignIn: false,
      autoSignInAfterVerification: false,
      expiresIn: 60 * 60,
      async sendVerificationEmail({ user, url }) {
        await sendAuthActionEmail(env, {
          email: user.email,
          url,
          type: "email-verification"
        });
      }
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      modelName: "auth_center_rate_limit",
      window: 60,
      max: 30,
      customRules: {
        "/sign-up/email": { window: 300, max: 3 },
        "/sign-in/email": { window: 60, max: 5 },
        "/send-verification-email": { window: 300, max: 3 },
        "/request-password-reset": { window: 300, max: 3 },
        "/reset-password": { window: 300, max: 5 },
        "/reset-password/*": { window: 300, max: 5 },
        "/verify-email": { window: 300, max: 5 }
      }
    },
    advanced: {
      useSecureCookies: config.baseOrigin.startsWith("https://"),
      cookies: {
        session_token: {
          name: "xiaoxu_auth_session",
          attributes: {
            httpOnly: true,
            secure: config.baseOrigin.startsWith("https://"),
            sameSite: "lax",
            path: "/"
          }
        }
      },
      defaultCookieAttributes: {
        httpOnly: true,
        secure: config.baseOrigin.startsWith("https://"),
        sameSite: "lax",
        path: "/"
      },
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip"]
      },
      database: {
        generateId: "uuid",
        defaultFindManyLimit: 50
      },
      ...(typeof waitUntil === "function"
        ? { backgroundTasks: { handler: promise => waitUntil(promise) } }
        : {})
    },
    databaseHooks: {
      user: {
        create: {
          after: async user => {
            if (typeof user?.id !== "string" || !user.id) {
              throw new Error("auth_user_projection_invalid");
            }
            const createdAt = user.createdAt instanceof Date
              ? user.createdAt.toISOString()
              : new Date().toISOString();
            // Business identity uses the Better Auth user ID for new public accounts.
            // This projection is idempotent and never rewrites an existing user row.
            await env.ACADEMIC_DB.prepare(
              "INSERT OR IGNORE INTO academic_users(id, created_at) VALUES(?, ?)"
            ).bind(user.id, createdAt).run();
          }
        }
      }
    },
    telemetry: {
      enabled: false
    }
  };

  return betterAuth(options);
}
