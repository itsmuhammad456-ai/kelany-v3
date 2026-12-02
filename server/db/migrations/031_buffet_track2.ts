import type { Migration } from '../connection.ts';

/**
 * Migration 031 — Track 2 Buffet & restaurant cashier (P0 + P1 groundwork).
 *
 * - pos_orders.kot_status: kitchen ticket state NEW → PREPARING → READY → SERVED.
 * - pos_orders.void_reason / voided_by: the manager exception report needs
 *   voids grouped by person + reason (the reason previously lived only
 *   inside a free-text log line).
 * - fb_credit_payments.pos_order_id / staff_buffet_payments.pos_order_id:
 *   per-order pay for credit and staff cards (P1-3) — a payment can be
 *   linked to the single order it settles, like payments.pos_order_id.
 * - fb_credit_customers.credit_limit: optional per-customer limit (0 =
 *   unlimited); new orders above it are refused (P2-5).
 * - fb_shifts.method_breakdown_json: per-method expected figures stored
 *   at shift close (P0-2 fix) so the Z-report / history can show them.
 */
export const migration031: Migration = {
  id: '031',
  name: 'buffet_track2',
  up: (db) => {
    const addColumn = (table: string, column: string, ddl: string) => {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
      }
    };
    addColumn('pos_orders', 'kot_status', "TEXT NOT NULL DEFAULT 'NEW' CHECK (kot_status IN ('NEW','PREPARING','READY','SERVED'))");
    addColumn('pos_orders', 'void_reason', 'TEXT NOT NULL DEFAULT \'\'');
    addColumn('pos_orders', 'voided_by', 'INTEGER REFERENCES users(id)');
    addColumn('fb_credit_payments', 'pos_order_id', 'INTEGER REFERENCES pos_orders(id)');
    addColumn('staff_buffet_payments', 'pos_order_id', 'INTEGER REFERENCES pos_orders(id)');
    addColumn('fb_credit_customers', 'credit_limit', 'REAL NOT NULL DEFAULT 0');
    addColumn('fb_shifts', 'method_breakdown_json', "TEXT NOT NULL DEFAULT ''");
    db.exec('CREATE INDEX IF NOT EXISTS idx_fcp_pos_order ON fb_credit_payments(property_id, pos_order_id)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_sbp_pos_order ON staff_buffet_payments(property_id, pos_order_id)');
  }
};
