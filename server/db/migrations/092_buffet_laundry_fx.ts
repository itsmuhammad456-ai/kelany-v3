import type { Migration } from '../connection.ts';

/**
 * Migration 092 — buffet & laundry payments in the hotel's enabled
 * currencies (Muhammad, 2026-12-28: «دفع البوفية ممكن زبون يدفع
 * بدولار ليه حكمها بالجنية مصري بس وكمان لاندري»).
 *
 * Order/card buffet payments already freeze FX on the `payments`
 * row (migration 006). The DIRECT collections had nowhere to freeze
 * it: a walk-in/staff pay-now buffet order, a direct laundry order,
 * a staff-account collection and a credit-card collection each get
 * the same frozen terms here — pay_currency, pay_original_amount
 * (collected, in that currency), pay_exchange_rate + source + time
 * + stale/manual flags. The existing amount/total_amount columns
 * stay the BASE-currency accounting amount, so every balance,
 * journal and report that sums them keeps working unchanged; the
 * change handed back is never stored (house rule, migration 020).
 * NULL pay_currency = a pre-092 row, collected in the base currency.
 *
 * Also: staff_buffet_payments.payment_method gains 'CARD' — the Sof
 * pay window has always offered card for staff collections and the
 * route accepts it, but the 012 CHECK refused it at insert time.
 * SQLite cannot alter a CHECK, so that one table is rebuilt with
 * its current columns plus the pay_* columns (pattern of 018).
 * PG twin: server/db/migrations-pg/schema-ao.sql (real booleans;
 * the service binds JS booleans, never 0/1).
 */

const TABLES = ['pos_orders', 'laundry_orders', 'fb_credit_payments'] as const;

export const migration092: Migration = {
  id: '092',
  name: 'buffet_laundry_fx',
  up: (db) => {
    const addColumn = (table: string, column: string, ddl: string) => {
      const cols = new Set(
        (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)
      );
      if (!cols.has(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
    };
    for (const table of TABLES) {
      addColumn(table, 'pay_currency', 'TEXT');
      addColumn(table, 'pay_original_amount', 'REAL');
      addColumn(table, 'pay_exchange_rate', 'REAL');
      addColumn(table, 'pay_exchange_rate_source', "TEXT NOT NULL DEFAULT ''");
      addColumn(table, 'pay_exchange_rate_at', 'TEXT');
      addColumn(table, 'pay_exchange_rate_stale', 'INTEGER NOT NULL DEFAULT 0');
      addColumn(table, 'pay_manual_rate_override', 'INTEGER NOT NULL DEFAULT 0');
    }

    const staffSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='staff_buffet_payments'").get() as
      | { sql: string }
      | undefined;
    if (staffSql && !staffSql.sql.includes("'CARD'")) {
      db.exec('PRAGMA foreign_keys=OFF');
      try {
        db.exec(`
          CREATE TABLE staff_buffet_payments_new (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            property_id INTEGER NOT NULL REFERENCES properties(id),
            employee_id INTEGER NOT NULL REFERENCES employees(id),
            amount REAL NOT NULL,
            payment_method TEXT NOT NULL DEFAULT 'CASH' CHECK (payment_method IN ('CASH','CARD','PAYROLL','WALLET')),
            cash_box_id INTEGER REFERENCES cash_boxes(id),
            settlement_id INTEGER REFERENCES staff_buffet_settlements(id),
            journal_entry_id INTEGER REFERENCES journal_entries(id),
            notes TEXT DEFAULT '',
            created_by INTEGER REFERENCES users(id),
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            container_id INTEGER REFERENCES cash_containers(id),
            pos_order_id INTEGER REFERENCES pos_orders(id),
            pay_currency TEXT,
            pay_original_amount REAL,
            pay_exchange_rate REAL,
            pay_exchange_rate_source TEXT NOT NULL DEFAULT '',
            pay_exchange_rate_at TEXT,
            pay_exchange_rate_stale INTEGER NOT NULL DEFAULT 0,
            pay_manual_rate_override INTEGER NOT NULL DEFAULT 0
          );
          INSERT INTO staff_buffet_payments_new (
            id, property_id, employee_id, amount, payment_method, cash_box_id,
            settlement_id, journal_entry_id, notes, created_by, created_at,
            container_id, pos_order_id
          ) SELECT
            id, property_id, employee_id, amount, payment_method, cash_box_id,
            settlement_id, journal_entry_id, notes, created_by, created_at,
            container_id, pos_order_id
          FROM staff_buffet_payments;
          DROP TABLE staff_buffet_payments;
          ALTER TABLE staff_buffet_payments_new RENAME TO staff_buffet_payments;
          CREATE INDEX idx_sbp_emp ON staff_buffet_payments(property_id, employee_id);
          CREATE INDEX idx_sbp_pos_order ON staff_buffet_payments(property_id, pos_order_id);
        `);
      } finally {
        db.exec('PRAGMA foreign_keys=ON');
      }
    } else {
      addColumn('staff_buffet_payments', 'pay_currency', 'TEXT');
      addColumn('staff_buffet_payments', 'pay_original_amount', 'REAL');
      addColumn('staff_buffet_payments', 'pay_exchange_rate', 'REAL');
      addColumn('staff_buffet_payments', 'pay_exchange_rate_source', "TEXT NOT NULL DEFAULT ''");
      addColumn('staff_buffet_payments', 'pay_exchange_rate_at', 'TEXT');
      addColumn('staff_buffet_payments', 'pay_exchange_rate_stale', 'INTEGER NOT NULL DEFAULT 0');
      addColumn('staff_buffet_payments', 'pay_manual_rate_override', 'INTEGER NOT NULL DEFAULT 0');
    }
  }
};
