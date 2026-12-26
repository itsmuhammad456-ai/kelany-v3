import { formatDateISO, parseStrictMoney, roundMoney } from '../utils/crypto.ts';
import { isPostgres, type Db } from '../db/database.ts';
import { type AuthUser } from '../middleware/auth.ts';
import { AccountingError, getAccountIdByRole, postJournalEntry } from './accountingService.ts';
import {
  applyContainerDelta,
  getContainerOrThrow,
  getPortionBalance,
  resolvePortionBoxId
} from './cashContainerService.ts';
import { getBaseCurrency } from './fxService.ts';
import {
  assertBaseCurrencyContainer,
  cairoToday,
  getEmployeeOrThrow,
  getHrSettings,
  hrError,
  isValidDateString,
  logHrArabic,
  monthEnd,
  monthStart,
  nextHrVoucher,
  nowSql,
  salaryOnDate
} from './hrService.ts';
import { computeMonthAttendance, type MonthAttendance } from './attendanceService.ts';
import { emitNotification } from './notificationService.ts';
import { broadcastEvent } from '../ws.ts';

export interface AdvanceRow {
  id: number;
  property_id: number;
  voucher_number: string;
  employee_id: number;
  amount: number;
  installments: number;
  installment_amount: number;
  installments_paid: number;
  remaining: number;
  reason: string;
  status: string;
  approval_request_id: number | null;
  disbursed_at: string | null;
  disbursed_by: number | null;
  disbursed_container_id: number | null;
  disbursed_journal_entry_id: number | null;
  requested_by: number;
  earned_period_month?: string;
  earned_days_at_request?: number;
  earned_cap_amount?: number;
  taken_before_amount?: number;
  cap_override?: number | boolean;
  cap_override_reason?: string;
  rejection_reason: string;
  created_at: string;
}

export async function getAdvanceOrThrow(db: Db, propertyId: number, advanceId: number): Promise<AdvanceRow> {
  const row = await db.prepare('SELECT * FROM employee_advances WHERE id = ? AND property_id = ?').get(advanceId, propertyId) as AdvanceRow | undefined;
  if (!row) throw hrError('NOT_FOUND', 'السلفة غير موجودة', 404);
  return row;
}

/** The employee's open advance (DISBURSED/RECOVERING), if any. */
export async function openAdvanceFor(db: Db, propertyId: number, employeeId: number): Promise<AdvanceRow | undefined> {
  return await db
    .prepare(
      `SELECT * FROM employee_advances
       WHERE property_id = ? AND employee_id = ? AND status IN ('DISBURSED','RECOVERING')
       ORDER BY id ASC LIMIT 1`
    )
    .get(propertyId, employeeId) as AdvanceRow | undefined;
}

/** Next installment due this run: last installment absorbs rounding (== remaining). */
export async function nextInstallmentFor(
  db: Db,
  propertyId: number,
  employeeId: number
): Promise<{ advance: AdvanceRow; installment: number } | null> {
  const adv = await openAdvanceFor(db, propertyId, employeeId);
  if (!adv) return null;
  const remaining = roundMoney(adv.remaining);
  if (remaining <= 0) return null;
  const isLast = adv.installments_paid + 1 >= adv.installments;
  const installment = isLast ? remaining : roundMoney(Math.min(adv.installment_amount, remaining));
  return { advance: adv, installment };
}

/** Every open advance's installment due this run (oldest first).
 *  Earned-days advances are single-installment, so month-end deducts
 *  everything drawn; older multi-installment advances keep theirs. */
export async function nextInstallmentsFor(
  db: Db,
  propertyId: number,
  employeeId: number
): Promise<Array<{ advance: AdvanceRow; installment: number }>> {
  const rows = await db
    .prepare(
      `SELECT * FROM employee_advances
       WHERE property_id = ? AND employee_id = ? AND status IN ('DISBURSED','RECOVERING')
       ORDER BY id ASC`
    )
    .all(propertyId, employeeId) as unknown as AdvanceRow[];
  return installmentsFromRows(rows);
}

function installmentsFromRows(
  rows: AdvanceRow[]
): Array<{ advance: AdvanceRow; installment: number }> {
  const out: Array<{ advance: AdvanceRow; installment: number }> = [];
  for (const adv of rows) {
    const remaining = roundMoney(adv.remaining);
    if (remaining <= 0) continue;
    const isLast = adv.installments_paid + 1 >= adv.installments;
    out.push({ advance: adv, installment: isLast ? remaining : roundMoney(Math.min(adv.installment_amount, remaining)) });
  }
  return out;
}

/** Batched twin of nextInstallmentsFor (QA 2026-12-26 perf): one
 *  grouped query for the whole payroll run. Identical installments. */
export async function nextInstallmentsForBatch(
  db: Db,
  propertyId: number,
  employeeIds: number[]
): Promise<Map<number, Array<{ advance: AdvanceRow; installment: number }>>> {
  const out = new Map<number, Array<{ advance: AdvanceRow; installment: number }>>();
  const ids = [...new Set(employeeIds.map(Number).filter((n) => n > 0))];
  for (const id of ids) out.set(id, []);
  if (ids.length === 0) return out;
  const rows = await db
    .prepare(
      `SELECT * FROM employee_advances
       WHERE property_id = ? AND employee_id IN (${ids.map(() => '?').join(',')})
         AND status IN ('DISBURSED','RECOVERING')
       ORDER BY employee_id ASC, id ASC`
    )
    .all(propertyId, ...ids) as unknown as AdvanceRow[];
  const byEmp = new Map<number, AdvanceRow[]>();
  for (const r of rows) {
    const list = byEmp.get(Number(r.employee_id)) || [];
    list.push(r);
    byEmp.set(Number(r.employee_id), list);
  }
  for (const [id, list] of byEmp) out.set(id, installmentsFromRows(list));
  return out;
}

export interface AdvanceEligibility {
  employeeId: number;
  periodMonth: string;
  asOfDate: string;
  enabled: boolean;
  baseSalary: number;
  divisor: number;
  dailyRate: number;
  attendedDays: number;
  earnedCap: number;
  takenThisMonth: number;
  remaining: number;
  canExceedCap: boolean;
}

/** Earned-days cap: (base ÷ divisor) × days actually attended so far
 *  this month − advances already taken this month (pending counts, so
 *  two requests cannot each pass against the same earned money). */
export async function advanceEligibility(
  db: Db,
  propertyId: number,
  employeeId: number,
  user?: AuthUser,
  asOfDate?: string,
  // QA 2026-12-25 (perf): callers that already computed this
  // employee's month attendance (manager summary) pass it in instead
  // of paying a second identical computation per employee.
  // QA 2026-12-26 (perf): the manager summary also prefetches the
  // employee row, settings, salary snapshot and taken-this-month
  // grouped total for the whole team — same values, no per-employee
  // queries left.
  precomputed?: {
    att: MonthAttendance;
    emp?: { base_salary?: number };
    settings?: Awaited<ReturnType<typeof getHrSettings>>;
    salaryBase?: number;
    takenThisMonth?: number;
  }
): Promise<AdvanceEligibility> {
  const emp = precomputed?.emp ?? await getEmployeeOrThrow(db, propertyId, employeeId);
  const settings = precomputed?.settings ?? await getHrSettings(db, propertyId);
  const today = asOfDate && isValidDateString(asOfDate) ? asOfDate : cairoToday(settings.timezone);
  const periodMonth = today.slice(0, 7);
  const salary = precomputed?.salaryBase !== undefined
    ? { baseSalary: precomputed.salaryBase }
    : await salaryOnDate(db, propertyId, employeeId, today);
  const baseSalary = roundMoney(salary.baseSalary || Number(emp.base_salary || 0));
  const divisor = Math.max(1, settings.advanceEarnedDayDivisor || 30);
  const dailyRate = roundMoney(baseSalary / divisor);
  const att = precomputed && precomputed.att.periodMonth === periodMonth && precomputed.att.employeeId === employeeId
    ? precomputed.att
    : await computeMonthAttendance(db, propertyId, employeeId, periodMonth, settings);
  const attendedDays = att.days.filter(
    (d) => d.date <= today && !!d.checkInAt && (d.status === 'PRESENT' || d.status === 'LATE')
  ).length;
  const earnedCap = settings.advanceEarnedCapEnabled
    ? roundMoney((baseSalary / divisor) * attendedDays)
    : roundMoney(settings.advanceMaxMonths * baseSalary);
  // Month match as a half-open range, not substr(timestamp):
  // substr(timestamptz,1,7) does not exist on Postgres (42883 —
  // advance eligibility 500'd on PG, track E). Text bounds compare
  // correctly on both backends.
  const [py, pm] = periodMonth.split('-').map(Number);
  const nextMonth = pm === 12 ? `${py + 1}-01` : `${py}-${String(pm + 1).padStart(2, '0')}`;
  const takenThisMonth = precomputed?.takenThisMonth !== undefined
    ? roundMoney(precomputed.takenThisMonth)
    : roundMoney(Number((await db
        .prepare(
          `SELECT COALESCE(SUM(amount), 0) AS total FROM employee_advances
           WHERE property_id = ? AND employee_id = ?
             AND status IN ('PENDING_APPROVAL','APPROVED','DISBURSED','RECOVERING','SETTLED')
             AND (earned_period_month = ?
                  OR ((earned_period_month IS NULL OR earned_period_month = '')
                      AND COALESCE(disbursed_at, created_at) >= ?
                      AND COALESCE(disbursed_at, created_at) < ?))`
        )
        .get(propertyId, employeeId, periodMonth, `${periodMonth}-01`, `${nextMonth}-01`) as { total: number }).total || 0));
  return {
    employeeId,
    periodMonth,
    asOfDate: today,
    enabled: settings.advanceEarnedCapEnabled,
    baseSalary,
    divisor,
    dailyRate,
    attendedDays,
    earnedCap,
    takenThisMonth,
    remaining: roundMoney(Math.max(0, earnedCap - takenThisMonth)),
    canExceedCap: !!user && (user.roleCode === 'HOTEL_MANAGER' || user.roleCode === 'SYSTEM_ADMIN' || user.permissions.includes('hr.advances.exceed_cap'))
  };
}

/**
 * Recompute remaining / installments_paid / status from the recovery
 * rows of NON-reversed runs only — so a reversed run restores the
 * advance exactly. Only touches DISBURSED/RECOVERING/SETTLED rows.
 */
export async function recomputeAdvanceState(db: Db, propertyId: number, advanceId: number): Promise<void> {
  const adv = await getAdvanceOrThrow(db, propertyId, advanceId);
  if (!['DISBURSED', 'RECOVERING', 'SETTLED'].includes(adv.status)) return;
  const agg = await db
    .prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(r.amount), 0) AS total
       FROM employee_advance_recoveries r
       JOIN payroll_runs pr ON pr.id = r.payroll_run_id
       WHERE r.advance_id = ? AND pr.status != 'REVERSED'`
    )
    .get(advanceId) as { cnt: number; total: number };
  const recovered = roundMoney(Number(agg.total || 0));
  const remaining = roundMoney(Math.max(0, adv.amount - recovered));
  const paid = Number(agg.cnt || 0);
  const status = remaining <= 0 ? 'SETTLED' : paid > 0 ? 'RECOVERING' : 'DISBURSED';
  await db.prepare(
    `UPDATE employee_advances SET remaining = ?, installments_paid = ?, status = ? WHERE id = ? AND property_id = ?`
  ).run(remaining, paid, status, advanceId, propertyId);
}

export async function recordRecovery(
  db: Db,
  propertyId: number,
  advanceId: number,
  runId: number,
  amount: number
): Promise<void> {
  const amt = roundMoney(amount);
  if (amt <= 0) return;
  await db.prepare(
    `INSERT INTO employee_advance_recoveries (property_id, advance_id, payroll_run_id, amount) VALUES (?, ?, ?, ?)`
  ).run(propertyId, advanceId, runId, amt);
  await recomputeAdvanceState(db, propertyId, advanceId);
}

/** Request — creates the PENDING_APPROVAL row + voucher. The route then creates the approval request. */
export async function requestAdvance(
  db: Db,
  propertyId: number,
  input: { employeeId: number; amount: unknown; installments?: number; reason?: string; capOverrideReason?: string; asOfDate?: string },
  requester: AuthUser
): Promise<AdvanceRow> {
  const emp = await getEmployeeOrThrow(db, propertyId, input.employeeId);
  if (emp.employment_status !== 'ACTIVE' || !emp.is_active) {
    throw hrError('EMPLOYEE_INACTIVE', 'الموظف غير نشط', 409);
  }
  // Postgres (live): two simultaneous requests for the same employee
  // would both read takenThisMonth before either inserts and both pass
  // the earned cap. Lock the employee row for this transaction so the
  // cap check + insert serialize. SQLite already serializes writers.
  if (isPostgres()) {
    await db.prepare('SELECT id FROM employees WHERE id = ? AND property_id = ? FOR UPDATE').get(emp.id, propertyId);
  }
  const rawInstallments = input.installments === undefined || input.installments === null ? 1 : Number(input.installments);
  if (!Number.isInteger(rawInstallments) || rawInstallments < 1) {
    throw hrError('VALIDATION_ERROR', 'عدد الأقساط يجب أن يكون رقمًا صحيحًا أكبر من صفر');
  }
  const settings = await getHrSettings(db, propertyId);
  const amount = parseStrictMoney(input.amount);
  if (amount === null) throw hrError('VALIDATION_ERROR', 'مبلغ السلفة يجب أن يكون رقمًا أكبر من صفر وبالقرش بالضبط');
  const cap = roundMoney(settings.advanceMaxMonths * Number(emp.base_salary));
  if (amount > cap) {
    throw hrError(
      'ADVANCE_OVER_CAP',
      `مبلغ السلفة ${amount} يتجاوز الحد المسموح (${settings.advanceMaxMonths} × الراتب الأساسي = ${cap})`,
      409
    );
  }
  const eligibility = await advanceEligibility(db, propertyId, emp.id, requester, input.asOfDate);
  const overrideReason = String(input.capOverrideReason || '').trim();
  const exceedsEarnedCap = settings.advanceEarnedCapEnabled && roundMoney(eligibility.takenThisMonth + amount) > eligibility.earnedCap;
  if (exceedsEarnedCap && !eligibility.canExceedCap) {
    throw hrError(
      'ADVANCE_OVER_EARNED_CAP',
      `السلفة تتجاوز المستحق عن أيام الحضور: الراتب ${eligibility.baseSalary} ÷ ${eligibility.divisor} × ${eligibility.attendedDays} يوم حضور = ${eligibility.earnedCap}، والمسحوب هذا الشهر ${eligibility.takenThisMonth}، والمتبقي ${eligibility.remaining} — التجاوز يحتاج صلاحية «تجاوز حد السلفة المستحقة»`,
      409
    );
  }
  if (exceedsEarnedCap && !overrideReason) {
    throw hrError('ADVANCE_CAP_OVERRIDE_REASON_REQUIRED', 'تجاوز حد السلفة المستحقة يحتاج سببًا مسجلًا', 400);
  }
  const capOverride = exceedsEarnedCap && eligibility.canExceedCap;
  if (settings.advanceEarnedCapEnabled && !capOverride && rawInstallments > 1) {
    throw hrError('ADVANCE_EARNED_SINGLE_INSTALLMENT', 'سلفة الراتب المستحق تُخصم كاملة من مرتب آخر الشهر — قسط واحد فقط', 409);
  }
  const installments = Math.min(rawInstallments, settings.advanceMaxInstallments);
  if (rawInstallments > settings.advanceMaxInstallments) {
    throw hrError(
      'ADVANCE_TOO_MANY_INSTALLMENTS',
      `عدد الأقساط يتجاوز الحد المسموح (${settings.advanceMaxInstallments})`,
      409
    );
  }
  if (!settings.advanceAllowMultiple && !settings.advanceEarnedCapEnabled) {
    const open = await openAdvanceFor(db, propertyId, emp.id);
    if (open) {
      throw hrError(
        'ADVANCE_ALREADY_OPEN',
        `للموظف سلفة مفتوحة بالفعل (${open.voucher_number} — متبقٍ ${open.remaining}) — لا يمكن طلب سلفة ثانية قبل تسويتها`,
        409
      );
    }
  }
  const voucher = await nextHrVoucher(db, propertyId, 'employee_advances', 'voucher_number', 'ADV');
  const installmentAmount = roundMoney(amount / installments);
  const res = await db
    .prepare(
      `INSERT INTO employee_advances (property_id, voucher_number, employee_id, amount, installments, installment_amount, remaining, reason, status, requested_by, earned_period_month, earned_days_at_request, earned_cap_amount, taken_before_amount, cap_override, cap_override_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(propertyId, voucher, emp.id, amount, installments, installmentAmount, amount, String(input.reason || ''), requester.id,
      eligibility.periodMonth, eligibility.attendedDays, eligibility.earnedCap, eligibility.takenThisMonth, capOverride ? true : false, capOverride ? overrideReason : '');
  const id = Number(res.lastInsertRowid);
  const adv = await getAdvanceOrThrow(db, propertyId, id);
  await emitNotification(db, {
    propertyId,
    type: 'ADVANCE_REQUESTED',
    audience: { roleCode: 'HOTEL_MANAGER' },
    titleAr: `طلب سلفة جديد (${voucher})`,
    titleEn: `New Advance Request (${voucher})`,
    bodyAr: `الموظف ${emp.full_name} طلب سلفة ${amount} على ${installments} قسط — المستحق عن ${eligibility.attendedDays} يوم حضور ${eligibility.earnedCap} والمسحوب قبلها ${eligibility.takenThisMonth}${capOverride ? ` — تجاوز للحد بصلاحية، السبب: ${overrideReason}` : ''} — ${String(input.reason || '')}`,
    bodyEn: `${emp.full_name} requested an advance of ${amount} in ${installments} installments`,
    linkRoute: '/approvals',
    entityType: 'EMPLOYEE_ADVANCE',
    entityId: id,
    data: { advanceId: id, voucherNumber: voucher, amount, installments },
    dedupKey: `ADVANCE:${voucher}`
  });
  await logHrArabic(db, {
    propertyId, user: requester, action: 'ADVANCE_REQUESTED', entityType: 'EMPLOYEE_ADVANCE', entityId: id,
    entityLabel: voucher, messageAr: `تم طلب سلفة ${voucher} للموظف ${emp.full_name} بقيمة ${amount} على ${installments} قسط — ${String(input.reason || '')}`,
    reason: capOverride ? overrideReason : undefined,
    after: { voucherNumber: voucher, amount, installments, attendedDays: eligibility.attendedDays, earnedCap: eligibility.earnedCap, takenBefore: eligibility.takenThisMonth, capOverride, capOverrideReason: capOverride ? overrideReason : '' }
  });
  return adv;
}

/** Approval executor (called from approvalService): PENDING_APPROVAL -> APPROVED. No money moves. */
export async function executeAdvanceApproval(
  db: Db,
  propertyId: number,
  advanceId: number,
  approver: AuthUser
): Promise<{ advanceId: number; voucherNumber: string }> {
  const adv = await getAdvanceOrThrow(db, propertyId, advanceId);
  if (adv.status === 'APPROVED') return { advanceId: adv.id, voucherNumber: adv.voucher_number };
  if (adv.status !== 'PENDING_APPROVAL') {
    throw new AccountingError('INVALID_ADVANCE_STATE', `السلفة ${adv.voucher_number} ليست في حالة انتظار الاعتماد (${adv.status})`, 409);
  }
  const upd = await db
    .prepare(`UPDATE employee_advances SET status = 'APPROVED' WHERE id = ? AND property_id = ? AND status = 'PENDING_APPROVAL'`)
    .run(advanceId, propertyId);
  if (upd.changes !== 1) throw new AccountingError('CONCURRENT_APPROVAL', 'تغيّرت حالة السلفة أثناء الاعتماد', 409);
  const emp = await getEmployeeOrThrow(db, propertyId, adv.employee_id);
  await logHrArabic(db, {
    propertyId, user: approver, action: 'ADVANCE_APPROVED', entityType: 'EMPLOYEE_ADVANCE', entityId: adv.id,
    entityLabel: adv.voucher_number, messageAr: `تم اعتماد سلفة ${adv.voucher_number} للموظف ${emp.full_name} بقيمة ${adv.amount} — بانتظار الصرف`,
    after: { status: 'APPROVED', amount: adv.amount }
  });
  await emitNotification(db, {
    propertyId, type: 'ADVANCE_DECIDED', severity: 'success', audience: { userId: adv.requested_by },
    titleAr: `تم اعتماد السلفة (${adv.voucher_number})`, titleEn: `Advance Approved (${adv.voucher_number})`,
    bodyAr: `تم اعتماد سلفة ${adv.amount} للموظف ${emp.full_name} — بانتظار الصرف.`,
    bodyEn: `Advance of ${adv.amount} for ${emp.full_name} approved — awaiting disbursement.`,
    linkRoute: '/hr/advances', entityType: 'EMPLOYEE_ADVANCE', entityId: adv.id,
    data: { advanceId: adv.id, voucherNumber: adv.voucher_number },
    dedupKey: `ADVANCE_DECIDED:${adv.voucher_number}`
  });
  return { advanceId: adv.id, voucherNumber: adv.voucher_number };
}

/** Rejection side effect (called from approvalService): PENDING_APPROVAL -> REJECTED. Nothing moves. */
export async function rejectAdvance(db: Db, propertyId: number, advanceId: number, reason: string, user: AuthUser): Promise<void> {
  const adv = await getAdvanceOrThrow(db, propertyId, advanceId);
  if (adv.status !== 'PENDING_APPROVAL') return;
  await db.prepare(
    `UPDATE employee_advances SET status = 'REJECTED', rejection_reason = ? WHERE id = ? AND property_id = ? AND status = 'PENDING_APPROVAL'`
  ).run(reason, advanceId, propertyId);
  await logHrArabic(db, {
    propertyId, user, action: 'ADVANCE_REJECTED', entityType: 'EMPLOYEE_ADVANCE', entityId: adv.id,
    entityLabel: adv.voucher_number, messageAr: `تم رفض سلفة ${adv.voucher_number} بقيمة ${adv.amount} — السبب: ${reason}`,
    reason, after: { status: 'REJECTED' }
  });
}

/**
 * Disburse — APPROVED -> DISBURSED. One balanced journal
 * (Dr 1207 / Cr container) + one portion move out of the container's
 * primary box. Refuses 409 naming the available amount when short.
 * Caller owns the transaction.
 */
export async function disburseAdvance(
  db: Db,
  propertyId: number,
  advanceId: number,
  containerId: number,
  actor: AuthUser
): Promise<{ journalEntryId: number; journalNumber: string }> {
  const adv = await getAdvanceOrThrow(db, propertyId, advanceId);
  if (adv.status !== 'APPROVED') {
    throw hrError('INVALID_ADVANCE_STATE', `السلفة ${adv.voucher_number} ليست في حالة معتمدة بانتظار الصرف (${adv.status})`, 409);
  }
  const base = await getBaseCurrency(db, propertyId);
  const container = await getContainerOrThrow(db, propertyId, Number(containerId));
  await assertBaseCurrencyContainer(db, propertyId, container);
  const amount = roundMoney(adv.amount);
  const portionBoxId = await resolvePortionBoxId(db, propertyId, container, null);
  if (!portionBoxId) throw hrError('CASH_BOX_NOT_FOUND', `الحاوية ${container.name_ar} غير مرتبطة بأي خزنة`, 404);
  const box = await db.prepare('SELECT name_ar FROM cash_boxes WHERE id = ? AND property_id = ?').get(portionBoxId, propertyId) as
    | { name_ar: string }
    | undefined;
  const portion = await getPortionBalance(db, propertyId, container.id, portionBoxId);
  if (portion < amount) {
    throw hrError(
      'INSUFFICIENT_CASH',
      `الحصة المتاحة من حاوية ${container.name_ar} في خزنة ${box?.name_ar || ''} هي ${portion} ${container.currency} والمبلغ المطلوب ${amount} ${container.currency}`,
      409
    );
  }
  const emp = await getEmployeeOrThrow(db, propertyId, adv.employee_id);
  // QA 2026-12-25: an advance approved before termination was still
  // disbursable after it — money out with no salary to recover from.
  if (emp.employment_status !== 'ACTIVE' || !emp.is_active) {
    throw hrError('EMPLOYEE_INACTIVE', `الموظف ${emp.full_name} غير نشط (منتهية خدمته) — لا يمكن صرف السلفة، ألغها وسوِّ مستحقاته نهائيًا`, 409);
  }
  const je = await postJournalEntry(db, {
    propertyId,
    entryDate: formatDateISO(),
    sourceModule: 'HR_ADVANCE',
    sourceId: adv.id,
    referenceNumber: adv.voucher_number,
    description: `صرف سلفة ${adv.voucher_number} للموظف ${emp.full_name}`,
    createdBy: adv.requested_by,
    approvedBy: actor.id,
    lines: [
      { accountId: await getAccountIdByRole(db, propertyId, 'STAFF_ADVANCES'), debit: amount, credit: 0, description: `سلفة ${adv.voucher_number} — ${emp.full_name}`, partyType: 'EMPLOYEE', partyId: emp.id },
      { accountId: container.account_id, debit: 0, credit: amount, description: adv.voucher_number, partyType: 'EMPLOYEE', partyId: emp.id }
    ]
  });
  await applyContainerDelta(db, propertyId, container, -amount, {
    txType: 'WITHDRAWAL',
    boxTxType: 'PAYMENT',
    description: `صرف سلفة ${adv.voucher_number} — ${emp.full_name}`,
    journalEntryId: je.id,
    boxId: portionBoxId,
    referenceType: 'ADVANCE',
    referenceId: String(adv.id),
    userId: actor.id
  });
  const upd = await db
    .prepare(
      `UPDATE employee_advances
       SET status = 'DISBURSED', disbursed_at = ?, disbursed_by = ?, disbursed_container_id = ?, disbursed_journal_entry_id = ?
       WHERE id = ? AND property_id = ? AND status = 'APPROVED'`
    )
    .run(nowSql(), actor.id, container.id, je.id, adv.id, propertyId);
  if (upd.changes !== 1) throw new AccountingError('CONCURRENT_APPROVAL', 'تغيّرت حالة السلفة أثناء الصرف', 409);
  await logHrArabic(db, {
    propertyId, user: actor, action: 'ADVANCE_DISBURSED', entityType: 'EMPLOYEE_ADVANCE', entityId: adv.id,
    entityLabel: adv.voucher_number,
    messageAr: `تم صرف سلفة ${adv.voucher_number} للموظف ${emp.full_name} بقيمة ${amount} ${base} من حاوية ${container.name_ar} (خزنة ${box?.name_ar || ''}) — قيد ${je.entryNumber}`,
    after: { status: 'DISBURSED', amount, journalEntryId: je.id, journalNumber: je.entryNumber }
  });
  broadcastEvent(propertyId, 'ADVANCE_DISBURSED', { advanceId: adv.id, voucherNumber: adv.voucher_number });
  return { journalEntryId: je.id, journalNumber: je.entryNumber };
}

/** Early cash settlement — employee pays the remainder in cash: Dr container / Cr 1207, status SETTLED. */
export async function settleAdvanceEarly(
  db: Db,
  propertyId: number,
  advanceId: number,
  containerId: number,
  actor: AuthUser
): Promise<{ journalEntryId: number; journalNumber: string }> {
  const adv = await getAdvanceOrThrow(db, propertyId, advanceId);
  if (!['DISBURSED', 'RECOVERING'].includes(adv.status)) {
    throw hrError('INVALID_ADVANCE_STATE', `السلفة ${adv.voucher_number} لا يمكن تسويتها مبكرًا في حالتها الحالية (${adv.status})`, 409);
  }
  const remaining = roundMoney(adv.remaining);
  if (remaining <= 0) throw hrError('INVALID_ADVANCE_STATE', `السلفة ${adv.voucher_number} مسددة بالكامل بالفعل`, 409);
  const container = await getContainerOrThrow(db, propertyId, Number(containerId));
  await assertBaseCurrencyContainer(db, propertyId, container);
  const emp = await getEmployeeOrThrow(db, propertyId, adv.employee_id);
  const je = await postJournalEntry(db, {
    propertyId,
    entryDate: formatDateISO(),
    sourceModule: 'HR_ADVANCE_SETTLE',
    sourceId: adv.id,
    referenceNumber: adv.voucher_number,
    description: `تسوية مبكرة لسلفة ${adv.voucher_number} — ${emp.full_name}`,
    createdBy: actor.id,
    approvedBy: actor.id,
    lines: [
      { accountId: container.account_id, debit: remaining, credit: 0, description: `تسوية سلفة ${adv.voucher_number}`, partyType: 'EMPLOYEE', partyId: emp.id },
      { accountId: await getAccountIdByRole(db, propertyId, 'STAFF_ADVANCES'), debit: 0, credit: remaining, description: adv.voucher_number, partyType: 'EMPLOYEE', partyId: emp.id }
    ]
  });
  await applyContainerDelta(db, propertyId, container, remaining, {
    txType: 'DEPOSIT',
    boxTxType: 'RECEIPT',
    description: `تسوية مبكرة لسلفة ${adv.voucher_number} — ${emp.full_name}`,
    journalEntryId: je.id,
    boxId: await resolvePortionBoxId(db, propertyId, container, null),
    referenceType: 'ADVANCE',
    referenceId: String(adv.id),
    userId: actor.id
  });
  // Guarded claim (QA 2026-12-25): concurrent settle/cancel on
  // Postgres both read the old status; the loser must roll back
  // its journal instead of overwriting the winner's state.
  const updSettle = await db.prepare(
    `UPDATE employee_advances SET status = 'SETTLED', remaining = 0, installments_paid = installments WHERE id = ? AND property_id = ? AND status IN ('DISBURSED','RECOVERING')`
  ).run(adv.id, propertyId);
  if (updSettle.changes !== 1) throw new AccountingError('CONCURRENT_APPROVAL', 'تغيّرت حالة السلفة أثناء التسوية', 409);
  await logHrArabic(db, {
    propertyId, user: actor, action: 'ADVANCE_SETTLED_EARLY', entityType: 'EMPLOYEE_ADVANCE', entityId: adv.id,
    entityLabel: adv.voucher_number,
    messageAr: `تمت تسوية سلفة ${adv.voucher_number} مبكرًا نقدًا بقيمة ${remaining} من ${emp.full_name} — قيد ${je.entryNumber}`,
    after: { status: 'SETTLED', amount: remaining, journalEntryId: je.id }
  });
  return { journalEntryId: je.id, journalNumber: je.entryNumber };
}

/** Cancel — APPROVED (undisbursed) only, manager only (route permission). */
export async function cancelAdvance(
  db: Db,
  propertyId: number,
  advanceId: number,
  reason: string,
  actor: AuthUser
): Promise<AdvanceRow> {
  const adv = await getAdvanceOrThrow(db, propertyId, advanceId);
  if (adv.status !== 'APPROVED') {
    throw hrError('INVALID_ADVANCE_STATE', `لا يمكن إلغاء سلفة ${adv.voucher_number} في حالتها الحالية (${adv.status}) — الإلغاء فقط قبل الصرف`, 409);
  }
  if (!reason || !String(reason).trim()) throw hrError('VALIDATION_ERROR', 'سبب الإلغاء مطلوب', 400);
  const updCancel = await db.prepare(`UPDATE employee_advances SET status = 'CANCELLED', rejection_reason = ? WHERE id = ? AND property_id = ? AND status = 'APPROVED'`).run(
    String(reason).trim(), advanceId, propertyId
  );
  if (updCancel.changes !== 1) throw new AccountingError('CONCURRENT_APPROVAL', 'تغيّرت حالة السلفة أثناء الإلغاء', 409);
  await logHrArabic(db, {
    propertyId, user: actor, action: 'ADVANCE_CANCELLED', entityType: 'EMPLOYEE_ADVANCE', entityId: adv.id,
    entityLabel: adv.voucher_number, messageAr: `تم إلغاء سلفة ${adv.voucher_number} قبل صرفها — السبب: ${reason}`,
    reason, after: { status: 'CANCELLED' }
  });
  return await getAdvanceOrThrow(db, propertyId, advanceId);
}
