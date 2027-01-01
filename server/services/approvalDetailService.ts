import { formatDateISO, roundMoney } from '../utils/crypto.ts';
import { normalizeStoredKey } from '../db/storage.ts';
import type { Db } from '../db/database.ts';
import { type AuthUser, writeArabicAuditLog, writeAuditLog } from '../middleware/auth.ts';
import { ApprovalError } from './approvalService.ts';
import {
  AccountingError,
  postJournalEntry,
  reverseJournalEntry
} from './accountingService.ts';
import {
  applyContainerDelta,
  containerAmountForPayment,
  getContainerOrThrow,
  getPortionBalance,
  resolvePortionBoxId,
  type ContainerRow
} from './cashContainerService.ts';
import { getBaseCurrency, getStoredRate } from './fxService.ts';
import { resolvePaymentContainer } from './paymentMethodService.ts';
import { getBookingFinancialSummary } from './reservationService.ts';
import { getExchangeOrThrow, resolveExchangeContainers, exchangeSides } from './currencyExchangeService.ts';
import { getExpenseOrThrow } from './expenseService.ts';
import { getAdvanceOrThrow } from './advanceService.ts';
import { getRunLines, getRunOrThrow, reverseRun } from './payrollRunService.ts';
import {
  getDistributionDetail,
  getDistributionOrThrow,
  getWithdrawalOrThrow,
  reversePartnerWithdrawal,
  reverseProfitDistribution
} from './profitDistributionService.ts';

/**
 * Approvals Center — detail / correct-method / reversal.
 *
 * NEW code only: `decideApprovalRequest` and every money rule are
 * untouched. The detail resolver is read-only; the two mutations reuse
 * the existing engines (`reverseJournalEntry`, `applyContainerDelta`,
 * `postJournalEntry`, payroll `reverseRun`) instead of inventing new
 * money logic.
 *
 * Buffet linkage (verified from code, not guessed): a buffet payment
 * is ONE payment row per order/allocation — `payments.pos_order_id`
 * (card pay `POST /fb/cards/:bookingId/pay` and per-order pay both
 * call `createPaymentRecord` with `posOrderId`). There is no collective
 * multi-order payment row in v3, so a BUFFET_COLLECTION approval
 * covers exactly the orders linked by its payment's `pos_order_id`
 * (in practice one order per approval); the per-order `allocated`
 * amount is this payment's amount, and `orders_total` = Σ allocations
 * = the collection total.
 */

/** Manager-only gate (§7.1/§7.2): SYSTEM_ADMIN or HOTEL_MANAGER. */
export function isManagerRole(user: { roleCode: string }): boolean {
  return user.roleCode === 'SYSTEM_ADMIN' || user.roleCode === 'HOTEL_MANAGER';
}

export type ApprovalRequestRow = {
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
  attachments_json: string;
  status: string;
  current_level: number;
  required_levels: number;
  requested_by: number;
  requested_at: string;
  final_decision_by: number | null;
  final_decision_at: string | null;
  rejection_reason: string;
  executed_at: string | null;
  reversed_at: string | null;
  reversed_by: number | null;
  reversal_reason: string;
  reversal_journal_entry_id: number | null;
};

export async function getApprovalRequestOrThrow(db: Db, propertyId: number, approvalId: number): Promise<ApprovalRequestRow> {
  const row = await db
    .prepare('SELECT * FROM approval_requests WHERE id = ? AND property_id = ?')
    .get(approvalId, propertyId) as ApprovalRequestRow | undefined;
  if (!row) throw new ApprovalError('NOT_FOUND', 'طلب الاعتماد غير موجود', 404);
  return row;
}

function parsePayload(row: ApprovalRequestRow): Record<string, unknown> {
  try {
    return JSON.parse(row.payload_json || '{}') as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * Source (§7.3) — derived server-side from the entity + payload.
 * - payment covering buffet orders (`pos_order_id`) → 'buffet'
 * - payment on a booking → 'bookings'
 * - everything else → 'manual' (documented fallback)
 * 'laundry' / 'tours' / 'transfer' cannot be derived from approval
 * data today: laundry & tour charges are paid through booking
 * payments (source 'bookings') or posted directly without an approval
 * row, and container transfers have no approval type. The filter
 * accepts those values but they match nothing until a source exists.
 */
export function deriveSource(
  operationType: string,
  entityType: string,
  bookingId: number | null,
  posOrderId: number | null
): string {
  void operationType;
  void entityType;
  if (posOrderId !== null && posOrderId !== undefined) return 'buffet';
  if (bookingId !== null && bookingId !== undefined) return 'bookings';
  return 'manual';
}

/** Direction (§7.3) — derived from the operation type (+ payload for payments). */
export function deriveDirection(operationType: string, payload: Record<string, unknown>): 'INBOUND' | 'OUTBOUND' | null {
  if (operationType === 'PAYMENT_RECEIPT') {
    const d = String(payload.direction || 'INBOUND').toUpperCase();
    return d === 'OUTBOUND' || d === 'REFUND' ? 'OUTBOUND' : 'INBOUND';
  }
  if (operationType === 'REFUND' || operationType === 'EXPENSE_PAYMENT' || operationType === 'SALARY_ADVANCE' || operationType === 'PAYROLL_RUN' || operationType === 'PARTNER_WITHDRAWAL') {
    return 'OUTBOUND';
  }
  // CURRENCY_EXCHANGE moves money both ways; MANUAL_JOURNAL, discounts,
  // cancel fees and the rest have no single direction — not filterable.
  return null;
}

/** SQL CASE expressions (aliases: ar = approval_requests, p = payments) for the list endpoint.
 * `payload_json ->> 'direction'` is dual-dialect (SQLite JSON1 and
 * Postgres jsonb both support ->>); json_extract() is SQLite-only. */
export const APPROVAL_SOURCE_SQL = `CASE WHEN p.pos_order_id IS NOT NULL THEN 'buffet' WHEN ar.booking_id IS NOT NULL THEN 'bookings' ELSE 'manual' END`;
export const APPROVAL_DIRECTION_SQL = `CASE WHEN ar.operation_type = 'PAYMENT_RECEIPT' THEN COALESCE(NULLIF(ar.payload_json ->> 'direction', ''), 'INBOUND') WHEN ar.operation_type IN ('REFUND','EXPENSE_PAYMENT','SALARY_ADVANCE','PAYROLL_RUN','PARTNER_WITHDRAWAL') THEN 'OUTBOUND' ELSE NULL END`;

export type DetailKind =
  | 'BOOKING_PAYMENT'
  | 'BUFFET_COLLECTION'
  | 'EXPENSE'
  | 'EXCHANGE'
  | 'ADVANCE'
  | 'PAYROLL_RUN'
  | 'PROFIT_DISTRIBUTION'
  | 'PARTNER_WITHDRAWAL'
  | 'SHIFT_RECEIVE'
  | 'DISCOUNT'
  | 'REFUND'
  | 'CANCEL_FEE'
  | 'RATE_CHANGE'
  | 'MANUAL_JOURNAL'
  | 'GENERIC';

async function userName(db: Db, userId: number | null | undefined): Promise<string | undefined> {
  if (!userId) return undefined;
  const row = await db.prepare('SELECT full_name FROM users WHERE id = ?').get(userId) as { full_name: string } | undefined;
  return row?.full_name;
}

async function bookingBlock(db: Db, bookingId: number) {
  const bk = await db
    .prepare(
      `SELECT bk.id, bk.booking_number, bk.currency,
              g.full_name_ar AS guest_name_ar, g.full_name AS guest_name_en
       FROM bookings bk LEFT JOIN guests g ON g.id = bk.primary_guest_id
       WHERE bk.id = ?`
    )
    .get(bookingId) as
    | {
        id: number;
        booking_number: string;
        currency: string;
        guest_name_ar: string | null;
        guest_name_en: string | null;
      }
    | undefined;
  if (!bk) return undefined;
  // Dates + room live on the latest stay, not on the booking row.
  const stay = await db
    .prepare(
      `SELECT r.room_number, s.check_in_date, s.check_out_date FROM stays s JOIN rooms r ON r.id = s.room_id
       WHERE s.booking_id = ? ORDER BY s.id DESC LIMIT 1`
    )
    .get(bookingId) as { room_number: string; check_in_date: string | null; check_out_date: string | null } | undefined;
  const fin = await getBookingFinancialSummary(db, bookingId);
  return {
    number: bk.booking_number,
    guest_name: bk.guest_name_ar || bk.guest_name_en || '',
    room_number: stay?.room_number,
    check_in: stay?.check_in_date || undefined,
    check_out: stay?.check_out_date || undefined,
    total: fin.totalAmount,
    approved_paid: fin.netCollected,
    pending: fin.pendingApprovalAmount,
    due: fin.balanceDue
  };
}

async function paymentBlock(
  db: Db,
  payment: {
    payment_number: string;
    payment_method: string;
    container_id: number | null;
    currency: string | null;
    amount: number;
    original_amount: number | null;
    exchange_rate: number | null;
    exchange_rate_source: string | null;
    exchange_rate_at: string | null;
    gateway_reference: string | null;
    direction: string;
  }
) {
  const container = payment.container_id
    ? (await db.prepare('SELECT name_ar, kind FROM cash_containers WHERE id = ?').get(payment.container_id) as
        | { name_ar: string; kind: string }
        | undefined)
    : undefined;
  return {
    number: payment.payment_number,
    method: payment.payment_method,
    // §8 InstaPay: the display method is (method, container kind) —
    // WALLET + INSTAPAY-kind container reads as "إنستا باي".
    method_display: displayKeyFor(payment.payment_method, container?.kind ?? null),
    container_name: container?.name_ar,
    currency: payment.currency || '',
    amount: payment.amount,
    fx_rate: payment.original_amount !== null && payment.currency ? Number(payment.exchange_rate ?? 1) : undefined,
    fx_source: payment.exchange_rate_source || undefined,
    fx_at: payment.exchange_rate_at || undefined,
    reference: payment.gateway_reference || undefined,
    direction: payment.direction
  };
}

type PaymentRow = {
  id: number;
  payment_number: string;
  direction: string;
  booking_id: number | null;
  guest_id: number | null;
  invoice_id: number | null;
  cash_box_id: number;
  container_id: number | null;
  payment_method: string;
  amount: number;
  currency: string | null;
  original_amount: number | null;
  amount_booking_currency: number | null;
  status: string;
  gateway_status: string;
  gateway_reference: string | null;
  exchange_rate: number | null;
  exchange_rate_source: string | null;
  exchange_rate_at: string | null;
  journal_entry_id: number | null;
  pos_order_id: number | null;
};

async function getPaymentRow(db: Db, propertyId: number, paymentId: number): Promise<PaymentRow | undefined> {
  return await db.prepare('SELECT * FROM payments WHERE id = ? AND property_id = ?').get(paymentId, propertyId) as PaymentRow | undefined;
}

/** Orders covered by one buffet payment, with lines — 2 prepared statements, no N+1. */
async function buffetBlock(db: Db, propertyId: number, payment: PaymentRow) {
  if (!payment.pos_order_id) return undefined;
  const orders = await db
    .prepare(
      `SELECT po.id, po.order_number, po.total_amount, po.booking_id,
              COALESCE(g.full_name_ar, po.customer_name, '') AS guest_name,
              r.room_number
       FROM pos_orders po
       LEFT JOIN guests g ON g.id = po.guest_id
       LEFT JOIN stays s ON s.id = po.stay_id
       LEFT JOIN rooms r ON r.id = s.room_id
       WHERE po.id = ? AND po.property_id = ?`
    )
    .all(payment.pos_order_id, propertyId) as Array<{
    id: number;
    order_number: string;
    total_amount: number;
    booking_id: number | null;
    guest_name: string;
    room_number: string | null;
  }>;
  if (orders.length === 0) return undefined;
  const ids = orders.map((o) => o.id);
  const lines = await db
    .prepare(
      `SELECT pol.pos_order_id, mi.name_ar AS name, pol.quantity, pol.unit_price, pol.line_total
       FROM pos_order_lines pol JOIN menu_items mi ON mi.id = pol.menu_item_id
       WHERE pol.pos_order_id IN (${ids.map(() => '?').join(',')}) ORDER BY pol.pos_order_id, pol.id`
    )
    .all(...ids) as Array<{ pos_order_id: number; name: string; quantity: number; unit_price: number; line_total: number }>;
  const byOrder = new Map<number, Array<{ name: string; qty: number; unit_price: number; total: number }>>();
  for (const l of lines) {
    const arr = byOrder.get(l.pos_order_id) || [];
    arr.push({ name: l.name, qty: Number(l.quantity), unit_price: Number(l.unit_price), total: Number(l.line_total) });
    byOrder.set(l.pos_order_id, arr);
  }
  // This payment IS the allocation for its order (one payment row per
  // order/allocation by construction); a refund allocation is negative.
  const allocated = payment.direction === 'REFUND' ? -roundMoney(payment.amount) : roundMoney(payment.amount);
  const outOrders = orders.map((o) => ({
    order_number: o.order_number,
    guest_name: o.guest_name,
    room_number: o.room_number || undefined,
    items: byOrder.get(o.id) || [],
    order_total: roundMoney(Number(o.total_amount || 0))
  }));
  // One payment row covers one order, so Σ allocations = this payment.
  return {
    collection_number: payment.payment_number,
    orders: outOrders,
    orders_total: roundMoney(allocated),
    orders_count: outOrders.length
  };
}

export async function getApprovalDetail(db: Db, propertyId: number, approvalId: number, user: AuthUser) {
  const row = await getApprovalRequestOrThrow(db, propertyId, approvalId);
  // §7.5 visibility: a non-manager may only see their own requests.
  if (!isManagerRole(user) && row.requested_by !== user.id) {
    throw new ApprovalError('FORBIDDEN', 'لا يمكنك عرض تفاصيل طلب موظف آخر', 403);
  }
  const payload = parsePayload(row);
  const decisions = await db
    .prepare(
      `SELECT ad.level, ad.decision, ad.reason, u.full_name AS decider_name, ad.decided_at
       FROM approval_decisions ad JOIN users u ON u.id = ad.decided_by
       WHERE ad.approval_request_id = ? ORDER BY ad.level ASC`
    )
    .all(row.id) as Array<{ level: number; decision: 'APPROVED' | 'REJECTED'; reason: string; decider_name: string; decided_at: string }>;
  const cashBox = row.cash_box_id
    ? (await db.prepare('SELECT name_ar FROM cash_boxes WHERE id = ?').get(row.cash_box_id) as { name_ar: string } | undefined)
    : undefined;
  const lastCorrection = await db
    .prepare(
      `SELECT al.after_json, al.created_at, al.username, al.reason AS audit_reason, u.full_name AS user_full_name FROM audit_logs al
       LEFT JOIN users u ON u.id = al.user_id
       WHERE al.property_id = ? AND al.action = 'PAYMENT_METHOD_CORRECTED' AND al.entity_type = 'APPROVAL_REQUEST' AND al.entity_id = ?
       ORDER BY al.id DESC LIMIT 1`
    )
    .get(propertyId, String(row.id)) as { after_json: string; created_at: string; username: string; audit_reason: string | null; user_full_name: string | null } | undefined;
  // §8 exact field names: from_method / to_method / corrected_by_name /
  // corrected_at / reason? — display keys (INSTAPAY, …), never nulls.
  let lastCorrectionOut: { from_method: string; to_method: string; corrected_by_name: string; corrected_at: string; reason?: string } | undefined;
  if (lastCorrection) {
    try {
      const after = JSON.parse(lastCorrection.after_json || '{}') as Record<string, unknown>;
      lastCorrectionOut = {
        from_method: String(after.fromMethod || ''),
        to_method: String(after.toMethod || ''),
        corrected_by_name: lastCorrection.user_full_name || lastCorrection.username || '',
        corrected_at: lastCorrection.created_at,
        reason: lastCorrection.audit_reason || undefined
      };
    } catch {
      lastCorrectionOut = undefined;
    }
  }

  const request = {
    id: row.id,
    request_number: row.request_number,
    operation_type: row.operation_type,
    entity_type: row.entity_type,
    amount: row.amount,
    currency: row.currency,
    payment_method: row.payment_method,
    cash_box_name: cashBox?.name_ar,
    status: row.status,
    reason: row.reason,
    requested_by_name: await userName(db, row.requested_by) || '',
    requested_at: row.requested_at,
    final_decision_by_name: await userName(db, row.final_decision_by),
    final_decision_at: row.final_decision_at || undefined,
    rejection_reason: row.rejection_reason || undefined,
    decisions,
    journal_entry_id: null as number | null,
    reversed_at: row.reversed_at || undefined,
    reversed_by: row.reversed_by ?? undefined,
    reversed_by_name: await userName(db, row.reversed_by),
    reversal_reason: row.reversal_reason || undefined,
    reversal_journal_entry_id: row.reversal_journal_entry_id,
    reversed_amount: row.status === 'REVERSED' ? row.amount : undefined,
    last_correction: lastCorrectionOut
  };

  const detail: Record<string, unknown> = { kind: 'GENERIC' as DetailKind };
  const op = row.operation_type;
  const setGeneric = (note: string) => {
    detail.kind = 'GENERIC';
    detail.unresolved_note = note;
  };

  if ((op === 'PAYMENT_RECEIPT' || op === 'REFUND' || op === 'EXPENSE_PAYMENT') && row.entity_type === 'PAYMENT') {
    const payment = await getPaymentRow(db, propertyId, Number(row.entity_id));
    if (!payment) {
      setGeneric('الدفعة المرتبطة بهذا الطلب غير موجودة — تُعرض بيانات الطلب فقط.');
    } else {
      request.journal_entry_id = payment.journal_entry_id;
      if (payment.booking_id) detail.booking = await bookingBlock(db, payment.booking_id);
      detail.payment = await paymentBlock(db, payment);
      if (payment.pos_order_id) {
        detail.kind = 'BUFFET_COLLECTION';
        const b = await buffetBlock(db, propertyId, payment);
        if (b) detail.buffet = b;
        else setGeneric('طلب البوفيه المرتبط بالدفعة غير موجود — تُعرض بيانات الدفعة فقط.');
      } else if (op === 'REFUND') {
        detail.kind = 'REFUND';
        detail.refund = {
          booking_number: (detail.booking as { number?: string } | undefined)?.number,
          guest_name: (detail.booking as { guest_name?: string } | undefined)?.guest_name,
          amount: payment.amount,
          reason: row.reason
        };
      } else {
        detail.kind = 'BOOKING_PAYMENT';
      }
    }
  } else if (op === 'EXPENSE_PAYMENT' && row.entity_type === 'EXPENSE') {
    detail.kind = 'EXPENSE';
    try {
      const exp = await getExpenseOrThrow(db, propertyId, Number(row.entity_id));
      const cat = await db.prepare('SELECT name_ar FROM expense_categories WHERE id = ?').get(exp.category_id) as
        | { name_ar: string }
        | undefined;
      request.journal_entry_id = exp.journal_entry_id;
      detail.expense = {
        category: cat?.name_ar || '',
        payee: exp.payee,
        receipt_url: normalizeStoredKey(exp.receipt_path),
        no_receipt_reason: exp.no_receipt_reason || undefined,
        recorded_by: await userName(db, exp.recorded_by)
      };
    } catch {
      setGeneric('سند الصرف المرتبط بهذا الطلب غير موجود — تُعرض بيانات الطلب فقط.');
    }
  } else if (op === 'CURRENCY_EXCHANGE') {
    detail.kind = 'EXCHANGE';
    try {
      const ex = await getExchangeOrThrow(db, propertyId, Number(row.entity_id));
      request.journal_entry_id = ex.journal_entry_id;
      detail.exchange = {
        direction: ex.direction,
        from_amount: ex.direction === 'FOREIGN_TO_BASE' ? ex.foreign_amount : ex.base_amount,
        from_currency: ex.direction === 'FOREIGN_TO_BASE' ? ex.foreign_currency : ex.base_currency,
        to_amount: ex.direction === 'FOREIGN_TO_BASE' ? ex.base_amount : ex.foreign_amount,
        to_currency: ex.direction === 'FOREIGN_TO_BASE' ? ex.base_currency : ex.foreign_currency,
        rate: ex.fx_rate,
        rate_source: ex.fx_source,
        rate_at: ex.fx_rate_at || undefined,
        voucher_number: ex.exchange_number
      };
    } catch {
      setGeneric('عملية الصرافة المرتبطة بهذا الطلب غير موجودة — تُعرض بيانات الطلب فقط.');
    }
  } else if (op === 'SALARY_ADVANCE') {
    detail.kind = 'ADVANCE';
    try {
      const adv = await getAdvanceOrThrow(db, propertyId, Number(row.entity_id));
      const emp = await db.prepare('SELECT full_name FROM employees WHERE id = ?').get(adv.employee_id) as
        | { full_name: string }
        | undefined;
      detail.advance = {
        employee_name: emp?.full_name || '',
        amount: adv.amount,
        installments: adv.installments,
        remaining: adv.remaining,
        voucher_number: adv.voucher_number
      };
    } catch {
      setGeneric('السلفة المرتبطة بهذا الطلب غير موجودة — تُعرض بيانات الطلب فقط.');
    }
  } else if (op === 'PAYROLL_RUN') {
    detail.kind = 'PAYROLL_RUN';
    try {
      const run = await getRunOrThrow(db, propertyId, Number(row.entity_id));
      request.journal_entry_id = run.journal_entry_id;
      const lines = (await getRunLines(db, propertyId, run.id)).filter((l) => !l.excluded);
      const employees = lines.map((l) => ({
        name: (l as unknown as { full_name: string }).full_name,
        base: roundMoney(Number(l.base_salary || 0) + Number(l.allowances || 0) + Number(l.overtime_amount || 0)),
        allowances: roundMoney(Number(l.allowances || 0) + Number(l.overtime_amount || 0)),
        deductions: roundMoney(Number(l.deductions || 0) + Number(l.late_deduction || 0) + Number(l.absence_deduction || 0)),
        advance_installment: roundMoney(Number(l.advance_installment || 0)),
        buffet: roundMoney(Number(l.buffet_deduction || 0)),
        net: roundMoney(Number(l.net_salary || 0))
      }));
      detail.payroll = {
        run_number: run.voucher_number,
        period: run.period_month,
        employees,
        total_net: roundMoney(employees.reduce((s, e) => s + e.net, 0))
      };
    } catch {
      setGeneric('مسير الرواتب المرتبط بهذا الطلب غير موجود — تُعرض بيانات الطلب فقط.');
    }
  } else if (op === 'PROFIT_DISTRIBUTION') {
    detail.kind = 'PROFIT_DISTRIBUTION';
    try {
      const dist = await getDistributionOrThrow(db, propertyId, Number(row.entity_id));
      const { lines } = await getDistributionDetail(db, propertyId, Number(row.entity_id));
      request.journal_entry_id = dist.journal_entry_id;
      detail.profitDistribution = {
        distribution_number: dist.distribution_number,
        period_name: dist.period_name,
        period_start: dist.period_start,
        period_end: dist.period_end,
        total_profit: dist.total_profit,
        total_distributed: dist.total_distributed,
        status: dist.status,
        lines: lines.map((l) => ({
          partner_name: l.partner_name_ar,
          share_percent: l.share_percent,
          amount: l.amount,
          withdrawn: l.withdrawn || 0,
          remaining: l.remaining || 0
        }))
      };
    } catch {
      setGeneric('التوزيع المرتبط بهذا الطلب غير موجود — تُعرض بيانات الطلب فقط.');
    }
  } else if (op === 'PARTNER_WITHDRAWAL') {
    detail.kind = 'PARTNER_WITHDRAWAL';
    try {
      const w = await getWithdrawalOrThrow(db, propertyId, Number(row.entity_id));
      request.journal_entry_id = w.journal_entry_id;
      detail.partnerWithdrawal = {
        withdrawal_number: w.withdrawal_number,
        partner_name: w.partner_name_ar,
        amount: w.amount,
        currency: w.currency,
        container_name: w.container_name_ar,
        status: w.status,
        notes: w.notes || undefined
      };
    } catch {
      setGeneric('السحب المرتبط بهذا الطلب غير موجود — تُعرض بيانات الطلب فقط.');
    }
  } else if (op === 'SHIFT_RECEIVE' || row.entity_type === 'FD_SHIFT') {
    // Shift receive has NO approval row in production (the receive
    // flow is its own endpoint) — this branch only resolves when a
    // payload/entity explicitly names a shift.
    const shiftId = Number(payload.shiftId || (row.entity_type === 'FD_SHIFT' ? row.entity_id : NaN));
    const shift = Number.isFinite(shiftId)
      ? (await db.prepare('SELECT * FROM fd_shifts WHERE id = ? AND property_id = ?').get(shiftId, propertyId) as
          | {
              id: number;
              shift_number: string;
              shift_name: string;
              expected_cash: number | null;
              counted_cash: number | null;
              variance: number | null;
              method_breakdown_json: string;
            }
          | undefined)
      : undefined;
    if (!shift) {
      setGeneric('استلام الوردية لا يمر بمركز الموافقات — لا توجد وردية مرتبطة بهذا الطلب.');
    } else {
      detail.kind = 'SHIFT_RECEIVE';
      let buckets: Array<{ labelAr: string; net: number }> = [];
      try {
        const parsed = JSON.parse(shift.method_breakdown_json || '{}') as { buckets?: Array<{ labelAr: string; net: number }> };
        buckets = parsed.buckets || [];
      } catch {
        buckets = [];
      }
      // Per-method counted cash is NOT stored anywhere (only the
      // shift TOTAL counted cash is) — per-method lines show the
      // system-expected net with difference 0; the true envelope
      // totals below are the audited figures.
      const lines = buckets.map((b) => ({
        method: b.labelAr,
        expected: roundMoney(Number(b.net || 0)),
        counted: roundMoney(Number(b.net || 0)),
        difference: 0
      }));
      detail.shift = {
        shift_name: `${shift.shift_name} — ${shift.shift_number}`,
        lines,
        total_expected: roundMoney(Number(shift.expected_cash || 0)),
        total_counted: roundMoney(Number(shift.counted_cash || 0)),
        total_difference: roundMoney(Number(shift.variance || 0))
      };
    }
  } else if (op === 'EXCEPTIONAL_DISCOUNT' || op === 'FB_ORDER_DISCOUNT') {
    detail.kind = 'DISCOUNT';
    const bookingId = Number(payload.bookingId || row.booking_id || NaN);
    if (op === 'EXCEPTIONAL_DISCOUNT' && Number.isFinite(bookingId)) {
      const b = await bookingBlock(db, bookingId);
      detail.discount = {
        booking_number: b?.number,
        guest_name: b?.guest_name,
        original: b ? roundMoney(b.total + row.amount) : undefined,
        discount: row.amount,
        final: b?.total
      };
    } else if (op === 'FB_ORDER_DISCOUNT') {
      const draft = (payload.draft || {}) as Record<string, unknown>;
      detail.discount = {
        booking_number: undefined,
        guest_name: undefined,
        original: typeof draft.totalAmount === 'number' ? roundMoney(draft.totalAmount + row.amount) : undefined,
        discount: row.amount,
        final: typeof draft.totalAmount === 'number' ? roundMoney(draft.totalAmount) : undefined
      };
    } else {
      setGeneric('تفاصيل الخصم غير متاحة — تُعرض بيانات الطلب فقط.');
    }
  } else if (op === 'RATE_OVERRIDE') {
    // Rate-override detail (migration 042): booking/guest/room, base /
    // current / requested nightly, nightly + total difference, nights,
    // half-day impact, reason. The half-day impact is the difference
    // between the requested half-day total and the one stored when the
    // request was created (0 when the request did not touch half-day).
    detail.kind = 'RATE_CHANGE';
    const bookingId = Number(payload.bookingId || row.booking_id || NaN);
    const b = Number.isFinite(bookingId) ? await bookingBlock(db, bookingId) : undefined;
    const stayId = Number(payload.stayId || row.entity_id || NaN);
    const stay = Number.isFinite(stayId)
      ? (await db.prepare(
          `SELECT s.check_in_date, s.check_out_date, s.half_day_before, s.half_day_after, r.room_number
           FROM stays s JOIN rooms r ON r.id = s.room_id WHERE s.id = ?`
        ).get(stayId) as
          | { check_in_date: string; check_out_date: string; half_day_before: number; half_day_after: number; room_number: string }
          | undefined)
      : undefined;
    const nights = Number(payload.nights ?? 0) || (stay ? Math.max(0, Math.round((Date.parse(stay.check_out_date) - Date.parse(stay.check_in_date)) / 86400000)) : 0);
    const oldRate = Number(payload.oldNightlyRate ?? 0);
    const reqRate = Number(payload.requestedNightlyRate ?? 0);
    const baseRate = Number(payload.baseNightlyRate ?? oldRate);
    const halfDayOld = Number(payload.halfDayOld ?? 0);
    const halfDayNew = Number(payload.halfDayNew ?? halfDayOld);
    detail.rateChange = {
      booking_number: b?.number,
      guest_name: b?.guest_name,
      room_number: String(payload.roomNumber || stay?.room_number || ''),
      base_nightly_rate: baseRate,
      old_nightly_rate: oldRate,
      requested_nightly_rate: reqRate,
      nightly_difference: roundMoney(reqRate - oldRate),
      nights,
      half_day_old: halfDayOld,
      half_day_new: halfDayNew,
      half_day_impact: roundMoney(halfDayNew - halfDayOld),
      total_impact: row.amount,
      currency: row.currency,
      reason: row.reason
    };
  } else if (op === 'BOOKING_CANCEL_FEE') {
    detail.kind = 'CANCEL_FEE';
    const bookingId = Number(payload.bookingId || row.booking_id || NaN);
    const b = Number.isFinite(bookingId) ? await bookingBlock(db, bookingId) : undefined;
    detail.cancelFee = {
      booking_number: b?.number,
      guest_name: b?.guest_name,
      fee: Number(payload.requestedFee ?? row.amount)
    };
  } else if (op === 'MANUAL_JOURNAL') {
    detail.kind = 'MANUAL_JOURNAL';
    const je = await db.prepare('SELECT * FROM journal_entries WHERE id = ? AND property_id = ?').get(Number(row.entity_id), propertyId) as
      | { id: number }
      | undefined;
    if (!je) {
      setGeneric('القيد اليدوي المرتبط بهذا الطلب غير موجود — تُعرض بيانات الطلب فقط.');
    } else {
      request.journal_entry_id = Number(row.entity_id);
      const lines = await db
        .prepare(
          `SELECT jl.debit, jl.credit, coa.code AS account_code, coa.name_ar AS account_name
           FROM journal_lines jl JOIN chart_of_accounts coa ON coa.id = jl.account_id
           WHERE jl.journal_entry_id = ? ORDER BY jl.id ASC`
        )
        .all(Number(row.entity_id)) as Array<{ debit: number; credit: number; account_code: string; account_name: string }>;
      detail.journal = {
        lines: lines.map((l) => ({
          account_code: l.account_code,
          account_name: l.account_name,
          debit: roundMoney(Number(l.debit || 0)),
          credit: roundMoney(Number(l.credit || 0))
        }))
      };
    }
  } else {
    setGeneric('هذا النوع لا يحمل تفاصيل إضافية — تُعرض بيانات الطلب فقط.');
  }

  return { ok: true, request, detail };
}

// ---------------------------------------------------------------------------
// §7.1 — correct payment method
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// §7.1/§8 — payment-method display keys (QA 2027-01-01 root fix).
//
// Muhammad 2026-12-29: bank transfer + InstaPay are ONE method
// (BANK_INSTAPAY) collecting into the bank account that carries
// InstaPay — migration 100 merged/deactivated every separate INSTAPAY
// container. This service still resolved the INSTAPAY display key to a
// kind='INSTAPAY' container, so correcting any payment TO InstaPay
// always died NO_CONTAINER_FOR_METHOD. Correction now resolves through
// the same engine as collection (resolvePaymentContainer): method +
// department + currency -> the ONE linked container, so the hierarchy
// rules hold here too — InstaPay EGP-only, USD transfer into the
// accommodation (FRONT_DESK) bank account only, a currency/method with
// no linked container refuses instead of landing in another currency's
// till, and two competing bank accounts/wallets ask instead of
// silently picking the first. Legacy keys INSTAPAY / BANK_TRANSFER /
// VODAFONE stay accepted as aliases; the canonical display key is
// BANK_INSTAPAY (wallet = WALLET, Fawry = FAWRY).
// ---------------------------------------------------------------------------

export const DISPLAY_METHODS = [
  'CASH',
  'FOLIO',
  'BANK_INSTAPAY',
  'FAWRY',
  'WALLET',
  'CARD',
  'INSTAPAY',
  'VODAFONE',
  'BANK_TRANSFER',
  'CHEQUE',
  'CORPORATE_AR'
] as const;
export type DisplayMethodKey = (typeof DISPLAY_METHODS)[number];

/** Canonical method code for a display key (aliases collapse). */
export function canonicalMethodKey(displayKey: string): string {
  const key = String(displayKey || '').trim().toUpperCase();
  if (key === 'INSTAPAY' || key === 'BANK_TRANSFER') return 'BANK_INSTAPAY';
  if (key === 'VODAFONE') return 'WALLET';
  return key;
}

/** Display key for a stored (method, container kind) pair. */
export function displayKeyFor(method: string, containerKind: string | null): string {
  const m = String(method || '').toUpperCase();
  const k = containerKind ? String(containerKind).toUpperCase() : null;
  if (m === 'BANK_TRANSFER') return 'BANK_INSTAPAY';
  // Legacy rows: InstaPay used to store WALLET + INSTAPAY/BANK container.
  if (m === 'WALLET' && (k === 'INSTAPAY' || k === 'BANK')) return 'BANK_INSTAPAY';
  if (m === 'WALLET' && k === 'FAWRY') return 'FAWRY';
  if (m === 'WALLET' && k === 'WALLET') return 'WALLET';
  return m;
}

/** Server method implied by a container kind (expenses have no method column). */
function serverMethodForKind(kind: string): string {
  const k = String(kind || '').toUpperCase();
  if (k === 'BANK') return 'BANK_TRANSFER';
  if (k === 'INSTAPAY' || k === 'WALLET' || k === 'FAWRY') return 'WALLET';
  if (k === 'OTHER') return 'CARD';
  return 'CASH';
}

const STORED_METHOD_FOR_CODE: Record<string, string> = {
  CASH: 'CASH',
  BANK_INSTAPAY: 'BANK_TRANSFER',
  FAWRY: 'WALLET',
  WALLET: 'WALLET',
  CARD: 'CARD',
  CHEQUE: 'CHEQUE'
};

/**
 * Translate a display key to the (server method, container) it lands
 * in, via the collection engine. `department` is the money's own
 * department (buffet payment -> FB, booking payment -> FRONT_DESK,
 * expense -> FB/GENERAL) so a USD correction out of the buffet can
 * never reach the accommodation-only dollar account.
 */
export async function resolveDisplayMethod(
  db: Db,
  propertyId: number,
  displayKey: string,
  currency?: string,
  department?: string
): Promise<{ method: string; container: ContainerRow }> {
  const rawKey = String(displayKey || '').trim().toUpperCase();
  const key = canonicalMethodKey(rawKey);
  const cur = String(currency || '').trim().toUpperCase();
  if (key === 'FOLIO') {
    throw new ApprovalError(
      'NO_CONTAINER_FOR_METHOD',
      '«على الفوليو» مش طريقة تحصيل — الفلوس ما دخلتش خزنة أصلًا، فتصحيح دفعة محصّلة إليها يعني إلغاء التحصيل. اعكس الدفعة الأول وبعدين حمّل المبلغ على فوليو النزيل',
      400
    );
  }
  if (key === 'CORPORATE_AR') {
    throw new ApprovalError(
      'NO_CONTAINER_FOR_METHOD',
      'طريقة "آجل شركات" بلا حاوية — لا يمكن تصحيح دفعة إليها',
      400
    );
  }
  if (!STORED_METHOD_FOR_CODE[key]) {
    throw new ApprovalError('INVALID_METHOD', `طريقة الدفع غير صالحة — المسموح: ${DISPLAY_METHODS.join('، ')}`, 400);
  }
  // InstaPay itself is EGP-only: an explicit INSTAPAY correction of a
  // USD payment is a category error, not a bank transfer.
  if (rawKey === 'INSTAPAY' && cur && cur !== 'EGP') {
    throw new ApprovalError(
      'INSTAPAY_EGP_ONLY',
      `إنستاباي بالجنيه المصري بس — الدفعة دي بعملة ${cur}، فصحّحها إلى «تحويل بنكي / إنستاباي» لو دخلت الحساب البنكي فعلًا`,
      400
    );
  }
  if (key === 'CHEQUE') {
    // Only reachable when a manager explicitly created an active
    // CHEQUE method (gate in correctPaymentMethod); the collection
    // engine refuses cheques outright, so resolve its bank container
    // directly — exact currency, active only, no cross-currency fall.
    const container = (await db
      .prepare(
        `SELECT * FROM cash_containers WHERE property_id = ? AND kind = 'BANK'
          AND is_active = true ${cur ? 'AND UPPER(currency) = ?' : ''} ORDER BY id LIMIT 1`
      )
      .get(...(cur ? [propertyId, cur] : [propertyId])) as ContainerRow | undefined) || null;
    if (!container) {
      throw new ApprovalError('NO_CONTAINER_FOR_METHOD', `لا توجد حاوية بنكية بعملة ${cur || 'الدفعة'} لتصحيح الشيك إليها`, 400);
    }
    return { method: 'CHEQUE', container };
  }
  const resolved = await resolvePaymentContainer(db, propertyId, {
    methodCode: key,
    department: department || 'FRONT_DESK',
    currency: cur || undefined
  });
  if (!resolved.container) {
    throw new ApprovalError(
      'NO_CONTAINER_FOR_METHOD',
      `لا توجد حاوية مرتبطة بطريقة ${key} بعملة ${cur || 'الدفعة'} — صحّح إلى طريقة لها حاوية بنفس العملة`,
      400
    );
  }
  const container = await getContainerOrThrow(db, propertyId, resolved.container.container_id);
  return { method: STORED_METHOD_FOR_CODE[key], container };
}

/** List-filter translation: stored methods + container kinds a display key covers (legacy rows included). */
export function translateMethodFilter(displayKey: string): { methods: string[]; containerKinds: string[] | null } {
  const key = canonicalMethodKey(displayKey);
  switch (key) {
    case 'BANK_INSTAPAY':
      // New rows BANK_TRANSFER+BANK, legacy WALLET+INSTAPAY/BANK.
      return { methods: ['BANK_TRANSFER', 'WALLET'], containerKinds: ['BANK', 'INSTAPAY'] };
    case 'FAWRY':
      return { methods: ['WALLET'], containerKinds: ['FAWRY'] };
    case 'WALLET':
      return { methods: ['WALLET'], containerKinds: ['WALLET'] };
    case 'CASH':
    case 'CARD':
    case 'CHEQUE':
    case 'CORPORATE_AR':
      return { methods: [key], containerKinds: null };
    default:
      throw new ApprovalError('INVALID_METHOD', `طريقة الدفع غير صالحة — المسموح: ${DISPLAY_METHODS.join('، ')}`, 400);
  }
}

async function assertContainerCurrency(db: Db, propertyId: number, container: ContainerRow, paymentCurrency: string): Promise<void> {
  const base = await getBaseCurrency(db, propertyId);
  const cur = String(container.currency || '').toUpperCase();
  const pay = String(paymentCurrency || base).toUpperCase();
  if (cur !== base.toUpperCase() && cur !== pay) {
    throw new ApprovalError(
      'CURRENCY_MISMATCH',
      `لا يمكن تحويل الدفعة (${pay}) إلى حاوية ${container.name_ar} (${container.currency}) — اختر طريقة بنفس عملة الدفعة أو بالعملة الأساسية (${base})`,
      409
    );
  }
}

/** Base-currency journal amount for a container→container move (same rule as POST /api/cash/containers/transfer). */
async function transferBaseAmount(db: Db, propertyId: number, from: ContainerRow, to: ContainerRow, amount: number, converted: number): Promise<number> {
  const base = await getBaseCurrency(db, propertyId);
  if (String(from.currency).toUpperCase() === base.toUpperCase()) return amount;
  if (String(to.currency).toUpperCase() === base.toUpperCase()) return converted;
  const fromBase = await getStoredRate(db, propertyId, from.currency, base);
  if (!fromBase) {
    throw new ApprovalError('FX_RATE_UNKNOWN', `لا يوجد سعر صرف معروف من ${from.currency} إلى ${base} لترحيل التصحيح`, 400);
  }
  return roundMoney(amount * fromBase.rate);
}

async function convertBetweenContainers(db: Db, propertyId: number, from: ContainerRow, to: ContainerRow, amount: number): Promise<number> {
  if (String(from.currency).toUpperCase() === String(to.currency).toUpperCase()) return amount;
  const stored = await getStoredRate(db, propertyId, from.currency, to.currency);
  if (!stored) {
    throw new ApprovalError(
      'FX_RATE_UNKNOWN',
      `لا يوجد سعر صرف معروف من ${from.currency} إلى ${to.currency} — لا يمكن تصحيح الطريقة بين حاويتين بعملتين مختلفتين بلا سعر`,
      400
    );
  }
  return roundMoney(amount * stored.rate);
}

/** Reason is free text stored verbatim (parameterised everywhere) — but it must BE text, bounded. */
function strictReason(reasonRaw: unknown): string {
  if (reasonRaw !== undefined && reasonRaw !== null && typeof reasonRaw !== 'string') {
    throw new ApprovalError('INVALID_REASON', 'سبب التصحيح/العكس لازم يكون نصًا مكتوبًا', 400);
  }
  const reason = String(reasonRaw || '').trim();
  if (reason.length > 1000) {
    throw new ApprovalError('REASON_TOO_LONG', 'السبب طويل جدًا — اكتبه مختصرًا في 1000 حرف كحد أقصى', 400);
  }
  return reason;
}

export async function correctPaymentMethod(
  db: Db,
  propertyId: number,
  approvalId: number,
  user: AuthUser,
  newMethodRaw: unknown,
  reasonRaw: unknown
) {
  if (!isManagerRole(user)) {
    throw new ApprovalError('FORBIDDEN', 'تصحيح طريقة الدفع مقصور على مدير النظام ومدير الفندق', 403);
  }
  if (newMethodRaw !== undefined && newMethodRaw !== null && typeof newMethodRaw !== 'string') {
    throw new ApprovalError('INVALID_METHOD', 'طريقة الدفع لازم تكون نصًا من القائمة — حدّث الصفحة واختر الطريقة من جديد', 400);
  }
  const newDisplayKey = String(newMethodRaw || '').trim().toUpperCase();
  if (!(DISPLAY_METHODS as readonly string[]).includes(newDisplayKey)) {
    throw new ApprovalError('INVALID_METHOD', `طريقة الدفع غير صالحة — المسموح: ${DISPLAY_METHODS.join('، ')}`, 400);
  }
  // QA29 (098): no cheque unless a manager explicitly created an
  // active CHEQUE method — correct-method must not resurrect it.
  if (newDisplayKey === 'CHEQUE') {
    const cheque = await db.prepare(
      "SELECT id FROM payment_methods WHERE property_id = ? AND code = 'CHEQUE' AND is_active = true"
    ).get(propertyId).catch(() => undefined);
    if (!cheque) {
      throw new ApprovalError('PAYMENT_METHOD_DISABLED', 'الشيك مش من طرق الدفع عندنا — لو المدير عايز يفعّله ينشئه صراحة من إعدادات طرق الدفع', 400);
    }
  }
  const reason = strictReason(reasonRaw);
  const row = await getApprovalRequestOrThrow(db, propertyId, approvalId);
  if (row.status === 'REVERSED') {
    throw new ApprovalError('ALREADY_REVERSED', 'لا يمكن تصحيح طريقة طلب معكوس', 409);
  }

  // ---- entity with a payment method: a PAYMENT row, or an EXPENSE
  // (its method is its container's kind). Anything else has no method.
  // Methods are compared as canonical DISPLAY keys (BANK_INSTAPAY =
  // transfer/InstaPay on the bank container), never raw stored methods.
  let oldDisplayKey: string;
  let oldServerMethod: string;
  let oldContainer: ContainerRow | null = null;
  let amountInOldContainer: number;
  let paymentCurrency: string;
  let sourceBoxId: number | null;
  let destBoxId: number | null;
  let isExpense = false;
  let expenseId = 0;
  let department = 'FRONT_DESK';

  if (row.entity_type === 'PAYMENT') {
    const payment = await getPaymentRow(db, propertyId, Number(row.entity_id));
    if (!payment) throw new ApprovalError('NOT_FOUND', 'الدفعة المرتبطة بهذا الطلب غير موجودة', 404);
    if (payment.gateway_status === 'PENDING_GATEWAY') {
      throw new ApprovalError(
        'GATEWAY_PENDING',
        'لا يمكن تصحيح طريقة دفعة بطاقة بانتظار تسوية البوابة — أكمل التسوية أولًا',
        409
      );
    }
    oldServerMethod = payment.payment_method;
    oldContainer = payment.container_id ? await getContainerOrThrow(db, propertyId, payment.container_id) : null;
    oldDisplayKey = displayKeyFor(oldServerMethod, oldContainer?.kind ?? null);
    amountInOldContainer = oldContainer ? await containerAmountForPayment(db, propertyId, oldContainer, payment) : roundMoney(payment.amount);
    paymentCurrency = String(payment.currency || await getBaseCurrency(db, propertyId));
    sourceBoxId = payment.cash_box_id;
    destBoxId = payment.cash_box_id;
    // Buffet money corrects inside FB rules (no USD bank there);
    // booking money is accommodation (FRONT_DESK).
    department = payment.pos_order_id ? 'FB' : 'FRONT_DESK';
  } else if (row.entity_type === 'EXPENSE' && row.operation_type === 'EXPENSE_PAYMENT') {
    const exp = await getExpenseOrThrow(db, propertyId, Number(row.entity_id));
    isExpense = true;
    expenseId = exp.id;
    oldContainer = await getContainerOrThrow(db, propertyId, exp.container_id);
    // An expense has no payment_method column — its method IS its
    // container's kind (cash container → CASH, bank → BANK_TRANSFER…).
    const kind = String(oldContainer.kind || '').toUpperCase();
    oldServerMethod = serverMethodForKind(kind);
    oldDisplayKey = displayKeyFor(oldServerMethod, kind);
    amountInOldContainer = roundMoney(exp.amount);
    paymentCurrency = String(exp.currency || await getBaseCurrency(db, propertyId));
    sourceBoxId = await resolvePortionBoxId(db, propertyId, oldContainer, null);
    destBoxId = null; // destination uses the new container's primary box
    department = String(exp.section || '').toUpperCase() === 'BUFFET' ? 'FB' : 'GENERAL';
  } else {
    throw new ApprovalError(
      'NO_PAYMENT_METHOD',
      'هذا النوع ليس له طريقة دفع (مثل القيد اليدوي أو مسير الرواتب) — لا يمكن تصحيح طريقته',
      400
    );
  }

  const { method: newServerMethod, container: newContainer } = await resolveDisplayMethod(db, propertyId, newDisplayKey, paymentCurrency, department);
  const newDisplayResolved = displayKeyFor(newServerMethod, newContainer.kind);
  if (newDisplayResolved === oldDisplayKey) {
    throw new ApprovalError('SAME_METHOD', 'الطريقة الجديدة هي نفس الطريقة الحالية', 400);
  }
  await assertContainerCurrency(db, propertyId, newContainer, paymentCurrency);
  const destBox = destBoxId ?? await resolvePortionBoxId(db, propertyId, newContainer, null);
  if (!sourceBoxId || !destBox) {
    throw new ApprovalError('CASH_BOX_NOT_FOUND', 'تعذّر تحديد خزنة التصحيح', 404);
  }

  const isExecuted = row.status === 'APPROVED';
  if (row.status !== 'PENDING_APPROVAL' && !isExecuted) {
    throw new ApprovalError('INVALID_STATUS', `لا يمكن تصحيح طلب في حالة ${row.status}`, 409);
  }

  let journalEntryId: number | null = null;
  let journalNumber: string | null = null;

  if (isExecuted && oldContainer) {
    // Executed: a real balanced transfer between the two containers.
    // INBOUND (money entered the old container) → old → new.
    // OUTBOUND/REFUND (money left the old container) → new → old.
    const payment = row.entity_type === 'PAYMENT' ? await getPaymentRow(db, propertyId, Number(row.entity_id)) : undefined;
    const outbound = payment ? payment.direction !== 'INBOUND' : true;
    const from = outbound ? newContainer : oldContainer;
    const to = outbound ? oldContainer : newContainer;
    const fromBox = outbound ? destBox : sourceBoxId;
    const toBox = outbound ? sourceBoxId : destBox;
    const amountFrom = outbound
      ? await convertBetweenContainers(db, propertyId, oldContainer, newContainer, amountInOldContainer)
      : amountInOldContainer;
    const amountTo = outbound
      ? amountInOldContainer
      : await convertBetweenContainers(db, propertyId, oldContainer, newContainer, amountInOldContainer);
    const baseAmount = await transferBaseAmount(db, propertyId, from, to, amountFrom, amountTo);
    // Sufficiency of the source portion is enforced by applyContainerDelta (409).
    const je = await postJournalEntry(db, {
      propertyId,
      entryDate: formatDateISO(), // Cairo hotel date (QA 2026-12-27), was UTC
      sourceModule: 'PAYMENT_METHOD_CORRECTION',
      sourceId: row.entity_id,
      referenceNumber: row.request_number,
      description: `تصحيح طريقة دفع ${row.request_number}: من ${oldDisplayKey} (${from.name_ar}) إلى ${newDisplayResolved} (${to.name_ar}) — ${reason || 'بلا سبب مكتوب'}`,
      createdBy: user.id,
      approvedBy: user.id,
      approvalRequestId: row.id,
      lines: [
        { accountId: to.account_id, debit: baseAmount, credit: 0, description: `تصحيح طريقة — وارد من ${from.name_ar}` },
        { accountId: from.account_id, debit: 0, credit: baseAmount, description: `تصحيح طريقة — صادر إلى ${to.name_ar}` }
      ]
    });
    journalEntryId = je.id;
    journalNumber = je.entryNumber;
    await applyContainerDelta(db, propertyId, from, -amountFrom, {
      txType: 'TRANSFER_OUT',
      boxTxType: 'TRANSFER_OUT',
      description: `تصحيح طريقة دفع ${row.request_number}: ${oldDisplayKey} → ${newDisplayResolved}`,
      journalEntryId: je.id,
      counterContainerId: to.id,
      boxId: fromBox,
      userId: user.id
    });
    await applyContainerDelta(db, propertyId, to, amountTo, {
      txType: 'TRANSFER_IN',
      boxTxType: 'TRANSFER_IN',
      description: `تصحيح طريقة دفع ${row.request_number}: ${oldDisplayKey} → ${newDisplayResolved}`,
      journalEntryId: je.id,
      counterContainerId: from.id,
      boxId: toBox,
      userId: user.id
    });
  }

  // Persist the correction on the request + the underlying entity.
  // The STORED method is the server method (BANK_TRANSFER for transfer/InstaPay);
  // the display key lives in the audit trail, not on the row.
  // QA 2027-01-01 concurrency claim: two simultaneous corrections both
  // read the old method and both moved the money (double transfer on
  // Postgres). The CAS on the approval row's stored method + status
  // makes exactly one win; the loser rolls its journal/container
  // moves back with the transaction.
  const claim = await db
    .prepare('UPDATE approval_requests SET payment_method = ? WHERE id = ? AND payment_method = ? AND status = ?')
    .run(newServerMethod, row.id, row.payment_method, row.status);
  if (claim.changes !== 1) {
    throw new ApprovalError('CONCURRENT_CORRECTION', 'تغيّرت طريقة الدفعة أو حالة الطلب أثناء التصحيح — حدّث الصفحة وراجع الطريقة الحالية قبل أي تصحيح تاني', 409);
  }
  if (row.entity_type === 'PAYMENT') {
    const gatewayStatus = !isExecuted && newServerMethod === 'CARD' ? 'PENDING_GATEWAY' : !isExecuted ? 'NOT_APPLICABLE' : undefined;
    if (gatewayStatus !== undefined) {
      await db.prepare('UPDATE payments SET payment_method = ?, container_id = ?, gateway_status = ? WHERE id = ?').run(
        newServerMethod,
        newContainer.id,
        gatewayStatus,
        Number(row.entity_id)
      );
    } else {
      await db.prepare('UPDATE payments SET payment_method = ?, container_id = ? WHERE id = ?').run(
        newServerMethod,
        newContainer.id,
        Number(row.entity_id)
      );
    }
  } else if (isExpense) {
    await db.prepare('UPDATE expenses SET container_id = ?, updated_at = ? WHERE id = ?').run(newContainer.id, new Date().toISOString(), expenseId);
  }

  await writeAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'PAYMENT_METHOD_CORRECTED',
    entityType: 'APPROVAL_REQUEST',
    entityId: row.id,
    reason,
    before: { method: oldServerMethod, displayMethod: oldDisplayKey, containerId: oldContainer?.id ?? null },
    after: {
      method: newServerMethod,
      fromMethod: oldDisplayKey,
      toMethod: newDisplayResolved,
      fromServerMethod: oldServerMethod,
      toServerMethod: newServerMethod,
      fromContainerId: oldContainer?.id ?? null,
      toContainerId: newContainer.id,
      requestNumber: row.request_number,
      executed: isExecuted,
      journalEntryId,
      journalNumber,
      reason
    }
  });
  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'PAYMENT_METHOD_CORRECTED',
    entityType: 'APPROVAL_REQUEST',
    entityId: row.id,
    entityLabel: row.request_number,
    messageAr: `تم تصحيح طريقة دفع الطلب ${row.request_number} من ${oldDisplayKey} إلى ${newDisplayResolved}${isExecuted ? ` — بقيد تحويل ${journalNumber || ''} بين الحاويتين` : ' — قبل التنفيذ، بلا قيد'}${reason ? ` — السبب: ${reason}` : ''}`,
    reason,
    after: { fromMethod: oldDisplayKey, toMethod: newDisplayResolved, journalEntryId, executed: isExecuted }
  });

  return {
    ok: true,
    status: row.status,
    executed: isExecuted,
    fromMethod: oldDisplayKey,
    toMethod: newDisplayResolved,
    fromServerMethod: oldServerMethod,
    toServerMethod: newServerMethod,
    fromContainerId: oldContainer?.id ?? null,
    toContainerId: newContainer.id,
    journalEntryId,
    journalNumber
  };
}

// ---------------------------------------------------------------------------
// §7.2 — reverse an executed approval
// ---------------------------------------------------------------------------

const NOT_REVERSIBLE: Record<string, string> = {
  BOOKING_CANCEL_FEE:
    'لا يمكن عكس رسوم إلغاء — الإلغاء حرّر الغرفة وألغى مهام التنظيف المرتبطة بها؛ عكسها قد يعيد حجز غرفة أُعيد بيعها. عالجها بحجز جديد أو قيد تصحيح يدوي معتمد.',
  EXCEPTIONAL_DISCOUNT:
    'لا يمكن عكس خصم استثنائي بأمان — الخصم قيد محاسبي وسطر فواتير مرتبط بالحجز؛ عكسه يحتاج قيد تصحيح يدوي معتمد.',
  RATE_OVERRIDE:
    'لا يمكن عكس تجاوز سعر من هنا — تغيير السعر يُصحَّح بتغيير سعر جديد (يمرّ بنفس بوابة الاعتماد ويُسجَّل)، لا بالتراجع عن القيد.',
  FB_ORDER_DISCOUNT:
    'لا يمكن عكس خصم طلب بوفيه بأمان — الطلب نُفذ وسُحب مخزونه؛ عكسه يحتاج قيد تصحيح يدوي معتمد.',
  INVOICE_VOID: 'لا يمكن عكس إلغاء فاتورة من هنا — أعد إصدار الفاتورة بدلًا من ذلك.',
  CASH_ADJUSTMENT: 'لا يمكن عكس تسوية خزنة من هنا — سجّل تسوية عكسية جديدة بدلًا من ذلك.',
  LEAVE_REQUEST: 'طلب الإجازة ليس معاملة مالية — لا يُعكس من هنا.',
  SHIFT_RECEIVE: 'استلام الوردية الجماعي خارج نطاق العكس — يُصحَّح عبر تدفقات الورديات الموجودة.'
};

async function markReversed(
  db: Db,
  row: ApprovalRequestRow,
  user: AuthUser,
  reason: string,
  reversalJournalEntryId: number | null
): Promise<void> {
  const upd = await db
    .prepare(
      `UPDATE approval_requests
       SET status = 'REVERSED', reversed_at = ?, reversed_by = ?, reversal_reason = ?, reversal_journal_entry_id = ?
       WHERE id = ? AND status = 'APPROVED'`
    )
    .run(new Date().toISOString(), user.id, reason, reversalJournalEntryId, row.id);
  if (upd.changes !== 1) {
    throw new ApprovalError('CONCURRENT_REVERSAL', 'تغيّرت حالة الطلب أثناء العكس', 409);
  }
  await writeAuditLog(db, {
    propertyId: row.property_id,
    userId: user.id,
    username: user.username,
    action: 'APPROVAL_REVERSED',
    entityType: 'APPROVAL_REQUEST',
    entityId: row.id,
    reason,
    after: { status: 'REVERSED', operationType: row.operation_type, requestNumber: row.request_number, reversalJournalEntryId }
  });
  await writeArabicAuditLog(db, {
    propertyId: row.property_id,
    userId: user.id,
    username: user.username,
    action: 'APPROVAL_REVERSED',
    entityType: 'APPROVAL_REQUEST',
    entityId: row.id,
    entityLabel: row.request_number,
    messageAr: `تم عكس الطلب ${row.request_number} (${row.operation_type}) بقيمة ${row.amount} ${row.currency} — السبب: ${reason}`,
    reason,
    after: { status: 'REVERSED', reversalJournalEntryId }
  });
}

/** Reverse the container/box movement of an executed payment (mirror of the approval settlement). */
async function reversePaymentMoney(
  db: Db,
  propertyId: number,
  payment: PaymentRow,
  reversalJeId: number,
  user: AuthUser
): Promise<void> {
  if (payment.gateway_status === 'PENDING_GATEWAY') return; // money never reached a container
  const signedBack = payment.direction === 'INBOUND' ? -1 : 1;
  if (payment.container_id) {
    const container = await getContainerOrThrow(db, propertyId, payment.container_id);
    const containerAmount = await containerAmountForPayment(db, propertyId, container, payment);
    await applyContainerDelta(db, propertyId, container, roundMoney(signedBack * containerAmount), {
      txType: payment.direction === 'INBOUND' ? 'WITHDRAWAL' : 'DEPOSIT',
      boxTxType: payment.direction === 'INBOUND' ? 'PAYMENT' : 'RECEIPT',
      description: `عكس دفعة ${payment.payment_number}`,
      journalEntryId: reversalJeId,
      boxId: payment.cash_box_id,
      referenceType: 'PAYMENT',
      referenceId: String(payment.id),
      userId: user.id
    });
  } else {
    // Legacy no-container payment: mirror the direct box-balance move.
    const base = await getBaseCurrency(db, propertyId);
    const box = await db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(payment.cash_box_id, propertyId) as
      | { id: number; current_balance: number; currency: string; name_ar: string }
      | undefined;
    if (!box) throw new ApprovalError('CASH_BOX_MISSING', 'الخزنة غير موجودة', 404);
    const boxCurrency = String(box.currency || base).toUpperCase();
    let boxAmount: number;
    if (boxCurrency === base.toUpperCase()) boxAmount = payment.amount;
    else if (payment.currency && boxCurrency === String(payment.currency).toUpperCase()) {
      boxAmount = roundMoney(Number(payment.original_amount ?? payment.amount));
    } else {
      throw new ApprovalError('CURRENCY_MISMATCH', `لا يمكن عكس الدفعة — عملة الخزنة ${box.currency} لا تطابق عملة الدفعة`, 409);
    }
    const newBalance = roundMoney(box.current_balance + signedBack * boxAmount);
    if (newBalance < 0) throw new AccountingError('INSUFFICIENT_CASH', `رصيد ${box.name_ar} لا يكفي لعكس الدفعة`, 409);
    await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBalance, box.id);
    await db.prepare(
      `INSERT INTO cash_box_transactions (
        property_id, cash_box_id, tx_type, amount, signed_amount, balance_after,
        payment_method, reference_type, reference_id, description, journal_entry_id, created_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PAYMENT', ?, ?, ?, ?)`
    ).run(
      propertyId,
      box.id,
      payment.direction === 'INBOUND' ? 'PAYMENT' : 'RECEIPT',
      boxAmount,
      signedBack * boxAmount,
      newBalance,
      payment.payment_method,
      String(payment.id),
      `عكس دفعة ${payment.payment_number}`,
      reversalJeId,
      user.id
    );
  }
  // Invoice paid amount: an inbound reversal removes the paid amount,
  // a refund reversal puts it back (never below 0 / never above total).
  if (payment.invoice_id) {
    const inv = await db.prepare('SELECT id, total_amount, paid_amount FROM invoices WHERE id = ?').get(payment.invoice_id) as
      | { id: number; total_amount: number; paid_amount: number }
      | undefined;
    if (inv) {
      const paidInBooking = roundMoney(Number(payment.amount_booking_currency ?? payment.amount));
      const delta = payment.direction === 'INBOUND' ? -paidInBooking : paidInBooking;
      const newPaid = roundMoney(Math.max(0, Math.min(inv.total_amount, inv.paid_amount + delta)));
      const newStatus = newPaid >= inv.total_amount ? 'PAID' : newPaid > 0 ? 'PARTIALLY_PAID' : 'ISSUED';
      await db.prepare('UPDATE invoices SET paid_amount = ?, status = ? WHERE id = ?').run(newPaid, newStatus, inv.id);
    }
  }
}

/** A reversed buffet payment re-opens the room card when a balance returns. */
async function reopenFbCardIfDue(db: Db, propertyId: number, payment: PaymentRow): Promise<void> {
  if (!payment.booking_id || !payment.pos_order_id) return;
  const remaining = await db
    .prepare(
      `SELECT COALESCE(SUM(po.total_amount), 0) - COALESCE((
         SELECT SUM(CASE WHEN p.direction = 'REFUND' THEN -p.amount ELSE p.amount END)
         FROM payments p WHERE p.booking_id = po.booking_id AND p.property_id = ?
           AND p.status = 'APPROVED' AND p.direction IN ('INBOUND','REFUND') AND p.gateway_status != 'PENDING_GATEWAY'
       ), 0) AS rem
       FROM pos_orders po
       WHERE po.booking_id = ? AND po.property_id = ? AND po.order_type = 'ROOM_CHARGE' AND po.payment_status != 'VOIDED'`
    )
    .get(propertyId, payment.booking_id, propertyId) as { rem: number } | undefined;
  if (remaining && roundMoney(Number(remaining.rem || 0)) > 0) {
    await db.prepare(
      `UPDATE pos_orders SET is_archived = false, archived_at = NULL
       WHERE booking_id = ? AND property_id = ? AND order_type = 'ROOM_CHARGE' AND is_archived = true AND payment_status != 'VOIDED'`
    ).run(payment.booking_id, propertyId);
  }
}

export async function reverseApproval(
  db: Db,
  propertyId: number,
  approvalId: number,
  user: AuthUser,
  reasonRaw: unknown
) {
  if (!isManagerRole(user)) {
    throw new ApprovalError('FORBIDDEN', 'عكس المعاملات مقصور على مدير النظام ومدير الفندق', 403);
  }
  const reason = strictReason(reasonRaw);
  if (reason.length < 10) {
    throw new ApprovalError('REASON_TOO_SHORT', 'سبب العكس إجباري — اكتب سببًا لا يقل عن 10 أحرف', 400);
  }
  const row = await getApprovalRequestOrThrow(db, propertyId, approvalId);
  if (row.status === 'REVERSED') {
    throw new ApprovalError('ALREADY_REVERSED', 'هذا الطلب معكوس أصلًا — لا يمكن عكسه مرتين', 409);
  }
  if (row.status === 'PENDING_APPROVAL') {
    throw new ApprovalError('REVERSE_PENDING', 'الطلب المعلّق يُرفَض بدلًا من عكسه — لم يُنفَّذ بعد', 409);
  }
  if (row.status !== 'APPROVED') {
    throw new ApprovalError('NOT_REVERSIBLE_STATE', `لا يمكن عكس طلب في حالة ${row.status}`, 409);
  }
  const notReversible = NOT_REVERSIBLE[row.operation_type];
  if (notReversible) {
    throw new ApprovalError('NOT_REVERSIBLE', notReversible, 400);
  }

  let reversalJournalEntryId: number | null = null;
  let reversalJournalNumber: string | null = null;

  if ((row.operation_type === 'PAYMENT_RECEIPT' || row.operation_type === 'REFUND' || row.operation_type === 'EXPENSE_PAYMENT') && row.entity_type === 'PAYMENT') {
    const payment = await getPaymentRow(db, propertyId, Number(row.entity_id));
    if (!payment) throw new ApprovalError('NOT_FOUND', 'الدفعة المرتبطة بهذا الطلب غير موجودة', 404);
    if (payment.status !== 'APPROVED') {
      throw new ApprovalError('INVALID_PAYMENT_STATE', `الدفعة ليست في حالة معتمدة (${payment.status}) — لا يمكن عكسها`, 409);
    }
    if (payment.gateway_status === 'SETTLED') {
      throw new ApprovalError(
        'GATEWAY_SETTLED',
        'لا يمكن عكس دفعة بطاقة تمت تسويتها عبر البوابة من هنا — عكسها يتم عبر تدفق التسوية/الاسترداد',
        409
      );
    }
    if (!payment.journal_entry_id) {
      throw new ApprovalError('NO_JOURNAL', 'الدفعة المعتمدة بلا قيد محاسبي — لا يمكن عكسها', 400);
    }
    const rev = await reverseJournalEntry(db, propertyId, payment.journal_entry_id, user.id, user.username, reason);
    reversalJournalEntryId = rev.id;
    reversalJournalNumber = rev.entryNumber;
    await reversePaymentMoney(db, propertyId, payment, rev.id, user);
    await reopenFbCardIfDue(db, propertyId, payment);
    await db.prepare("UPDATE payments SET status = 'REVERSED' WHERE id = ? AND status = 'APPROVED'").run(payment.id);
  } else if (row.operation_type === 'EXPENSE_PAYMENT' && row.entity_type === 'EXPENSE') {
    const exp = await getExpenseOrThrow(db, propertyId, Number(row.entity_id));
    if (exp.status !== 'APPROVED') {
      throw new ApprovalError('INVALID_EXPENSE_STATE', `المصروف ليس في حالة معتمدة (${exp.status}) — لا يمكن عكسه`, 409);
    }
    if (!exp.journal_entry_id) {
      throw new ApprovalError('NO_JOURNAL', 'المصروف المعتمد بلا قيد محاسبي — لا يمكن عكسه', 400);
    }
    const rev = await reverseJournalEntry(db, propertyId, exp.journal_entry_id, user.id, user.username, reason);
    reversalJournalEntryId = rev.id;
    reversalJournalNumber = rev.entryNumber;
    const container = await getContainerOrThrow(db, propertyId, exp.container_id);
    const portionBoxId = await resolvePortionBoxId(db, propertyId, container, null);
    await applyContainerDelta(db, propertyId, container, roundMoney(exp.amount), {
      txType: 'DEPOSIT',
      boxTxType: 'RECEIPT',
      description: `عكس سند صرف ${exp.voucher_number}`,
      journalEntryId: rev.id,
      boxId: portionBoxId,
      referenceType: 'EXPENSE',
      referenceId: String(exp.id),
      userId: user.id
    });
    await db.prepare("UPDATE expenses SET status = 'REVERSED', updated_at = ? WHERE id = ? AND status = 'APPROVED'").run(new Date().toISOString(), exp.id);
  } else if (row.operation_type === 'CURRENCY_EXCHANGE') {
    const ex = await getExchangeOrThrow(db, propertyId, Number(row.entity_id));
    if (ex.status !== 'APPROVED') {
      throw new ApprovalError('INVALID_EXCHANGE_STATE', `عملية الصرافة ليست في حالة معتمدة (${ex.status}) — لا يمكن عكسها`, 409);
    }
    if (!ex.journal_entry_id) {
      throw new ApprovalError('NO_JOURNAL', 'عملية الصرافة المعتمدة بلا قيد محاسبي — لا يمكن عكسها', 400);
    }
    const { baseContainer, foreignContainer } = await resolveExchangeContainers(db, propertyId, ex.foreign_currency);
    const { from, to } = exchangeSides(ex.direction, baseContainer, foreignContainer);
    const fromAmount = ex.direction === 'FOREIGN_TO_BASE' ? roundMoney(ex.base_amount) : roundMoney(ex.foreign_amount);
    const toAmount = ex.direction === 'FOREIGN_TO_BASE' ? roundMoney(ex.foreign_amount) : roundMoney(ex.base_amount);
    // The `to` container must still hold what the exchange gave it.
    const toPortion = await getPortionBalance(db, propertyId, to.id, ex.cash_box_id);
    if (toPortion < toAmount) {
      throw new ApprovalError(
        'INSUFFICIENT_CASH',
        `لا يمكن عكس الصرافة — الحصة المتاحة من حاوية ${to.name_ar} في الخزنة ${toPortion} ${to.currency} والمبلغ المطلوب إرجاعه ${toAmount} ${to.currency}`,
        409
      );
    }
    const rev = await reverseJournalEntry(db, propertyId, ex.journal_entry_id, user.id, user.username, reason);
    reversalJournalEntryId = rev.id;
    reversalJournalNumber = rev.entryNumber;
    await applyContainerDelta(db, propertyId, from, fromAmount, {
      txType: 'DEPOSIT',
      boxTxType: 'RECEIPT',
      description: `عكس صرافة ${ex.exchange_number}`,
      journalEntryId: rev.id,
      counterContainerId: to.id,
      boxId: ex.cash_box_id,
      referenceType: 'CURRENCY_EXCHANGE',
      referenceId: String(ex.id),
      userId: user.id
    });
    await applyContainerDelta(db, propertyId, to, -toAmount, {
      txType: 'WITHDRAWAL',
      boxTxType: 'PAYMENT',
      description: `عكس صرافة ${ex.exchange_number}`,
      journalEntryId: rev.id,
      counterContainerId: from.id,
      boxId: ex.cash_box_id,
      referenceType: 'CURRENCY_EXCHANGE',
      referenceId: String(ex.id),
      userId: user.id
    });
    await db.prepare("UPDATE currency_exchanges SET status = 'REVERSED' WHERE id = ? AND status = 'APPROVED'").run(ex.id);
  } else if (row.operation_type === 'SALARY_ADVANCE') {
    const adv = await getAdvanceOrThrow(db, propertyId, Number(row.entity_id));
    if (adv.status === 'APPROVED') {
      // Approval alone moves no money (disbursement is a separate step).
      await db.prepare("UPDATE employee_advances SET status = 'REVERSED' WHERE id = ? AND status = 'APPROVED'").run(adv.id);
    } else if (adv.status === 'DISBURSED') {
      if (!adv.disbursed_journal_entry_id || !adv.disbursed_container_id) {
        throw new ApprovalError('NO_JOURNAL', 'السلفة المصروفة بلا قيد/حاوية صرف — لا يمكن عكسها', 400);
      }
      const rev = await reverseJournalEntry(db, propertyId, adv.disbursed_journal_entry_id, user.id, user.username, reason);
      reversalJournalEntryId = rev.id;
      reversalJournalNumber = rev.entryNumber;
      const container = await getContainerOrThrow(db, propertyId, adv.disbursed_container_id);
      await applyContainerDelta(db, propertyId, container, roundMoney(adv.amount), {
        txType: 'DEPOSIT',
        boxTxType: 'RECEIPT',
        description: `عكس صرف سلفة ${adv.voucher_number}`,
        journalEntryId: rev.id,
        boxId: await resolvePortionBoxId(db, propertyId, container, null),
        referenceType: 'ADVANCE',
        referenceId: String(adv.id),
        userId: user.id
      });
      await db.prepare("UPDATE employee_advances SET status = 'REVERSED' WHERE id = ? AND status = 'DISBURSED'").run(adv.id);
    } else {
      throw new ApprovalError(
        'INVALID_ADVANCE_STATE',
        `لا يمكن عكس سلفة في حالة ${adv.status} — السلف المسترد منها جزئيًا أو كليًا تُعالج عبر مسير الرواتب`,
        409
      );
    }
  } else if (row.operation_type === 'PAYROLL_RUN') {
    const run = await getRunOrThrow(db, propertyId, Number(row.entity_id));
    if (run.status !== 'APPROVED' && run.status !== 'PAID') {
      throw new ApprovalError('INVALID_RUN_STATE', `لا يمكن عكس مسير في حالة ${run.status}`, 409);
    }
    // The HR track's sanctioned reversal: mirrors the accrual JE (and
    // the payment JE + containers when PAID), frees the month, restores
    // advance recoveries and buffet settlements.
    const out = await reverseRun(db, propertyId, run.id, user, reason);
    reversalJournalEntryId = out.reversalJournalEntryId;
    if (reversalJournalEntryId) {
      const je = await db.prepare('SELECT entry_number FROM journal_entries WHERE id = ?').get(reversalJournalEntryId) as
        | { entry_number: string }
        | undefined;
      reversalJournalNumber = je?.entry_number || null;
    }
  } else if (row.operation_type === 'PROFIT_DISTRIBUTION') {
    // Migration 043: a distribution reverses only while nothing was
    // withdrawn from it — the guard lives in the service.
    const dist = await getDistributionOrThrow(db, propertyId, Number(row.entity_id));
    if (dist.status !== 'APPROVED') {
      throw new ApprovalError('INVALID_DISTRIBUTION_STATE', `التوزيع ليس في حالة معتمدة (${dist.status}) — لا يمكن عكسه`, 409);
    }
    const out = await reverseProfitDistribution(db, { propertyId, distributionId: dist.id, user, reason });
    reversalJournalEntryId = out.reversalJournalEntryId;
    reversalJournalNumber = out.reversalJournalNumber;
  } else if (row.operation_type === 'PARTNER_WITHDRAWAL') {
    // Migration 043: mirror journal + cash back into the CB-MAIN
    // portion + allocations removed.
    const w = await getWithdrawalOrThrow(db, propertyId, Number(row.entity_id));
    if (w.status !== 'APPROVED') {
      throw new ApprovalError('INVALID_WITHDRAWAL_STATE', `السحب ليس في حالة معتمدة (${w.status}) — لا يمكن عكسه`, 409);
    }
    const out = await reversePartnerWithdrawal(db, { propertyId, withdrawalId: w.id, user, reason });
    reversalJournalEntryId = out.reversalJournalEntryId;
    reversalJournalNumber = out.reversalJournalNumber;
  } else if (row.operation_type === 'MANUAL_JOURNAL') {
    const je = await db.prepare('SELECT * FROM journal_entries WHERE id = ? AND property_id = ?').get(Number(row.entity_id), propertyId) as
      | { id: number; status: string }
      | undefined;
    if (!je) throw new ApprovalError('NOT_FOUND', 'القيد اليدوي غير موجود', 404);
    if (je.status !== 'POSTED') {
      throw new ApprovalError('INVALID_JOURNAL_STATE', `القيد اليدوي ليس مرحّلًا (${je.status}) — لا يمكن عكسه`, 409);
    }
    const rev = await reverseJournalEntry(db, propertyId, je.id, user.id, user.username, reason);
    reversalJournalEntryId = rev.id;
    reversalJournalNumber = rev.entryNumber;
  } else {
    throw new ApprovalError(
      'NOT_REVERSIBLE',
      'هذا النوع لا يمكن عكسه بأمان من مركز الموافقات — عالجه عبر تدفقه الأصلي أو قيد تصحيح يدوي معتمد.',
      400
    );
  }

  await markReversed(db, row, user, reason, reversalJournalEntryId);
  return {
    ok: true,
    status: 'REVERSED',
    requestNumber: row.request_number,
    reversalJournalEntryId,
    reversalJournalNumber,
    reversalReason: reason
  };
}
