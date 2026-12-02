import type { Migration } from '../connection.ts';

/**
 * Migration 033 — Front-desk shifts (digital envelopes).
 *
 * - fd_shifts: one row per front-desk shift (the digital envelope's
 *   header). One OPEN shift per property at a time; a shift holds the
 *   FD cash box (CB-FD), the drawer count at open/close, the
 *   expected-vs-counted math (stored at close), the per-method
 *   breakdown JSON, ledger notes, and the receive outcome.
 * - fd_shift_operations: the frozen snapshot of the shift's pending
 *   operations at close (payments + expenses in the shift window).
 *   Each row tracks its own approval outcome, ledger matching, and
 *   decision note — the envelope receives by reusing
 *   decideApprovalRequest per operation, never by copying it.
 * - payments.proof_photo_path: the WhatsApp-pasted transfer
 *   screenshot for electronic payments (local disk under
 *   data/uploads/payment-proofs/ for now — same pattern as
 *   expenses.receipt_path; the Supabase Storage move is a later
 *   migration, the path field is the seam that moves).
 * - COA 5912 'عجز جرد الخزينة' / Cash Count Shortage (EXPENSE,
 *   role CASH_COUNT_SHORTAGE): the shortage side of the variance
 *   journal. The overage side already exists (4911 CASH_COUNT_GAIN,
 *   migration 032). Seed.ts carries the same row for fresh DBs.
 * - Permissions shifts.view / shifts.open / shifts.receive + role
 *   grants (existing DBs; seed.ts covers fresh DBs). Manager/admin
 *   hold every permission (migration 012 pattern).
 *
 * Idempotent: tables/indexes use IF NOT EXISTS, the column is added
 * only when missing, the COA account and permissions are inserted
 * only when absent, grants use INSERT OR IGNORE. Safe to re-run.
 * No money moves in this migration, ever.
 */
export const migration033: Migration = {
  id: '033',
  name: 'fd_shifts',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS fd_shifts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        shift_number TEXT NOT NULL,
        shift_name TEXT NOT NULL CHECK (shift_name IN ('MORNING', 'EVENING', 'NIGHT')),
        shift_date TEXT NOT NULL,
        cash_box_id INTEGER NOT NULL REFERENCES cash_boxes(id),
        status TEXT NOT NULL DEFAULT 'OPEN'
          CHECK (status IN ('OPEN', 'CLOSED', 'RECEIVED', 'PARTIALLY_RECEIVED', 'RECEIVED_WITH_SHORTAGE', 'RECEIVED_WITH_OVERAGE')),
        opened_by INTEGER NOT NULL REFERENCES users(id),
        opened_at TEXT NOT NULL DEFAULT (datetime('now')),
        opening_cash_counted REAL NOT NULL DEFAULT 0,
        opening_cash_system REAL NOT NULL DEFAULT 0,
        closed_by INTEGER REFERENCES users(id),
        closed_at TEXT,
        counted_cash REAL,
        expected_cash REAL,
        variance REAL,
        variance_reason TEXT NOT NULL DEFAULT '',
        variance_journal_entry_id INTEGER REFERENCES journal_entries(id),
        method_breakdown_json TEXT NOT NULL DEFAULT '',
        ledger_notes TEXT NOT NULL DEFAULT '',
        ledger_unmatched_count INTEGER NOT NULL DEFAULT 0,
        drawer_float REAL NOT NULL DEFAULT 0,
        transfer_journal_ids_json TEXT NOT NULL DEFAULT '[]',
        received_by INTEGER REFERENCES users(id),
        received_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, shift_number)
      )
    `);
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_fd_shifts_prop_status ON fd_shifts(property_id, status, opened_at)`
    );

    db.exec(`
      CREATE TABLE IF NOT EXISTS fd_shift_operations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        shift_id INTEGER NOT NULL REFERENCES fd_shifts(id),
        operation_type TEXT NOT NULL CHECK (operation_type IN ('PAYMENT', 'EXPENSE')),
        entity_type TEXT NOT NULL,
        entity_id INTEGER NOT NULL,
        approval_request_id INTEGER REFERENCES approval_requests(id),
        payment_number TEXT NOT NULL DEFAULT '',
        payment_method TEXT NOT NULL DEFAULT '',
        container_id INTEGER REFERENCES cash_containers(id),
        direction TEXT NOT NULL DEFAULT 'INBOUND' CHECK (direction IN ('INBOUND', 'OUTBOUND', 'REFUND')),
        amount REAL NOT NULL DEFAULT 0,
        currency TEXT NOT NULL DEFAULT 'EGP',
        recorded_by INTEGER REFERENCES users(id),
        recorded_at TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'PENDING'
          CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'SKIPPED', 'FAILED')),
        decision_note TEXT NOT NULL DEFAULT '',
        ledger_matched INTEGER NOT NULL DEFAULT 0,
        matched_by INTEGER REFERENCES users(id),
        matched_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    db.exec(
      `CREATE INDEX IF NOT EXISTS idx_fd_shift_ops_shift ON fd_shift_operations(shift_id, id)`
    );

    const payCols = db.prepare('PRAGMA table_info(payments)').all() as Array<{ name: string }>;
    if (!payCols.some((c) => c.name === 'proof_photo_path')) {
      db.exec('ALTER TABLE payments ADD COLUMN proof_photo_path TEXT');
    }

    // COA 5912 — cash-count shortage expense (the variance JE's
    // debit side when counted < expected). Overage already exists
    // as 4911 CASH_COUNT_GAIN (migration 032).
    const props = db.prepare('SELECT id FROM properties ORDER BY id ASC').all() as Array<{ id: number }>;
    for (const prop of props) {
      const pid = prop.id;
      const exists = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(pid, '5912');
      if (!exists) {
        const header = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(pid, '5000') as
          | { id: number }
          | undefined;
        db.prepare(
          `INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, parent_id, is_postable, system_role)
           VALUES (?, '5912', 'عجز جرد الخزينة', 'Cash Count Shortage', 'EXPENSE', ?, 1, 'CASH_COUNT_SHORTAGE')`
        ).run(pid, header?.id ?? null);
      }
    }

    // ---- Permissions (existing DBs; seed.ts covers fresh DBs) ----
    const NEW_PERMS: Array<[string, string, string, string]> = [
      ['shifts.view', 'shifts', 'عرض الورديات والظروف الرقمية', 'View Shifts & Envelopes'],
      ['shifts.open', 'shifts', 'فتح وإغلاق الوردية', 'Open & Close Shifts'],
      ['shifts.receive', 'shifts', 'استلام الوردية والدرج', 'Receive Shifts & Drawer']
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
    // FRONT_DESK_MANAGER holds shifts.receive per the plan — but note
    // the per-operation approval rules still apply inside a bulk
    // receive (PAYMENT_RECEIPT approver is HOTEL_MANAGER), so a front
    // desk manager's receive of payment operations records per-op
    // ROLE_NOT_AUTHORIZED skips; HOTEL_MANAGER / SYSTEM_ADMIN receive
    // is the fully working path.
    const GRANTS: Record<string, string[]> = {
      RECEPTIONIST: ['shifts.view', 'shifts.open'],
      FRONT_DESK_MANAGER: ['shifts.view', 'shifts.open', 'shifts.receive'],
      ACCOUNTING_MANAGER: ['shifts.view'],
      ACCOUNTANT: ['shifts.view'],
      TREASURER: ['shifts.view']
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
  }
};
