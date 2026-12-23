-- Migration 070 — atomic document sequences (track E stress,
-- 2026-12-23). Ships alone: live ledger holds 001-069.
-- nextSequenceNumber MAX+1 raced on Postgres (23505 under
-- concurrency); counters now increment atomically per
-- (property, table.column.prefix.year), lazily initialised
-- from the existing MAX on first use. No backfill needed.
CREATE TABLE IF NOT EXISTS doc_sequences (
  property_id INTEGER NOT NULL,
  seq_key TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (property_id, seq_key)
);
