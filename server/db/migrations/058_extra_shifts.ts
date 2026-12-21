import type { Migration } from '../connection.ts';

/**
 * Migration 058 — shift coverage (الوردية الإضافية).
 * extra_shifts: an employee covering another shift template on a day
 * (auto-detected from punches or manually assigned by a manager).
 * Status PENDING until a manager approves — only APPROVED rows enter
 * payroll, as their own payslip line. Coverage never erases the
 * covered-for employee's absence (that stays in attendance).
 * payroll_entries: extra-shift count/amount + night-differential
 * hours/amount frozen into each payslip line.
 */
export const migration058: Migration = {
  id: '058',
  name: 'extra_shifts',
  up: (db) => {
    const addColumn = (table: string, column: string, ddl: string) => {
      const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as
        | { name: string }
        | undefined;
      if (!exists) return;
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    };
    addColumn('payroll_entries', 'extra_shifts_count', 'extra_shifts_count INTEGER NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'extra_shifts_amount', 'extra_shifts_amount REAL NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'night_hours', 'night_hours REAL NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'night_differential_amount', 'night_differential_amount REAL NOT NULL DEFAULT 0');
    db.exec(`
      CREATE TABLE IF NOT EXISTS extra_shifts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        covered_for_employee_id INTEGER REFERENCES employees(id),
        work_date TEXT NOT NULL,
        shift_code TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'MANUAL',
        status TEXT NOT NULL DEFAULT 'PENDING',
        hours REAL NOT NULL DEFAULT 0,
        pay_mode TEXT NOT NULL DEFAULT 'multiplier',
        pay_multiplier REAL NOT NULL DEFAULT 1,
        pay_amount REAL NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        decided_by INTEGER REFERENCES users(id),
        decided_at TEXT,
        decision_reason TEXT NOT NULL DEFAULT '',
        created_by INTEGER REFERENCES users(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, employee_id, work_date, shift_code)
      );
      CREATE INDEX IF NOT EXISTS idx_extra_shifts_month
        ON extra_shifts(property_id, work_date, status);
      CREATE INDEX IF NOT EXISTS idx_extra_shifts_emp
        ON extra_shifts(property_id, employee_id, work_date);
    `);
  }
};
