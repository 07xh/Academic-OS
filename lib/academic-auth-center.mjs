import { betterAuth } from "better-auth";
import { emailOTP } from "better-auth/plugins";

const EMAIL_TYPES = Object.freeze({
  "sign-in": {
    subject: "校序登录验证码",
    purpose: "用于登录校序；首次验证成功会自动创建账户。"
  },
  "email-verification": {
    subject: "校序邮箱验证",
    purpose: "用于验证或确认校序账户邮箱。"
  },
  "forget-password": {
    subject: "校序账户恢复验证码",
    purpose: "用于账户恢复验证。"
  },
  "change-email": {
    subject: "校序邮箱变更验证码",
    purpose: "用于确认校序账户邮箱变更。"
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

export async function sendAuthOtpEmail(env, {
  email, otp, type
}, fetcher = fetch) {
  if (typeof email !== "string" || email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      typeof otp !== "string" || !/^\d{6}$/.test(otp) ||
      !Object.hasOwn(EMAIL_TYPES, type)) {
    throw new Error("invalid_auth_email_payload");
  }
  if (typeof env?.RESEND_API_KEY !== "string" ||
      !env.RESEND_API_KEY.trim() ||
      typeof env?.AUTH_EMAIL_FROM !== "string" ||
      !env.AUTH_EMAIL_FROM.includes("@") ||
      /[\r\n]/.test(env.AUTH_EMAIL_FROM)) {
    throw new AuthCenterConfigurationError("email_provider_not_configured");
  }

  const template = EMAIL_TYPES[type];
  const text = [
    "校序 Academic OS",
    "",
    template.purpose,
    "",
    "验证码：" + otp,
    "有效期：5 分钟",
    "",
    "如果这不是你发起的操作，请忽略此邮件。"
  ].join("\n");
  const html = [
    "<div style=\"font-family:Arial,sans-serif;line-height:1.7;color:#172033\">",
    "<h2>校序 Academic OS</h2>",
    "<p>", template.purpose, "</p>",
    "<p style=\"font-size:28px;font-weight:700;letter-spacing:6px\">", otp, "</p>",
    "<p>验证码有效期为 5 分钟。请勿向任何人透露验证码。</p>",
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
    // Never log the email address, OTP, provider response body or API key.
    console.error("[auth-center] email provider rejected delivery", response.status);
    throw new Error("auth_email_delivery_failed");
  }
  return true;
}

/**
 * Passwordless email-OTP Auth Center prototype.
 * The first successful sign-in OTP for an unknown email creates a public account.
 * This instance is isolated from the legacy /api/v1/auth/* owner-password endpoints.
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
    plugins: [
      emailOTP({
        otpLength: 6,
        expiresIn: 300,
        allowedAttempts: 5,
        storeOTP: "hashed",
        disableSignUp: false,
        rateLimit: {
          window: 60,
          max: 3
        },
        async sendVerificationOTP(payload) {
          return sendAuthOtpEmail(env, payload);
        }
      })
    ],
    rateLimit: {
      enabled: true,
      storage: "database",
      modelName: "auth_center_rate_limit",
      window: 60,
      max: 30
    },
    advanced: {
      useSecureCookies: true,
      cookies: {
        session_token: {
          name: "xiaoxu_auth_session",
          attributes: {
            httpOnly: true,
            secure: true,
            sameSite: "lax",
            path: "/"
          }
        }
      },
      defaultCookieAttributes: {
        httpOnly: true,
        secure: true,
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
