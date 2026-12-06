import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createAuthCenter, sendAuthActionEmail } from "../lib/academic-auth-center.mjs";
import { onRequest as authRoute } from "../functions/api/auth/[[path]].js";
import { verifyAcademicAccess } from "../lib/academic-access.mjs";
import { onRequestGet as readTickTickReadonly } from "../functions/api/v1/ticktick/readonly.js";
import { onRequestGet as readAuthMe } from "../functions/api/v1/auth/me.js";
import {
  classifyAuthCenterStagingCore,
  classifyAuthCenterStagingTables,
  hasAuthCenterStagingColumns,
  findPagesPreviewBoundD1
} from "../scripts/ensure-auth-center-staging.mjs";

const migration = readFileSync(
  new URL("../migrations/0022_academic_auth_center_better_auth.sql", import.meta.url),
  "utf8"
);
const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
assert.equal(packageJson.dependencies?.["better-auth"], "1.7.29",
  "Better Auth must be pinned to the reviewed stable version");
assert.ok(packageJson.scripts?.check?.includes("xiaoxu-auth-center-tests.mjs"),
  "Auth Center tests must run in the main check suite");
const accountPage = readFileSync(new URL("../public/account/index.html", import.meta.url), "utf8");
const resetPage = readFileSync(new URL("../public/reset-password/index.html", import.meta.url), "utf8");
const ownerAuthUi = readFileSync(new URL("../public/xiaoxu-owner-auth-ui.js", import.meta.url), "utf8");
const authAccountE2e = readFileSync(new URL("../tests/e2e/xiaoxu-auth-center-account.spec.mjs", import.meta.url), "utf8");
const stagingWorkflow = readFileSync(new URL("../.github/workflows/deploy-auth-center-staging.yml", import.meta.url), "utf8");
const stagingSmoke = readFileSync(new URL("./auth-center-staging-smoke.mjs", import.meta.url), "utf8");
const stagingSetup = readFileSync(new URL("./ensure-auth-center-staging.mjs", import.meta.url), "utf8");
assert.match(accountPage, /post\("sign-up\/email"/);
assert.match(accountPage, /post\("sign-in\/email"/);
assert.match(accountPage, /post\("request-password-reset"/);
assert.match(accountPage, /password\.length < 12/);
assert.match(resetPage, /\/api\/auth\/reset-password/);
assert.match(resetPage, /token,newPassword:password/);
assert.match(resetPage, /旧设备会话已撤销/);
assert.match(accountPage, /localStorage\.setItem\("xiaoxu_owner_login_seen", "1"\)/);
assert.match(accountPage, /localStorage\.removeItem\("xiaoxu_owner_login_seen"\)/);
assert.match(ownerAuthUi, /if \(readHint\(\)\) void verify\(\);/,
  "anonymous visitors must not trigger private session probes");
assert.match(ownerAuthUi, /betterAuth \? '邮箱账户已连接' : '云端已连接'/);
assert.match(ownerAuthUi, /betterAuth \? '邮箱账户登录' : '登录校序'/);
assert.match(authAccountE2e, /email registration, password sign-in and workspace session handoff/);
assert.match(authAccountE2e, /password reset removes the token from the URL/);
assert.match(authAccountE2e, /existing email session is displayed and sign-out clears the workspace hint/);
assert.match(stagingWorkflow, /workflow_dispatch:/);
assert.match(stagingWorkflow, /github\.actor == '07xh'/);
assert.match(stagingWorkflow, /refs\/heads\/research\/auth-center-yuvix-better-auth/);
assert.match(stagingWorkflow, /environment: auth-center-staging/);
assert.match(stagingWorkflow, /pages deploy public --project-name=dorm-os --branch=auth-staging/);
assert.ok(stagingWorkflow.indexOf("node scripts/ensure-auth-center-staging.mjs") <
  stagingWorkflow.indexOf("pages deploy public"),
  "staging D1 identity and schema must be verified before preview deploy");
assert.match(stagingWorkflow, /node scripts\/auth-center-staging-smoke.mjs/);
assert.doesNotMatch(stagingWorkflow, /--branch=main|--production/,
  "Auth Center staging workflow must never publish to production");
assert.match(stagingSetup, /deployment_configs\?\.preview\?\.d1_databases\?\.ACADEMIC_DB\?\.id/);
assert.match(stagingSetup, /staging_database_not_preview_binding/);
assert.match(stagingSmoke, /refuse_non_staging_origin/);
assert.match(stagingSmoke, /\/api\/auth\/get-session/);
assert.match(stagingSmoke, /provider !== "better_auth"/);
assert.match(stagingSmoke, /auth-center-smoke@invalid[.]example/);
assert.match(stagingSmoke, /origin: url[.]origin/);
assert.match(stagingSmoke, /originProbe[.]status !== 401/);

const stagingCore = [
  "academic_users",
  "academic_connections",
  "academic_courses",
  "academic_assignments",
  "academic_assignment_sources",
  "academic_sync_runs",
  "academic_assignment_events"
];
const stagingAuth = [
  "auth_center_user",
  "auth_center_session",
  "auth_center_account",
  "auth_center_verification",
  "auth_center_rate_limit"
];
const stagingProject = {
  name: "dorm-os",
  deployment_configs: {
    production: { d1_databases: { ACADEMIC_DB: { id: "11111111-1111-4111-8111-111111111111" } } },
    preview: { d1_databases: { ACADEMIC_DB: { id: "22222222-2222-4222-8222-222222222222" } } }
  }
};
assert.equal(findPagesPreviewBoundD1(stagingProject), "22222222-2222-4222-8222-222222222222");
assert.throws(() => findPagesPreviewBoundD1({
  name: "dorm-os", deployment_configs: { preview: { d1_databases: {} } }
}), /preview_d1_binding_missing/);
assert.equal(classifyAuthCenterStagingCore([]), "empty");
assert.equal(classifyAuthCenterStagingCore(["academic_users"]), "partial");
assert.equal(classifyAuthCenterStagingCore(stagingCore), "ready");
assert.equal(classifyAuthCenterStagingTables([]), "missing");
assert.equal(classifyAuthCenterStagingTables(stagingAuth.slice(0, 2)), "partial");
assert.equal(classifyAuthCenterStagingTables(stagingAuth), "ready");
assert.equal(hasAuthCenterStagingColumns("academic_users", ["id", "created_at"]), true);
assert.equal(hasAuthCenterStagingColumns("auth_center_user", [
  "id", "name", "email", "emailVerified", "createdAt", "updatedAt"
]), true);
assert.equal(hasAuthCenterStagingColumns("auth_center_user", ["id", "email"]), false);

assert.throws(
  () => createAuthCenter({ AUTH_CENTER_ENABLED: "false" }),
  error => error?.code === "auth_center_disabled"
);
const disabled = await authRoute({
  request: new Request("https://dorm-os.example/api/auth/get-session"),
  env: { AUTH_CENTER_ENABLED: "false" }
});
assert.equal(disabled.status, 503);
assert.equal((await disabled.json()).error, "auth_center_disabled");

const unconfiguredAccess = await verifyAcademicAccess(
  new Request("https://dorm-os.example/api/v1/assignments"),
  { ACADEMIC_AUTH_MODE: "better_auth", AUTH_CENTER_ENABLED: "false" }
);
assert.equal(unconfiguredAccess.ok, false);
assert.equal(unconfiguredAccess.status, 503);

// Integration test the real Better Auth D1 adapter with in-memory SQLite.
// No real email, Cloudflare account, or production database is contacted.
class TestD1Statement {
  constructor(sqlite, sql, params = []) {
    this.sqlite = sqlite;
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    return new TestD1Statement(this.sqlite, this.sql, params);
  }
  async all() {
    const statement = this.sqlite.prepare(this.sql);
    const results = statement.all(...this.params);
    const changes = Number(this.sqlite.prepare("SELECT changes() AS value").get().value || 0);
    const lastRowId = Number(this.sqlite.prepare("SELECT last_insert_rowid() AS value").get().value || 0);
    return {
      success: true,
      results,
      meta: { changes, last_row_id: lastRowId }
    };
  }
  async first(columnName) {
    const row = this.sqlite.prepare(this.sql).get(...this.params) ?? null;
    return columnName && row ? row[columnName] : row;
  }
  async run() {
    const result = this.sqlite.prepare(this.sql).run(...this.params);
    return {
      success: true,
      meta: {
        changes: Number(result.changes),
        last_row_id: Number(result.lastInsertRowid || 0)
      }
    };
  }
}

class TestD1Database {
  constructor(sqlite) {
    // Avoid a "db" property: Better Auth also accepts a { db, type } Kysely config.
    this.sqlite = sqlite;
  }
  prepare(sql) {
    return new TestD1Statement(this.sqlite, sql);
  }
  async batch(statements) {
    return Promise.all(statements.map(statement => statement.all()));
  }
  exec(sql) {
    this.sqlite.exec(sql);
    return { count: 0, duration: 0 };
  }
}

const integrationSqlite = new DatabaseSync(":memory:");
try {
  integrationSqlite.exec("PRAGMA foreign_keys=ON");
  integrationSqlite.exec("CREATE TABLE academic_users (id TEXT PRIMARY KEY, created_at TEXT NOT NULL)");
  integrationSqlite.exec(migration);
  const d1 = new TestD1Database(integrationSqlite);
  let projectionWrites = 0;
  const originalPrepare = d1.prepare.bind(d1);
  d1.prepare = sql => {
    if (/^\s*INSERT OR IGNORE INTO academic_users/i.test(sql)) projectionWrites++;
    return originalPrepare(sql);
  };
  const origin = "https://dorm-os.example";
  const integrationEnv = {
    AUTH_CENTER_ENABLED: "true",
    ACADEMIC_DB: d1,
    BETTER_AUTH_SECRET: "test-only-secret-value-at-least-32-characters-long",
    BETTER_AUTH_URL: origin,
    RESEND_API_KEY: "re_test_only_not_a_real_secret",
    AUTH_EMAIL_FROM: "校序测试 <auth@example.test>"
  };

  const originalFetch = globalThis.fetch;
  const background = [];
  const deliveredEmails = [];
  let verificationUrl = null;
  let passwordResetUrl = null;
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://api.resend.com/emails");
    const body = JSON.parse(init.body);
    deliveredEmails.push(body);
    if (body.subject === "验证你的校序邮箱") {
      const line = body.text.split("\n").find(value => value.startsWith("验证邮箱："));
      verificationUrl = line?.slice("验证邮箱：".length) || null;
    } else if (body.subject === "重置你的校序密码") {
      const line = body.text.split("\n").find(value => value.startsWith("重置密码："));
      passwordResetUrl = line?.slice("重置密码：".length) || null;
    } else {
      assert.fail("unexpected Auth Center email subject: " + body.subject);
    }
    return new Response(JSON.stringify({ id: "test-email-id" }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };

  try {
    const authInstance = createAuthCenter(integrationEnv, {
      waitUntil: promise => background.push(promise)
    });

    // Registration creates a password credential but cannot issue a session
    // until the user proves ownership of the email address.
    const signUp = await authInstance.handler(new Request(origin + "/api/auth/sign-up/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "sec-fetch-site": "same-origin"
      },
      body: JSON.stringify({
        name: "Integration User",
        email: "integration@example.test",
        password: "correct horse battery staple 2026"
      })
    }));
    assert.equal(signUp.status, 200, "email/password sign-up should succeed");
    assert.equal(signUp.headers.get("set-cookie"), null,
      "unverified registration must not issue a session cookie");
    await Promise.all(background.splice(0));
    assert.ok(verificationUrl, "sign-up must send an email verification link");
    assert.equal(new URL(verificationUrl).origin, origin);
    const initialDeliveryCount = deliveredEmails.length;
    const duplicateSignUp = await authInstance.handler(new Request(origin + "/api/auth/sign-up/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "sec-fetch-site": "same-origin"
      },
      body: JSON.stringify({
        name: "Another User",
        email: "integration@example.test",
        password: "a different passphrase for 2026"
      })
    }));
    assert.equal(duplicateSignUp.status, 200,
      "duplicate registration must not reveal that an email is already registered");
    assert.equal(deliveredEmails.length, initialDeliveryCount,
      "duplicate registration must not send another verification email");
    assert.ok(new URL(verificationUrl).pathname.endsWith("/verify-email"));

    const user = integrationSqlite.prepare(
      "SELECT id, email, emailVerified FROM auth_center_user WHERE email=?"
    ).get("integration@example.test");
    assert.ok(user, "registration must create a Better Auth user");
    assert.equal(user.emailVerified, 0, "new account must remain unverified");
    const account = integrationSqlite.prepare(
      "SELECT password FROM auth_center_account WHERE userId=? AND providerId='credential'"
    ).get(user.id);
    assert.ok(account?.password, "registration must create a credential password hash");
    assert.notEqual(account.password, "correct horse battery staple 2026",
      "password must never be stored in plaintext");

    const beforeUnverifiedSignIn = deliveredEmails.length;
    const unverifiedLogin = await authInstance.handler(new Request(origin + "/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ email: "integration@example.test", password: "correct horse battery staple 2026" })
    }));
    assert.equal(unverifiedLogin.status, 403);
    await Promise.all(background.splice(0));
    assert.equal(deliveredEmails.length, beforeUnverifiedSignIn, "unverified login must not auto-send mail");
    const resend = await authInstance.handler(new Request(origin + "/api/auth/send-verification-email", {
      method: "POST",
      headers: { "content-type": "application/json", origin, "sec-fetch-site": "same-origin" },
      body: JSON.stringify({ email: "integration@example.test", callbackURL: origin + "/account/" })
    }));
    assert.equal(resend.status, 200);
    await Promise.all(background.splice(0));
    assert.equal(deliveredEmails.length, beforeUnverifiedSignIn + 1);

    // The verification link is generated by Better Auth and must mark only
    // the matching account as verified.
    const verificationResponse = await authInstance.handler(
      new Request(verificationUrl, { redirect: "manual" })
    );
    assert.ok([302, 303].includes(verificationResponse.status),
      "verification link should redirect to the configured callback");
    const verifiedUser = integrationSqlite.prepare(
      "SELECT emailVerified FROM auth_center_user WHERE id=?"
    ).get(user.id);
    assert.equal(verifiedUser.emailVerified, 1, "email verification must activate the account");

    const signIn = async password => authInstance.handler(new Request(origin + "/api/auth/sign-in/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "sec-fetch-site": "same-origin"
      },
      body: JSON.stringify({
        email: "integration@example.test",
        password
      })
    }));

    const loginA = await signIn("correct horse battery staple 2026");
    assert.equal(loginA.status, 200, "verified account should sign in with email and password");
    const cookieA = (loginA.headers.get("set-cookie") || "").split(";")[0];
    assert.match(cookieA, /^__Secure-xiaoxu_auth_session=/);
    const nativeCookie = cookieA.slice(cookieA.indexOf("=") + 1);
    assert.match(nativeCookie, /^[A-Za-z0-9._~%+/=-]{20,512}$/);
    assert.ok(nativeCookie.includes("."), "signed cookie must match native client parser");
    assert.match(loginA.headers.get("set-cookie") || "", /HttpOnly/i);
    assert.match(loginA.headers.get("set-cookie") || "", /Secure/i);
    assert.match(loginA.headers.get("set-cookie") || "", /SameSite=Lax/i);
    assert.match(loginA.headers.get("set-cookie") || "", /Path=\//i);
    assert.equal(/;\s*Domain=/i.test(loginA.headers.get("set-cookie") || ""), false,
      "session cookie must remain host-only");

    const loginB = await signIn("correct horse battery staple 2026");
    assert.equal(loginB.status, 200, "a second device/session should be supported");
    const cookieB = (loginB.headers.get("set-cookie") || "").split(";")[0];
    assert.ok(cookieA && cookieB && cookieA !== cookieB);

    // Public registrations must not inherit the owner's shared TickTick MCP token.
    const ticktickDenied = await readTickTickReadonly({
      request: new Request(origin + "/api/v1/ticktick/readonly", {
        headers: { cookie: cookieA }
      }),
      env: {
        ...integrationEnv,
        ACADEMIC_AUTH_MODE: "better_auth"
      }
    });
    assert.equal(ticktickDenied.status, 403);
    assert.equal((await ticktickDenied.json()).error, "shared_resource_owner_only");

    // An explicit owner binding passes the owner gate; without a configured
    // TickTick token, the reader stops before any network request.
    const ticktickOwner = await readTickTickReadonly({
      request: new Request(origin + "/api/v1/ticktick/readonly", {
        headers: { cookie: cookieA }
      }),
      env: {
        ...integrationEnv,
        ACADEMIC_AUTH_MODE: "better_auth",
        ACADEMIC_SHARED_RESOURCE_OWNER_ID: user.id
      }
    });
    assert.equal(ticktickOwner.status, 503);
    assert.equal((await ticktickOwner.json()).error, "ticktick_not_configured");

    const projectionWritesBefore = projectionWrites;
    const authenticated = await verifyAcademicAccess(
      new Request(origin + "/api/v1/assignments", {
        headers: { cookie: cookieA }
      }),
      {
        ...integrationEnv,
        ACADEMIC_AUTH_MODE: "better_auth"
      }
    );
    assert.equal(authenticated.ok, true,
      "private Academic OS APIs must resolve the user from the Better Auth session");
    assert.equal(authenticated.userId, user.id);
    assert.equal(projectionWrites, projectionWritesBefore, "existing business user must not trigger a projection write");
    // Simulate an interrupted projection, not a production migration.
    integrationSqlite.prepare("DELETE FROM academic_users WHERE id=?").run(user.id);
    const repaired = await verifyAcademicAccess(new Request(origin + "/api/v1/assignments", {
      headers: { cookie: cookieA }
    }), { ...integrationEnv, ACADEMIC_AUTH_MODE: "better_auth" });
    assert.equal(repaired.ok, true);
    assert.equal(repaired.userId, user.id);
    assert.equal(projectionWrites, projectionWritesBefore + 1, "missing business user is repaired exactly once");

    const webSessionStatus = await readAuthMe({
      request: new Request(origin + "/api/v1/auth/me", {
        headers: { cookie: cookieA }
      }),
      env: {
        ...integrationEnv,
        ACADEMIC_AUTH_MODE: "better_auth"
      }
    });
    assert.equal(webSessionStatus.status, 200,
      "the existing workspace session status route must recognize Better Auth sessions");
    const webSessionBody = await webSessionStatus.json();
    assert.equal(webSessionBody.authenticated, true);
    assert.equal(webSessionBody.provider, "better_auth");
    assert.equal(webSessionBody.ownerId, user.id);

    // Password-reset requests must not disclose whether an email exists.
    const resetRequest = await authInstance.handler(new Request(origin + "/api/auth/request-password-reset", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "sec-fetch-site": "same-origin"
      },
      body: JSON.stringify({
        email: "integration@example.test",
        redirectTo: origin + "/reset-password"
      })
    }));
    assert.equal(resetRequest.status, 200);
    const resetRequestBody = await resetRequest.json();
    assert.equal(resetRequestBody.status, true);
    await Promise.all(background.splice(0));
    assert.ok(passwordResetUrl, "password reset request must send an email link");
    assert.ok(new URL(passwordResetUrl).pathname.includes("/reset-password/"));

    const deliveryCount = deliveredEmails.length;
    const unknownReset = await authInstance.handler(new Request(origin + "/api/auth/request-password-reset", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "sec-fetch-site": "same-origin"
      },
      body: JSON.stringify({
        email: "not-registered@example.test",
        redirectTo: origin + "/reset-password"
      })
    }));
    assert.equal(unknownReset.status, 200);
    const unknownResetBody = await unknownReset.json();
    assert.equal(unknownResetBody.message, resetRequestBody.message,
      "password reset must return the same response for unknown email addresses");
    assert.equal(deliveredEmails.length, deliveryCount,
      "unknown email must not trigger an outbound reset email");

    // Follow Better Auth's one-time reset route, which redirects the browser
    // to the app reset page with a short-lived token.
    const resetLanding = await authInstance.handler(
      new Request(passwordResetUrl, { redirect: "manual" })
    );
    assert.ok([302, 303].includes(resetLanding.status));
    const resetLocation = resetLanding.headers.get("location");
    assert.ok(resetLocation);
    const resetToken = new URL(resetLocation).searchParams.get("token");
    assert.ok(resetToken, "reset landing must forward a token to the reset UI");

    const resetPassword = await authInstance.handler(new Request(origin + "/api/auth/reset-password", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        "sec-fetch-site": "same-origin"
      },
      body: JSON.stringify({
        newPassword: "new secure passphrase for 2026",
        token: resetToken
      })
    }));
    assert.equal(resetPassword.status, 200, "valid reset token must update the password");

    // Password reset must revoke all existing database sessions, not just the
    // browser that requested the reset.
    for (const cookie of [cookieA, cookieB]) {
      const afterReset = await verifyAcademicAccess(
        new Request(origin + "/api/v1/assignments", { headers: { cookie } }),
        {
          ...integrationEnv,
          ACADEMIC_AUTH_MODE: "better_auth"
        }
      );
      assert.equal(afterReset.ok, false,
        "password reset must revoke every pre-existing session");
      assert.equal(afterReset.status, 401);
    }

    const oldPasswordLogin = await signIn("correct horse battery staple 2026");
    assert.equal(oldPasswordLogin.status, 401,
      "old password must stop working after a successful reset");
    const newPasswordLogin = await signIn("new secure passphrase for 2026");
    assert.equal(newPasswordLogin.status, 200,
      "new password must work after a successful reset");
    const newCookie = (newPasswordLogin.headers.get("set-cookie") || "").split(";")[0];
    assert.ok(newCookie);

    const signedOut = await authInstance.handler(new Request(origin + "/api/auth/sign-out", {
      method: "POST",
      headers: {
        cookie: newCookie,
        origin,
        "sec-fetch-site": "same-origin"
      }
    }));
    assert.equal(signedOut.status, 200, "sign-out should revoke the current session");

    const afterSignOut = await verifyAcademicAccess(
      new Request(origin + "/api/v1/assignments", {
        headers: { cookie: newCookie }
      }),
      {
        ...integrationEnv,
        ACADEMIC_AUTH_MODE: "better_auth"
      }
    );
    assert.equal(afterSignOut.ok, false);
    assert.equal(afterSignOut.status, 401);
  } finally {
    globalThis.fetch = originalFetch;
  }
} finally {
  integrationSqlite.close();
}

console.log("Auth Center integration: email/password registration, email verification, hashed password storage, secure sessions, password reset, reset enumeration protection, all-session revocation and TickTick owner isolation passed");
