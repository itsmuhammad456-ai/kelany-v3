import type { Migration } from '../connection.ts';

/**
 * Migration 095 — monthly essentials (المصروفات الأساسية الشهرية,
 * Muhammad 2026-12-28: «بنود أساسية شهرية يعرف إجماليها والمدفوع
 * وفاضل عليّ كام، والكهرباء مبلغ تقديري أول الشهر ثم يعدّله بمبلغ
 * الإيصال الفعلي»).
 *
 * Three tables, deliberately a TRACKING layer over the existing
 * money paths — never a second ledger:
 * - monthly_essential_items: the recurring definitions the manager
 *   maintains (rent, electricity, salaries…). Seeded below with NO
 *   amounts (expected_amount = 0) — Muhammad fills his own numbers;
 *   no real amount is invented here.
 * - monthly_essential_entries: one row per item per month, created
 *   when the month is first opened (rollover). expected_amount is
 *   copied from the item at that moment, so editing the item (or a
 *   later month) never rewrites a past month. actual_amount is the
 *   real bill (electricity receipt) when known; NULL = still the
 *   estimate.
 * - monthly_essential_payments: each actual payment, linked 1:1 to
 *   a real `expenses` row (unique expense_id) so the journal +
 *   container portion move happen exactly once through
 *   expenseService.executeExpensePosting / the Approvals Center.
 *   Paid totals are DERIVED from the linked expense's status
 *   (APPROVED only), so a pending approval never counts as paid
 *   and a reversal un-counts itself.
 *
 * Salaries (kind = 'PAYROLL') link to the month's payroll_runs row
 * instead of creating a duplicate salary expense: due = net_total
 * of the APPROVED/PAID run, paid = net_total once PAID.
 *
 * Permission monthly_essentials.manage: HOTEL_MANAGER / SYSTEM_ADMIN
 * (all-permissions pattern) + ACCOUNTING_MANAGER. Reception never.
 * PG twin: server/db/migrations-pg/schema-ap.sql (real booleans;
 * the service binds JS booleans, never 0/1).
 */

export const ESSENTIAL_SEED_ITEMS: Array<{
  nameAr: string;
  kind: 'GENERAL' | 'ELECTRICITY' | 'PAYROLL';
  dueDay: number;
  categorySection: string | null;
  categoryNameAr: string | null;
  note: string;
}> = [
  { nameAr: 'إيجار', kind: 'GENERAL', dueDay: 1, categorySection: 'FIXED', categoryNameAr: 'إيجار', note: '' },
  { nameAr: 'كهرباء', kind: 'ELECTRICITY', dueDay: 10, categorySection: 'OPERATIONS', categoryNameAr: 'كهرباء ومياه', note: 'مبلغ تقديري أول الشهر — عدّله بمبلغ الإيصال لما يوصلك' },
  { nameAr: 'مياه', kind: 'GENERAL', dueDay: 10, categorySection: 'OPERATIONS', categoryNameAr: 'كهرباء ومياه', note: '' },
  { nameAr: 'مرتبات', kind: 'PAYROLL', dueDay: 30, categorySection: 'FIXED', categoryNameAr: 'مرتبات', note: 'بيتاخد من مسير رواتب الشهر المعتمد — مش مصروف مكرر' },
  { nameAr: 'تأمينات', kind: 'GENERAL', dueDay: 15, categorySection: null, categoryNameAr: null, note: 'اختر فئة المصروف قبل أول دفع' },
  { nameAr: 'إنترنت', kind: 'GENERAL', dueDay: 5, categorySection: 'FIXED', categoryNameAr: 'إنترنت', note: '' }
];

export const migration095: Migration = {
  id: '095',
  name: 'monthly_essentials',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS monthly_essential_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        name_ar TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'GENERAL' CHECK (kind IN ('GENERAL','ELECTRICITY','PAYROLL')),
        expected_amount REAL NOT NULL DEFAULT 0,
        due_day INTEGER NOT NULL DEFAULT 1 CHECK (due_day BETWEEN 1 AND 31),
        currency TEXT NOT NULL DEFAULT 'EGP',
        category_id INTEGER REFERENCES expense_categories(id),
        department TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        is_active INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, name_ar)
      );
      CREATE INDEX IF NOT EXISTS idx_me_items_property_active
        ON monthly_essential_items(property_id, is_active, sort_order);

      CREATE TABLE IF NOT EXISTS monthly_essential_entries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        item_id INTEGER NOT NULL REFERENCES monthly_essential_items(id),
        month TEXT NOT NULL,
        expected_amount REAL NOT NULL DEFAULT 0,
        actual_amount REAL,
        due_date TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        payroll_run_id INTEGER REFERENCES payroll_runs(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, item_id, month)
      );
      CREATE INDEX IF NOT EXISTS idx_me_entries_property_month
        ON monthly_essential_entries(property_id, month);

      CREATE TABLE IF NOT EXISTS monthly_essential_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        entry_id INTEGER NOT NULL REFERENCES monthly_essential_entries(id),
        expense_id INTEGER NOT NULL UNIQUE REFERENCES expenses(id),
        amount REAL NOT NULL,
        container_id INTEGER NOT NULL REFERENCES cash_containers(id),
        status TEXT NOT NULL DEFAULT 'PAID' CHECK (status IN ('PAID','REVERSED')),
        reversal_reason TEXT,
        reversed_by INTEGER REFERENCES users(id),
        reversed_at TEXT,
        created_by INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_me_payments_entry
        ON monthly_essential_payments(property_id, entry_id, status);
    `);

    // ---- Permission (existing DBs; seed.ts covers fresh DBs) ----
    const code = 'monthly_essentials.manage';
    let perm = db.prepare('SELECT id FROM permissions WHERE code = ?').get(code) as { id: number } | undefined;
    if (!perm) {
      const res = db
        .prepare('INSERT INTO permissions (code, module, name_ar, name_en) VALUES (?, ?, ?, ?)')
        .run(code, 'expenses', 'المصروفات الأساسية الشهرية', 'Monthly Essentials');
      perm = { id: Number(res.lastInsertRowid) };
    }
    for (const roleCode of ['ACCOUNTING_MANAGER', 'HOTEL_MANAGER', 'SYSTEM_ADMIN']) {
      const role = db.prepare('SELECT id FROM roles WHERE code = ?').get(roleCode) as { id: number } | undefined;
      if (!role) continue;
      db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)').run(role.id, perm.id);
    }

    // ---- Seed items (no amounts) for properties that already exist.
    // Fresh DBs seed lazily in monthlyEssentialsService.ensureSeedItems
    // (migrations run before seed.ts, so no property exists yet here).
    const properties = db.prepare('SELECT id, currency FROM properties').all() as Array<{ id: number; currency: string }>;
    for (const prop of properties) {
      ESSENTIAL_SEED_ITEMS.forEach((seed, idx) => {
        let categoryId: number | null = null;
        if (seed.categorySection && seed.categoryNameAr) {
          const cat = db
            .prepare('SELECT id FROM expense_categories WHERE property_id = ? AND section = ? AND name_ar = ?')
            .get(prop.id, seed.categorySection, seed.categoryNameAr) as { id: number } | undefined;
          categoryId = cat?.id ?? null;
        }
        db.prepare(
          `INSERT OR IGNORE INTO monthly_essential_items
             (property_id, name_ar, kind, expected_amount, due_day, currency, category_id, note, sort_order)
           VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)`
        ).run(prop.id, seed.nameAr, seed.kind, seed.dueDay, String(prop.currency || 'EGP').toUpperCase(), categoryId, seed.note, idx);
      });
    }
  }
};
