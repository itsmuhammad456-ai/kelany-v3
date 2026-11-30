import type { Migration } from '../connection.ts';

/**
 * Migration 020 — remove the recorded customer change (undo 019).
 *
 * Muhammad clarified: the change is NEVER a stored record — it is a
 * momentary hint for the cashier only, while the payment window is
 * open (and on the printed receipt, which is built from in-memory
 * data). Nothing about the change may be written to the database:
 * no column, no audit line, no operations-log line, no API field.
 *
 * Drops `change_amount` from the three payment tables 019 added it
 * to. Migration 019 itself is left in history (never delete a
 * migration file) — a fresh install applies 019 then 020, which
 * nets out to no column at all; an existing database that already
 * ran 019 gets the column dropped here. SQLite supports
 * ALTER TABLE ... DROP COLUMN (the column is not part of any key,
 * index or foreign key).
 */
export const migration020: Migration = {
  id: '020',
  name: 'remove_payment_change_amount',
  up: (db) => {
    for (const table of ['payments', 'staff_buffet_payments', 'fb_credit_payments']) {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (cols.some((c) => c.name === 'change_amount')) {
        db.exec(`ALTER TABLE ${table} DROP COLUMN change_amount`);
      }
    }
  }
};
