ALTER TABLE notification_settings ADD COLUMN hot_slots INTEGER NOT NULL DEFAULT 0 CHECK (hot_slots IN (0, 1));

-- Assertions evaluated inside the same D1 batch as a booking mutation.
-- A failed CHECK rolls the entire batch back when a concurrent neighbor appears.
CREATE TABLE IF NOT EXISTS merge_checks (
  id TEXT PRIMARY KEY,
  no_mergeable_neighbor INTEGER NOT NULL CHECK (no_mergeable_neighbor = 1)
);

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hot_slot_events (
  id TEXT PRIMARY KEY,
  machine_id INTEGER NOT NULL REFERENCES machines(id),
  start_utc TEXT NOT NULL,
  end_utc TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES users(telegram_id),
  origin TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'cancelled'))
);
CREATE INDEX IF NOT EXISTS hot_slot_events_status ON hot_slot_events(status, created_at);

CREATE TABLE IF NOT EXISTS hot_slot_deliveries (
  event_id TEXT NOT NULL REFERENCES hot_slot_events(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(telegram_id),
  status TEXT NOT NULL DEFAULT 'claimed' CHECK (status IN ('claimed', 'sent', 'failed', 'skipped')),
  claimed_at INTEGER NOT NULL,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER,
  PRIMARY KEY (event_id, user_id)
);
CREATE INDEX IF NOT EXISTS hot_slot_deliveries_retry ON hot_slot_deliveries(status, next_attempt_at);
