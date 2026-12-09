ALTER TABLE notification_settings ADD COLUMN hot_slot_machine_id INTEGER REFERENCES machines(id);

CREATE TABLE IF NOT EXISTS calculator_time_reports (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(telegram_id),
  kind TEXT NOT NULL CHECK (kind IN ('mismatch', 'confirm')),
  program_id TEXT NOT NULL,
  config_key TEXT NOT NULL,
  config_json TEXT NOT NULL,
  shown_minutes INTEGER NOT NULL,
  reported_minutes INTEGER NOT NULL,
  is_exact_shown INTEGER NOT NULL CHECK (is_exact_shown IN (0, 1)),
  comment TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_calc_reports_status_key
  ON calculator_time_reports (status, config_key, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_calc_reports_user_created
  ON calculator_time_reports (user_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_calc_reports_unique_open_confirm
  ON calculator_time_reports (user_id, config_key, shown_minutes)
  WHERE kind = 'confirm' AND status = 'open';
