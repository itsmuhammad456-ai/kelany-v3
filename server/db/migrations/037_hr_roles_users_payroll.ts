import type { Migration } from '../connection.ts';

/**
 * Migration 037 — Roles & Users + HR (Track: Roles & Users + HR).
 *
 * Tables: attendance_events, qr_tokens, employee_advances (+ recoveries),
 * payroll_runs, employee_salary_history, role_change_logs. Extends
 * employees + payroll_entries. GL account 1207 STAFF_ADVANCES. New
 * permissions (users/roles/hr.*) with seed grants, approval rules
 * SALARY_ADVANCE / PAYROLL_RUN / LEAVE_REQUEST, hr_* settings seeds.
 *
 * Idempotent (IF NOT EXISTS / INSERT OR IGNORE / guarded ALTERs).
 *
 * Notes / deliberate deviations from design-roles-hr.md:
 * - payroll_runs has NO plain UNIQUE(property_id, period_month):
 *   one OPEN run per month is enforced by the partial unique index
 *   idx_payrun_one_open (status NOT IN ('REVERSED','REJECTED')), so a
 *   reversed run frees the month for a corrected re-run.
 * - No housekeeping-points backfill: housekeeping_points_ledger.
 *   employee_id is NOT NULL, so NULL rows cannot exist; the
 *   housekeeping service already resolves an employee via
 *   employees.user_id at write time (auto-creating the row).
 */
export const migration037: Migration = {
  id: '037',
  name: 'hr_roles_users_payroll',
  up: (db) => {
    const addColumn = (table: string, column: string, ddl: string) => {
      const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(table) as
        | { name: string }
        | undefined;
      if (!exists) return;
      const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
      }
    };

    // ---- 1) employees — extend ----
    addColumn('employees', 'national_id', "national_id TEXT DEFAULT ''");
    addColumn('employees', 'allowances_json', "allowances_json TEXT NOT NULL DEFAULT '[]'");
    addColumn('employees', 'salary_effective_from', 'salary_effective_from TEXT DEFAULT NULL');
    addColumn(
      'employees',
      'employment_status',
      "employment_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (employment_status IN ('ACTIVE','ON_LEAVE','SUSPENDED','TERMINATED'))"
    );
    addColumn('employees', 'terminated_at', 'terminated_at TEXT DEFAULT NULL');
    addColumn('employees', 'qr_token_version', 'qr_token_version INTEGER NOT NULL DEFAULT 1');
    addColumn('employees', 'default_container_id', 'default_container_id INTEGER REFERENCES cash_containers(id)');
    db.exec(`CREATE INDEX IF NOT EXISTS idx_emp_user ON employees(property_id, user_id)`);
    db.exec(`CREATE INDEX IF NOT EXISTS idx_emp_active ON employees(property_id, employment_status, is_active)`);
    // One login <-> at most one employee (partial unique index).
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_emp_user_unique ON employees(user_id) WHERE user_id IS NOT NULL`);

    // ---- 2) attendance_events — append-only, device-agnostic ----
    db.exec(`
      CREATE TABLE IF NOT EXISTS attendance_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        event_at TEXT NOT NULL,
        received_at TEXT NOT NULL DEFAULT (datetime('now')),
        event_date TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type IN ('IN','OUT')),
        method TEXT NOT NULL CHECK (method IN ('QR','FINGERPRINT','MANUAL','KIOSK_PIN')),
        device_id TEXT NOT NULL DEFAULT '',
        device_label TEXT DEFAULT '',
        token_id INTEGER REFERENCES qr_tokens(id),
        recorded_by INTEGER REFERENCES users(id),
        verified_by INTEGER REFERENCES users(id),
        verification_note TEXT DEFAULT '',
        is_correction INTEGER NOT NULL DEFAULT 0,
        corrects_event_id INTEGER REFERENCES attendance_events(id),
        notes TEXT DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_att_emp_day ON attendance_events(property_id, employee_id, event_date);
      CREATE INDEX IF NOT EXISTS idx_att_day_type ON attendance_events(property_id, event_date, event_type);
      CREATE INDEX IF NOT EXISTS idx_att_device ON attendance_events(property_id, device_id, event_at);
    `);

    // ---- 3) qr_tokens — one active token per employee ----
    db.exec(`
      CREATE TABLE IF NOT EXISTS qr_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        token_version INTEGER NOT NULL,
        issued_by INTEGER NOT NULL REFERENCES users(id),
        issued_at TEXT NOT NULL DEFAULT (datetime('now')),
        expires_at TEXT NOT NULL,
        revoked_at TEXT DEFAULT NULL,
        revoked_by INTEGER REFERENCES users(id),
        last_used_at TEXT DEFAULT NULL,
        use_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_qr_emp ON qr_tokens(property_id, employee_id, expires_at);
    `);

    // ---- 4) employee_advances (+ recoveries) ----
    db.exec(`
      CREATE TABLE IF NOT EXISTS employee_advances (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        voucher_number TEXT NOT NULL,
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        amount REAL NOT NULL CHECK (amount > 0),
        installments INTEGER NOT NULL DEFAULT 1 CHECK (installments >= 1),
        installment_amount REAL NOT NULL,
        installments_paid INTEGER NOT NULL DEFAULT 0,
        remaining REAL NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'PENDING_APPROVAL'
          CHECK (status IN ('PENDING_APPROVAL','APPROVED','REJECTED','DISBURSED','RECOVERING','SETTLED','CANCELLED')),
        approval_request_id INTEGER REFERENCES approval_requests(id),
        disbursed_at TEXT DEFAULT NULL,
        disbursed_by INTEGER REFERENCES users(id),
        disbursed_container_id INTEGER REFERENCES cash_containers(id),
        disbursed_journal_entry_id INTEGER REFERENCES journal_entries(id),
        requested_by INTEGER NOT NULL REFERENCES users(id),
        rejection_reason TEXT DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, voucher_number)
      );
      CREATE INDEX IF NOT EXISTS idx_adv_emp ON employee_advances(property_id, employee_id, status);
    `);

    // ---- 5) payroll_runs + payroll_entries extension + salary history ----
    db.exec(`
      CREATE TABLE IF NOT EXISTS payroll_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        period_month TEXT NOT NULL,
        voucher_number TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'DRAFT'
          CHECK (status IN ('DRAFT','PENDING_APPROVAL','APPROVED','PAID','REJECTED','REVERSED')),
        approval_request_id INTEGER REFERENCES approval_requests(id),
        journal_entry_id INTEGER REFERENCES journal_entries(id),
        employee_count INTEGER NOT NULL DEFAULT 0,
        gross_total REAL NOT NULL DEFAULT 0,
        net_total REAL NOT NULL DEFAULT 0,
        notes TEXT DEFAULT '',
        settings_snapshot TEXT NOT NULL DEFAULT '{}',
        prepared_by INTEGER NOT NULL REFERENCES users(id),
        approved_by INTEGER REFERENCES users(id),
        paid_by INTEGER REFERENCES users(id),
        paid_at TEXT DEFAULT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        UNIQUE(property_id, voucher_number)
      );
      CREATE INDEX IF NOT EXISTS idx_payrun_period ON payroll_runs(property_id, period_month);
    `);
    // One OPEN run per month: partial unique index, NOT a plain UNIQUE
    // constraint — a REVERSED (or REJECTED) run frees the month.
    db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_payrun_one_open ON payroll_runs(property_id, period_month) WHERE status NOT IN ('REVERSED','REJECTED')`
    );

    // Advance recoveries reference payroll_runs, so they are created
    // after it (one row per payroll run that took an installment).
    db.exec(`
      CREATE TABLE IF NOT EXISTS employee_advance_recoveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        advance_id INTEGER NOT NULL REFERENCES employee_advances(id),
        payroll_run_id INTEGER NOT NULL REFERENCES payroll_runs(id),
        amount REAL NOT NULL CHECK (amount > 0),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_advrec_adv ON employee_advance_recoveries(advance_id);
      CREATE INDEX IF NOT EXISTS idx_advrec_run ON employee_advance_recoveries(payroll_run_id);
    `);

    addColumn('payroll_entries', 'run_id', 'run_id INTEGER REFERENCES payroll_runs(id)');
    addColumn('payroll_entries', 'allowances', 'allowances REAL NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'overtime_amount', 'overtime_amount REAL NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'overtime_hours', 'overtime_hours REAL NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'late_minutes', 'late_minutes INTEGER NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'late_deduction', 'late_deduction REAL NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'absent_days', 'absent_days REAL NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'absence_deduction', 'absence_deduction REAL NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'buffet_deduction', 'buffet_deduction REAL NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'advance_installment', 'advance_installment REAL NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'advance_id', 'advance_id INTEGER REFERENCES employee_advances(id)');
    addColumn('payroll_entries', 'gross_salary', 'gross_salary REAL NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'present_days', 'present_days REAL NOT NULL DEFAULT 0');
    addColumn('payroll_entries', 'payslip_number', "payslip_number TEXT DEFAULT ''");
    addColumn('payroll_entries', 'paid_container_id', 'paid_container_id INTEGER REFERENCES cash_containers(id)');
    addColumn('payroll_entries', 'paid_at', 'paid_at TEXT DEFAULT NULL');
    addColumn('payroll_entries', 'excluded', 'excluded INTEGER NOT NULL DEFAULT 0');
    db.exec(`CREATE INDEX IF NOT EXISTS idx_payroll_run ON payroll_entries(run_id)`);

    db.exec(`
      CREATE TABLE IF NOT EXISTS employee_salary_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        employee_id INTEGER NOT NULL REFERENCES employees(id),
        base_salary REAL NOT NULL,
        allowances_json TEXT NOT NULL DEFAULT '[]',
        effective_from TEXT NOT NULL,
        changed_by INTEGER NOT NULL REFERENCES users(id),
        reason TEXT DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_salhist_emp ON employee_salary_history(property_id, employee_id, effective_from);
    `);

    // ---- 6) role_change_logs ----
    db.exec(`
      CREATE TABLE IF NOT EXISTS role_change_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        property_id INTEGER NOT NULL REFERENCES properties(id),
        actor_id INTEGER NOT NULL REFERENCES users(id),
        target_type TEXT NOT NULL CHECK (target_type IN ('ROLE','USER','PERMISSION')),
        target_id INTEGER NOT NULL,
        target_label TEXT NOT NULL DEFAULT '',
        change_kind TEXT NOT NULL CHECK (change_kind IN ('ROLE_CREATED','ROLE_UPDATED','ROLE_DEACTIVATED','PERMISSION_GRANTED','PERMISSION_REVOKED','USER_ROLE_CHANGED','USER_CREATED','USER_DEACTIVATED','USER_REACTIVATED')),
        detail_ar TEXT NOT NULL DEFAULT '',
        audit_log_id INTEGER REFERENCES audit_logs(id),
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_rcl_target ON role_change_logs(property_id, target_type, target_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_rcl_actor ON role_change_logs(property_id, actor_id, created_at DESC);
    `);

    // ---- 7) GL account 1207 STAFF_ADVANCES ----
    db.prepare(
      `INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, is_postable, system_role)
       SELECT p.id, '1207', 'سلف الموظفين', 'Staff Advances', 'ASSET', 1, 'STAFF_ADVANCES'
       FROM properties p
       WHERE NOT EXISTS (SELECT 1 FROM chart_of_accounts c WHERE c.property_id = p.id AND c.code = '1207')`
    ).run();

    // ---- 8) new permissions + role grants ----
    const NEW_PERMS: Array<[string, string, string, string]> = [
      ['users.view', 'admin', 'عرض المستخدمين', 'View Users'],
      ['users.manage', 'admin', 'إدارة المستخدمين', 'Manage Users'],
      ['roles.view', 'admin', 'عرض الأدوار والصلاحيات', 'View Roles & Permissions'],
      ['roles.manage', 'admin', 'إدارة الأدوار والصلاحيات', 'Manage Roles & Permissions'],
      ['hr.employees.manage', 'hr', 'إدارة ملفات الموظفين', 'Manage Employee Records'],
      ['hr.attendance.manage', 'hr', 'تسجيل وتصحيح الحضور', 'Record & Correct Attendance'],
      ['hr.attendance.view', 'hr', 'عرض لوحة الحضور', 'View Attendance Board'],
      ['hr.advances.request', 'hr', 'طلب سلفة', 'Request Salary Advance'],
      ['hr.advances.disburse', 'hr', 'صرف سلفة', 'Disburse Salary Advance'],
      ['hr.payroll.prepare', 'hr', 'إعداد مسير الرواتب', 'Prepare Payroll Runs'],
      ['hr.payroll.approve', 'hr', 'اعتماد مسير الرواتب', 'Approve Payroll Runs'],
      ['hr.payroll.pay', 'hr', 'صرف الرواتب', 'Pay Salaries'],
      ['hr.settings.manage', 'hr', 'إدارة إعدادات الموارد البشرية', 'Manage HR Settings'],
      ['hr.points.manage', 'hr', 'إدارة نقاط الموظفين', 'Manage Employee Points']
    ];
    const insPerm = db.prepare(`INSERT OR IGNORE INTO permissions (code, module, name_ar, name_en) VALUES (?, ?, ?, ?)`);
    for (const [code, mod, ar, en] of NEW_PERMS) insPerm.run(code, mod, ar, en);
    const grant = db.prepare(
      `INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
       SELECT r.id, p.id FROM roles r, permissions p WHERE r.code = ? AND p.code = ?`
    );
    const allCodes = NEW_PERMS.map(([c]) => c);
    for (const role of ['SYSTEM_ADMIN', 'HOTEL_MANAGER']) {
      for (const code of allCodes) grant.run(role, code);
    }
    // HR_STAFF: everything hr.* except hr.payroll.approve / hr.settings.manage
    for (const code of allCodes.filter((c) => c !== 'hr.payroll.approve' && c !== 'hr.settings.manage')) {
      grant.run('HR_STAFF', code);
    }
    grant.run('RECEPTIONIST', 'hr.attendance.manage');
    grant.run('RECEPTIONIST', 'hr.view');
    grant.run('ACCOUNTING_MANAGER', 'hr.payroll.prepare');
    grant.run('ACCOUNTING_MANAGER', 'hr.view');
    grant.run('ACCOUNTANT', 'hr.payroll.prepare');
    grant.run('ACCOUNTANT', 'hr.view');
    grant.run('TREASURER', 'hr.payroll.pay');
    grant.run('TREASURER', 'hr.advances.disburse');

    // ---- 9) approval rules ----
    const RULES: Array<[string, number, string | null, number]> = [
      ['SALARY_ADVANCE', 1, 'HOTEL_MANAGER', 1],
      ['PAYROLL_RUN', 1, 'HOTEL_MANAGER', 1],
      ['LEAVE_REQUEST', 1, 'FRONT_DESK_MANAGER', 1]
    ];
    const insRule = db.prepare(
      `INSERT INTO approval_rules (property_id, operation_type, min_amount, max_amount, required_levels, approver_role_code, second_approver_role_code, require_sod)
       SELECT p.id, ?, 0, NULL, ?, ?, NULL, ?
       FROM properties p
       WHERE NOT EXISTS (SELECT 1 FROM approval_rules r WHERE r.property_id = p.id AND r.operation_type = ?)`
    );
    for (const [op, levels, approver, sod] of RULES) insRule.run(op, levels, approver, sod, op);

    // ---- 10) hr_* settings seeds ----
    // hr_absence_deduction_per_day: empty = computed (base / workdays).
    // hr_shift_start_*/hr_shift_end_*: no shift-times table exists yet;
    // these settings are the single source of shift start/end times.
    const HR_DEFAULTS: Array<[string, string]> = [
      ['hr_pay_day', '28'],
      ['hr_workdays_per_month', '30'],
      ['hr_late_grace_minutes', '15'],
      ['hr_late_deduction_mode', 'per_minute'],
      ['hr_late_deduction_per_minute', '0.5'],
      ['hr_late_deduction_per_hour', '25'],
      ['hr_late_flat_amount', '50'],
      ['hr_late_max_per_day', '200'],
      ['hr_absence_deduction_per_day', ''],
      ['hr_overtime_enabled', '0'],
      ['hr_overtime_rate_per_hour', '30'],
      ['hr_advance_max_months', '1'],
      ['hr_advance_max_installments', '3'],
      ['hr_advance_allow_multiple', '0'],
      ['hr_qr_token_days', '90'],
      ['hr_self_scan_enabled', '0'],
      ['hr_scan_duplicate_window_minutes', '15'],
      ['hr_auto_checkout_time', '23:59'],
      ['hr_buffet_settle_default', 'payroll'],
      ['hr_shift_start_MORNING', '08:00'],
      ['hr_shift_end_MORNING', '16:00'],
      ['hr_shift_start_DAY', '09:00'],
      ['hr_shift_end_DAY', '17:00'],
      ['hr_shift_start_EVENING', '16:00'],
      ['hr_shift_end_EVENING', '00:00'],
      ['hr_shift_start_NIGHT', '22:00'],
      ['hr_shift_end_NIGHT', '06:00']
    ];
    const insSetting = db.prepare(
      `INSERT OR IGNORE INTO hotel_settings (property_id, setting_key, setting_value)
       SELECT p.id, ?, ? FROM properties p`
    );
    for (const [k, v] of HR_DEFAULTS) insSetting.run(k, v);
  }
};
