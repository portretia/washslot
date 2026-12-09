ALTER TABLE availability_watches ADD COLUMN days_mask INTEGER NOT NULL DEFAULT 127;
ALTER TABLE availability_watches ADD COLUMN from_hour INTEGER NOT NULL DEFAULT 8;
ALTER TABLE availability_watches ADD COLUMN to_hour INTEGER NOT NULL DEFAULT 23;
ALTER TABLE availability_watches ADD COLUMN horizon_days INTEGER NOT NULL DEFAULT 7;
ALTER TABLE availability_watches ADD COLUMN pending_start_utc TEXT;
ALTER TABLE availability_watches ADD COLUMN pending_end_utc TEXT;
ALTER TABLE availability_watches ADD COLUMN pending_since INTEGER;
ALTER TABLE availability_watches ADD COLUMN last_notified_at INTEGER;

CREATE TABLE IF NOT EXISTS watch_offers (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(telegram_id) ON DELETE CASCADE,
  machine_id INTEGER NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  start_utc TEXT NOT NULL,
  end_utc TEXT NOT NULL,
  watch_version TEXT NOT NULL,
  booking_id TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_watch_offers_expires
  ON watch_offers (expires_at);
