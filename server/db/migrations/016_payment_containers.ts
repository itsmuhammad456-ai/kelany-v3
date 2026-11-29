import type { Migration } from '../connection.ts';

/**
 * Migration 016 — payments pick a CONTAINER, never a cash box directly.
 *
 * The user chooses a container (cash, InstaPay, wallet, Fawry, bank…)
 * and the cash box is derived from it (primary_box_id). The payment
 * record therefore stores both: container_id (the choice) and
 * cash_box_id (the derived box, kept for every legacy flow that reads
 * the box). The same container_id is stored on the buffet payment
 * tables (credit-customer and staff payments) for traceability.
 */
export const migration016: Migration = {
  id: '016',
  name: 'payment_containers',
  up: (db) => {
    const addColumn = (table: string, column: string, ddl: string) => {
      const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as
        | { name: string }
        | undefined;
      if (!exists) return;
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      }
    };
    addColumn('payments', 'container_id', 'container_id INTEGER REFERENCES cash_containers(id)');
    addColumn('fb_credit_payments', 'container_id', 'container_id INTEGER REFERENCES cash_containers(id)');
    addColumn('staff_buffet_payments', 'container_id', 'container_id INTEGER REFERENCES cash_containers(id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_payments_container ON payments(property_id, container_id)');
  }
};
