import type { Migration } from '../connection.ts';

/**
 * Migration 060 — earned-days advance cap + optional late deduction.
 * Muhammad 2026-12-22: an advance is a draw on salary already earned
 * by attendance (3000 ÷ 30 × 15 attended days = 1500 max), exceeding
 * it needs an explicit permission + recorded reason; month-end pays
 * only the remainder after advances/absence/late/buffet. Late
 * deduction is the manager's choice: a global policy switch plus a
 * per-payslip waiver with reason (recorded late minutes never change).
 */
export const migration060: Migration = {
  id: '060',
  name: 'advance_earned_cap_late_waiver',
  up: (db) => {
    const addColumn = (table: string, column: string, ddl: string) => {
      const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as
        | { name: string }
        | undefined;
      if (!exists) return;
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    };
    addColumn('employee_advances', 'earned_period_month', "earned_period_month TEXT NOT NULL DEFAULT ''");
    addColumn('employee_advances', 'earned_days_at_request', 'earned_days_at_request REAL NOT NULL DEFAULT 0');
    addColumn('employee_advances', 'earned_cap_amount', 'earned_cap_amount REAL NOT NULL DEFAULT 0');
    addColumn('employee_advances', 'taken_before_amount', 'taken_before_amount REAL NOT NULL DEFAULT 0');
    addColumn('employee_advances', 'cap_override', 'cap_override INTEGER NOT NULL DEFAULT 0');
    addColumn('employee_advances', 'cap_override_reason', "cap_override_reason TEXT NOT NULL DEFAULT ''");
    addColumn('payroll_entries', 'advance_allocations_json', "advance_allocations_json TEXT NOT NULL DEFAULT '[]'");
    addColumn('payroll_entries', 'early_departure_deduction', 'early_departure_deduction REAL NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'late_waived', 'late_waived INTEGER NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'late_waiver_reason', "late_waiver_reason TEXT NOT NULL DEFAULT ''");
    addColumn('payroll_entries', 'late_waived_by', 'late_waived_by INTEGER');
    addColumn('payroll_entries', 'late_waived_at', 'late_waived_at TEXT');
    db.prepare(
      `INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en)
       VALUES ('hr.advances.exceed_cap', 'hr', 'تجاوز حد السلفة المستحقة', 'Exceed Earned Advance Cap')`
    ).run();
    const grant = db.prepare(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
       SELECT r.id, p.id FROM roles r, permissions p WHERE r.code = ? AND p.code = 'hr.advances.exceed_cap'`
    );
    grant.run('SYSTEM_ADMIN');
    grant.run('HOTEL_MANAGER');
  }
};
