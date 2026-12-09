-- Note: Cloudflare D1 enables foreign_keys by default since 2024.
-- The PRAGMA is kept here for documentation and compatibility with local SQLite.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS machines (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
);
INSERT OR IGNORE INTO machines (id, name, active) VALUES (1, 'Стиральная машина 1', 1);
INSERT OR IGNORE INTO machines (id, name, active) VALUES (2, 'Стиральная машина 2', 0);

CREATE TABLE IF NOT EXISTS users (
  telegram_id INTEGER PRIMARY KEY,
  first_name TEXT NOT NULL,
  username TEXT,
  display_name TEXT NOT NULL,
  room TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bookings (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(telegram_id),
  machine_id INTEGER NOT NULL REFERENCES machines(id),
  start_utc TEXT NOT NULL,
  end_utc TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  CHECK (start_utc < end_utc)
);
CREATE INDEX IF NOT EXISTS bookings_user_start ON bookings(user_id, start_utc);
CREATE INDEX IF NOT EXISTS bookings_machine_start ON bookings(machine_id, start_utc);
CREATE INDEX IF NOT EXISTS bookings_machine_end ON bookings(machine_id, end_utc);

CREATE TABLE IF NOT EXISTS booking_slots (
  machine_id INTEGER NOT NULL REFERENCES machines(id),
  slot_start TEXT NOT NULL,
  booking_id TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  PRIMARY KEY (machine_id, slot_start)
);
CREATE INDEX IF NOT EXISTS booking_slots_booking ON booking_slots(booking_id);

-- A revision claim makes two simultaneous edits of the same booking conflict.
CREATE TABLE IF NOT EXISTS booking_revision_claims (
  booking_id TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  PRIMARY KEY (booking_id, revision)
);

CREATE TABLE IF NOT EXISTS contact_cooldowns (
  user_id INTEGER PRIMARY KEY REFERENCES users(telegram_id),
  last_at INTEGER NOT NULL
);

