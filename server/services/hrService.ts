import type { DatabaseSync } from 'node:sqlite';
import { formatDateISO, roundMoney } from '../utils/crypto.ts';
import { type AuthUser, writeArabicAuditLog, writeAuditLog } from '../middleware/auth.ts';
import { AccountingError } from './accountingService.ts';
import { getBaseCurrency, getSetting } from './fxService.ts';
import { broadcastEvent } from '../ws.ts';

export type HrError = AccountingError;
export function hrError(code: string, message: string, statusCode = 400): AccountingError {
  return new AccountingError(code, message, statusCode);
}

/** Salaries are visible to HR/manager/accounting preparers — never to hr.view-only callers. */
export function canViewSalaries(user: AuthUser): boolean {
  return (
    user.permissions.includes('hr.employees.manage') ||
    user.permissions.includes('hr.payroll.prepare') ||
    user.permissions.includes('hr.manage')
  );
}

export function stripSalaryFields<T extends Record<string, unknown>>(row: T, user: AuthUser): T {
  if (canViewSalaries(user)) return row;
  const copy = { ...row };
  delete copy.base_salary;
  delete copy.allowances_json;
  delete copy.gross_salary;
  delete copy.net_salary;
  delete copy.allowances;
  delete copy.gross_total;
  delete copy.net_total;
  return copy;
}

// ---------- HR settings (design §3.1; defaults = design defaults) ----------

export interface HrSettings {
  payDay: number;
  workdaysPerMonth: number;
  lateGraceMinutes: number;
  lateDeductionMode: 'per_minute' | 'per_hour' | 'flat';
  latePerMinute: number;
  latePerHour: number;
  lateFlat: number;
  lateMaxPerDay: number;
  /** null = computed: base / workdaysPerMonth */
  absencePerDay: number | null;
  overtimeEnabled: boolean;
  overtimeRatePerHour: number;
  advanceMaxMonths: number;
  advanceMaxInstallments: number;
  advanceAllowMultiple: boolean;
  qrTokenDays: number;
  selfScanEnabled: boolean;
  duplicateWindowMinutes: number;
  autoCheckoutTime: string;
  buffetSettleDefault: 'payroll' | 'cash';
  shiftStarts: Record<string, string>;
  shiftEnds: Record<string, string>;
}

export function getHrSettings(db: DatabaseSync, propertyId: number): HrSettings {
  const num = (key: string, def: number): number => {
    const raw = Number(getSetting(db, propertyId, key, String(def)));
    return Number.isFinite(raw) ? raw : def;
  };
  const mode = getSetting(db, propertyId, 'hr_late_deduction_mode', 'per_minute');
  const absenceRaw = getSetting(db, propertyId, 'hr_absence_deduction_per_day', '').trim();
  const absenceNum = absenceRaw === '' ? NaN : Number(absenceRaw);
  const shiftNames = ['MORNING', 'DAY', 'EVENING', 'NIGHT'];
  const shiftStarts: Record<string, string> = {};
  const shiftEnds: Record<string, string> = {};
  for (const s of shiftNames) {
    shiftStarts[s] = getSetting(db, propertyId, `hr_shift_start_${s}`, s === 'MORNING' ? '08:00' : s === 'DAY' ? '09:00' : s === 'EVENING' ? '16:00' : '22:00');
    shiftEnds[s] = getSetting(db, propertyId, `hr_shift_end_${s}`, s === 'MORNING' ? '16:00' : s === 'DAY' ? '17:00' : s === 'EVENING' ? '00:00' : '06:00');
  }
  return {
    payDay: Math.min(28, Math.max(1, num('hr_pay_day', 28))),
    workdaysPerMonth: num('hr_workdays_per_month', 30) || 30,
    lateGraceMinutes: num('hr_late_grace_minutes', 15),
    lateDeductionMode: mode === 'per_hour' || mode === 'flat' ? mode : 'per_minute',
    latePerMinute: num('hr_late_deduction_per_minute', 0.5),
    latePerHour: num('hr_late_deduction_per_hour', 25),
    lateFlat: num('hr_late_flat_amount', 50),
    lateMaxPerDay: num('hr_late_max_per_day', 200),
    absencePerDay: Number.isFinite(absenceNum) && absenceNum > 0 ? absenceNum : null,
    overtimeEnabled: getSetting(db, propertyId, 'hr_overtime_enabled', '0') === '1',
    overtimeRatePerHour: num('hr_overtime_rate_per_hour', 30),
    advanceMaxMonths: num('hr_advance_max_months', 1) || 1,
    advanceMaxInstallments: Math.max(1, num('hr_advance_max_installments', 3)),
    advanceAllowMultiple: getSetting(db, propertyId, 'hr_advance_allow_multiple', '0') === '1',
    qrTokenDays: num('hr_qr_token_days', 90) || 90,
    selfScanEnabled: getSetting(db, propertyId, 'hr_self_scan_enabled', '0') === '1',
    duplicateWindowMinutes: num('hr_scan_duplicate_window_minutes', 5),
    autoCheckoutTime: getSetting(db, propertyId, 'hr_auto_checkout_time', '23:59'),
    buffetSettleDefault: getSetting(db, propertyId, 'hr_buffet_settle_default', 'payroll') === 'cash' ? 'cash' : 'payroll',
    shiftStarts,
    shiftEnds
  };
}

export function hrSettingsSnapshot(db: DatabaseSync, propertyId: number): string {
  return JSON.stringify(getHrSettings(db, propertyId));
}

// ---------- date / time helpers (business day = Africa/Cairo) ----------

const cairoFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit'
});

export function cairoDateString(when: Date | string): string {
  const d = typeof when === 'string' ? new Date(when) : when;
  return cairoFmt.format(d);
}

export function cairoToday(): string {
  return cairoDateString(new Date());
}

export function daysInMonth(periodMonth: string): number {
  const [y, m] = periodMonth.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function monthStart(periodMonth: string): string {
  return `${periodMonth}-01`;
}

export function monthEnd(periodMonth: string): string {
  return `${periodMonth}-${String(daysInMonth(periodMonth)).padStart(2, '0')}`;
}

/** "HH:MM" -> minutes since midnight. */
export function timeToMinutes(hhmm: string): number {
  const [h, m] = String(hhmm || '00:00').split(':').map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

/** Minutes since midnight (Africa/Cairo) for an ISO timestamp. */
export function cairoMinutesOfDay(iso: string): number {
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).format(d);
  const [h, m] = parts.split(':').map(Number);
  return h * 60 + m;
}

export function isValidPeriodMonth(v: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
}

// ---------- vouchers ----------

/** Sequential per property per year, MAX+1 (same pattern as expenses EXP-). */
export function nextHrVoucher(db: DatabaseSync, propertyId: number, table: string, column: string, prefix: string): string {
  const year = new Date().getFullYear();
  const like = `${prefix}-${year}-%`;
  const row = db
    .prepare(`SELECT COALESCE(MAX(CAST(substr(${column}, length(${column}) - 3) AS INTEGER)), 0) AS mx FROM ${table} WHERE property_id = ? AND ${column} LIKE ?`)
    .get(propertyId, like) as { mx: number };
  return `${prefix}-${year}-${String((row?.mx || 0) + 1).padStart(4, '0')}`;
}

// ---------- employees ----------

export interface EmployeeRow {
  id: number;
  property_id: number;
  employee_code: string;
  user_id: number | null;
  full_name: string;
  department: string;
  job_title: string;
  phone: string;
  hire_date: string;
  base_salary: number;
  shift_name: string;
  is_active: number;
  national_id: string;
  allowances_json: string;
  salary_effective_from: string | null;
  employment_status: string;
  terminated_at: string | null;
  qr_token_version: number;
  default_container_id: number | null;
}

export function getEmployeeOrThrow(db: DatabaseSync, propertyId: number, employeeId: number): EmployeeRow {
  const row = db.prepare('SELECT * FROM employees WHERE id = ? AND property_id = ?').get(employeeId, propertyId) as EmployeeRow | undefined;
  if (!row) throw hrError('NOT_FOUND', 'الموظف غير موجود', 404);
  return row;
}

export function parseAllowances(json: string | null | undefined): Array<{ key: string; label_ar: string; amount: number }> {
  try {
    const arr = JSON.parse(json || '[]') as Array<{ key?: string; label_ar?: string; amount?: number }>;
    if (!Array.isArray(arr)) return [];
    return arr
      .filter((a) => a && Number(a.amount) > 0)
      .map((a) => ({ key: String(a.key || ''), label_ar: String(a.label_ar || ''), amount: roundMoney(Number(a.amount)) }));
  } catch {
    return [];
  }
}

export function allowancesTotal(json: string | null | undefined): number {
  return roundMoney(parseAllowances(json).reduce((s, a) => s + a.amount, 0));
}

function assertUserLinkFree(db: DatabaseSync, propertyId: number, userId: number | null, excludeEmployeeId?: number): void {
  if (userId === null || userId === undefined) return;
  const user = db.prepare('SELECT id, full_name FROM users WHERE id = ? AND property_id = ?').get(userId, propertyId) as
    | { id: number; full_name: string }
    | undefined;
  if (!user) throw hrError('USER_NOT_FOUND', 'حساب الدخول غير موجود', 404);
  const other = db
    .prepare('SELECT id, full_name, employee_code FROM employees WHERE property_id = ? AND user_id = ? AND id != ?')
    .get(propertyId, userId, excludeEmployeeId ?? -1) as { id: number; full_name: string; employee_code: string } | undefined;
  if (other) {
    throw hrError(
      'USER_ALREADY_LINKED',
      `حساب الدخول هذا مرتبط بالفعل بالموظف ${other.full_name} (${other.employee_code}) — لا يمكن ربط حساب واحد بموظفين`,
      409
    );
  }
}

export function createEmployee(
  db: DatabaseSync,
  propertyId: number,
  input: {
    employeeCode: string;
    fullName: string;
    department: string;
    jobTitle: string;
    phone?: string;
    hireDate?: string;
    baseSalary: number;
    shiftName?: string;
    nationalId?: string;
    allowances?: Array<{ key: string; label_ar: string; amount: number }>;
    salaryEffectiveFrom?: string | null;
    userId?: number | null;
    defaultContainerId?: number | null;
  },
  actor: AuthUser
): EmployeeRow {
  const code = String(input.employeeCode || '').trim();
  const name = String(input.fullName || '').trim();
  if (!code || !name) throw hrError('VALIDATION_ERROR', 'كود الموظف والاسم الكامل مطلوبان');
  if (!Number.isFinite(Number(input.baseSalary)) || Number(input.baseSalary) < 0) {
    throw hrError('VALIDATION_ERROR', 'الراتب الأساسي يجب أن يكون رقمًا ≥ 0');
  }
  const dup = db
    .prepare('SELECT id FROM employees WHERE property_id = ? AND employee_code = ?')
    .get(propertyId, code) as { id: number } | undefined;
  if (dup) throw hrError('EMPLOYEE_CODE_DUPLICATE', `كود الموظف ${code} مستخدم بالفعل`, 409);
  const userId = input.userId === undefined || input.userId === null ? null : Number(input.userId);
  assertUserLinkFree(db, propertyId, userId);
  const allowances = parseAllowances(JSON.stringify(input.allowances || []));
  const hireDate = input.hireDate || formatDateISO();
  const res = db
    .prepare(
      `INSERT INTO employees (property_id, employee_code, user_id, full_name, department, job_title, phone, hire_date, base_salary, shift_name, national_id, allowances_json, salary_effective_from, default_container_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      propertyId, code, userId, name, String(input.department || ''), String(input.jobTitle || ''),
      String(input.phone || ''), hireDate, roundMoney(Number(input.baseSalary)), String(input.shiftName || 'MORNING'),
      String(input.nationalId || ''), JSON.stringify(allowances),
      input.salaryEffectiveFrom || hireDate,
      input.defaultContainerId ? Number(input.defaultContainerId) : null
    );
  const id = Number(res.lastInsertRowid);
  db.prepare(
    `INSERT INTO employee_salary_history (property_id, employee_id, base_salary, allowances_json, effective_from, changed_by, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run(propertyId, id, roundMoney(Number(input.baseSalary)), JSON.stringify(allowances), input.salaryEffectiveFrom || hireDate, actor.id, 'تعيين — الراتب الابتدائي');
  writeAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username, action: 'EMPLOYEE_CREATED',
    entityType: 'EMPLOYEE', entityId: id, after: { employeeCode: code, fullName: name, baseSalary: Number(input.baseSalary) }
  });
  broadcastEvent(propertyId, 'EMPLOYEE_CREATED', { employeeId: id });
  return getEmployeeOrThrow(db, propertyId, id);
}

export function updateEmployee(
  db: DatabaseSync,
  propertyId: number,
  employeeId: number,
  input: {
    fullName?: string;
    department?: string;
    jobTitle?: string;
    phone?: string;
    hireDate?: string;
    baseSalary?: number;
    shiftName?: string;
    nationalId?: string;
    allowances?: Array<{ key: string; label_ar: string; amount: number }>;
    salaryEffectiveFrom?: string | null;
    userId?: number | null;
    defaultContainerId?: number | null;
    salaryChangeReason?: string;
  },
  actor: AuthUser
): EmployeeRow {
  const before = getEmployeeOrThrow(db, propertyId, employeeId);
  if (input.userId !== undefined) {
    const userId = input.userId === null ? null : Number(input.userId);
    assertUserLinkFree(db, propertyId, userId, employeeId);
  }
  const nextBase = input.baseSalary !== undefined ? roundMoney(Number(input.baseSalary)) : before.base_salary;
  if (!Number.isFinite(nextBase) || nextBase < 0) throw hrError('VALIDATION_ERROR', 'الراتب الأساسي يجب أن يكون رقمًا ≥ 0');
  const nextAllowancesJson =
    input.allowances !== undefined ? JSON.stringify(parseAllowances(JSON.stringify(input.allowances))) : before.allowances_json;
  const salaryChanged = nextBase !== before.base_salary || nextAllowancesJson !== before.allowances_json;
  const effectiveFrom = input.salaryEffectiveFrom || input.hireDate || formatDateISO();
  db.prepare(
    `UPDATE employees SET
       full_name = ?, department = ?, job_title = ?, phone = ?, hire_date = ?,
       base_salary = ?, shift_name = ?, national_id = ?, allowances_json = ?,
       salary_effective_from = ?, user_id = ?, default_container_id = ?
     WHERE id = ? AND property_id = ?`
  ).run(
    input.fullName !== undefined ? String(input.fullName) : before.full_name,
    input.department !== undefined ? String(input.department) : before.department,
    input.jobTitle !== undefined ? String(input.jobTitle) : before.job_title,
    input.phone !== undefined ? String(input.phone) : before.phone,
    input.hireDate !== undefined ? String(input.hireDate) : before.hire_date,
    nextBase,
    input.shiftName !== undefined ? String(input.shiftName) : before.shift_name,
    input.nationalId !== undefined ? String(input.nationalId) : before.national_id,
    nextAllowancesJson,
    salaryChanged ? effectiveFrom : before.salary_effective_from,
    input.userId !== undefined ? (input.userId === null ? null : Number(input.userId)) : before.user_id,
    input.defaultContainerId !== undefined ? (input.defaultContainerId ? Number(input.defaultContainerId) : null) : before.default_container_id,
    employeeId, propertyId
  );
  if (salaryChanged) {
    // A mid-month raise never rewrites past runs: the run uses the
    // salary row effective on the 1st of the month (§1.5).
    db.prepare(
      `INSERT INTO employee_salary_history (property_id, employee_id, base_salary, allowances_json, effective_from, changed_by, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).run(propertyId, employeeId, nextBase, nextAllowancesJson, effectiveFrom, actor.id, input.salaryChangeReason || 'تعديل الراتب/البدلات');
  }
  const after = getEmployeeOrThrow(db, propertyId, employeeId);
  writeAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username, action: 'EMPLOYEE_UPDATED',
    entityType: 'EMPLOYEE', entityId: employeeId,
    before: { baseSalary: before.base_salary, allowances: before.allowances_json, userId: before.user_id },
    after: { baseSalary: after.base_salary, allowances: after.allowances_json, userId: after.user_id }
  });
  return after;
}

/**
 * Terminate — employment ends, history stays readable, the LOGIN is
 * NOT deactivated (that is a separate explicit admin action on the
 * Users page). Active QR tokens die at once (version bump + revoke).
 * Caller owns the transaction.
 */
export function terminateEmployee(
  db: DatabaseSync,
  propertyId: number,
  employeeId: number,
  actor: AuthUser,
  reason?: string
): EmployeeRow {
  const emp = getEmployeeOrThrow(db, propertyId, employeeId);
  if (emp.employment_status === 'TERMINATED') {
    throw hrError('INVALID_EMPLOYEE_STATE', `الموظف ${emp.full_name} منتهٍ بالفعل`, 409);
  }
  db.prepare(
    `UPDATE employees SET employment_status = 'TERMINATED', terminated_at = datetime('now'), is_active = 0 WHERE id = ? AND property_id = ?`
  ).run(employeeId, propertyId);
  db.prepare(
    `UPDATE qr_tokens SET revoked_at = datetime('now'), revoked_by = ? WHERE property_id = ? AND employee_id = ? AND revoked_at IS NULL`
  ).run(actor.id, propertyId, employeeId);
  db.prepare('UPDATE employees SET qr_token_version = qr_token_version + 1 WHERE id = ? AND property_id = ?').run(employeeId, propertyId);
  const after = getEmployeeOrThrow(db, propertyId, employeeId);
  writeAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username, action: 'EMPLOYEE_TERMINATED',
    entityType: 'EMPLOYEE', entityId: employeeId, reason: reason || '',
    before: { employmentStatus: emp.employment_status, isActive: emp.is_active },
    after: { employmentStatus: 'TERMINATED', isActive: 0 }
  });
  broadcastEvent(propertyId, 'EMPLOYEE_TERMINATED', { employeeId });
  return after;
}

export function reactivateEmployee(
  db: DatabaseSync,
  propertyId: number,
  employeeId: number,
  actor: AuthUser
): EmployeeRow {
  const emp = getEmployeeOrThrow(db, propertyId, employeeId);
  if (emp.employment_status !== 'TERMINATED') {
    throw hrError('INVALID_EMPLOYEE_STATE', `الموظف ${emp.full_name} ليس منتهيًا (${emp.employment_status})`, 409);
  }
  db.prepare(
    `UPDATE employees SET employment_status = 'ACTIVE', terminated_at = NULL, is_active = 1 WHERE id = ? AND property_id = ?`
  ).run(employeeId, propertyId);
  const after = getEmployeeOrThrow(db, propertyId, employeeId);
  writeAuditLog(db, {
    propertyId, userId: actor.id, username: actor.username, action: 'EMPLOYEE_REACTIVATED',
    entityType: 'EMPLOYEE', entityId: employeeId,
    before: { employmentStatus: 'TERMINATED' },
    after: { employmentStatus: 'ACTIVE' }
  });
  return after;
}

/** Salary snapshot effective on a date (the row effective on the 1st of the run month wins). */
export function salaryOnDate(
  db: DatabaseSync,
  propertyId: number,
  employeeId: number,
  onDate: string
): { baseSalary: number; allowancesJson: string } {
  const row = db
    .prepare(
      `SELECT base_salary, allowances_json FROM employee_salary_history
       WHERE property_id = ? AND employee_id = ? AND effective_from <= ?
       ORDER BY effective_from DESC, id DESC LIMIT 1`
    )
    .get(propertyId, employeeId, onDate) as { base_salary: number; allowances_json: string } | undefined;
  if (row) return { baseSalary: roundMoney(Number(row.base_salary)), allowancesJson: row.allowances_json };
  const emp = getEmployeeOrThrow(db, propertyId, employeeId);
  return { baseSalary: roundMoney(Number(emp.base_salary)), allowancesJson: emp.allowances_json || '[]' };
}

// ---------- staff buffet balance (COMPUTED, never stored — §1.6) ----------

/**
 * Same computation as the existing staffBalance() in operationsRoutes:
 * on-account order totals minus recorded staff payments. The payroll
 * run freezes this value into the run line; the live balance stays
 * computed here.
 */
export function staffBuffetBalance(db: DatabaseSync, propertyId: number, employeeId: number): { total: number; paid: number; remaining: number } {
  const tot = db
    .prepare(
      `SELECT COALESCE(SUM(total_amount), 0) AS t FROM pos_orders
       WHERE property_id = ? AND buyer_type = 'STAFF' AND staff_employee_id = ? AND payment_status = 'CHARGED_TO_ROOM'`
    )
    .get(propertyId, employeeId) as { t: number };
  const paid = db
    .prepare(`SELECT COALESCE(SUM(amount), 0) AS p FROM staff_buffet_payments WHERE property_id = ? AND employee_id = ?`)
    .get(propertyId, employeeId) as { p: number };
  const total = roundMoney(Number(tot.t || 0));
  const paidAmt = roundMoney(Number(paid.p || 0));
  return { total, paid: paidAmt, remaining: roundMoney(total - paidAmt) };
}

export function pointsTotal(db: DatabaseSync, propertyId: number, employeeId: number, periodMonth?: string): number {
  const row = periodMonth
    ? (db.prepare(
        `SELECT COALESCE(SUM(points), 0) AS t FROM housekeeping_points_ledger WHERE property_id = ? AND employee_id = ? AND substr(period_day, 1, 7) = ?`
      ).get(propertyId, employeeId, periodMonth) as { t: number })
    : (db.prepare(
        `SELECT COALESCE(SUM(points), 0) AS t FROM housekeeping_points_ledger WHERE property_id = ? AND employee_id = ?`
      ).get(propertyId, employeeId) as { t: number });
  return Number(row?.t || 0);
}

// ---------- salary formula (design §3.2 — exact) ----------

export interface SalaryLineInput {
  baseSalary: number;
  allowances: number;
  overtimeHours: number;
  /** Chargeable late minutes per day (already beyond shift start + grace). */
  lateDays: Array<{ minutes: number }>;
  absentDays: number;
  /** Installment due this run (already capped to the advance remaining). */
  advanceInstallment: number;
  /** Open staff buffet balance. */
  buffetBalance: number;
  settings: HrSettings;
}

export interface SalaryLineResult {
  dailyRate: number;
  absenceDeduction: number;
  lateMinutes: number;
  lateDeduction: number;
  overtimeAmount: number;
  allowances: number;
  gross: number;
  advanceInstallment: number;
  buffetDeduction: number;
  buffetRemaining: number;
  net: number;
}

export function computeSalaryLine(input: SalaryLineInput): SalaryLineResult {
  const s = input.settings;
  const base = roundMoney(input.baseSalary);
  const allowances = roundMoney(input.allowances);
  const dailyRate = roundMoney(base / s.workdaysPerMonth);
  // Absence uses the UNROUNDED daily rate: a rounded daily × absent
  // days can overshoot the base (9500/30 → 316.67 × 30 = 9500.1, so a
  // fully-absent month came out gross −0.1) or leave a phantom 0.1
  // (8500/30 → 283.33 × 30 = 8499.9). Rounding happens once, on the
  // deduction itself, so a fully-absent month deducts exactly the base.
  // An explicit per-day setting (already a money amount) is used as-is.
  const absencePerDay = s.absencePerDay ?? base / s.workdaysPerMonth;
  const absenceDeduction = roundMoney(input.absentDays * absencePerDay);
  const lateMinutes = input.lateDays.reduce((sum, d) => sum + Math.max(0, d.minutes), 0);
  let lateDeduction = 0;
  for (const d of input.lateDays) {
    const mins = Math.max(0, d.minutes);
    if (mins <= 0) continue;
    let dayAmount = 0;
    if (s.lateDeductionMode === 'per_minute') dayAmount = roundMoney(mins * s.latePerMinute);
    else if (s.lateDeductionMode === 'per_hour') dayAmount = roundMoney(Math.ceil(mins / 60) * s.latePerHour);
    else dayAmount = roundMoney(s.lateFlat);
    lateDeduction = roundMoney(lateDeduction + Math.min(dayAmount, s.lateMaxPerDay));
  }
  const overtimeAmount = s.overtimeEnabled ? roundMoney(input.overtimeHours * s.overtimeRatePerHour) : 0;
  // Gross never goes below 0: deductions (absence + late) cannot exceed
  // earnings — otherwise the gross = net + advance + buffet identity
  // breaks and the approve guard rightly refuses the run.
  const gross = roundMoney(Math.max(0, base + allowances + overtimeAmount - absenceDeduction - lateDeduction));
  // Deduction order is fixed: advance first, then buffet; net never < 0.
  const advanceInstallment = roundMoney(Math.min(Math.max(0, input.advanceInstallment), Math.max(0, gross)));
  const afterAdvance = roundMoney(gross - advanceInstallment);
  const buffetDeduction = roundMoney(Math.min(Math.max(0, input.buffetBalance), Math.max(0, afterAdvance)));
  const net = roundMoney(Math.max(0, afterAdvance - buffetDeduction));
  return {
    dailyRate,
    absenceDeduction,
    lateMinutes,
    lateDeduction,
    overtimeAmount,
    allowances,
    gross,
    advanceInstallment,
    buffetDeduction,
    buffetRemaining: roundMoney(Math.max(0, input.buffetBalance - buffetDeduction)),
    net
  };
}

// ---------- employee detail ----------

export function getEmployeeDetail(db: DatabaseSync, propertyId: number, employeeId: number, viewer: AuthUser) {
  const emp = getEmployeeOrThrow(db, propertyId, employeeId);
  const canSee = canViewSalaries(viewer);
  const advances = db
    .prepare(`SELECT * FROM employee_advances WHERE property_id = ? AND employee_id = ? ORDER BY id DESC`)
    .all(propertyId, employeeId);
  const salaryHistory = canSee
    ? db.prepare(`SELECT * FROM employee_salary_history WHERE property_id = ? AND employee_id = ? ORDER BY effective_from DESC, id DESC LIMIT 20`).all(propertyId, employeeId)
    : [];
  const user = emp.user_id
    ? (db.prepare('SELECT id, username, full_name, is_active FROM users WHERE id = ?').get(emp.user_id) as
        | { id: number; username: string; full_name: string; is_active: number }
        | undefined)
    : null;
  const out: Record<string, unknown> = {
    ...emp,
    user,
    buffetBalance: staffBuffetBalance(db, propertyId, employeeId),
    pointsTotal: pointsTotal(db, propertyId, employeeId),
    openAdvances: advances.filter((a) => ['PENDING_APPROVAL', 'APPROVED', 'DISBURSED', 'RECOVERING'].includes((a as { status: string }).status)),
    advances,
    salaryHistory
  };
  if (!canSee) {
    delete out.base_salary;
    delete out.allowances_json;
    delete out.salaryHistory;
  }
  return out;
}

export function baseCurrencyOf(db: DatabaseSync, propertyId: number): string {
  return getBaseCurrency(db, propertyId);
}

export function assertBaseCurrencyContainer(
  db: DatabaseSync,
  propertyId: number,
  container: { currency: string; name_ar: string }
): void {
  const base = getBaseCurrency(db, propertyId);
  if (String(container.currency || '').toUpperCase() !== base.toUpperCase()) {
    throw hrError(
      'CURRENCY_MISMATCH',
      `لا يمكن صرف مبلغ بالعملة الأساسية (${base}) من حاوية ${container.name_ar} (${container.currency}) — اختر حاوية بالعملة الأساسية`,
      409
    );
  }
}

export function logHrArabic(
  db: DatabaseSync,
  params: {
    propertyId: number;
    user: AuthUser;
    action: string;
    entityType: string;
    entityId: number;
    entityLabel?: string;
    messageAr: string;
    reason?: string;
    before?: unknown;
    after?: unknown;
  }
): void {
  writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: params.action,
    entityType: params.entityType,
    entityId: params.entityId,
    entityLabel: params.entityLabel || '',
    messageAr: params.messageAr,
    reason: params.reason || '',
    before: params.before,
    after: params.after
  });
}
