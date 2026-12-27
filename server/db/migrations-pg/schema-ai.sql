-- Migration 085 (QA 2026-12-27): cross-instance restore gate.
-- Twin of server/db/migrations/085_restore_gate.ts. One row claimed
-- atomically with a lease so two Vercel instances cannot restore
-- over each other; excluded from backup snapshots.

CREATE TABLE IF NOT EXISTS restore_gate (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  holder TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
