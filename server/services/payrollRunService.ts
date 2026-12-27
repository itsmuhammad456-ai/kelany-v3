import { formatDateISO, parseStrictMoney, roundMoney, toMinorUnits } from '../utils/crypto.ts';
import { isPostgres, type Db } from '../db/database.ts';
import { type AuthUser } from '../middleware/auth.ts';
import { AccountingError, getAccountIdByRole, getCostCenterIdByCode, postJournalEntry, propertyToday } from './accountingService.ts';
import {
  applyContainerDelta,
  getBoxIdByDepartment,
  getContainerOrThrow,
  getPortionBalance,
  resolvePortionBoxId
} from './cashContainerService.ts';
import { getBaseCurrency } from './fxService.ts';
import {
  allowancesTotal,
  assertBaseCurrencyContainer,
  cairoDateString,
  cairoToday,
  computeSalaryLine,
  getEmployeeOrThrow,
  getHrSettings,
  hrError,
  hrSettingsSnapshot,
  isValidPeriodMonth,
  logHrArabic,
  monthEnd,
  monthStart,
  nextHrVoucher,
  nextMonthStart,
  nowSql,
  salaryOnDateBatch,
  staffBuffetBalance,
  staffBuffetBalances,
  type HrSettings
} from './hrService.ts';
import { computeMonthAttendanceBatch, syncAttendanceLogsBatch } from './attendanceService.ts';
import { approvedExtraShiftsForMonthBatch, nightDifferentialAmount } from './extraShiftService.ts';
import { assertMonthOpen } from './monthCloseService.ts';
import { nextInstallmentsForBatch, recomputeAdvanceState, recordRecovery } from './advanceService.ts';
import { emitNotification } from './notificationService.ts';
import { broadcastEvent } from '../ws.ts';

export interface PayrollRunRow {
  id: number;
  property_id: number;
  period_month: string;
  voucher_number: string;
  status: string;
  approval_request_id: number | null;
  journal_entry_id: number | null;
  employee_count: number;
  gross_total: number;
  net_total: number;
  notes: string;
  settings_snapshot: string;
  prepared_by: number;
  approved_by: number | null;
  paid_by: number | null;
  paid_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PayrollLineRow {
  id: number;
  property_id: number;
  employee_id: number;
  period_month: string;
  base_salary: number;
  bonuses: number;
  advances: number;
  deductions: number;
  net_salary: number;
  status: string;
  journal_entry_id: number | null;
  created_by: number | null;
  run_id: number | null;
  allowances: number;
  overtime_amount: number;
  overtime_hours: number;
  late_minutes: number;
  late_deduction: number;
  absent_days: number;
  absence_deduction: number;
  buffet_deduction: number;
  advance_installment: number;
  advance_id: number | null;
  gross_salary: number;
  present_days: number;
  payslip_number: string;
  paid_container_id: number | null;
  paid_at: string | null;
  excluded: number;
  advance_allocations_json?: string;
  early_departure_deduction?: number;
  late_waived?: number | boolean;
  late_waiver_reason?: string;
  late_waived_by?: number | null;
  late_waived_at?: string | null;
}

export async function getRunOrThrow(db: Db, propertyId: number, runId: number): Promise<PayrollRunRow> {
  const row = await db.prepare('SELECT * FROM payroll_runs WHERE id = ? AND property_id = ?').get(runId, propertyId) as PayrollRunRow | undefined;
  if (!row) throw hrError('NOT_FOUND', 'مسير الرواتب غير موجود', 404);
  return row;
}

/**
 * QA 2026-12-25: on Postgres, recompute/correct/pay/reverse racing
 * submit/approve could rewrite an approved run or pay it twice
 * (SQLite serializes writers, PG does not). Lock the run row for
 * the caller's transaction before any state check + write, same
 * pattern as the advance employee-row lock.
 */
async function lockRun(db: Db, propertyId: number, runId: number): Promise<void> {
  if (isPostgres()) {
    await db.prepare('SELECT id FROM payroll_runs WHERE id = ? AND property_id = ? FOR UPDATE').get(runId, propertyId);
  }
}

export async function getRunLines(db: Db, propertyId: number, runId: number): Promise<PayrollLineRow[]> {
  return await db
    .prepare(
      `SELECT pe.*, e.full_name, e.employee_code, e.department
       FROM payroll_entries pe JOIN employees e ON e.id = pe.employee_id
       WHERE pe.property_id = ? AND pe.run_id = ? ORDER BY e.id ASC`
    )
    .all(propertyId, runId) as unknown as PayrollLineRow[];
}

/** Run totals are always the sum of the INCLUDED lines (excluded lines never post). */
export async function recalcRunTotals(db: Db, propertyId: number, runId: number): Promise<{ grossTotal: number; netTotal: number; employeeCount: number }> {
  const agg = await db
    .prepare(
      `SELECT COALESCE(SUM(gross_salary), 0) AS g, COALESCE(SUM(net_salary), 0) AS n, COUNT(*) AS c
       FROM payroll_entries WHERE property_id = ? AND run_id = ? AND (excluded IS NULL OR excluded = false)`
    )
    .get(propertyId, runId) as { g: number; n: number; c: number };
  const totals = { grossTotal: roundMoney(Number(agg.g || 0)), netTotal: roundMoney(Number(agg.n || 0)), employeeCount: Number(agg.c || 0) };
  await db.prepare(
    `UPDATE payroll_runs SET gross_total = ?, net_total = ?, employee_count = ?, updated_at = ? WHERE id = ? AND property_id = ?`
  ).run(totals.grossTotal, totals.netTotal, totals.employeeCount, nowSql(), runId, propertyId);
  return totals;
}

interface PayrollLineValues {
  baseSalary: number;
  allowances: number;
  overtimeAmount: number;
  overtimeHours: number;
  lateMinutes: number;
  lateDeduction: number;
  absentDays: number;
  absenceDeduction: number;
  buffetDeduction: number;
  advanceInstallment: number;
  advanceId: number | null;
  grossSalary: number;
  presentDays: number;
  restDays?: number;
  paidLeaveDays?: number;
  leavePolicy?: string;
  shiftName?: string;
  workedHours?: number;
  extraShiftsCount?: number;
  extraShiftsAmount?: number;
  nightHours?: number;
  nightDifferentialAmount?: number;
  advanceAllocationsJson?: string;
  earlyDepartureDeduction?: number;
  lateWaived?: boolean;
  lateWaiverReason?: string;
  lateWaivedBy?: number | null;
  lateWaivedAt?: string | null;
  netSalary: number;
  payslipNumber: string;
}

/**
 * Write every computed line in multi-row upserts (QA 2026-12-26
 * perf — was one INSERT per employee). Same columns, same
 * ON CONFLICT update; (employee_id, period_month) is unique within
 * the batch so a conflict target never repeats inside a statement.
 */
async function upsertLinesBatch(
  db: Db,
  propertyId: number,
  run: PayrollRunRow,
  lines: Array<{ empId: number; values: PayrollLineValues }>,
  preparedBy: number
): Promise<void> {
  const rows = lines.map(({ empId, values }) => {
    const deductions = roundMoney(values.lateDeduction + (values.earlyDepartureDeduction ?? 0) + values.absenceDeduction);
    return [
      propertyId, empId, run.period_month, values.baseSalary, 0, values.advanceInstallment, deductions, values.netSalary,
      'DRAFT', preparedBy, run.id, values.allowances, values.overtimeAmount, values.overtimeHours, values.lateMinutes,
      values.lateDeduction, values.absentDays, values.absenceDeduction, values.buffetDeduction,
      values.advanceInstallment, values.advanceId, values.grossSalary, values.presentDays, values.payslipNumber, false,
      values.restDays ?? 0, values.paidLeaveDays ?? 0, values.leavePolicy ?? '', values.shiftName ?? '', values.workedHours ?? 0,
      values.extraShiftsCount ?? 0, values.extraShiftsAmount ?? 0, values.nightHours ?? 0, values.nightDifferentialAmount ?? 0,
      values.advanceAllocationsJson ?? '[]', values.earlyDepartureDeduction ?? 0, values.lateWaived ? true : false,
      values.lateWaiverReason ?? '', values.lateWaivedBy ?? null, values.lateWaivedAt ?? null
    ];
  });
  // 100 rows x 40 params = 4,000 bind params per statement.
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    const valuesSql = chunk.map(() => `(${Array.from({ length: 40 }, () => '?').join(', ')})`).join(', ');
    await db.prepare(
      `INSERT INTO payroll_entries (
         property_id, employee_id, period_month, base_salary, bonuses, advances, deductions, net_salary,
         status, created_by, run_id, allowances, overtime_amount, overtime_hours, late_minutes, late_deduction,
         absent_days, absence_deduction, buffet_deduction, advance_installment, advance_id, gross_salary,
         present_days, payslip_number, excluded, rest_days, paid_leave_days, leave_policy, shift_name, worked_hours,
         extra_shifts_count, extra_shifts_amount, night_hours, night_differential_amount,
         advance_allocations_json, early_departure_deduction, late_waived, late_waiver_reason, late_waived_by, late_waived_at
       ) VALUES ${valuesSql}
       ON CONFLICT(employee_id, period_month) DO UPDATE SET
         run_id = excluded.run_id, base_salary = excluded.base_salary, advances = excluded.advances,
         deductions = excluded.deductions, net_salary = excluded.net_salary, status = 'DRAFT',
         journal_entry_id = NULL, paid_container_id = NULL, paid_at = NULL,
         allowances = excluded.allowances, overtime_amount = excluded.overtime_amount,
         overtime_hours = excluded.overtime_hours, late_minutes = excluded.late_minutes,
         late_deduction = excluded.late_deduction, absent_days = excluded.absent_days,
         absence_deduction = excluded.absence_deduction, buffet_deduction = excluded.buffet_deduction,
         advance_installment = excluded.advance_installment, advance_id = excluded.advance_id,
         gross_salary = excluded.gross_salary, present_days = excluded.present_days,
         payslip_number = excluded.payslip_number, excluded = false,
         rest_days = excluded.rest_days, paid_leave_days = excluded.paid_leave_days,
         leave_policy = excluded.leave_policy, shift_name = excluded.shift_name,
         worked_hours = excluded.worked_hours,
         extra_shifts_count = excluded.extra_shifts_count,
         extra_shifts_amount = excluded.extra_shifts_amount,
         night_hours = excluded.night_hours,
         night_differential_amount = excluded.night_differential_amount,
         advance_allocations_json = excluded.advance_allocations_json,
         early_departure_deduction = excluded.early_departure_deduction,
         late_waived = excluded.late_waived,
         late_waiver_reason = excluded.late_waiver_reason,
         late_waived_by = excluded.late_waived_by,
         late_waived_at = excluded.late_waived_at`
    ).run(...chunk.flat());
  }
}

/**
 * Compute (or recompute) every line of a DRAFT run from the live
 * inputs: salary snapshot effective on the 1st of the month,
 * attendance events + approved leaves, the open advance, the computed
 * staff buffet balance. Recompute overwrites DRAFT lines only.
 */
export async function computeRunLines(
  db: Db,
  propertyId: number,
  run: PayrollRunRow,
  settings: HrSettings
): Promise<void> {
  // QA 2026-12-25: ACTIVE-only dropped an employee terminated
  // mid-month from a run created after his termination (final salary
  // lost), while his stale draft line survived recompute if the run
  // predated it. Eligible = active, or terminated during/after this
  // period month; hired after the period ends never belongs.
  const employees = await db
    .prepare(
      `SELECT * FROM employees WHERE property_id = ?
         AND employment_status IN ('ACTIVE', 'TERMINATED')
       ORDER BY id ASC`
    )
    .all(propertyId) as Array<{ id: number; hire_date?: string; employment_status?: string; terminated_at?: string | null; shift_name?: string; base_salary?: number; allowances_json?: string } & Record<string, unknown>>;
  // Terminated eligibility by the termination day in CAIRO, not the
  // raw UTC timestamp string: terminated Jan 1 00:30 Cairo is stored
  // Dec 31 22:30 UTC and the string compare dropped him from the
  // January run he worked the first day of (QA 2026-12-26).
  const terminatedCairoDate = (raw: string | null | undefined): string | null => {
    if (!raw) return null;
    const text = String(raw).trim();
    const ms = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(text) ? text : `${text.replace(' ', 'T')}Z`);
    return Number.isFinite(ms) ? cairoDateString(new Date(ms), settings.timezone) : null;
  };
  const eligible = employees.filter((e) => {
    if (e.hire_date && String(e.hire_date).slice(0, 10) > monthEnd(run.period_month)) return false;
    if (e.employment_status === 'TERMINATED') {
      const termDate = terminatedCairoDate(e.terminated_at);
      if (!termDate || termDate < monthStart(run.period_month)) return false;
    }
    return true;
  });
  // Prune lines of employees no longer eligible for this run.
  const eligibleIds = new Set(eligible.map((e) => e.id));
  const existingLines = await db
    .prepare('SELECT id, employee_id FROM payroll_entries WHERE property_id = ? AND run_id = ?')
    .all(propertyId, run.id) as Array<{ id: number; employee_id: number }>;
  const pruneIds = existingLines.filter((l) => !eligibleIds.has(l.employee_id)).map((l) => l.id);
  if (pruneIds.length > 0) {
    await db.prepare(`DELETE FROM payroll_entries WHERE id IN (${pruneIds.map(() => '?').join(',')})`).run(...pruneIds);
  }
  // QA 2026-12-26 (perf): every per-employee input prefetched in
  // grouped queries (salary snapshot, month attendance, advance
  // installments, late-waiver state, buffet balance, extra shifts),
  // attendance_logs synced in multi-row upserts, lines written in
  // multi-row upserts. Was ~31 statements/employee (~2,837/run);
  // the computed values are identical (fingerprint-tested).
  const empIds = eligible.map((e) => e.id);
  const salaryByEmp = await salaryOnDateBatch(db, propertyId, eligible, monthStart(run.period_month));
  const attByEmp = await computeMonthAttendanceBatch(db, propertyId, eligible as never[], run.period_month, settings);
  await syncAttendanceLogsBatch(db, propertyId, eligible.map((emp) => ({
    employeeId: emp.id,
    shiftNameFallback: emp.shift_name,
    att: attByEmp.get(emp.id)!
  })));
  const advancesByEmp = await nextInstallmentsForBatch(db, propertyId, empIds);
  const waiverByEmp = new Map<number, { late_waived?: number | boolean; late_waiver_reason?: string; late_waived_by?: number | null; late_waived_at?: string | null }>();
  if (empIds.length > 0) {
    const waiverRows = await db
      .prepare(
        `SELECT employee_id, late_waived, late_waiver_reason, late_waived_by, late_waived_at
         FROM payroll_entries WHERE property_id = ? AND period_month = ?
           AND employee_id IN (${empIds.map(() => '?').join(',')})`
      )
      .all(propertyId, run.period_month, ...empIds) as Array<{ employee_id: number; late_waived?: number | boolean; late_waiver_reason?: string; late_waived_by?: number | null; late_waived_at?: string | null }>;
    for (const r of waiverRows) waiverByEmp.set(Number(r.employee_id), r);
  }
  const buffetByEmp = settings.buffetSettleDefault === 'payroll'
    ? await staffBuffetBalances(db, propertyId, empIds)
    : null;
  const extraByEmp = await approvedExtraShiftsForMonthBatch(db, propertyId, empIds, run.period_month);

  const linesToWrite: Array<{ empId: number; values: PayrollLineValues }> = [];
  let seq = 0;
  for (const emp of eligible) {
    seq++;
    const salary = salaryByEmp.get(emp.id)!;
    const att = attByEmp.get(emp.id)!;
    const advancesDue = advancesByEmp.get(emp.id) || [];
    const advanceTotal = roundMoney(advancesDue.reduce((sum, a) => sum + a.installment, 0));
    const existingLine = waiverByEmp.get(emp.id);
    const lateWaived = existingLine?.late_waived === true || Number(existingLine?.late_waived || 0) === 1;
    const buffetBalance = buffetByEmp ? (buffetByEmp.get(emp.id)?.remaining ?? 0) : 0;
    // Shift coverage: only APPROVED extra shifts enter payroll, as
    // their own line. Their hours are excluded from hourly overtime
    // so the same hours are never paid twice.
    const extra = extraByEmp.get(emp.id) || { count: 0, amount: 0, hours: 0, nightHours: 0 };
    const overtimeHours = roundMoney(Math.max(0, att.overtimeHoursTotal - extra.hours));
    const nightHours = roundMoney(att.nightHoursTotal + extra.nightHours);
    const nightAmount = nightDifferentialAmount(settings, salary.baseSalary, nightHours);
    // Partial employment month (hired/terminated mid-month): base +
    // allowances prorate by employed calendar days / 30 — the same
    // daily rate absence and advances use. Days outside employment
    // are no longer counted absent/rest (attendanceService), so
    // without this a Dec 28 hire working 4 days drew a full month.
    // A full month is never prorated (February pays in full).
    const partialMonth = att.employedDays < att.totalDays;
    const divisor = settings.workdaysPerMonth || 30;
    const prorate = (amount: number): number =>
      partialMonth ? roundMoney(Math.min(amount, (amount / divisor) * att.employedDays)) : amount;
    const proratedBase = prorate(salary.baseSalary);
    const proratedAllowances = prorate(allowancesTotal(salary.allowancesJson));
    const line = computeSalaryLine({
      baseSalary: proratedBase,
      allowances: proratedAllowances,
      overtimeHours,
      lateDays: att.lateDays,
      earlyDays: att.earlyDays,
      absentDays: att.absentDays,
      advanceInstallment: advanceTotal,
      buffetBalance,
      extraShiftsAmount: extra.amount,
      nightDifferentialAmount: nightAmount,
      // Absence still deducts at the FULL salary's daily rate, not
      // the prorated base's (700/30 would make an absent day 23.33
      // instead of 100 for a 3000 salary hired Dec 25).
      settings: partialMonth && settings.absencePerDay == null
        ? { ...settings, absencePerDay: salary.baseSalary / divisor }
        : settings
    });
    const waivedLateAmount = lateWaived ? line.lateDeduction : 0;
    const grossSalary = roundMoney(line.gross + waivedLateAmount);
    const netSalary = roundMoney(line.net + waivedLateAmount);
    linesToWrite.push({
      empId: emp.id,
      values: {
        baseSalary: proratedBase,
        allowances: line.allowances,
        overtimeAmount: line.overtimeAmount,
        overtimeHours,
        lateMinutes: line.lateMinutes,
        lateDeduction: lateWaived ? 0 : line.lateDeduction,
        earlyDepartureDeduction: line.earlyDepartureDeduction,
        lateWaived,
        lateWaiverReason: lateWaived ? String(existingLine?.late_waiver_reason || '') : '',
        lateWaivedBy: lateWaived ? existingLine?.late_waived_by ?? null : null,
        lateWaivedAt: lateWaived ? existingLine?.late_waived_at ?? null : null,
        absentDays: att.absentDays,
        absenceDeduction: line.absenceDeduction,
        buffetDeduction: line.buffetDeduction,
        advanceInstallment: line.advanceInstallment,
        advanceId: advancesDue[0]?.advance.id ?? null,
        advanceAllocationsJson: JSON.stringify(advancesDue.map((a) => ({ advanceId: a.advance.id, voucherNumber: a.advance.voucher_number, amount: a.installment }))),
        grossSalary,
        presentDays: att.presentDays,
        restDays: att.restDays,
        paidLeaveDays: att.paidLeaveDays,
        leavePolicy: att.leavePolicy,
        shiftName: att.shiftName,
        workedHours: att.workedHoursTotal,
        extraShiftsCount: extra.count,
        extraShiftsAmount: extra.amount,
        nightHours,
        nightDifferentialAmount: nightAmount,
        netSalary,
        payslipNumber: `${run.voucher_number}/E${String(seq).padStart(2, '0')}`
      }
    });
  }
  await upsertLinesBatch(db, propertyId, run, linesToWrite, run.prepared_by);
  await recalcRunTotals(db, propertyId, run.id);
}

export async function createRun(
  db: Db,
  propertyId: number,
  periodMonth: string,
  preparedBy: AuthUser,
  notes?: string
): Promise<PayrollRunRow> {
  if (!isValidPeriodMonth(periodMonth)) throw hrError('VALIDATION_ERROR', 'الشهر لازم يكون بصيغة سنة-شهر', 400);
  // QA 2026-12-25: a future-month run (2099-01) was creatable with
  // paid rest days, then approvable/payable — future salaries,
  // advance recoveries and buffet settlements moved today.
  const settingsForMonth = await getHrSettings(db, propertyId);
  if (periodMonth > cairoToday(settingsForMonth.timezone).slice(0, 7)) {
    throw hrError('VALIDATION_ERROR', 'لا يمكن إنشاء مسير رواتب لشهر لم يبدأ بعد — المسير للشهر الحالي أو شهر فات', 400);
  }
  // A closed month never gets a new run (migration 044): reopen it
  // first (manager, reason required, audited).
  await assertMonthOpen(db, propertyId, periodMonth);
  const existing = await db
    .prepare(
      `SELECT * FROM payroll_runs WHERE property_id = ? AND period_month = ? AND status NOT IN ('REVERSED','REJECTED') ORDER BY id DESC LIMIT 1`
    )
    .get(propertyId, periodMonth) as PayrollRunRow | undefined;
  if (existing) {
    throw hrError(
      'PAYROLL_RUN_EXISTS',
      `يوجد مسير رواتب مفتوح بالفعل لشهر ${periodMonth} (${existing.voucher_number} — الحالة: ${existing.status})`,
      409
    );
  }
  const legacy = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM payroll_entries WHERE property_id = ? AND period_month = ? AND run_id IS NULL`
    )
    .get(propertyId, periodMonth) as { c: number };
  if (Number(legacy.c || 0) > 0) {
    // The old single-employee payroll already posted for this month —
    // accruing the same month again in a run would double-post.
    throw hrError(
      'PAYROLL_LEGACY_ENTRIES_EXIST',
      `يوجد ${legacy.c} قيد راتب فردي (المسار القديم) لشهر ${periodMonth} — لا يمكن إنشاء مسير لنفس الشهر حتى لا يُرحَّل الراتب مرتين`,
      409
    );
  }
  const voucher = await nextHrVoucher(db, propertyId, 'payroll_runs', 'voucher_number', 'PAY');
  const settings = await getHrSettings(db, propertyId);
  let res;
  try {
    res = await db
      .prepare(
        `INSERT INTO payroll_runs (property_id, period_month, voucher_number, status, notes, settings_snapshot, prepared_by)
         VALUES (?, ?, ?, 'DRAFT', ?, ?, ?)`
      )
      .run(propertyId, periodMonth, voucher, String(notes || ''), await hrSettingsSnapshot(db, propertyId), preparedBy.id);
  } catch (err) {
    // Concurrent create on Postgres: the partial unique index
    // (one open run per month) fires — refuse in Arabic, not a raw
    // constraint 500 (QA 2026-12-25).
    const msg = String((err as Error)?.message || '');
    if (/unique|duplicate|idx_payrun_one_open/i.test(msg)) {
      throw hrError('PAYROLL_RUN_EXISTS', `يوجد مسير رواتب مفتوح بالفعل لشهر ${periodMonth} — حدّث الصفحة لتراه`, 409);
    }
    throw err;
  }
  const run = await getRunOrThrow(db, propertyId, Number(res.lastInsertRowid));
  try {
    await computeRunLines(db, propertyId, run, settings);
  } catch (err) {
    // A failed draft must not leave a half-computed run behind.
    await db.prepare('DELETE FROM payroll_entries WHERE run_id = ?').run(run.id);
    await db.prepare('DELETE FROM payroll_runs WHERE id = ?').run(run.id);
    throw err;
  }
  await logHrArabic(db, {
    propertyId, user: preparedBy, action: 'PAYROLL_RUN_CREATED', entityType: 'PAYROLL_RUN', entityId: run.id,
    entityLabel: voucher,
    messageAr: `تم إنشاء مسير رواتب شهر ${periodMonth} (${voucher}) كمسودة`,
    after: { voucherNumber: voucher, periodMonth }
  });
  broadcastEvent(propertyId, 'PAYROLL_RUN_CREATED', { runId: run.id, voucherNumber: voucher });
  return await getRunOrThrow(db, propertyId, run.id);
}

export async function recomputeRun(db: Db, propertyId: number, runId: number, actor: AuthUser): Promise<PayrollRunRow> {
  await lockRun(db, propertyId, runId);
  const run = await getRunOrThrow(db, propertyId, runId);
  await assertMonthOpen(db, propertyId, run.period_month);
  if (run.status !== 'DRAFT') {
    throw hrError('INVALID_RUN_STATE', `لا يمكن إعادة حساب مسير ${run.voucher_number} — حالته ${run.status} (إعادة الحساب للمسودة فقط)`, 409);
  }
  // DRAFT recompute is the manager's explicit refresh: it adopts the
  // CURRENT policies and rewrites the snapshot to match the new lines.
  // Approved/paid runs never recompute (state guard above), so editing
  // policies can never change a run that was already approved.
  const settings = await getHrSettings(db, propertyId);
  await db.prepare('UPDATE payroll_runs SET settings_snapshot = ? WHERE id = ?')
    .run(JSON.stringify(settings), runId);
  await computeRunLines(db, propertyId, run, settings);
  return await getRunOrThrow(db, propertyId, runId);
}

/** DRAFT -> PENDING_APPROVAL data for the route to file the approval request. */
export async function prepareSubmit(db: Db, propertyId: number, runId: number): Promise<{ run: PayrollRunRow; netTotal: number }> {
  await lockRun(db, propertyId, runId);
  const run = await getRunOrThrow(db, propertyId, runId);
  if (run.status !== 'DRAFT') {
    throw hrError('INVALID_RUN_STATE', `لا يمكن إرسال مسير ${run.voucher_number} للاعتماد — حالته ${run.status}`, 409);
  }
  const totals = await recalcRunTotals(db, propertyId, runId);
  return { run: await getRunOrThrow(db, propertyId, runId), netTotal: totals.netTotal };
}

export async function markRunPendingApproval(db: Db, propertyId: number, runId: number, approvalRequestId: number): Promise<void> {
  const upd = await db
    .prepare(`UPDATE payroll_runs SET status = 'PENDING_APPROVAL', approval_request_id = ?, updated_at = ? WHERE id = ? AND property_id = ? AND status = 'DRAFT'`)
    .run(approvalRequestId, nowSql(), runId, propertyId);
  if (upd.changes !== 1) throw hrError('INVALID_RUN_STATE', 'تغيّرت حالة المسير أثناء الإرسال للاعتماد', 409);
}

/** Rejection side effect (called from approvalService): back to DRAFT-able REJECTED. */
export async function rejectRun(db: Db, propertyId: number, runId: number, reason: string, user: AuthUser): Promise<void> {
  await lockRun(db, propertyId, runId);
  const run = await getRunOrThrow(db, propertyId, runId);
  if (run.status !== 'PENDING_APPROVAL') return;
  const updReject = await db.prepare(`UPDATE payroll_runs SET status = 'REJECTED', updated_at = ? WHERE id = ? AND property_id = ? AND status = 'PENDING_APPROVAL'`).run(nowSql(), runId, propertyId);
  if (updReject.changes !== 1) return;
  await logHrArabic(db, {
    propertyId, user, action: 'PAYROLL_RUN_REJECTED', entityType: 'PAYROLL_RUN', entityId: run.id,
    entityLabel: run.voucher_number,
    messageAr: `تم رفض مسير رواتب شهر ${run.period_month} (${run.voucher_number}) — السبب: ${reason} — يمكن تصحيحه وإعادة إرساله`,
    reason, after: { status: 'REJECTED' }
  });
  await emitNotification(db, {
    propertyId, type: 'PAYROLL_REJECTED', severity: 'error',
    audience: { userId: run.prepared_by },
    titleAr: `تم رفض مسير الرواتب (${run.voucher_number})`, titleEn: `Payroll Run Rejected (${run.voucher_number})`,
    bodyAr: `السبب: ${reason}`, bodyEn: `Reason: ${reason}`,
    linkRoute: '/hr/payroll', entityType: 'PAYROLL_RUN', entityId: run.id,
    data: { runId: run.id, voucherNumber: run.voucher_number },
    dedupKey: `PAYROLL_REJECTED:${run.voucher_number}`
  });
}

/** A REJECTED run goes back to DRAFT for correction (rejection is not terminal). */
export async function reopenRejectedRun(db: Db, propertyId: number, runId: number, actor: AuthUser): Promise<PayrollRunRow> {
  await lockRun(db, propertyId, runId);
  const run = await getRunOrThrow(db, propertyId, runId);
  await assertMonthOpen(db, propertyId, run.period_month);
  if (run.status !== 'REJECTED') throw hrError('INVALID_RUN_STATE', `المسير ${run.voucher_number} ليس مرفوضًا (${run.status})`, 409);
  const updReopen = await db.prepare(`UPDATE payroll_runs SET status = 'DRAFT', approval_request_id = NULL, updated_at = ? WHERE id = ? AND property_id = ? AND status = 'REJECTED'`).run(nowSql(), runId, propertyId);
  if (updReopen.changes !== 1) throw hrError('INVALID_RUN_STATE', 'تغيّرت حالة المسير أثناء إعادة الفتح', 409);
  return await getRunOrThrow(db, propertyId, runId);
}

/**
 * Approval executor (called from approvalService): posts the ONE
 * accrual journal for the run — Dr 5301 Σgross / Cr 2302 Σnet +
 * 1207 Σadvance + 1203 Σbuffet — and marks the run APPROVED.
 * Idempotent: an already-APPROVED run returns its existing journal.
 */
export async function executePayrollRunApproval(
  db: Db,
  propertyId: number,
  runId: number,
  approver: AuthUser
): Promise<{ journalEntryId: number | null; journalNumber: string | null }> {
  await lockRun(db, propertyId, runId);
  const run = await getRunOrThrow(db, propertyId, runId);
  if (run.status === 'APPROVED' && run.journal_entry_id) {
    const je = await db.prepare('SELECT entry_number FROM journal_entries WHERE id = ?').get(run.journal_entry_id) as
      | { entry_number: string }
      | undefined;
    return { journalEntryId: run.journal_entry_id, journalNumber: je?.entry_number || null };
  }
  if (run.status !== 'PENDING_APPROVAL') {
    throw new AccountingError('INVALID_RUN_STATE', `المسير ${run.voucher_number} ليس في حالة انتظار الاعتماد (${run.status})`, 409);
  }
  await assertMonthOpen(db, propertyId, run.period_month);
  const lines = (await getRunLines(db, propertyId, runId)).filter((l) => !l.excluded);
  const grossTotal = roundMoney(lines.reduce((s, l) => s + Number(l.gross_salary || 0), 0));
  const netTotal = roundMoney(lines.reduce((s, l) => s + Number(l.net_salary || 0), 0));
  const advTotal = roundMoney(lines.reduce((s, l) => s + Number(l.advance_installment || 0), 0));
  const bufTotal = roundMoney(lines.reduce((s, l) => s + Number(l.buffet_deduction || 0), 0));
  // Balanced by construction (§3.2: gross − advance − buffet = net);
  // assert before insert — the trial-balance guard.
  if (toMinorUnits(grossTotal) !== toMinorUnits(roundMoney(netTotal + advTotal + bufTotal))) {
    throw new AccountingError(
      'UNBALANCED_PAYROLL',
      `مسير ${run.voucher_number} غير متوازن: إجمالي ${grossTotal} ≠ صافي ${netTotal} + سلف ${advTotal} + بوفيه ${bufTotal}`,
      409
    );
  }
  let journalEntryId: number | null = null;
  let journalNumber: string | null = null;
  if (grossTotal > 0) {
    const creditLines: Array<{ accountId: number; debit: number; credit: number; description: string; partyType?: string; partyId?: number | null }> = [];
    if (netTotal > 0) {
      creditLines.push({ accountId: await getAccountIdByRole(db, propertyId, 'SALARY_PAYABLE'), debit: 0, credit: netTotal, description: `رواتب مستحقة — ${run.voucher_number}` });
    }
    if (advTotal > 0) {
      creditLines.push({ accountId: await getAccountIdByRole(db, propertyId, 'STAFF_ADVANCES'), debit: 0, credit: advTotal, description: `استرداد سلف من مسير ${run.voucher_number}` });
    }
    if (bufTotal > 0) {
      creditLines.push({ accountId: await getAccountIdByRole(db, propertyId, 'STAFF_AR'), debit: 0, credit: bufTotal, description: `خصم بوفيه من مسير ${run.voucher_number}` });
    }
    // QA 2026-12-27: the accrual belongs to the run's month, not the
    // approval day — a December run approved Jan 5 used to land its
    // salary expense in January, overstating December profit (and
    // any December distribution) by the whole payroll. Approved
    // after month-end it dates to the month's last day (refused in
    // Arabic if that fiscal period already closed — reopen it or
    // the expense would silently move months); approved mid-month
    // it dates today, never in the future.
    const accrualDate = [await propertyToday(db, propertyId), monthEnd(run.period_month)].sort()[0];
    const je = await postJournalEntry(db, {
      propertyId,
      entryDate: accrualDate,
      sourceModule: 'HR_PAYROLL',
      sourceId: run.id,
      referenceNumber: run.voucher_number,
      description: `استحقاق رواتب شهر ${run.period_month} (${run.voucher_number}) — ${lines.length} موظف`,
      createdBy: run.prepared_by,
      approvedBy: approver.id,
      approvalRequestId: run.approval_request_id,
      lines: [
        { accountId: await getAccountIdByRole(db, propertyId, 'EXP_PAYROLL'), debit: grossTotal, credit: 0, description: `رواتب شهر ${run.period_month}`, costCenterId: await getCostCenterIdByCode(db, propertyId, 'CC-ADMIN') },
        ...creditLines
      ]
    });
    journalEntryId = je.id;
    journalNumber = je.entryNumber;
  }
  const upd = await db
    .prepare(
      `UPDATE payroll_runs SET status = 'APPROVED', journal_entry_id = ?, approved_by = ?, gross_total = ?, net_total = ?, updated_at = ?
       WHERE id = ? AND property_id = ? AND status = 'PENDING_APPROVAL'`
    )
    .run(journalEntryId, approver.id, grossTotal, netTotal, nowSql(), runId, propertyId);
  if (upd.changes !== 1) throw new AccountingError('CONCURRENT_APPROVAL', 'تغيّرت حالة المسير أثناء الاعتماد', 409);
  await db.prepare(`UPDATE payroll_entries SET status = 'APPROVED', journal_entry_id = ? WHERE run_id = ? AND (excluded IS NULL OR excluded = false)`).run(
    journalEntryId, runId
  );
  await logHrArabic(db, {
    propertyId, user: approver, action: 'PAYROLL_RUN_APPROVED', entityType: 'PAYROLL_RUN', entityId: run.id,
    entityLabel: run.voucher_number,
    messageAr: `تم اعتماد مسير رواتب شهر ${run.period_month} (${run.voucher_number}): إجمالي ${grossTotal} — صافي مستحق ${netTotal} — سلف ${advTotal} — بوفيه ${bufTotal}${journalNumber ? ` — قيد ${journalNumber}` : ''}`,
    after: { status: 'APPROVED', grossTotal, netTotal, advTotal, bufTotal, journalEntryId }
  });
  await emitNotification(db, {
    propertyId, type: 'PAYROLL_APPROVED', severity: 'success',
    audience: { userId: run.prepared_by },
    titleAr: `تم اعتماد مسير الرواتب (${run.voucher_number})`, titleEn: `Payroll Run Approved (${run.voucher_number})`,
    bodyAr: `مسير شهر ${run.period_month}: صافي مستحق ${netTotal} — جاهز للصرف.`,
    bodyEn: `Payroll for ${run.period_month}: net payable ${netTotal} — ready to pay.`,
    linkRoute: '/hr/payroll', entityType: 'PAYROLL_RUN', entityId: run.id,
    data: { runId: run.id, voucherNumber: run.voucher_number, netTotal },
    dedupKey: `PAYROLL_APPROVED:${run.voucher_number}`
  });
  broadcastEvent(propertyId, 'PAYROLL_RUN_APPROVED', { runId: run.id, voucherNumber: run.voucher_number });
  return { journalEntryId, journalNumber };
}

// ---------- buffet settlement inside the run ----------

async function settleBuffetForLine(
  db: Db,
  propertyId: number,
  run: PayrollRunRow,
  line: PayrollLineRow,
  actor: AuthUser
): Promise<void> {
  const amount = roundMoney(line.buffet_deduction);
  if (amount <= 0) return;
  const start = monthStart(run.period_month);
  const end = monthEnd(run.period_month);
  const setRes = await db
    .prepare(
      `INSERT INTO staff_buffet_settlements (property_id, employee_id, period_start, period_end, total_amount, settlement_mode, journal_entry_id, created_by)
       VALUES (?, ?, ?, ?, ?, 'PAYROLL', ?, ?)`
    )
    .run(propertyId, line.employee_id, start, end, amount, run.journal_entry_id, actor.id);
  const settlementId = Number(setRes.lastInsertRowid);
  const orders = await db
    .prepare(
      `SELECT po.id, po.total_amount,
              COALESCE((SELECT SUM(amount) FROM staff_buffet_payments WHERE pos_order_id = po.id), 0) AS paid
       FROM pos_orders po
       WHERE po.property_id = ? AND po.buyer_type = 'STAFF' AND po.staff_employee_id = ?
         AND po.payment_status = 'CHARGED_TO_ROOM' AND po.staff_pay_status = 'ON_ACCOUNT'
       ORDER BY po.id ASC`
    )
    .all(propertyId, line.employee_id) as Array<{ id: number; total_amount: number; paid: number }>;
  let remaining = amount;
  const insPay = db.prepare(
    `INSERT INTO staff_buffet_payments (property_id, employee_id, amount, payment_method, cash_box_id, container_id, settlement_id, journal_entry_id, pos_order_id, notes, created_by)
     VALUES (?, ?, ?, 'PAYROLL', NULL, NULL, ?, ?, ?, ?, ?)`
  );
  for (const order of orders) {
    if (remaining <= 0) break;
    const orderRemaining = roundMoney(Number(order.total_amount || 0) - Number(order.paid || 0));
    if (orderRemaining <= 0) continue;
    const pay = roundMoney(Math.min(orderRemaining, remaining));
    await insPay.run(propertyId, line.employee_id, pay, settlementId, run.journal_entry_id, order.id, `خصم من مسير الرواتب ${run.voucher_number}`, actor.id);
    remaining = roundMoney(remaining - pay);
    if (pay >= orderRemaining - 0.005) {
      await db.prepare(`UPDATE pos_orders SET staff_pay_status = 'SETTLED', is_archived = true, archived_at = ? WHERE id = ?`).run(nowSql(), order.id);
    }
  }
  if (remaining > 0.005) {
    // Safety net: deduction exceeded the sum of open order remainders
    // (rounding) — the lump row keeps staffBalance() exact.
    await insPay.run(propertyId, line.employee_id, remaining, settlementId, run.journal_entry_id, null, `خصم من مسير الرواتب ${run.voucher_number} (متبقٍ)`, actor.id);
  }
}

// ---------- pay ----------

async function findPaymentJournal(db: Db, propertyId: number, voucher: string): Promise<{ id: number; entry_number: string } | undefined> {
  return await db
    .prepare(
      `SELECT id, entry_number FROM journal_entries WHERE property_id = ? AND source_module = 'HR_PAYROLL_PAYMENT' AND reference_number = ? ORDER BY id DESC LIMIT 1`
    )
    .get(propertyId, voucher) as { id: number; entry_number: string } | undefined;
}

/**
 * Pay an APPROVED run, atomically: one payment journal
 * (Dr 2302 Σnet / Cr container(s)), one portion move per container,
 * advance recoveries + buffet settlements per line. Any short
 * container refuses the WHOLE run (409, nothing half-paid).
 * Idempotent: an already-PAID run returns its existing payment journal.
 */
export async function payRun(
  db: Db,
  propertyId: number,
  runId: number,
  containerId: number,
  actor: AuthUser,
  lineContainers?: Record<number, number>
): Promise<{ paymentJournalEntryId: number | null; paymentJournalNumber: string | null; alreadyPaid: boolean }> {
  await lockRun(db, propertyId, runId);
  const run = await getRunOrThrow(db, propertyId, runId);
  if (run.status === 'PAID') {
    const existing = await findPaymentJournal(db, propertyId, run.voucher_number);
    return { paymentJournalEntryId: existing?.id ?? null, paymentJournalNumber: existing?.entry_number ?? null, alreadyPaid: true };
  }
  if (run.status !== 'APPROVED') {
    throw hrError('INVALID_RUN_STATE', `لا يمكن صرف مسير ${run.voucher_number} — حالته ${run.status} (الصرف بعد الاعتماد فقط)`, 409);
  }
  await assertMonthOpen(db, propertyId, run.period_month);
  const base = await getBaseCurrency(db, propertyId);
  const lines = (await getRunLines(db, propertyId, runId)).filter((l) => !l.excluded);
  // Group net pay by container (run default, per-line override wins).
  const byContainer = new Map<number, { container: Awaited<ReturnType<typeof getContainerOrThrow>>; boxId: number; boxName: string; amount: number }>();
  const adminBoxId = await getBoxIdByDepartment(db, propertyId, 'ADMIN');
  for (const line of lines) {
    const net = roundMoney(Number(line.net_salary || 0));
    if (net <= 0) continue;
    const cid = lineContainers?.[line.id] ?? line.paid_container_id ?? Number(containerId);
    let group = byContainer.get(cid);
    if (!group) {
      const container = await getContainerOrThrow(db, propertyId, cid);
      await assertBaseCurrencyContainer(db, propertyId, container);
      const boxId = await resolvePortionBoxId(db, propertyId, container, adminBoxId);
      if (!boxId) throw hrError('CASH_BOX_NOT_FOUND', `الحاوية ${container.name_ar} غير مرتبطة بأي خزنة`, 404);
      const box = await db.prepare('SELECT name_ar FROM cash_boxes WHERE id = ? AND property_id = ?').get(boxId, propertyId) as
        | { name_ar: string }
        | undefined;
      group = { container, boxId, boxName: box?.name_ar || '', amount: 0 };
      byContainer.set(cid, group);
    }
    group.amount = roundMoney(group.amount + net);
  }
  const netTotal = roundMoney([...byContainer.values()].reduce((s, g) => s + g.amount, 0));
  // Sufficiency FIRST (all containers), before anything is written.
  for (const group of byContainer.values()) {
    const portion = await getPortionBalance(db, propertyId, group.container.id, group.boxId);
    if (portion < group.amount) {
      throw hrError(
        'INSUFFICIENT_CASH',
        `الحصة المتاحة من حاوية ${group.container.name_ar} في خزنة ${group.boxName} هي ${portion} ${group.container.currency} والمبلغ المطلوب ${group.amount} ${group.container.currency} — لم يُصرف شيء من المسير`,
        409
      );
    }
  }
  let paymentJournalEntryId: number | null = null;
  let paymentJournalNumber: string | null = null;
  if (netTotal > 0) {
    const je = await postJournalEntry(db, {
      propertyId,
      entryDate: await propertyToday(db, propertyId),
      sourceModule: 'HR_PAYROLL_PAYMENT',
      sourceId: run.id,
      referenceNumber: run.voucher_number,
      description: `صرف رواتب شهر ${run.period_month} (${run.voucher_number})`,
      createdBy: run.prepared_by,
      approvedBy: actor.id,
      lines: [
        { accountId: await getAccountIdByRole(db, propertyId, 'SALARY_PAYABLE'), debit: netTotal, credit: 0, description: `صرف رواتب — ${run.voucher_number}` },
        ...[...byContainer.values()].map((g) => ({
          accountId: g.container.account_id,
          debit: 0,
          credit: g.amount,
          description: `صرف رواتب من ${g.container.name_ar} — ${run.voucher_number}`
        }))
      ]
    });
    paymentJournalEntryId = je.id;
    paymentJournalNumber = je.entryNumber;
    for (const group of byContainer.values()) {
      await applyContainerDelta(db, propertyId, group.container, -group.amount, {
        txType: 'WITHDRAWAL',
        boxTxType: 'PAYMENT',
        description: `صرف رواتب شهر ${run.period_month} (${run.voucher_number})`,
        journalEntryId: je.id,
        boxId: group.boxId,
        referenceType: 'PAYROLL',
        referenceId: String(run.id),
        userId: actor.id
      });
    }
  }
  // Per-line effects: advance recoveries + buffet settlements.
  for (const line of lines) {
    if (Number(line.advance_installment || 0) > 0) {
      let allocations: Array<{ advanceId: number; amount: number }> = [];
      try { allocations = JSON.parse(String(line.advance_allocations_json || '[]')); } catch { allocations = []; }
      if (!allocations.length && line.advance_id) allocations = [{ advanceId: line.advance_id, amount: Number(line.advance_installment) }];
      let left = roundMoney(Number(line.advance_installment || 0));
      for (const alloc of allocations) {
        if (left <= 0) break;
        const take = roundMoney(Math.min(left, Number(alloc.amount || 0)));
        if (take > 0) await recordRecovery(db, propertyId, Number(alloc.advanceId), run.id, take);
        left = roundMoney(left - take);
      }
      if (left > 0 && allocations[0]) await recordRecovery(db, propertyId, Number(allocations[0].advanceId), run.id, left);
    }
    if (Number(line.buffet_deduction || 0) > 0) {
      await settleBuffetForLine(db, propertyId, run, line, actor);
    }
    const net = roundMoney(Number(line.net_salary || 0));
    const cid = lineContainers?.[line.id] ?? line.paid_container_id ?? Number(containerId);
    await db.prepare(
      `UPDATE payroll_entries SET status = 'PAID', paid_container_id = ?, paid_at = ? WHERE id = ? AND property_id = ?`
    ).run(net > 0 ? cid : line.paid_container_id ?? null, nowSql(), line.id, propertyId);
  }
  const updPaid = await db.prepare(
    `UPDATE payroll_runs SET status = 'PAID', paid_by = ?, paid_at = ?, updated_at = ? WHERE id = ? AND property_id = ? AND status = 'APPROVED'`
  ).run(actor.id, nowSql(), nowSql(), runId, propertyId);
  if (updPaid.changes !== 1) throw hrError('INVALID_RUN_STATE', 'تغيّرت حالة المسير أثناء الصرف', 409);
  await logHrArabic(db, {
    propertyId, user: actor, action: 'PAYROLL_RUN_PAID', entityType: 'PAYROLL_RUN', entityId: run.id,
    entityLabel: run.voucher_number,
    messageAr: `تم صرف مسير رواتب شهر ${run.period_month} (${run.voucher_number}): صافي ${netTotal} ${base}${paymentJournalNumber ? ` — قيد ${paymentJournalNumber}` : ''}`,
    after: { status: 'PAID', netTotal, paymentJournalEntryId }
  });
  await emitNotification(db, {
    propertyId, type: 'PAYROLL_PAID', severity: 'success',
    audience: { userId: run.prepared_by },
    titleAr: `تم صرف مسير الرواتب (${run.voucher_number})`, titleEn: `Payroll Run Paid (${run.voucher_number})`,
    bodyAr: `تم صرف رواتب شهر ${run.period_month}: ${netTotal} ${base}.`,
    bodyEn: `Salaries for ${run.period_month} paid: ${netTotal} ${base}.`,
    linkRoute: '/hr/payroll', entityType: 'PAYROLL_RUN', entityId: run.id,
    data: { runId: run.id, voucherNumber: run.voucher_number, netTotal },
    dedupKey: `PAYROLL_PAID:${run.voucher_number}`
  });
  broadcastEvent(propertyId, 'PAYROLL_RUN_PAID', { runId: run.id, voucherNumber: run.voucher_number });
  return { paymentJournalEntryId, paymentJournalNumber, alreadyPaid: false };
}

// ---------- reversal ----------

async function mirrorJournal(
  db: Db,
  propertyId: number,
  entryId: number,
  sourceModule: string,
  referenceNumber: string,
  actor: AuthUser,
  createdBy: number
): Promise<{ id: number; entryNumber: string }> {
  const entry = await db.prepare('SELECT * FROM journal_entries WHERE id = ? AND property_id = ?').get(entryId, propertyId) as
    | { id: number; entry_number: string; status: string }
    | undefined;
  if (!entry) throw hrError('NOT_FOUND', 'القيد الأصلي غير موجود', 404);
  const lines = await db.prepare('SELECT * FROM journal_lines WHERE journal_entry_id = ? ORDER BY id ASC').all(entryId) as Array<{
    account_id: number; cost_center_id: number | null; debit: number; credit: number; description: string; party_type: string; party_id: number | null;
  }>;
  const je = await postJournalEntry(db, {
    propertyId,
    entryDate: await propertyToday(db, propertyId),
    sourceModule,
    sourceId: entryId,
    referenceNumber,
    description: `عكس قيد ${entry.entry_number} (${referenceNumber})`,
    createdBy,
    approvedBy: actor.id,
    reversalOfEntryId: entryId,
    lines: lines.map((l) => ({
      accountId: l.account_id,
      costCenterId: l.cost_center_id,
      debit: roundMoney(Number(l.credit || 0)),
      credit: roundMoney(Number(l.debit || 0)),
      description: l.description,
      partyType: l.party_type || '',
      partyId: l.party_id
    }))
  });
  return { id: je.id, entryNumber: je.entryNumber };
}

/**
 * Reverse an APPROVED or PAID run. Posts the mirror of the accrual
 * journal (and, for a PAID run, the mirror of the payment journal
 * plus the container portions back), restores advance recoveries and
 * buffet settlements, and frees the month for a corrected re-run.
 * Idempotent: a second reverse returns the existing reversal journal.
 */
export async function reverseRun(
  db: Db,
  propertyId: number,
  runId: number,
  actor: AuthUser,
  reason?: string
): Promise<{ reversalJournalEntryId: number | null; paymentReversalJournalEntryId: number | null }> {
  await lockRun(db, propertyId, runId);
  const run = await getRunOrThrow(db, propertyId, runId);
  if (run.status === 'REVERSED') {
    const existing = await db
      .prepare(
        `SELECT id FROM journal_entries WHERE property_id = ? AND source_module = 'HR_PAYROLL_REVERSAL' AND reference_number = ? ORDER BY id DESC LIMIT 1`
      )
      .get(propertyId, `${run.voucher_number}-R`) as { id: number } | undefined;
    return { reversalJournalEntryId: existing?.id ?? null, paymentReversalJournalEntryId: null };
  }
  if (run.status !== 'APPROVED' && run.status !== 'PAID') {
    throw hrError('INVALID_RUN_STATE', `لا يمكن عكس مسير ${run.voucher_number} — حالته ${run.status} (العكس بعد الاعتماد/الصرف فقط)`, 409);
  }
  if (!reason || !String(reason).trim()) throw hrError('VALIDATION_ERROR', 'سبب العكس مطلوب', 400);
  // QA 2026-12-27: reversing a PAID run after its HR month closed
  // freed the month and returned the money while the close snapshot
  // still showed it paid. Reopen the month first (reason, audited).
  await assertMonthOpen(db, propertyId, run.period_month);
  let reversalJournalEntryId: number | null = null;
  let paymentReversalJournalEntryId: number | null = null;
  if (run.journal_entry_id) {
    const mirror = await mirrorJournal(db, propertyId, run.journal_entry_id, 'HR_PAYROLL_REVERSAL', `${run.voucher_number}-R`, actor, run.prepared_by);
    reversalJournalEntryId = mirror.id;
  }
  if (run.status === 'PAID') {
    const paymentJe = await findPaymentJournal(db, propertyId, run.voucher_number);
    if (paymentJe) {
      const mirror = await mirrorJournal(db, propertyId, paymentJe.id, 'HR_PAYROLL_REVERSAL', `${run.voucher_number}-R-PAY`, actor, run.prepared_by);
      paymentReversalJournalEntryId = mirror.id;
      // Restore the container portions the payment took.
      const lines = (await getRunLines(db, propertyId, runId)).filter((l) => !l.excluded && Number(l.net_salary || 0) > 0);
      const adminBoxId = await getBoxIdByDepartment(db, propertyId, 'ADMIN');
      const byContainer = new Map<number, number>();
      for (const line of lines) {
        const cid = Number(line.paid_container_id || 0);
        if (!cid) continue;
        byContainer.set(cid, roundMoney((byContainer.get(cid) || 0) + Number(line.net_salary || 0)));
      }
      for (const [cid, amount] of byContainer) {
        const container = await getContainerOrThrow(db, propertyId, cid);
        await applyContainerDelta(db, propertyId, container, amount, {
          txType: 'DEPOSIT',
          boxTxType: 'RECEIPT',
          description: `عكس صرف رواتب ${run.voucher_number} — ${run.period_month}`,
          journalEntryId: mirror.id,
          boxId: await resolvePortionBoxId(db, propertyId, container, adminBoxId),
          referenceType: 'PAYROLL',
          referenceId: String(run.id),
          userId: actor.id
        });
      }
    }
  }
  // Free the month + restore advances (recoveries of a REVERSED run
  // no longer count) and buffet settlements (per-order precise).
  const updReverse = await db.prepare(`UPDATE payroll_runs SET status = 'REVERSED', updated_at = ? WHERE id = ? AND property_id = ? AND status IN ('APPROVED','PAID')`).run(nowSql(), runId, propertyId);
  if (updReverse.changes !== 1) throw hrError('INVALID_RUN_STATE', 'تغيّرت حالة المسير أثناء العكس', 409);
  const affectedAdvances = await db
    .prepare(`SELECT DISTINCT advance_id FROM employee_advance_recoveries WHERE payroll_run_id = ?`)
    .all(runId) as Array<{ advance_id: number }>;
  if (run.journal_entry_id) {
    const settlements = await db
      .prepare(`SELECT id FROM staff_buffet_settlements WHERE property_id = ? AND journal_entry_id = ? AND settlement_mode = 'PAYROLL'`)
      .all(propertyId, run.journal_entry_id) as Array<{ id: number }>;
    if (settlements.length > 0) {
      const ids = settlements.map((s) => s.id);
      const placeholders = ids.map(() => '?').join(',');
      const orderIds = await db
        .prepare(`SELECT DISTINCT pos_order_id FROM staff_buffet_payments WHERE settlement_id IN (${placeholders}) AND pos_order_id IS NOT NULL`)
        .all(...ids) as Array<{ pos_order_id: number }>;
      for (const o of orderIds) {
        await db.prepare(`UPDATE pos_orders SET staff_pay_status = 'ON_ACCOUNT', is_archived = false, archived_at = NULL WHERE id = ?`).run(o.pos_order_id);
      }
      await db.prepare(`DELETE FROM staff_buffet_payments WHERE settlement_id IN (${placeholders})`).run(...ids);
      await db.prepare(`DELETE FROM staff_buffet_settlements WHERE id IN (${placeholders})`).run(...ids);
    }
  }
  for (const a of affectedAdvances) await recomputeAdvanceState(db, propertyId, a.advance_id);
  await db.prepare(
    `UPDATE payroll_entries SET status = 'DRAFT', journal_entry_id = NULL, paid_container_id = NULL, paid_at = NULL WHERE run_id = ?`
  ).run(runId);
  await logHrArabic(db, {
    propertyId, user: actor, action: 'PAYROLL_RUN_REVERSED', entityType: 'PAYROLL_RUN', entityId: run.id,
    entityLabel: run.voucher_number,
    messageAr: `تم عكس مسير رواتب شهر ${run.period_month} (${run.voucher_number}) — السبب: ${reason} — الشهر متاح الآن لمسير مصحح`,
    reason, after: { status: 'REVERSED', reversalJournalEntryId, paymentReversalJournalEntryId }
  });
  broadcastEvent(propertyId, 'PAYROLL_RUN_REVERSED', { runId: run.id, voucherNumber: run.voucher_number });
  return { reversalJournalEntryId, paymentReversalJournalEntryId };
}

// ---------- manual line correction (DRAFT only) ----------

export async function correctLine(
  db: Db,
  propertyId: number,
  runId: number,
  lineId: number,
  input: {
    reason: string;
    grossSalary?: number;
    netSalary?: number;
    allowances?: number;
    overtimeAmount?: number;
    overtimeHours?: number;
    lateMinutes?: number;
    lateDeduction?: number;
    absentDays?: number;
    absenceDeduction?: number;
    buffetDeduction?: number;
    advanceInstallment?: number;
    presentDays?: number;
    excluded?: boolean;
    paidContainerId?: number | null;
  },
  actor: AuthUser
): Promise<PayrollLineRow> {
  await lockRun(db, propertyId, runId);
  const run = await getRunOrThrow(db, propertyId, runId);
  if (run.status !== 'DRAFT') {
    throw hrError('INVALID_RUN_STATE', `لا يمكن تصحيح سطر في مسير ${run.voucher_number} — حالته ${run.status} (التصحيح للمسودة فقط)`, 409);
  }
  if (!input.reason || !String(input.reason).trim()) throw hrError('VALIDATION_ERROR', 'سبب التصحيح مطلوب', 400);
  const line = await db.prepare('SELECT * FROM payroll_entries WHERE id = ? AND run_id = ? AND property_id = ?').get(lineId, runId, propertyId) as
    | PayrollLineRow
    | undefined;
  if (!line) throw hrError('NOT_FOUND', 'سطر المسير غير موجود', 404);
  const num = (v: unknown, fallback: number): number => {
    if (v === undefined || v === null) return fallback;
    const n = parseStrictMoney(v, { allowZero: true });
    if (n === null) throw hrError('VALIDATION_ERROR', 'مبالغ التصحيح يجب أن تكون أرقامًا عادية ≥ 0 وبالقرش بالضبط');
    return n;
  };
  const next = {
    grossSalary: num(input.grossSalary, Number(line.gross_salary || 0)),
    netSalary: num(input.netSalary, Number(line.net_salary || 0)),
    advanceInstallment: num(input.advanceInstallment, Number(line.advance_installment || 0)),
    buffetDeduction: num(input.buffetDeduction, Number(line.buffet_deduction || 0))
  };
  // The line must stay consistent or the accrual journal cannot
  // balance at approve time: net = gross − advance − buffet.
  if (toMinorUnits(next.netSalary) !== toMinorUnits(roundMoney(next.grossSalary - next.advanceInstallment - next.buffetDeduction))) {
    throw hrError(
      'VALIDATION_ERROR',
      `الصافي يجب أن يساوي الإجمالي − السلفة − البوفيه (${next.grossSalary} − ${next.advanceInstallment} − ${next.buffetDeduction} = ${roundMoney(next.grossSalary - next.advanceInstallment - next.buffetDeduction)})`,
      400
    );
  }
  const before = { ...line };
  await db.prepare(
    `UPDATE payroll_entries SET
       gross_salary = ?, net_salary = ?, allowances = ?, overtime_amount = ?, overtime_hours = ?,
       late_minutes = ?, late_deduction = ?, absent_days = ?, absence_deduction = ?,
       buffet_deduction = ?, advance_installment = ?, present_days = ?, excluded = ?,
       paid_container_id = ?, deductions = ?
     WHERE id = ? AND property_id = ?`
  ).run(
    next.grossSalary, next.netSalary,
    num(input.allowances, Number(line.allowances || 0)),
    num(input.overtimeAmount, Number(line.overtime_amount || 0)),
    input.overtimeHours !== undefined ? roundMoney(Number(input.overtimeHours)) : Number(line.overtime_hours || 0),
    input.lateMinutes !== undefined ? Math.max(0, Math.floor(Number(input.lateMinutes))) : Number(line.late_minutes || 0),
    num(input.lateDeduction, Number(line.late_deduction || 0)),
    input.absentDays !== undefined ? roundMoney(Number(input.absentDays)) : Number(line.absent_days || 0),
    num(input.absenceDeduction, Number(line.absence_deduction || 0)),
    next.buffetDeduction, next.advanceInstallment,
    input.presentDays !== undefined ? roundMoney(Number(input.presentDays)) : Number(line.present_days || 0),
    input.excluded !== undefined ? Boolean(input.excluded) : Boolean(line.excluded),
    input.paidContainerId !== undefined ? (input.paidContainerId ? Number(input.paidContainerId) : null) : line.paid_container_id,
    roundMoney(num(input.lateDeduction, Number(line.late_deduction || 0)) + Number(line.early_departure_deduction || 0) + num(input.absenceDeduction, Number(line.absence_deduction || 0))),
    lineId, propertyId
  );
  await recalcRunTotals(db, propertyId, runId);
  const after = await db.prepare('SELECT * FROM payroll_entries WHERE id = ?').get(lineId) as unknown as PayrollLineRow;
  await logHrArabic(db, {
    propertyId, user: actor, action: 'PAYROLL_LINE_CORRECTED', entityType: 'PAYROLL_RUN', entityId: run.id,
    entityLabel: run.voucher_number,
    messageAr: `تم تصحيح سطر الموظف في مسير ${run.voucher_number} يدويًا — السبب: ${input.reason}`,
    reason: input.reason,
    before: { grossSalary: before.gross_salary, netSalary: before.net_salary, advanceInstallment: before.advance_installment, buffetDeduction: before.buffet_deduction },
    after: { grossSalary: after.gross_salary, netSalary: after.net_salary, advanceInstallment: after.advance_installment, buffetDeduction: after.buffet_deduction }
  });
  return after;
}

// ---------- manager late-deduction waiver (DRAFT only) ----------

/** Manager exempts one employee in one run from the late deduction.
 *  Recorded late minutes stay untouched; only the money is waived,
 *  with a mandatory reason in the audit log. */
export async function waiveLateLine(
  db: Db,
  propertyId: number,
  runId: number,
  lineId: number,
  reason: string,
  actor: AuthUser
): Promise<PayrollLineRow> {
  if (actor.roleCode !== 'HOTEL_MANAGER' && actor.roleCode !== 'SYSTEM_ADMIN') {
    throw hrError('FORBIDDEN', 'إعفاء خصم التأخير للمدير فقط', 403);
  }
  if (!String(reason || '').trim()) throw hrError('VALIDATION_ERROR', 'سبب إعفاء خصم التأخير مطلوب', 400);
  await lockRun(db, propertyId, runId);
  const run = await getRunOrThrow(db, propertyId, runId);
  if (run.status !== 'DRAFT') {
    throw hrError('INVALID_RUN_STATE', `إعفاء التأخير قبل اعتماد المسير فقط — حالة ${run.voucher_number}: ${run.status}`, 409);
  }
  const line = await db.prepare('SELECT * FROM payroll_entries WHERE id = ? AND run_id = ? AND property_id = ?').get(lineId, runId, propertyId) as PayrollLineRow | undefined;
  if (!line) throw hrError('NOT_FOUND', 'سطر المسير غير موجود', 404);
  const waivedAmount = roundMoney(Number(line.late_deduction || 0));
  await db.prepare(
    `UPDATE payroll_entries SET
       gross_salary = ?, net_salary = ?, late_deduction = 0, deductions = ?,
       late_waived = ?, late_waiver_reason = ?, late_waived_by = ?, late_waived_at = ?
     WHERE id = ? AND property_id = ?`
  ).run(
    roundMoney(Number(line.gross_salary || 0) + waivedAmount),
    roundMoney(Number(line.net_salary || 0) + waivedAmount),
    roundMoney(Number(line.absence_deduction || 0) + Number(line.early_departure_deduction || 0)),
    true, String(reason).trim(), actor.id, nowSql(), lineId, propertyId
  );
  await recalcRunTotals(db, propertyId, runId);
  const after = await db.prepare('SELECT * FROM payroll_entries WHERE id = ?').get(lineId) as unknown as PayrollLineRow;
  await logHrArabic(db, {
    propertyId, user: actor, action: 'PAYROLL_LATE_WAIVED', entityType: 'PAYROLL_RUN', entityId: run.id,
    entityLabel: run.voucher_number,
    messageAr: `المدير أعفى موظفًا من خصم التأخير ${waivedAmount} في مسير ${run.voucher_number} (دقائق التأخير المسجلة ${line.late_minutes} كما هي) — السبب: ${String(reason).trim()}`,
    reason: String(reason).trim(),
    before: { lateMinutes: line.late_minutes, lateDeduction: line.late_deduction, netSalary: line.net_salary },
    after: { lateMinutes: after.late_minutes, lateDeduction: after.late_deduction, netSalary: after.net_salary }
  });
  return after;
}

// ---------- read helpers ----------

export async function getRunDetail(db: Db, propertyId: number, runId: number) {
  const run = await getRunOrThrow(db, propertyId, runId);
  const lines = await Promise.all((await getRunLines(db, propertyId, runId)).map(async (l) => {
    const emp = l as PayrollLineRow & { full_name: string; employee_code: string; department: string };
    // Buffet remainder: the live balance minus this run's deduction
    // (before pay); after pay the live balance already excludes it.
    const live = (await staffBuffetBalance(db, propertyId, l.employee_id)).remaining;
    const buffetRemaining = run.status === 'PAID'
      ? live
      : roundMoney(Math.max(0, live - Number(l.buffet_deduction || 0)));
    return { ...emp, buffetRemaining };
  }));
  return { run, lines };
}

export async function getPayslip(db: Db, propertyId: number, runId: number, employeeId: number) {
  const run = await getRunOrThrow(db, propertyId, runId);
  const line = await db
    .prepare(`SELECT * FROM payroll_entries WHERE run_id = ? AND employee_id = ? AND property_id = ?`)
    .get(runId, employeeId, propertyId) as PayrollLineRow | undefined;
  if (!line) throw hrError('NOT_FOUND', 'لا يوجد سطر لهذا الموظف في المسير', 404);
  const emp = await getEmployeeOrThrow(db, propertyId, employeeId);
  let allocations: Array<{ advanceId: number; voucherNumber?: string; amount: number }> = [];
  try { allocations = JSON.parse(String(line.advance_allocations_json || '[]')); } catch { allocations = []; }
  if (!allocations.length && line.advance_id) allocations = [{ advanceId: line.advance_id, amount: Number(line.advance_installment || 0) }];
  const advances = [] as Array<{ id: number; voucher_number: string; amount: number; remaining: number; deducted: number }>;
  for (const alloc of allocations) {
    const row = await db.prepare('SELECT id, voucher_number, amount, remaining FROM employee_advances WHERE id = ?').get(Number(alloc.advanceId)) as
      | { id: number; voucher_number: string; amount: number; remaining: number }
      | undefined;
    if (row) advances.push({ ...row, deducted: roundMoney(Number(alloc.amount || 0)) });
  }
  const advance = advances[0] ?? null;
  let settingsSnapshot: HrSettings | null = null;
  try {
    settingsSnapshot = JSON.parse(run.settings_snapshot || '{}') as HrSettings;
  } catch {
    settingsSnapshot = null;
  }
  return {
    run: { id: run.id, periodMonth: run.period_month, voucherNumber: run.voucher_number, status: run.status },
    employee: { id: emp.id, employeeCode: emp.employee_code, fullName: emp.full_name, department: emp.department, jobTitle: emp.job_title },
    line,
    advance,
    advances,
    settingsSnapshot,
    baseCurrency: await getBaseCurrency(db, propertyId)
  };
}

/** Points leaderboard — one query, SUM over the append-only ledger. */
export async function pointsLeaderboard(
  db: Db,
  propertyId: number,
  period: 'day' | 'week' | 'month' | 'all'
): Promise<Array<{ employeeId: number; fullName: string; employeeCode: string; department: string; points: number; byType: Array<{ eventType: string; points: number }> }>> {
  const today = formatDateISO();
  const month = today.slice(0, 7);
  let where = '';
  let params: Array<string | number> = [propertyId];
  if (period === 'day') {
    where = 'AND period_day = ?';
    params.push(today);
  } else if (period === 'week') {
    const d = new Date(`${today}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 6);
    where = 'AND period_day >= ?';
    params.push(d.toISOString().slice(0, 10));
  } else if (period === 'month') {
    where = 'AND period_day >= ? AND period_day < ?';
    params.push(`${month}-01`, nextMonthStart(month));
  }
  const rows = await db
    .prepare(
      `SELECT l.employee_id, e.full_name, e.employee_code, e.department, COALESCE(SUM(l.points), 0) AS points
       FROM housekeeping_points_ledger l JOIN employees e ON e.id = l.employee_id
       WHERE l.property_id = ? ${where}
       GROUP BY l.employee_id, e.full_name, e.employee_code, e.department ORDER BY points DESC`
    )
    .all(...params) as Array<{ employee_id: number; full_name: string; employee_code: string; department: string; points: number }>;
  return await Promise.all(rows.map(async (r) => {
    const byType = await db
      .prepare(
        `SELECT event_type, COALESCE(SUM(points), 0) AS points FROM housekeeping_points_ledger
         WHERE property_id = ? AND employee_id = ? ${where} GROUP BY event_type ORDER BY points DESC`
      )
      .all(propertyId, r.employee_id, ...params.slice(1)) as Array<{ event_type: string; points: number }>;
    return {
      employeeId: r.employee_id,
      fullName: r.full_name,
      employeeCode: r.employee_code,
      department: r.department,
      points: Number(r.points || 0),
      byType: byType.map((b) => ({ eventType: b.event_type, points: Number(b.points || 0) }))
    };
  }));
}
