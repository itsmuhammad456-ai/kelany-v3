import type { DatabaseSync } from 'node:sqlite';
import type { Migration } from '../connection.ts';

/** Add a column only if it does not already exist (safe re-run). */
function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

export const migration006: Migration = {
  id: '006',
  name: 'fx_halfday_audit',
  up: (db) => {
    // (a) Stored exchange rates (live-fetched rates are cached here).
    db.exec(`
      CREATE TABLE IF NOT EXISTS exchange_rates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        currency_from TEXT NOT NULL,
        currency_to TEXT NOT NULL,
        rate REAL NOT NULL,
        source TEXT NOT NULL DEFAULT '',
        fetched_at TEXT NOT NULL,
        is_manual INTEGER NOT NULL DEFAULT 0,
        updated_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_exchange_rates_lookup
        ON exchange_rates(property_id, currency_from, currency_to, fetched_at DESC);
    `);

    // (b) Per-payment FX snapshot on payments.
    addColumnIfMissing(db, 'payments', 'original_amount', 'REAL');
    addColumnIfMissing(db, 'payments', 'exchange_rate', 'REAL DEFAULT 1');
    addColumnIfMissing(db, 'payments', 'exchange_rate_source', "TEXT DEFAULT ''");
    addColumnIfMissing(db, 'payments', 'exchange_rate_at', "TEXT DEFAULT ''");
    addColumnIfMissing(db, 'payments', 'exchange_rate_stale', 'INTEGER DEFAULT 0');
    addColumnIfMissing(db, 'payments', 'manual_rate_override', 'INTEGER DEFAULT 0');

    // (c) Half-day fields.
    addColumnIfMissing(db, 'bookings', 'half_day_mode', "TEXT DEFAULT 'NONE'");
    addColumnIfMissing(db, 'stays', 'half_day_before', 'INTEGER DEFAULT 0');
    addColumnIfMissing(db, 'stays', 'half_day_after', 'INTEGER DEFAULT 0');
    addColumnIfMissing(db, 'stays', 'half_day_amount', 'REAL DEFAULT 0');

    // (d) Arabic audit message + human entity label on audit_logs.
    addColumnIfMissing(db, 'audit_logs', 'message_ar', "TEXT DEFAULT ''");
    addColumnIfMissing(db, 'audit_logs', 'entity_label', "TEXT DEFAULT ''");

    // (e) Permission to override the exchange rate manually, granted to the
    // roles that exist. On a fresh database the seed grants it as well
    // (PERMISSIONS_SEED / ROLE_PERMISSION_MAP); this covers existing DBs
    // where the seed has already run and returns early.
    db.prepare(
      `INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en)
       VALUES ('payments.fx_override', 'payments', 'تعديل سعر الصرف يدويًا', 'Override exchange rate manually')`
    ).run();
    db.prepare(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
       SELECT r.id, p.id FROM roles r, permissions p
       WHERE r.code IN ('SYSTEM_ADMIN', 'HOTEL_MANAGER', 'ACCOUNTING_MANAGER')
         AND p.code = 'payments.fx_override'`
    ).run();
  }
};
