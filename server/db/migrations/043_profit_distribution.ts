import type { DatabaseSync } from 'node:sqlite';
import type { Migration } from '../connection.ts';
import { DEFAULT_ROUTING } from '../../services/notificationRouting.ts';

/**
 * Migration 043 — professional profit distribution (البند 21).
 *
 * Design: ~/workspace/profit-distribution/DESIGN.md
 *
 * - GL account `2305` "أرباح مستحقة للشركاء" (LIABILITY, role
 *   PARTNER_PAYABLE): ONE control account for all partners; partners
 *   are told apart by partyType='PARTNER' + partyId on each journal
 *   line (same pattern as 1201 guests / 2302 salaries / 2304 guest
 *   credit). 2301 deposits, 2302 salaries, 2303 accrued, 2304 guest
 *   credit — 2305 is free.
 * - `partners`: share percentages managed from Settings (a table, not
 *   KV — shares have history, audit and a link to distributions).
 *   Active shares must sum to exactly 100.00 when a distribution is
 *   created (enforced in the service, not at partner save — otherwise
 *   the first partner could never be added).
 * - `partner_share_history`: every share change is a row (no silent
 *   edit of a share a distribution was already computed from).
 * - `profit_distributions` (PD-YYYY-NNNN) + `profit_distribution_lines`
 *   (share + amount snapshot per partner).
 * - `partner_withdrawals` (PW-YYYY-NNNN) +
 *   `partner_withdrawal_allocations` (FIFO allocation of a withdrawal
 *   onto distribution lines, so the per-distribution
 *   distributed/withdrawn/remaining report stays exact).
 * - Approval rules PROFIT_DISTRIBUTION + PARTNER_WITHDRAWAL: one
 *   level, approver HOTEL_MANAGER, SoD=1 (default rule would do the
 *   same — seeded explicitly so they show in Settings).
 * - Permission `profit_distribution.manage` (backfilled for
 *   SYSTEM_ADMIN / HOTEL_MANAGER / ACCOUNTING_MANAGER / ACCOUNTANT).
 * - Notification routing rows for the four new types.
 */
export const migration043: Migration = {
  id: '043',
  name: 'profit_distribution',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS partners (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        name_ar TEXT NOT NULL,
        name_en TEXT NOT NULL DEFAULT '',
        share_percent REAL NOT NULL CHECK (share_percent > 0 AND share_percent <= 100),
        linked_user_id INTEGER REFERENCES users(id),
        is_active INTEGER NOT NULL DEFAULT 1,
        created_by INTEGER NOT NULL REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_partners_property ON partners(property_id, is_active);

      CREATE TABLE IF NOT EXISTS partner_share_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        partner_id INTEGER NOT NULL REFERENCES partners(id),
        old_share_percent REAL,
        new_share_percent REAL NOT NULL,
        changed_by INTEGER NOT NULL REFERENCES users(id),
        reason TEXT NOT NULL DEFAULT '',
        changed_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_psh_partner ON partner_share_history(property_id, partner_id);

      CREATE TABLE IF NOT EXISTS profit_distributions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        distribution_number TEXT NOT NULL UNIQUE,
        fiscal_period_id INTEGER NOT NULL REFERENCES fiscal_periods(id),
        period_start TEXT NOT NULL,
        period_end TEXT NOT NULL,
        total_profit REAL NOT NULL,
        total_distributed REAL NOT NULL,
        status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'REVERSED')),
        approval_request_id INTEGER REFERENCES approval_requests(id),
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        rejection_reason TEXT NOT NULL DEFAULT '',
        reversal_journal_entry_id INTEGER REFERENCES journal_entries(id),
        reversal_reason TEXT NOT NULL DEFAULT '',
        created_by INTEGER NOT NULL REFERENCES users(id),
        approved_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        approved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pd_period ON profit_distributions(property_id, fiscal_period_id, status);
      CREATE INDEX IF NOT EXISTS idx_pd_number ON profit_distributions(property_id, distribution_number);

      CREATE TABLE IF NOT EXISTS profit_distribution_lines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        distribution_id INTEGER NOT NULL REFERENCES profit_distributions(id),
        partner_id INTEGER NOT NULL REFERENCES partners(id),
        share_percent REAL NOT NULL,
        amount REAL NOT NULL CHECK (amount >= 0),
        notes TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_pdl_dist ON profit_distribution_lines(distribution_id);

      CREATE TABLE IF NOT EXISTS partner_withdrawals (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        withdrawal_number TEXT NOT NULL UNIQUE,
        partner_id INTEGER NOT NULL REFERENCES partners(id),
        amount REAL NOT NULL CHECK (amount > 0),
        currency TEXT NOT NULL DEFAULT 'EGP',
        container_id INTEGER NOT NULL REFERENCES cash_containers(id),
        status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL' CHECK (status IN ('PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'REVERSED')),
        approval_request_id INTEGER REFERENCES approval_requests(id),
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        rejection_reason TEXT NOT NULL DEFAULT '',
        reversal_journal_entry_id INTEGER REFERENCES journal_entries(id),
        reversal_reason TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        created_by INTEGER NOT NULL REFERENCES users(id),
        approved_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        approved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pw_partner ON partner_withdrawals(property_id, partner_id, status);

      CREATE TABLE IF NOT EXISTS partner_withdrawal_allocations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        withdrawal_id INTEGER NOT NULL REFERENCES partner_withdrawals(id),
        distribution_line_id INTEGER NOT NULL REFERENCES profit_distribution_lines(id),
        amount REAL NOT NULL CHECK (amount > 0)
      );
      CREATE INDEX IF NOT EXISTS idx_pwa_withdrawal ON partner_withdrawal_allocations(withdrawal_id);
      CREATE INDEX IF NOT EXISTS idx_pwa_line ON partner_withdrawal_allocations(distribution_line_id);
    `);

    // GL account 2305 (migration 041 pattern): on a fresh DB the
    // properties do not exist yet when migrations run, so the seed
    // inserts it; on an existing DB this loop backfills it.
    const props = db.prepare('SELECT id FROM properties ORDER BY id ASC').all() as Array<{ id: number }>;
    for (const prop of props) {
      const pid = prop.id;
      const headerId = (
        db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(pid, '2000') as
          | { id: number }
          | undefined
      )?.id ?? null;
      const exists = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(pid, '2305');
      if (!exists) {
        db.prepare(
          `INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, parent_id, is_postable, system_role)
           VALUES (?, '2305', 'أرباح مستحقة للشركاء', 'Partner Profit Distributions Payable', 'LIABILITY', ?, 1, 'PARTNER_PAYABLE')`
        ).run(pid, headerId);
      }
    }

    // Approval rules (migration 042 pattern): UPDATE the seeded
    // default is impossible — these are NEW operation types, so
    // INSERT ... WHERE NOT EXISTS per property.
    for (const op of ['PROFIT_DISTRIBUTION', 'PARTNER_WITHDRAWAL']) {
      db.prepare(
        `INSERT INTO approval_rules
           (property_id, operation_type, min_amount, max_amount,
            required_levels, approver_role_code, second_approver_role_code, require_sod)
         SELECT p.id, ?, 0, NULL, 1, 'HOTEL_MANAGER', NULL, 1
         FROM properties p
         WHERE NOT EXISTS (
           SELECT 1 FROM approval_rules r
           WHERE r.property_id = p.id AND r.operation_type = ?
         )`
      ).run(op, op);
    }

    // Permission (migration 012 backfill pattern): the permission row
    // itself, then grants for the roles that manage distributions.
    // SYSTEM_ADMIN + HOTEL_MANAGER hold every permission by seed map;
    // the explicit grants below cover existing DBs where the seed
    // never re-runs.
    db.prepare(
      `INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en)
       VALUES ('profit_distribution.manage', 'accounting', 'إدارة توزيع الأرباح والشركاء', 'Manage Profit Distribution & Partners')`
    ).run();
    for (const roleCode of ['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'ACCOUNTING_MANAGER', 'ACCOUNTANT']) {
      db.prepare(
        `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
         SELECT r.id, p.id FROM roles r, permissions p
         WHERE r.code = ? AND p.code = 'profit_distribution.manage'`
      ).run(roleCode);
    }

    // Notification routing rows for the four new types (migration 042
    // pattern): INSERT OR IGNORE so a re-run is safe; on a fresh DB
    // properties do not exist yet, so the settings UI falls back to
    // DEFAULT_ROUTING (built from NOTIFICATION_TYPES) there.
    const insRule = db.prepare(
      `INSERT OR IGNORE INTO notification_routing_rules (property_id, type, target_role_code, channel)
       SELECT p.id, ?, ?, ? FROM properties p`
    );
    const newTypes = new Set([
      'PROFIT_DISTRIBUTION_AWAITING_APPROVAL',
      'PROFIT_DISTRIBUTION_DECIDED',
      'PARTNER_WITHDRAWAL_AWAITING_APPROVAL',
      'PARTNER_WITHDRAWAL_DECIDED'
    ]);
    for (const rule of DEFAULT_ROUTING) {
      if (newTypes.has(rule.type)) {
        insRule.run(rule.type, rule.roleCode, rule.channel);
      }
    }

    // Monthly fiscal periods (design §11): the seed only creates the
    // annual FY row, which must stay OPEN as a reporting frame — a
    // distribution needs a CLOSED monthly period, and closing FY
    // would block every 2026 journal. Seed Jan–Dec of the current
    // year as OPEN rows (INSERT OR IGNORE on the
    // property/start/end unique key, so a re-run or an existing
    // monthly row is safe). Future years' months are created the
    // same way by the next migration that needs them.
    const year = new Date().getFullYear();
    const insPeriod = db.prepare(
      `INSERT OR IGNORE INTO fiscal_periods (property_id, period_name, start_date, end_date, status)
       VALUES (?, ?, ?, ?, 'OPEN')`
    );
    const allProps = db.prepare('SELECT id FROM properties').all() as Array<{ id: number }>;
    for (const prop of allProps) {
      for (let m = 1; m <= 12; m++) {
        const mm = String(m).padStart(2, '0');
        const lastDay = new Date(year, m, 0).getDate();
        insPeriod.run(prop.id, `${year}-${mm}`, `${year}-${mm}-01`, `${year}-${mm}-${String(lastDay).padStart(2, '0')}`);
      }
    }
  }
};
