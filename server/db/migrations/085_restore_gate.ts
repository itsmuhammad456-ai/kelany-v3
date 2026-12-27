import type { Migration } from '../connection.ts';

/**
 * Migration 085 — restore_gate (QA 2026-12-27, cross-instance restore
 * gate). The in-process restore lock (QA 2026-12-26) cannot see a
 * second Vercel instance: two managers restoring on two instances
 * both passed it, and the second restore silently overwrote the
 * first (Postgres table locks only serialised the transactions —
 * they did not refuse the twin, and the twin's session revalidation
 * had already passed before the winner cleared sessions).
 *
 * One row (id=1) claimed atomically with a lease expiry: the claim
 * is a single upsert that only succeeds when no live lease exists,
 * so exactly one instance restores at a time across processes. The
 * holder renews the lease while restoring; a crashed holder's lease
 * expires instead of blocking restores forever. The table is in
 * BACKUP_EXCLUDED_TABLES: a snapshot must never carry or overwrite
 * the gate. PG twin: schema-ah.sql.
 */
export const migration085: Migration = {
  id: '085',
  name: 'restore_gate',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS restore_gate (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        holder TEXT NOT NULL,
        acquired_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      )
    `);
  }
};
