-- Additive control state. Existing devices keep their local schedule until opting in on Windows.
CREATE TABLE IF NOT EXISTS academic_wechat_controls (
 device_id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL,
 revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
 policy_json TEXT NOT NULL,
 groups_json TEXT NOT NULL,
 requested_run INTEGER NOT NULL DEFAULT 0,
 claimed_run INTEGER NOT NULL DEFAULT 0,
 applied_revision INTEGER NOT NULL DEFAULT 0,
 device_state TEXT,
 last_contact_at TEXT NOT NULL,
 last_run_json TEXT,
 group_metrics_json TEXT NOT NULL DEFAULT '{}',
 FOREIGN KEY(device_id,user_id) REFERENCES academic_wechat_devices(id,user_id) ON DELETE CASCADE
);
