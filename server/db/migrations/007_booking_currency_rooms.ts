import type { DatabaseSync } from 'node:sqlite';
import type { Migration } from '../connection.ts';

/** Add a column only if it does not already exist (safe re-run). */
function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

export const migration007: Migration = {
  id: '007',
  name: 'booking_currency_payments',
  up: (db) => {
    // Per-payment amount expressed in the BOOKING's currency, frozen at
    // payment time (same idea as the base-currency accounting amount).
    // Without this, a USD booking paid in EGP had its EGP amount
    // subtracted 1:1 from a USD due — the screenshot bug
    // (6048 USD due, 6045 EGP paid, "remaining 3").
    // The financial summary now sums this column; legacy rows (NULL)
    // fall back to original_amount when the payment currency matches
    // the booking currency, otherwise to the base amount.
    addColumnIfMissing(db, 'payments', 'amount_booking_currency', 'REAL');
    addColumnIfMissing(db, 'payments', 'booking_currency', "TEXT DEFAULT ''");
  }
};
