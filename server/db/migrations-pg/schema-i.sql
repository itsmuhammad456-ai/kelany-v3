-- Kelany v3 — Postgres schema, part I (migration 055).
-- Generated from the SQLite migration 055_guest_marital_status.ts
-- (Batch B: OCR scan review — marital status shown, never required).
-- Apply AFTER schema-h.sql (054). Schema-only: no data.
--
-- Why a separate file: same reason as schema-d/e/f/g/h.sql — the
-- earlier schema files are NOT idempotent and the live cloud ledger
-- already holds ids 001-054, so migration 055 must ship alone or the
-- pg-migrate runner would skip it or re-run an old file and crash
-- on existing relations.
--
--   guests.marital_status — TEXT, nullable, no default needed: the
--   app writes '' or a canonical value (أعزب / متزوج / متزوجة /
--   مطلق / مطلقة / أرمل / أرملة) and reads NULL/'' as «غير مسجلة».
--   Empty NEVER blocks approval or saving («اظهر بس مش مطلوبه»).

ALTER TABLE guests ADD COLUMN IF NOT EXISTS marital_status text DEFAULT '';
