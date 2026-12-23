import type { Migration } from '../connection.ts';

/**
 * Migration 070 — atomic document sequences (track E stress,
 * 2026-12-23). nextSequenceNumber used to SELECT every existing
 * number, take MAX+1 in JS with no lock: on Postgres concurrent
 * transactions cannot see each other's uncommitted rows, so 50
 * concurrent bookings produced ~4 successes and 46 UNIQUE
 * violations (23505) — same for payments/approvals/journals.
 * doc_sequences holds one counter row per
 * (property, table.column.prefix.year), incremented atomically
 * with INSERT ... ON CONFLICT DO UPDATE ... RETURNING on both
 * backends. Counters initialise lazily from the existing MAX on
 * first use, so no backfill is needed here.
 */
export const migration070: Migration = {
  id: '070',
  name: 'doc_sequences',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS doc_sequences (
        property_id INTEGER NOT NULL,
        seq_key TEXT NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (property_id, seq_key)
      );
    `);
  }
};
