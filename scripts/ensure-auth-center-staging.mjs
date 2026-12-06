// Manual, fail-closed staging-only schema preparation for Auth Center.
// This script NEVER creates a D1 database, reads user rows, or touches production D1.
import { appendFileSync } from "node:fs";
import {
  api,
  findPagesBoundD1,
  localWrangler,
  remoteRows
} from "./bootstrap-academic-d1-production.mjs";

const PROJECT = "dorm-os";
const STAGING_NAME = "dorm-os-auth-staging";
const UUID = /^[a-f0-9-]{32,40}$/i;
const ACCOUNT_ID = /^[a-f0-9]{32}$/i;
const REQUIRED_CORE_TABLES = Object.freeze([
  "academic_users",
  "academic_connections",
  "academic_courses",
  "academic_assignments",
  "academic_assignment_sources",
  "academic_sync_runs",
  "academic_assignment_events"
]);
const REQUIRED_AUTH_TABLES = Object.freeze([
  "auth_center_user",
  "auth_center_session",
  "auth_center_account",
  "auth_center_verification",
  "auth_center_rate_limit"
]);
const REQUIRED_COLUMNS = Object.freeze({
  academic_users: ["id", "created_at"],
  auth_center_user: ["id", "name", "email", "emailVerified", "createdAt", "updatedAt"],
  auth_center_session: ["id", "expiresAt", "token", "createdAt", "updatedAt", "ipAddress", "userAgent", "userId"],
  auth_center_account: ["id", "accountId", "providerId", "userId", "accessToken", "refreshToken", "idToken", "accessTokenExpiresAt", "refreshTokenExpiresAt", "scope", "password", "createdAt", "updatedAt"],
  auth_center_verification: ["id", "identifier", "value", "expiresAt", "createdAt", "updatedAt"],
  auth_center_rate_limit: ["id", "key", "count", "lastRequest"]
});

export function findPagesPreviewBoundD1(project) {
  if (!project || project.name !== PROJECT) {
    throw new Error("unexpected_pages_project");
  }
  const id = project.deployment_configs?.preview?.d1_databases?.ACADEMIC_DB?.id;
  if (typeof id !== "string" || !UUID.test(id)) {
    throw new Error("preview_d1_binding_missing");
  }
  return id;
}

export function classifyAuthCenterStagingCore(tableNames) {
  if (!Array.isArray(tableNames) || tableNames.some(name => typeof name !== "string")) {
    throw new Error("invalid_core_table_list");
  }
  if (tableNames.length === 0) return "empty";
  return REQUIRED_CORE_TABLES.every(name => tableNames.includes(name))
    ? "ready"
    : "partial";
}

export function classifyAuthCenterStagingTables(tableNames) {
  if (!Array.isArray(tableNames) || tableNames.some(name => typeof name !== "string")) {
    throw new Error("invalid_auth_table_list");
  }
  const count = REQUIRED_AUTH_TABLES.filter(name => tableNames.includes(name)).length;
  if (count === 0) return "missing";
  return count === REQUIRED_AUTH_TABLES.length ? "ready" : "partial";
}

export function hasAuthCenterStagingColumns(tableName, columns) {
  const expected = REQUIRED_COLUMNS[tableName];
  if (!expected || !Array.isArray(columns)) return false;
  const names = columns.map(value => typeof value === "string" ? value : value?.name);
  return expected.every(name => names.includes(name));
}

function report(message) {
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, "- " + message + "\n");
  }
}

function readTableNames(dbName) {
  return remoteRows(
    dbName,
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name"
  ).map(row => row.name);
}

function verifyColumns(dbName) {
  for (const [table, expected] of Object.entries(REQUIRED_COLUMNS)) {
    const rows = remoteRows(dbName, "PRAGMA table_info(" + table + ")");
    if (!hasAuthCenterStagingColumns(table, rows)) {
      throw new Error("staging_columns_incomplete_" + table);
    }
  }
}

function applyMigration(dbName, fileName) {
  const allowed = new Set([
    "0001_academic_core.sql",
    "0022_academic_auth_center_better_auth.sql"
  ]);
  if (!allowed.has(fileName)) throw new Error("migration_not_allowlisted");
  localWrangler([
    "d1", "execute", dbName, "--remote", "--yes", "--json",
    "--file=./migrations/" + fileName
  ]);
}

function verifyIntegrity(dbName) {
  const foreignKeys = remoteRows(dbName, "PRAGMA foreign_key_check");
  if (foreignKeys.length) throw new Error("staging_foreign_key_check_failed");
  const quick = remoteRows(dbName, "PRAGMA quick_check");
  if (quick.length !== 1 || quick[0]?.quick_check !== "ok") {
    throw new Error("staging_quick_check_failed");
  }
}

export async function ensureAuthCenterStagingSchema() {
  const currentRef = String(process.env.GITHUB_REF || "");
  const sourceBranch = process.env.GITHUB_HEAD_REF ||
    (currentRef.startsWith("refs/heads/") ? currentRef.slice("refs/heads/".length) : currentRef);
  if (process.env.GITHUB_REPOSITORY !== "07xh/Academic-OS" ||
      !["research/auth-center-yuvix-better-auth", "main"].includes(sourceBranch)) {
    throw new Error("staging_workflow_branch_not_allowed");
  }
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const databaseId = process.env.AUTH_CENTER_STAGING_DATABASE_ID;
  if (!ACCOUNT_ID.test(account || "") || !token || !UUID.test(databaseId || "")) {
    throw new Error("staging_cloudflare_configuration_missing");
  }

  const project = await api("accounts/" + account + "/pages/projects/" + PROJECT, token);
  const productionId = findPagesBoundD1(project);
  if (productionId === databaseId) {
    throw new Error("refuse_production_database");
  }
  const previewId = findPagesPreviewBoundD1(project);
  if (previewId !== databaseId) {
    throw new Error("staging_database_not_preview_binding");
  }

  const listing = await api("accounts/" + account + "/d1/database", token);
  const databases = Array.isArray(listing) ? listing : listing?.databases;
  if (!Array.isArray(databases)) throw new Error("staging_d1_list_unavailable");
  const matches = databases.filter(item => (item.uuid || item.id) === databaseId);
  if (matches.length !== 1 || matches[0]?.name !== STAGING_NAME) {
    throw new Error("staging_database_identity_mismatch");
  }

  const dbName = matches[0].name;
  let tableNames = readTableNames(dbName);
  const coreState = classifyAuthCenterStagingCore(tableNames);
  if (coreState === "partial") {
    throw new Error("staging_core_schema_partial_manual_review");
  }
  if (coreState === "empty") {
    applyMigration(dbName, "0001_academic_core.sql");
    tableNames = readTableNames(dbName);
    if (classifyAuthCenterStagingCore(tableNames) !== "ready") {
      throw new Error("staging_core_schema_not_ready");
    }
  }

  const authState = classifyAuthCenterStagingTables(tableNames);
  if (authState === "partial") {
    throw new Error("staging_auth_schema_partial_manual_review");
  }
  if (authState === "missing") {
    applyMigration(dbName, "0022_academic_auth_center_better_auth.sql");
  }

  const finalTables = readTableNames(dbName);
  if (classifyAuthCenterStagingCore(finalTables) !== "ready" ||
      classifyAuthCenterStagingTables(finalTables) !== "ready") {
    throw new Error("staging_auth_schema_not_ready");
  }
  verifyColumns(dbName);
  verifyIntegrity(dbName);

  report("Auth Center staging D1 schema is ready; only empty schema was initialized, no user rows were read or changed.");
  return { ready: true };
}

if (process.argv[1]?.endsWith("/ensure-auth-center-staging.mjs")) {
  try {
    await ensureAuthCenterStagingSchema();
  } catch (error) {
    const code = String(error?.message || "unknown")
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 80);
    console.error("Auth Center staging schema preparation failed: " + code);
    process.exitCode = 1;
  }
}
