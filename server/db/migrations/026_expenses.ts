import type { Migration } from '../connection.ts';

/**
 * Migration 026 — Expenses page backend (المصروفات).
 *
 * Three sections (BUFFET / OPERATIONS / FIXED), recorded in the hotel
 * base currency ONLY — no FX anywhere here; the صرافة is the currency
 * feature. A recorded expense creates NO journal entry and moves NO
 * balance: it stays PENDING_APPROVAL until a manager/admin approves
 * it in the existing Approvals Center (operation EXPENSE_PAYMENT,
 * سند صرف), or posts directly when the recorder is the manager/admin
 * themselves. Approval posts ONE balanced journal (Dr expense GL /
 * Cr the container's GL) and reduces the container's portion in its
 * (primary) box via applyContainerDelta — the same pattern as the
 * container transfer / currency exchange.
 *
 * Tables:
 * - expenses: one row per expense, voucher EXP-YYYY-NNNN sequential
 *   per property per year (MAX+1 inside the recording transaction).
 * - expense_categories: manager-managed closed list, each mapped to
 *   one postable GL account. Seeded per section below.
 * - expense_templates: fixed/recurring expenses (rent, salaries,
 *   internet, subscriptions) — generate-month creates one
 *   PENDING_APPROVAL draft per template, never auto-posts.
 *   Idempotency is a partial unique index on
 *   (property_id, generated_from_template_id, generated_month).
 *
 * New GL accounts (only where the category has no account yet):
 *   5202  مصروفات الكهرباء والمياه      EXP_UTILITIES
 *   5203  مصروفات الإيجار               EXP_RENT
 *   5204  مصروفات الإنترنت والاشتراكات  EXP_INTERNET
 * The other categories reuse existing accounts: 5101 (COGS_FB),
 * 5201 (EXP_MAINTENANCE), 5301 (EXP_PAYROLL).
 *
 * Existing-DB vs fresh-DB split (same pattern as migration 012):
 * on a fresh DB there is no property / chart of accounts yet when
 * migrations run — seed.ts creates the new GL accounts and the
 * categories after migrations. On an existing DB this migration does
 * it (guarded by NOT EXISTS / INSERT OR IGNORE, so re-runs are safe).
 *
 * Permissions (existing DBs): expenses.view / expenses.record /
 * expenses.manage are inserted when missing and granted to the roles
 * that already record money (RECEPTIONIST, FRONT_DESK_MANAGER,
 * ACCOUNTING_MANAGER, TREASURER, RESTAURANT_MANAGER); HOTEL_MANAGER
 * and SYSTEM_ADMIN get every permission (012 pattern). The
 * EXPENSE_PAYMENT approval rule's approver is moved from
 * ACCOUNTING_MANAGER to HOTEL_MANAGER so approval is manager/admin
 * only — the generic container-withdraw (سند صرف) stays manager-only
 * too, as Muhammad decided.
 *
 * Idempotent: CREATE TABLE IF NOT EXISTS + INSERT OR IGNORE /
 * WHERE NOT EXISTS everywhere; re-running is a no-op.
 */
export const migration026: Migration = {
  id: '026',
  name: 'expenses',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS expenses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL,
        voucher_number TEXT NOT NULL,
        section TEXT NOT NULL CHECK (section IN ('BUFFET', 'OPERATIONS', 'FIXED')),
        category_id INTEGER NOT NULL,
        amount REAL NOT NULL,
        currency TEXT NOT NULL,
        container_id INTEGER NOT NULL,
        payee TEXT NOT NULL DEFAULT '',
        expense_date TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        receipt_path TEXT NULL,
        no_receipt_reason TEXT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL'
          CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED')),
        recorded_by INTEGER NOT NULL,
        approved_by INTEGER NULL,
        journal_entry_id INTEGER NULL,
        approval_request_id INTEGER NULL,
        rejection_reason TEXT NULL,
        generated_from_template_id INTEGER NULL,
        generated_month TEXT NULL,
        duplicate_warning INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, voucher_number)
      )
    `);
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_expenses_property_status_date
         ON expenses(property_id, status, expense_date)`
    );
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_expenses_property_section
         ON expenses(property_id, section)`
    );
    // One generated draft per template per month, enforced by the DB
    // itself (NULL template ids are distinct in SQLite, so manual
    // expenses are unaffected).
    db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_expenses_template_month
         ON expenses(property_id, generated_from_template_id, generated_month)
         WHERE generated_from_template_id IS NOT NULL`
    );

    db.exec(`
      CREATE TABLE IF NOT EXISTS expense_categories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL,
        section TEXT NOT NULL CHECK (section IN ('BUFFET', 'OPERATIONS', 'FIXED')),
        name_ar TEXT NOT NULL,
        gl_account_id INTEGER NOT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, section, name_ar)
      )
    `);
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_expense_categories_property_section
         ON expense_categories(property_id, section, is_active)`
    );

    db.exec(`
      CREATE TABLE IF NOT EXISTS expense_templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL,
        name_ar TEXT NOT NULL,
        category_id INTEGER NOT NULL,
        amount REAL NOT NULL,
        day_of_month INTEGER NOT NULL CHECK (day_of_month BETWEEN 1 AND 31),
        container_id INTEGER NOT NULL,
        active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_expense_templates_property_active
         ON expense_templates(property_id, active)`
    );

    // ---- Existing DBs only: fresh DBs get these from seed.ts ----
    const properties = db.prepare('SELECT id FROM properties').all() as Array<{ id: number }>;
    if (properties.length === 0) return;

    const NEW_ACCOUNTS: Array<{ code: string; nameAr: string; nameEn: string; role: string }> = [
      { code: '5202', nameAr: 'مصروفات الكهرباء والمياه', nameEn: 'Utilities Expense', role: 'EXP_UTILITIES' },
      { code: '5203', nameAr: 'مصروفات الإيجار', nameEn: 'Rent Expense', role: 'EXP_RENT' },
      { code: '5204', nameAr: 'مصروفات الإنترنت والاشتراكات', nameEn: 'Internet & Subscriptions Expense', role: 'EXP_INTERNET' }
    ];

    // section, name_ar, GL code
    const CATEGORIES: Array<[string, string, string]> = [
      ['BUFFET', 'مشتريات خضار/لحوم', '5101'],
      ['BUFFET', 'غداء من الخارج', '5101'],
      ['BUFFET', 'غاز وأنابيب', '5101'],
      ['BUFFET', 'مستلزمات بوفيه', '5101'],
      ['OPERATIONS', 'صيانة', '5201'],
      ['OPERATIONS', 'كهرباء ومياه', '5202'],
      ['OPERATIONS', 'نظافة', '5201'],
      ['OPERATIONS', 'أدوات ومستلزمات', '5201'],
      ['FIXED', 'إيجار', '5203'],
      ['FIXED', 'مرتبات', '5301'],
      ['FIXED', 'إنترنت', '5204'],
      ['FIXED', 'اشتراكات', '5204']
    ];

    for (const prop of properties) {
      const pid = prop.id;
      const header = db.prepare("SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = '5000'").get(pid) as
        | { id: number }
        | undefined;
      for (const acc of NEW_ACCOUNTS) {
        db.prepare(
          `INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, parent_id, is_postable, system_role)
           SELECT ?, ?, ?, ?, 'EXPENSE', ?, 1, ?
           WHERE NOT EXISTS (SELECT 1 FROM chart_of_accounts WHERE property_id = ? AND code = ?)`
        ).run(pid, acc.code, acc.nameAr, acc.nameEn, header?.id ?? null, acc.role, pid, acc.code);
      }
      for (const [section, nameAr, glCode] of CATEGORIES) {
        const gl = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ? AND is_active = 1').get(pid, glCode) as
          | { id: number }
          | undefined;
        if (!gl) continue; // account missing on a non-standard DB — category stays unseeded rather than pointing nowhere
        db.prepare(
          `INSERT OR IGNORE INTO expense_categories (property_id, section, name_ar, gl_account_id)
           VALUES (?, ?, ?, ?)`
        ).run(pid, section, nameAr, gl.id);
      }
    }

    // ---- Permissions (existing DBs; seed.ts covers fresh DBs) ----
    const NEW_PERMS: Array<[string, string, string, string]> = [
      ['expenses.view', 'expenses', 'عرض المصروفات', 'View Expenses'],
      ['expenses.record', 'expenses', 'تسجيل مصروف', 'Record Expense'],
      ['expenses.manage', 'expenses', 'إدارة فئات وقوالب المصروفات', 'Manage Expense Categories & Templates']
    ];
    const permIds: Record<string, number> = {};
    for (const [code, module, nameAr, nameEn] of NEW_PERMS) {
      const existing = db.prepare('SELECT id FROM permissions WHERE code = ?').get(code) as { id: number } | undefined;
      if (existing) {
        permIds[code] = existing.id;
        continue;
      }
      const res = db.prepare('INSERT INTO permissions (code, module, name_ar, name_en) VALUES (?, ?, ?, ?)').run(code, module, nameAr, nameEn);
      permIds[code] = Number(res.lastInsertRowid);
    }
    const GRANTS: Record<string, string[]> = {
      RECEPTIONIST: ['expenses.view', 'expenses.record'],
      FRONT_DESK_MANAGER: ['expenses.view', 'expenses.record'],
      ACCOUNTING_MANAGER: ['expenses.view', 'expenses.record', 'expenses.manage'],
      TREASURER: ['expenses.view', 'expenses.record'],
      RESTAURANT_MANAGER: ['expenses.view', 'expenses.record']
    };
    for (const [roleCode, codes] of Object.entries(GRANTS)) {
      const role = db.prepare('SELECT id FROM roles WHERE code = ?').get(roleCode) as { id: number } | undefined;
      if (!role) continue;
      for (const code of codes) {
        if (permIds[code]) {
          db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)').run(role.id, permIds[code]);
        }
      }
    }
    // Manager / admin hold every permission (migration 012 pattern).
    for (const roleCode of ['HOTEL_MANAGER', 'SYSTEM_ADMIN']) {
      const role = db.prepare('SELECT id FROM roles WHERE code = ?').get(roleCode) as { id: number } | undefined;
      if (!role) continue;
      db.prepare(
        `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
         SELECT ?, id FROM permissions`
      ).run(role.id);
    }

    // Approval of a سند صرف is manager/admin only (was
    // ACCOUNTING_MANAGER in the seed rule).
    db.prepare(
      `UPDATE approval_rules SET approver_role_code = 'HOTEL_MANAGER'
       WHERE operation_type = 'EXPENSE_PAYMENT' AND approver_role_code = 'ACCOUNTING_MANAGER'`
    ).run();
  }
};
