INSERT INTO machines (id, name, active) VALUES (1, '3 этаж', 1)
  ON CONFLICT(id) DO UPDATE SET name = excluded.name, active = excluded.active;
INSERT INTO machines (id, name, active) VALUES (2, '5 этаж', 1)
  ON CONFLICT(id) DO UPDATE SET name = excluded.name, active = excluded.active;
