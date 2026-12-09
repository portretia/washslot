ALTER TABLE users ADD COLUMN default_machine_id INTEGER REFERENCES machines(id);
