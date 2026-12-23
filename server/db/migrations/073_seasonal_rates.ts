import type { Migration } from '../connection.ts';

/**
 * Migration 073 — seasonal rates & offers (الأسعار الموسمية والعروض).
 *
 * seasonal_rates: one adjustment rule over an inclusive night-date
 * range, PERCENT or FIXED (signed: + peak, - offer), scoped to one
 * room type or NULL = all types, with a priority for conflicts
 * (specific > priority > narrower range > newest — see
 * seasonalRateService). Guards live in the service (0 refused,
 * percent discount >= 100% refused, fixed discount below base rate).
 *
 * stays gains the frozen audit trail: seasonal_breakdown_json (the
 * per-night rates/rules as priced at creation) and
 * seasonal_adjustment_amount (signed total vs the standard rate).
 * Existing stays keep NULL/0 — rule edits never reprice history.
 */
export const migration073: Migration = {
  id: '073',
  name: 'seasonal_rates',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS seasonal_rates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL DEFAULT '',
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        adjustment_type TEXT NOT NULL DEFAULT 'PERCENT'
          CHECK (adjustment_type IN ('PERCENT','FIXED')),
        adjustment_value REAL NOT NULL,
        room_type_id INTEGER REFERENCES room_types(id),
        priority INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        notes TEXT NOT NULL DEFAULT '',
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT,
        CHECK (end_date >= start_date),
        CHECK (adjustment_value != 0),
        CHECK (adjustment_type != 'PERCENT' OR adjustment_value > -100)
      );
      CREATE INDEX IF NOT EXISTS idx_seasonal_rates_range
        ON seasonal_rates(property_id, is_active, start_date, end_date);
      CREATE INDEX IF NOT EXISTS idx_seasonal_rates_type
        ON seasonal_rates(property_id, room_type_id);
    `);
    const addColumn = (table: string, column: string, ddl: string) => {
      const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as
        | { name: string }
        | undefined;
      if (!exists) return;
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    };
    addColumn('stays', 'seasonal_breakdown_json', 'seasonal_breakdown_json TEXT');
    addColumn('stays', 'seasonal_adjustment_amount', 'seasonal_adjustment_amount REAL NOT NULL DEFAULT 0');
  }
};
