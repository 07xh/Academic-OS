import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createAuthCenter, sendAuthOtpEmail } from "../lib/academic-auth-center.mjs";
import { onRequest as authRoute } from "../functions/api/auth/[[path]].js";
import { verifyAcademicAccess } from "../lib/academic-access.mjs";
import { onRequestGet as readTickTickReadonly } from "../functions/api/v1/ticktick/readonly.js";
import {
  classifyAuthCenterStagingCore,
  classifyAuthCenterStagingTables,
  hasAuthCenterStagingColumns
} from "../scripts/ensure-auth-center-staging.mjs";

const migration = readFileSync(
  new URL("../migrations/0022_academic_auth_center_better_auth.sql", import.meta.url),
  "utf8"
);
const db = new DatabaseSync(":memory:");
try {
  db.exec("PRAGMA foreign_keys=ON");
  db.exec("CREATE TABLE academic_users (id TEXT PRIMARY KEY, created_at TEXT NOT NULL)");
  db.exec(migration);
  db.exec(migration); // Forward-only migration must be safe to re-check/apply.
  const names = new Set(db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table'"
  ).all().map(row => row.name));
  for (const name of [
    "auth_center_user",
    "auth_center_session",
    "auth_center_account",
    "auth_center_verification",
    "auth_center_rate_limit",
    "academic_users"
  ]) assert.ok(names.has(name), "missing table: " + name);
  assert.ok(!names.has("user"), "prototype must not create generic Better Auth table names");
  assert.ok(!names.has("session"), "prototype must not collide with unrelated session tables");

  const userColumns = new Set(db.prepare("PRAGMA table_info(auth_center_user)")
    .all().map(row => row.name));
  for (const column of ["id", "name", "email", "emailVerified", "createdAt", "updatedAt"]) {
    assert.ok(userColumns.has(column), "missing Better Auth user column: " + column);
  }
  const sessionColumns = new Set(db.prepare("PRAGMA table_info(auth_center_session)")
    .all().map(row => row.name));
  for (const column of ["token", "userId", "expiresAt", "ipAddress", "userAgent"]) {
    assert.ok(sessionColumns.has(column), "missing Better Auth session column: " + column);
  }
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
} finally {
  db.close();
}

const packageJson = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
assert.equal(packageJson.dependencies?.["better-auth"], "1.7.29",
  "Better Auth must be pinned to the stable version reviewed for this prototype");
assert.ok(packageJson.scripts?.check?.includes("xiaoxu-auth-center-tests.mjs"),
  "Auth Center tests must run in the main check suite");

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

let sent;
const emailEnv = {
  RESEND_API_KEY: "re_test_only_not_a_real_secret",
  AUTH_EMAIL_FROM: "校序测试 <auth@example.test>"
};
const delivered = await sendAuthOtpEmail(emailEnv, {
  email: "student@example.test",
  otp: "123456",
  type: "sign-in"
}, async (url, init) => {
  sent = { url, init, body: JSON.parse(init.body) };
  return new Response(JSON.stringify({ id: "test-email-id" }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
});
assert.equal(delivered, true);
assert.equal(sent.url, "https://api.resend.com/emails");
assert.equal(sent.init.headers.authorization, "Bearer " + emailEnv.RESEND_API_KEY);
assert.deepEqual(sent.body.to, ["student@example.test"]);
assert.equal(sent.body.subject, "校序登录验证码");
assert.match(sent.body.text, /123456/);
assert.match(sent.body.text, /5 分钟/);
assert.equal(sent.body.text.includes(emailEnv.RESEND_API_KEY), false);

await assert.rejects(
  () => sendAuthOtpEmail(emailEnv, {
    email: "student@example.test",
    otp: "12AB56",
    type: "sign-in"
  }, async () => new Response("{}", { status: 200 })),
  /invalid_auth_email_payload/
);

console.log("Auth Center prototype: additive D1 schema, disabled-by-default route, isolated auth mode and Resend OTP delivery passed");


// Integration test the real Better Auth D1 adapter and email-OTP lifecycle
// using Node's in-memory SQLite with a small D1-compatible test double.
// No real email, Cloudflare account, or production database is contacted.
class TestD1Statement {
  constructor(db, sql, params = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }
  bind(...params) {
    return new TestD1Statement(this.db, this.sql, params);
  }
  async all() {
    const statement = this.db.prepare(this.sql);
    const results = statement.all(...this.params);
    const changes = Number(this.db.prepare("SELECT changes() AS value").get().value || 0);
    const lastRowId = Number(this.db.prepare("SELECT last_insert_rowid() AS value").get().value || 0);
    return {
      success: true,
      results,
      meta: { changes, last_row_id: lastRowId }
    };
  }
  async first(columnName) {
    const row = this.db.prepare(this.sql).get(...this.params) ?? null;
    return columnName && row ? row[columnName] : row;
  }
  async run() {
    const result = this.db.prepare(this.sql).run(...this.params);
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
  const integrationEnv = {
    AUTH_CENTER_ENABLED: "true",
    ACADEMIC_DB: d1,
    BETTER_AUTH_SECRET: "test-only-secret-value-at-least-32-characters-long",
    BETTER_AUTH_URL: "https://dorm-os.example",
    RESEND_API_KEY: "re_test_only_not_a_real_secret",
    AUTH_EMAIL_FROM: "校序测试 <auth@example.test>"
  };

  const originalFetch = globalThis.fetch;
  const background = [];
  let deliveredOtp = null;
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://api.resend.com/emails");
    const body = JSON.parse(init.body);
    assert.deepEqual(body.to, ["integration@example.test"]);
    const match = body.text.match(/验证码：(\d{6})/);
    assert.ok(match, "email body must contain a six-digit OTP");
    deliveredOtp = match[1];
    return new Response(JSON.stringify({ id: "test-email-id" }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };

  try {
    const origin = "https://dorm-os.example";
    const authInstance = createAuthCenter(integrationEnv, {
      waitUntil: promise => background.push(promise)
    });
    const sendResponse = await authInstance.handler(
      new Request(origin + "/api/auth/email-otp/send-verification-otp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          "sec-fetch-site": "same-origin"
        },
        body: JSON.stringify({
          email: "integration@example.test",
          type: "sign-in"
        })
      })
    );
    assert.equal(sendResponse.status, 200, "Better Auth should accept a sign-in OTP request");
    await Promise.all(background);
    assert.match(deliveredOtp || "", /^\d{6}$/);

    const storedOtp = integrationSqlite.prepare(
      "SELECT value FROM auth_center_verification WHERE identifier LIKE '%integration@example.test%' LIMIT 1"
    ).get();
    assert.ok(storedOtp, "OTP verification record must be persisted in D1");
    assert.equal(storedOtp.value.includes(deliveredOtp), false,
      "hashed OTP must not be stored in plaintext");

    const signInResponse = await authInstance.handler(
      new Request(origin + "/api/auth/sign-in/email-otp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin,
          "sec-fetch-site": "same-origin"
        },
        body: JSON.stringify({
          email: "integration@example.test",
          otp: deliveredOtp
        })
      })
    );
    assert.equal(signInResponse.status, 200, "verified OTP should create the first public account");
    const setCookie = signInResponse.headers.get("set-cookie") || "";
    assert.match(setCookie, /__Secure-xiaoxu_auth_session=/,
      "session cookie must use the Secure prefix");
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Secure/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.match(setCookie, /Path=\//i);
    assert.equal(/;\s*Domain=/i.test(setCookie), false,
      "session cookie must remain host-only");

    const cookie = setCookie.split(";")[0];
    const sessionToken = cookie.slice(cookie.indexOf("=") + 1);
    assert.ok(sessionToken.length > 20, "sign-in must issue a session cookie");

    const user = integrationSqlite.prepare(
      "SELECT id, email, emailVerified FROM auth_center_user WHERE email=?"
    ).get("integration@example.test");
    assert.ok(user, "verified email should create an auth_center_user row");
    assert.equal(user.emailVerified, 1);
    const projection = integrationSqlite.prepare(
      "SELECT id FROM academic_users WHERE id=?"
    ).get(user.id);
    assert.equal(projection?.id, user.id,
      "new Better Auth account must be projected to academic_users");

    // Public registrations must not inherit the owner's single shared TickTick MCP token.
    const ticktickDenied = await readTickTickReadonly({
      request: new Request(origin + "/api/v1/ticktick/readonly", {
        headers: { cookie }
      }),
      env: {
        ...integrationEnv,
        ACADEMIC_AUTH_MODE: "better_auth"
      }
    });
    assert.equal(ticktickDenied.status, 403,
      "a public Better Auth account must not read the global owner TickTick token");
    assert.equal((await ticktickDenied.json()).error, "shared_resource_owner_only");

    // An explicit server-side owner binding passes the owner gate; with no token
    // configured, the downstream reader must stop before any network request.
    const ticktickOwner = await readTickTickReadonly({
      request: new Request(origin + "/api/v1/ticktick/readonly", {
        headers: { cookie }
      }),
      env: {
        ...integrationEnv,
        ACADEMIC_AUTH_MODE: "better_auth",
        ACADEMIC_SHARED_RESOURCE_OWNER_ID: user.id
      }
    });
    assert.equal(ticktickOwner.status, 503);
    assert.equal((await ticktickOwner.json()).error, "ticktick_not_configured");

    const authenticated = await verifyAcademicAccess(
      new Request(origin + "/api/v1/assignments", {
        headers: { cookie }
      }),
      {
        ...integrationEnv,
        ACADEMIC_AUTH_MODE: "better_auth"
      }
    );
    assert.equal(authenticated.ok, true,
      "private Academic OS APIs must resolve the user from the Better Auth session");
    assert.equal(authenticated.userId, user.id,
      "private API user ID must be derived from the verified session");

    const signedOut = await authInstance.handler(
      new Request(origin + "/api/auth/sign-out", {
        method: "POST",
        headers: {
          cookie,
          origin,
          "sec-fetch-site": "same-origin"
        }
      })
    );
    assert.equal(signedOut.status, 200, "sign-out should revoke the session");

    const afterSignOut = await verifyAcademicAccess(
      new Request(origin + "/api/v1/assignments", {
        headers: { cookie }
      }),
      {
        ...integrationEnv,
        ACADEMIC_AUTH_MODE: "better_auth"
      }
    );
    assert.equal(afterSignOut.ok, false,
      "revoked session must no longer authorize private APIs");
    assert.equal(afterSignOut.status, 401);
  } finally {
    globalThis.fetch = originalFetch;
  }
} finally {
  integrationSqlite.close();
}

console.log("Auth Center integration: real Better Auth D1 adapter, hashed OTP, first sign-in, session cookie, business-user projection and revocation passed");
