-- Current WeChat runtime requires only owner-bound device identity in D1.
-- Task messages are sent directly from the Windows collector to TickTick MCP.
-- Legacy candidate/batch/link tables from migrations 0017/0018 are not created here.
CREATE TABLE IF NOT EXISTS academic_wechat_devices (
 id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL REFERENCES academic_users(id) ON DELETE CASCADE,
 display_name TEXT NOT NULL,
 token_sha256 TEXT NOT NULL UNIQUE CHECK(length(token_sha256)=64),
 created_at TEXT NOT NULL,
 last_seen_at TEXT,
 revoked_at TEXT,
 UNIQUE(id,user_id)
);
CREATE INDEX IF NOT EXISTS idx_academic_wechat_devices_user
 ON academic_wechat_devices(user_id,revoked_at);
