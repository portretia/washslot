-- Run once on existing installations too. Enable machine 2 later with UPDATE.
UPDATE machines SET active = 0 WHERE id = 2;

-- Assertions evaluated inside the same D1 batch as a booking mutation.
-- A failed CHECK rolls the entire batch back, including its slot changes.
CREATE TABLE IF NOT EXISTS booking_checks (
  id TEXT PRIMARY KEY,
  within_daily_limit INTEGER NOT NULL CHECK (within_daily_limit = 1)
);

CREATE TABLE IF NOT EXISTS notification_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(telegram_id),
  reminders INTEGER NOT NULL DEFAULT 0 CHECK (reminders IN (0, 1))
);
CREATE TABLE IF NOT EXISTS notification_deliveries (
  id TEXT PRIMARY KEY,
  claimed_at INTEGER NOT NULL,
  sent_at INTEGER
);
CREATE TABLE IF NOT EXISTS availability_watches (
  user_id INTEGER PRIMARY KEY REFERENCES users(telegram_id),
  machine_id INTEGER NOT NULL REFERENCES machines(id),
  start_utc TEXT NOT NULL,
  end_utc TEXT NOT NULL,
  slots_count INTEGER NOT NULL CHECK (slots_count BETWEEN 1 AND 8),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS contact_replies (
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  target_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);
