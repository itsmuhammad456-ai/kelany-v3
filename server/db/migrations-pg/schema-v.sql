-- Migration 068 — automatic backup + tested restore
-- (نسخة احتياطية تلقائية واستعادة مجربة).
-- Ships alone: live ledger holds 001-067. Extends the `backups`
-- metadata table (001) for full JSON data snapshots on Postgres
-- (the old endpoint returned 501 here) and adds backup_payloads
-- for the in-DB fallback when the private Supabase Storage bucket
-- `backups` is not created/configured yet. See the SQLite twin
-- server/db/migrations/068_backup_restore.ts for the full story.
ALTER TABLE backups ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'manual';
ALTER TABLE backups ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'ready';
ALTER TABLE backups ADD COLUMN IF NOT EXISTS storage_kind text NOT NULL DEFAULT 'file';
ALTER TABLE backups ADD COLUMN IF NOT EXISTS storage_key text;
ALTER TABLE backups ADD COLUMN IF NOT EXISTS checksum text;
ALTER TABLE backups ADD COLUMN IF NOT EXISTS table_count integer NOT NULL DEFAULT 0;
ALTER TABLE backups ADD COLUMN IF NOT EXISTS row_count bigint NOT NULL DEFAULT 0;
ALTER TABLE backups ADD COLUMN IF NOT EXISTS cairo_date text;
ALTER TABLE backups ADD COLUMN IF NOT EXISTS verified_at timestamptz;
ALTER TABLE backups ADD COLUMN IF NOT EXISTS verify_detail text;

CREATE TABLE IF NOT EXISTS backup_payloads (
  backup_id bigint PRIMARY KEY REFERENCES backups(id),
  payload text NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_backups_property_kind_date
  ON backups(property_id, kind, cairo_date, id DESC);
