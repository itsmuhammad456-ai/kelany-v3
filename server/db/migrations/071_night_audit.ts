import type { Migration } from '../connection.ts';

/**
 * Migration 071 — night audit / day close (إقفال اليوم الليلي).
 *
 * - night_audits: one row per property per business date. Closing a
 *   day freezes a full review snapshot (revenue, dues, pending,
 *   cash per container, arrivals/departures/no-shows, occupancy,
 *   checklist + manager sign-off) and LOCKS the day: backdated money
 *   edits are refused (dayLockService.assertDayOpen) and corrections
 *   go through reversal only. Reopen is manager-only with a reason
 *   and keeps the row as REOPENED — a close is never silently erased.
 * - Permissions night_audit.view / night_audit.close. View goes to
 *   front-desk manager + accounting roles; close goes to
 *   HOTEL_MANAGER / SYSTEM_ADMIN only (all-permissions pattern) and
 *   can be delegated later from the roles screen.
 *
 * Idempotent. No money moves in this migration, ever.
 */
export const migration071: Migration = {
  id: '071',
  name: 'night_audit',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS night_audits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        audit_date TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'CLOSED' CHECK (status IN ('CLOSED', 'REOPENED')),
        revenue_total REAL NOT NULL DEFAULT 0,
        collected_total REAL NOT NULL DEFAULT 0,
        pending_total REAL NOT NULL DEFAULT 0,
        dues_total REAL NOT NULL DEFAULT 0,
        occupancy_pct REAL NOT NULL DEFAULT 0,
        snapshot_json TEXT NOT NULL DEFAULT '{}',
        checklist_json TEXT NOT NULL DEFAULT '{}',
        override_reason TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        closed_by INTEGER REFERENCES users(id),
        closed_at TEXT,
        reopened_by INTEGER REFERENCES users(id),
        reopened_at TEXT,
        reopen_reason TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, audit_date)
      );
      CREATE INDEX IF NOT EXISTS idx_night_audits_prop_date
        ON night_audits(property_id, audit_date DESC);
    `);

    const NEW_PERMS: Array<[string, string, string, string]> = [
      ['night_audit.view', 'night_audit', 'عرض إقفال اليوم الليلي', 'View Night Audit'],
      ['night_audit.close', 'night_audit', 'إقفال اليوم وإعادة فتحه', 'Close / Reopen Business Day']
    ];
    const permIds: Record<string, number> = {};
    for (const [code, module, nameAr, nameEn] of NEW_PERMS) {
      const existing = db.prepare('SELECT id FROM permissions WHERE code = ?').get(code) as { id: number } | undefined;
      if (existing) {
        permIds[code] = existing.id;
        continue;
      }
      const res = db
        .prepare('INSERT INTO permissions (code, module, name_ar, name_en) VALUES (?, ?, ?, ?)')
        .run(code, module, nameAr, nameEn);
      permIds[code] = Number(res.lastInsertRowid);
    }
    const GRANTS: Record<string, string[]> = {
      FRONT_DESK_MANAGER: ['night_audit.view'],
      ACCOUNTING_MANAGER: ['night_audit.view'],
      ACCOUNTANT: ['night_audit.view'],
      TREASURER: ['night_audit.view']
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
    // Manager / admin hold every permission (migration 012 pattern) —
    // this is what grants night_audit.close by default.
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
