-- Kelany v3 — Postgres schema, part G (migration 053).
-- Generated from the SQLite migration 053_tentative_extra_bed.ts
-- (booking-improvements batch A: tentative bookings «قيد الانتظار» +
-- extra beds). Apply AFTER schema-f.sql (052). Schema-only: no data.
--
-- Why a separate file: same reason as schema-d/e/f.sql — the earlier
-- schema files are NOT idempotent and the live cloud ledger already
-- holds ids 001-052, so migration 053 must ship alone or the
-- pg-migrate runner would skip it or re-run an old file and crash
-- on existing relations.
--
--   bookings.status / stays.status CHECKs gain 'TENTATIVE'. The inline
--   CHECKs in schema-a.sql are unnamed, so Postgres auto-named them
--   (bookings_status_check / stays_status_check) — but the exact name
--   is not assumed: each DO block finds the table's status CHECK by
--   its definition and drops it, then re-adds it widened under the
--   canonical name. Idempotent: a CHECK already listing 'TENTATIVE'
--   is left untouched.
--   stays gains extra_beds / extra_bed_price / extra_bed_amount
--   (snapshot price in the booking currency + stay total, mirroring
--   half_day_amount; NUMERIC(19,4) like every other money column).

-- ---------------------------------------------------------------------------
-- §1 — TENTATIVE status (bookings + stays)
-- ---------------------------------------------------------------------------

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'bookings'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%status%'
      AND pg_get_constraintdef(oid) LIKE '%CONFIRMED%'
      AND pg_get_constraintdef(oid) NOT LIKE '%TENTATIVE%'
  LOOP
    EXECUTE format('ALTER TABLE bookings DROP CONSTRAINT %I', c.conname);
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'bookings'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%TENTATIVE%'
  ) THEN
    ALTER TABLE bookings ADD CONSTRAINT bookings_status_check CHECK (
      status IN ('DRAFT','CONFIRMED','TENTATIVE','PARTIAL_IN','CHECKED_IN','PARTIAL_OUT','CHECKED_OUT','CANCELLED','NO_SHOW')
    );
  END IF;
END $$;

DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'stays'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%status%'
      AND pg_get_constraintdef(oid) LIKE '%CONFIRMED%'
      AND pg_get_constraintdef(oid) NOT LIKE '%TENTATIVE%'
  LOOP
    EXECUTE format('ALTER TABLE stays DROP CONSTRAINT %I', c.conname);
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'stays'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%TENTATIVE%'
  ) THEN
    ALTER TABLE stays ADD CONSTRAINT stays_status_check CHECK (
      status IN ('CONFIRMED','TENTATIVE','CHECKED_IN','CHECKED_OUT','CANCELLED','NO_SHOW')
    );
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- §2 — EXTRA BED columns (stays)
-- ---------------------------------------------------------------------------

ALTER TABLE stays ADD COLUMN IF NOT EXISTS extra_beds integer NOT NULL DEFAULT 0;
ALTER TABLE stays ADD COLUMN IF NOT EXISTS extra_bed_price NUMERIC(19,4) NOT NULL DEFAULT 0;
ALTER TABLE stays ADD COLUMN IF NOT EXISTS extra_bed_amount NUMERIC(19,4) NOT NULL DEFAULT 0;
