ALTER TABLE availability_watches ADD COLUMN any_machine INTEGER NOT NULL DEFAULT 0 CHECK (any_machine IN (0, 1));
ALTER TABLE availability_watches ADD COLUMN pending_machine_id INTEGER REFERENCES machines(id);
