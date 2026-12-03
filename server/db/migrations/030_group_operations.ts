import type { DatabaseSync } from 'node:sqlite';
import type { Migration } from '../connection.ts';

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

/**
 * Migration 030 — Group operations (Track 1 P1).
 *
 * A 6-room group used to be six separate everythings: six payments, six
 * check-ins, six check-outs. This migration adds the two tables the group
 * folio / group payment needs:
 *
 * 1) `group_payments` — ONE payment record for the whole group. The money
 *    itself still lives on per-booking `payments` rows (created by the
 *    existing createPaymentRecord, so approvals, containers, FX freezing
 *    and the journal all work exactly as for a single-booking payment);
 *    this table is the master receipt that ties them together.
 * 2) `group_payment_allocations` — how the master amount was split across
 *    the group's bookings (base amount + the booking-currency amount that
 *    actually reduced each booking's due). The split is the audit trail:
 *    group total = sum of stays, group paid = sum of APPROVED payments
 *    only (pending never counts), group due likewise.
 *
 * No change to `booking_groups` — its status lifecycle is now written by
 * syncGroupStatus (reservationService) instead of never being written.
 */
export const migration030: Migration = {
  id: '030',
  name: 'group_operations',
  up: (db) => {
    // booking_groups never had updated_at (the PATCH endpoint sets it);
    // the group master is now actively edited, so the column belongs here.
    //
    // SQLite REFUSES a non-constant default — `DEFAULT (datetime('now'))` —
    // in ALTER TABLE ADD COLUMN when the target table already has rows
    // ("Cannot add a column with non-constant default"). So the column is
    // added plain and the existing groups are backfilled from created_at;
    // fresh groups get their timestamp from the INSERT/PATCH that writes them.
    addColumnIfMissing(db, 'booking_groups', 'updated_at', 'TEXT');
    db.exec(`UPDATE booking_groups SET updated_at = created_at WHERE updated_at IS NULL`);
    db.exec(`
      CREATE TABLE IF NOT EXISTS group_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        group_id INTEGER NOT NULL REFERENCES booking_groups(id),
        payment_number TEXT NOT NULL,
        total_base REAL NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'EGP',
        container_id INTEGER REFERENCES cash_containers(id),
        payment_method TEXT NOT NULL DEFAULT 'CASH',
        gateway_reference TEXT DEFAULT '',
        notes TEXT DEFAULT '',
        recorded_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, payment_number)
      );

      CREATE TABLE IF NOT EXISTS group_payment_allocations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_payment_id INTEGER NOT NULL REFERENCES group_payments(id) ON DELETE CASCADE,
        payment_id INTEGER NOT NULL REFERENCES payments(id),
        booking_id INTEGER NOT NULL REFERENCES bookings(id),
        amount_base REAL NOT NULL DEFAULT 0,
        amount_booking_currency REAL NOT NULL DEFAULT 0,
        booking_currency TEXT NOT NULL DEFAULT 'EGP'
      );

      CREATE INDEX IF NOT EXISTS idx_group_payments_group
        ON group_payments(property_id, group_id);
      CREATE INDEX IF NOT EXISTS idx_group_allocations_payment
        ON group_payment_allocations(group_payment_id);
      CREATE INDEX IF NOT EXISTS idx_group_allocations_booking
        ON group_payment_allocations(booking_id);
    `);
  }
};
