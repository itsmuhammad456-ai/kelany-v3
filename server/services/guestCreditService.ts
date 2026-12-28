import { formatDateISO, parseStrictMoney, roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { type AuthUser, writeArabicAuditLog } from '../middleware/auth.ts';
import { getAccountIdByRole, postJournalEntry } from './accountingService.ts';
import { applyContainerDelta, getBoxIdByDepartment, getContainerOrThrow } from './cashContainerService.ts';
import { getBaseCurrency } from './fxService.ts';
import { autoArchiveFbCard } from './fbAutoArchive.ts';

/**
 * Guest credit account (migration 041, track B).
 *
 * The balance belongs to the GUEST (guest_id), never to one booking —
 * it survives check-out and can be spent on any later stay's buffet /
 * laundry / tours. Amounts are base currency.
 *
 * Money rules (hard):
 * - TOP_UP is created only from money actually received: the excess of
 *   an APPROVED inbound payment over the booking due (recorded by the
 *   approval executor), or a direct cash top-up payment once approved.
 *   A pending top-up NEVER raises the spendable balance.
 * - SPEND posts an internal journal only, never moves cash:
 *   FOLIO (the service already posted Dr GUEST_AR / Cr revenue when it
 *   was charged) → Dr 2304 / Cr GUEST_AR; DIRECT (no prior charge) →
 *   Dr 2304 / Cr the service revenue account. A pending spend RESERVES
 *   the amount at once; rejection releases it (computed, not stored).
 * - REFUND is cash out of a container, manager-approved: Dr 2304 /
 *   Cr the container's cash account + container delta out.
 * - The credit NEVER appears in cash totals as new revenue: it is a
 *   liability (2304), and no spend/refund/top-up touches a cash box
 *   except the refund's own cash-out.
 */

export class GuestCreditError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export type GuestCreditServiceType = 'FB' | 'LAUNDRY' | 'TOURS' | 'ROOM' | 'OTHER';
export type GuestCreditServiceKind = 'FOLIO' | 'DIRECT';

export interface GuestCreditTx {
  id: number;
  property_id: number;
  guest_id: number;
  booking_id: number | null;
  type: 'TOP_UP' | 'SPEND' | 'REFUND';
  status: 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';
  amount: number;
  currency: string;
  service_type: GuestCreditServiceType | null;
  service_kind: GuestCreditServiceKind | null;
  service_order_id: number | null;
  service_reference: string | null;
  container_id: number | null;
  payment_id: number | null;
  journal_entry_id: number | null;
  approval_request_id: number | null;
  notes: string | null;
  created_by: number;
  approved_by: number | null;
  created_at: string;
  approved_at: string | null;
  rejection_reason: string | null;
}

export interface GuestCreditBalance {
  currency: string;
  /** Approved top-ups − approved spends − approved refunds. */
  balance: number;
  /** Balance minus pending spends/refunds (what can be spent now). */
  available: number;
  /** Top-ups recorded but not yet approved (visible, never spendable). */
  pendingTopUp: number;
  /** Pending spends holding part of the balance. */
  pendingSpend: number;
  /** Pending refunds holding part of the balance. */
  pendingRefund: number;
  /** pendingSpend + pendingRefund. */
  reserved: number;
}

export const SERVICE_TYPE_AR: Record<string, string> = {
  FB: 'بوفيه',
  LAUNDRY: 'لاندري',
  TOURS: 'رحلات',
  ROOM: 'غرف',
  OTHER: 'خدمة أخرى'
};

const MANAGER_ROLES = new Set(['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'ACCOUNTING_MANAGER']);

export async function getGuestCreditBalance(db: Db, propertyId: number, guestId: number): Promise<GuestCreditBalance> {
  const currency = await getBaseCurrency(db, propertyId);
  const row = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN type = 'TOP_UP' AND status = 'APPROVED' THEN amount ELSE 0 END), 0) AS top_up,
         COALESCE(SUM(CASE WHEN type = 'SPEND' AND status = 'APPROVED' THEN amount ELSE 0 END), 0) AS spend,
         COALESCE(SUM(CASE WHEN type = 'REFUND' AND status = 'APPROVED' THEN amount ELSE 0 END), 0) AS refund,
         COALESCE(SUM(CASE WHEN type = 'TOP_UP' AND status = 'PENDING_APPROVAL' THEN amount ELSE 0 END), 0) AS pending_top_up,
         COALESCE(SUM(CASE WHEN type = 'SPEND' AND status = 'PENDING_APPROVAL' THEN amount ELSE 0 END), 0) AS pending_spend,
         COALESCE(SUM(CASE WHEN type = 'REFUND' AND status = 'PENDING_APPROVAL' THEN amount ELSE 0 END), 0) AS pending_refund
       FROM guest_credit_transactions WHERE property_id = ? AND guest_id = ?`
    )
    .get(propertyId, guestId) as {
    top_up: number;
    spend: number;
    refund: number;
    pending_top_up: number;
    pending_spend: number;
    pending_refund: number;
  };
  const balance = roundMoney(Number(row.top_up || 0) - Number(row.spend || 0) - Number(row.refund || 0));
  const reserved = roundMoney(Number(row.pending_spend || 0) + Number(row.pending_refund || 0));
  return {
    currency,
    balance,
    available: roundMoney(Math.max(0, balance - reserved)),
    pendingTopUp: roundMoney(Number(row.pending_top_up || 0)),
    pendingSpend: roundMoney(Number(row.pending_spend || 0)),
    pendingRefund: roundMoney(Number(row.pending_refund || 0)),
    reserved
  };
}

/**
 * Guest-level visibility (server-enforced): managers see any guest of
 * the property; anyone else sees a guest's credit only when the guest
 * has a live relationship with the hotel (a non-cancelled booking, or
 * a stay — checked-out stays count, so a refund after check-out stays
 * possible). A guest with no booking at all is invisible to them.
 */
export async function assertGuestCreditVisible(db: Db, propertyId: number, user: AuthUser, guestId: number): Promise<void> {
  const guest = await db.prepare('SELECT id FROM guests WHERE id = ? AND property_id = ?').get(guestId, propertyId) as
    | { id: number }
    | undefined;
  if (!guest) throw new GuestCreditError('GUEST_NOT_FOUND', 'الضيف غير موجود', 404);
  if (MANAGER_ROLES.has(user.roleCode)) return;
  // QA28 roles: any historical booking used to unlock any guest's
  // credit. Relation must be current/recent: in-house, arriving, or
  // checked out within 30 days (refund window).
  if (user.permissions?.some((p) => ['accounting.view'].includes(p))) return;
  const rel = await db
    .prepare(
      `SELECT 1 AS ok FROM stays s
        WHERE s.property_id = ? AND s.status IN ('CHECKED_IN', 'CONFIRMED', 'TENTATIVE')
          AND s.check_out_date >= ?
          AND (EXISTS (SELECT 1 FROM bookings b WHERE b.id = s.booking_id AND b.primary_guest_id = ?)
               OR EXISTS (SELECT 1 FROM stay_guests sg WHERE sg.stay_id = s.id AND sg.guest_id = ?))
        LIMIT 1`
    )
    .get(propertyId, new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10), guestId, guestId) as { ok: number } | undefined;
  if (!rel) {
    throw new GuestCreditError(
      'GUEST_CREDIT_FORBIDDEN',
      'رصيد هذا الضيف غير متاح لك — لا توجد إقامة أو حجز يربطك به',
      403
    );
  }
}

async function getGuestOrThrow(db: Db, propertyId: number, guestId: number): Promise<{ id: number }> {
  const guest = await db.prepare('SELECT id FROM guests WHERE id = ? AND property_id = ?').get(guestId, propertyId) as
    | { id: number }
    | undefined;
  if (!guest) throw new GuestCreditError('GUEST_NOT_FOUND', 'الضيف غير موجود', 404);
  return guest;
}

export async function getGuestCreditTxOrThrow(db: Db, propertyId: number, txId: number): Promise<GuestCreditTx> {
  const row = await db.prepare('SELECT * FROM guest_credit_transactions WHERE id = ? AND property_id = ?').get(txId, propertyId) as
    | GuestCreditTx
    | undefined;
  if (!row) throw new GuestCreditError('CREDIT_TX_NOT_FOUND', 'عملية الرصيد غير موجودة', 404);
  return row;
}

/** Remaining (base currency) on one service order, after cash payments and credit spends. */
async function serviceRemaining(
  db: Db,
  propertyId: number,
  serviceType: GuestCreditServiceType,
  serviceOrderId: number
): Promise<{ total: number; remaining: number; bookingId: number | null; guestId: number | null; reference: string }> {
  if (serviceType === 'FB') {
    const o = await db
      .prepare(`SELECT id, total_amount, payment_status, order_type, booking_id, guest_id, order_number FROM pos_orders WHERE id = ? AND property_id = ?`)
      .get(serviceOrderId, propertyId) as
      | { id: number; total_amount: number; payment_status: string; order_type: string; booking_id: number | null; guest_id: number | null; order_number: string }
      | undefined;
    if (!o) throw new GuestCreditError('SERVICE_NOT_FOUND', 'طلب البوفيه غير موجود', 404);
    if (o.payment_status === 'VOIDED') throw new GuestCreditError('SERVICE_VOIDED', 'طلب البوفيه ملغى ولا يمكن الدفع عليه', 409);
    if (o.order_type !== 'ROOM_CHARGE') {
      throw new GuestCreditError(
        'SERVICE_NOT_ROOM_CHARGE',
        'الصرف من الرصيد متاح فقط لطلبات النزلاء على كروت الغرف — الطلبات المدفوعة مباشرة تُدفع نقدًا عند الكاشير',
        409
      );
    }
    const paid = await db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN direction = 'REFUND' THEN -amount ELSE amount END), 0) AS t FROM payments
         WHERE pos_order_id = ? AND property_id = ? AND status = 'APPROVED' AND direction IN ('INBOUND', 'REFUND') AND gateway_status != 'PENDING_GATEWAY'`
      )
      .get(serviceOrderId, propertyId) as { t: number };
    const pending = await db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS t FROM payments
         WHERE pos_order_id = ? AND property_id = ? AND status = 'PENDING_APPROVAL' AND direction = 'INBOUND'`
      )
      .get(serviceOrderId, propertyId) as { t: number };
    const spent = await db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS t FROM guest_credit_transactions
         WHERE service_type = 'FB' AND service_order_id = ? AND property_id = ? AND status IN ('PENDING_APPROVAL', 'APPROVED')`
      )
      .get(serviceOrderId, propertyId) as { t: number };
    const remaining = roundMoney(Number(o.total_amount || 0) - Number(paid.t || 0) - Number(pending.t || 0) - Number(spent.t || 0));
    return { total: roundMoney(Number(o.total_amount || 0)), remaining, bookingId: o.booking_id, guestId: o.guest_id, reference: o.order_number };
  }
  if (serviceType === 'LAUNDRY') {
    const o = await db
      .prepare(`SELECT id, total_amount, status, booking_id, guest_id, order_number FROM laundry_orders WHERE id = ? AND property_id = ?`)
      .get(serviceOrderId, propertyId) as
      | { id: number; total_amount: number; status: string; booking_id: number | null; guest_id: number | null; order_number: string }
      | undefined;
    if (!o) throw new GuestCreditError('SERVICE_NOT_FOUND', 'طلب اللاندري غير موجود', 404);
    if (o.status === 'CANCELLED') throw new GuestCreditError('SERVICE_VOIDED', 'طلب اللاندري ملغى', 409);
    const spent = await db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS t FROM guest_credit_transactions
         WHERE service_type = 'LAUNDRY' AND service_order_id = ? AND property_id = ? AND status IN ('PENDING_APPROVAL', 'APPROVED')`
      )
      .get(serviceOrderId, propertyId) as { t: number };
    return { total: roundMoney(Number(o.total_amount || 0)), remaining: roundMoney(Number(o.total_amount || 0) - Number(spent.t || 0)), bookingId: o.booking_id, guestId: o.guest_id, reference: o.order_number };
  }
  if (serviceType === 'TOURS') {
    const o = await db
      .prepare(`SELECT id, total_amount, status, booking_id, guest_id, tour_booking_number FROM tour_bookings WHERE id = ? AND property_id = ?`)
      .get(serviceOrderId, propertyId) as
      | { id: number; total_amount: number; status: string; booking_id: number | null; guest_id: number | null; tour_booking_number: string }
      | undefined;
    if (!o) throw new GuestCreditError('SERVICE_NOT_FOUND', 'حجز الرحلة غير موجود', 404);
    if (o.status === 'CANCELLED') throw new GuestCreditError('SERVICE_VOIDED', 'حجز الرحلة ملغى', 409);
    const spent = await db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS t FROM guest_credit_transactions
         WHERE service_type = 'TOURS' AND service_order_id = ? AND property_id = ? AND status IN ('PENDING_APPROVAL', 'APPROVED')`
      )
      .get(serviceOrderId, propertyId) as { t: number };
    return { total: roundMoney(Number(o.total_amount || 0)), remaining: roundMoney(Number(o.total_amount || 0) - Number(spent.t || 0)), bookingId: o.booking_id, guestId: o.guest_id, reference: o.tour_booking_number };
  }
  throw new GuestCreditError('SERVICE_TYPE_UNSUPPORTED', 'هذه الخدمة لا تدعم الصرف من الرصيد', 400);
}

/**
 * Record a spend: validates, inserts the PENDING transaction (the
 * reservation holds from this moment) and audits it. The caller
 * creates the approval request (GUEST_CREDIT_SPEND) and stores its id
 * on the row — approvalService executes it via executeSpendApproval.
 */
export async function createSpendTx(
  db: Db,
  params: {
    propertyId: number;
    user: AuthUser;
    guestId: number;
    bookingId?: number | null;
    amount: unknown;
    serviceType: GuestCreditServiceType;
    serviceKind: GuestCreditServiceKind;
    serviceOrderId?: number | null;
    serviceReference?: string;
    notes?: string;
  }
): Promise<GuestCreditTx> {
  const { propertyId, user } = params;
  const amount = parseStrictMoney(params.amount);
  if (amount === null) throw new GuestCreditError('INVALID_AMOUNT', 'مبلغ الصرف يجب أن يكون رقمًا أكبر من صفر وبالقرش بالضبط', 400);
  await getGuestOrThrow(db, propertyId, params.guestId);
  const currency = await getBaseCurrency(db, propertyId);

  let bookingId = params.bookingId ?? null;
  let serviceReference = params.serviceReference || null;
  if (params.serviceOrderId) {
    const svc = await serviceRemaining(db, propertyId, params.serviceType, params.serviceOrderId);
    if (svc.guestId && svc.guestId !== params.guestId) {
      throw new GuestCreditError('SERVICE_GUEST_MISMATCH', 'هذا الطلب يخص ضيفًا آخر — لا يمكن صرفه من هذا الرصيد', 403);
    }
    if (amount > svc.remaining + 0.005) {
      throw new GuestCreditError(
        'SPEND_EXCEEDS_SERVICE_REMAINING',
        `المبلغ ${amount} ${currency} أكبر من المتبقي على ${SERVICE_TYPE_AR[params.serviceType]} ${svc.reference} (${svc.remaining} ${currency})`,
        409
      );
    }
    bookingId = bookingId ?? svc.bookingId;
    serviceReference = serviceReference ?? svc.reference;
  }
  if (bookingId) {
    const bk = await db.prepare('SELECT primary_guest_id FROM bookings WHERE id = ? AND property_id = ?').get(bookingId, propertyId) as
      | { primary_guest_id: number }
      | undefined;
    if (!bk) throw new GuestCreditError('BOOKING_NOT_FOUND', 'الحجز غير موجود', 404);
    if (bk.primary_guest_id !== params.guestId) {
      throw new GuestCreditError('BOOKING_GUEST_MISMATCH', 'هذا الحجز يخص ضيفًا آخر', 403);
    }
  }

  const bal = await getGuestCreditBalance(db, propertyId, params.guestId);
  if (amount > bal.available + 0.005) {
    throw new GuestCreditError(
      'INSUFFICIENT_GUEST_CREDIT',
      `رصيد الضيف المتاح ${bal.available} ${currency} لا يكفي لصرف ${amount} ${currency}${bal.pendingTopUp > 0 ? ` — شحن معلّق ${bal.pendingTopUp} ${currency} لا يُصرف قبل الاعتماد` : ''}`,
      409
    );
  }

  // A FOLIO spend settles a folio charge — it is meaningless without
  // a booking, and posting one would credit GUEST_AR for a charge
  // that never existed. Anything without a booking is DIRECT (the
  // spend itself recognises the revenue: Dr 2304 / Cr revenue).
  const serviceKind = params.serviceKind === 'FOLIO' && !bookingId ? 'DIRECT' : params.serviceKind;
  const ins = await db
    .prepare(
      `INSERT INTO guest_credit_transactions
         (property_id, guest_id, booking_id, type, status, amount, currency, service_type, service_kind,
          service_order_id, service_reference, notes, created_by)
       VALUES (?, ?, ?, 'SPEND', 'PENDING_APPROVAL', ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      propertyId,
      params.guestId,
      bookingId,
      amount,
      currency,
      params.serviceType,
      serviceKind,
      params.serviceOrderId ?? null,
      serviceReference,
      params.notes || '',
      user.id
    );
  const tx = await getGuestCreditTxOrThrow(db, propertyId, Number(ins.lastInsertRowid));
  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'GUEST_CREDIT_SPEND_RECORDED',
    entityType: 'GUEST',
    entityId: params.guestId,
    entityLabel: '',
    messageAr: `تم تسجيل صرف ${amount} ${currency} من رصيد الضيف على ${SERVICE_TYPE_AR[params.serviceType]}${serviceReference ? ` ${serviceReference}` : ''} — بانتظار اعتماد المدير، الرصيد المتاح بعد الحجز ${roundMoney(bal.available - amount)} ${currency}`,
    after: { transactionId: tx.id, amount, serviceType: params.serviceType, serviceReference, availableAfter: roundMoney(bal.available - amount), pendingApproval: true }
  });
  return tx;
}

/**
 * Record a refund request: validates, inserts the PENDING transaction
 * (the amount is reserved at once) and audits it. The caller creates
 * the approval request (GUEST_CREDIT_REFUND); only a manager decision
 * executes it — see executeRefundApproval.
 */
export async function createRefundTx(
  db: Db,
  params: { propertyId: number; user: AuthUser; guestId: number; amount: unknown; containerId: number; notes?: string }
): Promise<GuestCreditTx> {
  const { propertyId, user } = params;
  const amount = parseStrictMoney(params.amount);
  if (amount === null) throw new GuestCreditError('INVALID_AMOUNT', 'مبلغ الاسترداد يجب أن يكون رقمًا أكبر من صفر وبالقرش بالضبط', 400);
  await getGuestOrThrow(db, propertyId, params.guestId);
  const currency = await getBaseCurrency(db, propertyId);
  const container = await getContainerOrThrow(db, propertyId, params.containerId);
  if (String(container.currency || currency).toUpperCase() !== currency.toUpperCase()) {
    throw new GuestCreditError('CURRENCY_MISMATCH', `حاوية الاسترداد بعملة ${container.currency} — الاسترداد بعملة الفندق الأساسية (${currency})`, 409);
  }
  const bal = await getGuestCreditBalance(db, propertyId, params.guestId);
  if (amount > bal.available + 0.005) {
    throw new GuestCreditError(
      'INSUFFICIENT_GUEST_CREDIT',
      `رصيد الضيف المتاح ${bal.available} ${currency} لا يكفي لاسترداد ${amount} ${currency}`,
      409
    );
  }
  const ins = await db
    .prepare(
      `INSERT INTO guest_credit_transactions
         (property_id, guest_id, type, status, amount, currency, container_id, notes, created_by)
       VALUES (?, ?, 'REFUND', 'PENDING_APPROVAL', ?, ?, ?, ?, ?)`
    )
    .run(propertyId, params.guestId, amount, currency, params.containerId, params.notes || '', user.id);
  const tx = await getGuestCreditTxOrThrow(db, propertyId, Number(ins.lastInsertRowid));
  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'GUEST_CREDIT_REFUND_RECORDED',
    entityType: 'GUEST',
    entityId: params.guestId,
    entityLabel: '',
    messageAr: `تم تسجيل طلب استرداد ${amount} ${currency} من رصيد الضيف نقدًا من حاوية ${container.name_ar} — بانتظار اعتماد المدير، الرصيد المتاح بعد الحجز ${roundMoney(bal.available - amount)} ${currency}`,
    after: { transactionId: tx.id, amount, containerId: params.containerId, availableAfter: roundMoney(bal.available - amount), pendingApproval: true }
  });
  return tx;
}

/**
 * Execute an approved spend (called ONLY from the approval executor).
 * Internal journal only — no cash moves. Re-checks availability
 * excluding this very transaction (a second pending spend may have
 * been approved first).
 */
export async function executeSpendApproval(
  db: Db,
  propertyId: number,
  tx: GuestCreditTx,
  approver: AuthUser
): Promise<{ transactionId: number; journalEntryId: number }> {
  if (tx.status !== 'PENDING_APPROVAL') {
    throw new GuestCreditError('INVALID_CREDIT_STATE', 'عملية الصرف ليست في حالة انتظار الاعتماد', 409);
  }
  const bal = await getGuestCreditBalance(db, propertyId, tx.guest_id);
  // This transaction is still pending, so `available` already excludes
  // it — availability here means balance minus OTHER reservations
  // (available + this transaction's own reservation). By construction
  // (creation-time validation) this can only fail if another approval
  // consumed the balance first — it is the double-spend backstop.
  const availableExclSelf = roundMoney(bal.available + tx.amount);
  if (tx.amount > availableExclSelf + 0.005) {
    throw new GuestCreditError(
      'INSUFFICIENT_GUEST_CREDIT',
      `رصيد الضيف المتاح ${availableExclSelf} ${bal.currency} لا يكفي لصرف ${tx.amount} ${bal.currency} — صُرف جزء منه في عملية أخرى`,
      409
    );
  }
  const creditAccId = await getAccountIdByRole(db, propertyId, 'GUEST_CREDIT');
  const svcLabel = `${SERVICE_TYPE_AR[tx.service_type || 'OTHER']}${tx.service_reference ? ` ${tx.service_reference}` : ''}`;
  let je: { id: number };
  if (tx.service_kind === 'FOLIO') {
    // The service already recognised its revenue when charged
    // (Dr GUEST_AR / Cr revenue) — the spend settles the receivable.
    je = await postJournalEntry(db, {
      propertyId,
      entryDate: formatDateISO(),
      sourceModule: 'GUEST_CREDIT',
      sourceId: tx.id,
      referenceNumber: `GC-SPEND-${tx.id}`,
      description: `صرف من رصيد الضيف — ${svcLabel}`,
      createdBy: tx.created_by,
      approvedBy: approver.id,
      lines: [
        { accountId: creditAccId, debit: tx.amount, credit: 0, description: svcLabel, partyType: 'GUEST', partyId: tx.guest_id },
        { accountId: await getAccountIdByRole(db, propertyId, 'GUEST_AR'), debit: 0, credit: tx.amount, description: svcLabel, partyType: 'GUEST', partyId: tx.guest_id }
      ]
    });
  } else {
    // No prior charge exists for this service — the spend IS the
    // revenue recognition moment: Dr 2304 / Cr service revenue.
    const revRole =
      tx.service_type === 'FB' ? 'REV_FB' : tx.service_type === 'LAUNDRY' ? 'REV_LAUNDRY' : tx.service_type === 'TOURS' ? 'REV_TOURS' : 'REV_OTHER';
    je = await postJournalEntry(db, {
      propertyId,
      entryDate: formatDateISO(),
      sourceModule: 'GUEST_CREDIT',
      sourceId: tx.id,
      referenceNumber: `GC-SPEND-${tx.id}`,
      description: `صرف من رصيد الضيف — ${svcLabel}`,
      createdBy: tx.created_by,
      approvedBy: approver.id,
      lines: [
        { accountId: creditAccId, debit: tx.amount, credit: 0, description: svcLabel, partyType: 'GUEST', partyId: tx.guest_id },
        { accountId: await getAccountIdByRole(db, propertyId, revRole), debit: 0, credit: tx.amount, description: svcLabel, partyType: 'GUEST', partyId: tx.guest_id }
      ]
    });
  }
  await db.prepare(
    `UPDATE guest_credit_transactions SET status = 'APPROVED', journal_entry_id = ?, approved_by = ?, approved_at = ? WHERE id = ?`
  ).run(je.id, approver.id, new Date().toISOString(), tx.id);
  await writeArabicAuditLog(db, {
    propertyId,
    userId: approver.id,
    username: approver.username,
    action: 'GUEST_CREDIT_SPEND_APPROVED',
    entityType: 'GUEST',
    entityId: tx.guest_id,
    entityLabel: '',
    messageAr: `تم اعتماد صرف ${tx.amount} ${tx.currency} من رصيد الضيف على ${svcLabel} — قيد داخلي فقط، لم تتحرك نقدية`,
    after: { transactionId: tx.id, amount: tx.amount, journalEntryId: je.id }
  });
  // A fully-paid buffet card closes itself (same rule as a cash
  // payment approval); the archive check reads the folio due, which
  // already subtracts this approved spend.
  if (tx.service_type === 'FB' && tx.booking_id) {
    await autoArchiveFbCard(db, propertyId, tx.booking_id, approver);
  }
  return { transactionId: tx.id, journalEntryId: je.id };
}

/**
 * Execute an approved refund (called ONLY from the approval executor).
 * Cash OUT of the chosen container: Dr 2304 / Cr container account.
 * applyContainerDelta refuses a negative portion (409), so a refund
 * can never overdraw the container.
 */
export async function executeRefundApproval(
  db: Db,
  propertyId: number,
  tx: GuestCreditTx,
  approver: AuthUser
): Promise<{ transactionId: number; journalEntryId: number }> {
  if (tx.status !== 'PENDING_APPROVAL') {
    throw new GuestCreditError('INVALID_CREDIT_STATE', 'طلب الاسترداد ليس في حالة انتظار الاعتماد', 409);
  }
  if (!tx.container_id) {
    throw new GuestCreditError('REFUND_CONTAINER_MISSING', 'طلب الاسترداد بلا حاوية نقدية', 409);
  }
  const bal = await getGuestCreditBalance(db, propertyId, tx.guest_id);
  // Same self-exclusion as the spend executor: `available` already
  // subtracts this transaction's own reservation.
  const availableExclSelf = roundMoney(bal.available + tx.amount);
  if (tx.amount > availableExclSelf + 0.005) {
    throw new GuestCreditError(
      'INSUFFICIENT_GUEST_CREDIT',
      `رصيد الضيف المتاح ${availableExclSelf} ${bal.currency} لا يكفي لاسترداد ${tx.amount} ${bal.currency}`,
      409
    );
  }
  const container = await getContainerOrThrow(db, propertyId, tx.container_id);
  const creditAccId = await getAccountIdByRole(db, propertyId, 'GUEST_CREDIT');
  const je = await postJournalEntry(db, {
    propertyId,
    entryDate: formatDateISO(),
    sourceModule: 'GUEST_CREDIT',
    sourceId: tx.id,
    referenceNumber: `GC-REFUND-${tx.id}`,
    description: `استرداد نقدي من رصيد الضيف — حاوية ${container.name_ar}`,
    createdBy: tx.created_by,
    approvedBy: approver.id,
    lines: [
      { accountId: creditAccId, debit: tx.amount, credit: 0, description: `استرداد رصيد ضيف`, partyType: 'GUEST', partyId: tx.guest_id },
      { accountId: container.account_id, debit: 0, credit: tx.amount, description: container.name_ar, partyType: 'GUEST', partyId: tx.guest_id }
    ]
  });
  // Cash leaves the FRONT_DESK portion of the container when the
  // container is linked to it (guest money lives at reception);
  // otherwise the container's primary portion.
  const fdBoxId = await getBoxIdByDepartment(db, propertyId, 'FRONT_DESK');
  const linkedToFd =
    fdBoxId !== null &&
    (await db.prepare('SELECT 1 AS ok FROM cash_box_containers WHERE container_id = ? AND cash_box_id = ?').get(container.id, fdBoxId) as
      | { ok: number }
      | undefined);
  await applyContainerDelta(db, propertyId, container, -tx.amount, {
    txType: 'WITHDRAWAL',
    boxTxType: 'PAYMENT',
    description: `استرداد رصيد ضيف ${tx.id}`,
    journalEntryId: je.id,
    boxId: linkedToFd ? fdBoxId : null,
    userId: approver.id,
    referenceType: 'GUEST_CREDIT_REFUND',
    referenceId: String(tx.id)
  });
  await db.prepare(
    `UPDATE guest_credit_transactions SET status = 'APPROVED', journal_entry_id = ?, approved_by = ?, approved_at = ? WHERE id = ?`
  ).run(je.id, approver.id, new Date().toISOString(), tx.id);
  await writeArabicAuditLog(db, {
    propertyId,
    userId: approver.id,
    username: approver.username,
    action: 'GUEST_CREDIT_REFUND_APPROVED',
    entityType: 'GUEST',
    entityId: tx.guest_id,
    entityLabel: '',
    messageAr: `تم اعتماد استرداد ${tx.amount} ${tx.currency} نقدًا من رصيد الضيف — خرج من حاوية ${container.name_ar}`,
    after: { transactionId: tx.id, amount: tx.amount, containerId: container.id, journalEntryId: je.id }
  });
  return { transactionId: tx.id, journalEntryId: je.id };
}

/** Rejection side effect: the transaction is REJECTED — its reservation releases automatically (computed balance). */
export async function markGuestCreditRejected(db: Db, txId: number, reason: string, userId: number): Promise<void> {
  await db.prepare(
    `UPDATE guest_credit_transactions
     SET status = 'REJECTED', rejection_reason = ?, approved_by = ?, approved_at = ?
     WHERE id = ? AND status = 'PENDING_APPROVAL'`
  ).run(reason, userId, new Date().toISOString(), txId);
}

/**
 * Create the PENDING top-up row for a direct top-up payment, at RECORD
 * time (not approval): the guest sees "شحن معلّق" and the amount is
 * reserved out of the spendable balance — it only becomes spendable
 * when the manager approves the payment (approvePendingTopUpForPayment).
 * Booking overpayments cannot be recorded this way: their amount is
 * only known at approval, so they are inserted APPROVED by
 * recordTopUpFromPayment instead.
 */
export async function createPendingTopUpTx(
  db: Db,
  params: {
    propertyId: number;
    guestId: number;
    amount: number;
    currency: string;
    paymentId: number;
    approvalRequestId: number;
    createdBy: number;
  }
): Promise<GuestCreditTx> {
  const ins = await db
    .prepare(
      `INSERT INTO guest_credit_transactions
         (property_id, guest_id, type, status, amount, currency, payment_id, approval_request_id, notes, created_by)
       VALUES (?, ?, 'TOP_UP', 'PENDING_APPROVAL', ?, ?, ?, ?, 'شحن رصيد مباشر — بانتظار الاعتماد', ?)`
    )
    .run(params.propertyId, params.guestId, roundMoney(params.amount), params.currency, params.paymentId, params.approvalRequestId, params.createdBy);
  return await getGuestCreditTxOrThrow(db, params.propertyId, Number(ins.lastInsertRowid));
}

/**
 * Flip a pending top-up to APPROVED (called ONLY from the approval
 * executor / gateway settlement). Returns the row, or null when no
 * pending row exists for the payment (caller falls back to inserting).
 */
export async function approvePendingTopUpForPayment(
  db: Db,
  propertyId: number,
  paymentId: number,
  journalEntryId: number,
  approverId: number
): Promise<GuestCreditTx | null> {
  const tx = await db
    .prepare(
      `SELECT * FROM guest_credit_transactions
       WHERE property_id = ? AND payment_id = ? AND type = 'TOP_UP' AND status = 'PENDING_APPROVAL' ORDER BY id LIMIT 1`
    )
    .get(propertyId, paymentId) as GuestCreditTx | undefined;
  if (!tx) return null;
  await db.prepare(
    `UPDATE guest_credit_transactions SET status = 'APPROVED', journal_entry_id = ?, approved_by = ?, approved_at = ? WHERE id = ?`
  ).run(journalEntryId, approverId, new Date().toISOString(), tx.id);
  return await getGuestCreditTxOrThrow(db, propertyId, tx.id);
}

/**
 * Record an approved top-up from money actually received (called ONLY
 * from the approval executor / gateway settlement): the excess of an
 * approved inbound payment over the booking due, or a whole direct
 * top-up payment. The cash leg was already posted by the payment
 * itself — this row is the liability side of the same money.
 */
export async function recordTopUpFromPayment(
  db: Db,
  params: {
    propertyId: number;
    guestId: number;
    bookingId?: number | null;
    amount: number;
    currency: string;
    paymentId: number;
    journalEntryId: number;
    recordedBy: number;
    approvedBy: number;
    approverUsername: string;
  }
): Promise<GuestCreditTx | null> {
  const amount = roundMoney(Number(params.amount || 0));
  if (!(amount > 0)) return null;
  const ins = await db
    .prepare(
      `INSERT INTO guest_credit_transactions
         (property_id, guest_id, booking_id, type, status, amount, currency, payment_id, journal_entry_id, notes, created_by, approved_by, approved_at)
       VALUES (?, ?, ?, 'TOP_UP', 'APPROVED', ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      params.propertyId,
      params.guestId,
      params.bookingId ?? null,
      amount,
      params.currency,
      params.paymentId,
      params.journalEntryId,
      'زيادة مدفوعة تحوّلت لرصيد الضيف',
      params.recordedBy,
      params.approvedBy,
      new Date().toISOString()
    );
  const tx = await getGuestCreditTxOrThrow(db, params.propertyId, Number(ins.lastInsertRowid));
  await writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.approvedBy,
    username: params.approverUsername,
    action: 'GUEST_CREDIT_TOP_UP',
    entityType: 'GUEST',
    entityId: params.guestId,
    entityLabel: '',
    messageAr: `زيادة ${amount} ${params.currency} تحوّلت لرصيد الضيف (التزام على الفندق — حساب 2304)، وليست إيرادًا`,
    after: { transactionId: tx.id, amount, paymentId: params.paymentId, journalEntryId: params.journalEntryId }
  });
  return tx;
}
