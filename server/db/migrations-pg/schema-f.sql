-- Kelany v3 — Postgres schema, part F (migration 052 table + FK).
-- Generated from the SQLite migration 052_live_version.ts
-- (Vercel batch 5: DB-backed live-update change counter).
-- Apply AFTER schema-e.sql (051). Schema-only migration: no data.
--
-- Why a separate file: same reason as schema-d/e.sql — the earlier
-- schema files are NOT idempotent and the live cloud ledger already
-- holds ids 001-051, so migration 052 must ship alone or the
-- pg-migrate runner would skip it or re-run an old file and crash
-- on existing relations.
--   CREATE TABLE ...    : 1 new table, final form, NO inline FKs
--                         (same convention as schema-a/b/c/d/e.sql).
--   ALTER TABLE ... FK  : 1 new FK (0 ON DELETE, 0 ON UPDATE).
--   No indexes: the primary key is the only lookup path.

-- ---------------------------------------------------------------------------
-- §1 — NEW TABLES (migration 052)
-- ---------------------------------------------------------------------------

-- live_version  (created in migration 052, 3 columns)
CREATE TABLE live_version (
    property_id bigint PRIMARY KEY,
    version bigint NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- §2 — FOREIGN KEYS (1)
-- ---------------------------------------------------------------------------

-- live_version (052): 1
ALTER TABLE live_version ADD CONSTRAINT fk_live_version_property_id FOREIGN KEY (property_id) REFERENCES properties(id);
