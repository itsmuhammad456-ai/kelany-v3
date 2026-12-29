import type { Migration } from '../connection.ts';

/**
 * Migration 098 — payment methods linked to containers (Muhammad,
 * 2026-12-29): cash («سداد نقدي») is always the first/default method,
 * then «على الفوليو», bank transfer + InstaPay are ONE method, Fawry
 * is its own method (he has a Fawry machine), the e-wallet is one
 * method whose linked wallets are chosen inside it, and there is NO
 * cheque unless a manager creates it explicitly. A currency appears
 * only when an active container in that currency is linked to the
 * method+department. Laundry gets its own cash box/container so
 * laundry cash lands there, never in the general main treasury —
 * CB-MAIN is the aggregate of the linked safes, not a collection
 * container. No balances move: the laundry container starts at 0 and
 * existing portions/history are untouched.
 * PG twin: server/db/migrations-pg/schema-au.sql.
 */
export const migration098: Migration = {
  id: '098',
  name: 'payment_methods_containers',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS payment_methods (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        code TEXT NOT NULL,
        name_ar TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 99,
        is_active INTEGER NOT NULL DEFAULT 1,
        is_default INTEGER NOT NULL DEFAULT 0,
        needs_container INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, code)
      );
      CREATE TABLE IF NOT EXISTS payment_method_containers (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        method_code TEXT NOT NULL,
        container_id INTEGER NOT NULL REFERENCES cash_containers(id),
        department TEXT NOT NULL DEFAULT 'GENERAL',
        is_default INTEGER NOT NULL DEFAULT 0,
        UNIQUE(property_id, method_code, container_id, department)
      );
      CREATE INDEX IF NOT EXISTS idx_pmc_method ON payment_method_containers(property_id, method_code, department);
    `);
    const props = db.prepare('SELECT id FROM properties').all() as Array<{ id: number }>;
    for (const { id: pid } of props) {
      // Laundry's own box + cash container (starts empty; nothing moves).
      let laundryBox = db.prepare("SELECT id, account_id, currency FROM cash_boxes WHERE property_id = ? AND code = 'CB-LAUNDRY'").get(pid) as
        | { id: number; account_id: number; currency: string } | undefined;
      if (!laundryBox) {
        const fd = db.prepare("SELECT account_id, currency FROM cash_boxes WHERE property_id = ? AND code = 'CB-FD'").get(pid) as
          | { account_id: number; currency: string } | undefined;
        if (fd) {
          const res = db.prepare(
            `INSERT INTO cash_boxes (property_id, code, name_ar, name_en, box_type, currency, account_id, opening_balance, current_balance, department)
             VALUES (?, 'CB-LAUNDRY', 'خزنة اللاندري', 'Laundry Cash Box', 'CASH', ?, ?, 0, 0, 'LAUNDRY')`
          ).run(pid, fd.currency || 'EGP', fd.account_id);
          laundryBox = { id: Number(res.lastInsertRowid), account_id: fd.account_id, currency: fd.currency || 'EGP' };
          db.prepare(
            `INSERT INTO cash_box_departments (property_id, cash_box_id, department, is_default)
             VALUES (?, ?, 'LAUNDRY', 1) ON CONFLICT DO NOTHING`
          ).run(pid, laundryBox.id);
        }
      }
      if (laundryBox) {
        const existing = db.prepare("SELECT id FROM cash_containers WHERE property_id = ? AND code = 'CNT-LAUNDRY-CASH'").get(pid) as { id: number } | undefined;
        if (!existing) {
          const res = db.prepare(
            `INSERT INTO cash_containers (property_id, code, name_ar, name_en, kind, currency, account_id, opening_balance, current_balance, primary_box_id, is_active)
             VALUES (?, 'CNT-LAUNDRY-CASH', 'نقدية اللاندري', 'Laundry Cash', 'CASH', ?, ?, 0, 0, ?, 1)`
          ).run(pid, laundryBox.currency || 'EGP', laundryBox.account_id, laundryBox.id);
          db.prepare(
            'INSERT INTO cash_box_containers (property_id, cash_box_id, container_id, balance) VALUES (?, ?, ?, 0) ON CONFLICT DO NOTHING'
          ).run(pid, laundryBox.id, Number(res.lastInsertRowid));
        }
      }
      // Cheque is not a method here: drop it from the enabled list.
      const setting = db.prepare(
        "SELECT setting_value AS value FROM hotel_settings WHERE property_id = ? AND setting_key = 'payment_methods_enabled'"
      ).get(pid) as { value: string } | undefined;
      if (setting?.value) {
        try {
          const list = JSON.parse(setting.value) as string[];
          if (Array.isArray(list) && list.includes('CHEQUE')) {
            db.prepare("UPDATE hotel_settings SET setting_value = ? WHERE property_id = ? AND setting_key = 'payment_methods_enabled'")
              .run(JSON.stringify(list.filter((m) => m !== 'CHEQUE')), pid);
          }
        } catch { /* leave malformed setting untouched */ }
      }
    }
  }
};
