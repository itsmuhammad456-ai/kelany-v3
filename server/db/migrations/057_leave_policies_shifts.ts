import type { Migration } from '../connection.ts';

/**
 * Migration 057 — per-employee leave policies + shift types.
 * employees: leave_policy (WEEKLY|MONTHLY_DAYS|NONE), weekly rest
 * config, monthly leave allowance. employee_schedule_history keeps
 * shift/policy changes with effective dates so past payroll months
 * recompute with the schedule that was in force then.
 * payroll_entries: breakdown columns (rest/leave days, policy,
 * shift, worked hours) frozen into each payslip line.
 */
export const migration057: Migration = {
  id: '057',
  name: 'leave_policies_shifts',
  up: (db) => {
    const addColumn = (table: string, column: string, ddl: string) => {
      const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as
        | { name: string }
        | undefined;
      if (!exists) return;
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    };
    addColumn('employees', 'leave_policy', "leave_policy TEXT NOT NULL DEFAULT 'WEEKLY'");
    addColumn('employees', 'leave_weekly_rest_days', 'leave_weekly_rest_days INTEGER NOT NULL DEFAULT 1');
    addColumn('employees', 'leave_rest_weekday', 'leave_rest_weekday INTEGER NOT NULL DEFAULT 5');
    addColumn('employees', 'leave_rest_rotating', 'leave_rest_rotating INTEGER NOT NULL DEFAULT 0');
    addColumn('employees', 'leave_monthly_days', 'leave_monthly_days INTEGER NOT NULL DEFAULT 4');
    addColumn('payroll_entries', 'rest_days', 'rest_days REAL NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'paid_leave_days', 'paid_leave_days REAL NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'leave_policy', "leave_policy TEXT NOT NULL DEFAULT ''");
    addColumn('payroll_entries', 'shift_name', "shift_name TEXT NOT NULL DEFAULT ''");
    addColumn('payroll_entries', 'worked_hours', 'worked_hours REAL NOT NULL DEFAULT 0');
    db.exec(`
      CREATE TABLE IF NOT EXISTS employee_schedule_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        shift_name TEXT NOT NULL DEFAULT 'MORNING',
        leave_policy TEXT NOT NULL DEFAULT 'WEEKLY',
        leave_weekly_rest_days INTEGER NOT NULL DEFAULT 1,
        leave_rest_weekday INTEGER NOT NULL DEFAULT 5,
        leave_rest_rotating INTEGER NOT NULL DEFAULT 0,
        leave_monthly_days INTEGER NOT NULL DEFAULT 4,
        effective_from TEXT NOT NULL,
        changed_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_schedhist_emp
        ON employee_schedule_history(property_id, employee_id, effective_from);
    `);
  }
};
