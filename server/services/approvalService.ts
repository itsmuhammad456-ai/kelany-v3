import { formatDateISO, roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { type AuthUser, writeArabicAuditLog, writeAuditLog } from '../middleware/auth.ts';
import { emitNotification, type NotificationType } from './notificationService.ts';
import { AccountingError, getAccountIdByRole, getCostCenterIdByCode, nextSequenceNumber, postDraftJournalEntry, postJournalEntry, reverseJournalEntry } from './accountingService.ts';
import { applyContainerDelta, assertContainerCurrency, containerAmountForPayment, getContainerOrThrow } from './cashContainerService.ts';
import { autoArchiveFbCard } from './fbAutoArchive.ts';
import { executeExchangeTransfer, getExchangeOrThrow } from './currencyExchangeService.ts';
import { executeExpensePosting, getExpenseOrThrow } from './expenseService.ts';
import { executeAdvanceApproval, rejectAdvance } from './advanceService.ts';
import { executeLeaveApproval, rejectLeave } from './leaveService.ts';
import { executePayrollRunApproval, rejectRun } from './payrollRunService.ts';
import { applyApprovedRateChange, cancelStay, computeNewOverpaymentBase } from './reservationService.ts';
import { createFbOrder } from './fbOrderService.ts';
import {
  approvePendingTopUpForPayment,
  executeRefundApproval,
  executeSpendApproval,
  getGuestCreditTxOrThrow,
  markGuestCreditRejected,
  recordTopUpFromPayment
} from './guestCreditService.ts';
import {
  executePartnerWithdrawalApproval,
  executeProfitDistributionApproval,
  rejectDistribution,
  rejectWithdrawal
} from './profitDistributionService.ts';
import { getBaseCurrency } from './fxService.ts';
import { containerMovementBase } from './paymentFxService.ts';
import { assertBusinessDayOpen, assertDayOpen } from './dayLockService.ts';
import { broadcastEvent } from '../ws.ts';

export class ApprovalError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export async function getApprovalRule(db: Db, propertyId: number, operationType: string, amount: number) {
  const rule = await db
    .prepare(
      `SELECT * FROM approval_rules
       WHERE property_id = ? AND operation_type = ? AND is_active = true
         AND min_amount <= ? AND (max_amount IS NULL OR max_amount >= ?)
       ORDER BY min_amount DESC LIMIT 1`
    )
    .get(propertyId, operationType, amount, amount) as
    | {
        id: number;
        required_levels: number;
        approver_role_code: string;
        second_approver_role_code: string | null;
        require_sod: number;
      }
    | undefined;

  return (
    rule || {
      id: 0,
      required_levels: 1,
      approver_role_code: 'HOTEL_MANAGER',
      second_approver_role_code: null,
      require_sod: 1
    }
  );
}

export async function createApprovalRequest(
  db: Db,
  params: {
    propertyId: number;
    operationType: string;
    entityType: string;
    entityId: string | number;
    bookingId?: number | null;
    guestId?: number | null;
    supplierId?: number | null;
    cashBoxId?: number | null;
    paymentMethod?: string;
    amount: number;
    currency?: string;
    reason: string;
    payload: Record<string, unknown>;
    attachments?: string[];
    requestedBy: number;
  }
) {
  const rule = await getApprovalRule(db, params.propertyId, params.operationType, params.amount);
  // Snapshot who may decide + effective SoD (migration 082, QA27):
  // loosening SoD or reassigning the approver role in Settings after
  // this request is filed must not redirect it or let the requester
  // self-approve it. Tightening still applies at decision time.
  const propRow = await db.prepare('SELECT enable_separation_of_duties FROM properties WHERE id = ?')
    .get(params.propertyId) as { enable_separation_of_duties: number | boolean } | undefined;
  const sodSnapshot = Boolean(propRow?.enable_separation_of_duties) || Boolean(rule.require_sod);
  const reqNum = await nextSequenceNumber(db, 'approval_requests', 'request_number', 'APR', params.propertyId);

  const res = await db
    .prepare(
      `INSERT INTO approval_requests (
        property_id, request_number, operation_type, entity_type, entity_id,
        booking_id, guest_id, supplier_id, cash_box_id, payment_method,
        amount, currency, reason, payload_json, attachments_json,
        status, current_level, required_levels, requested_by,
        approver_role_code_snapshot, second_approver_role_code_snapshot, require_sod_snapshot
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', 1, ?, ?, ?, ?, ?)`
    )
    .run(
      params.propertyId,
      reqNum,
      params.operationType,
      params.entityType,
      String(params.entityId),
      params.bookingId ?? null,
      params.guestId ?? null,
      params.supplierId ?? null,
      params.cashBoxId ?? null,
      params.paymentMethod || '',
      roundMoney(params.amount),
      params.currency || 'EGP',
      params.reason,
      JSON.stringify(params.payload),
      JSON.stringify(params.attachments || []),
      rule.required_levels,
      params.requestedBy,
      rule.approver_role_code,
      rule.second_approver_role_code,
      sodSnapshot
    );

  const approvalId = Number(res.lastInsertRowid);

  // Distinct type per operation so the manager can tell an exchange
  // from an expense from a payment at a glance (not one generic
  // APPROVAL row). Dedup key = the request number: one pending row
  // per request, refreshed while unread.
  const pendingType: NotificationType =
    params.operationType === 'CURRENCY_EXCHANGE'
      ? 'EXCHANGE_AWAITING_APPROVAL'
      : params.operationType === 'EXPENSE_PAYMENT'
        ? 'EXPENSE_AWAITING_APPROVAL'
        : params.operationType === 'RATE_OVERRIDE'
          ? 'RATE_OVERRIDE_AWAITING_APPROVAL'
          : params.operationType === 'SALARY_ADVANCE'
          ? 'ADVANCE_REQUESTED'
          : params.operationType === 'PAYROLL_RUN'
            ? 'PAYROLL_AWAITING_APPROVAL'
            : params.operationType === 'LEAVE_REQUEST'
              ? 'LEAVE_REQUESTED'
              : params.operationType === 'PROFIT_DISTRIBUTION'
                ? 'PROFIT_DISTRIBUTION_AWAITING_APPROVAL'
                : params.operationType === 'PARTNER_WITHDRAWAL'
                  ? 'PARTNER_WITHDRAWAL_AWAITING_APPROVAL'
                  : 'APPROVAL_PENDING';
  await emitNotification(db, {
    propertyId: params.propertyId,
    type: pendingType,
    audience: { roleCode: rule.approver_role_code },
    titleAr: `طلب اعتماد جديد (${reqNum})`,
    titleEn: `New Approval Request (${reqNum})`,
    bodyAr: `${params.operationType}: ${params.reason} — المبلغ: ${roundMoney(params.amount)} ${params.currency || 'EGP'}`,
    bodyEn: `${params.operationType}: ${params.reason} — Amount: ${roundMoney(params.amount)} ${params.currency || 'EGP'}`,
    linkRoute: '/approvals',
    entityType: 'APPROVAL_REQUEST',
    entityId: approvalId,
    data: { approvalId, requestNumber: reqNum, operationType: params.operationType, amount: roundMoney(params.amount), currency: params.currency || 'EGP' },
    dedupKey: `APPROVAL:${reqNum}`
  });

  broadcastEvent(params.propertyId, 'APPROVAL_CREATED', { approvalId, requestNumber: reqNum });
  return { id: approvalId, requestNumber: reqNum, requiredLevels: rule.required_levels };
}

export async function decideApprovalRequest(
  db: Db,
  params: {
    propertyId: number;
    approvalId: number;
    decision: 'APPROVED' | 'REJECTED';
    reason?: string;
    user: AuthUser;
  }
) {
  const reqRow = await db
    .prepare('SELECT * FROM approval_requests WHERE id = ? AND property_id = ?')
    .get(params.approvalId, params.propertyId) as
    | {
        id: number;
        property_id: number;
        request_number: string;
        operation_type: string;
        entity_type: string;
        entity_id: string;
        booking_id: number | null;
        guest_id: number | null;
        supplier_id: number | null;
        cash_box_id: number | null;
        payment_method: string;
        amount: number;
        currency: string;
        reason: string;
        payload_json: string;
        status: string;
        current_level: number;
        required_levels: number;
        requested_by: number;
        executed_at: string | null;
      }
    | undefined;

  if (!reqRow) {
    throw new ApprovalError('NOT_FOUND', 'طلب الاعتماد غير موجود — حدّث الصفحة وحاول تاني', 404);
  }

  // Strictly prevent duplicate execution or re-deciding non-pending requests
  if (reqRow.status !== 'PENDING_APPROVAL') {
    throw new ApprovalError(
      'ALREADY_DECIDED',
      `طلب الاعتماد ${reqRow.request_number} تم البت فيه بالفعل ولا يمكن تعديله — حدّث الصفحة لترى القرار`,
      409
    );
  }

  if (reqRow.executed_at) {
    throw new ApprovalError('ALREADY_EXECUTED', 'هذا الطلب نُفّذ بالفعل ولا يمكن تنفيذه مرة أخرى', 409);
  }

  // Enforce Separation of Duties (SoD)
  const prop = await db
    .prepare('SELECT enable_separation_of_duties, require_gateway_settlement_for_card FROM properties WHERE id = ?')
    .get(params.propertyId) as { enable_separation_of_duties: number; require_gateway_settlement_for_card: number };

  const liveRule = await getApprovalRule(db, params.propertyId, reqRow.operation_type, reqRow.amount);
  // Frozen approver roles (082); legacy requests (NULL snapshot) use
  // the live rule. require_sod: snapshot OR live (loosening never
  // retroactively frees a pending request; tightening applies now).
  const snap = reqRow as unknown as {
    approver_role_code_snapshot?: string | null;
    second_approver_role_code_snapshot?: string | null;
    require_sod_snapshot?: number | boolean | null;
  };
  const rule = {
    ...liveRule,
    approver_role_code: snap.approver_role_code_snapshot ?? liveRule.approver_role_code,
    second_approver_role_code: snap.approver_role_code_snapshot != null
      ? (snap.second_approver_role_code_snapshot ?? null)
      : liveRule.second_approver_role_code,
    require_sod: (snap.require_sod_snapshot != null ? Boolean(snap.require_sod_snapshot) : false) ||
      Boolean(liveRule.require_sod) ? 1 : 0
  };

  // SYSTEM_ADMIN SoD override (owner decision 2026-12-03): the System Admin
  // holds every permission and may decide any pending request, including
  // their own. Every other role keeps SoD. The override is never silent:
  // a self-decision by a System Admin is flagged in the audit log and in
  // the decision trail (SELF_APPROVAL_BY_SYSTEM_ADMIN, see below).
  const isSelfDecision = reqRow.requested_by === params.user.id;
  const isSystemAdmin = params.user.roleCode === 'SYSTEM_ADMIN';
  const selfDecisionBySystemAdmin = isSelfDecision && isSystemAdmin;

  if ((prop.enable_separation_of_duties || rule.require_sod) && isSelfDecision && !isSystemAdmin) {
    throw new ApprovalError(
      'SOD_VIOLATION',
      'فصل المهام: لا يمكنك اعتماد أو رفض طلبك بنفسك — يحتاج مديرًا آخر',
      403
    );
  }

  // Attendance/payroll control is manager-or-granted only (Muhammad
  // 2026-12-22): generic approvals.decide is NOT enough for payroll
  // or leave decisions — the specific permission is required, and
  // holding it also satisfies the role gate below (custom roles).
  const perms = params.user.permissions || [];
  const specificPerm = reqRow.operation_type === 'PAYROLL_RUN'
    ? 'hr.payroll.approve'
    : reqRow.operation_type === 'LEAVE_REQUEST'
      ? 'hr.attendance.approve'
      : null;
  const hasSpecific = !!specificPerm && (perms.includes(specificPerm) || perms.includes('hr.manage') || perms.includes('hr.attendance.manage'));
  if (specificPerm && !hasSpecific && !['SYSTEM_ADMIN', 'HOTEL_MANAGER'].includes(params.user.roleCode)) {
    throw new ApprovalError('FORBIDDEN', 'ليس لديك صلاحية لاعتماد هذا الطلب — التحكم للمدير أو من له صلاحية', 403);
  }

  // Verify role authorization for the current approval level
  const requiredRole =
    reqRow.current_level === 2 && rule.second_approver_role_code
      ? rule.second_approver_role_code
      : rule.approver_role_code;
  // QA 2026-12-25: on a TWO-LEVEL request the second level is a
  // different pair of eyes by design (REFUND: front-desk manager,
  // then accounting manager). The old blanket HOTEL_MANAGER
  // elevation let the hotel manager sign BOTH levels — a concurrent
  // double-approve executed a refund with one person. Level 2 now
  // admits only the rule's second role (+ SYSTEM_ADMIN override).
  const isSecondLevel = reqRow.current_level >= 2 && Boolean(rule.second_approver_role_code);
  const elevatedRoles = isSecondLevel
    ? new Set(['SYSTEM_ADMIN', requiredRole])
    : new Set(['SYSTEM_ADMIN', 'HOTEL_MANAGER', requiredRole]);
  if (requiredRole === 'ACCOUNTING_MANAGER') elevatedRoles.add('ACCOUNTING_MANAGER');
  if (isSecondLevel && !isSystemAdmin) {
    const prior = await db.prepare(
      `SELECT decided_by FROM approval_decisions
       WHERE approval_request_id = ? AND decision = 'APPROVED' AND level < ?`
    ).all(reqRow.id, reqRow.current_level) as Array<{ decided_by: number }>;
    if (prior.some((d) => Number(d.decided_by) === params.user.id)) {
      throw new ApprovalError(
        'SOD_VIOLATION',
        'فصل المهام: اعتمدتَ المستوى الأول بنفسك — المستوى الثاني يحتاج شخصًا آخر',
        403
      );
    }
  }
  if (!elevatedRoles.has(params.user.roleCode) && !hasSpecific) {
    throw new ApprovalError(
      'ROLE_NOT_AUTHORIZED',
      reqRow.operation_type === 'RATE_OVERRIDE' ? 'اعتماد تعديل السعر للمدير فقط — لا يمكنك البت في هذا الطلب' : 'ليس لديك صلاحية للبت في هذا الطلب — التحكم للمدير أو من له صلاحية',
      403
    );
  }

  // Night-audit lock (migration 071): approving a payment/expense
  // whose business date sits in a closed day would rewrite the
  // frozen snapshot — refused. Rejecting stays open (cleaning the
  // pending list), and reversing an approved operation stays open
  // (that is the correction path for closed days).
  //
  // QA 2026-12-24: the lock covered ONLY payment/expense approvals.
  // Manual journals, currency exchange, guest-credit refunds, partner
  // withdrawals, rate/discount overrides, payroll, profit
  // distribution, invoice voids… all executed straight into a closed
  // day. Approval execution is dated the execution day, so every
  // money/revenue approval now requires the business day to be open,
  // plus the entity's own business date where it has one. Exempt:
  // LEAVE_REQUEST (no money), SALARY_ADVANCE (approval moves no
  // money — disbursement is guarded at payout), JOURNAL_REVERSAL
  // (the correction path itself).
  if (params.decision === 'APPROVED') {
    const exempt = ['LEAVE_REQUEST', 'SALARY_ADVANCE', 'JOURNAL_REVERSAL'].includes(reqRow.operation_type);
    if (!exempt) await assertBusinessDayOpen(db, params.propertyId);
    if (reqRow.entity_type === 'PAYMENT' || reqRow.entity_type === 'EXPENSE') {
      const entityDate =
        reqRow.entity_type === 'PAYMENT'
          ? ((await db.prepare('SELECT date(created_at) AS d FROM payments WHERE id = ? AND property_id = ?').get(Number(reqRow.entity_id), params.propertyId)) as { d: string } | undefined)?.d
          : ((await db.prepare('SELECT expense_date AS d FROM expenses WHERE id = ? AND property_id = ?').get(Number(reqRow.entity_id), params.propertyId)) as { d: string } | undefined)?.d;
      if (entityDate) await assertDayOpen(db, params.propertyId, String(entityDate).slice(0, 10));
    }
    if (reqRow.operation_type === 'MANUAL_JOURNAL') {
      const je = (await db
        .prepare('SELECT entry_date AS d FROM journal_entries WHERE id = ? AND property_id = ?')
        .get(Number(reqRow.entity_id), params.propertyId)) as { d: string } | undefined;
      if (je?.d) await assertDayOpen(db, params.propertyId, String(je.d).slice(0, 10));
    }
  }

  if (params.decision === 'REJECTED') {
    const rejectReason = (params.reason || '').trim();
    if (!rejectReason) {
      throw new ApprovalError('REJECTION_REASON_REQUIRED', 'اكتب سبب الرفض أولاً — السبب إجباري');
    }

    // Flag a self-rejection by the System Admin in the decision trail, so
    // it stays visible in the Approvals Center history. The user-facing
    // rejection_reason stored on the request itself stays clean.
    const decisionReason = selfDecisionBySystemAdmin
      ? `${rejectReason} [SELF_REJECTION_BY_SYSTEM_ADMIN]`
      : rejectReason;
    await db.prepare(
      `INSERT INTO approval_decisions (approval_request_id, level, decision, reason, decided_by)
       VALUES (?, ?, 'REJECTED', ?, ?)`
    ).run(reqRow.id, reqRow.current_level, decisionReason, params.user.id);

    // Claim first (QA 2026-12-25): on Postgres an approve and a
    // reject racing the same request both passed the status read;
    // the loser's UPDATE matched 0 rows but its side effects and
    // 200 response still ran. The CAS result is the decision.
    const claim = await db.prepare(
      `UPDATE approval_requests
       SET status = 'REJECTED', final_decision_by = ?, final_decision_at = ?, rejection_reason = ?
       WHERE id = ? AND status = 'PENDING_APPROVAL' AND current_level = ?`
    ).run(params.user.id, new Date().toISOString(), rejectReason, reqRow.id, reqRow.current_level);
    if (claim.changes !== 1) {
      throw new ApprovalError('ALREADY_DECIDED', `طلب الاعتماد ${reqRow.request_number} تم البت فيه بالفعل ولا يمكن تعديله — حدّث الصفحة لترى القرار`, 409);
    }

    await handleRejectionSideEffects(db, reqRow, params.user, rejectReason);

    // Arabic audit on the payment itself, so the rejection shows in the
    // booking's audit view (the APPROVAL_REQUEST row above does not).
    if (reqRow.operation_type === 'RATE_OVERRIDE') {
      // §9 row 8: a refused rate cut is logged on the BOOKING so it
      // shows in the booking's audit view with the decider's name.
      const payload = JSON.parse(reqRow.payload_json || '{}') as Record<string, unknown>;
      const bkId = Number(payload.bookingId || reqRow.booking_id || NaN);
      const bk = Number.isFinite(bkId)
        ? (await db.prepare('SELECT booking_number FROM bookings WHERE id = ?').get(bkId) as
            | { booking_number: string }
            | undefined)
        : undefined;
      if (Number.isFinite(bkId) && bk) {
        await writeArabicAuditLog(db, {
          propertyId: params.propertyId,
          userId: params.user.id,
          username: params.user.username,
          action: 'RATE_CHANGE_REJECTED',
          entityType: 'BOOKING',
          entityId: bkId,
          entityLabel: bk.booking_number,
          messageAr: `تم رفض خفض سعر الليلة للغرفة ${String(payload.roomNumber || '')} من ${payload.oldNightlyRate ?? ''} إلى ${payload.requestedNightlyRate ?? ''} ${reqRow.currency} على الحجز ${bk.booking_number} — رفضه ${params.user.fullName || params.user.username} — السبب: ${rejectReason}`,
          reason: rejectReason,
          before: { nightlyRate: Number(payload.oldNightlyRate ?? 0) },
          after: { nightlyRate: Number(payload.oldNightlyRate ?? 0), requestedNightlyRate: Number(payload.requestedNightlyRate ?? 0), approvalRequestNumber: reqRow.request_number }
        });
      }
    } else if (reqRow.entity_type === 'PAYMENT') {
      const pay = await db
        .prepare('SELECT payment_number FROM payments WHERE id = ?')
        .get(Number(reqRow.entity_id)) as { payment_number: string } | undefined;
      const bk = reqRow.booking_id
        ? (await db.prepare('SELECT booking_number FROM bookings WHERE id = ?').get(reqRow.booking_id) as
            | { booking_number: string }
            | undefined)
        : undefined;
      await writeArabicAuditLog(db, {
        propertyId: params.propertyId,
        userId: params.user.id,
        username: params.user.username,
        action: 'PAYMENT_REJECTED',
        entityType: 'PAYMENT',
        entityId: Number(reqRow.entity_id),
        entityLabel: pay?.payment_number || '',
        messageAr: `تم رفض الدفعة ${pay?.payment_number || ''} بقيمة ${reqRow.amount} ${reqRow.currency}${bk ? ` على الحجز ${bk.booking_number}` : ''} — السبب: ${rejectReason}`,
        reason: rejectReason,
        after: { status: 'REJECTED', amount: reqRow.amount }
      });
    } else if (reqRow.entity_type === 'EXPENSE') {
      const exp = await db
        .prepare('SELECT voucher_number FROM expenses WHERE id = ?')
        .get(Number(reqRow.entity_id)) as { voucher_number: string } | undefined;
      await writeArabicAuditLog(db, {
        propertyId: params.propertyId,
        userId: params.user.id,
        username: params.user.username,
        action: 'EXPENSE_REJECTED',
        entityType: 'EXPENSE',
        entityId: Number(reqRow.entity_id),
        entityLabel: exp?.voucher_number || '',
        messageAr: `تم رفض سند الصرف ${exp?.voucher_number || ''} بقيمة ${reqRow.amount} ${reqRow.currency} — السبب: ${rejectReason}`,
        reason: rejectReason,
        after: { status: 'REJECTED', amount: reqRow.amount }
      });
    } else if (reqRow.entity_type === 'MANUAL_JOURNAL') {
      // G4: a rejected draft stays DRAFT — it never posted, so there
      // is nothing to reverse; the rejection itself is the audit trail.
      const je = await db
        .prepare('SELECT entry_number FROM journal_entries WHERE id = ?')
        .get(Number(reqRow.entity_id)) as { entry_number: string } | undefined;
      await writeArabicAuditLog(db, {
        propertyId: params.propertyId,
        userId: params.user.id,
        username: params.user.username,
        action: 'MANUAL_JOURNAL_REJECTED',
        entityType: 'JOURNAL_ENTRY',
        entityId: Number(reqRow.entity_id),
        entityLabel: je?.entry_number || '',
        messageAr: `تم رفض القيد اليدوي ${je?.entry_number || ''} بقيمة ${reqRow.amount} ${reqRow.currency} — بقي مسودة ولم يُرحَّل — السبب: ${rejectReason}`,
        reason: rejectReason,
        after: { status: 'DRAFT', amount: reqRow.amount }
      });
    } else if (reqRow.entity_type === 'EMPLOYEE_ADVANCE') {
      const adv = await db
        .prepare('SELECT voucher_number FROM employee_advances WHERE id = ?')
        .get(Number(reqRow.entity_id)) as { voucher_number: string } | undefined;
      await writeArabicAuditLog(db, {
        propertyId: params.propertyId,
        userId: params.user.id,
        username: params.user.username,
        action: 'ADVANCE_REJECTED',
        entityType: 'EMPLOYEE_ADVANCE',
        entityId: Number(reqRow.entity_id),
        entityLabel: adv?.voucher_number || '',
        messageAr: `تم رفض سلفة ${adv?.voucher_number || ''} بقيمة ${reqRow.amount} ${reqRow.currency} — لم يتحرك مال — السبب: ${rejectReason}`,
        reason: rejectReason,
        after: { status: 'REJECTED', amount: reqRow.amount }
      });
    } else if (reqRow.entity_type === 'PAYROLL_RUN') {
      const run = await db
        .prepare('SELECT voucher_number, period_month FROM payroll_runs WHERE id = ?')
        .get(Number(reqRow.entity_id)) as { voucher_number: string; period_month: string } | undefined;
      await writeArabicAuditLog(db, {
        propertyId: params.propertyId,
        userId: params.user.id,
        username: params.user.username,
        action: 'PAYROLL_RUN_REJECTED',
        entityType: 'PAYROLL_RUN',
        entityId: Number(reqRow.entity_id),
        entityLabel: run?.voucher_number || '',
        messageAr: `تم رفض مسير رواتب شهر ${run?.period_month || ''} (${run?.voucher_number || ''}) — السبب: ${rejectReason} — يمكن تصحيحه وإعادة إرساله`,
        reason: rejectReason,
        after: { status: 'REJECTED', amount: reqRow.amount }
      });
    } else if (reqRow.entity_type === 'LEAVE_REQUEST') {
      await writeArabicAuditLog(db, {
        propertyId: params.propertyId,
        userId: params.user.id,
        username: params.user.username,
        action: 'LEAVE_REJECTED',
        entityType: 'LEAVE_REQUEST',
        entityId: Number(reqRow.entity_id),
        entityLabel: '',
        messageAr: `تم رفض طلب الإجازة — السبب: ${rejectReason}`,
        reason: rejectReason,
        after: { status: 'REJECTED' }
      });
    } else if (reqRow.entity_type === 'GUEST_CREDIT') {
      // Guest credit (migration 041): the reservation releases — the
      // spend/refund never posted, so the credit is free again.
      await writeArabicAuditLog(db, {
        propertyId: params.propertyId,
        userId: params.user.id,
        username: params.user.username,
        action: 'GUEST_CREDIT_REJECTED',
        entityType: 'GUEST',
        entityId: reqRow.guest_id || 0,
        entityLabel: '',
        messageAr: `تم رفض ${reqRow.operation_type === 'GUEST_CREDIT_REFUND' ? 'طلب استرداد' : 'صرف'} ${reqRow.amount} ${reqRow.currency} من رصيد الضيف — السبب: ${rejectReason} — الرصيد المحجوز تحرّر ولم يتحرك مال`,
        reason: rejectReason,
        after: { status: 'REJECTED', amount: reqRow.amount, operationType: reqRow.operation_type }
      });
    } else if (reqRow.entity_type === 'PROFIT_DISTRIBUTION') {
      const dist = await db
        .prepare('SELECT distribution_number FROM profit_distributions WHERE id = ?')
        .get(Number(reqRow.entity_id)) as { distribution_number: string } | undefined;
      await writeArabicAuditLog(db, {
        propertyId: params.propertyId,
        userId: params.user.id,
        username: params.user.username,
        action: 'PROFIT_DISTRIBUTION_REJECTED',
        entityType: 'PROFIT_DISTRIBUTION',
        entityId: Number(reqRow.entity_id),
        entityLabel: dist?.distribution_number || '',
        messageAr: `تم رفض توزيع الأرباح ${dist?.distribution_number || ''} بقيمة ${reqRow.amount} ${reqRow.currency} — السبب: ${rejectReason} — لم يتحرك مال ويمكن إعادة إنشائه من جديد`,
        reason: rejectReason,
        after: { status: 'REJECTED', amount: reqRow.amount }
      });
    } else if (reqRow.entity_type === 'PARTNER_WITHDRAWAL') {
      const w = await db
        .prepare(
          `SELECT w.withdrawal_number, p.name_ar AS partner_name FROM partner_withdrawals w
           JOIN partners p ON p.id = w.partner_id WHERE w.id = ?`
        )
        .get(Number(reqRow.entity_id)) as { withdrawal_number: string; partner_name: string } | undefined;
      await writeArabicAuditLog(db, {
        propertyId: params.propertyId,
        userId: params.user.id,
        username: params.user.username,
        action: 'PARTNER_WITHDRAWAL_REJECTED',
        entityType: 'PARTNER_WITHDRAWAL',
        entityId: Number(reqRow.entity_id),
        entityLabel: w?.withdrawal_number || '',
        messageAr: `تم رفض سحب الأرباح ${w?.withdrawal_number || ''} للشريك ${w?.partner_name || ''} بقيمة ${reqRow.amount} ${reqRow.currency} — السبب: ${rejectReason} — الرصيد المحجوز تحرّر ولم يتحرك مال`,
        reason: rejectReason,
        after: { status: 'REJECTED', amount: reqRow.amount }
      });
    }

    await writeAuditLog(db, {
      propertyId: params.propertyId,
      userId: params.user.id,
      username: params.user.username,
      action: 'APPROVAL_REJECTED',
      entityType: 'APPROVAL_REQUEST',
      entityId: reqRow.id,
      reason: rejectReason,
      after: { status: 'REJECTED', operationType: reqRow.operation_type, selfDecisionBySystemAdmin }
    });

    if (selfDecisionBySystemAdmin) {
      await writeAuditLog(db, {
        propertyId: params.propertyId,
        userId: params.user.id,
        username: params.user.username,
        action: 'SELF_REJECTION_BY_SYSTEM_ADMIN',
        entityType: 'APPROVAL_REQUEST',
        entityId: reqRow.id,
        reason: `رفض ذاتي من مدير النظام للطلب ${reqRow.request_number} (${reqRow.operation_type}) بقيمة ${reqRow.amount} ${reqRow.currency} — سجّله هو بنفسه ورفضه هو (تجاوز فصل المهام المسموح لمدير النظام فقط)`,
        after: { selfDecisionBySystemAdmin: true, decision: 'REJECTED', requestNumber: reqRow.request_number, operationType: reqRow.operation_type, amount: reqRow.amount, currency: reqRow.currency }
      });
    }

    await emitNotification(db, {
      propertyId: params.propertyId,
      type: 'APPROVAL_DECIDED',
      severity: 'error',
      audience: { userId: reqRow.requested_by },
      titleAr: `تم رفض الطلب (${reqRow.request_number})`,
      titleEn: `Request Rejected (${reqRow.request_number})`,
      bodyAr: `السبب: ${rejectReason}`,
      bodyEn: `Reason: ${rejectReason}`,
      linkRoute: '/approvals',
      entityType: 'APPROVAL_REQUEST',
      entityId: reqRow.id,
      data: { approvalId: reqRow.id, requestNumber: reqRow.request_number, decision: 'REJECTED' },
      dedupKey: `APPROVAL_DECIDED:${reqRow.request_number}`
    });

    broadcastEvent(params.propertyId, 'APPROVAL_DECIDED', { approvalId: reqRow.id, status: 'REJECTED' });
    return { status: 'REJECTED', executed: false, rejectionReason: rejectReason };
  }

  // APPROVED
  // Flag a self-approval by the System Admin in the decision trail so it
  // stays visible in the Approvals Center history.
  const approveReason = selfDecisionBySystemAdmin
    ? `${params.reason || 'تم الاعتماد'} [SELF_APPROVAL_BY_SYSTEM_ADMIN]`
    : params.reason || 'تم الاعتماد';
  // Claim the level BEFORE recording/executing (QA 2026-12-25):
  // concurrent approvers on Postgres both read PENDING at the same
  // level; only the CAS winner may record a decision or move money,
  // the loser rolls back with a specific Arabic 409. A failed
  // execution rolls the claim back with the whole transaction.
  if (reqRow.current_level < reqRow.required_levels) {
    const claim = await db.prepare(
      `UPDATE approval_requests SET current_level = ?
       WHERE id = ? AND status = 'PENDING_APPROVAL' AND current_level = ?`
    ).run(reqRow.current_level + 1, reqRow.id, reqRow.current_level);
    if (claim.changes !== 1) {
      throw new ApprovalError('ALREADY_DECIDED', `طلب الاعتماد ${reqRow.request_number} تم البت فيه بالفعل ولا يمكن تعديله — حدّث الصفحة لترى القرار`, 409);
    }
  } else {
    const claim = await db.prepare(
      `UPDATE approval_requests
       SET status = 'APPROVED', final_decision_by = ?, final_decision_at = ?, executed_at = ?
       WHERE id = ? AND status = 'PENDING_APPROVAL' AND current_level = ? AND executed_at IS NULL`
    ).run(params.user.id, new Date().toISOString(), new Date().toISOString(), reqRow.id, reqRow.current_level);
    if (claim.changes !== 1) {
      throw new ApprovalError('ALREADY_DECIDED', `طلب الاعتماد ${reqRow.request_number} تم البت فيه بالفعل ولا يمكن تعديله — حدّث الصفحة لترى القرار`, 409);
    }
  }
  await db.prepare(
    `INSERT INTO approval_decisions (approval_request_id, level, decision, reason, decided_by)
     VALUES (?, ?, 'APPROVED', ?, ?)`
  ).run(reqRow.id, reqRow.current_level, approveReason, params.user.id);

  if (selfDecisionBySystemAdmin) {
    await writeAuditLog(db, {
      propertyId: params.propertyId,
      userId: params.user.id,
      username: params.user.username,
      action: 'SELF_APPROVAL_BY_SYSTEM_ADMIN',
      entityType: 'APPROVAL_REQUEST',
      entityId: reqRow.id,
      reason: `اعتماد ذاتي من مدير النظام للطلب ${reqRow.request_number} (${reqRow.operation_type}) بقيمة ${reqRow.amount} ${reqRow.currency} — سجّله هو بنفسه واعتمده هو (تجاوز فصل المهام المسموح لمدير النظام فقط)`,
      after: { selfDecisionBySystemAdmin: true, decision: 'APPROVED', requestNumber: reqRow.request_number, operationType: reqRow.operation_type, amount: reqRow.amount, currency: reqRow.currency }
    });
  }

  if (reqRow.current_level < reqRow.required_levels) {
    const nextLevel = reqRow.current_level + 1;

    const nextRole = rule.second_approver_role_code || 'ACCOUNTING_MANAGER';
    await emitNotification(db, {
      propertyId: params.propertyId,
      type: 'APPROVAL_PENDING',
      audience: { roleCode: nextRole },
      titleAr: `طلب اعتماد مرحلة ${nextLevel} (${reqRow.request_number})`,
      titleEn: `Level ${nextLevel} Approval Needed (${reqRow.request_number})`,
      bodyAr: `بانتظار الاعتماد النهائي للمبلغ ${reqRow.amount} ${reqRow.currency}`,
      bodyEn: `Awaiting final approval for ${reqRow.amount} ${reqRow.currency}`,
      linkRoute: '/approvals',
      entityType: 'APPROVAL_REQUEST',
      entityId: reqRow.id,
      data: { approvalId: reqRow.id, requestNumber: reqRow.request_number, level: nextLevel, amount: reqRow.amount, currency: reqRow.currency },
      dedupKey: `APPROVAL:${reqRow.request_number}:L${nextLevel}`
    });

    broadcastEvent(params.propertyId, 'APPROVAL_UPDATED', { approvalId: reqRow.id, currentLevel: nextLevel });
    return { status: 'PENDING_APPROVAL', currentLevel: nextLevel, executed: false };
  }

  // Final approval: atomically mark approved & execute ONCE
  const payload = JSON.parse(reqRow.payload_json || '{}');
  const executionResult = await executeApprovedOperation(db, reqRow, payload, params.user, Boolean(prop.require_gateway_settlement_for_card));


  await writeAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'APPROVAL_APPROVED',
    entityType: 'APPROVAL_REQUEST',
    entityId: reqRow.id,
    reason: params.reason || 'تم الاعتماد',
    after: { status: 'APPROVED', operationType: reqRow.operation_type, executionResult, selfDecisionBySystemAdmin }
  });

  // Arabic audit on the affected record itself, so the decision shows in
  // the booking's audit view (the APPROVAL_REQUEST row above does not).
  if (reqRow.entity_type === 'PAYMENT') {
    const pay = await db
      .prepare('SELECT payment_number FROM payments WHERE id = ?')
      .get(Number(reqRow.entity_id)) as { payment_number: string } | undefined;
    const bk = reqRow.booking_id
      ? (await db.prepare('SELECT booking_number FROM bookings WHERE id = ?').get(reqRow.booking_id) as
          | { booking_number: string }
          | undefined)
      : undefined;
    const exec = executionResult as { receiptNumber?: string };
    await writeArabicAuditLog(db, {
      propertyId: params.propertyId,
      userId: params.user.id,
      username: params.user.username,
      action: 'PAYMENT_APPROVED',
      entityType: 'PAYMENT',
      entityId: Number(reqRow.entity_id),
      entityLabel: pay?.payment_number || '',
      messageAr: `تم اعتماد الدفعة ${pay?.payment_number || ''} بقيمة ${reqRow.amount} ${reqRow.currency}${bk ? ` على الحجز ${bk.booking_number}` : ''}${exec.receiptNumber ? ` — سند القبض ${exec.receiptNumber}` : ''}`,
      reason: params.reason || '',
      after: { status: 'APPROVED', amount: reqRow.amount, receiptNumber: exec.receiptNumber || null }
    });
  } else if (reqRow.operation_type === 'RATE_OVERRIDE') {
    // §9 row 5: the approval itself is logged on the BOOKING (the
    // STAY_MODIFIED row for the repricing is written inside
    // applyApprovedRateChange; this row is the manager's decision).
    const exec = executionResult as {
      bookingId?: number;
      bookingNumber?: string;
      roomNumber?: string;
      oldNightlyRate?: number;
      newNightlyRate?: number;
    };
    const bkId = exec.bookingId || reqRow.booking_id;
    const bk = bkId
      ? (await db.prepare('SELECT booking_number FROM bookings WHERE id = ?').get(bkId) as
          | { booking_number: string }
          | undefined)
      : undefined;
    if (bkId && bk) {
      await writeArabicAuditLog(db, {
        propertyId: params.propertyId,
        userId: params.user.id,
        username: params.user.username,
        action: 'RATE_CHANGE_APPROVED',
        entityType: 'BOOKING',
        entityId: bkId,
        entityLabel: bk.booking_number,
        messageAr: `تم اعتماد خفض سعر الليلة للغرفة ${exec.roomNumber || ''} من ${exec.oldNightlyRate ?? ''} إلى ${exec.newNightlyRate ?? ''} ${reqRow.currency} على الحجز ${bk.booking_number} — اعتمده ${params.user.fullName || params.user.username} — السبب الأصلي: ${reqRow.reason}`,
        reason: params.reason || '',
        before: { nightlyRate: exec.oldNightlyRate },
        after: { nightlyRate: exec.newNightlyRate, approvalRequestNumber: reqRow.request_number }
      });
    }
  } else if (reqRow.operation_type === 'EXCEPTIONAL_DISCOUNT') {
    const exec = executionResult as { bookingId?: number; discountAmount?: number };
    const bkId = exec.bookingId || reqRow.booking_id;
    const bk = bkId
      ? (await db.prepare('SELECT booking_number FROM bookings WHERE id = ?').get(bkId) as
          | { booking_number: string }
          | undefined)
      : undefined;
    if (bkId && bk) {
      await writeArabicAuditLog(db, {
        propertyId: params.propertyId,
        userId: params.user.id,
        username: params.user.username,
        action: 'DISCOUNT_APPROVED',
        entityType: 'BOOKING',
        entityId: bkId,
        entityLabel: bk.booking_number,
        messageAr: `تم اعتماد خصم استثنائي بقيمة ${exec.discountAmount ?? reqRow.amount} ${reqRow.currency} على الحجز ${bk.booking_number} — السبب: ${reqRow.reason}`,
        reason: params.reason || '',
        after: { discountAmount: exec.discountAmount ?? reqRow.amount }
      });
    }
  } else if (reqRow.operation_type === 'FB_ORDER_DISCOUNT') {
    const exec = executionResult as { orderId?: number; orderNumber?: string; totalAmount?: number; discountAmount?: number };
    if (exec.orderId) {
      await writeArabicAuditLog(db, {
        propertyId: params.propertyId,
        userId: params.user.id,
        username: params.user.username,
        action: 'FB_ORDER_DISCOUNT_APPROVED',
        entityType: 'FB_ORDER',
        entityId: exec.orderId,
        entityLabel: exec.orderNumber || '',
        messageAr: `تم اعتماد طلب بوفيه ${exec.orderNumber || ''} بخصم ${exec.discountAmount ?? reqRow.amount} ${reqRow.currency} (أكثر من 10%) — الإجمالي بعد الخصم ${exec.totalAmount ?? ''} — السبب: ${reqRow.reason}`,
        reason: params.reason || '',
        after: { orderId: exec.orderId, orderNumber: exec.orderNumber, totalAmount: exec.totalAmount, discountAmount: exec.discountAmount ?? reqRow.amount }
      });
    }
  } else if (reqRow.operation_type === 'BOOKING_CANCEL_FEE') {
    // Track 1 P0: the waiver approval itself is audit-logged on the
    // booking (cancelStay already logs the cancellation; this row is
    // the manager's waiver decision with the amounts).
    const exec = executionResult as { bookingId?: number; policyFee?: number; requestedFee?: number; waivedAmount?: number };
    const bkId = exec.bookingId || reqRow.booking_id;
    const bk = bkId
      ? (await db.prepare('SELECT booking_number FROM bookings WHERE id = ?').get(bkId) as
          | { booking_number: string }
          | undefined)
      : undefined;
    if (bkId && bk) {
      await writeArabicAuditLog(db, {
        propertyId: params.propertyId,
        userId: params.user.id,
        username: params.user.username,
        action: 'CANCELLATION_FEE_WAIVER_APPROVED',
        entityType: 'BOOKING',
        entityId: bkId,
        entityLabel: bk.booking_number,
        messageAr: `تم اعتماد إعفاء من رسوم الإلغاء على الحجز ${bk.booking_number}: الرسوم حسب السياسة ${exec.policyFee ?? ''} ${reqRow.currency}، المعتمدة ${exec.requestedFee ?? ''} ${reqRow.currency} (إعفاء ${exec.waivedAmount ?? reqRow.amount} ${reqRow.currency}) — السبب: ${reqRow.reason}`,
        reason: params.reason || '',
        after: { policyFee: exec.policyFee, requestedFee: exec.requestedFee, waivedAmount: exec.waivedAmount ?? reqRow.amount }
      });
    }
  } else if (reqRow.operation_type === 'MANUAL_JOURNAL') {
    const exec = executionResult as { journalEntryId?: number; entryNumber?: string };
    await writeArabicAuditLog(db, {
      propertyId: params.propertyId,
      userId: params.user.id,
      username: params.user.username,
      action: 'MANUAL_JOURNAL_APPROVED',
      entityType: 'JOURNAL_ENTRY',
      entityId: Number(reqRow.entity_id),
      entityLabel: exec.entryNumber || '',
      messageAr: `تم اعتماد القيد اليدوي ${exec.entryNumber || ''} بقيمة ${reqRow.amount} ${reqRow.currency} وتم ترحيله`,
      reason: params.reason || '',
      after: { status: 'POSTED', amount: reqRow.amount, journalEntryId: exec.journalEntryId }
    });
  } else if (reqRow.operation_type === 'SALARY_ADVANCE') {
    const exec = executionResult as { advanceId?: number; voucherNumber?: string };
    await writeArabicAuditLog(db, {
      propertyId: params.propertyId,
      userId: params.user.id,
      username: params.user.username,
      action: 'ADVANCE_APPROVED',
      entityType: 'EMPLOYEE_ADVANCE',
      entityId: Number(reqRow.entity_id),
      entityLabel: exec.voucherNumber || '',
      messageAr: `تم اعتماد سلفة ${exec.voucherNumber || ''} بقيمة ${reqRow.amount} ${reqRow.currency} — بانتظار الصرف (لا يتحرك مال عند الاعتماد)`,
      reason: params.reason || '',
      after: { status: 'APPROVED', amount: reqRow.amount }
    });
  } else if (reqRow.operation_type === 'PAYROLL_RUN') {
    const exec = executionResult as { journalEntryId?: number | null; journalNumber?: string | null };
    await writeArabicAuditLog(db, {
      propertyId: params.propertyId,
      userId: params.user.id,
      username: params.user.username,
      action: 'PAYROLL_RUN_APPROVED',
      entityType: 'PAYROLL_RUN',
      entityId: Number(reqRow.entity_id),
      entityLabel: (payload.voucherNumber as string) || '',
      messageAr: `تم اعتماد مسير الرواتب ${(payload.voucherNumber as string) || ''} بقيمة صافي ${reqRow.amount} ${reqRow.currency}${exec.journalNumber ? ` — قيد الاستحقاق ${exec.journalNumber}` : ''}`,
      reason: params.reason || '',
      after: { status: 'APPROVED', amount: reqRow.amount, journalEntryId: exec.journalEntryId }
    });
  } else if (reqRow.operation_type === 'LEAVE_REQUEST') {
    await writeArabicAuditLog(db, {
      propertyId: params.propertyId,
      userId: params.user.id,
      username: params.user.username,
      action: 'LEAVE_APPROVED',
      entityType: 'LEAVE_REQUEST',
      entityId: Number(reqRow.entity_id),
      entityLabel: '',
      messageAr: `تم اعتماد طلب الإجازة — ${reqRow.reason}`,
      reason: params.reason || '',
      after: { status: 'APPROVED' }
    });
  } else if (reqRow.operation_type === 'GUEST_CREDIT_SPEND' || reqRow.operation_type === 'GUEST_CREDIT_REFUND') {
    const exec = executionResult as { journalEntryId?: number; amount?: number };
    await writeArabicAuditLog(db, {
      propertyId: params.propertyId,
      userId: params.user.id,
      username: params.user.username,
      action: reqRow.operation_type === 'GUEST_CREDIT_REFUND' ? 'GUEST_CREDIT_REFUND_APPROVED' : 'GUEST_CREDIT_SPEND_APPROVED',
      entityType: 'GUEST',
      entityId: reqRow.guest_id || 0,
      entityLabel: '',
      messageAr:
        reqRow.operation_type === 'GUEST_CREDIT_REFUND'
          ? `تم اعتماد استرداد ${exec.amount ?? reqRow.amount} ${reqRow.currency} نقدًا من رصيد الضيف`
          : `تم اعتماد صرف ${exec.amount ?? reqRow.amount} ${reqRow.currency} من رصيد الضيف — قيد داخلي فقط، لم تتحرك نقدية`,
      reason: params.reason || '',
      after: { status: 'APPROVED', amount: exec.amount ?? reqRow.amount, journalEntryId: exec.journalEntryId }
    });
  } else if (reqRow.operation_type === 'PROFIT_DISTRIBUTION') {
    const exec = executionResult as { distributionNumber?: string; journalNumber?: string; totalDistributed?: number };
    await writeArabicAuditLog(db, {
      propertyId: params.propertyId,
      userId: params.user.id,
      username: params.user.username,
      action: 'PROFIT_DISTRIBUTION_APPROVED',
      entityType: 'PROFIT_DISTRIBUTION',
      entityId: Number(reqRow.entity_id),
      entityLabel: exec.distributionNumber || '',
      messageAr: `تم اعتماد توزيع الأرباح ${exec.distributionNumber || ''} بقيمة ${exec.totalDistributed ?? reqRow.amount} ${reqRow.currency} — قيد التوزيع ${exec.journalNumber || ''} (مدين 3102 / دائن 2305)`,
      reason: params.reason || '',
      after: { status: 'APPROVED', amount: exec.totalDistributed ?? reqRow.amount, journalNumber: exec.journalNumber }
    });
  } else if (reqRow.operation_type === 'PARTNER_WITHDRAWAL') {
    const exec = executionResult as { withdrawalNumber?: string; journalNumber?: string; amount?: number };
    await writeArabicAuditLog(db, {
      propertyId: params.propertyId,
      userId: params.user.id,
      username: params.user.username,
      action: 'PARTNER_WITHDRAWAL_APPROVED',
      entityType: 'PARTNER_WITHDRAWAL',
      entityId: Number(reqRow.entity_id),
      entityLabel: exec.withdrawalNumber || '',
      messageAr: `تم اعتماد سحب الأرباح ${exec.withdrawalNumber || ''} بقيمة ${exec.amount ?? reqRow.amount} ${reqRow.currency} نقدًا — قيد ${exec.journalNumber || ''} (مدين 2305 / دائن الحاوية)`,
      reason: params.reason || '',
      after: { status: 'APPROVED', amount: exec.amount ?? reqRow.amount, journalNumber: exec.journalNumber }
    });
  }
  // Note: no CURRENCY_EXCHANGE audit branch here — executeApprovedOperation
  // already writes the (richer) CURRENCY_EXCHANGE_APPROVED row with guest,
  // both amounts, rate and journal number. A second write here would
  // duplicate it in the audit log (caught at integration).

  await emitNotification(db, {
    propertyId: params.propertyId,
    type: 'APPROVAL_DECIDED',
    severity: 'success',
    audience: { userId: reqRow.requested_by },
    titleAr: `تم اعتماد الطلب (${reqRow.request_number})`,
    titleEn: `Request Approved (${reqRow.request_number})`,
    bodyAr: `تم تنفيذ العملية بنجاح للمبلغ ${reqRow.amount} ${reqRow.currency}`,
    bodyEn: `Operation executed for ${reqRow.amount} ${reqRow.currency}`,
    linkRoute: '/approvals',
    entityType: 'APPROVAL_REQUEST',
    entityId: reqRow.id,
    data: { approvalId: reqRow.id, requestNumber: reqRow.request_number, decision: 'APPROVED', amount: reqRow.amount, currency: reqRow.currency },
    dedupKey: `APPROVAL_DECIDED:${reqRow.request_number}`
  });

  broadcastEvent(params.propertyId, 'APPROVAL_DECIDED', { approvalId: reqRow.id, status: 'APPROVED' });
  return { status: 'APPROVED', executed: true, executionResult };
}

async function handleRejectionSideEffects(
  db: Db,
  reqRow: { property_id: number; entity_type: string; entity_id: string },
  user: AuthUser,
  reason: string
) {
  if (reqRow.entity_type === 'PAYMENT') {
    await db.prepare(
      `UPDATE payments
       SET status = 'REJECTED', rejection_reason = ?, approved_by = ?, approved_at = ?
       WHERE id = ? AND status = 'PENDING_APPROVAL'`
    ).run(reason, user.id, new Date().toISOString(), Number(reqRow.entity_id));
  } else if (reqRow.entity_type === 'INVOICE') {
    await db.prepare(
      `UPDATE invoices SET status = 'ISSUED' WHERE id = ? AND status = 'VOID_PENDING'`
    ).run(Number(reqRow.entity_id));
  } else if (reqRow.entity_type === 'CURRENCY_EXCHANGE') {
    await db.prepare(
      `UPDATE currency_exchanges
       SET status = 'REJECTED', rejection_reason = ?
       WHERE id = ? AND status = 'PENDING_APPROVAL'`
    ).run(reason, Number(reqRow.entity_id));
  } else if (reqRow.entity_type === 'EXPENSE') {
    // Rejection moves NO money and posts NO journal — the expense
    // simply stays recorded as REJECTED with the reason.
    await db.prepare(
      `UPDATE expenses
       SET status = 'REJECTED', rejection_reason = ?, approved_by = ?, updated_at = ?
       WHERE id = ? AND status = 'PENDING_APPROVAL'`
    ).run(reason, user.id, new Date().toISOString(), Number(reqRow.entity_id));
  } else if (reqRow.entity_type === 'EMPLOYEE_ADVANCE') {
    // HR: a rejected advance stays REJECTED with the reason — no money
    // ever moved (disbursement is a separate step after approval).
    await rejectAdvance(db, reqRow.property_id, Number(reqRow.entity_id), reason, user);
  } else if (reqRow.entity_type === 'PAYROLL_RUN') {
    // HR: rejection is NOT terminal — the run goes back to REJECTED
    // so it can be corrected, reopened to DRAFT and re-submitted.
    await rejectRun(db, reqRow.property_id, Number(reqRow.entity_id), reason, user);
  } else if (reqRow.entity_type === 'GUEST_CREDIT') {
    // Guest credit (migration 041): rejection releases the reservation
    // — the spend/refund never posted, so there is nothing to reverse.
    await markGuestCreditRejected(db, Number(reqRow.entity_id), reason, user.id);
  } else if (reqRow.entity_type === 'PROFIT_DISTRIBUTION') {
    // Profit distribution (migration 043): no journal exists — the
    // row just stays REJECTED with the reason; it can be re-created.
    await rejectDistribution(db, reqRow.property_id, Number(reqRow.entity_id), reason, user.id);
  } else if (reqRow.entity_type === 'PARTNER_WITHDRAWAL') {
    // Partner withdrawal (migration 043): rejection releases the
    // reservation (computed balance) — no money ever moved.
    await rejectWithdrawal(db, reqRow.property_id, Number(reqRow.entity_id), reason, user.id);
  } else if (reqRow.entity_type === 'LEAVE_REQUEST') {
    await rejectLeave(db, reqRow.property_id, Number(reqRow.entity_id), reason, user);
  }
}

/**
 * Guest credit (migration 041): how much of an inbound payment becomes
 * the guest's credit at approval time. Direct top-up (no booking) =
 * the whole payment; a booking payment = only the part above the due.
 * Card payments awaiting gateway settlement convert at settlement,
 * when the money has actually arrived — never before.
 */
async function guestCreditTopUpBase(
  db: Db,
  payment: { direction: string; guest_id: number | null; booking_id: number | null; amount: number },
  payload: Record<string, unknown>,
  isCardNeedingGateway: boolean
): Promise<number> {
  if (payment.direction !== 'INBOUND' || !payment.guest_id) return 0;
  // A direct top-up is credit in full even while the card sits in
  // clearing — the journal credits 2304 at approval, but the top-up
  // row itself stays PENDING (unspendable) until gateway settlement.
  if (payload.creditTopUp === true && !payment.booking_id) return roundMoney(payment.amount);
  if (isCardNeedingGateway) return 0;
  if (payment.booking_id) return await computeNewOverpaymentBase(db, payment.booking_id, payment.amount);
  return 0;
}

async function executeApprovedOperation(
  db: Db,
  reqRow: {
    id: number;
    property_id: number;
    request_number: string;
    operation_type: string;
    entity_type: string;
    entity_id: string;
    booking_id: number | null;
    guest_id: number | null;
    supplier_id: number | null;
    cash_box_id: number | null;
    payment_method: string;
    amount: number;
    reason: string;
    requested_by: number;
  },
  payload: Record<string, unknown>,
  approver: AuthUser,
  requireGatewayForCard: boolean
) {
  const propertyId = reqRow.property_id;
  const today = formatDateISO();

  // G4: a manual journal was created DRAFT and waits here. Final
  // approval is the posting moment — the draft's lines are re-checked
  // (period still open, still balanced) and flipped to POSTED with
  // the approver recorded. The approver is never the creator: SoD
  // was already enforced in decideApprovalRequest above.
  if (reqRow.operation_type === 'MANUAL_JOURNAL') {
    const journalId = Number(reqRow.entity_id);
    const posted = await postDraftJournalEntry(db, propertyId, journalId, approver.id, approver.username);
    return { journalEntryId: posted.id, entryNumber: posted.entryNumber, totalDebit: posted.totalDebit };
  }

  // Expenses use the SAME EXPENSE_PAYMENT operation as the generic
  // container withdraw, but their entity is an EXPENSE row, not a
  // PAYMENT row — the payment branch below would look for a payment
  // that does not exist. Posting (JE + portion move) lives in
  // expenseService so the direct-post path and this approval path
  // execute exactly the same code.
  if (reqRow.operation_type === 'EXPENSE_PAYMENT' && reqRow.entity_type === 'EXPENSE') {
    const expense = await getExpenseOrThrow(db, propertyId, Number(reqRow.entity_id));
    const exec = await executeExpensePosting(db, propertyId, expense, approver);
    return { expenseId: expense.id, voucherNumber: expense.voucher_number, journalEntryId: exec.journalEntryId };
  }

  if (reqRow.operation_type === 'PAYMENT_RECEIPT' || reqRow.operation_type === 'REFUND' || reqRow.operation_type === 'EXPENSE_PAYMENT') {
    const paymentId = Number(reqRow.entity_id);
    const payment = await db
      .prepare('SELECT * FROM payments WHERE id = ? AND property_id = ?')
      .get(paymentId, propertyId) as
      | {
          id: number;
          payment_number: string;
          direction: 'INBOUND' | 'OUTBOUND' | 'REFUND';
          booking_id: number | null;
          stay_id: number | null;
          guest_id: number | null;
          supplier_id: number | null;
          invoice_id: number | null;
          cash_box_id: number;
          container_id: number | null;
          payment_method: string;
          amount: number;
          currency: string | null;
          original_amount: number | null;
          amount_booking_currency: number | null;
          exchange_rate: number | null;
          exchange_rate_source: string | null;
          status: string;
          gateway_status: string;
          recorded_by: number;
        }
      | undefined;

    if (!payment || payment.status !== 'PENDING_APPROVAL') {
      throw new ApprovalError('INVALID_PAYMENT_STATE', 'الدفعة ليست بانتظار الاعتماد', 409);
    }

    // P0-1 backstop (Track 2): a payment linked to a buffet order that
    // was voided after recording must never be approved — the void
    // cancels pending payments itself, but a race (void + approve in
    // flight) must still refuse here instead of posting money against
    // a voided order.
    if ((payment as unknown as { pos_order_id?: number | null }).pos_order_id) {
      const linkedOrder = await db
        .prepare(`SELECT payment_status, order_number FROM pos_orders WHERE id = ? AND property_id = ?`)
        .get((payment as unknown as { pos_order_id: number }).pos_order_id, propertyId) as
        | { payment_status: string; order_number: string }
        | undefined;
      if (linkedOrder?.payment_status === 'VOIDED') {
        throw new ApprovalError(
          'ORDER_VOIDED',
          `لا يمكن اعتماد الدفعة — الطلب ${linkedOrder.order_number} ملغى`,
          409
        );
      }
    }

    const cashBox = await db
      .prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?')
      .get(payment.cash_box_id, propertyId) as { id: number; account_id: number; current_balance: number; name_ar: string; currency: string };
    if (!cashBox) {
      throw new ApprovalError('CASH_BOX_MISSING', 'الخزنة غير موجودة', 404);
    }

    // The payment was recorded against a CONTAINER (the box is derived
    // from it). Settlement moves the container's balance and posts the
    // journal on the container's own GL account.
    let container = payment.container_id
      ? await getContainerOrThrow(db, propertyId, payment.container_id)
      : null;
    // QA0102: a payment recorded BEFORE migration 100 merged the
    // separate InstaPay container into the bank account can still be
    // pending against that now-inactive container. Approving it used
    // to land the money back in the inactive container (resurrected
    // balance outside the method hierarchy, invisible to staff).
    // InstaPay IS the bank account (Muhammad's design), so a legacy
    // INSTAPAY-kind pending repoints to the same-currency active
    // bank container at execution, audited; any other inactive
    // container refuses until a manager corrects the method first.
    if (container && !((container.is_active as unknown) === true || Number(container.is_active) === 1)) {
      const bank = String(container.kind || '').toUpperCase() === 'INSTAPAY'
        ? await db.prepare(
            `SELECT * FROM cash_containers
             WHERE property_id = ? AND kind = 'BANK' AND UPPER(currency) = UPPER(?) AND is_active = true
             ORDER BY CASE WHEN code = 'CNT-CB-BANK' THEN 0 ELSE 1 END, id ASC LIMIT 1`
          ).get(propertyId, container.currency) as typeof container | undefined
        : undefined;
      if (!bank) {
        throw new ApprovalError(
          'CONTAINER_INACTIVE',
          `لا يمكن اعتماد الدفعة ${payment.payment_number} — الحاوية المسجلة عليها (${container.name_ar}) غير مفعّلة. صحّح طريقة الدفع أولًا من مركز الاعتمادات ثم اعتمدها`,
          409
        );
      }
      await db.prepare('UPDATE payments SET container_id = ?, payment_method = ? WHERE id = ?')
        .run(bank.id, 'BANK_TRANSFER', payment.id);
      await db.prepare('UPDATE approval_requests SET payment_method = ? WHERE id = ?')
        .run('BANK_TRANSFER', reqRow.id);
      await writeArabicAuditLog(db, {
        propertyId,
        userId: approver.id,
        username: approver.username,
        action: 'PAYMENT_CONTAINER_REPOINTED',
        entityType: 'PAYMENT',
        entityId: payment.id,
        entityLabel: payment.payment_number,
        messageAr: `دفعة ${payment.payment_number} كانت معلّقة على حاوية إنستاباي المنفصلة المدمجة (${container.name_ar}) — عند الاعتماد نُقلت إلى الحساب البنكي (${bank.name_ar}) لأن الإنستاباي على الحساب البنكي نفسه`,
        before: { containerId: container.id, containerCode: container.code },
        after: { containerId: bank.id, containerCode: bank.code, paymentMethod: 'BANK_TRANSFER' }
      });
      payment.container_id = bank.id;
      payment.payment_method = 'BANK_TRANSFER';
      container = bank;
    }
    const cashAccountId = container ? container.account_id : cashBox.account_id;

    // Gateway policy frozen at payment recording (payload snapshot,
  // QA27): toggling require_gateway_settlement_for_card while the
  // payment awaits approval must not reroute its money.
  const gatewayFrozen = typeof payload.requireGatewayForCard === 'boolean'
    ? payload.requireGatewayForCard : requireGatewayForCard;
  const isCardNeedingGateway = payment.payment_method === 'CARD' && gatewayFrozen && payment.direction === 'INBOUND';
    const receiptNumber = await nextSequenceNumber(db, 'payments', 'receipt_number', 'RCP', propertyId);

    // Determine target cash/clearing account & ledger accounts
    let debitAccId: number;
    let creditAccId: number;
    const guestArId = await getAccountIdByRole(db, propertyId, 'GUEST_AR');

    if (payment.direction === 'INBOUND') {
      if (isCardNeedingGateway) {
        // Card payment approved by manager, held in Card Clearing until gateway settles!
        debitAccId = await getAccountIdByRole(db, propertyId, 'CARD_CLEARING');
      } else {
        debitAccId = cashAccountId;
      }
      creditAccId = guestArId;
    } else if (payment.direction === 'REFUND') {
      debitAccId = guestArId;
      creditAccId = cashAccountId;
    } else {
      // OUTBOUND expense
      debitAccId = Number(payload.expenseAccountId || await getAccountIdByRole(db, propertyId, 'EXP_MAINTENANCE'));
      creditAccId = cashAccountId;
    }

    // Guest credit (migration 041): the part of an inbound payment
    // above the booking due is NOT a smaller receivable — it is the
    // hotel's liability to the guest (2304). A direct top-up (no
    // booking, creditTopUp flag) is credit in full. A card payment
    // still awaiting gateway settlement converts only at settlement,
    // when the money has actually arrived.
    const creditTopUpBase = await guestCreditTopUpBase(db, payment, payload, isCardNeedingGateway);
    const creditSideLines: Array<{
      accountId: number;
      debit: number;
      credit: number;
      description: string;
      partyType: string;
      partyId: number | null;
    }> =
      creditTopUpBase > 0
        ? [
            ...(roundMoney(payment.amount - creditTopUpBase) > 0
              ? [
                  {
                    accountId: creditAccId,
                    debit: 0,
                    credit: roundMoney(payment.amount - creditTopUpBase),
                    description: receiptNumber,
                    partyType: payment.guest_id ? 'GUEST' : '',
                    partyId: payment.guest_id
                  }
                ]
              : []),
            {
              accountId: await getAccountIdByRole(db, propertyId, 'GUEST_CREDIT'),
              debit: 0,
              credit: creditTopUpBase,
              description: `رصيد ائتماني للضيف — ${receiptNumber}`,
              partyType: payment.guest_id ? 'GUEST' : '',
              partyId: payment.guest_id
            }
          ]
        : [
            {
              accountId: creditAccId,
              debit: 0,
              credit: payment.amount,
              description: receiptNumber,
              partyType: payment.guest_id ? 'GUEST' : '',
              partyId: payment.guest_id
            }
          ];

    const je = await postJournalEntry(db, {
      propertyId,
      entryDate: today,
      sourceModule: 'PAYMENTS',
      sourceId: payment.id,
      referenceNumber: receiptNumber,
      description: `${payment.direction === 'INBOUND' ? 'سند قبض معتمد' : payment.direction === 'REFUND' ? 'رد مبلغ للنزيل' : 'سند صرف معتمد'} - ${payment.payment_number}`,
      createdBy: payment.id ? reqRow.requested_by : approver.id,
      approvedBy: approver.id,
      lines: [
        {
          accountId: debitAccId,
          debit: payment.amount,
          credit: 0,
          description: payment.payment_method,
          partyType: payment.guest_id ? 'GUEST' : '',
          partyId: payment.guest_id
        },
        ...creditSideLines
      ]
    });

    // Update cash box ONLY if not awaiting card gateway settlement.
    // The box balance moves in the BOX's currency, not the base
    // amount: a USD payment into a USD box adds the original USD
    // amount; into a base-currency box it adds the base amount. Any
    // other combination is refused — crediting a box 1:1 across
    // currencies is the screenshot bug again. (The journal entry
    // above stays in base currency: the GL is base-denominated.)
    if (!isCardNeedingGateway) {
      if (container) {
        // The container's amount is expressed in the container's own
        // currency (the base amount, or the original amount for a
        // foreign-currency container). applyContainerDelta also moves
        // the primary box for mirror containers, so legacy box totals
        // stay in sync.
        const containerAmount = await containerAmountForPayment(db, propertyId, container, payment);
        const signed = payment.direction === 'INBOUND' ? containerAmount : -containerAmount;
        // Migration 023: settle into the portion of the box the payment
        // was RECORDED against (payments.cash_box_id — FD for bookings,
        // FB for buffet). Without boxId the delta lands in the
        // container's PRIMARY portion (CB-FB for the shared cash pot),
        // so an FD booking payment settled into the buffet drawer.
        await applyContainerDelta(db, propertyId, container, signed, {
          txType: payment.direction === 'INBOUND' ? 'DEPOSIT' : 'WITHDRAWAL',
          boxTxType: payment.direction === 'INBOUND' ? 'RECEIPT' : 'PAYMENT',
          description: `${receiptNumber} - ${payment.payment_number}`,
          journalEntryId: je.id,
          boxId: payment.cash_box_id,
          userId: approver.id,
          referenceType: 'PAYMENT',
          referenceId: String(payment.id),
          // Frozen FX on the container movement too (migration 092):
          // treasury reports read rate + converted base from here.
          fxRate: payment.exchange_rate && Number(payment.exchange_rate) !== 1 ? Number(payment.exchange_rate) : null,
          fxSource: payment.exchange_rate_source || '',
          amountConverted: Number(payment.amount)
        });
      } else {
        const baseCurrency = await getBaseCurrency(db, propertyId);
        const boxCurrency = String(cashBox.currency || baseCurrency).toUpperCase();
        let boxAmount: number;
        if (boxCurrency === baseCurrency.toUpperCase()) {
          boxAmount = payment.amount;
        } else if (payment.currency && boxCurrency === String(payment.currency).toUpperCase()) {
          boxAmount = roundMoney(Number(payment.original_amount ?? payment.amount));
        } else {
          throw new AccountingError(
            'CURRENCY_MISMATCH',
            `لا يمكن تحصيل دفعة ${payment.payment_number} (${payment.currency || baseCurrency}) من/إلى خزينة ${cashBox.name_ar} (${cashBox.currency}) — اختر خزينة بنفس عملة الدفعة أو بالعملة الأساسية (${baseCurrency})`,
            409
          );
        }
        const signed = payment.direction === 'INBOUND' ? boxAmount : -boxAmount;
        const newBalance = roundMoney(cashBox.current_balance + signed);
        if (newBalance < 0) {
          throw new AccountingError('INSUFFICIENT_CASH', `Insufficient balance in ${cashBox.name_ar}`, 409);
        }
        await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBalance, cashBox.id);
        await db.prepare(
          `INSERT INTO cash_box_transactions (
            property_id, cash_box_id, tx_type, amount, signed_amount, balance_after,
            payment_method, reference_type, reference_id, description, journal_entry_id, created_by, approved_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PAYMENT', ?, ?, ?, ?, ?)`
        ).run(
          propertyId,
          cashBox.id,
          payment.direction === 'INBOUND' ? 'RECEIPT' : 'PAYMENT',
          boxAmount,
          signed,
          newBalance,
          payment.payment_method,
          String(payment.id),
          `${receiptNumber} - ${payment.payment_number}`,
          je.id,
          reqRow.requested_by,
          approver.id
        );
      }
    }

    const gatewayStatus = isCardNeedingGateway ? 'PENDING_GATEWAY' : 'NOT_APPLICABLE';
    await db.prepare(
      `UPDATE payments
       SET status = 'APPROVED', gateway_status = ?, receipt_number = ?, journal_entry_id = ?,
           approved_by = ?, approved_at = ?
       WHERE id = ?`
    ).run(gatewayStatus, receiptNumber, je.id, approver.id, new Date().toISOString(), payment.id);

    // Guest credit (migration 041): the overpayment / top-up part of
    // this payment becomes the guest's credit balance (2304) — the
    // liability row lives next to the payment, same journal entry.
    // A direct top-up flips its PENDING row to APPROVED (cash/card
    // settled now); a card top-up still awaiting gateway settlement
    // keeps the row PENDING until settlement flips it. A booking
    // overpayment inserts its APPROVED row here (its amount was only
    // known at approval).
    if (creditTopUpBase > 0 && payment.guest_id) {
      if (payload.creditTopUp === true && !payment.booking_id) {
        if (!isCardNeedingGateway) {
          const flipped = await approvePendingTopUpForPayment(db, propertyId, payment.id, je.id, approver.id);
          if (!flipped) {
            await recordTopUpFromPayment(db, {
              propertyId,
              guestId: payment.guest_id,
              bookingId: payment.booking_id,
              amount: creditTopUpBase,
              currency: await getBaseCurrency(db, propertyId),
              paymentId: payment.id,
              journalEntryId: je.id,
              recordedBy: payment.recorded_by ?? reqRow.requested_by,
              approvedBy: approver.id,
              approverUsername: approver.username
            });
          }
        }
      } else {
        await recordTopUpFromPayment(db, {
          propertyId,
          guestId: payment.guest_id,
          bookingId: payment.booking_id,
          amount: creditTopUpBase,
          currency: await getBaseCurrency(db, propertyId),
          paymentId: payment.id,
          journalEntryId: je.id,
          recordedBy: payment.recorded_by ?? reqRow.requested_by,
          approvedBy: approver.id,
          approverUsername: approver.username
        });
      }
    }

    // Update invoice paid_amount if linked and not waiting gateway.
    // Invoices are in the BOOKING currency, so the increment must be
    // the payment's frozen booking-currency amount — adding the base
    // amount 1:1 is the screenshot bug again (a 6,048 USD invoice
    // would show ~290,000 paid from one EGP-denominated payment).
    // Refunds reduce the paid amount (never below 0).
    if (payment.invoice_id && !isCardNeedingGateway && (payment.direction === 'INBOUND' || payment.direction === 'REFUND')) {
      const inv = await db.prepare('SELECT id, total_amount, paid_amount FROM invoices WHERE id = ?').get(payment.invoice_id) as
        | { id: number; total_amount: number; paid_amount: number }
        | undefined;
      if (inv) {
        const paidInBooking = roundMoney(Number(payment.amount_booking_currency ?? payment.amount));
        const delta = payment.direction === 'INBOUND' ? paidInBooking : -paidInBooking;
        const newPaid = roundMoney(Math.max(0, inv.paid_amount + delta));
        const newStatus = newPaid >= inv.total_amount ? 'PAID' : newPaid > 0 ? 'PARTIALLY_PAID' : 'ISSUED';
        await db.prepare('UPDATE invoices SET paid_amount = ?, status = ? WHERE id = ?').run(newPaid, newStatus, inv.id);
      }
    }

    // Auto-archive: an approved, settled (non-gateway-pending)
    // inbound payment that brings a buffet/POS room card's remaining
    // to 0 closes the card and moves it to the archive automatically.
    // Manager approval stays the gate — this runs only now, after the
    // payment is APPROVED. Card payments awaiting gateway settlement
    // do not count yet; they archive on gateway settlement instead.
    if (payment.booking_id && payment.direction === 'INBOUND' && !isCardNeedingGateway) {
      await autoArchiveFbCard(db, propertyId, payment.booking_id, approver);
    }

    broadcastEvent(propertyId, 'PAYMENT_APPROVED', { paymentId: payment.id, bookingId: payment.booking_id });
    return { paymentId: payment.id, receiptNumber, journalEntryId: je.id, gatewayStatus, guestCreditTopUp: creditTopUpBase };
  }

  // Guest credit (migration 041): spend / refund executions. The
  // decision (SoD + manager role) was already enforced above by
  // decideApprovalRequest; these executors post the journals.
  if (reqRow.operation_type === 'GUEST_CREDIT_SPEND') {
    const tx = await getGuestCreditTxOrThrow(db, propertyId, Number(reqRow.entity_id));
    const exec = await executeSpendApproval(db, propertyId, tx, approver);
    return { transactionId: exec.transactionId, journalEntryId: exec.journalEntryId, guestId: tx.guest_id, amount: tx.amount };
  }

  if (reqRow.operation_type === 'GUEST_CREDIT_REFUND') {
    const tx = await getGuestCreditTxOrThrow(db, propertyId, Number(reqRow.entity_id));
    const exec = await executeRefundApproval(db, propertyId, tx, approver);
    return { transactionId: exec.transactionId, journalEntryId: exec.journalEntryId, guestId: tx.guest_id, amount: tx.amount };
  }

  // Profit distribution (migration 043): approval IS the posting
  // moment — the executor re-validates the period, the base and both
  // caps fresh, then posts Dr 3102 / Cr 2305 in the same transaction
  // as the request's APPROVED flip (payroll pattern).
  if (reqRow.operation_type === 'PROFIT_DISTRIBUTION') {
    const exec = await executeProfitDistributionApproval(db, {
      propertyId,
      distributionId: Number(reqRow.entity_id),
      approver,
      requestedBy: reqRow.requested_by
    });
    return { distributionId: exec.distributionId, distributionNumber: exec.distributionNumber, journalEntryId: exec.journalEntryId, journalNumber: exec.journalNumber, totalDistributed: exec.totalDistributed };
  }

  if (reqRow.operation_type === 'PARTNER_WITHDRAWAL') {
    const exec = await executePartnerWithdrawalApproval(db, {
      propertyId,
      withdrawalId: Number(reqRow.entity_id),
      approver,
      requestedBy: reqRow.requested_by
    });
    return { withdrawalId: exec.withdrawalId, withdrawalNumber: exec.withdrawalNumber, journalEntryId: exec.journalEntryId, journalNumber: exec.journalNumber, amount: exec.amount };
  }

  if (reqRow.operation_type === 'EXCEPTIONAL_DISCOUNT') {
    const bookingId = Number(payload.bookingId || reqRow.booking_id);
    const stayId = payload.stayId ? Number(payload.stayId) : null;
    const discountAmount = roundMoney(reqRow.amount);
    // QA 2026-12-27: re-validate at execution — booking must belong
    // to this property, and cumulative approved discounts may never
    // exceed the booking total (stacked discount requests used to
    // drive guest AR negative, i.e. the hotel owing the guest).
    const bk = await db
      .prepare(`SELECT bk.id, bk.primary_guest_id, bk.status,
                       COALESCE((SELECT SUM(total_room_amount) FROM stays WHERE booking_id = bk.id AND status NOT IN ('CANCELLED','NO_SHOW')), 0) AS total_amount
                FROM bookings bk WHERE bk.id = ? AND bk.property_id = ?`)
      .get(bookingId, propertyId) as { id: number; primary_guest_id: number; total_amount: number; status: string } | undefined;
    if (!bk) throw new ApprovalError('BOOKING_NOT_FOUND', 'الحجز غير موجود في هذا الفندق — لم يُنفَّذ الخصم', 404);
    if (['CANCELLED', 'NO_SHOW'].includes(bk.status)) {
      throw new ApprovalError('BOOKING_CLOSED', 'لا خصم على حجز ملغي أو لم يحضر — لم يُنفَّذ الخصم', 409);
    }
    const prior = await db
      .prepare(
        `SELECT COALESCE(SUM(-total_amount), 0) AS s FROM folio_charges
         WHERE property_id = ? AND booking_id = ? AND charge_type = 'DISCOUNT' AND total_amount < 0`
      )
      .get(propertyId, bookingId) as { s: number };
    if (roundMoney(Number(prior.s || 0) + discountAmount) > roundMoney(Number(bk.total_amount || 0))) {
      throw new ApprovalError(
        'DISCOUNT_EXCEEDS_BOOKING',
        `مجموع الخصومات المعتمدة على الحجز سيتجاوز إجماليه (${bk.total_amount}) — لم يُنفَّذ الخصم`,
        409
      );
    }

    const discAccId = await getAccountIdByRole(db, propertyId, 'EXP_DISCOUNT');
    const guestArId = await getAccountIdByRole(db, propertyId, 'GUEST_AR');
    const je = await postJournalEntry(db, {
      propertyId,
      entryDate: today,
      sourceModule: 'APPROVALS',
      sourceId: reqRow.id,
      referenceNumber: reqRow.request_number,
      description: `خصم استثنائي معتمد للحجز #${bookingId}: ${reqRow.reason}`,
      createdBy: reqRow.requested_by,
      approvedBy: approver.id,
      lines: [
        { accountId: discAccId, debit: discountAmount, credit: 0, description: reqRow.reason, costCenterId: await getCostCenterIdByCode(db, propertyId, 'CC-ROOMS') },
        { accountId: guestArId, debit: 0, credit: discountAmount, description: `Booking #${bookingId}`, partyType: 'GUEST', partyId: bk.primary_guest_id }
      ]
    });

    await db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, ?, 'DISCOUNT', 'APPROVALS', ?, ?, 1, ?, 0, ?, ?, ?, ?)`
    ).run(
      propertyId,
      bookingId,
      stayId,
      bk.primary_guest_id,
      String(reqRow.id),
      `خصم استثنائي: ${reqRow.reason}`,
      -discountAmount,
      -discountAmount,
      today,
      je.id,
      approver.id
    );

    return { bookingId, discountAmount, journalEntryId: je.id };
  }

  if (reqRow.operation_type === 'RATE_OVERRIDE') {
    // Rate cut approved by the manager: the ONLY place an approved
    // override lands. applyApprovedRateChange re-validates fresh
    // (STAY_CLOSED / STALE_RATE / suite) and reprices via updateStayCore
    // — ADJUSTMENT folio row + balanced journal when a ROOM charge was
    // already posted, half-day + tax recomputed, channel money
    // recomputed for channel-collected stays. base_nightly_rate is
    // never touched. A throw here leaves the request PENDING (the
    // APPROVED status update below never runs).
    const stayId = Number(payload.stayId || reqRow.entity_id);
    const exec = await applyApprovedRateChange(db, {
      propertyId,
      stayId,
      newRate: Number(payload.requestedNightlyRate),
      expectedOldRate: Number(payload.oldNightlyRate),
      reason: String(payload.reason || reqRow.reason || ''),
      user: approver,
      approvalRequestNumber: reqRow.request_number,
      halfDayAmountOverride:
        payload.halfDayNew !== undefined && payload.halfDayNew !== null ? Number(payload.halfDayNew) : undefined,
      halfDayBefore: typeof payload.halfDayBefore === 'boolean' ? payload.halfDayBefore : undefined,
      halfDayAfter: typeof payload.halfDayAfter === 'boolean' ? payload.halfDayAfter : undefined,
      expectedOldHalfDayAmount:
        payload.halfDayOld !== undefined && payload.halfDayOld !== null ? Number(payload.halfDayOld) : undefined
    });
    return {
      stayId: exec.stayId,
      bookingId: exec.bookingId,
      bookingNumber: exec.bookingNumber,
      roomNumber: exec.roomNumber,
      oldNightlyRate: exec.oldNightlyRate,
      newNightlyRate: exec.newNightlyRate,
      oldTotalRoomAmount: exec.oldTotalRoomAmount,
      newTotalRoomAmount: exec.newTotalRoomAmount,
      halfDayAmount: exec.halfDayAmount,
      oldHalfDayAmount: exec.oldHalfDayAmount,
      currency: exec.currency
    };
  }

  if (reqRow.operation_type === 'OWNER_CASH_MOVEMENT') {
    // QA28 roles P0: capital deposit / profit withdrawal / equity
    // withdrawal by a non-manager (treasurer with cash.operate) never
    // executes directly — it lands here only after manager approval
    // (SoD snapshot blocks self-approval). Re-validate fresh: partner
    // recipients still go through profit-distribution, and the
    // container portion cap is enforced by applyContainerDelta.
    const kind = String(payload.kind || '');
    const containerId = Number(payload.containerId || reqRow.entity_id);
    const amount = roundMoney(Number(payload.amount || reqRow.amount));
    const c = await getContainerOrThrow(db, propertyId, containerId);
    if (!(amount > 0)) throw new ApprovalError('INVALID_AMOUNT', 'مبلغ حركة المالك غير صالح — لم تُنفَّذ', 400);
    const recipient = String(payload.recipient || '').trim();
    if (kind === 'PROFIT_WITHDRAWAL' && recipient) {
      const partnerMatch = await db.prepare(
        `SELECT id, name_ar FROM partners WHERE property_id = ?
         AND (LOWER(TRIM(name_ar)) = LOWER(TRIM(?)) OR (name_en <> '' AND LOWER(TRIM(name_en)) = LOWER(TRIM(?)))) LIMIT 1`
      ).get(propertyId, recipient, recipient) as { id: number; name_ar: string } | undefined;
      if (partnerMatch) {
        throw new ApprovalError('USE_PARTNER_WITHDRAWAL', `«${partnerMatch.name_ar}» شريك مسجَّل — السحب من صفحة توزيع الأرباح فقط بسقف مستحقه المعتمد`, 409);
      }
    }
    const mv = await containerMovementBase(db, propertyId, c.currency, amount);
    const why = String(payload.reason || reqRow.reason || '');
    let lines;
    let delta = amount;
    let txType = 'DEPOSIT';
    let description = '';
    if (kind === 'CAPITAL_DEPOSIT') {
      const capitalId = await getAccountIdByRole(db, propertyId, 'CAPITAL');
      description = `إيداع رأس مال معتمد في حاوية ${c.name_ar}: ${why}`;
      lines = [
        { accountId: c.account_id, debit: mv.baseAmount, credit: 0, description },
        { accountId: capitalId, debit: 0, credit: mv.baseAmount, description: 'إيداع من المالك — رأس المال' }
      ];
    } else if (kind === 'PROFIT_WITHDRAWAL') {
      const drawingsId = await getAccountIdByRole(db, propertyId, 'OWNER_DRAWINGS');
      delta = -amount; txType = 'PROFIT_WITHDRAWAL';
      description = `سحب أرباح معتمد للمالك ${recipient} من حاوية ${c.name_ar}: ${why}`;
      lines = [
        { accountId: drawingsId, debit: mv.baseAmount, credit: 0, description },
        { accountId: c.account_id, debit: 0, credit: mv.baseAmount, description }
      ];
    } else if (kind === 'EQUITY_WITHDRAWAL') {
      const counterId = Number(payload.counterAccountId);
      const counter = await db.prepare('SELECT id, name_ar, account_type, is_postable, is_active FROM chart_of_accounts WHERE id = ? AND property_id = ?')
        .get(counterId, propertyId) as { id: number; name_ar: string; account_type: string; is_postable: number; is_active: number } | undefined;
      if (!counter || counter.account_type !== 'EQUITY' || !counter.is_postable || !counter.is_active) {
        throw new ApprovalError('INVALID_ACCOUNT', 'الحساب المقابل لحقوق الملكية غير صالح — لم يُنفَّذ السحب', 409);
      }
      delta = -amount; txType = 'WITHDRAWAL';
      description = `سحب معتمد من حاوية ${c.name_ar} إلى ${counter.name_ar}: ${why}`;
      lines = [
        { accountId: counter.id, debit: mv.baseAmount, credit: 0, description },
        { accountId: c.account_id, debit: 0, credit: mv.baseAmount, description }
      ];
    } else {
      throw new ApprovalError('INVALID_KIND', 'نوع حركة المالك غير معروف — لم تُنفَّذ', 400);
    }
    const je = await postJournalEntry(db, {
      propertyId, entryDate: formatDateISO(), sourceModule: 'CASH_CONTAINER',
      referenceNumber: c.code, description, createdBy: reqRow.requested_by, approvedBy: approver.id, lines
    });
    const after = await applyContainerDelta(db, propertyId, c, delta, {
      txType, boxTxType: delta >= 0 ? 'DEPOSIT' : 'WITHDRAWAL', description,
      journalEntryId: je.id, boxId: payload.boxId ? Number(payload.boxId) : null,
      fxRate: mv.fxRate, fxSource: mv.fxSource, amountConverted: mv.baseAmount, userId: approver.id
    });
    return { kind, containerId: c.id, amount, currency: c.currency, balance: after, journalEntryId: je.id };
  }

  if (reqRow.operation_type === 'BOOKING_CANCEL_FEE') {
    // Track 1 P0: a waived/reduced cancellation fee executes ONLY here,
    // after the manager approved it. The receptionist's cancel request
    // never cancelled the stay — it created this request instead.
    const stayId = Number(payload.stayId || reqRow.entity_id);
    const result = await cancelStay(
      db,
      propertyId,
      stayId,
      approver,
      String(payload.reason || reqRow.reason || 'Cancelled'),
      payload.requestedFee !== undefined && payload.requestedFee !== null ? Number(payload.requestedFee) : undefined,
      payload.commissionTreatment as 'WAIVED' | 'CHARGED' | 'CHARGED_PARTIAL' | undefined,
      payload.commissionAmount !== undefined && payload.commissionAmount !== null ? Number(payload.commissionAmount) : undefined
    );
    return {
      stayId,
      bookingId: Number(payload.bookingId || reqRow.booking_id),
      policyFee: Number(payload.policyFee || 0),
      requestedFee: Number(payload.requestedFee || 0),
      waivedAmount: roundMoney(Number(payload.policyFee || 0) - Number(payload.requestedFee || 0)),
      cancellationFee: result.cancellationFee
    };
  }

  if (reqRow.operation_type === 'INVOICE_VOID') {
    const invoiceId = Number(reqRow.entity_id);
    await db.prepare("UPDATE invoices SET status = 'VOIDED' WHERE id = ? AND property_id = ?").run(invoiceId, propertyId);
    return { invoiceId, voided: true };
  }

  if (reqRow.operation_type === 'CASH_ADJUSTMENT') {
    const cashBoxId = Number(reqRow.cash_box_id);
    const direction = String(payload.direction || 'DECREASE');
    const cb = await db.prepare('SELECT * FROM cash_boxes WHERE id = ?').get(cashBoxId) as { id: number; current_balance: number; account_id: number };
    const signed = direction === 'INCREASE' ? reqRow.amount : -reqRow.amount;
    const newBal = roundMoney(cb.current_balance + signed);
    if (newBal < 0) throw new AccountingError('INSUFFICIENT_CASH', 'Cash box cannot go negative');

    const varAcc = await getAccountIdByRole(db, propertyId, 'EXP_WASTE');
    const je = await postJournalEntry(db, {
      propertyId,
      entryDate: today,
      sourceModule: 'CASH',
      sourceId: cashBoxId,
      referenceNumber: reqRow.request_number,
      description: `تسوية خزنة معتمدة: ${reqRow.reason}`,
      createdBy: reqRow.requested_by,
      approvedBy: approver.id,
      lines:
        signed > 0
          ? [
              { accountId: cb.account_id, debit: reqRow.amount, credit: 0 },
              { accountId: varAcc, debit: 0, credit: reqRow.amount }
            ]
          : [
              { accountId: varAcc, debit: reqRow.amount, credit: 0 },
              { accountId: cb.account_id, debit: 0, credit: reqRow.amount }
            ]
    });

    await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, cashBoxId);
    await db.prepare(
      `INSERT INTO cash_box_transactions (
        property_id, cash_box_id, tx_type, amount, signed_amount, balance_after,
        payment_method, reference_type, reference_id, description, journal_entry_id, created_by, approved_by
      ) VALUES (?, ?, 'ADJUSTMENT', ?, ?, ?, 'CASH', 'APPROVAL', ?, ?, ?, ?, ?)`
    ).run(propertyId, cashBoxId, reqRow.amount, signed, newBal, String(reqRow.id), reqRow.reason, je.id, reqRow.requested_by, approver.id);

    return { cashBoxId, newBalance: newBal, journalEntryId: je.id };
  }

  if (reqRow.operation_type === 'CURRENCY_EXCHANGE') {
    const exchangeId = Number(payload.exchangeId || reqRow.entity_id);
    const exchange = await getExchangeOrThrow(db, propertyId, exchangeId);
    if (exchange.status !== 'PENDING_APPROVAL') {
      throw new ApprovalError('INVALID_EXCHANGE_STATE', 'عملية الصرافة ليست في حالة انتظار الاعتماد', 409);
    }

    const exec = await executeExchangeTransfer(db, propertyId, exchange, approver);

    await db.prepare(
      `UPDATE currency_exchanges
       SET status = 'APPROVED', voucher_number = ?, journal_entry_id = ?,
           approved_by = ?, approved_at = ?, executed_at = ?
       WHERE id = ? AND status = 'PENDING_APPROVAL'`
    ).run(exchange.exchange_number, exec.journalEntryId, approver.id, new Date().toISOString(), new Date().toISOString(), exchange.id);

    await writeArabicAuditLog(db, {
      propertyId,
      userId: approver.id,
      username: approver.username,
      action: 'CURRENCY_EXCHANGE_APPROVED',
      entityType: 'CURRENCY_EXCHANGE',
      entityId: exchange.id,
      entityLabel: exchange.exchange_number,
      messageAr: `تم اعتماد صرف عملة للضيف ${exchange.guest_name}: ${exchange.foreign_amount} ${exchange.foreign_currency} = ${exchange.base_amount} ${exchange.base_currency} بسعر ${exchange.fx_rate} — سند الصرف ${exchange.exchange_number} — قيد ${exec.journalNumber}`,
      after: {
        exchangeId: exchange.id,
        voucherNumber: exchange.exchange_number,
        journalEntryId: exec.journalEntryId,
        foreignAmount: exchange.foreign_amount,
        foreignCurrency: exchange.foreign_currency,
        baseAmount: exchange.base_amount,
        baseCurrency: exchange.base_currency,
        fxRate: exchange.fx_rate
      }
    });

    return { exchangeId: exchange.id, voucherNumber: exchange.exchange_number, journalEntryId: exec.journalEntryId };
  }

  // P2-2 (Track 2) — a >10% discount order submitted as a draft: the
  // manager's approval CREATES the order here, with exactly the same
  // createFbOrder the route uses (same pricing, stock deduction,
  // journal, folio charge, cash move) — nothing was deducted or
  // posted when the cashier submitted the draft. Re-validated fresh
  // at approval time: a guest who checked out since, stock that ran
  // out, or a credit limit since breached all refuse here instead of
  // posting a stale order.
  if (reqRow.operation_type === 'FB_ORDER_DISCOUNT') {
    const draft = (payload.draft || {}) as Record<string, unknown>;
    const result = await createFbOrder(db, propertyId, approver, draft);
    return {
      orderId: result.body.orderId,
      orderNumber: result.body.orderNumber,
      totalAmount: result.body.totalAmount,
      discountAmount: reqRow.amount,
      requestedBy: reqRow.requested_by
    };
  }

  // HR track — approval executors (same shape as EXPENSE: the
  // executor is the ONLY place the state change / journal happens,
  // and decideApprovalRequest already enforced SoD + role).
  if (reqRow.operation_type === 'SALARY_ADVANCE') {
    const exec = await executeAdvanceApproval(db, propertyId, Number(reqRow.entity_id), approver);
    return { advanceId: exec.advanceId, voucherNumber: exec.voucherNumber };
  }

  if (reqRow.operation_type === 'PAYROLL_RUN') {
    const exec = await executePayrollRunApproval(db, propertyId, Number(reqRow.entity_id), approver);
    return { runId: Number(reqRow.entity_id), journalEntryId: exec.journalEntryId, journalNumber: exec.journalNumber };
  }

  if (reqRow.operation_type === 'LEAVE_REQUEST') {
    const exec = await executeLeaveApproval(db, propertyId, Number(reqRow.entity_id), approver);
    return { leaveId: exec.leaveId };
  }

  if (reqRow.operation_type === 'JOURNAL_REVERSAL') {
    const rev = await reverseJournalEntry(db, propertyId, Number(payload.journalEntryId || reqRow.entity_id), approver.id, approver.username, String(payload.reason || reqRow.reason || 'عكس بطلب اعتماد'));
    return { journalEntryId: rev.id, entryNumber: rev.entryNumber };
  }

  if (reqRow.operation_type === 'CHANNEL_COMMISSION_SETTLE') {
    const amount = roundMoney(Number(payload.amount || reqRow.amount));
    const reference = String(payload.reference || reqRow.entity_id);
    const dup = await db.prepare(`SELECT id FROM journal_entries WHERE property_id=? AND source_module='CHANNELS' AND reference_number=? AND status IN ('POSTED','REVERSED')`).get(propertyId, reference);
    if (dup) throw new ApprovalError('DUPLICATE_REFERENCE', 'هذا المرجع مسجل بالفعل لتسوية عمولة — لا تكرر التسوية', 409);
    const payableId = await getAccountIdByRole(db, propertyId, 'CHANNEL_COMMISSION_PAYABLE');
    const bal = await db.prepare(`SELECT COALESCE(SUM(jl.credit-jl.debit),0) AS balance FROM journal_lines jl JOIN journal_entries je ON je.id=jl.journal_entry_id WHERE jl.account_id=? AND je.property_id=? AND je.status IN ('POSTED','REVERSED')`).get(payableId, propertyId) as {balance:number};
    if (amount > roundMoney(bal.balance) + 0.01) throw new ApprovalError('INSUFFICIENT_PAYABLE', 'مبلغ تسوية العمولة أكبر من رصيد العمولات المستحقة الآن', 409);
    const container = await getContainerOrThrow(db, propertyId, Number(payload.containerId));
    await assertContainerCurrency(db, propertyId, container, await getBaseCurrency(db, propertyId));
    const channelId = payload.channelId ? Number(payload.channelId) : null;
    const je = await postJournalEntry(db, { propertyId, entryDate: today, sourceModule:'CHANNELS', sourceId: channelId ?? 'COMMISSION_SETTLE', referenceNumber: reference, description:`تسوية عمولات مستحقة باعتماد المدير: ${amount} — مرجع ${reference}`, createdBy: reqRow.requested_by, approvedBy: approver.id, lines:[{accountId:payableId,debit:amount,credit:0,description:`تسوية عمولة ${reference}`,partyType:'CHANNEL',partyId:channelId},{accountId:container.account_id,debit:0,credit:amount,description:`دفع عمولة من ${container.name_ar}`,partyType:'CHANNEL',partyId:channelId}] });
    await applyContainerDelta(db, propertyId, container, -amount, { txType:'WITHDRAWAL', boxTxType:'PAYMENT', description:`تسوية عمولات مستحقة ${reference}`, journalEntryId:je.id, referenceType:'COMMISSION_SETTLEMENT', referenceId:reference, userId:approver.id });
    return { journalEntryId: je.id, entryNumber: je.entryNumber, amount };
  }

  if (reqRow.operation_type === 'FB_STAFF_PAYROLL_SETTLE') {
    const items = Array.isArray(payload.items) ? payload.items as Array<{employeeId:number;name:string;amount:number}> : [];
    const settled: Array<{employeeId:number;amount:number}> = [];
    for (const item of items) {
      const emp = await db.prepare('SELECT id, full_name FROM employees WHERE id=? AND property_id=?').get(Number(item.employeeId), propertyId) as {id:number;full_name:string}|undefined;
      if (!emp) continue;
      const tot = await db.prepare(`SELECT COALESCE(SUM(total_amount),0) AS t FROM pos_orders WHERE property_id=? AND buyer_type='STAFF' AND staff_employee_id=? AND payment_status='CHARGED_TO_ROOM'`).get(propertyId, emp.id) as {t:number};
      const paid = await db.prepare(`SELECT COALESCE(SUM(amount),0) AS t FROM staff_buffet_payments WHERE property_id=? AND employee_id=?`).get(propertyId, emp.id) as {t:number};
      const remaining = roundMoney(Number(tot.t||0)-Number(paid.t||0));
      const amt = roundMoney(Math.min(Number(item.amount||0), Math.max(0,remaining)));
      if (amt <= 0) continue;
      const je = await postJournalEntry(db, { propertyId, entryDate: today, sourceModule:'FB_STAFF', referenceNumber:`STFSET-${emp.id}-${Date.now()}`, description:`تسوية بوفيه بخصم من راتب ${emp.full_name} باعتماد المدير`, createdBy:reqRow.requested_by, approvedBy:approver.id, lines:[{accountId:await getAccountIdByRole(db,propertyId,'SALARY_PAYABLE'),debit:amt,credit:0,description:`تسوية بوفيه — ${emp.full_name}`,partyType:'EMPLOYEE',partyId:emp.id},{accountId:await getAccountIdByRole(db,propertyId,'STAFF_AR'),debit:0,credit:amt,description:`تسوية بوفيه — ${emp.full_name}`,partyType:'EMPLOYEE',partyId:emp.id}] });
      const setRes = await db.prepare(`INSERT INTO staff_buffet_settlements (property_id,employee_id,period_start,period_end,total_amount,settlement_mode,journal_entry_id,created_by) VALUES (?,?,?,?,?,'PAYROLL',?,?)`).run(propertyId, emp.id, String(payload.periodStart||today.slice(0,7)+'-01'), String(payload.periodEnd||today), amt, je.id, approver.id);
      await db.prepare(`INSERT INTO staff_buffet_payments (property_id,employee_id,amount,payment_method,cash_box_id,container_id,settlement_id,journal_entry_id,notes,created_by) VALUES (?,?,?,'PAYROLL',NULL,NULL,?,?,?,?)`).run(propertyId, emp.id, amt, Number(setRes.lastInsertRowid), je.id, 'خصم بوفيه من الراتب باعتماد المدير', approver.id);
      await db.prepare(`UPDATE pos_orders SET staff_pay_status='SETTLED', is_archived=true, archived_at=? WHERE property_id=? AND buyer_type='STAFF' AND staff_employee_id=? AND staff_pay_status='ON_ACCOUNT'`).run(new Date().toISOString(), propertyId, emp.id);
      settled.push({employeeId:emp.id, amount:amt});
    }
    return { settled, totalSettled: roundMoney(settled.reduce((x,i)=>x+i.amount,0)) };
  }

  return { approved: true };
}
