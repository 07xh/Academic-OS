-- M22: isolated Better Auth 1.7.29 schema for the passwordless Auth Center prototype.
-- Generated from Better Auth's native SQLite/D1 Kysely schema conventions.
-- This migration is additive; it does not modify legacy owner auth or business tables.
-- Do NOT apply to production until the prototype and data-compatibility gates pass.

CREATE TABLE IF NOT EXISTS auth_center_user (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  emailVerified INTEGER NOT NULL,
  image TEXT,
  createdAt DATE NOT NULL,
  updatedAt DATE NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_center_session (
  id TEXT NOT NULL PRIMARY KEY,
  expiresAt DATE NOT NULL,
  token TEXT NOT NULL UNIQUE,
  createdAt DATE NOT NULL,
  updatedAt DATE NOT NULL,
  ipAddress TEXT,
  userAgent TEXT,
  userId TEXT NOT NULL REFERENCES auth_center_user(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS auth_center_session_userId_idx
  ON auth_center_session(userId);

CREATE TABLE IF NOT EXISTS auth_center_account (
  id TEXT NOT NULL PRIMARY KEY,
  accountId TEXT NOT NULL,
  providerId TEXT NOT NULL,
  userId TEXT NOT NULL REFERENCES auth_center_user(id) ON DELETE CASCADE,
  accessToken TEXT,
  refreshToken TEXT,
  idToken TEXT,
  accessTokenExpiresAt DATE,
  refreshTokenExpiresAt DATE,
  scope TEXT,
  password TEXT,
  createdAt DATE NOT NULL,
  updatedAt DATE NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_center_account_userId_idx
  ON auth_center_account(userId);

CREATE TABLE IF NOT EXISTS auth_center_verification (
  id TEXT NOT NULL PRIMARY KEY,
  identifier TEXT NOT NULL,
  value TEXT NOT NULL,
  expiresAt DATE NOT NULL,
  createdAt DATE NOT NULL,
  updatedAt DATE NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_center_verification_identifier_idx
  ON auth_center_verification(identifier);

CREATE TABLE IF NOT EXISTS auth_center_rate_limit (
  id TEXT NOT NULL PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  count INTEGER NOT NULL,
  lastRequest INTEGER NOT NULL
);
