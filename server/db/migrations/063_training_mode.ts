import type { Migration } from '../connection.ts';

/**
 * Migration 063 — training mode (وضع التدريب).
 * ONE isolated table: each trainee user gets one workspace row whose
 * state_json holds the ENTIRE fake dataset (rooms/guests/bookings/
 * employees/menu/fake cashbox/fake ledger). Training operations only
 * ever read/write this row — no FK into bookings/payments/cash_boxes/
 * journal_entries/employees/attendance, so training money can never
 * reach real reports, GL or cashboxes by construction.
 */
export const migration063: Migration = {
  id: '063',
  name: 'training_mode',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS training_workspaces (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL,
        user_id INTEGER NOT NULL UNIQUE,
        enabled_by INTEGER,
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'EXITED')),
        state_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT ''
      )
    `);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_training_workspaces_property ON training_workspaces(property_id, status)`);
  }
};
