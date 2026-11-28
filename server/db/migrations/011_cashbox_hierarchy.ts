import type { Migration } from '../connection.ts';

/**
 * Migration 011 — Cashbox hierarchy: sub-boxes, departments, wallets.
 *
 * Model (no table rebuild — cash_boxes is referenced by payments,
 * cash_box_transactions and approval_requests, and migrations run inside
 * a transaction where PRAGMA foreign_keys=OFF is a no-op, so the CHECK
 * constraint on box_type is NEVER touched):
 * - cash_boxes.parent_box_id: a sub-box points at its parent. Max 2
 *   levels: a parent must itself be a root (parent_box_id IS NULL).
 * - cash_boxes.department: owning department code (FRONT_DESK, FB,
 *   LAUNDRY, ROOMS, TOURS, ADMIN). A sub-box must have one.
 * - cash_boxes.provider / account_ref: wallet / bank account details.
 * - cash_boxes.is_shared: 1 when one wallet serves several departments.
 * - cash_box_departments: the many-to-many link for shared wallets
 *   (one row per department, is_default marks the department that owns
 *   the wallet in summed totals — see financeRoutes totals).
 *
 * WALLETS ARE NOT A box_type: there is no 'WALLET' value in the
 * box_type CHECK ('CASH','BANK','POS_SETTLEMENT'). A wallet is a
 * cash_boxes row with box_type='BANK' and provider set (INSTAPAY,
 * VODAFONE_CASH, ORANGE_CASH, ...). The UI/backend compute
 * kind = provider ? 'WALLET' : box_type. Never claim box_type WALLET
 * exists — it does not.
 *
 * Seed (only when a property row already exists — on a fresh DB the
 * property does not exist yet when migrations run, and seed.ts creates
 * the same rows after migrations; every insert is NOT EXISTS-guarded
 * so re-running is safe):
 * - COA 1103 خزينة البوفيه, 1104 خزينة اللاندري, 1111 محفظة إنستا باي,
 *   1112 محفظة فودافون كاش.
 * - CB-FB خزينة البوفيه (child of CB-MAIN, FB, 5,000),
 *   CB-LAUNDRY خزينة اللاندري (child of CB-MAIN, LAUNDRY, 3,000),
 *   CB-INSTAPAY محفظة إنستا باي (BANK + INSTAPAY, shared, 20,000,
 *   linked to FB + FRONT_DESK, default FRONT_DESK),
 *   CB-VODACASH محفظة فودافون كاش (BANK + VODAFONE_CASH, 10,000,
 *   FRONT_DESK).
 * - One balanced opening journal entry (JE-OPEN-011): debit the four
 *   new GL accounts 38,000 total, credit CAPITAL 3101.
 * Existing boxes get a department backfill (CB-MAIN/ADMIN,
 * CB-FD/FRONT_DESK, CB-BANK/ADMIN, CB-POS/FRONT_DESK) so per-department
 * totals sum to the grand total.
 */
export const migration011: Migration = {
  id: '011',
  name: 'cashbox_hierarchy',
  up: (db) => {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(cash_boxes)').all() as Array<{ name: string }>).map((c) => c.name)
    );
    if (!cols.has('parent_box_id')) {
      db.exec('ALTER TABLE cash_boxes ADD COLUMN parent_box_id INTEGER REFERENCES cash_boxes(id)');
    }
    if (!cols.has('department')) {
      db.exec("ALTER TABLE cash_boxes ADD COLUMN department TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.has('provider')) {
      db.exec("ALTER TABLE cash_boxes ADD COLUMN provider TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.has('account_ref')) {
      db.exec("ALTER TABLE cash_boxes ADD COLUMN account_ref TEXT NOT NULL DEFAULT ''");
    }
    if (!cols.has('is_shared')) {
      db.exec('ALTER TABLE cash_boxes ADD COLUMN is_shared INTEGER NOT NULL DEFAULT 0');
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS cash_box_departments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        cash_box_id INTEGER NOT NULL REFERENCES cash_boxes(id),
        department TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        UNIQUE(property_id, cash_box_id, department)
      );
      CREATE INDEX IF NOT EXISTS idx_cbd_box ON cash_box_departments(cash_box_id);
    `);

    const prop = db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number } | undefined;
    if (!prop) return; // fresh DB: seed.ts creates the same rows after migrations
    const pid = prop.id;

    // Backfill a department for the four original boxes (only where blank).
    const deptBackfill: Array<[string, string]> = [
      ['CB-MAIN', 'ADMIN'],
      ['CB-FD', 'FRONT_DESK'],
      ['CB-BANK', 'ADMIN'],
      ['CB-POS', 'FRONT_DESK']
    ];
    for (const [code, dept] of deptBackfill) {
      db.prepare("UPDATE cash_boxes SET department = ? WHERE property_id = ? AND code = ? AND (department IS NULL OR department = '')").run(
        dept, pid, code
      );
      const box = db.prepare('SELECT id FROM cash_boxes WHERE property_id = ? AND code = ?').get(pid, code) as { id: number } | undefined;
      if (box) {
        db.prepare(
          'INSERT OR IGNORE INTO cash_box_departments (property_id, cash_box_id, department, is_default) VALUES (?, ?, ?, 1)'
        ).run(pid, box.id, dept);
      }
    }

    // New GL accounts (insert only if the code is not present).
    const newAccounts: Array<[string, string, string]> = [
      ['1103', 'خزينة البوفيه', 'Buffet Cash Box'],
      ['1104', 'خزينة اللاندري', 'Laundry Cash Box'],
      ['1111', 'محفظة إنستا باي', 'InstaPay Wallet'],
      ['1112', 'محفظة فودافون كاش', 'Vodafone Cash Wallet']
    ];
    const assetsHeader = db.prepare("SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = '1000'").get(pid) as
      | { id: number }
      | undefined;
    for (const [code, nameAr, nameEn] of newAccounts) {
      db.prepare(
        `INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, parent_id, is_postable, system_role)
         SELECT ?, ?, ?, ?, 'ASSET', ?, 1, '' WHERE NOT EXISTS (SELECT 1 FROM chart_of_accounts WHERE property_id = ? AND code = ?)`
      ).run(pid, code, nameAr, nameEn, assetsHeader?.id ?? null, pid, code);
    }

    const accountId = (code: string): number | undefined => {
      const row = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(pid, code) as
        | { id: number }
        | undefined;
      return row?.id;
    };
    const mainBox = db.prepare('SELECT id, currency FROM cash_boxes WHERE property_id = ? AND code = ?').get(pid, 'CB-MAIN') as
      | { id: number; currency: string }
      | undefined;
    const currency = mainBox?.currency || 'EGP';

    // New cash boxes (NOT EXISTS-guarded on code).
    const newBoxes: Array<{
      code: string; nameAr: string; nameEn: string; type: string; acc: string;
      parentId: number | null; dept: string; provider: string; shared: number; open: number;
      links: Array<[string, number]>;
    }> = [
      { code: 'CB-FB', nameAr: 'خزينة البوفيه', nameEn: 'Buffet Cash Box', type: 'CASH', acc: '1103', parentId: mainBox?.id ?? null, dept: 'FB', provider: '', shared: 0, open: 5000, links: [['FB', 1]] },
      { code: 'CB-LAUNDRY', nameAr: 'خزينة اللاندري', nameEn: 'Laundry Cash Box', type: 'CASH', acc: '1104', parentId: mainBox?.id ?? null, dept: 'LAUNDRY', provider: '', shared: 0, open: 3000, links: [['LAUNDRY', 1]] },
      { code: 'CB-INSTAPAY', nameAr: 'محفظة إنستا باي', nameEn: 'InstaPay Wallet', type: 'BANK', acc: '1111', parentId: null, dept: 'FRONT_DESK', provider: 'INSTAPAY', shared: 1, open: 20000, links: [['FRONT_DESK', 1], ['FB', 0]] },
      { code: 'CB-VODACASH', nameAr: 'محفظة فودافون كاش', nameEn: 'Vodafone Cash Wallet', type: 'BANK', acc: '1112', parentId: null, dept: 'FRONT_DESK', provider: 'VODAFONE_CASH', shared: 0, open: 10000, links: [['FRONT_DESK', 1]] }
    ];
    for (const b of newBoxes) {
      const accId = accountId(b.acc);
      if (!accId) continue;
      db.prepare(
        `INSERT INTO cash_boxes (property_id, code, name_ar, name_en, box_type, currency, account_id, opening_balance, current_balance, parent_box_id, department, provider, account_ref, is_shared)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ? WHERE NOT EXISTS (SELECT 1 FROM cash_boxes WHERE property_id = ? AND code = ?)`
      ).run(pid, b.code, b.nameAr, b.nameEn, b.type, currency, accId, b.open, b.open, b.parentId, b.dept, b.provider, b.shared, pid, b.code);
      const box = db.prepare('SELECT id FROM cash_boxes WHERE property_id = ? AND code = ?').get(pid, b.code) as { id: number } | undefined;
      if (box) {
        for (const [dept, isDefault] of b.links) {
          db.prepare(
            'INSERT OR IGNORE INTO cash_box_departments (property_id, cash_box_id, department, is_default) VALUES (?, ?, ?, ?)'
          ).run(pid, box.id, dept, isDefault);
        }
      }
    }

    // Balanced opening journal entry for the four new boxes: debit the
    // four new GL accounts 38,000 total, credit CAPITAL 3101.
    const capitalId = db.prepare("SELECT id FROM chart_of_accounts WHERE property_id = ? AND system_role = 'CAPITAL'").get(pid) as
      | { id: number }
      | undefined;
    const jeExists = db.prepare("SELECT id FROM journal_entries WHERE property_id = ? AND entry_number = 'JE-OPEN-011'").get(pid);
    const allPresent = newBoxes.every(
      (b) => (db.prepare('SELECT id FROM cash_boxes WHERE property_id = ? AND code = ?').get(pid, b.code) as { id: number } | undefined)
    );
    if (!jeExists && capitalId && allPresent) {
      const year = new Date().getFullYear();
      const user = db.prepare('SELECT id FROM users WHERE property_id = ? ORDER BY id ASC LIMIT 1').get(pid) as { id: number } | undefined;
      const je = db.prepare(
        `INSERT INTO journal_entries (property_id, entry_number, entry_date, source_module, reference_number, description, status, total_debit, total_credit, created_by, approved_by)
         VALUES (?, 'JE-OPEN-011', ?, 'ACCOUNTING', 'OPENING-011', 'قيد الأرصدة الافتتاحية لخزائن البوفيه واللاندري والمحافظ', 'POSTED', 38000, 38000, ?, ?)`
      ).run(pid, `${year}-01-01`, user?.id ?? null, user?.id ?? null);
      const jeId = Number(je.lastInsertRowid);
      const lines: Array<[string, number]> = [['1103', 5000], ['1104', 3000], ['1111', 20000], ['1112', 10000]];
      for (const [code, amt] of lines) {
        const accId = accountId(code);
        if (accId) {
          db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, 0, ?)').run(
            jeId, accId, amt, `رصيد افتتاحي ${code}`
          );
        }
      }
      db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, 0, ?, ?)').run(
        jeId, capitalId.id, 38000, 'رأس المال الافتتاحي — خزائن ومحافظ جديدة'
      );
    }
  }
};
