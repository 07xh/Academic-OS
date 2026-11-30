-- M29: owner-scoped encrypted TickTick MCP connection and idempotent task links.
-- Reuses the existing Academic OS D1; does not create a second task database.
CREATE TABLE IF NOT EXISTS academic_ticktick_connections (
  user_id TEXT PRIMARY KEY REFERENCES academic_users(id) ON DELETE CASCADE,
  token_ciphertext TEXT NOT NULL,
  token_nonce TEXT NOT NULL,
  token_sha256 TEXT NOT NULL CHECK(length(token_sha256)=64),
  status TEXT NOT NULL DEFAULT 'connected'
    CHECK(status IN ('connected','error')),
  last_verified_at TEXT,
  last_sync_at TEXT,
  last_sync_created INTEGER NOT NULL DEFAULT 0 CHECK(last_sync_created>=0),
  last_sync_linked INTEGER NOT NULL DEFAULT 0 CHECK(last_sync_linked>=0),
  last_sync_skipped INTEGER NOT NULL DEFAULT 0 CHECK(last_sync_skipped>=0),
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS academic_ticktick_task_links (
  user_id TEXT NOT NULL REFERENCES academic_users(id) ON DELETE CASCADE,
  assignment_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  task_id TEXT,
  sync_state TEXT NOT NULL
    CHECK(sync_state IN (
      'syncing','created','linked','completed','created_unconfirmed',
      'duplicate_unconfirmed','conflict','uncertain','failed'
    )),
  title_snapshot TEXT NOT NULL,
  due_local_date_snapshot TEXT,
  last_sync_at TEXT NOT NULL,
  last_error_code TEXT,
  PRIMARY KEY(user_id,assignment_id),
  FOREIGN KEY(assignment_id,user_id)
    REFERENCES academic_assignments(id,user_id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_academic_ticktick_task_links_remote
  ON academic_ticktick_task_links(user_id,task_id)
  WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_academic_ticktick_task_links_state
  ON academic_ticktick_task_links(user_id,sync_state,last_sync_at);
