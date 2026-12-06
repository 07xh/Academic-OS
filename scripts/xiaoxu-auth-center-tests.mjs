import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createAuthCenter, sendAuthOtpEmail } from "../lib/academic-auth-center.mjs";
import { onRequest as authRoute } from "../functions/api/auth/[[path]].js";
import { verifyAcademicAccess } from "../lib/academic-access.mjs";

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
