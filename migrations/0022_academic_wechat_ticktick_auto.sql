-- M30: opt-in event-driven WeChat -> Academic OS -> TickTick automation.
-- Defaults preserve the existing manual-only behaviour until the owner enables it.
ALTER TABLE academic_ticktick_connections
  ADD COLUMN target_project_id TEXT;
ALTER TABLE academic_ticktick_connections
  ADD COLUMN auto_sync_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (auto_sync_enabled IN (0,1));
ALTER TABLE academic_ticktick_connections
  ADD COLUMN last_auto_sync_at TEXT;
ALTER TABLE academic_ticktick_connections
  ADD COLUMN last_auto_sync_result TEXT
  CHECK (last_auto_sync_result IS NULL OR last_auto_sync_result IN ('success','partial','failed'));
ALTER TABLE academic_ticktick_connections
  ADD COLUMN last_auto_sync_error TEXT;

-- Keep an auditable distinction between explicit human review and conservative
-- local-rule acceptance. Existing rows remain 'manual'.
ALTER TABLE academic_wechat_candidates
  ADD COLUMN review_method TEXT NOT NULL DEFAULT 'manual'
  CHECK (review_method IN ('manual','auto_rule'));
