import type { Migration } from '../connection.ts';

/**
 * Migration 044 — HR month close (إغلاق الشهر) — GAP item 2
 * (الحضور والرواتب الجماعية).
 *
 * The payroll run already ends at PAID, but nothing ever LOCKED the
 * month: a correction, a recompute or a second run could still rewrite
 * history after the money was paid. This table is the lock.
 *
 * `hr_month_closes` — one row per (property, period_month), status
 * CLOSED or REOPENED (reopen keeps the row + reason, so the close is
 * never silently erased from history):
 *   - run_id / gross_total / net_total / employee_count: the PAID run
 *     the close is based on (the single source of truth for the month).
 *   - trial_balance_debit / trial_balance_credit: the trial-balance
 *     totals at close time — the close is only allowed while the
 *     trial balance is balanced, and the numbers are frozen here so
 *     the close can be audited later without recomputing.
 *   - snapshot_json: the full month review at close time (GL balances
 *     2302/1207/1203, attendance counts, blocker list = empty).
 *   - closed_by / closed_at, reopened_by / reopened_at / reopen_reason.
 *
 * Enforcement lives in the services, not in a trigger (same pattern
 * as the rest of the HR track): createRun / recomputeRun /
 * reopenRejectedRun / correctAttendance / executeLeaveApproval all
 * call assertMonthOpen() and refuse a CLOSED month with 409
 * MONTH_CLOSED. A closed month can only change via reopenMonth
 * (manager, reason required, audited).
 */
export const migration044: Migration = {
  id: '044',
  name: 'hr_month_close',
  up: (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS hr_month_closes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        period_month TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('CLOSED', 'REOPENED')),
        run_id INTEGER REFERENCES payroll_runs(id),
        gross_total REAL NOT NULL DEFAULT 0,
        net_total REAL NOT NULL DEFAULT 0,
        employee_count INTEGER NOT NULL DEFAULT 0,
        trial_balance_debit REAL NOT NULL DEFAULT 0,
        trial_balance_credit REAL NOT NULL DEFAULT 0,
        snapshot_json TEXT NOT NULL DEFAULT '{}',
        closed_by INTEGER REFERENCES users(id),
        closed_at TEXT,
        reopened_by INTEGER REFERENCES users(id),
        reopened_at TEXT,
        reopen_reason TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, period_month)
      );
      CREATE INDEX IF NOT EXISTS idx_hr_month_close_prop_month
        ON hr_month_closes(property_id, period_month);
    `);
  }
};
