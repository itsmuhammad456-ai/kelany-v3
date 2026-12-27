import { roundMoney } from '../utils/crypto.ts';
import { withTransaction, type Db } from '../db/database.ts';
import { type AuthUser } from '../middleware/auth.ts';
import { getAccountIdByRole, getTrialBalance } from './accountingService.ts';
import {
  cairoToday,
  hrError,
  isValidPeriodMonth,
  logHrArabic,
  monthEnd,
  monthStart
} from './hrService.ts';

// ---------- HR month close (GAP item 2, migration 044) ----------
// The payroll run ends at PAID, but nothing ever LOCKED the month:
// a correction, a recompute or a second run could still rewrite
// history after the money was paid. The close is the lock, and the
// review is the evidence shown before it: run state + GL balances +
// trial balance + the blockers that must be empty first. Reopen is
// manager-only, reason-required, and keeps the row (REOPENED), so a
// close is never silently erased from history.

export interface MonthCloseRow {
  id: number;
  property_id: number;
  period_month: string;
  status: 'CLOSED' | 'REOPENED';
  run_id: number | null;
  gross_total: number;
  net_total: number;
  employee_count: number;
  trial_balance_debit: number;
  trial_balance_credit: number;
  snapshot_json: string;
  closed_by: number | null;
  closed_at: string | null;
  reopened_by: number | null;
  reopened_at: string | null;
  reopen_reason: string;
  notes: string;
  created_at: string;
  updated_at: string;
}

export interface MonthCloseBlocker {
  code: string;
  messageAr: string;
}

export interface MonthReview {
  periodMonth: string;
  run: {
    id: number;
    voucherNumber: string;
    status: string;
    grossTotal: number;
    netTotal: number;
    employeeCount: number;
    paidAt: string | null;
  } | null;
  activeEmployees: number;
  glBalances: Array<{ code: string; nameAr: string; debitBalance: number; creditBalance: number }>;
  trialBalance: { totalDebit: number; totalCredit: number; balanced: boolean };
  attendance: { present: number; late: number; absent: number; leave: number };
  blockers: MonthCloseBlocker[];
  warnings: string[];
  canClose: boolean;
  close: MonthCloseRow | null;
}

export async function getMonthClose(
  db: Db,
  propertyId: number,
  periodMonth: string
): Promise<MonthCloseRow | null> {
  return await db
    .prepare('SELECT * FROM hr_month_closes WHERE property_id = ? AND period_month = ?')
    .get(propertyId, periodMonth) as MonthCloseRow | undefined ?? null;
}

/** Throws 409 MONTH_CLOSED while the month is closed. */
export async function assertMonthOpen(db: Db, propertyId: number, periodMonth: string): Promise<void> {
  const row = await getMonthClose(db, propertyId, periodMonth);
  if (row && row.status === 'CLOSED') {
    throw hrError(
      'MONTH_CLOSED',
      `شهر ${periodMonth} مغلق منذ ${String(row.closed_at || '').slice(0, 10)} — أعد فتحه أولًا (بسبب موثّق) قبل أي تعديل`,
      409
    );
  }
}

async function accountBalanceByRole(
  db: Db,
  propertyId: number,
  tbAccounts: Array<{ id: number; net_balance: number }>,
  role: string
): Promise<{ debitBalance: number; creditBalance: number }> {
  const accountId = await getAccountIdByRole(db, propertyId, role);
  const row = tbAccounts.find((a) => a.id === accountId);
  const net = roundMoney(Number(row?.net_balance || 0));
  return { debitBalance: net > 0 ? net : 0, creditBalance: net < 0 ? Math.abs(net) : 0 };
}

export async function monthReview(
  db: Db,
  propertyId: number,
  periodMonth: string
): Promise<MonthReview> {
  if (!isValidPeriodMonth(periodMonth)) {
    throw hrError('VALIDATION_ERROR', 'الشهر لازم يكون بصيغة سنة-شهر', 400);
  }
  const run = await db
    .prepare(
      `SELECT * FROM payroll_runs WHERE property_id = ? AND period_month = ? AND status NOT IN ('REVERSED','REJECTED') ORDER BY id DESC LIMIT 1`
    )
    .get(propertyId, periodMonth) as
    | { id: number; voucher_number: string; status: string; gross_total: number; net_total: number; employee_count: number; paid_at: string | null }
    | undefined;
  const activeEmployees = Number(
    (
      await db
        .prepare(
          `SELECT COUNT(*) AS c FROM employees WHERE property_id = ? AND is_active = true AND employment_status = 'ACTIVE'`
        )
        .get(propertyId) as { c: number }
    ).c || 0
  );
  // Snapshot trial balance as of the month's last day (QA
  // 2026-12-27): the review used the all-time trial balance, so
  // closing December in January froze January's movements into
  // December's snapshot. The HR clearing balances (2302/1207/1203)
  // stay CURRENT on purpose: they answer "is anything still
  // outstanding after pay" — a December run paid Jan 5 correctly
  // shows 2302 = 0 here, while the month-end TB still shows the
  // payable that stood at Dec 31.
  const tb = await getTrialBalance(db, propertyId, monthStart(periodMonth), monthEnd(periodMonth));
  const tbCurrent = await getTrialBalance(db, propertyId);
  const glBalances = [
    { code: '2302', nameAr: 'رواتب مستحقة', ...await accountBalanceByRole(db, propertyId, tbCurrent.accounts, 'SALARY_PAYABLE') },
    { code: '1207', nameAr: 'سلف الموظفين', ...await accountBalanceByRole(db, propertyId, tbCurrent.accounts, 'STAFF_ADVANCES') },
    { code: '1203', nameAr: 'ذمم البوفيه — موظفون', ...await accountBalanceByRole(db, propertyId, tbCurrent.accounts, 'STAFF_AR') }
  ];
  const attAgg = await db
    .prepare(
      `SELECT status, COUNT(*) AS c FROM attendance_logs
       WHERE property_id = ? AND work_date >= ? AND work_date <= ? GROUP BY status`
    )
    .all(propertyId, monthStart(periodMonth), monthEnd(periodMonth)) as Array<{ status: string; c: number }>;
  const countStatus = (s: string) => Number(attAgg.find((r) => r.status === s)?.c || 0);
  const attendance = {
    present: countStatus('PRESENT'),
    late: countStatus('LATE'),
    absent: countStatus('ABSENT'),
    leave: countStatus('LEAVE')
  };

  const blockers: MonthCloseBlocker[] = [];
  const warnings: string[] = [];
  const close = await getMonthClose(db, propertyId, periodMonth);
  if (close && close.status === 'CLOSED') {
    blockers.push({ code: 'ALREADY_CLOSED', messageAr: `الشهر مغلق بالفعل منذ ${String(close.closed_at || '').slice(0, 10)} — أعد فتحه أولًا إن أردت إغلاقه من جديد` });
  }
  if (!run) {
    if (activeEmployees > 0) {
      blockers.push({ code: 'NO_PAID_RUN', messageAr: `لا يوجد مسير رواتب لشهر ${periodMonth} — أنشئ المسير واعتمده واصرفه أولًا` });
    }
  } else if (run.status !== 'PAID') {
    blockers.push({
      code: 'RUN_NOT_PAID',
      messageAr: `مسير ${run.voucher_number} حالته ${run.status} وليس مصروفًا — الإغلاق بعد الصرف فقط`
    });
  }
  const pendingLeaves = Number(
    (
      await db
        .prepare(
          `SELECT COUNT(*) AS c FROM leave_requests
           WHERE property_id = ? AND status = 'PENDING' AND start_date <= ? AND end_date >= ?`
        )
        .get(propertyId, monthEnd(periodMonth), monthStart(periodMonth)) as { c: number }
    ).c || 0
  );
  if (pendingLeaves > 0) {
    blockers.push({ code: 'PENDING_LEAVES', messageAr: `${pendingLeaves} ${pendingLeaves === 1 ? 'طلب إجازة' : 'طلبات إجازة'} معلقة تتداخل مع الشهر — اعتمدها أو ارفضها أولًا` });
  }
  // Open IN sessions whose IN day is inside the month (an OUT at
  // 02:00 closes the previous day's IN, so the check is "no later OUT
  // exists at all", not "no OUT the same day").
  const openSessions = await db
    .prepare(
      `SELECT COUNT(*) AS c FROM attendance_events ev
       WHERE ev.property_id = ? AND ev.event_type = 'IN' AND ev.event_date BETWEEN ? AND ?
         AND NOT EXISTS (
           SELECT 1 FROM attendance_events o
           WHERE o.property_id = ev.property_id AND o.employee_id = ev.employee_id AND o.event_type = 'OUT'
             AND (o.event_at > ev.event_at OR (o.event_at = ev.event_at AND o.id > ev.id))
         )`
    )
    .get(propertyId, monthStart(periodMonth), monthEnd(periodMonth)) as { c: number };
  if (Number(openSessions.c || 0) > 0) {
    blockers.push({
      code: 'OPEN_SESSIONS',
      messageAr: `${openSessions.c} ${Number(openSessions.c) === 1 ? 'جلسة حضور' : 'جلسات حضور'} مفتوحة بلا خروج في الشهر — صحّحها أو شغّل الخروج التلقائي أولًا`
    });
  }
  if (!tb.totals.is_balanced) {
    blockers.push({
      code: 'TRIAL_BALANCE_UNBALANCED',
      messageAr: `ميزان المراجعة غير متوازن (مدين ${tb.totals.total_debit} ≠ دائن ${tb.totals.total_credit}) — لا يُغلق شهر على دفتر غير متوازن`
    });
  }
  if (periodMonth > cairoToday().slice(0, 7)) {
    // QA 2026-12-27: a future month with no employees yet closed
    // cleanly and then blocked that month's payroll when it arrived.
    blockers.push({ code: 'FUTURE_MONTH', messageAr: `شهر ${periodMonth} لم يبدأ بعد — لا يمكن إغلاقه من الآن` });
  } else if (periodMonth === cairoToday().slice(0, 7)) {
    warnings.push('الشهر الحالي لم ينتهِ بعد — الإغلاق الآن يمنع أي تعديل لاحق فيه حتى إعادة الفتح');
  }
  if (run && run.status === 'PAID') {
    for (const b of glBalances) {
      if (b.debitBalance > 0 || b.creditBalance > 0) {
        warnings.push(`حساب ${b.code} (${b.nameAr}) ليس صفرًا بعد الصرف — راجع قبل الإغلاق`);
      }
    }
  }
  return {
    periodMonth,
    run: run
      ? {
          id: run.id,
          voucherNumber: run.voucher_number,
          status: run.status,
          grossTotal: roundMoney(Number(run.gross_total || 0)),
          netTotal: roundMoney(Number(run.net_total || 0)),
          employeeCount: Number(run.employee_count || 0),
          paidAt: run.paid_at
        }
      : null,
    activeEmployees,
    glBalances,
    trialBalance: {
      totalDebit: roundMoney(tb.totals.total_debit),
      totalCredit: roundMoney(tb.totals.total_credit),
      balanced: tb.totals.is_balanced
    },
    attendance,
    blockers,
    warnings,
    canClose: blockers.length === 0,
    close
  };
}

export async function closeMonth(
  db: Db,
  propertyId: number,
  periodMonth: string,
  actor: AuthUser,
  notes?: string
): Promise<{ close: MonthCloseRow; review: MonthReview }> {
  // QA 2026-12-27: review + insert are one transaction and the
  // upsert only overwrites a REOPENED row — two concurrent closes
  // both passed the review and the second silently overwrote the
  // first close's snapshot/sign-off. A month with no run and no
  // active employees (new hotel, December before hiring) also
  // crashed on run.id instead of closing empty.
  return await withTransaction(async () => {
    const review = await monthReview(db, propertyId, periodMonth);
    if (!review.canClose) {
      const list = review.blockers.map((b) => `${b.code} — ${b.messageAr}`).join('؛ ');
      throw hrError('MONTH_CLOSE_BLOCKED', `لا يمكن إغلاق شهر ${periodMonth}: ${list}`, 409);
    }
    const run = review.run;
    const snapshot = {
      periodMonth,
      runId: run?.id ?? null,
      voucherNumber: run?.voucherNumber ?? null,
      grossTotal: run?.grossTotal ?? 0,
      netTotal: run?.netTotal ?? 0,
      employeeCount: run?.employeeCount ?? 0,
      glBalances: review.glBalances,
      trialBalance: review.trialBalance,
      attendance: review.attendance,
      activeEmployees: review.activeEmployees,
      warnings: review.warnings,
      closedBy: actor.id,
      closedAt: new Date().toISOString()
    };
    const upsert = await db.prepare(
      `INSERT INTO hr_month_closes
         (property_id, period_month, status, run_id, gross_total, net_total, employee_count,
          trial_balance_debit, trial_balance_credit, snapshot_json, closed_by, closed_at, notes, updated_at)
       VALUES (?, ?, 'CLOSED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(property_id, period_month) DO UPDATE SET
         status = 'CLOSED', run_id = excluded.run_id, gross_total = excluded.gross_total,
         net_total = excluded.net_total, employee_count = excluded.employee_count,
         trial_balance_debit = excluded.trial_balance_debit,
         trial_balance_credit = excluded.trial_balance_credit,
         snapshot_json = excluded.snapshot_json, closed_by = excluded.closed_by,
         closed_at = excluded.closed_at, reopened_by = NULL, reopened_at = NULL,
         reopen_reason = '', notes = excluded.notes, updated_at = excluded.updated_at
       WHERE hr_month_closes.status = 'REOPENED'`
    ).run(
      propertyId, periodMonth, run?.id ?? null, run?.grossTotal ?? 0, run?.netTotal ?? 0, run?.employeeCount ?? 0,
      review.trialBalance.totalDebit, review.trialBalance.totalCredit,
      JSON.stringify(snapshot), actor.id, new Date().toISOString(), String(notes || ''), new Date().toISOString()
    );
    if (upsert.changes !== 1) {
      throw hrError('ALREADY_CLOSED', `شهر ${periodMonth} أُغلق بالفعل من عملية متزامنة — لم تُستبدل لقطة الإغلاق الأول`, 409);
    }
    const close = (await getMonthClose(db, propertyId, periodMonth))!;
    await logHrArabic(db, {
      propertyId, user: actor, action: 'HR_MONTH_CLOSED', entityType: 'HR_MONTH_CLOSE', entityId: close.id,
      entityLabel: periodMonth,
      messageAr: run
        ? `تم إغلاق شهر ${periodMonth} للموارد البشرية — مسير ${run.voucherNumber}: إجمالي ${run.grossTotal}، صافي ${run.netTotal}، ${run.employeeCount} موظف — ميزان المراجعة متوازن (${review.trialBalance.totalDebit} = ${review.trialBalance.totalCredit})`
        : `تم إغلاق شهر ${periodMonth} للموارد البشرية — لا مسير ولا موظفون نشطون في هذا الشهر — ميزان المراجعة متوازن (${review.trialBalance.totalDebit} = ${review.trialBalance.totalCredit})`,
      after: { status: 'CLOSED', runId: run?.id ?? null, grossTotal: run?.grossTotal ?? 0, netTotal: run?.netTotal ?? 0, trialBalanceDebit: review.trialBalance.totalDebit, trialBalanceCredit: review.trialBalance.totalCredit }
    });
    return { close, review: await monthReview(db, propertyId, periodMonth) };
  });
}

export async function reopenMonth(
  db: Db,
  propertyId: number,
  periodMonth: string,
  actor: AuthUser,
  reason: string
): Promise<MonthCloseRow> {
  if (!isValidPeriodMonth(periodMonth)) {
    throw hrError('VALIDATION_ERROR', 'الشهر لازم يكون بصيغة سنة-شهر', 400);
  }
  if (!reason || !String(reason).trim()) {
    throw hrError('VALIDATION_ERROR', 'سبب إعادة الفتح مطلوب — يُسجَّل في التدقيق', 400);
  }
  const row = await getMonthClose(db, propertyId, periodMonth);
  if (!row || row.status !== 'CLOSED') {
    throw hrError('NOT_CLOSED', `شهر ${periodMonth} ليس مغلقًا — لا شيء يُعاد فتحه`, 409);
  }
  const upd = await db.prepare(
    `UPDATE hr_month_closes SET status = 'REOPENED', reopened_by = ?, reopened_at = ?,
       reopen_reason = ?, updated_at = ? WHERE id = ? AND property_id = ? AND status = 'CLOSED'`
  ).run(actor.id, new Date().toISOString(), String(reason).trim(), new Date().toISOString(), row.id, propertyId);
  if (upd.changes !== 1) {
    throw hrError('NOT_CLOSED', `شهر ${periodMonth} ليس مغلقًا — تغيّرت حالته أثناء إعادة الفتح`, 409);
  }
  const reopened = (await getMonthClose(db, propertyId, periodMonth))!;
  await logHrArabic(db, {
    propertyId, user: actor, action: 'HR_MONTH_REOPENED', entityType: 'HR_MONTH_CLOSE', entityId: row.id,
    entityLabel: periodMonth,
    messageAr: `تمت إعادة فتح شهر ${periodMonth} للموارد البشرية — السبب: ${String(reason).trim()}`,
    reason: String(reason).trim(),
    after: { status: 'REOPENED' }
  });
  return reopened;
}
