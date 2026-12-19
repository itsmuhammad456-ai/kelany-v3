-- Kelany v3 — Postgres schema, part H (migration 054).
-- Generated from the SQLite migration 054_tentative_deadline.ts
-- (booking batch C: tentative confirmation deadline). Apply AFTER
-- schema-g.sql (053). Schema-only: no data, except notification
-- routing rows for the two new types (config, not business data).
--
-- Why a separate file: same reason as schema-d/e/f/g.sql — the earlier
-- schema files are NOT idempotent and the live cloud ledger already
-- holds ids 001-053, so migration 054 must ship alone or the
-- pg-migrate runner would skip it or re-run an old file and crash
-- on existing relations.
--
--   bookings.tentative_deadline_at / tentative_warned_at — nullable
--   timestamptz (TEXT date+time -> timestamptz, schema-a convention).
--   The app writes 'YYYY-MM-DD HH:MM:SS' UTC strings; the pool sets
--   session timezone=UTC at startup (server/db/pg.ts), so Postgres
--   parses and returns them as UTC, matching SQLite behaviour.
--   NULL = no deadline (confirmed/closed, or a
--   tentative booking predating this migration — never retroactively
--   expired).
--   notification_routing_rules rows for TENTATIVE_DEADLINE_WARNING /
--   TENTATIVE_EXPIRED, mirroring DEFAULT_ROUTING (both = bell + push
--   for manager / front-desk manager / receptionist).

ALTER TABLE bookings ADD COLUMN IF NOT EXISTS tentative_deadline_at timestamptz;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS tentative_warned_at timestamptz;

INSERT INTO notification_routing_rules (property_id, type, target_role_code, channel)
SELECT p.id, v.type, v.role_code, 'both'
FROM properties p
CROSS JOIN (VALUES
  ('TENTATIVE_DEADLINE_WARNING', 'SYSTEM_ADMIN'),
  ('TENTATIVE_DEADLINE_WARNING', 'HOTEL_MANAGER'),
  ('TENTATIVE_DEADLINE_WARNING', 'FRONT_DESK_MANAGER'),
  ('TENTATIVE_DEADLINE_WARNING', 'RECEPTIONIST'),
  ('TENTATIVE_EXPIRED', 'SYSTEM_ADMIN'),
  ('TENTATIVE_EXPIRED', 'HOTEL_MANAGER'),
  ('TENTATIVE_EXPIRED', 'FRONT_DESK_MANAGER'),
  ('TENTATIVE_EXPIRED', 'RECEPTIONIST')
) AS v(type, role_code)
ON CONFLICT (property_id, type, target_role_code) DO NOTHING;
