import { Router } from 'express';
import type { Response } from 'express';
import { getDb, isPostgres, withTransaction } from '../db/database.ts';
import type { Db } from '../db/database.ts';
import { addDaysISO, currencyDecimals, formatDateISO, parseStrictMoney, parseStrictRate, roundMoney, roundMoneyDecimals } from '../utils/crypto.ts';
import { uploadKeyBelongsToOtherProperty } from '../utils/uploadMagic.ts';
import { clampPaginationInt, pageParams } from '../utils/pagination.ts';
import { escapeLike } from '../../src/lib/guestSearch.ts';
import { type AuthedRequest, requireAuth, requirePermission, runIdempotent, tryIdempotentReplay, writeArabicAuditLog, writeAuditLog } from '../middleware/auth.ts';

// CONV-MONEY: runIdempotent's callback becomes async when auth.ts converts
// (CONV-PEOPLE); until then the sync implementation cannot await it. This
// alias types the call in its final async form so call sites need no change
// at integration — only this alias is deleted then.

import {
  AccountingError,
  assertCashBoxBaseCurrency,
  checkJournalIntegrity,
  closeFiscalPeriod,
  ensureCurrentFiscalYears,
  getAccountIdByRole,
  getArAging,
  getCashDrift,
  getClosePreview,
  getDepartmentPnL,
  getFinancialStatements,
  getMonthlyPnL,
  getTrialBalance,
  nextSequenceNumber,
  postJournalEntry,
  reopenFiscalPeriod,
  reverseJournalEntry
} from '../services/accountingService.ts';
import { createApprovalRequest, decideApprovalRequest } from '../services/approvalService.ts';
import { assertBusinessDayOpen, assertDayOpen, businessToday, requireBusinessDayOpen } from '../services/dayLockService.ts';
import { todayInPropertyTimezone } from '../services/collectionService.ts';
import {
  APPROVAL_DIRECTION_SQL,
  APPROVAL_SOURCE_SQL,
  correctPaymentMethod,
  displayKeyFor,
  getApprovalDetail,
  isManagerRole,
  reverseApproval,
  translateMethodFilter
} from '../services/approvalDetailService.ts';
import { autoArchiveFbCard } from '../services/fbAutoArchive.ts';
import { assertMethodContainerLink, ensurePaymentMethods, linkContainerByKind, linkDefaultContainers, listPaymentMethods, resolvePaymentContainer, METHOD_CONTAINER_KINDS } from '../services/paymentMethodService.ts';
import { computeNewOverpaymentBase, getBookingFinancialSummary } from '../services/reservationService.ts';
import { createPendingTopUpTx, recordTopUpFromPayment, approvePendingTopUpForPayment } from '../services/guestCreditService.ts';
import {
  applyContainerDelta,
  assertContainerCurrency,
  containerLiveBalance,
  getBoxIdByDepartment,
  getContainerOrThrow,
  getContainerPortions,
  getDefaultContainerForBox,
  getPortionBalance,
  resolveCashTarget,
  resolvePortionBoxId,
  type ContainerPortion,
  type ContainerRow
} from '../services/cashContainerService.ts';
import { ALL_CURRENCIES, getEnabledPaymentMethods } from '../services/settingsService.ts';
import { amountInWordsArabic, buildEtaDocument, computeInvoiceTotals, ETA_DISCLAIMER_AR, etaReadinessWarnings, roundPiastre } from '../services/eInvoiceService.ts';
import { randomUUID } from 'node:crypto';
import { getOwnerOverview } from '../services/ownerTasksService.ts';
import {
  convertAmount,
  convertAmountToCurrency,
  fetchLiveRate,
  getActiveCurrencies,
  getBaseCurrency,
  getExchangeRate,
  getFxStaleHours,
  getStoredRate,
  getStoredRateDetail,
  rateAgeHours,
  storeManualRate,
  storedRateOrNull
} from '../services/fxService.ts';
import { containerMovementBase, resolvePaymentFx, strictPaymentId, type ResolvedFx } from '../services/paymentFxService.ts';
import { broadcastEvent } from '../ws.ts';
import {
  activityOf,
  isKnownActivity,
  isPendingAgeBucket,
  isTransactionStatus,
  MAPPED_SOURCE_MODULES,
  sourceModulesForActivity
} from '../services/transactionsCenterService.ts';

export const financeRouter = Router();
// FX resolution lives in paymentFxService (shared with buffet/laundry
// POS flows); re-exported here for the existing importers.
export { resolvePaymentFx, strictPaymentId, type ResolvedFx };

export type CreatePaymentInput = {
  propertyId: number;
  user: AuthedRequest['user'] & { id: number; username: string };
  body: Record<string, unknown>;
  fx: ResolvedFx;
  /** Server-derived collecting department (QA29) — never client body. */
  department?: string;
};

/**
 * Create one payment row (PENDING_APPROVAL) + its approval request.
 * Shared by POST /payments and POST /payments/split. The caller must
 * already have resolved FX (resolvePaymentFx) and run inside a
 * transaction / runIdempotent — this helper does no FX fetching and no
 * transaction of its own.
 */
export async function createPaymentRecord(db: Db, input: CreatePaymentInput) {
  const { propertyId: pid, user, body: b, fx } = input;
  const bookingId = strictPaymentId(b.bookingId, 'رقم الحجز');
  const stayId = strictPaymentId(b.stayId, 'رقم الإقامة');
  const guestId = strictPaymentId(b.guestId, 'رقم النزيل');
  const supplierId = strictPaymentId(b.supplierId, 'رقم المورد');
  const invoiceId = strictPaymentId(b.invoiceId, 'رقم الفاتورة');
  const posOrderId = strictPaymentId(b.posOrderId, 'رقم طلب البوفيه');
  const expenseAccountId = strictPaymentId(b.expenseAccountId, 'حساب المصروف');
  // Night-audit lock (migration 071): a payment recorded today may
  // not land in a closed day. Corrections to closed days go through
  // reversal only, or the manager reopens the day with a reason.
  await assertDayOpen(db, pid, await todayInPropertyTimezone(db, pid));
  const amount = fx.accountingAmount;
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000 || !Number.isFinite(fx.bookingAmount)) {
    throw new AccountingError('INVALID_AMOUNT', 'قيمة الدفعة بعد التحويل غير منطقية — راجع المبلغ وسعر الصرف');
  }
  // NOTE: the customer change (tendered above the due, e.g. 200 on a
  // 190 bill = 10) is NEVER stored: it is a momentary hint for the
  // cashier inside the payment window only (and on the printed
  // receipt, built from in-memory data). The caller caps the collected
  // amount at the due — no change column, no audit line, no payload
  // field. Migration 020 dropped the change_amount column 019 added.
  const direction = String(b.direction || 'INBOUND');
  if (!['INBOUND', 'OUTBOUND', 'REFUND'].includes(direction)) {
    throw new AccountingError('INVALID_DIRECTION', 'اتجاه الدفعة غير صحيح');
  }
  // The user picks a CONTAINER, never a cash box: the box is derived
  // from the container (primary_box_id) — except booking payments,
  // which are front-desk events and always land in the reception
  // (FD) box's portion of the container (migration 023). An explicit
  // client cashBoxId still wins. Old callers that still send
  // cashBoxId keep working — the box's default (mirror) container is
  // resolved for them.
  // QA29: an inbound collection with no explicit box lands in the
  // front-desk portion (bank/InstaPay containers' primary box is the
  // main treasury aggregate — collecting into its portion directly
  // bypassed the department safes). Internal callers (buffet) pass
  // their own box explicitly.
  const target = await resolveCashTarget(db, pid, { containerId: b.containerId, cashBoxId: b.cashBoxId ?? (direction === 'INBOUND' ? await getBoxIdByDepartment(db, pid, 'FRONT_DESK') : undefined) });
  if (!target) throw new AccountingError('CASH_BOX_NOT_FOUND', 'اختر الحاوية التي سيُودع فيها المبلغ', 404);
  const container = target.container;
  const cb = target.box;
  const cashBoxId = cb.id;
  // Cross-currency cashbox payments are refused at RECORD time (the
  // approval step already refuses them, but a pending payment in the
  // wrong box still pollutes pending totals and the booking's due).
  // Same rule as cashbox transfers: the container must be in the base
  // currency (payment converted to base) or in the payment currency
  // itself — never a third currency, and never 1:1 across currencies.
  if (container) {
    await assertContainerCurrency(db, pid, container, fx.currency);
  } else {
    const baseCurrency = await getBaseCurrency(db, pid);
    const boxCurrency = String(cb.currency || baseCurrency).toUpperCase();
    const payCurrency = String(fx.currency || baseCurrency).toUpperCase();
    if (boxCurrency !== baseCurrency.toUpperCase() && boxCurrency !== payCurrency) {
      throw new AccountingError(
        'CURRENCY_MISMATCH',
        `لا يمكن تسجيل دفعة بعملة ${payCurrency} على خزينة ${cb.name_ar} (${cb.currency}) — اختر خزينة بنفس عملة الدفعة أو بالعملة الأساسية (${baseCurrency})`,
        409
      );
    }
  }
  // QA29 roles (098 rule): physical CASH in a currency with no linked
  // container in that currency must refuse — SAR notes cannot land
  // converted in the base till. Bank/card settlement into a base
  // container stays allowed (assertContainerCurrency above); cash is
  // notes in hand, so the container currency must match exactly.
  if (String(b.paymentMethod || 'CASH').toUpperCase() === 'CASH' && container
    && String(container.currency || '').toUpperCase() !== String(fx.currency || '').toUpperCase()) {
    throw new AccountingError(
      'CASH_CURRENCY_NO_CONTAINER',
      `مفيش حاوية نقدية بعملة ${String(fx.currency || '').toUpperCase()} — النقدي لازم يدخل حاوية بنفس العملة، والمدير ينشئ الحاوية صراحة لو عايز يقبل العملة دي`,
      409
    );
  }
  // Payment method must be enabled in Settings (hotel policy) — a
  // disabled method can never be recorded, even by a direct API call.
  const method = String(b.paymentMethod || 'CASH');
  const enabledMethods = await getEnabledPaymentMethods(db, pid);
  if (!enabledMethods.includes(method)) {
    throw new AccountingError('PAYMENT_METHOD_DISABLED', `طريقة الدفع ${method} غير مفعلة في إعدادات الفندق`, 400);
  }
  // 098: container must be explicitly linked to the method; no cheque
  // unless a manager created it. QA29: the department is derived
  // server-side (internal caller, else front desk) — a client-sent
  // department/paymentMethodCode used to spoof the link check and
  // land front-desk cash in the laundry container or the bank.
  await assertMethodContainerLink(db, pid, {
    storedMethod: method,
    containerId: container?.id ?? null,
    department: input.department || 'FRONT_DESK',
    currency: fx.currency
  });
  // QA29: CB-MAIN is the aggregate of the linked safes, never a
  // collection portion reception picks — inbound money lands in the
  // collecting department's own portion and the aggregate reflects it.
  if (direction === 'INBOUND' && String(cb.code || '').toUpperCase() === 'CB-MAIN') {
    throw new AccountingError(
      'MAIN_TREASURY_AGGREGATE',
      'الخزنة الرئيسية تجميع للخزن المرتبطة وليست حاوية تحصيل — سجّل التحصيل في خزنة القسم (استقبال/بوفيه/رحلات) وستظهر في الرئيسية تلقائيًا',
      409
    );
  }

  // Shifts (D6) — fraud controls, enforced here so EVERY entry point
  // is covered (booking modal, split, group pay, buffet per-order /
  // card / staff / credit pay): electronic payments need a
  // transaction reference AND a proof photo (WhatsApp screenshot,
  // pasted in the payment form); cash needs neither; a card is owned
  // by the gateway flow. INBOUND only — a refund/outbound payment is
  // the hotel's own money going out, its proof is the hotel's own
  // transfer, not a guest screenshot. Refusals create no payment
  // row, no approval request, nothing.
  if (uploadKeyBelongsToOtherProperty(String(b.proofPhotoPath || '').trim(), pid)) {
    throw new AccountingError('PROOF_OTHER_PROPERTY', 'صورة إثبات التحويل المرفقة تخص فندقًا آخر — ارفع إثبات هذه الدفعة من جديد', 400);
  }
  if (direction === 'INBOUND') {
    const gatewayReference = String(b.gatewayReference || '').trim();
    const proofPhotoPath = String(b.proofPhotoPath || '').trim();
    if (['WALLET', 'BANK_TRANSFER', 'CHEQUE'].includes(method) && !gatewayReference) {
      throw new AccountingError(
        'REFERENCE_REQUIRED',
        method === 'CHEQUE'
          ? 'رقم الشيك مطلوب — أدخل رقم الشيك قبل تسجيل الدفعة'
          : 'رقم مرجع التحويل مطلوب — أدخله من شاشة التحويل (إنستا باي / المحفظة / البنك) قبل تسجيل الدفعة',
        400
      );
    }
    if (['WALLET', 'BANK_TRANSFER'].includes(method) && !proofPhotoPath) {
      throw new AccountingError(
        'PROOF_PHOTO_REQUIRED',
        'صورة إثبات التحويل مطلوبة — الصق لقطة الواتساب (Ctrl+V) في نموذج الدفع قبل التسجيل',
        400
      );
    }
  }

  // QA28 concurrency storm: lock the booking row (Postgres) before
  // the cancelled/channel status checks below, so a collection
  // racing a cancellation serializes with it (cancelStay locks the
  // same row) instead of both reading pre-cancel state and the
  // payment landing on a cancelled booking above its fee.
  if (bookingId && isPostgres()) {
    await db.prepare('SELECT id FROM bookings WHERE id = ? AND property_id = ? FOR UPDATE').get(bookingId, pid);
  }
  const bookingRow = bookingId
    ? (await db.prepare('SELECT booking_number, channel_id, collection_mode, status FROM bookings WHERE id = ? AND property_id = ?').get(bookingId, pid) as
        | { booking_number: string; channel_id: number | null; collection_mode: string; status: string }
        | undefined)
    : undefined;
  if (bookingId && !bookingRow) throw new AccountingError('BOOKING_NOT_FOUND', 'الحجز غير موجود', 404);

  // Cross-property linkage (QA 2026-12-26): guest/supplier/invoice
  // ids were inserted unchecked — an offline op carrying another
  // hotel's ids linked this property's money to that hotel's guest.
  for (const [table, id, label] of [
    ['guests', guestId, 'النزيل'], ['suppliers', supplierId, 'المورد'], ['invoices', invoiceId, 'الفاتورة']
  ] as const) {
    if (id) {
      const row = await db.prepare(`SELECT id FROM ${table} WHERE id = ? AND property_id = ?`).get(id, pid);
      if (!row) throw new AccountingError('NOT_FOUND', `${label} غير موجود في هذا الفندق — حدّث الصفحة واختر من جديد`, 404);
    }
  }
  if (stayId && !bookingId) {
    const st = await db.prepare('SELECT id FROM stays WHERE id = ? AND property_id = ?').get(stayId, pid);
    if (!st) throw new AccountingError('STAY_NOT_FOUND', 'الإقامة غير موجودة في هذا الفندق — حدّث الصفحة واختر من جديد', 404);
  }

  // Cancelled / no-show booking (QA 2026-12-26): an offline payment
  // queued before the cancellation used to land silently at sync
  // and become guest credit, reception never told. Collection is
  // still legal up to what is actually owed (cancellation fee);
  // anything above is a visible 409 conflict for a human.
  if (direction === 'INBOUND' && bookingId && !posOrderId
    && (bookingRow?.status === 'CANCELLED' || bookingRow?.status === 'NO_SHOW')) {
    const fin = await getBookingFinancialSummary(db, bookingId);
    if (fx.bookingAmount > fin.guestDue + 0.01) {
      throw new AccountingError(
        'BOOKING_CANCELLED',
        fin.guestDue > 0.01
          ? `هذا الحجز ملغي — المستحق عليه فقط ${fin.guestDue} ${fin.currency} (رسوم إلغاء)، والدفعة ${fx.bookingAmount} أكبر من المستحق. لم تُسجَّل الدفعة؛ راجع الحجز قبل التحصيل`
          : 'هذا الحجز ملغي ولا مستحق عليه — لم تُسجَّل الدفعة حتى لا تتحول لرصيد بالخطأ. راجع الحجز، ولو الفلوس اتاخدت فعلًا سجّلها بالطريقة الصحيحة بمعرفة المدير',
        409
      );
    }
  }

  // Channel double-collect guard (Batch A critical guards): on a
  // CHANNEL_COLLECTED booking the channel is the payer for the room —
  // the guest owes 0 for those nights, so a guest payment may only
  // cover what the guest actually owes on top (direct extension nights
  // + posted services), i.e. guestDue. Anything above that would
  // collect the room twice (once from the channel, once from the
  // guest) and is refused in Arabic before any row is written.
  // Per-order buffet payments (posOrderId) are capped by their own
  // order remaining in operationsRoutes and are not room collection.
  if (direction === 'INBOUND' && bookingId && stayId && !posOrderId) {
    const st = await db.prepare('SELECT collection_mode, extension_of_stay_id FROM stays WHERE id=? AND booking_id=? AND property_id=?').get(stayId, bookingId, pid) as {collection_mode:string;extension_of_stay_id:number|null}|undefined;
    if (!st) throw new AccountingError('STAY_MISMATCH', 'الإقامة المختارة لا تخص هذا الحجز', 409);
    if (st.collection_mode === 'CHANNEL_COLLECTED' && !st.extension_of_stay_id) {
      const fin0 = await getBookingFinancialSummary(db, bookingId);
      if (fx.bookingAmount > fin0.guestDue + 0.01) throw new AccountingError('CHANNEL_COLLECTED_DOUBLE_COLLECT', 'هذه الإقامة مدفوعة من القناة — لا تُحصّل قيمة الغرفة من النزيل مرة أخرى؛ التمديد المباشر والخدمات فقط', 409);
    }
  }
  if (direction === 'INBOUND' && bookingId && (bookingRow?.channel_id || bookingRow?.collection_mode === 'CHANNEL_COLLECTED') && !posOrderId) {
    const channelStay = await db
      .prepare(
        `SELECT id FROM stays
         WHERE booking_id = ? AND property_id = ? AND collection_mode = 'CHANNEL_COLLECTED'
           AND extension_of_stay_id IS NULL AND status NOT IN ('CANCELLED','NO_SHOW')
         LIMIT 1`
      )
      .get(bookingId, pid);
    if (channelStay) {
      const fin = await getBookingFinancialSummary(db, bookingId);
      if (fx.bookingAmount > fin.guestDue + 0.01) {
        throw new AccountingError(
          'CHANNEL_COLLECTED_DOUBLE_COLLECT',
          fin.guestDue > 0.01
            ? `هذا الحجز مدفوع من القناة (التحصيل من القناة) — لا تُحصّل قيمة الغرفة من النزيل مرة أخرى. المبلغ المستحق على النزيل فقط ${fin.guestDue} ${fin.currency} (ليالي التمديد المباشر والخدمات) — سجّل دفعة لا تتجاوزه`
            : 'هذا الحجز مدفوع من القناة (التحصيل من القناة) — النزيل لا يدين بشيء عن الغرفة، ولا يمكن تسجيل دفعة منه حتى لا تُحصّل القيمة مرتين. ليالي التمديد المباشر وحدها تُحصّل من النزيل',
          409
        );
      }
    }
  }

  // QA29: a booking refund may never exceed what was actually
  // collected (approved inbound) minus refunds already approved or
  // pending — a refund on a booking with zero collected used to
  // record freely and, once approved, invent guest-AR money out.
  // Per-order buffet refunds keep their own stricter cap below.
  if (direction === 'REFUND' && bookingId && !posOrderId) {
    const sums = await db.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'INBOUND' THEN amount ELSE 0 END), 0) AS collected,
         COALESCE(SUM(CASE WHEN status IN ('APPROVED', 'PENDING_APPROVAL') AND direction = 'REFUND' THEN amount ELSE 0 END), 0) AS refunded
       FROM payments WHERE booking_id = ? AND property_id = ?`
    ).get(bookingId, pid) as { collected: number; refunded: number };
    const refundable = roundMoney(Number(sums.collected || 0) - Number(sums.refunded || 0));
    if (amount > refundable + 0.005) {
      throw new AccountingError(
        'REFUND_EXCEEDS_COLLECTED',
        `مبلغ الاسترداد ${amount} أكبر من القابل للاسترداد على هذا الحجز (${Math.max(refundable, 0)}) — لا يُسترد أكثر مما تم تحصيله فعلًا`,
        409
      );
    }
  }
  if (posOrderId && bookingId) {
    const po = await db.prepare('SELECT booking_id FROM pos_orders WHERE id=? AND property_id=?').get(posOrderId, pid) as {booking_id:number|null}|undefined;
    if (!po || Number(po.booking_id||0) !== Number(bookingId)) throw new AccountingError('ORDER_BOOKING_MISMATCH', 'طلب البوفيه المختار لا يخص هذا الحجز', 409);
  }
  // Buffet order cap INSIDE the recording transaction (QA
  // 2026-12-25): the fb pay/refund/card routes check the remaining
  // BEFORE runIdempotent opens its transaction, so on Postgres two
  // concurrent full payments/refunds of one order both pass the
  // pre-check and both record. This is the authoritative re-check,
  // at the one place every per-order payment is created: approved +
  // pending inbound and credit spends reduce what may still be
  // collected; approved + pending refunds reduce what may still be
  // returned (PAID_DIRECT walk-ins collected the order total).
  if (posOrderId && (direction === 'INBOUND' || direction === 'REFUND')) {
    const po = await db.prepare(
      'SELECT order_number, total_amount, payment_status FROM pos_orders WHERE id = ? AND property_id = ?'
    ).get(posOrderId, pid) as { order_number: string; total_amount: number; payment_status: string } | undefined;
    if (!po) throw new AccountingError('ORDER_NOT_FOUND', 'طلب البوفيه غير موجود — حدّث الصفحة وحاول تاني', 404);
    const sums = await db.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'INBOUND' THEN amount ELSE 0 END), 0) AS approved_in,
         COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND direction = 'INBOUND' THEN amount ELSE 0 END), 0) AS pending_in,
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'REFUND' THEN amount ELSE 0 END), 0) AS approved_ref,
         COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND direction = 'REFUND' THEN amount ELSE 0 END), 0) AS pending_ref
       FROM payments WHERE pos_order_id = ? AND property_id = ?`
    ).get(posOrderId, pid) as { approved_in: number; pending_in: number; approved_ref: number; pending_ref: number };
    if (direction === 'INBOUND') {
      const creditSpend = await db.prepare(
        `SELECT COALESCE(SUM(amount), 0) AS t FROM guest_credit_transactions
         WHERE service_type = 'FB' AND service_order_id = ? AND property_id = ? AND type = 'SPEND'
           AND status IN ('PENDING_APPROVAL', 'APPROVED')`
      ).get(posOrderId, pid) as { t: number };
      const remaining = roundMoney(Number(po.total_amount || 0)
        - (Number(sums.approved_in || 0) - Number(sums.approved_ref || 0))
        - Number(sums.pending_in || 0) - Number(creditSpend.t || 0));
      if (amount > remaining + 0.005) {
        throw new AccountingError(
          'PAYMENT_EXCEEDS_REMAINING',
          `المبلغ ${amount} أكبر من المتبقي على الطلب ${po.order_number} (${remaining}) — لا يمكن تحصيل أكثر من المتبقي`,
          409
        );
      }
    } else {
      const collected = po.payment_status === 'PAID_DIRECT' ? Number(po.total_amount || 0) : Number(sums.approved_in || 0);
      const refundable = roundMoney(collected - Number(sums.approved_ref || 0) - Number(sums.pending_ref || 0));
      if (amount > refundable + 0.005) {
        throw new AccountingError(
          'REFUND_EXCEEDS_COLLECTED',
          `المبلغ ${amount} أكبر من المبلغ القابل للاسترداد على الطلب ${po.order_number} (${refundable}) — لا يمكن استرداد أكثر مما تم تحصيله`,
          409
        );
      }
    }
  }
  const paymentNumber = await nextSequenceNumber(db, 'payments', 'payment_number', 'PAY', pid);
  const opType =
    direction === 'REFUND' ? 'REFUND' : direction === 'OUTBOUND' ? 'EXPENSE_PAYMENT' : 'PAYMENT_RECEIPT';

  const notes = String(b.notes || '');
  const proofPhotoPath = String(b.proofPhotoPath || '').trim();
  const ins = await db
    .prepare(
      `INSERT INTO payments (
        property_id, payment_number, direction, booking_id, stay_id, guest_id, supplier_id, invoice_id,
        cash_box_id, container_id, payment_method, amount, currency, original_amount, exchange_rate,
        exchange_rate_source, exchange_rate_at, exchange_rate_stale, manual_rate_override,
        amount_booking_currency, booking_currency, proof_photo_path,
        status, gateway_status, gateway_reference, notes, recorded_by, pos_order_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, ?, ?, ?, ?)`
    )
    .run(
      pid,
      paymentNumber,
      direction,
      bookingId,
      stayId,
      guestId,
      supplierId,
      invoiceId,
      cashBoxId,
      container ? container.id : null,
      String(b.paymentMethod || 'CASH'),
      amount,
      fx.currency,
      fx.originalAmount,
      fx.exchangeRate,
      fx.exchangeRateSource,
      // '' is not a timestamptz: base-currency payments carry no FX
      // timestamp and Postgres rejects '' (22007) — every EGP
      // payment 500'd on PG (track E stress 2026-12-23). NULL it.
      fx.exchangeRateAt || null,
      fx.exchangeRateStale,
      fx.manualRateOverride,
      fx.bookingAmount,
      fx.bookingCurrency,
      proofPhotoPath || null,
      String(b.paymentMethod || 'CASH') === 'CARD' ? 'PENDING_GATEWAY' : 'NOT_APPLICABLE',
      String(b.gatewayReference || ''),
      notes,
      user.id,
      posOrderId
    );

  const paymentId = Number(ins.lastInsertRowid);
  // Guest credit top-up (migration 041): a payment flagged as a direct
  // top-up carries no booking — its whole amount becomes the guest's
  // credit (2304) when approved, never guest AR. The flag travels in
  // the approval payload; the executor reads it.
  const isCreditTopUp = b.creditTopUp === true && !bookingId;
  const approval = await createApprovalRequest(db, {
    propertyId: pid,
    operationType: opType,
    entityType: 'PAYMENT',
    entityId: paymentId,
    bookingId,
    guestId,
    supplierId,
    cashBoxId,
    paymentMethod: String(b.paymentMethod || 'CASH'),
    amount,
    currency: await getBaseCurrency(db, pid),
    reason: notes || `${opType} ${paymentNumber}`,
    payload: {
      paymentId,
      direction,
      containerId: container ? container.id : null,
      expenseAccountId,
      requireGatewayForCard: Boolean(
        (await db.prepare('SELECT require_gateway_settlement_for_card FROM properties WHERE id = ?')
          .get(pid) as { require_gateway_settlement_for_card: number | boolean } | undefined)
          ?.require_gateway_settlement_for_card
      ),
      ...(isCreditTopUp ? { creditTopUp: true } : {})
    },
    requestedBy: user.id
  });

  await db.prepare('UPDATE payments SET approval_request_id = ? WHERE id = ?').run(approval.id, paymentId);

  // Guest credit (migration 041): a direct top-up payment also opens
  // a PENDING top-up row at record time, so the guest sees "شحن
  // معلّق" and the amount is never spendable before approval.
  if (isCreditTopUp && guestId) {
    await createPendingTopUpTx(db, {
      propertyId: pid,
      guestId,
      amount,
      currency: await getBaseCurrency(db, pid),
      paymentId,
      approvalRequestId: approval.id,
      createdBy: user.id
    });
  }

  const base = await getBaseCurrency(db, pid);
  await writeArabicAuditLog(db, {
    propertyId: pid,
    userId: user.id,
    username: user.username,
    action: 'PAYMENT_RECORDED_PENDING',
    entityType: 'PAYMENT',
    entityId: paymentId,
    entityLabel: paymentNumber,
    messageAr: `تم تسجيل دفعة بقيمة ${fx.originalAmount} ${fx.currency} بسعر صرف ${fx.exchangeRate} (${amount} ${base} = ${fx.bookingAmount} ${fx.bookingCurrency}) للحجز ${bookingRow?.booking_number || '—'}${container ? ` — إلى حاوية ${container.name_ar}` : ''} — بانتظار الاعتماد`,
    after: { paymentNumber, amount, originalAmount: fx.originalAmount, currency: fx.currency, exchangeRate: fx.exchangeRate, status: 'PENDING_APPROVAL', approvalId: approval.id }
  });

  broadcastEvent(pid, 'PAYMENT_PENDING', { paymentId, bookingId });
  const financials = bookingId ? await getBookingFinancialSummary(db, bookingId) : null;
  return {
    paymentId,
    paymentNumber,
    status: 'PENDING_APPROVAL',
    approvalRequestId: approval.id,
    approvalRequestNumber: approval.requestNumber,
    containerId: container ? container.id : null,
    cashBoxId,
    accountingAmount: amount,
    originalAmount: fx.originalAmount,
    currency: fx.currency,
    bookingAmount: fx.bookingAmount,
    bookingCurrency: fx.bookingCurrency,
    exchangeRate: fx.exchangeRate,
    exchangeRateSource: fx.exchangeRateSource,
    exchangeRateStale: fx.exchangeRateStale,
    proofPhotoPath: proofPhotoPath || null,
    dueAfter: financials ? financials.guestDue : null,
    overpayment: financials ? financials.overpayment : null,
    // Direct top-up (migration 041): the whole payment becomes the
    // guest's credit once approved — a pending top-up is visible but
    // never spendable until the manager approves it.
    creditTopUp: isCreditTopUp,
    creditTopUpPending: isCreditTopUp ? amount : 0
  };
}

// ===== PAYMENTS (PENDING APPROVAL BY DEFAULT) =====
financeRouter.get('/payments', requireAuth, requirePermission('payments.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const status = req.query.status ? String(req.query.status) : '';
  // QA28 roles: payments.view alone listed every colleague's payments.
  // Own-recorded only unless accounting / cash operation / approvals /
  // owner reports (the roles whose job is the whole ledger).
  const perms = req.user!.permissions || [];
  const canAllPayments = ['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(req.user!.roleCode)
    || perms.some((p) => ['accounting.view', 'cash.operate', 'approvals.decide', 'owner_reports.view'].includes(p));
  const ownSql = canAllPayments ? '' : ' AND p.recorded_by = ?';
  const ownParams = canAllPayments ? [] : [req.user!.id];
  const rows = await db
    .prepare(
      `SELECT p.*, g.full_name_ar AS guest_name_ar, g.full_name AS guest_name_en,
              bk.booking_number, cb.name_ar AS cash_box_name_ar, cb.name_en AS cash_box_name_en,
              cc.name_ar AS container_name_ar, cc.code AS container_code,
              u1.full_name AS recorded_by_name, u2.full_name AS approved_by_name
       FROM payments p
       LEFT JOIN guests g ON g.id = p.guest_id
       LEFT JOIN bookings bk ON bk.id = p.booking_id
       JOIN cash_boxes cb ON cb.id = p.cash_box_id
       LEFT JOIN cash_containers cc ON cc.id = p.container_id
       JOIN users u1 ON u1.id = p.recorded_by
       LEFT JOIN users u2 ON u2.id = p.approved_by
       WHERE p.property_id = ? AND (? = '' OR p.status = ?)${ownSql}
       ORDER BY p.created_at DESC LIMIT 150`
    )
    .all(pid, status, status, ...ownParams);
  res.json({ payments: rows });
});

financeRouter.post('/payments', requireAuth, requirePermission('payments.record'), async (req: AuthedRequest, res) => {
  // Replay before FX validation: an already-recorded payment must
  // answer from its stored response even if the rate went stale
  // while the op sat in the offline queue (QA 2026-12-26).
  if (await tryIdempotentReplay(req, res)) return;
  const db = getDb();
  const b = req.body || {};
  // FX is resolved BEFORE the idempotent transaction: the live fetch is
  // async and runIdempotent's callback is synchronous.
  const fx = await resolvePaymentFx(db, req.user!.propertyId, req.user!, {
    currency: b.currency,
    originalAmount: b.originalAmount,
    amount: b.amount,
    exchangeRate: b.exchangeRate,
    staleRateConfirmed: Boolean(b.staleRateConfirmed),
    bookingId: b.bookingId
  });
  await runIdempotent(req, res, async (txDb) => {
    const out = await createPaymentRecord(txDb, { propertyId: req.user!.propertyId, user: req.user!, body: b, fx });
    return { statusCode: 201, body: out };
  });
});

// Split payment: one booking paid in several currencies / methods at once.
// Every part is validated (FX included) before anything is written, then
// all parts are created inside one transaction. One Idempotency-Key
// covers the whole split (runIdempotent wraps the route).
financeRouter.post('/payments/split', requireAuth, requirePermission('payments.record'), async (req: AuthedRequest, res) => {
  if (await tryIdempotentReplay(req, res)) return;
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  const parts = Array.isArray(b.parts) ? b.parts : [];
  if (parts.length === 0) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'قائمة أجزاء الدفعة فارغة — أضف جزءًا واحدًا على الأقل' });
    return;
  }
  if (!strictPaymentId(b.bookingId, 'رقم الحجز')) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'الحجز مطلوب للدفع المقسّم — اختر الحجز أولًا' });
    return;
  }
  const staleRateConfirmed = Boolean(b.staleRateConfirmed);
  // Validate + resolve FX for ALL parts first — no partial writes.
  const resolved: Array<{ part: Record<string, unknown>; fx: ResolvedFx }> = [];
  for (const part of parts) {
    const fx = await resolvePaymentFx(db, pid, req.user!, {
      currency: part.currency,
      originalAmount: part.originalAmount,
      amount: part.amount,
      exchangeRate: part.exchangeRate,
      staleRateConfirmed,
      bookingId: b.bookingId
    });
    const partTarget = await resolveCashTarget(db, pid, { containerId: part.containerId, cashBoxId: part.cashBoxId });
    if (!partTarget) throw new AccountingError('CASH_BOX_NOT_FOUND', 'اختر الحاوية التي سيُودع فيها المبلغ', 404);
    resolved.push({ part, fx });
  }
  await runIdempotent(req, res, async (txDb) => {
    // Sequential, never parallel: each part must see the previous
    // part's pending amount reducing the guest due (channel
    // double-collect guard reads guestDue per part).
    const payments: Array<Awaited<ReturnType<typeof createPaymentRecord>>> = [];
    for (const { part, fx } of resolved) {
      const notes = [String(part.notes || '')];
      if (part.paymentDate) notes.push(`تاريخ الدفع: ${String(part.paymentDate)}`);
      payments.push(await createPaymentRecord(txDb, {
        propertyId: pid,
        user: req.user!,
        body: {
          ...b,
          bookingId: b.bookingId,
          stayId: b.stayId ?? part.stayId,
          guestId: b.guestId ?? part.guestId,
          containerId: part.containerId,
          cashBoxId: part.cashBoxId,
          paymentMethod: part.paymentMethod,
          gatewayReference: part.reference || '',
          proofPhotoPath: part.proofPhotoPath || '',
          notes: notes.filter(Boolean).join(' — ')
        },
        fx
      }));
    }
    const totalAccounting = roundMoney(payments.reduce((s, p) => s + p.accountingAmount, 0));
    const financials = await getBookingFinancialSummary(db, Number(b.bookingId));
    return {
      statusCode: 201,
      body: { payments, totalAccounting, dueAfter: financials.guestDue, overpayment: financials.overpayment }
    };
  });
});

// ===== FX RATES =====
financeRouter.get('/fx/rates', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const base = await getBaseCurrency(db, pid);
  const from = String(req.query.from || 'USD').toUpperCase();
  const to = String(req.query.to || base).toUpperCase();
  const fx = await getExchangeRate(db, pid, from, to);
  res.json({
    from,
    to,
    rate: fx.rate,
    source: fx.source,
    fetchedAt: fx.fetchedAt,
    stale: fx.stale,
    staleHours: fx.staleHours ?? null,
    unknown: Boolean(fx.unknown),
    baseCurrency: base,
    activeCurrencies: await getActiveCurrencies(db, pid)
  });
});

financeRouter.get('/fx/rates/all', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const base = await getBaseCurrency(db, pid);
  const staleHours = await getFxStaleHours(db, pid);
  const rates = [];
  // ?stored=1 — stored rates only, NO live fetch: the Cash page FX
  // strip reads this on every load, and opening a page must never
  // trigger a network call (or silently refresh a rate the user did
  // not ask to refresh). Default (no flag) keeps the old behaviour:
  // live fetch first, stored fallback.
  const storedOnly = String(req.query.stored || '') === '1';
  // Parallel per currency: sequential live fetches (up to 2 providers
  // x 5s timeout each) made this endpoint — and every page whose
  // layout pill read it — take ~41s live when rates were uncached.
  const currencies = (await getActiveCurrencies(db, pid)).filter((c) => c !== base);
  rates.push(...await Promise.all(currencies.map(async (from) => {
    if (storedOnly) {
      const s = await getStoredRateDetail(db, pid, from, base);
      const age = s ? rateAgeHours(s.fetchedAt) : null;
      return {
        from,
        to: base,
        rate: s?.rate ?? null,
        source: s?.source ?? '',
        fetchedAt: s?.fetchedAt ?? null,
        stale: age === null ? true : age > staleHours,
        staleHours: age,
        unknown: !s,
        isManual: s?.isManual ?? false
      };
    }
    const fx = await getExchangeRate(db, pid, from, base);
    return {
      from,
      to: base,
      rate: fx.rate,
      source: fx.source,
      fetchedAt: fx.fetchedAt,
      stale: fx.stale,
      staleHours: fx.staleHours ?? null,
      unknown: Boolean(fx.unknown),
      isManual: false
    };
  })));
  res.json({ baseCurrency: base, rates });
});

financeRouter.post('/fx/refresh', requireAuth, requirePermission('admin.settings', 'payments.record'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const base = await getBaseCurrency(db, pid);
  const results = [];
  let anyLive = false;
  for (const from of await getActiveCurrencies(db, pid)) {
    if (from === base) continue;
    const live = await fetchLiveRate(from, base, db, pid);
    if (live) {
      anyLive = true;
      results.push({ from, to: base, rate: live.rate, source: live.source, fetchedAt: live.fetchedAt, stale: false });
    } else {
      const stored = await getStoredRate(db, pid, from, base);
      results.push({
        from,
        to: base,
        rate: stored?.rate ?? null,
        source: stored?.source ?? '',
        fetchedAt: stored?.fetchedAt ?? null,
        stale: true
      });
    }
  }
  res.json({ results, offline: !anyLive });
});

// Manual FX rate (Cash page FX strip). Same validation rules as the
// payment manual override in resolvePaymentFx: permission-gated
// (payments.fx_override), positive rate, and within 0.2×–5× of the
// last known rate — a live rate when nothing is stored yet, and a
// refusal when there is no reference rate at all. Stored with
// is_manual=1 / source MANUAL via exchange_rates; nothing else
// changes (old payments keep the rate frozen at their own time).
financeRouter.post('/fx/rates', requireAuth, requirePermission('payments.fx_override'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const base = await getBaseCurrency(db, pid);
  const b = (req.body || {}) as { from?: unknown; to?: unknown; rate?: unknown };
  // QA27: String(['USD']) === 'USD' smuggled deceptive types, and a
  // manual rate for a cross pair (USD->EUR) or a fake currency poisoned
  // later conversions. Manual rates are foreign -> BASE only, for an
  // active currency of this hotel.
  if (typeof b.from !== 'string' || (b.to !== undefined && typeof b.to !== 'string')) {
    throw new AccountingError('VALIDATION_ERROR', 'حدد العملة الأجنبية');
  }
  const from = b.from.trim().toUpperCase();
  const to = String(b.to || base).trim().toUpperCase();
  if (!from) throw new AccountingError('VALIDATION_ERROR', 'حدد العملة الأجنبية');
  if (to !== base) {
    throw new AccountingError('FX_INVALID_PAIR', `سعر الصرف اليدوي يُدخل مقابل العملة الأساسية (${base}) فقط — اختر ${from} إلى ${base}`);
  }
  if (!(await getActiveCurrencies(db, pid)).includes(from)) {
    throw new AccountingError('FX_INVALID_PAIR', `العملة ${from} غير مفعّلة في إعدادات الفندق — فعّلها من الإعدادات أولاً`);
  }
  if (from === to) throw new AccountingError('FX_INVALID_RATE', 'سعر الصرف بين عملة ونفسها هو 1 دائمًا — لا حاجة لإدخاله');
  const rate = parseStrictRate(b.rate);
  if (rate === null) {
    throw new AccountingError('FX_INVALID_RATE', 'سعر الصرف اليدوي يجب أن يكون رقمًا موجبًا');
  }
  let boundRate = (await getStoredRate(db, pid, from, to))?.rate ?? null;
  if (boundRate === null) {
    const live = await getExchangeRate(db, pid, from, to);
    if (live.rate) boundRate = live.rate;
  }
  if (boundRate === null) {
    throw new AccountingError(
      'FX_RATE_UNKNOWN',
      `لا يوجد سعر صرف مرجعي لـ ${from} — لا يمكن قبول سعر يدوي بدون مرجع، حدّث الأسعار أولاً`
    );
  }
  if (rate < boundRate * 0.2 || rate > boundRate * 5) {
    throw new AccountingError(
      'FX_RATE_OUT_OF_RANGE',
      `سعر الصرف اليدوي (${rate}) خارج النطاق المقبول مقارنة بآخر سعر معروف (${boundRate}) — المسموح من ${(boundRate * 0.2).toFixed(4)} إلى ${(boundRate * 5).toFixed(4)}`
    );
  }
  const stored = await storeManualRate(db, pid, from, to, rate, req.user!.id);
  await writeArabicAuditLog(db, {
    propertyId: pid,
    userId: req.user!.id,
    username: req.user!.username,
    action: 'FX_RATE_MANUAL_SET',
    entityType: 'EXCHANGE_RATE',
    entityId: `${from}->${to}`,
    entityLabel: `${from} → ${to}`,
    messageAr: `تم تعديل سعر صرف ${from} إلى ${to} يدويًا: ${rate} (آخر سعر معروف كان ${boundRate})`,
    after: { from, to, rate, previousRate: boundRate, source: 'MANUAL' }
  });
  res.json({ from, to, rate: stored.rate, source: stored.source, fetchedAt: stored.fetchedAt, stale: false, isManual: true });
});

// Explicit Card Gateway / Bank Settlement Confirmation (distinct from Manager Approval!)
financeRouter.post('/payments/:id/gateway-settle', requireAuth, requirePermission('payments.gateway_settle'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const pid = req.user!.propertyId;
    const paymentId = Number(req.params.id);
    const { targetBankCashBoxId, targetContainerId, gatewayReference } = req.body || {};

    const p = await db.prepare('SELECT * FROM payments WHERE id = ? AND property_id = ?').get(paymentId, pid) as
      | {
          id: number;
          payment_number: string;
          status: string;
          gateway_status: string;
          amount: number;
          amount_booking_currency: number | null;
          cash_box_id: number;
          container_id: number | null;
          invoice_id: number | null;
          booking_id: number | null;
          guest_id: number | null;
          recorded_by: number;
          journal_entry_id: number | null;
        }
      | undefined;

    if (!p) throw new AccountingError('NOT_FOUND', 'الدفعة غير موجودة', 404);
    if (p.status !== 'APPROVED') {
      throw new AccountingError('NOT_APPROVED', 'يجب اعتماد المدير للدفعة قبل تسوية بوابة الدفع', 409);
    }
    if (p.gateway_status !== 'PENDING_GATEWAY') {
      throw new AccountingError('ALREADY_SETTLED', `الدفعة ليست بانتظار تسوية البوابة — حالتها ${p.gateway_status}`, 409);
    }

    // The settlement target is a CONTAINER (the payment's own container
    // by default); the box is derived from it. Legacy callers may still
    // send targetBankCashBoxId.
    const target = await resolveCashTarget(db, pid, {
      containerId: targetContainerId ?? p.container_id ?? undefined,
      cashBoxId: targetBankCashBoxId ?? p.cash_box_id
    });
    if (!target) throw new AccountingError('CASH_BOX_NOT_FOUND', 'وعاء/خزينة البنك المستهدفة غير موجودة', 404);
    const bankBox = target.box;
    const bankContainer = target.container;
    // The settlement amount is base currency (p.amount) — the target
    // container/box must be a base-currency one, or its balance would
    // be inflated 1:1 with a foreign-currency figure.
    if (bankContainer) await assertContainerCurrency(db, pid, bankContainer, await getBaseCurrency(db, pid));
    else await assertCashBoxBaseCurrency(db, pid, bankBox);

    const clearingAccId = await getAccountIdByRole(db, pid, 'CARD_CLEARING');
    const je = await postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'GATEWAY_SETTLEMENT',
      sourceId: p.id,
      referenceNumber: gatewayReference || p.payment_number,
      description: `تسوية تحصيل بطاقة من بوابة الدفع للبنك - ${p.payment_number}`,
      createdBy: req.user!.id,
      lines: [
        { accountId: target.cashAccountId, debit: p.amount, credit: 0, description: gatewayReference || 'Bank Settlement' },
        { accountId: clearingAccId, debit: 0, credit: p.amount, description: p.payment_number }
      ]
    });

    if (bankContainer) {
      await applyContainerDelta(db, pid, bankContainer, p.amount, {
        txType: 'DEPOSIT',
        boxTxType: 'RECEIPT',
        description: `تسوية بطاقة ${p.payment_number}`,
        journalEntryId: je.id,
        boxId: bankBox.id,
        userId: req.user!.id,
        referenceType: 'GATEWAY_SETTLEMENT',
        referenceId: String(p.id)
      });
    } else {
      const newBal = roundMoney(bankBox.current_balance + p.amount);
      await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, bankBox.id);
      await db.prepare(
        `INSERT INTO cash_box_transactions (
          property_id, cash_box_id, tx_type, amount, signed_amount, balance_after,
          payment_method, reference_type, reference_id, description, journal_entry_id, created_by, approved_by
        ) VALUES (?, ?, 'RECEIPT', ?, ?, ?, 'CARD', 'GATEWAY_SETTLEMENT', ?, ?, ?, ?, ?)`
      ).run(
        pid,
        bankBox.id,
        p.amount,
        p.amount,
        newBal,
        String(p.id),
        `تسوية بطاقة ${p.payment_number}`,
        je.id,
        req.user!.id,
        req.user!.id
      );
    }

    await db.prepare(
      "UPDATE payments SET gateway_status = 'SETTLED', gateway_reference = COALESCE(NULLIF(?,''), gateway_reference), settled_at = ? WHERE id = ?"
    ).run(gatewayReference || '', new Date().toISOString(), p.id);

    // Arabic audit on the payment itself, so the settlement shows in the
    // booking's audit view.
    const settleBk = p.booking_id
      ? (await db.prepare('SELECT booking_number FROM bookings WHERE id = ?').get(p.booking_id) as
          | { booking_number: string }
          | undefined)
      : undefined;
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'PAYMENT_GATEWAY_SETTLED',
      entityType: 'PAYMENT',
      entityId: p.id,
      entityLabel: p.payment_number,
      messageAr: `تمت تسوية دفعة البطاقة ${p.payment_number} بقيمة ${p.amount} إلى ${bankContainer ? `حاوية ${bankContainer.name_ar}` : `خزينة ${bankBox.name_ar}`}${settleBk ? ` — الحجز ${settleBk.booking_number}` : ''}`,
      after: { gatewayStatus: 'SETTLED', amount: p.amount, cashBoxId: bankBox.id, containerId: bankContainer ? bankContainer.id : null }
    });

    // Guest credit (migration 041): a card payment converts its
    // overpayment to guest credit ONLY now that the money has actually
    // arrived — at approval it sat in Card Clearing, not in the
    // guest's spendable balance. Reclass Dr GUEST_AR / Cr 2304.
    let guestCreditTopUp = 0;
    if (p.booking_id && p.guest_id) {
      const over = await computeNewOverpaymentBase(db, p.booking_id, p.amount);
      if (over > 0) {
        const reclassJe = await postJournalEntry(db, {
          propertyId: pid,
          entryDate: formatDateISO(),
          sourceModule: 'GATEWAY_SETTLEMENT',
          sourceId: p.id,
          referenceNumber: p.payment_number,
          description: `زيادة دفعة بطاقة تحوّلت لرصيد الضيف — ${p.payment_number}`,
          createdBy: req.user!.id,
          approvedBy: req.user!.id,
          lines: [
            { accountId: await getAccountIdByRole(db, pid, 'GUEST_AR'), debit: over, credit: 0, description: p.payment_number, partyType: 'GUEST', partyId: p.guest_id },
            { accountId: await getAccountIdByRole(db, pid, 'GUEST_CREDIT'), debit: 0, credit: over, description: `رصيد ائتماني للضيف — ${p.payment_number}`, partyType: 'GUEST', partyId: p.guest_id }
          ]
        });
        await recordTopUpFromPayment(db, {
          propertyId: pid,
          guestId: p.guest_id,
          bookingId: p.booking_id,
          amount: over,
          currency: await getBaseCurrency(db, pid),
          paymentId: p.id,
          journalEntryId: reclassJe.id,
          recordedBy: p.recorded_by,
          approvedBy: req.user!.id,
          approverUsername: req.user!.username
        });
        guestCreditTopUp = over;
      }
    }

    // Guest credit (migration 041): a direct top-up paid by card flips
    // its pending row to APPROVED only now that the money has actually
    // arrived — at approval the journal already credited 2304, but the
    // row stayed PENDING (unspendable) while the card sat in clearing.
    if (p.guest_id && !p.booking_id) {
      const flipped = await approvePendingTopUpForPayment(db, pid, p.id, Number(p.journal_entry_id || je.id), req.user!.id);
      if (flipped) guestCreditTopUp = flipped.amount;
    }

    if (p.invoice_id) {
      const inv = await db.prepare('SELECT id, total_amount, paid_amount FROM invoices WHERE id = ?').get(p.invoice_id) as
        | { id: number; total_amount: number; paid_amount: number }
        | undefined;
      if (inv) {
        // Invoices are in the BOOKING currency: add the payment's
        // frozen booking-currency amount, not the base amount (same
        // 1:1 mixing bug as the approval path — a 6,048 USD invoice
        // would show ~290,000 paid from one card settlement).
        const paidInBooking = roundMoney(Number(p.amount_booking_currency ?? p.amount));
        const newPaid = roundMoney(inv.paid_amount + paidInBooking);
        await db.prepare('UPDATE invoices SET paid_amount = ?, status = ? WHERE id = ?').run(
          newPaid,
          newPaid >= inv.total_amount ? 'PAID' : 'PARTIALLY_PAID',
          inv.id
        );
      }
    }

    // Auto-archive: a card payment that was approved but held for the
    // gateway counts only now that it is settled — if it brings the
    // room card's remaining to 0, the card closes and archives itself.
    if (p.booking_id) {
      await autoArchiveFbCard(db, pid, p.booking_id, req.user!);
    }

    broadcastEvent(pid, 'PAYMENT_SETTLED', { paymentId: p.id, bookingId: p.booking_id });
    return { body: { ok: true, gatewayStatus: 'SETTLED', journalEntryId: je.id, guestCreditTopUp } };
  });
});

// ===== APPROVAL CENTER =====
// List filters (§7.3 + §7.5): status / direction / method / source /
// from / to / employee_ids — all optional and backwards compatible
// (no params = the old behaviour, except the §7.5 visibility rule:
// a non-manager only ever sees their own requests, and any
// employee_ids they send is silently ignored).
financeRouter.get('/approvals', requireAuth, requirePermission('approvals.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const isManager = isManagerRole(req.user!);
  const statusRaw = req.query.status ? String(req.query.status).toUpperCase() : '';
  const status = statusRaw === 'PENDING' ? 'PENDING_APPROVAL' : statusRaw;
  const direction = req.query.direction ? String(req.query.direction).toUpperCase() : '';
  const method = req.query.method ? String(req.query.method).toUpperCase() : '';
  const source = req.query.source ? String(req.query.source) : '';
  const from = req.query.from ? String(req.query.from) : '';
  const to = req.query.to ? String(req.query.to) : '';
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if ((from && !dateRe.test(from)) || (to && !dateRe.test(to))) {
    res.status(400).json({ error: 'INVALID_DATE', message: 'from/to يجب أن يكونا تاريخًا بصيغة YYYY-MM-DD' });
    return;
  }
  if (direction && !['INBOUND', 'OUTBOUND'].includes(direction)) {
    res.status(400).json({ error: 'INVALID_DIRECTION', message: 'direction يجب أن يكون INBOUND أو OUTBOUND' });
    return;
  }
  if (source && !['bookings', 'buffet', 'laundry', 'tours', 'manual', 'transfer'].includes(source)) {
    res.status(400).json({ error: 'INVALID_SOURCE', message: 'source غير معروف' });
    return;
  }
  const employeeIds = String(req.query.employee_ids || '')
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);

  const where: string[] = ['ar.property_id = ?'];
  const params: Array<string | number> = [pid];
  if (status) {
    where.push('ar.status = ?');
    params.push(status);
  }
  if (direction) {
    where.push(`${APPROVAL_DIRECTION_SQL} = ?`);
    params.push(direction);
  }
  if (method) {
    // §8/QA0101: display keys — BANK_INSTAPAY (aliases INSTAPAY /
    // BANK_TRANSFER) is the one transfer/InstaPay method on the bank
    // container; legacy WALLET+INSTAPAY rows still match the filter.
    const translated = translateMethodFilter(method);
    where.push(`ar.payment_method IN (${translated.methods.map(() => '?').join(', ')})`);
    params.push(...translated.methods);
    if (translated.containerKinds) {
      where.push(`cc.kind IN (${translated.containerKinds.map(() => '?').join(', ')})`);
      params.push(...translated.containerKinds);
    }
  }
  if (source) {
    where.push(`${APPROVAL_SOURCE_SQL} = ?`);
    params.push(source);
  }
  // Date filters as requested_at ranges (date() wrapping is not
  // portable): date(requested_at) >= from  <=>  requested_at >= from;
  // date(requested_at) <= to  <=>  requested_at < day after to. The
  // upper bound clamps an out-of-range day/month first (the regex
  // above admits e.g. 2026-02-31, which SQLite compared lexically) so
  // the bound is always a real date and the row set is unchanged.
  if (from) {
    where.push('ar.requested_at >= ?');
    params.push(from);
  }
  if (to) {
    const [y, m, d] = to.split('-').map(Number);
    const toBound =
      m < 1
        ? `${y}-01-01`
        : m > 12
          ? `${y + 1}-01-01`
          : addDaysISO(`${y}-${String(m).padStart(2, '0')}-${String(Math.min(d, new Date(Date.UTC(y, m, 0)).getUTCDate())).padStart(2, '0')}`, 1);
    where.push('ar.requested_at < ?');
    params.push(toBound);
  }
  if (!isManager) {
    // §7.5: forced to self; any employee_ids sent is ignored.
    where.push('ar.requested_by = ?');
    params.push(req.user!.id);
  } else if (employeeIds.length > 0) {
    where.push(`ar.requested_by IN (${employeeIds.map(() => '?').join(',')})`);
    params.push(...employeeIds);
  }

  const rows = await db
    .prepare(
      `SELECT ar.*, u1.full_name AS requester_name, u1.username AS requester_username,
              u2.full_name AS decider_name, u3.full_name AS reversed_by_name,
              g.full_name_ar AS guest_name_ar, g.full_name AS guest_name_en,
              bk.booking_number, cb.name_ar AS cash_box_name_ar, cc.kind AS container_kind,
              ${APPROVAL_SOURCE_SQL} AS source, ${APPROVAL_DIRECTION_SQL} AS direction
       FROM approval_requests ar
       JOIN users u1 ON u1.id = ar.requested_by
       LEFT JOIN users u2 ON u2.id = ar.final_decision_by
       LEFT JOIN users u3 ON u3.id = ar.reversed_by
       LEFT JOIN guests g ON g.id = ar.guest_id
       LEFT JOIN bookings bk ON bk.id = ar.booking_id
       LEFT JOIN cash_boxes cb ON cb.id = ar.cash_box_id
       -- CAST(p.id AS TEXT) forced a full payments scan per row
       -- (785ms at 5.3k payments, track E); cast the text side
       -- to the PK type instead so the join uses the PK index.
       LEFT JOIN payments p ON p.id = CASE WHEN ar.entity_type = 'PAYMENT' THEN CAST(ar.entity_id AS INTEGER) END
       LEFT JOIN cash_containers cc ON cc.id = p.container_id
       WHERE ${where.join(' AND ')}
       ORDER BY CASE WHEN ar.status = 'PENDING_APPROVAL' THEN 0 ELSE 1 END, ar.requested_at DESC LIMIT 150`
    )
    .all(...params) as Array<{ id: number; status: string; amount: number; payment_method: string; container_kind: string | null }>;

  // One query for the page's latest corrections (§8: last_correction in
  // list rows too) — never one query per row.
  const corrections = new Map<number, { from_method: string; to_method: string; corrected_by_name: string; corrected_at: string; reason?: string }>();
  if (rows.length > 0) {
    const corrRows = await db
      .prepare(
        `SELECT al.entity_id, al.after_json, al.created_at, al.username, al.reason AS audit_reason, u.full_name AS user_full_name FROM audit_logs al
         LEFT JOIN users u ON u.id = al.user_id
         WHERE al.property_id = ? AND al.action = 'PAYMENT_METHOD_CORRECTED' AND al.entity_type = 'APPROVAL_REQUEST'
           AND al.entity_id IN (${rows.map(() => '?').join(',')})
         ORDER BY al.id DESC`
      )
      .all(pid, ...rows.map((r) => String(r.id))) as Array<{ entity_id: string; after_json: string; created_at: string; username: string; audit_reason: string | null; user_full_name: string | null }>;
    for (const c of corrRows) {
      const id = Number(c.entity_id);
      if (corrections.has(id)) continue; // ORDER BY id DESC → first row is the latest
      try {
        const after = JSON.parse(c.after_json || '{}') as Record<string, unknown>;
        corrections.set(id, {
          from_method: String(after.fromMethod || ''),
          to_method: String(after.toMethod || ''),
          corrected_by_name: c.user_full_name || c.username || '',
          corrected_at: c.created_at,
          reason: c.audit_reason || undefined
        });
      } catch {
        // ignore a malformed audit row — the list still renders
      }
    }
  }

  // Decisions for the whole page in ONE query (was one query per
  // row — 150 round trips; track E big-data: 0.4-1.6s at only 354
  // approvals on SQLite, worse over the PG pool).
  const decisionsByApproval = new Map<number, unknown[]>();
  if (rows.length > 0) {
    const decRows = await db
      .prepare(
        `SELECT ad.*, u.full_name AS decider_name FROM approval_decisions ad
         JOIN users u ON u.id = ad.decided_by
         WHERE ad.approval_request_id IN (${rows.map(() => '?').join(',')})
         ORDER BY ad.approval_request_id ASC, ad.level ASC`
      )
      .all(...rows.map((r) => r.id)) as Array<{ approval_request_id: number }>;
    for (const d of decRows) {
      const list = decisionsByApproval.get(Number(d.approval_request_id)) || [];
      list.push(d);
      decisionsByApproval.set(Number(d.approval_request_id), list);
    }
  }
  const enriched = rows.map((r) => ({
    ...r,
    // §8: reversed_amount is the request amount once it is REVERSED;
    // method_display resolves transfer/InstaPay to BANK_INSTAPAY.
    reversed_amount: r.status === 'REVERSED' ? r.amount : undefined,
    method_display: displayKeyFor(r.payment_method, r.container_kind ?? null),
    last_correction: corrections.get(r.id),
    decisions: decisionsByApproval.get(r.id) || []
  }));
  res.json({ approvals: enriched });
});

// Employee picker source (§7.5): every active user. Permission is
// approvals.view; the visibility rule itself is enforced on the list
// and detail endpoints, not here.
financeRouter.get('/approvals/requesters', requireAuth, requirePermission('approvals.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const rows = await db
    .prepare(
      `SELECT u.id, u.full_name AS name, u.username, r.code AS role_code
       FROM users u JOIN roles r ON r.id = u.role_id
       WHERE u.property_id = ? AND u.is_active = true ORDER BY u.full_name ASC`
    )
    .all(req.user!.propertyId) as Array<{ id: number; name: string; username: string; role_code: string }>;
  res.json({ requesters: rows });
});

// Full detail for one approval (§3). Never 500 on a resolvable
// request: an unresolvable kind returns GENERIC + unresolved_note.
financeRouter.get('/approvals/:id/detail', requireAuth, requirePermission('approvals.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const out = await getApprovalDetail(db, req.user!.propertyId, Number(req.params.id), req.user!);
  res.json(out);
});

// Correct the payment method (§7.1) — manager only.
financeRouter.post('/approvals/:id/correct-method', requireAuth, requirePermission('approvals.decide'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const out = await correctPaymentMethod(db, req.user!.propertyId, Number(req.params.id), req.user!, (req.body || {}).payment_method, (req.body || {}).reason);
    return { body: out };
  });
});

// Reverse an executed approval (§7.2) — manager only, reason ≥ 10 chars.
financeRouter.post('/approvals/:id/reverse', requireAuth, requirePermission('approvals.decide'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const out = await reverseApproval(db, req.user!.propertyId, Number(req.params.id), req.user!, (req.body || {}).reason);
    return { body: out };
  });
});

financeRouter.post('/approvals/:id/decide', requireAuth, requirePermission('approvals.decide'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const { decision, reason } = req.body || {};
    if (!['APPROVED', 'REJECTED'].includes(decision)) {
      throw new AccountingError('INVALID_DECISION', 'اختر «اعتماد» أو «رفض» أولاً');
    }
    const out = await decideApprovalRequest(db, {
      propertyId: req.user!.propertyId,
      approvalId: Number(req.params.id),
      decision,
      reason,
      user: req.user!
    });
    return { body: out };
  });
});

financeRouter.post('/approvals/request', requireAuth, requirePermission('reservations.discount', 'cash.operate', 'invoices.manage'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  // QA 2026-12-27 (auditor tamper): this generic endpoint used to
  // accept ANY operationType/entity/payload from a cash.operate
  // holder — a forged JOURNAL_REVERSAL / PAYROLL_RUN /
  // PROFIT_DISTRIBUTION / CASH_ADJUSTMENT / INVOICE_VOID request
  // with a display amount of 0.01 executed the real entity amount
  // when a manager approved it. Every money operation has its own
  // creation route that builds the entity + amount server-side;
  // the generic door now admits only the exceptional-discount
  // request (validated against the booking below) and the no-op
  // CUSTOM_OP general request.
  const operationType = String(b.operationType || '');
  if (!['EXCEPTIONAL_DISCOUNT', 'CUSTOM_OP'].includes(operationType)) {
    throw new AccountingError(
      'OPERATION_NOT_ALLOWED',
      'نوع طلب الاعتماد ده مش بيتنشأ من هنا — كل عملية مالية ليها شاشتها اللي بتبني الطلب بمبلغه الحقيقي',
      403
    );
  }
  const amount = parseStrictMoney(b.amount) ?? (() => { throw new AccountingError('INVALID_AMOUNT', 'مبلغ طلب الاعتماد يجب أن يكون رقمًا عاديًا أكبر من صفر وبالقرش بالضبط', 400); })();
  const reason = String(b.reason || '').trim();
  if (operationType === 'EXCEPTIONAL_DISCOUNT' && reason.length < 3) throw new AccountingError('REASON_REQUIRED', 'سبب طلب الاعتماد مطلوب — اكتبه أولاً', 400);
  let bookingId: number | null = null;
  let guestId: number | null = null;
  if (operationType === 'EXCEPTIONAL_DISCOUNT') {
    bookingId = Number(b.bookingId || b.entityId || 0);
    const bk = await db
      .prepare(`SELECT bk.id, bk.primary_guest_id, bk.status,
                       COALESCE((SELECT SUM(total_room_amount) FROM stays WHERE booking_id = bk.id AND status NOT IN ('CANCELLED','NO_SHOW')), 0) AS total_amount
                FROM bookings bk WHERE bk.id = ? AND bk.property_id = ?`)
      .get(bookingId, pid) as { id: number; primary_guest_id: number; total_amount: number; status: string } | undefined;
    if (!bk) throw new AccountingError('BOOKING_NOT_FOUND', 'الحجز غير موجود في هذا الفندق', 404);
    if (['CANCELLED', 'NO_SHOW'].includes(bk.status)) {
      throw new AccountingError('BOOKING_CLOSED', 'لا خصم على حجز ملغي أو لم يحضر', 409);
    }
    if (amount > roundMoney(Number(bk.total_amount || 0))) {
      throw new AccountingError('DISCOUNT_EXCEEDS_BOOKING', `الخصم أكبر من إجمالي الحجز (${bk.total_amount}) — راجع المبلغ`, 409);
    }
    guestId = Number(bk.primary_guest_id);
  }
  const out = await withTransaction(async () =>
    await createApprovalRequest(db, {
      propertyId: pid,
      operationType,
      entityType: operationType === 'EXCEPTIONAL_DISCOUNT' ? 'BOOKING' : 'GENERAL',
      entityId: operationType === 'EXCEPTIONAL_DISCOUNT' ? bookingId! : '0',
      bookingId,
      guestId,
      amount,
      reason,
      payload: operationType === 'EXCEPTIONAL_DISCOUNT' ? { bookingId } : {},
      requestedBy: req.user!.id
    })
  );
  res.status(201).json(out);
});

// ===== INVOICES =====
financeRouter.get('/invoices', requireAuth, requirePermission('invoices.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const q = String(req.query.q || '').trim();
  const type = String(req.query.type || '').trim();
  const status = String(req.query.status || '').trim();
  const conds = ['inv.property_id = ?'];
  const params: unknown[] = [req.user!.propertyId];
  if (q) {
    conds.push("(inv.invoice_number LIKE ? ESCAPE '\\' OR inv.receiver_name LIKE ? ESCAPE '\\' OR inv.receiver_tax_id LIKE ? ESCAPE '\\' OR g.full_name_ar LIKE ? ESCAPE '\\' OR bk.booking_number LIKE ? ESCAPE '\\')");
    const like = `%${escapeLike(q)}%`;
    params.push(like, like, like, like, like);
  }
  if (['i', 'c', 'd'].includes(type)) { conds.push('inv.document_type = ?'); params.push(type); }
  if (status) { conds.push('inv.status = ?'); params.push(status); }
  const rows = await db
    .prepare(
      `SELECT inv.*, g.full_name_ar AS guest_name_ar, g.full_name AS guest_name_en, bk.booking_number,
              rel.invoice_number AS related_invoice_number
       FROM invoices inv
       LEFT JOIN guests g ON g.id = inv.guest_id
       LEFT JOIN bookings bk ON bk.id = inv.booking_id
       LEFT JOIN invoices rel ON rel.id = inv.related_invoice_id
       WHERE ${conds.join(' AND ')} ORDER BY inv.id DESC LIMIT 200`
    )
    .all(...params);
  res.json({ invoices: rows, disclaimerAr: ETA_DISCLAIMER_AR });
});

async function loadInvoiceDetail(db: Db, pid: number, invId: number) {
  const inv = await db.prepare(
    `SELECT inv.*, g.full_name_ar AS guest_name_ar, bk.booking_number, rel.invoice_number AS related_invoice_number
     FROM invoices inv
     LEFT JOIN guests g ON g.id = inv.guest_id
     LEFT JOIN bookings bk ON bk.id = inv.booking_id
     LEFT JOIN invoices rel ON rel.id = inv.related_invoice_id
     WHERE inv.id = ? AND inv.property_id = ?`
  ).get(invId, pid) as Record<string, unknown> | undefined;
  if (!inv) return null;
  const lines = await db.prepare('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY id').all(invId) as Array<Record<string, unknown>>;
  const creditNotes = await db.prepare(
    "SELECT id, invoice_number, total_amount, credit_reason, issue_date, status FROM invoices WHERE related_invoice_id = ? AND document_type = 'c' ORDER BY id"
  ).all(invId);
  const prop = await db.prepare('SELECT * FROM properties WHERE id = ?').get(pid) as Record<string, unknown>;
  const warnings = etaReadinessWarnings({
    issuerTaxId: String(inv.issuer_tax_number || prop.tax_number || ''),
    activityCode: String(inv.issuer_activity_code || prop.taxpayer_activity_code || ''),
    receiverType: String(inv.receiver_type || 'P'),
    receiverTaxId: String(inv.receiver_tax_id || ''),
    lines: lines.map((l) => ({ itemCode: String(l.item_code || ''), description: String(l.description || '') })),
    taxAmount: Number(inv.tax_amount || 0)
  });
  return { invoice: inv, lines, creditNotes, property: prop, etaWarnings: warnings, disclaimerAr: ETA_DISCLAIMER_AR };
}

financeRouter.get('/invoices/:id', requireAuth, requirePermission('invoices.view'), async (req: AuthedRequest, res) => {
  const out = await loadInvoiceDetail(getDb(), req.user!.propertyId, Number(req.params.id));
  if (!out) { res.status(404).json({ error: 'INVOICE_NOT_FOUND', message: 'الفاتورة غير موجودة.' }); return; }
  res.json(out);
});

financeRouter.get('/invoices/:id/eta-json', requireAuth, requirePermission('invoices.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const detail = await loadInvoiceDetail(db, req.user!.propertyId, Number(req.params.id));
  if (!detail) { res.status(404).json({ error: 'INVOICE_NOT_FOUND', message: 'الفاتورة غير موجودة.' }); return; }
  const inv = detail.invoice;
  const prop = detail.property;
  const totals = computeInvoiceTotals(detail.lines.map((l) => ({
    description: String(l.description || ''),
    quantity: Number(l.quantity || 1),
    unitPrice: Number(l.unit_price || 0),
    discountAmount: Number(l.discount_amount || 0),
    taxRate: Number(l.tax_rate || 0),
    serviceAmount: Number(l.service_amount || 0),
    itemCode: String(l.item_code || ''),
    itemType: String(l.item_type || 'EGS'),
    unitType: String(l.unit_type || 'EA')
  })));
  const doc = buildEtaDocument({
    documentType: (['i', 'c', 'd'].includes(String(inv.document_type)) ? String(inv.document_type) : 'i') as 'i' | 'c' | 'd',
    internalID: String(inv.invoice_number),
    dateTimeIssued: String(inv.issued_at || `${inv.issue_date}T00:00:00Z`),
    taxpayerActivityCode: String(inv.issuer_activity_code || prop.taxpayer_activity_code || ''),
    issuer: {
      type: 'B',
      id: String(inv.issuer_tax_number || prop.tax_number || ''),
      name: String(inv.issuer_name || prop.name_ar || ''),
      address: {
        branchID: String(inv.issuer_branch_id || prop.branch_id || '0'),
        country: 'EG',
        governate: String(prop.governate || ''),
        regionCity: String(prop.region_city || ''),
        street: String(prop.street || prop.address || ''),
        buildingNumber: String(prop.building_number || ''),
        postalCode: String(prop.postal_code || '')
      }
    },
    receiver: {
      type: (['B', 'P', 'F'].includes(String(inv.receiver_type)) ? String(inv.receiver_type) : 'P') as 'B' | 'P' | 'F',
      id: String(inv.receiver_tax_id || ''),
      name: String(inv.receiver_name || inv.guest_name_ar || ''),
      address: { country: 'EG', street: String(inv.receiver_address || '') }
    },
    currency: String(inv.currency || prop.currency || 'EGP'),
    fxRate: Number(inv.fx_rate || 1),
    totals,
    references: inv.related_invoice_number ? [String(inv.related_invoice_number)] : [],
    localUuid: String(inv.internal_uuid || '')
  });
  res.setHeader('Content-Disposition', `attachment; filename="${String(inv.invoice_number)}-eta.json"`);
  res.json({ document: doc, etaWarnings: detail.etaWarnings, disclaimerAr: ETA_DISCLAIMER_AR });
});

// Credit note (إشعار دائن): a NEW linked document — the original is
// never deleted or edited. Amount is capped at what remains uncredited.
financeRouter.post('/invoices/:id/credit-note', requireAuth, requirePermission('invoices.manage'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const invId = Number(req.params.id);
  const reason = String(req.body?.reason || '').trim();
  if (!reason) { res.status(400).json({ error: 'REASON_REQUIRED', message: 'اكتب سبب الإشعار الدائن أولاً — السبب إجباري.' }); return; }
  // QA 2026-12-24: idempotent + invoice row lock — concurrent credit
  // notes (Postgres) each read the same remaining and over-credited.
  await runIdempotent(req, res, async (db) => {
  const out = await withTransaction(async () => {
    await db.prepare('UPDATE invoices SET status = status WHERE id = ? AND property_id = ?').run(invId, pid);
    const inv = await db.prepare('SELECT * FROM invoices WHERE id = ? AND property_id = ?').get(invId, pid) as Record<string, unknown> | undefined;
    if (!inv) throw new AccountingError('INVOICE_NOT_FOUND', 'الفاتورة غير موجودة', 404);
    if (String(inv.document_type || 'i') !== 'i') throw new AccountingError('NOT_AN_INVOICE', 'الإشعار الدائن يرتبط بفاتورة أصلية فقط', 409);
    if (String(inv.status) === 'VOIDED') throw new AccountingError('INVOICE_VOIDED', 'الفاتورة ملغاة — لا إشعار دائن عليها', 409);
    const creditedRow = await db.prepare(
      "SELECT COALESCE(SUM(total_amount),0) AS s FROM invoices WHERE related_invoice_id = ? AND document_type = 'c' AND status != 'VOIDED'"
    ).get(invId) as { s: number };
    const remaining = roundPiastre(Number(inv.total_amount) - Number(creditedRow.s || 0));
    const requested = req.body?.amount === undefined || req.body?.amount === ''
      ? remaining
      : parseStrictMoney(req.body.amount);
    if (requested === null) throw new AccountingError('INVALID_AMOUNT', 'قيمة الإشعار الدائن يجب أن تكون رقمًا أكبر من صفر وبالقرش بالضبط');
    if (!(requested > 0)) throw new AccountingError('INVALID_AMOUNT', 'قيمة الإشعار الدائن يجب أن تكون أكبر من صفر');
    if (requested > remaining + 0.005)
      throw new AccountingError('CREDIT_EXCEEDS_INVOICE', `قيمة الإشعار (${requested}) أكبر من المتبقي من الفاتورة (${remaining})`, 409);
    const ratio = Number(inv.total_amount) > 0 ? requested / Number(inv.total_amount) : 0;
    const taxPart = roundPiastre(Number(inv.tax_amount || 0) * ratio);
    const discountPart = roundPiastre(Number(inv.discount_amount || 0) * ratio);
    const servicePart = roundPiastre(Number(inv.service_charge_amount || 0) * ratio);
    const subtotalPart = roundPiastre(requested - taxPart);
    const cnNum = await nextSequenceNumber(db, 'invoices', 'invoice_number', 'CN', pid);
    const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const ins = await db.prepare(
      `INSERT INTO invoices (
        property_id, invoice_number, invoice_type, document_type, booking_id, guest_id, corporate_account_id,
        related_invoice_id, issue_date, issued_at, subtotal, discount_amount, tax_amount, service_charge_amount,
        total_amount, paid_amount, status, notes, created_by, currency, fx_rate,
        issuer_name, issuer_tax_number, issuer_activity_code, issuer_branch_id,
        receiver_type, receiver_name, receiver_tax_id, receiver_address,
        internal_uuid, credit_reason, amount_in_words
      ) VALUES (?, ?, 'CREDIT_NOTE', 'c', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'ISSUED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      pid, cnNum, inv.booking_id ?? null, inv.guest_id ?? null, inv.corporate_account_id ?? null,
      invId, formatDateISO(), nowIso, subtotalPart, discountPart, taxPart, servicePart,
      requested, reason, req.user!.id, String(inv.currency || ''), Number(inv.fx_rate || 1),
      String(inv.issuer_name || ''), String(inv.issuer_tax_number || ''), String(inv.issuer_activity_code || ''), String(inv.issuer_branch_id || '0'),
      String(inv.receiver_type || 'P'), String(inv.receiver_name || ''), String(inv.receiver_tax_id || ''), String(inv.receiver_address || ''),
      randomUUID(), reason, amountInWordsArabic(requested, String(inv.currency || 'EGP'))
    );
    const cnId = Number(ins.lastInsertRowid);
    const origLines = await db.prepare('SELECT * FROM invoice_lines WHERE invoice_id = ? ORDER BY id').all(invId) as Array<Record<string, unknown>>;
    for (const l of origLines) {
      await db.prepare(
        'INSERT INTO invoice_lines (invoice_id, folio_charge_id, description, quantity, unit_price, tax_amount, line_total, discount_amount, service_amount, tax_rate, item_code, item_type, unit_type) VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        cnId, String(l.description || ''), Number(l.quantity || 1),
        roundPiastre(Number(l.unit_price || 0) * ratio), roundPiastre(Number(l.tax_amount || 0) * ratio),
        roundPiastre(Number(l.line_total || 0) * ratio), roundPiastre(Number(l.discount_amount || 0) * ratio),
        roundPiastre(Number(l.service_amount || 0) * ratio), Number(l.tax_rate || 0),
        String(l.item_code || ''), String(l.item_type || 'EGS'), String(l.unit_type || 'EA')
      );
    }
    await writeArabicAuditLog(db, { propertyId: pid, userId: req.user!.id, username: req.user!.username, action: 'INVOICE_CREDIT_NOTE', entityType: 'INVOICE', entityId: cnId, entityLabel: cnNum, messageAr: `إشعار دائن ${cnNum} مرتبط بالفاتورة ${String(inv.invoice_number)} بقيمة ${requested}`, reason });
    return { creditNoteId: cnId, creditNoteNumber: cnNum, amount: requested, remainingAfter: roundPiastre(remaining - requested), relatedInvoiceNumber: String(inv.invoice_number) };
  });
  return { statusCode: 201, body: out };
  });
});

financeRouter.post('/invoices/generate', requireAuth, requirePermission('invoices.manage'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const bookingNumber = String(req.body?.bookingNumber || '').trim();
  // QA 2026-12-24: double-click generated duplicate tax invoices for
  // the same folio (no idempotency, no existing-invoice check).
  await runIdempotent(req, res, async (db) => {
  const out = await withTransaction(async () => {
    const bkRow = bookingNumber
      ? await db.prepare('SELECT * FROM bookings WHERE booking_number = ? AND property_id = ?').get(bookingNumber, pid)
      : await db.prepare('SELECT * FROM bookings WHERE id = ? AND property_id = ?').get(Number(req.body?.bookingId), pid);
    const bk = bkRow as
      | { id: number; primary_guest_id: number; corporate_account_id: number | null; currency: string }
      | undefined;
    if (!bk) throw new AccountingError('BOOKING_NOT_FOUND', 'الحجز غير موجود — تأكد من رقم الحجز', 404);
    const bookingId = bk.id;
    // Row-lock the booking so concurrent generates serialise, then
    // refuse a second live invoice for the same folio.
    await db.prepare('UPDATE bookings SET status = status WHERE id = ? AND property_id = ?').run(bookingId, pid);
    const existingInv = await db.prepare(
      "SELECT invoice_number FROM invoices WHERE property_id = ? AND booking_id = ? AND document_type = 'i' AND status != 'VOIDED' ORDER BY id DESC LIMIT 1"
    ).get(pid, bookingId) as { invoice_number: string } | undefined;
    if (existingInv) {
      throw new AccountingError('INVOICE_ALREADY_EXISTS', `يوجد فاتورة قائمة لهذا الحجز (${existingInv.invoice_number}) — لا يمكن إصدار فاتورة ثانية لنفس الفوليو. للتصحيح استخدم إشعارًا دائنًا أو اطلب إلغاء الفاتورة`, 409);
    }

    const charges = await db
      .prepare("SELECT * FROM folio_charges WHERE booking_id = ? AND status = 'POSTED' ORDER BY id")
      .all(bookingId) as Array<{
      id: number;
      charge_type: string;
      description: string;
      quantity: number;
      unit_price: number;
      tax_amount: number;
      total_amount: number;
    }>;

    if (charges.length === 0) throw new AccountingError('NO_CHARGES', 'لا توجد بنود فوليو مرحّلة لإصدار فاتورة عنها');

    const total = roundMoney(charges.reduce((s, c) => s + c.total_amount, 0));
    if (!Number.isFinite(total) || total <= 0) {
      throw new AccountingError('INVOICE_TOTAL_NOT_POSITIVE', `إجمالي الفوليو (${total}) ليس موجبًا — لا يمكن إصدار فاتورة بمبلغ صفر أو سالب، راجع بنود الخصم أولًا`, 409);
    }
    const taxTotal = roundMoney(charges.reduce((s, c) => s + c.tax_amount, 0));
    const subtotal = roundMoney(total - taxTotal);
    // ETA breakdown: discount lines reduce sales, service-charge lines
    // are shown separately (they stay inside the net — ETA has no
    // separate service field, it is a service line like any other).
    const discountTotal = roundPiastre(Math.abs(charges.filter((c) => c.charge_type === 'DISCOUNT').reduce((sum, c) => sum + Math.min(0, c.total_amount), 0)));
    const serviceTotal = roundPiastre(charges.filter((c) => c.charge_type === 'SERVICE_CHARGE').reduce((sum, c) => sum + (c.total_amount - c.tax_amount), 0));
    const prop = await db.prepare('SELECT * FROM properties WHERE id = ?').get(pid) as Record<string, unknown>;
    const guest = await db.prepare('SELECT full_name_ar, full_name FROM guests WHERE id = ?').get(bk.primary_guest_id) as
      | { full_name_ar: string; full_name: string }
      | undefined;
    const corp = bk.corporate_account_id
      ? (await db.prepare('SELECT name, tax_number FROM corporate_accounts WHERE id = ?').get(bk.corporate_account_id) as
          | { name: string; tax_number: string }
          | undefined)
      : undefined;
    // Receiver: explicit body wins; else corporate account = business
    // (B) with its tax number, else the guest as a person (P).
    const receiverType = ['B', 'P', 'F'].includes(String(req.body?.receiverType || ''))
      ? String(req.body.receiverType)
      : corp
        ? 'B'
        : 'P';
    const stripCtl = (v: string) => v.replace(/[\u0000-\u001F\u007F]/g, '').trim();
    const receiverName = stripCtl(String(req.body?.receiverName || corp?.name || guest?.full_name_ar || guest?.full_name || ''));
    const receiverTaxId = stripCtl(String(req.body?.receiverTaxId || (receiverType === 'B' ? corp?.tax_number || '' : '') || ''));
    const receiverAddress = stripCtl(String(req.body?.receiverAddress || ''));
    if (receiverName.length > 200 || receiverAddress.length > 500) {
      throw new AccountingError('VALIDATION_ERROR', 'اسم المستلم بحد أقصى 200 حرف والعنوان 500 حرف', 400);
    }
    if (receiverTaxId && !/^[A-Za-z0-9-]{5,30}$/.test(receiverTaxId)) {
      throw new AccountingError('INVALID_RECEIVER_TAX_ID', 'الرقم الضريبي/القومي للمستلم غير صحيح — أرقام وشرطات فقط', 400);
    }
    const baseCurrency = await getBaseCurrency(db, pid);
    const fxRate = (await storedRateOrNull(db, pid, bk.currency, baseCurrency)) ?? 1;

    // Paid in the booking currency (same rule as the financial summary —
    // never sum base-currency amounts against a booking-currency total).
    // Legacy rows (no frozen amount_booking_currency, payment currency
    // != booking currency) convert the base amount at the stored
    // base→booking rate, exactly like getBookingFinancialSummary does.
    // With NO stored rate the legacy row contributes nothing (null rate
    // → NULL → ignored by SUM) instead of being added 1:1, and
    // legacyFxUnknown flags it — the invoice may show less paid than
    // was really collected, never more.
    const baseCurrencyForLegacy = await getBaseCurrency(db, pid);
    const legacyRate = await storedRateOrNull(db, pid, baseCurrencyForLegacy, bk.currency);
    const legacyFxUnknown =
      legacyRate === null &&
      (await db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM payments
           WHERE booking_id = ? AND amount_booking_currency IS NULL AND UPPER(currency) != ? AND status = 'APPROVED' AND direction = 'INBOUND'`
        )
        .get(bookingId, String(bk.currency).toUpperCase()) as { cnt: number }).cnt > 0;
    const paidRow = await db
      .prepare(
        `SELECT COALESCE(SUM(COALESCE(p.amount_booking_currency, CASE WHEN p.currency = bk.currency THEN COALESCE(p.original_amount, p.amount) ELSE round(p.amount * (? * 1.0), 2) END)), 0) AS paid
         FROM payments p JOIN bookings bk ON bk.id = p.booking_id
         WHERE p.booking_id = ? AND p.status = 'APPROVED' AND p.direction = 'INBOUND' AND p.gateway_status != 'PENDING_GATEWAY'`
      )
      .get(legacyRate, bookingId) as { paid: number };
    const paid = roundMoney(Math.min(total, paidRow.paid));
    const status = paid >= total ? 'PAID' : paid > 0 ? 'PARTIALLY_PAID' : 'ISSUED';
    const invNum = await nextSequenceNumber(db, 'invoices', 'invoice_number', 'INV', pid);

    const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const ins = await db
      .prepare(
        `INSERT INTO invoices (
          property_id, invoice_number, invoice_type, document_type, booking_id, guest_id, corporate_account_id,
          issue_date, issued_at, subtotal, discount_amount, tax_amount, service_charge_amount, total_amount,
          paid_amount, status, created_by, currency, fx_rate,
          issuer_name, issuer_tax_number, issuer_activity_code, issuer_branch_id,
          receiver_type, receiver_name, receiver_tax_id, receiver_address,
          internal_uuid, amount_in_words
        ) VALUES (?, ?, 'GUEST_FOLIO', 'i', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        pid, invNum, bookingId, bk.primary_guest_id, bk.corporate_account_id,
        formatDateISO(), nowIso, subtotal, discountTotal, taxTotal, serviceTotal, total,
        paid, status, req.user!.id, bk.currency, fxRate,
        String(prop.name_ar || ''), String(prop.tax_number || ''), String(prop.taxpayer_activity_code || ''), String(prop.branch_id || '0'),
        receiverType, receiverName, receiverTaxId, receiverAddress,
        randomUUID(), amountInWordsArabic(total, bk.currency)
      );

    const invId = Number(ins.lastInsertRowid);
    for (const c of charges) {
      const net = roundPiastre(c.total_amount - c.tax_amount);
      const lineTaxRate = c.tax_amount > 0 && net > 0 ? roundPiastre((c.tax_amount / net) * 100) : 0;
      await db.prepare(
        'INSERT INTO invoice_lines (invoice_id, folio_charge_id, description, quantity, unit_price, tax_amount, line_total, discount_amount, service_amount, tax_rate, item_code, item_type, unit_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        invId, c.id, c.description, c.quantity,
        c.charge_type === 'DISCOUNT' ? 0 : roundPiastre(c.quantity > 0 ? net / c.quantity : net),
        c.tax_amount, c.total_amount,
        c.charge_type === 'DISCOUNT' ? roundPiastre(Math.abs(Math.min(0, c.total_amount))) : 0,
        c.charge_type === 'SERVICE_CHARGE' ? net : 0,
        lineTaxRate, '', 'EGS', c.charge_type === 'ROOM' ? 'EA' : 'EA'
      );
    }
    return { invoiceId: invId, invoiceNumber: invNum, total, paid, status, legacyFxUnknown, disclaimerAr: ETA_DISCLAIMER_AR };
  });
  return { statusCode: 201, body: out };
  });
});

financeRouter.post('/invoices/:id/void-request', requireAuth, requirePermission('invoices.manage'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const invId = Number(req.params.id);
  const reason = String(req.body?.reason || '').trim();
  if (!reason) {
    res.status(400).json({ error: 'REASON_REQUIRED', message: 'اكتب سبب الإلغاء أولاً — السبب إجباري.' });
    return;
  }
  const out = await withTransaction(async () => {
    const inv = await db.prepare('SELECT * FROM invoices WHERE id = ? AND property_id = ?').get(invId, pid) as
      | { id: number; invoice_number: string; total_amount: number; booking_id: number | null; guest_id: number | null; status: string }
      | undefined;
    if (!inv || inv.status === 'VOIDED') throw new AccountingError('INVALID_INVOICE', 'Invoice cannot be voided', 409);
    await db.prepare("UPDATE invoices SET status = 'VOID_PENDING' WHERE id = ?").run(invId);
    return await createApprovalRequest(db, {
      propertyId: pid,
      operationType: 'INVOICE_VOID',
      entityType: 'INVOICE',
      entityId: invId,
      bookingId: inv.booking_id,
      guestId: inv.guest_id,
      amount: inv.total_amount,
      reason: `إلغاء فاتورة ${inv.invoice_number}: ${reason}`,
      payload: { invoiceId: invId },
      requestedBy: req.user!.id
    });
  });
  res.status(201).json(out);
});

// ===== ACCOUNTING =====
/** Chart-of-accounts structure changes are admin-only (SYSTEM_ADMIN / HOTEL_MANAGER). */
function assertCoaAdmin(req: AuthedRequest): void {
  const rc = req.user!.roleCode;
  if (rc !== 'SYSTEM_ADMIN' && rc !== 'HOTEL_MANAGER') {
    throw new AccountingError('COA_ADMIN_ONLY', 'إدارة دليل الحسابات (إضافة/تعديل/حذف) مقصورة على مدير النظام ومدير الفندق', 403);
  }
}

async function validateCoaParent(db: Db, propertyId: number, parentId: number | null, selfId?: number): Promise<void> {
  if (parentId === null || parentId === undefined) return;
  if (selfId !== undefined && parentId === selfId) {
    throw new AccountingError('INVALID_PARENT', 'لا يمكن أن يكون الحساب أبًا لنفسه');
  }
  const parent = await db
    .prepare('SELECT id, parent_id, is_postable FROM chart_of_accounts WHERE id = ? AND property_id = ?')
    .get(parentId, propertyId) as { id: number; parent_id: number | null; is_postable: number } | undefined;
  if (!parent) throw new AccountingError('INVALID_PARENT', 'الحساب الأب غير موجود', 404);
  if (parent.is_postable) {
    throw new AccountingError('INVALID_PARENT', 'الحساب الأب يجب أن يكون حسابًا رئيسيًا (غير قابل للترحيل عليه مباشرة)');
  }
  // Cycle guard: walk up from the parent; it must never reach selfId.
  let cursor: number | null = parent.parent_id;
  const seen = new Set<number>([parentId]);
  while (cursor !== null && cursor !== undefined) {
    if (selfId !== undefined && cursor === selfId) {
      throw new AccountingError('INVALID_PARENT', 'تعيين هذا الأب يخلق دورة في شجرة الحسابات');
    }
    if (seen.has(cursor)) break;
    seen.add(cursor);
    const row = await db.prepare('SELECT parent_id FROM chart_of_accounts WHERE id = ?').get(cursor) as
      | { parent_id: number | null }
      | undefined;
    cursor = row?.parent_id ?? null;
  }
}

financeRouter.get('/accounting/coa', requireAuth, requirePermission('accounting.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const accounts = await db.prepare('SELECT * FROM chart_of_accounts WHERE property_id = ? ORDER BY code ASC').all(pid);
  const costCenters = await db.prepare('SELECT * FROM cost_centers WHERE property_id = ? ORDER BY code ASC').all(pid);
  // QA 2026-12-27: the new year's periods must exist before its
  // first journal, or January is unclosable from this page.
  await ensureCurrentFiscalYears(db, pid);
  const periods = await db.prepare('SELECT * FROM fiscal_periods WHERE property_id = ? ORDER BY start_date DESC').all(pid);
  res.json({ accounts, costCenters, periods });
});

financeRouter.post('/accounting/coa', requireAuth, requirePermission('accounting.post_manual'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  assertCoaAdmin(req);
  const { code, nameAr, nameEn, accountType, isPostable, parentId } = req.body || {};
  const cleanCode = String(code || '').trim();
  const cleanNameAr = String(nameAr || '').trim();
  const cleanNameEn = String(nameEn || '').trim();
  if (!cleanCode || !cleanNameAr || !cleanNameEn) {
    throw new AccountingError('VALIDATION_ERROR', 'الكود والاسم العربي والاسم الإنجليزي مطلوبة');
  }
  if (!['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'].includes(String(accountType))) {
    throw new AccountingError('VALIDATION_ERROR', 'نوع الحساب غير صحيح');
  }
  const parent = parentId ? Number(parentId) : null;
  await validateCoaParent(db, pid, parent);
  const out = await withTransaction(async () => {
    const r = await db
      .prepare(
        'INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, parent_id, is_postable) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(pid, cleanCode, cleanNameAr, cleanNameEn, accountType, parent, isPostable ? true : false);
    const id = Number(r.lastInsertRowid);
    await writeAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'COA_ACCOUNT_CREATED',
      entityType: 'CHART_OF_ACCOUNTS',
      entityId: id,
      after: { code: cleanCode, nameAr: cleanNameAr, accountType, parentId: parent }
    });
    return { id };
  });
  res.status(201).json(out);
});

financeRouter.put('/accounting/coa/:id', requireAuth, requirePermission('accounting.post_manual'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  assertCoaAdmin(req);
  const id = Number(req.params.id);
  const { nameAr, nameEn, accountType, isPostable, parentId, isActive } = req.body || {};
  const out = await withTransaction(async () => {
    const acc = await db.prepare('SELECT * FROM chart_of_accounts WHERE id = ? AND property_id = ?').get(id, pid) as
      | { id: number; code: string; name_ar: string; name_en: string; account_type: string; system_role: string; is_postable: number; is_active: number; parent_id: number | null }
      | undefined;
    if (!acc) throw new AccountingError('NOT_FOUND', 'الحساب غير موجود', 404);
    // QA 2026-12-27: an invalid account type used to be stored when
    // the account had no lines yet (it then vanished from every
    // statement), and omitted isActive/parentId silently
    // reactivated a stopped account and detached its parent.
    if (accountType !== undefined && !['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE'].includes(String(accountType))) {
      throw new AccountingError('VALIDATION_ERROR', 'نوع الحساب غير صحيح');
    }
    for (const [k, v] of [['isPostable', isPostable], ['isActive', isActive]] as const) {
      if (v !== undefined && typeof v !== 'boolean') {
        throw new AccountingError('VALIDATION_ERROR', `${k} يجب أن يكون true أو false`);
      }
    }

    const hasLines = (await db.prepare('SELECT COUNT(*) AS cnt FROM journal_lines WHERE account_id = ?').get(id) as { cnt: number }).cnt > 0;

    // Type may only change while the account has never been posted to.
    if (accountType && accountType !== acc.account_type && hasLines) {
      throw new AccountingError('ACCOUNT_HAS_ENTRIES', 'لا يمكن تغيير نوع حساب لديه قيود محاسبية', 409);
    }
    // A posted-to account cannot become a non-postable header (its balance would vanish from the trial balance).
    if (isPostable === false && hasLines) {
      throw new AccountingError('ACCOUNT_HAS_ENTRIES', 'لا يمكن تحويل حساب لديه قيود إلى حساب رئيسي غير قابل للترحيل', 409);
    }
    // System-role accounts power the posting engine — they must stay active.
    if (isActive === false && acc.system_role) {
      throw new AccountingError('SYSTEM_ACCOUNT', `الحساب ${acc.code} حساب نظام (${acc.system_role}) ولا يمكن إيقافه`, 409);
    }

    const parent = parentId === undefined ? acc.parent_id : parentId === null || parentId === '' ? null : Number(parentId);
    await validateCoaParent(db, pid, parent, id);

    await db.prepare(
      `UPDATE chart_of_accounts
       SET name_ar = ?, name_en = ?, account_type = ?, is_postable = ?, parent_id = ?, is_active = ?
       WHERE id = ? AND property_id = ?`
    ).run(
      String(nameAr || '').trim() || acc.name_ar,
      String(nameEn || '').trim() || acc.name_en,
      accountType || acc.account_type,
      isPostable === undefined ? Boolean(acc.is_postable) : isPostable ? true : false,
      parent,
      isActive === undefined ? Boolean(acc.is_active) : isActive,
      id,
      pid
    );
    // name_ar / name_en fall back to the existing values when blank.
    await writeAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'COA_ACCOUNT_UPDATED',
      entityType: 'CHART_OF_ACCOUNTS',
      entityId: id,
      after: { code: acc.code, nameAr, nameEn, accountType, isPostable, parentId: parent, isActive }
    });
    return { id, ok: true };
  });
  res.json(out);
});

financeRouter.delete('/accounting/coa/:id', requireAuth, requirePermission('accounting.post_manual'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  assertCoaAdmin(req);
  const id = Number(req.params.id);
  const out = await withTransaction(async () => {
    const acc = await db.prepare('SELECT * FROM chart_of_accounts WHERE id = ? AND property_id = ?').get(id, pid) as
      | { id: number; code: string; system_role: string }
      | undefined;
    if (!acc) throw new AccountingError('NOT_FOUND', 'الحساب غير موجود', 404);
    if (acc.system_role) {
      throw new AccountingError('SYSTEM_ACCOUNT', `الحساب ${acc.code} حساب نظام (${acc.system_role}) ولا يمكن حذفه`, 409);
    }
    const lineCount = (await db.prepare('SELECT COUNT(*) AS cnt FROM journal_lines WHERE account_id = ?').get(id) as { cnt: number }).cnt;
    if (lineCount > 0) {
      throw new AccountingError('ACCOUNT_HAS_ENTRIES', `لا يمكن حذف الحساب ${acc.code} — لديه ${lineCount} قيد محاسبي`, 409);
    }
    const childCount = (await db.prepare('SELECT COUNT(*) AS cnt FROM chart_of_accounts WHERE parent_id = ?').get(id) as { cnt: number }).cnt;
    if (childCount > 0) {
      throw new AccountingError('ACCOUNT_HAS_CHILDREN', `لا يمكن حذف الحساب ${acc.code} — لديه ${childCount} حساب فرعي`, 409);
    }
    const boxCount = (await db.prepare('SELECT COUNT(*) AS cnt FROM cash_boxes WHERE account_id = ?').get(id) as { cnt: number }).cnt;
    const containerCount = (await db.prepare('SELECT COUNT(*) AS cnt FROM cash_containers WHERE account_id = ?').get(id) as { cnt: number }).cnt;
    if (boxCount > 0 || containerCount > 0) {
      throw new AccountingError('ACCOUNT_IN_USE', `لا يمكن حذف الحساب ${acc.code} — مرتبط بخزينة/حاوية مالية`, 409);
    }
    await db.prepare('DELETE FROM chart_of_accounts WHERE id = ? AND property_id = ?').run(id, pid);
    await writeAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'COA_ACCOUNT_DELETED',
      entityType: 'CHART_OF_ACCOUNTS',
      entityId: id,
      after: { code: acc.code }
    });
    return { id, ok: true };
  });
  res.json(out);
});

financeRouter.post('/accounting/periods/:id/close', requireAuth, requirePermission('accounting.close_period'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  // P1-6: a real close — TB-balanced check, no DRAFT journals in the
  // period, one closing journal (revenue/expense → retained earnings
  // 3102), then the period locks. The old bare flag flip is gone.
  const out = await closeFiscalPeriod(db, pid, id, req.user!.id, req.user!.username);
  res.json({ ok: true, ...out });
});

financeRouter.post('/accounting/periods/:id/reopen', requireAuth, requirePermission('accounting.close_period'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  // Re-opening is audit-logged and admin/manager-only; the closing
  // journal stays — re-opening only allows new corrective entries.
  const out = await reopenFiscalPeriod(db, pid, id, req.user!.id, req.user!.username, String(req.body?.reason || ''));
  res.json({ ok: true, ...out });
});

financeRouter.get('/accounting/close-preview/:id', requireAuth, requirePermission('accounting.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const out = await getClosePreview(db, req.user!.propertyId, Number(req.params.id));
  res.json(out);
});

financeRouter.get('/accounting/journals', requireAuth, requirePermission('accounting.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const startDate = req.query.startDate ? String(req.query.startDate) : '';
  const endDate = req.query.endDate ? String(req.query.endDate) : '';
  const accountId = Number(req.query.accountId || 0);
  const sourceModule = req.query.sourceModule ? String(req.query.sourceModule) : '';
  const status = req.query.status ? String(req.query.status) : '';
  // P1-9: server-side pagination + free-text search (description /
  // reference / entry number / source id). Numbered pages in the UI.
  const q = req.query.q ? String(req.query.q).trim() : '';
  const { limit, page, offset } = pageParams(req.query as Record<string, unknown>, { defaultLimit: 25, maxLimit: 500 });

  const where = ['je.property_id = ?'];
  const params: (string | number)[] = [pid];
  if (startDate) { where.push('je.entry_date >= ?'); params.push(startDate); }
  if (endDate) { where.push('je.entry_date <= ?'); params.push(endDate); }
  if (sourceModule) { where.push('je.source_module = ?'); params.push(sourceModule); }
  if (status) { where.push('je.status = ?'); params.push(status); }
  if (accountId) {
    where.push('EXISTS (SELECT 1 FROM journal_lines jl2 WHERE jl2.journal_entry_id = je.id AND jl2.account_id = ?)');
    params.push(accountId);
  }
  if (q) {
    where.push("(lower(je.description) LIKE lower(?) ESCAPE '\\' OR lower(je.reference_number) LIKE lower(?) ESCAPE '\\' OR lower(je.entry_number) LIKE lower(?) ESCAPE '\\' OR lower(je.source_id) LIKE lower(?) ESCAPE '\\')");
    const like = `%${escapeLike(q)}%`;
    params.push(like, like, like, like);
  }

  const totalRow = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM journal_entries je WHERE ${where.join(' AND ')}`)
    .get(...params) as { cnt: number };
  const total = Number(totalRow?.cnt || 0);

  const entries = await db
    .prepare(
      `SELECT je.*, u.full_name AS created_by_name, u2.full_name AS approved_by_name,
              ar.request_number AS approval_request_number, ar.status AS approval_status
       FROM journal_entries je LEFT JOIN users u ON u.id = je.created_by
       LEFT JOIN users u2 ON u2.id = je.approved_by
       LEFT JOIN approval_requests ar ON ar.id = je.approval_request_id
       WHERE ${where.join(' AND ')} ORDER BY je.id DESC LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset) as Array<{ id: number }>;

  const enriched = await Promise.all(entries.map(async (e) => ({
    ...e,
    lines: await db
      .prepare(
        `SELECT jl.*, coa.code AS account_code, coa.name_ar AS account_name_ar, coa.name_en AS account_name_en,
                cc.code AS cost_center_code, cc.name_ar AS cost_center_name_ar
         FROM journal_lines jl JOIN chart_of_accounts coa ON coa.id = jl.account_id
         LEFT JOIN cost_centers cc ON cc.id = jl.cost_center_id
         WHERE jl.journal_entry_id = ?`
      )
      .all(e.id)
  })));
  res.json({ journals: enriched, total, page, pages: Math.max(1, Math.ceil(total / limit)), limit });
});

// Item 5 — Transactions Center (read-only): one filterable view over the
// existing journal entries. Same permission as the GL / owner view
// (accounting.view): whoever can see the ledger can see the center.
// Derived fields (activity from source_module, cash box from the lines'
// accounts, pending age from created_at) are computed at read time —
// no migration. There is deliberately NO POST/PUT/DELETE for this
// center: approval stays in the Approvals Center and expenses stay on
// their own page with their own approval workflow.
financeRouter.get('/accounting/transactions', requireAuth, requirePermission('accounting.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const startDate = req.query.startDate ? String(req.query.startDate) : '';
  const endDate = req.query.endDate ? String(req.query.endDate) : '';
  const status = req.query.status ? String(req.query.status) : '';
  const type = req.query.type ? String(req.query.type) : ''; // 'manual' | 'system'
  const cashBoxId = Number(req.query.cashBoxId || 0);
  const activity = req.query.activity ? String(req.query.activity) : '';
  const pendingAge = req.query.pendingAge ? String(req.query.pendingAge) : ''; // 'lt2' | '2-5' | 'gt5'
  const q = req.query.q ? String(req.query.q).trim() : '';
  const { limit, page, offset } = pageParams(req.query as Record<string, unknown>, { defaultLimit: 15, maxLimit: 100 });

  const where = ['je.property_id = ?'];
  const params: (string | number)[] = [pid];
  if (startDate) { where.push('je.entry_date >= ?'); params.push(startDate); }
  if (endDate) { where.push('je.entry_date <= ?'); params.push(endDate); }
  if (status) {
    if (!isTransactionStatus(status)) return res.status(400).json({ error: 'INVALID_STATUS' });
    where.push('je.status = ?'); params.push(status);
  }
  if (type === 'manual') { where.push('je.is_manual = true'); }
  else if (type === 'system') { where.push('je.is_manual = false'); }
  else if (type) { return res.status(400).json({ error: 'INVALID_TYPE' }); }
  if (cashBoxId) {
    // Cash box = any box whose GL account appears on the entry's lines.
    where.push(`EXISTS (SELECT 1 FROM journal_lines jl2 JOIN cash_boxes cb2 ON cb2.account_id = jl2.account_id
                        WHERE jl2.journal_entry_id = je.id AND cb2.id = ? AND cb2.property_id = ?)`);
    params.push(cashBoxId, pid);
  }
  if (activity) {
    if (!isKnownActivity(activity)) return res.status(400).json({ error: 'INVALID_ACTIVITY' });
    if (activity === 'OTHER') {
      where.push(`je.source_module NOT IN (${MAPPED_SOURCE_MODULES.map(() => '?').join(',')})`);
      params.push(...MAPPED_SOURCE_MODULES);
    } else {
      const modules = sourceModulesForActivity(activity) || [];
      where.push(`je.source_module IN (${modules.map(() => '?').join(',')})`);
      params.push(...modules);
    }
  }
  if (pendingAge) {
    // Pending age only exists for DRAFT (pending) entries: whole days
    // since created_at. Selecting a bucket implies pending entries.
    if (!isPendingAgeBucket(pendingAge)) return res.status(400).json({ error: 'INVALID_PENDING_AGE' });
    // Whole days since created_at, as created_at ranges (julianday
    // is SQLite-only): age < 2 <=> created_at > now-2d; 2-5 <=>
    // now-6d < created_at <= now-2d; > 5 <=> created_at <= now-6d.
    const nowMs = Date.now();
    const daysAgoIso = (d: number) => new Date(nowMs - d * 86400000).toISOString();
    where.push(`je.status = 'DRAFT'`);
    if (pendingAge === 'lt2') { where.push('je.created_at > ?'); params.push(daysAgoIso(2)); }
    else if (pendingAge === '2-5') { where.push('je.created_at > ? AND je.created_at <= ?'); params.push(daysAgoIso(6), daysAgoIso(2)); }
    else { where.push('je.created_at <= ?'); params.push(daysAgoIso(6)); }
  }
  if (q) {
    where.push("(lower(je.description) LIKE lower(?) ESCAPE '\\' OR lower(je.reference_number) LIKE lower(?) ESCAPE '\\' OR lower(je.entry_number) LIKE lower(?) ESCAPE '\\' OR lower(je.source_id) LIKE lower(?) ESCAPE '\\' OR lower(u.full_name) LIKE lower(?) ESCAPE '\\')");
    const like = `%${escapeLike(q)}%`;
    params.push(like, like, like, like, like);
  }

  const totalRow = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM journal_entries je LEFT JOIN users u ON u.id = je.created_by WHERE ${where.join(' AND ')}`)
    .get(...params) as { cnt: number };
  const total = Number(totalRow?.cnt || 0);

  const entries = await db
    .prepare(
      `SELECT je.*, u.full_name AS created_by_name, u2.full_name AS approved_by_name,
              ar.request_number AS approval_request_number, ar.status AS approval_status
       FROM journal_entries je LEFT JOIN users u ON u.id = je.created_by
       LEFT JOIN users u2 ON u2.id = je.approved_by
       LEFT JOIN approval_requests ar ON ar.id = je.approval_request_id
       WHERE ${where.join(' AND ')} ORDER BY je.entry_date DESC, je.id DESC LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset) as Array<{ id: number; status: string; source_module: string; created_at: string }>;

  // Cash box per account (a box's GL account on a line => that box).
  const boxRows = await db
    .prepare('SELECT id, code, name_ar, account_id FROM cash_boxes WHERE property_id = ? AND is_active = true')
    .all(pid) as Array<{ id: number; code: string; name_ar: string; account_id: number }>;
  const boxByAccount = new Map<number, { id: number; code: string; name_ar: string }>();
  for (const b of boxRows) boxByAccount.set(b.account_id, { id: b.id, code: b.code, name_ar: b.name_ar });

  // created_at arrives as ISO (pg timestamptz) or legacy SQLite
  // space-format 'YYYY-MM-DD HH:MM:SS' (UTC) — normalise to UTC ms,
  // same rule as rateAgeHours in fxService.
  const parseTimestampMs = (s: string): number => {
    let t = String(s || '').trim();
    if (!t.includes('T')) t = t.replace(' ', 'T');
    if (!/[Zz]$/.test(t) && !/[+-]\d{2}:?\d{2}$/.test(t)) t += 'Z';
    return new Date(t).getTime();
  };

  const enriched = await Promise.all(entries.map(async (e) => {
    const lines = await db
      .prepare(
        `SELECT jl.*, coa.code AS account_code, coa.name_ar AS account_name_ar, coa.name_en AS account_name_en,
                cc.code AS cost_center_code, cc.name_ar AS cost_center_name_ar
         FROM journal_lines jl JOIN chart_of_accounts coa ON coa.id = jl.account_id
         LEFT JOIN cost_centers cc ON cc.id = jl.cost_center_id
         WHERE jl.journal_entry_id = ?`
      )
      .all(e.id) as Array<{ account_id: number }>;
    const seen = new Map<number, { id: number; code: string; name_ar: string }>();
    for (const l of lines) {
      const box = boxByAccount.get(l.account_id);
      if (box && !seen.has(box.id)) seen.set(box.id, box);
    }
    return {
      ...e,
      lines,
      activity: activityOf(e.source_module),
      cash_boxes: [...seen.values()],
      // Pending age is only meaningful while the entry is pending.
      // Whole days since created_at, computed in JS (julianday is
      // SQLite-only); trunc matches SQLite CAST AS INTEGER.
      pending_age_days: e.status === 'DRAFT' ? Math.trunc((Date.now() - parseTimestampMs(e.created_at)) / 86400000) : null
    };
  }));
  res.json({
    transactions: enriched,
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
    limit,
    cashBoxes: boxRows.map((b) => ({ id: b.id, code: b.code, name_ar: b.name_ar }))
  });
});

financeRouter.post('/accounting/journals', requireAuth, requirePermission('accounting.post_manual'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const { entryDate, description, referenceNumber, lines } = req.body || {};
    // QA 2026-12-28: a manual journal dated 2099 was accepted as a
    // draft (and even created the 2099 fiscal year). A journal
    // records what already happened — future dates are refused.
    const entryDateStr = String(entryDate || '').slice(0, 10);
    if (entryDateStr && entryDateStr > (await businessToday(db, req.user!.propertyId))) {
      throw new AccountingError('INVALID_DATE', `تاريخ القيد ${entryDateStr} في المستقبل — القيد اليدوي يُسجَّل بتاريخ اليوم أو تاريخ فات`, 400);
    }
    // Night-audit lock (QA 2026-12-24): a manual journal may not be
    // dated into a closed day — neither created as draft nor approved
    // later (approval re-checks the entry date).
    await assertDayOpen(db, req.user!.propertyId, String(entryDate || (await businessToday(db, req.user!.propertyId))).slice(0, 10));
    const cleanLines = (Array.isArray(lines) ? lines : []).map((l: Record<string, unknown>) => ({
      accountId: Number(l.accountId),
      costCenterId: l.costCenterId ? Number(l.costCenterId) : null,
      debit: parseStrictMoney(l.debit ?? 0, { allowZero: true }) ?? (() => { throw new AccountingError('INVALID_AMOUNT', 'مدين كل سطر في القيد يجب أن يكون رقمًا عاديًا صفرًا أو أكبر وبالقرش بالضبط', 400); })(),
      credit: parseStrictMoney(l.credit ?? 0, { allowZero: true }) ?? (() => { throw new AccountingError('INVALID_AMOUNT', 'دائن كل سطر في القيد يجب أن يكون رقمًا عاديًا صفرًا أو أكبر وبالقرش بالضبط', 400); })(),
      description: String(l.description || description || '')
    }));
    // G4: a manual journal is created DRAFT — it posts NOTHING until
    // a different user approves it in the Approvals Center. The
    // creator can never approve their own journal (SoD, server-side).
    const out = await postJournalEntry(db, {
      propertyId: req.user!.propertyId,
      entryDate,
      sourceModule: 'MANUAL',
      referenceNumber,
      description,
      isManual: true,
      status: 'DRAFT',
      createdBy: req.user!.id,
      lines: cleanLines
    });
    const totalAmount = out.totalDebit;
    const approval = await createApprovalRequest(db, {
      propertyId: req.user!.propertyId,
      operationType: 'MANUAL_JOURNAL',
      entityType: 'MANUAL_JOURNAL',
      entityId: out.id,
      amount: totalAmount,
      currency: await getBaseCurrency(db, req.user!.propertyId),
      reason: String(description || 'قيد يدوي'),
      payload: {
        journalEntryId: out.id,
        entryNumber: out.entryNumber,
        description: String(description || ''),
        lines: cleanLines.map((l) => ({ accountId: l.accountId, debit: l.debit, credit: l.credit }))
      },
      requestedBy: req.user!.id
    });
    await db.prepare('UPDATE journal_entries SET approval_request_id = ? WHERE id = ?').run(approval.id, out.id);
    await writeAuditLog(db, {
      propertyId: req.user!.propertyId,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'MANUAL_JOURNAL_CREATED',
      entityType: 'JOURNAL_ENTRY',
      entityId: out.id,
      after: { entryNumber: out.entryNumber, totalDebit: out.totalDebit, approvalRequestNumber: approval.requestNumber, status: 'DRAFT' }
    });
    return {
      statusCode: 201,
      body: { ...out, approvalRequestId: approval.id, approvalRequestNumber: approval.requestNumber }
    };
  });
});

financeRouter.post('/accounting/journals/:id/reverse', requireAuth, requirePermission('accounting.post_manual'), async (req: AuthedRequest, res) => {
  const db = getDb(); const pid = req.user!.propertyId; const reason = String(req.body?.reason || '').trim();
  if (reason.length < 3) throw new AccountingError('REASON_REQUIRED', 'سبب عكس القيد مطلوب — اكتب السبب أولاً', 400);
  if (!['HOTEL_MANAGER','SYSTEM_ADMIN'].includes(req.user!.roleCode)) {
    const je = await db.prepare('SELECT entry_number, status FROM journal_entries WHERE id=? AND property_id=?').get(Number(req.params.id), pid) as {entry_number:string;status:string}|undefined;
    if (!je) throw new AccountingError('NOT_FOUND', 'القيد غير موجود', 404);
    if (je.status === 'REVERSED') throw new AccountingError('ALREADY_REVERSED', 'تم عكس هذا القيد بالفعل', 409);
    const amt = await db.prepare('SELECT COALESCE(SUM(debit),0) AS t FROM journal_lines WHERE journal_entry_id=?').get(Number(req.params.id)) as {t:number};
    const dup = await db.prepare(`SELECT id FROM approval_requests WHERE property_id=? AND operation_type='JOURNAL_REVERSAL' AND entity_id=? AND status='PENDING_APPROVAL'`).get(pid, String(req.params.id));
    if (dup) throw new AccountingError('APPROVAL_PENDING', 'يوجد طلب اعتماد معلّق لعكس هذا القيد — انتظر قرار المدير', 409);
    const approval = await createApprovalRequest(db, { propertyId: pid, operationType:'JOURNAL_REVERSAL', entityType:'JOURNAL_ENTRY', entityId:Number(req.params.id), amount:Number(amt.t||0), currency: await getBaseCurrency(db,pid), reason:`عكس قيد ${je.entry_number} — ${reason}`, payload:{ journalEntryId:Number(req.params.id), entryNumber:je.entry_number, reason }, requestedBy:req.user!.id });
    res.status(202).json({ ok:true, pendingApproval:true, approvalRequestId:approval.id, requestNumber:approval.requestNumber, message:'أُرسل طلب عكس القيد لاعتماد المدير — لم يُعكس شيء بعد' });
    return;
  }
  const out = await withTransaction(async () =>
    await reverseJournalEntry(db, pid, Number(req.params.id), req.user!.id, req.user!.username, reason)
  );
  res.json(out);
});

financeRouter.get('/accounting/trial-balance', requireAuth, requirePermission('accounting.view'), async (req: AuthedRequest, res) => {
  const tb = await getTrialBalance(
    getDb(),
    req.user!.propertyId,
    req.query.startDate ? String(req.query.startDate) : undefined,
    req.query.endDate ? String(req.query.endDate) : undefined
  );
  res.json(tb);
});

financeRouter.get('/accounting/statements', requireAuth, requirePermission('accounting.view'), async (req: AuthedRequest, res) => {
  const statements = await getFinancialStatements(
    getDb(),
    req.user!.propertyId,
    req.query.startDate ? String(req.query.startDate) : undefined,
    req.query.endDate ? String(req.query.endDate) : undefined
  );
  res.json(statements);
});

financeRouter.get('/accounting/ledger', requireAuth, requirePermission('accounting.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const accountId = Number(req.query.accountId || 0);
  const startDate = req.query.startDate ? String(req.query.startDate) : '';
  const endDate = req.query.endDate ? String(req.query.endDate) : '';
  const { limit, page, offset } = pageParams(req.query as Record<string, unknown>, { defaultLimit: 50, maxLimit: 300 });

  const where = ['je.property_id = ?', "je.status IN ('POSTED','REVERSED')"];
  const params: (string | number)[] = [pid];
  if (accountId) { where.push('jl.account_id = ?'); params.push(accountId); }
  if (startDate) { where.push('je.entry_date >= ?'); params.push(startDate); }
  if (endDate) { where.push('je.entry_date <= ?'); params.push(endDate); }

  // Opening balance: net of everything before the range (drafts excluded).
  let openingBalance = 0;
  if (startDate && accountId) {
    const row = await db
      .prepare(
        `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS net FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.journal_entry_id
         WHERE je.property_id = ? AND jl.account_id = ? AND je.status IN ('POSTED','REVERSED') AND je.entry_date < ?`
      )
      .get(pid, accountId, startDate) as { net: number };
    openingBalance = roundMoney(row.net);
  }
  const totalRow = await db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM journal_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id WHERE ${where.join(' AND ')}`
    )
    .get(...params) as { cnt: number };
  const total = Number(totalRow?.cnt || 0);

  const rows = await db
    .prepare(
      `SELECT jl.*, je.entry_number, je.entry_date, je.description AS entry_description, je.source_module, je.status,
              coa.code AS account_code, coa.name_ar AS account_name_ar
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE ${where.join(' AND ')}
       ORDER BY je.entry_date ASC, je.id ASC, jl.id ASC LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset) as Array<{ debit: number; credit: number; entry_date: string; journal_entry_id: number; id: number }>;

  // Running balance across ALL lines up to this page (not just the
  // page): the balance at the page start is the opening balance plus
  // every line sorting before the page's first line, by
  // (entry_date, entry id, line id).
  let running = openingBalance;
  if (offset > 0 && rows.length > 0) {
    const first = rows[0] as { entry_date: string; journal_entry_id: number; id: number };
    const before = await db
      .prepare(
        `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS net FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.journal_entry_id
         WHERE ${where.join(' AND ')} AND (je.entry_date, je.id, jl.id) < (?, ?, ?)`
      )
      .get(...params, first.entry_date, first.journal_entry_id, first.id) as { net: number };
    running = roundMoney(openingBalance + (before?.net || 0));
  }
  const lines = rows.map((r) => {
    running = roundMoney(running + (Number(r.debit || 0) - Number(r.credit || 0)));
    return { ...r, running_balance: running };
  });
  res.json({ lines, openingBalance, total, page, pages: Math.max(1, Math.ceil(total / limit)), limit });
});

// P1-1: monthly P&L (month columns, last N months).
financeRouter.get('/accounting/monthly-pnl', requireAuth, requirePermission('accounting.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const months = clampPaginationInt(req.query.months, 12, 1, 24);
  res.json(await getMonthlyPnL(db, req.user!.propertyId, months));
});

// P1-3: AR aging by party.
financeRouter.get('/accounting/ar-aging', requireAuth, requirePermission('accounting.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(await getArAging(db, req.user!.propertyId));
});

// P1-2: department P&L from cost centers on journal lines.
financeRouter.get('/accounting/department-pnl', requireAuth, requirePermission('accounting.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const out = await getDepartmentPnL(
    db,
    req.user!.propertyId,
    req.query.startDate ? String(req.query.startDate) : undefined,
    req.query.endDate ? String(req.query.endDate) : undefined,
    req.query.costCenterId ? Number(req.query.costCenterId) : undefined
  );
  res.json(out);
});

// P1-4: GL-cash vs container drift report.
financeRouter.get('/accounting/cash-drift', requireAuth, requirePermission('accounting.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(await getCashDrift(db, req.user!.propertyId));
});

// Item 10 (GAP §10) — owner view: liquidity distribution + financial
// tasks. One read-only endpoint over data that already exists; the
// numbers come from the same portion/drift source as the Cash page,
// so they cannot disagree with it.
financeRouter.get('/accounting/owner-tasks', requireAuth, requirePermission('accounting.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(await getOwnerOverview(db, req.user!.propertyId, req.user!));
});

// P1-13: GL integrity — orphan journal headers (zero lines).
financeRouter.get('/accounting/integrity', requireAuth, requirePermission('accounting.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  res.json(await checkJournalIntegrity(db, req.user!.propertyId));
});

// P1-7 (a): settle channel commission payable (2110) — Dr 2110 / Cr
// container. The payable is only ever credited at check-in; this is
// the flow that pays it down, against the channel's monthly statement.
financeRouter.post('/accounting/commission-payable/settle', requireAuth, requirePermission('accounting.post_manual'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const base = await getBaseCurrency(db, pid);
  const b = (req.body || {}) as Record<string, unknown>;
  const amount = parseStrictMoney(b.amount);
  const containerId = Number(b.containerId || 0);
  const channelId = b.channelId ? Number(b.channelId) : null;
  const reference = String(b.reference || '').trim();
  const notes = String(b.notes || '').trim();
  if (amount === null) {
    throw new AccountingError('AMOUNT_INVALID', 'مبلغ التسوية يجب أن يكون أكبر من صفر وبالقرش بالضبط', 400);
  }
  if (!containerId) throw new AccountingError('VALIDATION_ERROR', 'اختر الحاوية التي ستُدفع منها العمولة', 400);
  if (!reference) throw new AccountingError('VALIDATION_ERROR', 'المرجع (رقم كشف القناة / التحويل) مطلوب', 400);
  const dupRef = await db.prepare(`SELECT id FROM journal_entries WHERE property_id=? AND source_module='CHANNELS' AND reference_number=? AND status IN ('POSTED','REVERSED')`).get(pid, reference);
  if (dupRef) throw new AccountingError('DUPLICATE_REFERENCE', 'هذا المرجع مسجل بالفعل لتسوية عمولة — لا تكرر التسوية', 409);
  if (!['HOTEL_MANAGER','SYSTEM_ADMIN','ACCOUNTING_MANAGER'].includes(req.user!.roleCode)) {
    const dup = await db.prepare(`SELECT id FROM approval_requests WHERE property_id=? AND operation_type='CHANNEL_COMMISSION_SETTLE' AND status='PENDING_APPROVAL' AND payload_json LIKE ? ESCAPE '\\'`).get(pid, `%"reference":"${escapeLike(reference.replace(/"/g,''))}"%`);
    if (dup) throw new AccountingError('APPROVAL_PENDING', 'يوجد طلب اعتماد معلّق لتسوية عمولة بهذا المرجع', 409);
    const approval = await createApprovalRequest(db, { propertyId:pid, operationType:'CHANNEL_COMMISSION_SETTLE', entityType:'CHANNEL_COMMISSION', entityId:reference, amount, currency:base, reason:`تسوية عمولات قناة ${amount} ${base} — مرجع ${reference}`, payload:{ amount, containerId, channelId, reference, notes }, requestedBy:req.user!.id });
    res.status(202).json({ ok:true, pendingApproval:true, approvalRequestId:approval.id, requestNumber:approval.requestNumber, message:'أُرسل طلب تسوية العمولة لاعتماد المدير — لم يُدفع شيء بعد' });
    return;
  }
  const out = await withTransaction(async () => {
    const payableId = await getAccountIdByRole(db, pid, 'CHANNEL_COMMISSION_PAYABLE');
    const payableRow = await db
      .prepare(
        `SELECT COALESCE(SUM(jl.credit - jl.debit), 0) AS balance FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.journal_entry_id
         WHERE jl.account_id = ? AND je.property_id = ? AND je.status IN ('POSTED','REVERSED')`
      )
      .get(payableId, pid) as { balance: number };
    const payableBalance = roundMoney(payableRow.balance);
    if (amount > payableBalance) {
      throw new AccountingError(
        'INSUFFICIENT_PAYABLE',
        `مبلغ التسوية (${amount} ${base}) أكبر من رصيد العمولات المستحقة (${payableBalance} ${base})`,
        409
      );
    }
    const container = await getContainerOrThrow(db, pid, containerId);
    await assertContainerCurrency(db, pid, container, base);
    const channel = channelId
      ? (await db.prepare('SELECT name_ar FROM channels WHERE id = ? AND property_id = ?').get(channelId, pid) as { name_ar: string } | undefined)
      : undefined;
    if (channelId && !channel) throw new AccountingError('NOT_FOUND', 'القناة غير موجودة', 404);
    const je = await postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'CHANNELS',
      sourceId: channelId ?? 'COMMISSION_SETTLE',
      referenceNumber: reference,
      description: `تسوية عمولات مستحقة${channel ? ` — ${channel.name_ar}` : ''}: ${amount} ${base}${notes ? ` — ${notes}` : ''}`,
      createdBy: req.user!.id,
      approvedBy: req.user!.id,
      lines: [
        { accountId: payableId, debit: amount, credit: 0, description: `تسوية عمولة ${reference}`, partyType: 'CHANNEL', partyId: channelId },
        { accountId: container.account_id, debit: 0, credit: amount, description: `دفع عمولة من ${container.name_ar}`, partyType: 'CHANNEL', partyId: channelId }
      ]
    });
    await applyContainerDelta(db, pid, container, -amount, {
      txType: 'WITHDRAWAL',
      boxTxType: 'PAYMENT',
      description: `تسوية عمولات مستحقة ${reference} — ${amount} ${base}`,
      journalEntryId: je.id,
      referenceType: 'COMMISSION_SETTLEMENT',
      referenceId: reference,
      userId: req.user!.id
    });
    await writeAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'COMMISSION_PAYABLE_SETTLED',
      entityType: 'JOURNAL_ENTRY',
      entityId: je.id,
      after: { journalNumber: je.entryNumber, amount, channelId, reference, remainingPayable: roundMoney(payableBalance - amount) }
    });
    return { journalEntryId: je.id, journalNumber: je.entryNumber, amount, remainingPayable: roundMoney(payableBalance - amount) };
  });
  res.status(201).json(out);
});

// ===== CASH & BANKS — HIERARCHY =====
/**
 * Cashbox hierarchy model (migration 011):
 * - A box may have parent_box_id pointing at a ROOT box only (max 2
 *   levels). A sub-box belongs to one owning department; a shared
 *   wallet (is_shared=1) is linked to several departments via
 *   cash_box_departments, with is_default marking its owning department.
 * - WALLETS ARE NOT A box_type: box_type stays in
 *   ('CASH','BANK','POS_SETTLEMENT'). A wallet is a cash_boxes row with
 *   box_type='BANK' and provider set (INSTAPAY, VODAFONE_CASH, ...).
 *   kind = provider ? 'WALLET' : box_type — computed, never stored.
 * - TOTALS (no double-count, ever): grand_total sums every ACTIVE box
 *   row exactly once. A per-parent group total is the parent's own
 *   balance + all its descendants, each once. A per-department total
 *   counts a shared wallet ONLY under its default department, even
 *   though the wallet is LISTED under every linked department (flagged
 *   shared). Summing department totals therefore equals grand_total
 *   (for boxes with a department; boxes with no department are listed
 *   separately as unassigned).
 */
export const CASHBOX_DEPARTMENTS = ['FRONT_DESK', 'FB', 'LAUNDRY', 'ROOMS', 'TOURS', 'ADMIN'] as const;
export const CASHBOX_PROVIDERS = ['INSTAPAY', 'VODAFONE_CASH', 'ORANGE_CASH', 'BANK'] as const;

type CashBoxRow = {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  box_type: string;
  currency: string;
  account_id: number;
  account_code?: string;
  account_name_ar?: string;
  opening_balance: number;
  current_balance: number;
  pending_amount: number;
  is_active: number;
  parent_box_id: number | null;
  department: string;
  provider: string;
  account_ref: string;
  is_shared: number;
};

function cashBoxKind(row: { box_type: string; provider: string }): string {
  return row.provider ? 'WALLET' : row.box_type;
}

async function setBoxDepartments(db: Db, propertyId: number, boxId: number, departments: string[], defaultDept: string) {
  await db.prepare('DELETE FROM cash_box_departments WHERE property_id = ? AND cash_box_id = ?').run(propertyId, boxId);
  for (const dept of departments) {
    await db.prepare('INSERT INTO cash_box_departments (property_id, cash_box_id, department, is_default) VALUES (?, ?, ?, ?)').run(
      propertyId, boxId, dept, dept === defaultDept ? true : false
    );
  }
}

export function computeCashTotals(
  boxes: Array<CashBoxRow & { departments: Array<{ department: string; is_default: number }>; current_balance_base?: number; fx_unconverted?: number }>,
  baseCurrency?: string
) {
  const active = boxes.filter((b) => b.is_active);
  // Every total below is in the base currency: current_balance_base is
  // the box balance converted at the latest stored rate (or the raw
  // balance for base-currency boxes).
  const bal = (b: (typeof active)[number]) => b.current_balance_base ?? b.current_balance;
  const grandTotal = roundMoney(active.reduce((s, b) => s + bal(b), 0));
  const byId = new Map(active.map((b) => [b.id, b]));
  const descendants = (rootId: number): Array<typeof active[number]> => {
    const out: Array<typeof active[number]> = [];
    const walk = (id: number) => {
      for (const b of active) {
        if (b.parent_box_id === id) { out.push(b); walk(b.id); }
      }
    };
    walk(rootId);
    return out;
  };
  const groupTotals = active
    .filter((b) => b.parent_box_id === null || b.parent_box_id === undefined)
    .map((root) => {
      const members = [root, ...descendants(root.id)];
      return {
        parent_box_id: root.id,
        parent_code: root.code,
        parent_name_ar: root.name_ar,
        kind: cashBoxKind(root),
        total: roundMoney(members.reduce((s, b) => s + bal(b), 0)),
        box_ids: members.map((b) => b.id)
      };
    });
  // Department totals: a shared wallet counts ONLY under its default
  // department. It is still listed under every linked department.
  const deptTotals = CASHBOX_DEPARTMENTS.map((dept) => {
    const listed = active.filter((b) => b.departments.some((d) => d.department === dept));
    const counted = active.filter((b) => {
      if (!b.departments.some((d) => d.department === dept)) return false;
      if (!b.is_shared) return true;
      const def = b.departments.find((d) => Boolean(d.is_default));
      return (def?.department || b.department) === dept;
    });
    return {
      department: dept,
      total: roundMoney(counted.reduce((s, b) => s + bal(b), 0)),
      shared_total: roundMoney(
        listed.filter((b) => b.is_shared).reduce((s, b) => s + bal(b), 0)
      ),
      box_ids: listed.map((b) => b.id),
      counted_box_ids: counted.map((b) => b.id),
      shared_box_ids: listed.filter((b) => b.is_shared).map((b) => b.id)
    };
  });
  const unassigned = active.filter((b) => b.departments.length === 0);
  return {
    grand_total: grandTotal,
    totals_currency: baseCurrency || '',
    fx_unconverted_box_ids: active.filter((b) => b.fx_unconverted).map((b) => b.id),
    total_cash: roundMoney(active.filter((b) => cashBoxKind(b) === 'CASH').reduce((s, b) => s + bal(b), 0)),
    total_banks: roundMoney(active.filter((b) => cashBoxKind(b) === 'BANK').reduce((s, b) => s + bal(b), 0)),
    total_wallets: roundMoney(active.filter((b) => cashBoxKind(b) === 'WALLET').reduce((s, b) => s + bal(b), 0)),
    total_pos: roundMoney(active.filter((b) => cashBoxKind(b) === 'POS_SETTLEMENT').reduce((s, b) => s + bal(b), 0)),
    total_pending: roundMoney(active.reduce((s, b) => s + (b.pending_amount || 0), 0)),
    group_totals: groupTotals,
    department_totals: deptTotals,
    unassigned_total: roundMoney(unassigned.reduce((s, b) => s + bal(b), 0)),
    unassigned_box_ids: unassigned.map((b) => b.id)
  };
}

export async function enrichCashBoxes(db: Db, propertyId: number) {
  const boxes = await db
    .prepare(
      `SELECT cb.*, coa.code AS account_code, coa.name_ar AS account_name_ar,
              (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.cash_box_id = cb.id AND p.status = 'PENDING_APPROVAL') AS pending_amount
       FROM cash_boxes cb
       JOIN chart_of_accounts coa ON coa.id = cb.account_id
       WHERE cb.property_id = ? ORDER BY cb.id ASC`
    )
    .all(propertyId) as CashBoxRow[];
  const base = await getBaseCurrency(db, propertyId);
  // QA31 (perf): departments for every box in ONE query and one FX
  // lookup per distinct foreign currency (was 1 + 1-2 queries PER
  // box). Same rows, same per-box order (is_default DESC, department
  // ASC), same fallback when a box has no department links.
  const deptLinks = await db
    .prepare('SELECT cash_box_id, department, is_default FROM cash_box_departments WHERE property_id = ? ORDER BY cash_box_id ASC, is_default DESC, department ASC')
    .all(propertyId) as Array<{ cash_box_id: number; department: string; is_default: number }>;
  const deptsByBox = new Map<number, Array<{ department: string; is_default: number }>>();
  for (const l of deptLinks) {
    const list = deptsByBox.get(Number(l.cash_box_id)) ?? [];
    list.push({ department: l.department, is_default: l.is_default });
    deptsByBox.set(Number(l.cash_box_id), list);
  }
  const fxByCurrency = new Map<string, number | null>();
  for (const cur of new Set(boxes.map((b) => String(b.currency || '').toUpperCase()).filter((c) => c && c !== base.toUpperCase()))) {
    const stored = await getStoredRate(db, propertyId, cur, base);
    fxByCurrency.set(cur, stored ? stored.rate : null);
  }
  return boxes.map((b) => {
    // Totals are always expressed in the hotel base currency. A box in
    // another currency is converted at the latest stored rate; summing
    // raw balances 1:1 (e.g. 100 USD as 100 EGP) is the same mixing bug
    // as the old FX payment preview. If no rate is stored the raw
    // balance is kept but flagged, so the UI can warn instead of
    // silently mis-adding.
    let balanceBase = roundMoney(b.current_balance);
    let fxUnconverted = false;
    if (b.currency && b.currency.toUpperCase() !== base.toUpperCase()) {
      const rate = fxByCurrency.get(b.currency.toUpperCase());
      if (rate != null) balanceBase = roundMoney(b.current_balance * rate);
      else fxUnconverted = true;
    }
    const departments = deptsByBox.get(Number(b.id));
    return {
      ...b,
      kind: cashBoxKind(b),
      departments: departments && departments.length > 0
        ? departments
        : b.department ? [{ department: b.department, is_default: 1 }] : [],
      current_balance_base: balanceBase,
      fx_unconverted: fxUnconverted ? 1 : 0
    };
  });
}

/** Next free 11xx GL code for an auto-created cash-box account. */
async function nextCashGlCode(db: Db, propertyId: number): Promise<string> {
  const rows = await db.prepare("SELECT code FROM chart_of_accounts WHERE property_id = ? AND code LIKE '11%'").all(propertyId) as Array<{ code: string }>;
  const used = new Set(rows.map((r) => r.code));
  for (let n = 1101; n <= 1199; n++) {
    const code = String(n);
    if (!used.has(code)) return code;
  }
  throw new AccountingError('NO_GL_CODE', 'لا يوجد كود محاسبي متاح في النطاق 11xx لحساب الخزينة الجديد', 409);
}

async function resolveCashBoxGlAccount(db: Db, propertyId: number, body: Record<string, unknown>, boxNameAr: string, boxNameEn: string): Promise<number> {
  if (body.accountId) {
    const acc = await db.prepare('SELECT id, account_type, is_postable, is_active FROM chart_of_accounts WHERE id = ? AND property_id = ?').get(Number(body.accountId), propertyId) as
      | { id: number; account_type: string; is_postable: number; is_active: number }
      | undefined;
    if (!acc) throw new AccountingError('ACCOUNT_NOT_FOUND', 'الحساب المحاسبي غير موجود', 404);
    if (acc.account_type !== 'ASSET' || !acc.is_postable || !acc.is_active) {
      throw new AccountingError('INVALID_ACCOUNT', 'حساب الخزينة يجب أن يكون حساب أصول قابلًا للترحيل ونشطًا');
    }
    return acc.id;
  }
  const code = await nextCashGlCode(db, propertyId);
  const header = await db.prepare("SELECT id FROM chart_of_accounts WHERE property_id = ? AND code = '1000'").get(propertyId) as { id: number } | undefined;
  const res = await db.prepare(
    'INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, parent_id, is_postable, system_role) VALUES (?, ?, ?, ?, ?, ?, true, ?)'
  ).run(propertyId, code, boxNameAr, boxNameEn, 'ASSET', header?.id ?? null, '');
  return Number(res.lastInsertRowid);
}

function validateCashBoxDepartments(input: unknown): string[] {
  const list = Array.isArray(input) ? input.map((d) => String(d).trim().toUpperCase()).filter(Boolean) : [];
  for (const d of list) {
    if (!(CASHBOX_DEPARTMENTS as readonly string[]).includes(d)) {
      throw new AccountingError('INVALID_DEPARTMENT', `القسم غير صحيح: ${d} — الأقسام المتاحة: ${CASHBOX_DEPARTMENTS.join('، ')}`);
    }
  }
  return [...new Set(list)];
}

// ===== CASH & BANKS =====
financeRouter.get('/cash/boxes', requireAuth, requirePermission('cash.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const boxes = await enrichCashBoxes(db, pid);
  const transactions = await db
    .prepare(
      `SELECT cbt.*, cb.name_ar AS cash_box_name_ar, u.full_name AS user_name
       FROM cash_box_transactions cbt
       JOIN cash_boxes cb ON cb.id = cbt.cash_box_id
       LEFT JOIN users u ON u.id = cbt.created_by
       WHERE cbt.property_id = ? ORDER BY cbt.id DESC LIMIT 100`
    )
    .all(pid);
  const reconciliations = await db
    .prepare(
      `SELECT cr.*, cb.name_ar AS cash_box_name_ar, u.full_name AS performed_by_name
       FROM cash_reconciliations cr
       JOIN cash_boxes cb ON cb.id = cr.cash_box_id
       LEFT JOIN users u ON u.id = cr.performed_by
       WHERE cr.property_id = ? ORDER BY cr.id DESC LIMIT 50`
    )
    .all(pid);
  res.json({ boxes, transactions, reconciliations, totals: computeCashTotals(boxes, await getBaseCurrency(db, pid)) });
});

financeRouter.post('/cash/boxes', requireAuth, requirePermission('cash.operate'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const pid = req.user!.propertyId;
    const b = (req.body || {}) as Record<string, unknown>;
    const code = String(b.code || '').trim().toUpperCase();
    const nameAr = String(b.nameAr || b.name_ar || '').trim();
    const nameEn = String(b.nameEn || b.name_en || nameAr).trim();
    if (!code || !nameAr) {
      throw new AccountingError('VALIDATION_ERROR', 'كود الخزينة والاسم العربي مطلوبان');
    }
    const kindRaw = String(b.kind || '').trim().toUpperCase();
    const provider = String(b.provider || '').trim().toUpperCase();
    // Wallet = box_type BANK + provider. kind 'WALLET' (or a provider
    // on its own) selects it; there is no box_type WALLET.
    const isWallet = kindRaw === 'WALLET' || kindRaw === 'WALLETS' || Boolean(provider);
    let boxType = String(b.boxType || b.box_type || (isWallet ? 'BANK' : 'CASH')).trim().toUpperCase();
    if (isWallet) boxType = 'BANK';
    if (!['CASH', 'BANK', 'POS_SETTLEMENT'].includes(boxType)) {
      throw new AccountingError('VALIDATION_ERROR', 'نوع الخزينة غير صحيح (نقدية / بنك / تسوية بطاقات)');
    }
    if (isWallet && !provider) {
      throw new AccountingError('PROVIDER_REQUIRED', 'المحفظة تتطلب تحديد مزود الخدمة (مثل إنستا باي أو فودافون كاش)');
    }
    if (provider && !(CASHBOX_PROVIDERS as readonly string[]).includes(provider) && !/^[A-Z0-9_]+$/.test(provider)) {
      throw new AccountingError('INVALID_PROVIDER', 'رمز مزود المحفظة غير صحيح');
    }
    const currency = String(b.currency || await getBaseCurrency(db, pid)).trim().toUpperCase();
    // QA 2026-12-28: any string used to become a container currency
    // (XXX/JPY/BTC) with its opening balance posted 1:1 to the GL.
    if (!(ALL_CURRENCIES as readonly string[]).includes(currency)) {
      throw new AccountingError('INVALID_CURRENCY', `عملة الحاوية ${currency} غير مدعومة — اختر من العملات المتاحة (${ALL_CURRENCIES.join('، ')})`, 400);
    }
    const opening = parseStrictMoney(b.openingBalance ?? b.opening_balance ?? 0, { allowZero: true, decimals: currencyDecimals(currency) }) ?? (() => { throw new AccountingError('INVALID_AMOUNT', 'الرصيد الافتتاحي يجب أن يكون رقمًا عاديًا صفرًا أو أكبر وبأصغر وحدة في العملة بالضبط', 400); })();
    // Value the opening in base currency BEFORE writing anything: a
    // foreign opening with no stored rate is refused, never 1:1.
    const openingBase = opening > 0
      ? await containerMovementBase(db, pid, currency, opening)
      : { baseAmount: 0, fxRate: null, fxSource: '' };
    if (opening < 0) throw new AccountingError('VALIDATION_ERROR', 'الرصيد الافتتاحي لا يمكن أن يكون سالبًا');

    const dup = await db.prepare('SELECT id FROM cash_boxes WHERE property_id = ? AND code = ?').get(pid, code);
    if (dup) throw new AccountingError('DUPLICATE_CODE', `كود الخزينة ${code} مستخدم من قبل في هذا الفندق`, 409);

    // Parent: must exist and must be a ROOT box (max 2 levels).
    const parentId = b.parentBoxId ?? b.parent_box_id ? Number(b.parentBoxId ?? b.parent_box_id) : null;
    let parent: { id: number; currency: string; name_ar: string; parent_box_id: number | null } | undefined;
    if (parentId) {
      parent = await db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(parentId, pid) as typeof parent;
      if (!parent) throw new AccountingError('PARENT_NOT_FOUND', 'الخزينة الأب غير موجودة', 404);
      if (parent.parent_box_id !== null && parent.parent_box_id !== undefined) {
        throw new AccountingError('PARENT_NOT_ROOT', 'الخزينة الأب يجب أن تكون خزينة رئيسية (بدون أب) — الحد الأقصى مستويان فقط');
      }
      if (parent.currency !== currency) {
        throw new AccountingError('CURRENCY_MISMATCH', `عملة الخزينة الفرعية (${currency}) يجب أن تطابق عملة الخزينة الأب (${parent.currency})`, 409);
      }
    }

    const departments = validateCashBoxDepartments(b.departments ?? (b.department ? [b.department] : []));
    const department = String(b.department || departments[0] || '').trim().toUpperCase();
    if (parentId && !department) {
      throw new AccountingError('DEPARTMENT_REQUIRED', 'الخزينة الفرعية تتطلب تحديد القسم التابعة له');
    }
    if (department && !(CASHBOX_DEPARTMENTS as readonly string[]).includes(department)) {
      throw new AccountingError('INVALID_DEPARTMENT', `القسم غير صحيح: ${department}`);
    }
    const isShared = departments.length > 1 || Boolean(b.isShared ?? b.is_shared);
    const deptList = departments.length > 0 ? departments : department ? [department] : [];

    const accountId = await resolveCashBoxGlAccount(db, pid, b, nameAr, nameEn);
    const ins = await db.prepare(
      `INSERT INTO cash_boxes (property_id, code, name_ar, name_en, box_type, currency, account_id, opening_balance, current_balance, parent_box_id, department, provider, account_ref, is_shared)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(pid, code, nameAr, nameEn, boxType, currency, accountId, opening, opening, parentId, department, provider, String(b.accountRef || b.account_ref || ''), isShared);
    const boxId = Number(ins.lastInsertRowid);
    if (deptList.length > 0) await setBoxDepartments(db, pid, boxId, deptList, department);

    let journalEntryId: number | null = null;
    if (opening > 0) {
      const capitalId = await getAccountIdByRole(db, pid, 'CAPITAL');
      const je = await postJournalEntry(db, {
        propertyId: pid,
        entryDate: formatDateISO(),
        sourceModule: 'CASH_BOX',
        referenceNumber: code,
        description: `رصيد افتتاحي لخزينة ${nameAr} (${code})`,
        createdBy: req.user!.id,
        lines: [
          { accountId, debit: openingBase.baseAmount, credit: 0, description: `رصيد افتتاحي ${code} (${opening} ${currency}${openingBase.fxRate ? ` بسعر ${openingBase.fxRate}` : ''})` },
          { accountId: capitalId, debit: 0, credit: openingBase.baseAmount, description: 'رأس المال الافتتاحي' }
        ]
      });
      journalEntryId = je.id;
      await db.prepare(
        `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, description, journal_entry_id, created_by)
         VALUES (?, ?, 'DEPOSIT', ?, ?, ?, ?, ?, ?)`
      ).run(pid, boxId, opening, opening, opening, `رصيد افتتاحي ${nameAr}`, je.id, req.user!.id);
    }

    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CASH_BOX_CREATED',
      entityType: 'CASH_BOX',
      entityId: boxId,
      entityLabel: code,
      messageAr: `تم إنشاء ${isWallet ? 'محفظة' : 'خزينة'} ${nameAr} (${code})${parent ? ` تابعة لـ ${parent.name_ar}` : ''}${department ? ` — قسم ${department}` : ''} برصيد افتتاحي ${opening} ${currency}`,
      after: { code, nameAr, boxType, provider, parentBoxId: parentId, department, departments: deptList, isShared, opening, accountId, journalEntryId }
    });
    const created = (await enrichCashBoxes(db, pid)).find((x) => x.id === boxId);
    return { statusCode: 201, body: { box: created, journalEntryId } };
  });
});

financeRouter.patch('/cash/boxes/:id', requireAuth, requirePermission('cash.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const boxId = Number(req.params.id);
  const b = (req.body || {}) as Record<string, unknown>;
  const out = await withTransaction(async () => {
    const box = await db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(boxId, pid) as CashBoxRow | undefined;
    if (!box) throw new AccountingError('NOT_FOUND', 'الخزينة غير موجودة', 404);
    // QA 2026-12-27: opening/current balances are ledger facts, not
    // editable fields — a supplied different value is refused loudly
    // instead of silently ignored, and relabelling the currency of
    // a box that holds money/history would restate every balance 1:1
    // in another currency.
    for (const k of ['openingBalance', 'opening_balance', 'currentBalance', 'current_balance']) {
      if (b[k] !== undefined) {
        const cur = k.startsWith('opening') ? Number((box as unknown as Record<string, unknown>).opening_balance || 0) : Number(box.current_balance || 0);
        if (Number(b[k]) !== cur) {
          throw new AccountingError('BALANCE_NOT_EDITABLE', 'الرصيد الافتتاحي/الحالي لا يُعدَّل من هنا — صحّح بقيد محاسبي معتمد عشان يفضل أثره في الدفاتر', 409);
        }
      }
    }

    const nameAr = b.nameAr !== undefined || b.name_ar !== undefined ? String(b.nameAr ?? b.name_ar ?? '').trim() : box.name_ar;
    const nameEn = b.nameEn !== undefined || b.name_en !== undefined ? String(b.nameEn ?? b.name_en ?? '').trim() : box.name_en;
    if (!nameAr) throw new AccountingError('VALIDATION_ERROR', 'الاسم العربي مطلوب');
    const provider = b.provider !== undefined ? String(b.provider || '').trim().toUpperCase() : box.provider;
    const kindRaw = String(b.kind || '').trim().toUpperCase();
    if (kindRaw === 'WALLET' && !provider) {
      throw new AccountingError('PROVIDER_REQUIRED', 'المحفظة تتطلب تحديد مزود الخدمة');
    }
    const accountRef = b.accountRef !== undefined || b.account_ref !== undefined ? String(b.accountRef ?? b.account_ref ?? '') : box.account_ref;
    const currency = b.currency !== undefined ? String(b.currency || '').trim().toUpperCase() : box.currency;
    if (!currency) throw new AccountingError('VALIDATION_ERROR', 'العملة مطلوبة');
    if (currency !== box.currency) {
      const txCount = (await db.prepare('SELECT COUNT(*) AS cnt FROM cash_box_transactions WHERE cash_box_id = ?').get(boxId) as { cnt: number }).cnt;
      if (roundMoney(box.current_balance) !== 0 || txCount > 0) {
        throw new AccountingError('CURRENCY_LOCKED', `لا يمكن تغيير عملة ${box.name_ar} — لديها رصيد/حركات مسجلة بعملتها الحالية (${box.currency})`, 409);
      }
    }

    // Reparenting: explicit null clears the parent; omitted = unchanged.
    let parentId: number | null | undefined = undefined;
    if (b.parentBoxId !== undefined || b.parent_box_id !== undefined) {
      const raw = b.parentBoxId ?? b.parent_box_id;
      parentId = raw === null || raw === '' ? null : Number(raw);
    }
    if (parentId !== undefined && parentId !== null) {
      if (parentId === boxId) throw new AccountingError('INVALID_PARENT', 'لا يمكن أن تكون الخزينة أبًا لنفسها');
      const parent = await db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(parentId, pid) as CashBoxRow | undefined;
      if (!parent) throw new AccountingError('PARENT_NOT_FOUND', 'الخزينة الأب غير موجودة', 404);
      if (parent.parent_box_id !== null && parent.parent_box_id !== undefined) {
        throw new AccountingError('PARENT_NOT_ROOT', 'الخزينة الأب يجب أن تكون خزينة رئيسية (بدون أب) — الحد الأقصى مستويان فقط');
      }
      if (parent.currency !== currency) {
        throw new AccountingError('CURRENCY_MISMATCH', `عملة الخزينة (${currency}) يجب أن تطابق عملة الخزينة الأب (${parent.currency})`, 409);
      }
      // A descendant can never become an ancestor: walk down from this box.
      const descendants: number[] = [];
      const walk = async (id: number) => {
        for (const c of await db.prepare('SELECT id FROM cash_boxes WHERE property_id = ? AND parent_box_id = ?').all(pid, id) as Array<{ id: number }>) {
          descendants.push(c.id);
          await walk(c.id);
        }
      };
      await walk(boxId);
      if (descendants.includes(parentId)) {
        throw new AccountingError('INVALID_PARENT', 'لا يمكن نقل الخزينة تحت إحدى خزائنها الفرعية');
      }
      // A box with children cannot become a child itself (would make 3 levels).
      if (descendants.length > 0) {
        throw new AccountingError('HAS_CHILDREN', 'لا يمكن تحويل خزينة لديها خزائن فرعية إلى خزينة فرعية — انقل الفرعيات أولًا', 409);
      }
    }
    if (parentId === null) {
      // Becoming a root is always allowed (children stay attached).
    }
    // Currency must still match parent / children after the change.
    const finalParentId = parentId === undefined ? box.parent_box_id : parentId;
    if (finalParentId) {
      const parent = await db.prepare('SELECT currency FROM cash_boxes WHERE id = ?').get(finalParentId) as { currency: string } | undefined;
      if (parent && parent.currency !== currency) {
        throw new AccountingError('CURRENCY_MISMATCH', `عملة الخزينة (${currency}) يجب أن تطابق عملة الخزينة الأب (${parent.currency})`, 409);
      }
    }
    const children = await db.prepare('SELECT currency FROM cash_boxes WHERE property_id = ? AND parent_box_id = ?').all(pid, boxId) as Array<{ currency: string }>;
    if (children.some((c) => c.currency !== currency)) {
      throw new AccountingError('CURRENCY_MISMATCH', 'لا يمكن تغيير عملة خزينة لديها خزائن فرعية بعملة مختلفة', 409);
    }

    const departments = b.departments !== undefined
      ? validateCashBoxDepartments(b.departments)
      : b.department !== undefined
        ? validateCashBoxDepartments([b.department])
        : null;
    const department = departments !== null
      ? (departments[0] || '')
      : (b.department !== undefined ? String(b.department || '').trim().toUpperCase() : box.department);
    if (finalParentId && !department && !(departments && departments.length > 0)) {
      throw new AccountingError('DEPARTMENT_REQUIRED', 'الخزينة الفرعية تتطلب تحديد القسم التابعة له');
    }
    const isShared = departments !== null ? (departments.length > 1 ? true : (b.isShared !== undefined || b.is_shared !== undefined ? (b.isShared ?? b.is_shared ? true : false) : Boolean(box.is_shared)))
      : (b.isShared !== undefined || b.is_shared !== undefined ? (b.isShared ?? b.is_shared ? true : false) : Boolean(box.is_shared));

    // Activate / deactivate.
    const isActive = b.isActive !== undefined || b.is_active !== undefined
      ? (b.isActive ?? b.is_active ? true : false)
      : Boolean(box.is_active);
    if (!isActive && box.is_active) {
      const activeChildren = (await db.prepare('SELECT COUNT(*) AS cnt FROM cash_boxes WHERE property_id = ? AND parent_box_id = ? AND is_active = true').get(pid, boxId) as { cnt: number }).cnt;
      if (activeChildren > 0) {
        throw new AccountingError('HAS_ACTIVE_CHILDREN', `لا يمكن إيقاف ${box.name_ar} — لديها ${activeChildren} خزينة فرعية نشطة`, 409);
      }
      if (roundMoney(box.current_balance) !== 0) {
        throw new AccountingError('NON_ZERO_BALANCE', `لا يمكن إيقاف ${box.name_ar} — رصيدها غير صفر (${box.current_balance} ${box.currency})، حوّل الرصيد أولًا`, 409);
      }
    }

    await db.prepare(
      `UPDATE cash_boxes SET name_ar = ?, name_en = ?, currency = ?, parent_box_id = ?, department = ?, provider = ?, account_ref = ?, is_shared = ?, is_active = ?
       WHERE id = ? AND property_id = ?`
    ).run(nameAr, nameEn, currency, finalParentId, department, provider, accountRef, isShared, isActive, boxId, pid);
    if (departments !== null) {
      if (departments.length > 0) await setBoxDepartments(db, pid, boxId, departments, department);
      else await db.prepare('DELETE FROM cash_box_departments WHERE property_id = ? AND cash_box_id = ?').run(pid, boxId);
    } else if (b.department !== undefined && department) {
      await setBoxDepartments(db, pid, boxId, [department], department);
    }

    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CASH_BOX_UPDATED',
      entityType: 'CASH_BOX',
      entityId: boxId,
      entityLabel: box.code,
      messageAr: `تم تعديل خزينة ${nameAr} (${box.code})${!isActive ? ' — تم إيقافها' : ''}`,
      before: { name_ar: box.name_ar, department: box.department, parent_box_id: box.parent_box_id, provider: box.provider, is_active: box.is_active },
      after: { nameAr, department, parentBoxId: finalParentId, provider, isActive }
    });
    const updated = (await enrichCashBoxes(db, pid)).find((x) => x.id === boxId);
    return { box: updated };
  });
  res.json(out);
});

financeRouter.post('/cash/transfer', requireAuth, requirePermission('cash.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const pid = req.user!.propertyId;
    // fromBoxId/toBoxId are the canonical names; fromCashBoxId /
    // toCashBoxId are accepted as aliases (same meaning).
    const fromBoxId = (req.body || {}).fromBoxId ?? (req.body || {}).fromCashBoxId;
    const toBoxId = (req.body || {}).toBoxId ?? (req.body || {}).toCashBoxId;
    const { amount, notes } = req.body || {};
    const amt = parseStrictMoney(amount);
    // Number() both sides: "5" vs 5 used to bypass the same-box check
    // (strict ===), then the second write overwrote the first and the
    // box ended up +amt — money created from nothing. Strict parsing
    // (QA 2026-12-25): NaN used to slip `amt <= 0` entirely, and
    // true/[100] coerced into money.
    if (amt === null || Number(fromBoxId) === Number(toBoxId)) {
      throw new AccountingError('INVALID_TRANSFER', 'مبلغ التحويل يجب أن يكون رقمًا أكبر من صفر وبالقرش بالضبط، والخزنتان مختلفتين');
    }

    const fromBox = await db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(Number(fromBoxId), pid) as
      | { id: number; current_balance: number; account_id: number; name_ar: string; currency: string }
      | undefined;
    const toBox = await db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(Number(toBoxId), pid) as
      | { id: number; current_balance: number; account_id: number; name_ar: string; currency: string }
      | undefined;

    if (!fromBox || !toBox) throw new AccountingError('NOT_FOUND', 'إحدى الخزنتين غير موجودة — حدّث الصفحة وحاول تاني', 404);
    // Transfers move money 1:1 between GL accounts — different
    // currencies would silently misstate both balances, so they are
    // refused. A cross-currency move is a payment + FX conversion,
    // not a transfer. Sub-boxes and wallets are cash_boxes rows, so
    // they transfer exactly like any other box.
    if (fromBox.currency !== toBox.currency) {
      throw new AccountingError('CURRENCY_MISMATCH', `لا يمكن التحويل بين عملتين مختلفتين: ${fromBox.name_ar} (${fromBox.currency}) و ${toBox.name_ar} (${toBox.currency}) — التحويل يكون بنفس العملة فقط`, 409);
    }
    if (fromBox.current_balance < amt) {
      throw new AccountingError('INSUFFICIENT_CASH', `رصيد ${fromBox.name_ar} غير كافٍ (${fromBox.current_balance} ${fromBox.currency})`, 409);
    }
    // Portion-allocated transfer (migration 023): the money leaves the
    // from-box's DEFAULT container's portion in that box and lands in
    // the to-box's default container's portion in that box. The
    // sufficiency check is against that portion, not the box total —
    // a box total can hide money that sits in another container's
    // portion. (POST /api/cash/transfer has no UI caller today — the
    // Cash page transfer moves containers, not boxes — so this is an
    // API/admin flow.)
    const fromContainer = await getDefaultContainerForBox(db, pid, fromBox.id);
    const toContainer = await getDefaultContainerForBox(db, pid, toBox.id);
    if (!fromContainer || !toContainer) throw new AccountingError('CASH_CONTAINER_MISSING', 'إحدى الخزنتين بلا حاوية افتراضية للتحويل', 409);
    const fromPortion = await getPortionBalance(db, pid, fromContainer.id, fromBox.id);
    if (fromPortion < amt) throw new AccountingError('INSUFFICIENT_CASH', `الرصيد في ${fromContainer.name_ar} بخزنة ${fromBox.name_ar} غير كافٍ (${fromPortion})`, 409);
    // GL is base currency even when both boxes are foreign (QA28):
    // a USD->USD box transfer posts the converted value, never 1:1.
    const mv = await containerMovementBase(db, pid, fromBox.currency, amt);

    const je = await postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'CASH_TRANSFER',
      description: `تحويل نقدي من ${fromBox.name_ar} إلى ${toBox.name_ar} (${amt} ${fromBox.currency}${mv.fxRate ? ` بسعر ${mv.fxRate}` : ''}): ${notes || ''}`,
      createdBy: req.user!.id,
      lines: [
        { accountId: toBox.account_id, debit: mv.baseAmount, credit: 0 },
        { accountId: fromBox.account_id, debit: 0, credit: mv.baseAmount }
      ]
    });

    // applyContainerDelta maintains the portion balances, the
    // container totals and the box balances (plus the box-tx rows) —
    // no direct box updates, so box totals can no longer diverge
    // from portion sums.
    await applyContainerDelta(db, pid, fromContainer, -amt, { txType: 'TRANSFER_OUT', boxTxType: 'TRANSFER_OUT', description: `تحويل إلى ${toBox.name_ar}`, journalEntryId: je.id, boxId: fromBox.id, counterContainerId: toContainer.id, userId: req.user!.id });
    await applyContainerDelta(db, pid, toContainer, amt, { txType: 'TRANSFER_IN', boxTxType: 'TRANSFER_IN', description: `تحويل من ${fromBox.name_ar}`, journalEntryId: je.id, boxId: toBox.id, counterContainerId: fromContainer.id, userId: req.user!.id });
    const newFrom = roundMoney((await db.prepare('SELECT current_balance FROM cash_boxes WHERE id = ?').get(fromBox.id) as { current_balance: number }).current_balance);
    const newTo = roundMoney((await db.prepare('SELECT current_balance FROM cash_boxes WHERE id = ?').get(toBox.id) as { current_balance: number }).current_balance);

    return { body: { ok: true, fromBalance: newFrom, toBalance: newTo, journalEntryId: je.id } };
  });
});

financeRouter.post('/cash/reconcile', requireAuth, requirePermission('cash.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { cashBoxId, reconcileType, actualBalance, statementRef, notes, containerId } = req.body || {};
  const out = await withTransaction(async () => {
    const cb = await db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(Number(cashBoxId), pid) as
      | { id: number; current_balance: number; currency: string; name_ar: string; account_id: number }
      | undefined;
    if (!cb) throw new AccountingError('NOT_FOUND', 'Cash box not found', 404);
    const actual = parseStrictMoney(actualBalance, { allowZero: true }) ?? (() => { throw new AccountingError('INVALID_AMOUNT', 'الرصيد المعدود فعليًا يجب أن يكون رقمًا عاديًا صفرًا أو أكبر وبالقرش بالضبط', 400); })();
    const variance = roundMoney(actual - cb.current_balance);
    const r = await db
      .prepare(
        `INSERT INTO cash_reconciliations (property_id, cash_box_id, reconcile_date, reconcile_type, system_balance, actual_balance, variance, statement_ref, notes, performed_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(pid, cb.id, formatDateISO(), reconcileType || 'CASH_COUNT', cb.current_balance, actual, variance, statementRef || '', notes || '', req.user!.id);
    const recId = Number(r.lastInsertRowid);

    // G3: a counted variance is REAL money — it must reach the GL.
    // Shortage → Dr waste/loss (5401) / Cr the container; overage →
    // Dr the container / Cr count-overage gain (4911). The container's
    // portion in this box moves by the same variance (same transaction),
    // so the portion, the box balance and the GL all agree afterwards.
    // Zero variance posts nothing — the row alone is the record.
    let journalEntryId: number | null = null;
    let journalNumber: string | null = null;
    let containerNameAr: string | null = null;
    let containerIdOut: number | null = null;
    if (variance !== 0) {
      // Which container holds this box's counted cash? An explicit
      // container wins; otherwise the box's largest same-currency
      // CASH portion (BANK kind for a bank-statement match).
      let container: ContainerRow | null = null;
      if (containerId) {
        container = await getContainerOrThrow(db, pid, Number(containerId));
        if (String(container.currency).toUpperCase() !== String(cb.currency).toUpperCase()) {
          throw new AccountingError('CURRENCY_MISMATCH', `الحاوية ${container.name_ar} بعملة ${container.currency} ولا تطابق عملة الخزنة ${cb.currency}`, 409);
        }
      } else {
        const preferKind = reconcileType === 'BANK_STATEMENT' ? 'BANK' : 'CASH';
        container = (await db
          .prepare(
            `SELECT cc.* FROM cash_containers cc
             JOIN cash_box_containers cbc ON cbc.container_id = cc.id
             WHERE cbc.property_id = ? AND cbc.cash_box_id = ? AND cc.is_active = true AND UPPER(cc.currency) = ?
             ORDER BY CASE WHEN cc.kind = ? THEN 0 ELSE 1 END, COALESCE(cbc.balance, 0) DESC, cc.id ASC LIMIT 1`
          )
          .get(pid, cb.id, String(cb.currency).toUpperCase(), preferKind) as ContainerRow | undefined) ?? null;
      }
      if (!container) {
        // No container in this box's currency (legacy box): fall back
        // to the box's own GL account + direct balance update, the
        // pre-container pattern, so the variance still reaches the GL.
        const varAcc = await getAccountIdByRole(db, pid, variance < 0 ? 'EXP_WASTE' : 'CASH_COUNT_GAIN');
        const je = await postJournalEntry(db, {
          propertyId: pid,
          entryDate: formatDateISO(),
          sourceModule: 'CASH_RECONCILE',
          sourceId: recId,
          referenceNumber: statementRef || '',
          description: `مطابقة خزنة ${cb.name_ar}: فرق ${variance} ${cb.currency}${notes ? ` — ${notes}` : ''}`,
          createdBy: req.user!.id,
          approvedBy: req.user!.id,
          lines:
            variance < 0
              ? [
                  { accountId: varAcc, debit: Math.abs(variance), credit: 0, description: `عجز جرد خزنة ${cb.name_ar}` },
                  { accountId: cb.account_id, debit: 0, credit: Math.abs(variance), description: `عجز جرد خزنة ${cb.name_ar}` }
                ]
              : [
                  { accountId: cb.account_id, debit: variance, credit: 0, description: `زيادة جرد خزنة ${cb.name_ar}` },
                  { accountId: varAcc, debit: 0, credit: variance, description: `زيادة جرد خزنة ${cb.name_ar}` }
                ]
        });
        await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(actual, cb.id);
        journalEntryId = je.id;
        journalNumber = je.entryNumber;
      } else {
        containerNameAr = container.name_ar;
        containerIdOut = container.id;
        const varAcc = await getAccountIdByRole(db, pid, variance < 0 ? 'EXP_WASTE' : 'CASH_COUNT_GAIN');
        const je = await postJournalEntry(db, {
          propertyId: pid,
          entryDate: formatDateISO(),
          sourceModule: 'CASH_RECONCILE',
          sourceId: recId,
          referenceNumber: statementRef || '',
          description: `مطابقة خزنة ${cb.name_ar} — حاوية ${container.name_ar}: فرق ${variance} ${cb.currency}${notes ? ` — ${notes}` : ''}`,
          createdBy: req.user!.id,
          approvedBy: req.user!.id,
          lines:
            variance < 0
              ? [
                  { accountId: varAcc, debit: Math.abs(variance), credit: 0, description: `عجز جرد — ${container.name_ar}` },
                  { accountId: container.account_id, debit: 0, credit: Math.abs(variance), description: `عجز جرد — ${container.name_ar}` }
                ]
              : [
                  { accountId: container.account_id, debit: variance, credit: 0, description: `زيادة جرد — ${container.name_ar}` },
                  { accountId: varAcc, debit: 0, credit: variance, description: `زيادة جرد — ${container.name_ar}` }
                ]
        });
        await applyContainerDelta(db, pid, container, variance, {
          txType: 'ADJUSTMENT',
          boxTxType: 'ADJUSTMENT',
          description: `مطابقة خزنة ${cb.name_ar} — فرق ${variance} ${cb.currency} (فعلي ${actual} مقابل نظام ${cb.current_balance})`,
          journalEntryId: je.id,
          boxId: cb.id,
          referenceType: 'CASH_RECONCILIATION',
          referenceId: String(recId),
          userId: req.user!.id
        });
        journalEntryId = je.id;
        journalNumber = je.entryNumber;
      }
      await db.prepare('UPDATE cash_reconciliations SET journal_entry_id = ? WHERE id = ?').run(journalEntryId, recId);
    }
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CASH_RECONCILED',
      entityType: 'CASH_RECONCILIATION',
      entityId: recId,
      entityLabel: cb.name_ar,
      messageAr: `تمت مطابقة خزنة ${cb.name_ar}: النظام ${cb.current_balance} — الفعلي ${actual} — الفرق ${variance}${journalNumber ? ` — قيد ${journalNumber}` : ' — مطابق، بلا قيد'}`,
      after: { systemBalance: cb.current_balance, actualBalance: actual, variance, journalEntryId, journalNumber, containerNameAr }
    });
    return { id: recId, systemBalance: cb.current_balance, actualBalance: actual, variance, journalEntryId, journalNumber, containerId: containerIdOut, containerNameAr };
  });
  res.status(201).json(out);
});

// ===== CASH CONTAINERS (الحاويات) — migration 015 =====
/**
 * Containers model:
 * - A cash box is a group of containers. Each container has its own
 *   kind (CASH / INSTAPAY / WALLET / FAWRY / BANK / OTHER), currency
 *   and balance, and its own GL account.
 * - A container can be linked to several boxes (shared — e.g. one
 *   InstaPay wallet used by the hotel, laundry and buffet boxes) but
 *   it is ONE row with ONE balance: every total counts it exactly
 *   once, however many boxes link to it.
 * - MIRROR containers (is_mirror=1, created by the migration — one
 *   per old box): their live balance is read from their primary box,
 *   so every existing flow that moves a box balance (payments, POS,
 *   laundry, tours, box transfers) moves the container too, with
 *   zero drift. Containers created later keep their own stored
 *   balance; a container operation on a mirror moves its primary
 *   box as well (plus a cash_box_transactions row), so the legacy
 *   box totals stay in sync with the container totals.
 * - Currencies are NEVER mixed: totals are reported per currency
 *   (EGP total, USD total, EUR total separately) plus a base
 *   converted grand total using stored FX rates (flagged when a
 *   rate is missing instead of silently adding 1:1).
 */
export const CONTAINER_KINDS = ['CASH', 'INSTAPAY', 'WALLET', 'FAWRY', 'BANK', 'OTHER'] as const;
export const CONTAINER_KIND_AR: Record<string, string> = {
  CASH: 'نقدي',
  INSTAPAY: 'إنستا باي',
  WALLET: 'محفظة إلكترونية',
  FAWRY: 'ماكينة فوري',
  BANK: 'حساب بنكي',
  OTHER: 'أخرى'
};

type EnrichedContainer = ContainerRow & {
  balance: number;
  balance_base: number;
  fx_unconverted: number;
  boxes: Array<{ box_id: number; box_code: string; box_name_ar: string; is_primary: number }>;
  /** Per-box portions (migration 023). balance/total = sum of portions. */
  portions: ContainerPortion[];
  total: number;
};

async function enrichContainers(db: Db, propertyId: number): Promise<EnrichedContainer[]> {
  const base = await getBaseCurrency(db, propertyId);
  const rows = await db
    .prepare(
      `SELECT cc.*, coa.code AS account_code, coa.name_ar AS account_name_ar
       FROM cash_containers cc
       JOIN chart_of_accounts coa ON coa.id = cc.account_id
       WHERE cc.property_id = ? ORDER BY cc.id ASC`
    )
    .all(propertyId) as ContainerRow[];
  // QA31 (perf): portions AND boxes for every container come from
  // the same join — one query total (was two queries PER container),
  // plus one FX lookup per distinct foreign currency. Same rows,
  // same per-container order (box id ASC), same rounding.
  const linkRows = await db
    .prepare(
      `SELECT cbc.container_id, cbc.cash_box_id AS box_id, cb.code AS box_code,
              cb.name_ar AS box_name_ar, COALESCE(cbc.balance, 0) AS balance
       FROM cash_box_containers cbc JOIN cash_boxes cb ON cb.id = cbc.cash_box_id
       WHERE cbc.property_id = ? ORDER BY cb.id ASC`
    )
    .all(propertyId) as Array<{ container_id: number; box_id: number; box_code: string; box_name_ar: string; balance: number }>;
  const linksByContainer = new Map<number, typeof linkRows>();
  for (const l of linkRows) {
    const list = linksByContainer.get(Number(l.container_id)) ?? [];
    list.push(l);
    linksByContainer.set(Number(l.container_id), list);
  }
  const fxByCurrency = new Map<string, number | null>();
  for (const cur of new Set(rows.map((c) => String(c.currency || '').toUpperCase()).filter((c) => c && c !== base.toUpperCase()))) {
    const stored = await getStoredRate(db, propertyId, cur, base);
    fxByCurrency.set(cur, stored ? stored.rate : null);
  }
  return rows.map((c) => {
    // Migration 023: the container total is the sum of its per-box
    // portions (cash_box_containers.balance). The old mirror rule
    // (read the primary box's balance) is retired: the box balance
    // is now the box's OWN total, which for a shared container is
    // not the container total. A container with no links falls back
    // to its stored current_balance.
    const links = linksByContainer.get(Number(c.id)) ?? [];
    const portions = links.map((l) => ({
      box_id: l.box_id,
      box_code: l.box_code,
      box_name_ar: l.box_name_ar,
      balance: roundMoneyDecimals(l.balance, 3)
    }));
    const balance = portions.length > 0
      ? roundMoney(portions.reduce((s, p) => s + p.balance, 0))
      : roundMoney(c.current_balance);
    let balanceBase = balance;
    let fxUnconverted = 0;
    if (c.currency && c.currency.toUpperCase() !== base.toUpperCase()) {
      const rate = fxByCurrency.get(c.currency.toUpperCase());
      if (rate != null) balanceBase = roundMoney(balance * rate);
      else fxUnconverted = 1;
    }
    return {
      ...c,
      balance,
      total: balance,
      balance_base: balanceBase,
      fx_unconverted: fxUnconverted,
      boxes: links.map((l) => ({
        box_id: l.box_id,
        box_code: l.box_code,
        box_name_ar: l.box_name_ar,
        is_primary: c.primary_box_id === l.box_id ? 1 : 0
      })),
      portions
    };
  });
}

export function computeContainerTotals(containers: EnrichedContainer[], baseCurrency: string) {
  const active = containers.filter((c) => c.is_active);
  // Each container counted EXACTLY ONCE, however many boxes link to it.
  const grandTotalBase = roundMoney(active.reduce((s, c) => s + c.balance_base, 0));
  const byKindMap = new Map<string, { kind: string; currency: string; total: number; container_ids: number[] }>();
  for (const c of active) {
    const key = `${c.kind}|${c.currency}`;
    const g = byKindMap.get(key) || { kind: c.kind, currency: c.currency, total: 0, container_ids: [] as number[] };
    g.total = roundMoney(g.total + c.balance);
    g.container_ids.push(c.id);
    byKindMap.set(key, g);
  }
  const byCurrencyMap = new Map<string, number>();
  for (const c of active) {
    byCurrencyMap.set(c.currency, roundMoney((byCurrencyMap.get(c.currency) || 0) + c.balance));
  }
  // Per-box view (migration 023): a box total = the sum of its
  // linked containers' PORTIONS in that box — opening a box shows
  // only its portion, never another box's money. The portions
  // partition each container's total, so the box totals add up to
  // the grand total (each container counted once across boxes) —
  // unlike the old view, where a shared container's FULL balance
  // appeared under every linked box and the box totals overlapped
  // by design. by_box[].containers[].balance is the PORTION balance
  // for that box, not the container total.
  const boxMap = new Map<number, { box_id: number; box_code: string; box_name_ar: string; containers: Array<{ container_id: number; code: string; name_ar: string; kind: string; currency: string; balance: number; is_shared: number }>; totals_by_currency: Array<{ currency: string; total: number }>; total_base: number }>();
  for (const c of active) {
    const rate = c.balance !== 0 ? c.balance_base / c.balance : 0;
    for (const p of c.portions) {
      const entry = boxMap.get(p.box_id) || {
        box_id: p.box_id, box_code: p.box_code, box_name_ar: p.box_name_ar,
        containers: [] as Array<{ container_id: number; code: string; name_ar: string; kind: string; currency: string; balance: number; is_shared: number }>,
        totals_by_currency: [] as Array<{ currency: string; total: number }>,
        total_base: 0
      };
      entry.containers.push({ container_id: c.id, code: c.code, name_ar: c.name_ar, kind: c.kind, currency: c.currency, balance: p.balance, is_shared: c.is_shared });
      const tc = entry.totals_by_currency.find((t) => t.currency === c.currency);
      if (tc) tc.total = roundMoney(tc.total + p.balance);
      else entry.totals_by_currency.push({ currency: c.currency, total: roundMoney(p.balance) });
      entry.total_base = roundMoney(entry.total_base + roundMoney(p.balance * rate));
      boxMap.set(p.box_id, entry);
    }
  }
  return {
    grand_total_base: grandTotalBase,
    totals_currency: baseCurrency,
    fx_unconverted_container_ids: active.filter((c) => c.fx_unconverted).map((c) => c.id),
    by_container: active.map((c) => ({
      container_id: c.id, code: c.code, name_ar: c.name_ar, kind: c.kind, currency: c.currency,
      balance: c.balance, total: c.balance, balance_base: c.balance_base, is_shared: c.is_shared, is_mirror: c.is_mirror,
      boxes: c.boxes, portions: c.portions
    })),
    by_kind: [...byKindMap.values()].sort((a, b) => `${a.kind}${a.currency}`.localeCompare(`${b.kind}${b.currency}`)),
    by_currency: [...byCurrencyMap.entries()].map(([currency, total]) => ({ currency, total })).sort((a, b) => a.currency.localeCompare(b.currency)),
    by_box: [...boxMap.values()].sort((a, b) => a.box_id - b.box_id)
  };
}

function validateContainerKind(kind: string): string {
  const k = String(kind || '').trim().toUpperCase();
  if (!(CONTAINER_KINDS as readonly string[]).includes(k)) {
    throw new AccountingError('VALIDATION_ERROR', `نوع الحاوية غير صحيح (${CONTAINER_KINDS.join('، ')})`);
  }
  return k;
}

async function resolveContainerFxRate(
  db: Db,
  propertyId: number,
  from: string,
  to: string,
  providedRate?: unknown
): Promise<{ rate: number; source: string }> {
  const stored = await getStoredRate(db, propertyId, from, to);
  if (providedRate !== null && providedRate !== undefined) {
    const r = parseStrictRate(providedRate);
    if (r === null) throw new AccountingError('INVALID_FX_RATE', 'سعر الصرف اليدوي يجب أن يكون رقمًا موجبًا');
    // QA 2026-12-25: with no stored rate the range check used to be
    // skipped and ANY manual rate was accepted — a first transfer in
    // a pair could convert 10 USD into billions of EGP and create
    // money. Same rule as payment FX: bound against stored, else
    // live, else refuse.
    let boundRate = stored ? stored.rate : null;
    if (boundRate === null) {
      const live = await getExchangeRate(db, propertyId, from, to);
      if (live.rate) boundRate = live.rate;
    }
    if (boundRate === null) {
      throw new AccountingError('FX_RATE_UNKNOWN', `لا يوجد سعر صرف مرجعي من ${from} إلى ${to} — لا يمكن قبول سعر يدوي بدون مرجع، حدّث الأسعار أولاً`, 400);
    }
    if (r < boundRate * 0.2 || r > boundRate * 5) {
      throw new AccountingError('FX_RATE_OUT_OF_RANGE', `سعر الصرف اليدوي (${r}) بعيد جدًا عن آخر سعر معروف (${boundRate}) — المسموح من 0.2× إلى 5×`, 409);
    }
    return { rate: r, source: 'MANUAL' };
  }
  if (!stored) {
    throw new AccountingError('FX_RATE_UNKNOWN', `لا يوجد سعر صرف معروف من ${from} إلى ${to} — أدخل السعر يدويًا أو حدّث الأسعار أولًا`, 400);
  }
  return { rate: stored.rate, source: stored.source };
}

async function nextContainerCode(db: Db, propertyId: number): Promise<string> {
  const row = await db.prepare('SELECT COUNT(*) AS cnt FROM cash_containers WHERE property_id = ?').get(propertyId) as { cnt: number };
  return `CNT-${String((row?.cnt || 0) + 1).padStart(3, '0')}`;
}

// ===== CASH CONTAINERS — READ =====
// The container list is also the picker for recording a payment, so a
// user with payments.record may list containers (names / currencies /
// balances to pick from) even without cash.view. Cash management itself
// (boxes, transfers, per-container transactions) stays cash.view-only.
// Scoped picker (069): payment/operate roles pick a container without
// seeing balances, transactions or totals.

// ===== PAYMENT METHODS ↔ CONTAINERS (098) =====
// Ordered methods with only their explicitly linked containers for the
// department: cash first/default, folio second, bank+InstaPay one
// method, Fawry its own, e-wallet one method (choose the linked
// wallet inside it), no cheque unless a manager created it, and a
// currency only where a linked active container holds it.
financeRouter.get('/payment-methods', requireAuth, requirePermission('cash.view', 'payments.record', 'fb.operate', 'laundry.operate', 'tours.operate', 'expenses.record', 'admin.settings'), async (req: AuthedRequest, res) => {
  const db = getDb(); const pid = req.user!.propertyId;
  res.json({ methods: await listPaymentMethods(db, pid, String(req.query.department || '') || undefined) });
});
// Hierarchy resolve (100): employee picks method+currency only; the
// server returns the container+portion box internally. Two bank
// accounts / two wallets refuse 409 ACCOUNT_CHOICE_REQUIRED with the
// choices until accountId picks one.
financeRouter.get('/payment-methods/resolve', requireAuth, requirePermission('cash.view', 'payments.record', 'fb.operate', 'laundry.operate', 'tours.operate', 'expenses.record', 'admin.settings'), async (req: AuthedRequest, res) => {
  const db = getDb(); const pid = req.user!.propertyId;
  try {
    const resolved = await resolvePaymentContainer(db, pid, {
      methodCode: String(req.query.methodCode || req.query.method || ''),
      department: String(req.query.department || '') || undefined,
      currency: String(req.query.currency || '') || undefined,
      accountId: req.query.accountId,
    });
    res.json(resolved);
  } catch (err) {
    const e = err as AccountingError & { choices?: unknown };
    if (e && e.code === 'ACCOUNT_CHOICE_REQUIRED') {
      res.status(e.statusCode || 409).json({ error: e.code, message: e.message, choices: e.choices || [] });
      return;
    }
    throw err;
  }
});
financeRouter.post('/payment-methods', requireAuth, requirePermission('admin.settings'), async (req: AuthedRequest, res) => {
  const db = getDb(); const pid = req.user!.propertyId;
  await ensurePaymentMethods(db, pid);
  const b = req.body || {};
  const code = String(b.code || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '');
  const nameAr = String(b.nameAr || '').trim();
  if (!code || !nameAr) throw new AccountingError('VALIDATION_ERROR', 'كود الطريقة واسمها بالعربي مطلوبان', 400);
  if (code === 'CHEQUE') throw new AccountingError('PAYMENT_METHOD_DISABLED', 'الشيك مش من طرق الدفع عندنا — الطرق هي سداد نقدي، على الفوليو، تحويل بنكي / إنستاباي، فوري، محفظة إلكترونية، بطاقة، آجل شركات', 400);
  await db.prepare(
    `INSERT INTO payment_methods (property_id, code, name_ar, sort_order, is_active, is_default, needs_container)
     VALUES (?, ?, ?, ?, true, false, ?) ON CONFLICT (property_id, code) DO UPDATE SET name_ar = EXCLUDED.name_ar, is_active = true`
  ).run(pid, code, nameAr, Number(b.sortOrder || 50), b.needsContainer !== false);
  res.json({ ok: true, methods: await listPaymentMethods(db, pid) });
});
financeRouter.patch('/payment-methods/:code', requireAuth, requirePermission('admin.settings'), async (req: AuthedRequest, res) => {
  const db = getDb(); const pid = req.user!.propertyId;
  await ensurePaymentMethods(db, pid);
  const code = String(req.params.code || '').toUpperCase();
  const b = req.body || {};
  if (b.isActive !== undefined) {
    await db.prepare('UPDATE payment_methods SET is_active = ? WHERE property_id = ? AND code = ?').run(b.isActive === true, pid, code);
  }
  if (b.sortOrder !== undefined) {
    await db.prepare('UPDATE payment_methods SET sort_order = ? WHERE property_id = ? AND code = ?').run(Number(b.sortOrder), pid, code);
  }
  if (b.nameAr) {
    await db.prepare('UPDATE payment_methods SET name_ar = ? WHERE property_id = ? AND code = ?').run(String(b.nameAr), pid, code);
  }
  res.json({ ok: true, methods: await listPaymentMethods(db, pid) });
});
financeRouter.post('/payment-methods/links', requireAuth, requirePermission('admin.settings'), async (req: AuthedRequest, res) => {
  const db = getDb(); const pid = req.user!.propertyId;
  await ensurePaymentMethods(db, pid);
  const b = req.body || {};
  const methodCode = String(b.methodCode || '').trim().toUpperCase();
  const department = String(b.department || 'GENERAL').trim().toUpperCase();
  const containerId = Number(b.containerId || 0);
  if (!methodCode || !containerId) throw new AccountingError('VALIDATION_ERROR', 'طريقة الدفع والحاوية مطلوبتان للربط', 400);
  // QA29: links to a nonexistent method/container or a bogus
  // department used to insert silently (or 500 on the FK) — a link
  // only ever joins a real method, a real container of this hotel,
  // and a real department.
  if (!['FRONT_DESK', 'FB', 'LAUNDRY', 'TOURS', 'GENERAL'].includes(department)) {
    throw new AccountingError('VALIDATION_ERROR', 'قسم الربط غير صحيح — اختر قسمًا معروفًا (استقبال/بوفيه/لاندري/رحلات/عام)', 400);
  }
  const methodRow = await db.prepare('SELECT id FROM payment_methods WHERE property_id = ? AND code = ?').get(pid, methodCode);
  if (!methodRow) throw new AccountingError('NOT_FOUND', 'طريقة الدفع غير موجودة — أنشئها أولًا من إعدادات طرق الدفع ثم اربطها', 404);
  const containerRow = await db.prepare('SELECT id, kind, currency FROM cash_containers WHERE property_id = ? AND id = ?').get(pid, containerId) as { id: number; kind: string; currency: string } | undefined;
  if (!containerRow) throw new AccountingError('NOT_FOUND', 'الحاوية غير موجودة في هذا الفندق — حدّث الصفحة واختر من جديد', 404);
  // Hierarchy (100): a link only joins a method to a container of
  // the kind it owns — no separate InstaPay container.
  if (b.linked !== false) {
    const kinds = METHOD_CONTAINER_KINDS[methodCode];
    if (String(containerRow.kind || '').toUpperCase() === 'INSTAPAY' || (kinds && !kinds.includes(String(containerRow.kind || '').toUpperCase()))) {
      throw new AccountingError('CONTAINER_NOT_LINKED', 'الحاوية دي مش من نوع طريقة الدفع دي — إنستاباي بيروح الحساب البنكي اللي عليه الإنستا مش حاوية لوحده', 409);
    }
    // Muhammad 2026-12-29: the USD bank (Booking) account links to
    // accommodation only — never buffet/laundry/tours/general.
    if (methodCode === 'BANK_INSTAPAY' && department !== 'FRONT_DESK'
      && String(containerRow.kind || '').toUpperCase() === 'BANK'
      && String(containerRow.currency || '').toUpperCase() === 'USD') {
      throw new AccountingError('CONTAINER_NOT_LINKED', 'الحساب الدولاري بتاع بوكينج مرتبط بخزنة الإقامة بس — ما يتربطش بالبوفيه ولا اللاندري ولا الرحلات', 409);
    }
  }
  if (b.linked === false) {
    await db.prepare('DELETE FROM payment_method_containers WHERE property_id = ? AND method_code = ? AND container_id = ? AND department = ?')
      .run(pid, methodCode, containerId, department);
  } else {
    await db.prepare(
      `INSERT INTO payment_method_containers (property_id, method_code, container_id, department, is_default)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`
    ).run(pid, methodCode, containerId, department, b.isDefault === true);
  }
  res.json({ ok: true, methods: await listPaymentMethods(db, pid, department) });
});
financeRouter.get('/cash/containers/picker', requireAuth, requirePermission('cash.view', 'payments.record', 'fb.operate', 'laundry.operate', 'tours.operate', 'expenses.record', 'hr.payroll.prepare', 'monthly_essentials.manage'), async (req: AuthedRequest, res) => {
  const db = getDb(); const pid = req.user!.propertyId;
  const containers = await enrichContainers(db, pid);
  res.json({ containers: containers.filter((c:any)=>c.is_active!==0).map((c:any)=>({ id:c.id, code:c.code, name_ar:c.name_ar, name_en:c.name_en, kind:c.kind, currency:c.currency, is_shared:c.is_shared, is_mirror:c.is_mirror, is_active:c.is_active, boxes:c.boxes })) });
});
financeRouter.get('/cash/containers', requireAuth, requirePermission('cash.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const containers = await enrichContainers(db, pid);
  const transactions = await db
    .prepare(
      `SELECT cct.*, cc.name_ar AS container_name_ar, cc.code AS container_code,
              cc2.name_ar AS counter_name_ar, u.full_name AS user_name
       FROM cash_container_transactions cct
       JOIN cash_containers cc ON cc.id = cct.container_id
       LEFT JOIN cash_containers cc2 ON cc2.id = cct.counter_container_id
       LEFT JOIN users u ON u.id = cct.created_by
       WHERE cct.property_id = ? ORDER BY cct.id DESC LIMIT 100`
    )
    .all(pid);
  res.json({ containers, transactions, totals: computeContainerTotals(containers, await getBaseCurrency(db, pid)) });
});

// ===== CASH SNAPSHOT (read-only, as-of a past moment) =====
// GET /api/finance/cash/snapshot?at=ISO — per-container / per-box
// balances AS OF that moment, computed from movement history, NEVER
// current balances relabelled:
//   - per container: balance_after of the last
//     cash_container_transactions row at/before `at`; when there is no
//     movement yet, the container's opening_balance (the opening
//     position — a container created after `at` has no earlier
//     movements, so it contributes its opening balance).
//   - FX conversion uses the stored rate as of `at` (latest
//     exchange_rates row at/before `at`); when no rate existed yet at
//     that moment, the latest stored rate overall is used and flagged
//     (fx_rate_asof: 'latest'); with no stored rate at all the
//     container is listed in fx_unconverted_container_ids and excluded
//     from the base total — never added 1:1.
//   - the shared container is counted ONCE in the grand total; the
//     per-box view lists each container's PORTION in that box
//     (migration 023), so the box totals partition the grand total
//     instead of overlapping.
//   - the portions are derived from movement history per
//     (container, box) plus the migration-021 merge-JE credit
//     allocation, with any unattributable difference absorbed by the
//     primary box's portion (residual rule, computed as-of) — the
//     same derivation as migration 023's backfill.
// No data changes: no writes of any kind in this handler.
financeRouter.get('/finance/cash/snapshot', requireAuth, requirePermission('cash.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const base = await getBaseCurrency(db, pid);
  const atRaw = String(req.query.at || '');
  const atDate = new Date(atRaw);
  if (!atRaw || Number.isNaN(atDate.getTime())) {
    throw new AccountingError('VALIDATION_ERROR', 'حدد لحظة صحيحة للقطة (at بصيغة ISO مثل 2026-11-30T12:00:00Z)');
  }
  const atIso = atDate.toISOString();
  const atDay = atIso.slice(0, 10);

  // Migration 023 — the migration-021 merge journal, as of `at`:
  // JE-MERGE-021 (reference MERGE-CASH-021). Its CREDIT lines are
  // the true per-box split of the merged money (the merge ADJUSTMENT
  // container rows were all logged against the buffet box, so
  // history alone would misattribute them). The allocation only
  // applies at/after the JE's entry_date — before the merge the
  // money sat in its original boxes/containers. The JE's DEBIT line
  // is the reclass receiving side (the shared container's own GL
  // account), never a portion. (Note: the merge ADJUSTMENT rows
  // carry no journal_entry_id, so they are identified by tx_type +
  // the 'migration 021' marker in their description.)
  let mergeJeId: number | null = null;
  const mergeAllocByContainer = new Map<number, Map<number, number>>();
  const mergeJe = await db
    .prepare(
      `SELECT id, entry_date FROM journal_entries
       WHERE property_id = ? AND (reference_number = 'MERGE-CASH-021' OR entry_number = 'JE-MERGE-021')
       ORDER BY id ASC LIMIT 1`
    )
    .get(pid) as { id: number; entry_date: string } | undefined;
  if (mergeJe && String(mergeJe.entry_date || '') <= atDay) {
    mergeJeId = Number(mergeJe.id);
    const mLines = await db
      .prepare(
        `SELECT jl.account_id, jl.debit, jl.credit FROM journal_lines jl WHERE jl.journal_entry_id = ?`
      )
      .all(mergeJeId) as Array<{ account_id: number; debit: number; credit: number }>;
    const debitAccounts = new Set(mLines.filter((l) => Number(l.debit) > 0).map((l) => l.account_id));
    const mergedContainer = debitAccounts.size > 0
      ? (await db.prepare(`SELECT id FROM cash_containers WHERE property_id = ? AND account_id IN (${[...debitAccounts].map(() => '?').join(',')}) LIMIT 1`).get(pid, ...[...debitAccounts]) as { id: number } | undefined)
      : undefined;
    if (mergedContainer) {
      const boxByAccount = new Map<number, number>();
      for (const b of await db.prepare('SELECT id, account_id FROM cash_boxes WHERE property_id = ?').all(pid) as Array<{ id: number; account_id: number }>) {
        boxByAccount.set(b.account_id, b.id);
      }
      const alloc = new Map<number, number>();
      for (const line of mLines) {
        if (Number(line.credit) <= 0) continue;
        const boxId = boxByAccount.get(line.account_id);
        if (!boxId) continue;
        const linked = await db.prepare('SELECT 1 FROM cash_box_containers WHERE property_id = ? AND container_id = ? AND cash_box_id = ?').get(pid, mergedContainer.id, boxId);
        if (!linked) continue;
        alloc.set(boxId, roundMoney((alloc.get(boxId) || 0) + Number(line.credit)));
      }
      mergeAllocByContainer.set(mergedContainer.id, alloc);
    }
  }

  const rateAsOf = async (
    from: string,
    to: string
  ): Promise<{ rate: number; source: string; fetchedAt: string; asof: 'at' | 'latest' } | null> => {
    const direct = async (cutoff: string | null) => {
      const row = await db
        .prepare(
          `SELECT rate, source, fetched_at FROM exchange_rates
           WHERE property_id = ? AND currency_from = ? AND currency_to = ?
             ${cutoff ? 'AND fetched_at <= ?' : ''}
           ORDER BY fetched_at DESC, id DESC LIMIT 1`
        )
        .get(pid, from, to, ...(cutoff ? [cutoff] : [])) as
        | { rate: number; source: string; fetched_at: string }
        | undefined;
      if (row) return { rate: row.rate, source: row.source, fetchedAt: row.fetched_at };
      const rev = await db
        .prepare(
          `SELECT rate, source, fetched_at FROM exchange_rates
           WHERE property_id = ? AND currency_from = ? AND currency_to = ?
             ${cutoff ? 'AND fetched_at <= ?' : ''}
           ORDER BY fetched_at DESC, id DESC LIMIT 1`
        )
        .get(pid, to, from, ...(cutoff ? [cutoff] : [])) as
        | { rate: number; source: string; fetched_at: string }
        | undefined;
      if (rev && Number(rev.rate) > 0) {
        return { rate: 1 / Number(rev.rate), source: `${rev.source} (inverted)`, fetchedAt: rev.fetched_at };
      }
      return null;
    };
    const atRate = await direct(atIso);
    if (atRate) return { ...atRate, asof: 'at' as const };
    const latest = await direct(null);
    if (latest) return { ...latest, asof: 'latest' as const };
    return null;
  };

  const containers = (await enrichContainers(db, pid)).filter((c) => Boolean(c.is_active));
  const byContainer = [];
  const byCurrencyMap = new Map<string, number>();
  const fxUnconverted: number[] = [];
  let fxRateAsof: 'at' | 'latest' | 'none' = 'at';
  let grandTotalBase = 0;
  for (const c of containers) {
    const last = await db
      .prepare(
        `SELECT balance_after FROM cash_container_transactions
         WHERE property_id = ? AND container_id = ? AND created_at <= ?
         ORDER BY created_at DESC, id DESC LIMIT 1`
      )
      .get(pid, c.id, atIso) as { balance_after: number } | undefined;
    const balance = roundMoney(last ? last.balance_after : c.opening_balance);
    let balanceBase = balance;
    let fxNote = '';
    let fxRate: { rate: number } | null = null;
    if (c.currency.toUpperCase() !== base.toUpperCase()) {
      const r = await rateAsOf(c.currency, base);
      if (r) {
        fxRate = r;
        balanceBase = roundMoney(balance * r.rate);
        fxNote = r.asof === 'latest' ? 'latest-rate' : '';
        if (r.asof === 'latest') fxRateAsof = 'latest';
      } else {
        fxUnconverted.push(c.id);
        balanceBase = 0;
        fxNote = 'no-rate';
      }
    }
    grandTotalBase = roundMoney(grandTotalBase + balanceBase);
    byCurrencyMap.set(c.currency, roundMoney((byCurrencyMap.get(c.currency) || 0) + balance));
    // Migration 023 — as-of portions for this container: opening
    // allocation + signed movements for that (container, box) up to
    // `at`, excluding the migration-021 merge ADJUSTMENT rows, plus
    // the merge-JE credit allocation when the JE existed by `at`.
    // The residual is computed as-of: the primary box's portion
    // absorbs the difference between the container's as-of total
    // and the sum of the derived as-of portions (this also covers
    // movements whose cash_box_id is NULL or points at a box that
    // no longer exists).
    const alloc = mergeAllocByContainer.get(c.id) || new Map<number, number>();
    const portions: Array<{ box_id: number; box_code: string; box_name_ar: string; balance: number; balance_base: number }> = [];
    for (const p of c.portions) {
      const sumRow = await db
        .prepare(
          `SELECT COALESCE(SUM(signed_amount), 0) AS s
           FROM cash_container_transactions
           WHERE property_id = ? AND container_id = ? AND cash_box_id = ? AND created_at <= ?
             AND NOT (tx_type = 'ADJUSTMENT' AND (description LIKE '%migration 021%' ${mergeJeId ? 'OR journal_entry_id = ?' : ''}))`
        )
        .get(pid, c.id, p.box_id, atIso, ...(mergeJeId ? [mergeJeId] : [])) as { s: number };
      const portionBalance = roundMoney(sumRow.s + (alloc.get(p.box_id) || 0));
      portions.push({
        box_id: p.box_id,
        box_code: p.box_code,
        box_name_ar: p.box_name_ar,
        balance: portionBalance,
        balance_base: fxRate ? roundMoney(portionBalance * fxRate.rate) : portionBalance
      });
    }
    if (portions.length > 0) {
      const derivedSum = roundMoney(portions.reduce((s, p) => s + p.balance, 0));
      const residual = roundMoney(balance - derivedSum);
      if (residual !== 0) {
        const primary = portions.find((p) => p.box_id === c.primary_box_id) || portions[0];
        primary.balance = roundMoney(primary.balance + residual);
        primary.balance_base = fxRate ? roundMoney(primary.balance * fxRate.rate) : primary.balance;
      }
    }
    byContainer.push({
      container_id: c.id,
      code: c.code,
      name_ar: c.name_ar,
      kind: c.kind,
      currency: c.currency,
      balance,
      balance_base: balanceBase,
      is_shared: c.is_shared,
      is_mirror: c.is_mirror,
      fx_note: fxNote,
      boxes: c.boxes,
      portions: portions.map((p) => ({ box_id: p.box_id, box_code: p.box_code, box_name_ar: p.box_name_ar, balance: p.balance, balance_base: p.balance_base }))
    });
  }
  if (fxUnconverted.length === containers.filter((c) => c.currency.toUpperCase() !== base.toUpperCase()).length && fxUnconverted.length > 0) {
    fxRateAsof = 'none';
  }
  // Per-box view (migration 023): a box shows the PORTIONS of the
  // containers linked to it as of `at` — not each container's full
  // balance. The portions partition the container totals, so the
  // box totals add up to the grand total.
  const boxMap = new Map<number, { box_id: number; box_code: string; box_name_ar: string; totals_by_currency: Array<{ currency: string; total: number }>; total_base: number }>();
  for (const c of byContainer) {
    for (const p of (c as { portions: Array<{ box_id: number; box_code: string; box_name_ar: string; balance: number; balance_base: number }> }).portions) {
      const entry = boxMap.get(p.box_id) || {
        box_id: p.box_id, box_code: p.box_code, box_name_ar: p.box_name_ar,
        totals_by_currency: [] as Array<{ currency: string; total: number }>,
        total_base: 0
      };
      const tc = entry.totals_by_currency.find((t) => t.currency === c.currency);
      if (tc) tc.total = roundMoney(tc.total + p.balance);
      else entry.totals_by_currency.push({ currency: c.currency, total: roundMoney(p.balance) });
      // A foreign-currency container with no rate at `at` is
      // excluded from base totals (never 1:1) — same as its
      // container-level balance_base of 0.
      entry.total_base = roundMoney(entry.total_base + (c.fx_note === 'no-rate' ? 0 : p.balance_base));
      boxMap.set(p.box_id, entry);
    }
  }
  const currentTotals = computeContainerTotals(await enrichContainers(db, pid), base);
  res.json({
    at: atIso,
    baseCurrency: base,
    grand_total_base: grandTotalBase,
    totals_currency: base,
    by_currency: [...byCurrencyMap.entries()].map(([currency, total]) => ({ currency, total })).sort((a, b) => a.currency.localeCompare(b.currency)),
    by_container: byContainer,
    by_box: [...boxMap.values()].sort((a, b) => a.box_id - b.box_id),
    fx_unconverted_container_ids: fxUnconverted,
    fx_rate_asof: fxRateAsof,
    current_grand_total_base: currentTotals.grand_total_base
  });
});

// ===== CASH PENDING SUMMARY (confirmed vs pending, read-only) =====
// Pending = payments with status PENDING_APPROVAL. The box is the
// payment's own cash_box_id — createPaymentRecord ALWAYS stores the
// box derived from the chosen container alongside container_id, so
// container-based payments are already covered by the per-box pending
// query. The COALESCE below is a safety net for any legacy row whose
// cash_box_id is missing: it falls back to the container's primary
// box. amounts are the payments' base-currency accounting amounts.
// fb_credit_payments / staff_buffet_payments have no pending status
// (they are settled on payment), so they are not part of pending.
financeRouter.get('/finance/cash/pending-summary', requireAuth, requirePermission('cash.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const base = await getBaseCurrency(db, pid);
  const rows = await db
    .prepare(
      `SELECT COALESCE(p.cash_box_id, cc.primary_box_id) AS box_id,
              COUNT(*) AS cnt, COALESCE(SUM(p.amount), 0) AS total
       FROM payments p
       LEFT JOIN cash_containers cc ON cc.id = p.container_id
       WHERE p.property_id = ? AND p.status = 'PENDING_APPROVAL'
       GROUP BY box_id ORDER BY total DESC`
    )
    .all(pid) as Array<{ box_id: number | null; cnt: number; total: number }>;
  const byBox = await Promise.all(rows.map(async (r) => {
    const box = r.box_id
      ? (await db.prepare('SELECT code, name_ar FROM cash_boxes WHERE id = ? AND property_id = ?').get(r.box_id, pid) as
          | { code: string; name_ar: string }
          | undefined)
      : undefined;
    return {
      box_id: r.box_id,
      box_code: box?.code ?? '',
      box_name_ar: box?.name_ar ?? '—',
      pending: roundMoney(r.total),
      count: r.cnt
    };
  }));
  res.json({
    baseCurrency: base,
    total_pending: roundMoney(byBox.reduce((s, b) => s + b.pending, 0)),
    pending_count: byBox.reduce((s, b) => s + b.count, 0),
    boxes_with_pending: byBox.filter((b) => b.pending > 0).length,
    by_box: byBox
  });
});

financeRouter.get('/cash/containers/:id/transactions', requireAuth, requirePermission('cash.operate', 'accounting.view', 'owner_reports.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const container = await getContainerOrThrow(db, pid, Number(req.params.id));
  const transactions = await db
    .prepare(
      `SELECT cct.*, cc.name_ar AS container_name_ar, cc.code AS container_code,
              cc2.name_ar AS counter_name_ar, cb.name_ar AS box_name_ar, u.full_name AS user_name
       FROM cash_container_transactions cct
       JOIN cash_containers cc ON cc.id = cct.container_id
       LEFT JOIN cash_containers cc2 ON cc2.id = cct.counter_container_id
       LEFT JOIN cash_boxes cb ON cb.id = cct.cash_box_id
       LEFT JOIN users u ON u.id = cct.created_by
       WHERE cct.property_id = ? AND cct.container_id = ? ORDER BY cct.id DESC LIMIT 100`
    )
    .all(pid, container.id);
  res.json({ container: { id: container.id, code: container.code, name_ar: container.name_ar }, transactions });
});

// ===== CASH CONTAINERS — CREATE / EDIT / LINK =====
financeRouter.post('/cash/containers', requireAuth, requirePermission('cash.operate'), async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const pid = req.user!.propertyId;
    const b = (req.body || {}) as Record<string, unknown>;
    const nameAr = String(b.nameAr || b.name_ar || '').trim();
    const nameEn = String(b.nameEn || b.name_en || nameAr).trim();
    if (!nameAr) throw new AccountingError('VALIDATION_ERROR', 'الاسم العربي للحاوية مطلوب');
    const kind = validateContainerKind(String(b.kind || 'CASH'));
    const provider = String(b.provider || (kind === 'INSTAPAY' ? 'INSTAPAY' : '')).trim().toUpperCase();
    if (kind === 'WALLET' && !provider) {
      throw new AccountingError('PROVIDER_REQUIRED', 'المحفظة تتطلب تحديد مزود الخدمة (مثل فودافون كاش أو أورنج كاش)');
    }
    if (provider && !/^[A-Z0-9_]+$/.test(provider)) {
      throw new AccountingError('INVALID_PROVIDER', 'رمز مزود المحفظة غير صحيح');
    }
    const currency = String(b.currency || await getBaseCurrency(db, pid)).trim().toUpperCase();
    // QA 2026-12-28: any string used to become a container currency
    // (XXX/JPY/BTC) with its opening balance posted 1:1 to the GL.
    if (!(ALL_CURRENCIES as readonly string[]).includes(currency)) {
      throw new AccountingError('INVALID_CURRENCY', `عملة الحاوية ${currency} غير مدعومة — اختر من العملات المتاحة (${ALL_CURRENCIES.join('، ')})`, 400);
    }
    const opening = parseStrictMoney(b.openingBalance ?? b.opening_balance ?? 0, { allowZero: true, decimals: currencyDecimals(currency) }) ?? (() => { throw new AccountingError('INVALID_AMOUNT', 'الرصيد الافتتاحي يجب أن يكون رقمًا عاديًا صفرًا أو أكبر وبأصغر وحدة في العملة بالضبط', 400); })();
    // Value the opening in base currency BEFORE writing anything: a
    // foreign opening with no stored rate is refused, never 1:1.
    const openingBase = opening > 0
      ? await containerMovementBase(db, pid, currency, opening)
      : { baseAmount: 0, fxRate: null, fxSource: '' };
    if (opening < 0) throw new AccountingError('VALIDATION_ERROR', 'الرصيد الافتتاحي لا يمكن أن يكون سالبًا');
    const rawBoxIds: unknown[] = Array.isArray(b.boxIds) ? b.boxIds : Array.isArray(b.box_ids) ? (b.box_ids as unknown[]) : [];
    const boxIds = [...new Set(rawBoxIds.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0))];
    if (boxIds.length === 0) {
      throw new AccountingError('VALIDATION_ERROR', 'اختر الخزنة التي تنتمي إليها الحاوية (خزنة واحدة على الأقل)');
    }
    const boxes = await Promise.all(boxIds.map(async (id) => {
      const box = await db.prepare('SELECT id, code, name_ar, currency FROM cash_boxes WHERE id = ? AND property_id = ?').get(id, pid) as
        | { id: number; code: string; name_ar: string; currency: string }
        | undefined;
      if (!box) throw new AccountingError('NOT_FOUND', `الخزينة رقم ${id} غير موجودة`, 404);
      return box;
    }));
    const code = String(b.code || '').trim().toUpperCase() || await nextContainerCode(db, pid);
    const dup = await db.prepare('SELECT id FROM cash_containers WHERE property_id = ? AND code = ?').get(pid, code);
    if (dup) throw new AccountingError('DUPLICATE_CODE', `كود الحاوية ${code} مستخدم من قبل`, 409);

    const accountId = await resolveCashBoxGlAccount(db, pid, b, nameAr, nameEn);
    // Primary box: the first linked box, unless it already mirrors
    // another container (one box mirrors at most one container).
    let primaryBoxId: number | null = null;
    for (const box of boxes) {
      const taken = await db.prepare('SELECT id FROM cash_containers WHERE property_id = ? AND primary_box_id = ?').get(pid, box.id);
      if (!taken) { primaryBoxId = box.id; break; }
    }
    const isShared = boxIds.length > 1 || Boolean(b.isShared ?? b.is_shared);
    const ins = await db.prepare(
      `INSERT INTO cash_containers (property_id, code, name_ar, name_en, kind, currency, account_id, opening_balance, current_balance, primary_box_id, provider, account_ref, is_shared, is_mirror)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, false)`
    ).run(pid, code, nameAr, nameEn, kind, currency, accountId, opening, opening, primaryBoxId, provider, String(b.accountRef || b.account_ref || ''), isShared);
    const containerId = Number(ins.lastInsertRowid);
    // QA29 (098): creating a container is the manager's explicit
    // decision — link it to its payment method by kind so its
    // currency can actually collect (never as a new default).
    await ensurePaymentMethods(db, pid);
    await linkContainerByKind(db, pid, { id: containerId, code, kind, currency }, false);
    for (const box of boxes) {
      // Migration 023: the opening money physically sits in the
      // first linked box — that link carries the opening portion,
      // the other links start at 0.
      await db.prepare('INSERT INTO cash_box_containers (property_id, cash_box_id, container_id, balance) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING')
        .run(pid, box.id, containerId, box.id === boxes[0].id ? opening : 0);
    }

    let journalEntryId: number | null = null;
    if (opening > 0) {
      const capitalId = await getAccountIdByRole(db, pid, 'CAPITAL');
      const je = await postJournalEntry(db, {
        propertyId: pid,
        entryDate: formatDateISO(),
        sourceModule: 'CASH_CONTAINER',
        referenceNumber: code,
        description: `رصيد افتتاحي لحاوية ${nameAr} (${code})`,
        createdBy: req.user!.id,
        lines: [
          { accountId, debit: openingBase.baseAmount, credit: 0, description: `رصيد افتتاحي ${code} (${opening} ${currency}${openingBase.fxRate ? ` بسعر ${openingBase.fxRate}` : ''})` },
          { accountId: capitalId, debit: 0, credit: openingBase.baseAmount, description: 'رأس المال الافتتاحي' }
        ]
      });
      journalEntryId = je.id;
      await db.prepare(
        `INSERT INTO cash_container_transactions (property_id, container_id, cash_box_id, tx_type, amount, signed_amount, balance_after, currency, fx_rate, fx_source, amount_converted, description, journal_entry_id, created_by)
         VALUES (?, ?, ?, 'OPENING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(pid, containerId, boxes[0].id, opening, opening, opening, currency, openingBase.fxRate, openingBase.fxSource, openingBase.baseAmount, `رصيد افتتاحي ${nameAr}`, je.id, req.user!.id);
      // The money physically sits in the first linked box: keep the
      // legacy box total in sync with the container total.
      if (String(boxes[0].currency || '').toUpperCase() === currency) {
        const firstBox = await db.prepare('SELECT current_balance FROM cash_boxes WHERE id = ?').get(boxes[0].id) as { current_balance: number };
        const newBoxBal = roundMoneyDecimals(firstBox.current_balance + opening, currencyDecimals(currency));
        await db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBoxBal, boxes[0].id);
        await db.prepare(
          `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, description, journal_entry_id, created_by)
           VALUES (?, ?, 'DEPOSIT', ?, ?, ?, ?, ?, ?)`
        ).run(pid, boxes[0].id, opening, opening, newBoxBal, `رصيد افتتاحي حاوية ${nameAr}`, je.id, req.user!.id);
      }
    }

    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CASH_CONTAINER_CREATED',
      entityType: 'CASH_CONTAINER',
      entityId: containerId,
      entityLabel: code,
      messageAr: `تم إنشاء حاوية ${nameAr} (${code}) — ${CONTAINER_KIND_AR[kind] || kind} ${currency} — في ${boxes.map((x) => x.name_ar).join('، ')}${isShared ? ' (مشتركة — تُحسب مرة واحدة في الإجمالي)' : ''} برصيد افتتاحي ${opening} ${currency}`,
      after: { code, nameAr, kind, provider, currency, opening, boxIds, isShared, accountId, journalEntryId }
    });
    const created = (await enrichContainers(db, pid)).find((x) => x.id === containerId);
    return { statusCode: 201, body: { container: created, journalEntryId } };
  });
});

financeRouter.patch('/cash/containers/:id', requireAuth, requirePermission('cash.operate'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const containerId = Number(req.params.id);
  const b = (req.body || {}) as Record<string, unknown>;
  const out = await withTransaction(async () => {
    const c = await getContainerOrThrow(db, pid, containerId);
    for (const k of ['openingBalance', 'opening_balance', 'currentBalance', 'current_balance']) {
      if (b[k] !== undefined && Number(b[k]) !== Number((c as unknown as Record<string, unknown>)[k.startsWith('opening') ? 'opening_balance' : 'current_balance'] || 0)) {
        throw new AccountingError('BALANCE_NOT_EDITABLE', 'الرصيد الافتتاحي/الحالي لا يُعدَّل من هنا — صحّح بقيد محاسبي معتمد عشان يفضل أثره في الدفاتر', 409);
      }
    }
    if (b.currency !== undefined && String(b.currency).trim().toUpperCase() !== String(c.currency).toUpperCase()) {
      throw new AccountingError('CURRENCY_LOCKED', `لا يمكن تغيير عملة الحاوية ${c.name_ar} بعد إنشائها (${c.currency})`, 409);
    }
    const nameAr = b.nameAr !== undefined || b.name_ar !== undefined ? String(b.nameAr ?? b.name_ar ?? '').trim() : c.name_ar;
    const nameEn = b.nameEn !== undefined || b.name_en !== undefined ? String(b.nameEn ?? b.name_en ?? '').trim() : c.name_en;
    if (!nameAr) throw new AccountingError('VALIDATION_ERROR', 'الاسم العربي مطلوب');
    const accountRef = b.accountRef !== undefined || b.account_ref !== undefined ? String(b.accountRef ?? b.account_ref ?? '') : c.account_ref;
    const isActive = b.isActive !== undefined || b.is_active !== undefined ? (b.isActive ?? b.is_active ? true : false) : Boolean(c.is_active);
    if (!isActive && Boolean(c.is_active)) {
      const bal = await containerLiveBalance(db, pid, c);
      if (roundMoney(bal) !== 0) {
        throw new AccountingError('NON_ZERO_BALANCE', `لا يمكن إيقاف ${c.name_ar} — رصيدها غير صفر (${bal} ${c.currency})، حوّل الرصيد أولًا`, 409);
      }
    }
    await db.prepare('UPDATE cash_containers SET name_ar = ?, name_en = ?, account_ref = ?, is_active = ? WHERE id = ? AND property_id = ?')
      .run(nameAr, nameEn, accountRef, isActive, containerId, pid);
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CASH_CONTAINER_UPDATED',
      entityType: 'CASH_CONTAINER',
      entityId: containerId,
      entityLabel: c.code,
      messageAr: `تم تعديل حاوية ${nameAr} (${c.code})${!isActive ? ' — تم إيقافها' : ''}`,
      before: { name_ar: c.name_ar, is_active: c.is_active },
      after: { nameAr, isActive }
    });
    const updated = (await enrichContainers(db, pid)).find((x) => x.id === containerId);
    return { container: updated };
  });
  res.json(out);
});

financeRouter.post('/cash/containers/:id/link', requireAuth, requirePermission('cash.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const containerId = Number(req.params.id);
  const { boxId } = (req.body || {}) as { boxId?: number };
  const out = await withTransaction(async () => {
    const c = await getContainerOrThrow(db, pid, containerId);
    const box = await db.prepare('SELECT id, name_ar FROM cash_boxes WHERE id = ? AND property_id = ?').get(Number(boxId), pid) as
      | { id: number; name_ar: string }
      | undefined;
    if (!box) throw new AccountingError('NOT_FOUND', 'الخزينة غير موجودة', 404);
    await db.prepare('INSERT INTO cash_box_containers (property_id, cash_box_id, container_id, balance) VALUES (?, ?, ?, 0) ON CONFLICT DO NOTHING').run(pid, box.id, containerId);
    const links = await db.prepare('SELECT COUNT(*) AS cnt FROM cash_box_containers WHERE property_id = ? AND container_id = ?').get(pid, containerId) as { cnt: number };
    const isShared = links.cnt > 1 ? true : Boolean(c.is_shared);
    await db.prepare('UPDATE cash_containers SET is_shared = ? WHERE id = ?').run(isShared, containerId);
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CASH_CONTAINER_LINKED',
      entityType: 'CASH_CONTAINER',
      entityId: containerId,
      entityLabel: c.code,
      messageAr: `تم ربط حاوية ${c.name_ar} (${c.code}) بخزنة ${box.name_ar}${isShared ? ' — الحاوية الآن مشتركة وتُحسب مرة واحدة في الإجمالي' : ''}`,
      after: { boxId: box.id, isShared }
    });
    const updated = (await enrichContainers(db, pid)).find((x) => x.id === containerId);
    return { container: updated };
  });
  res.json(out);
});

financeRouter.post('/cash/containers/:id/unlink', requireAuth, requirePermission('cash.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const containerId = Number(req.params.id);
  const { boxId } = (req.body || {}) as { boxId?: number };
  const out = await withTransaction(async () => {
    const c = await getContainerOrThrow(db, pid, containerId);
    const links = await db.prepare('SELECT COUNT(*) AS cnt FROM cash_box_containers WHERE property_id = ? AND container_id = ?').get(pid, containerId) as { cnt: number };
    if (links.cnt <= 1) {
      throw new AccountingError('VALIDATION_ERROR', 'لا يمكن فك ربط آخر خزنة عن الحاوية — الحاوية يجب أن تنتمي لخزنة واحدة على الأقل', 409);
    }
    if (c.primary_box_id && Number(boxId) === c.primary_box_id) {
      throw new AccountingError('VALIDATION_ERROR', 'لا يمكن فك ربط الخزنة الأساسية للحاوية (الخزنة التي تعكس رصيدها) — انقل الرصيد أولًا', 409);
    }
    // Migration 023: unlinking a box that still holds a portion of
    // this container would make that money vanish from the totals —
    // move the portion out first (transfer / withdraw from that
    // box's portion).
    const portion = await getPortionBalance(db, pid, containerId, Number(boxId));
    if (portion !== 0) {
      throw new AccountingError('NON_ZERO_PORTION', `لا يمكن فك ربط هذه الخزنة عن الحاوية — ما زال فيها ${portion} ${c.currency} من رصيد الحاوية، انقل الرصيد أولًا`, 409);
    }
    const box = await db.prepare('SELECT id, name_ar FROM cash_boxes WHERE id = ? AND property_id = ?').get(Number(boxId), pid) as
      | { id: number; name_ar: string }
      | undefined;
    if (!box) throw new AccountingError('NOT_FOUND', 'الخزينة غير موجودة', 404);
    await db.prepare('DELETE FROM cash_box_containers WHERE property_id = ? AND cash_box_id = ? AND container_id = ?').run(pid, box.id, containerId);
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CASH_CONTAINER_UNLINKED',
      entityType: 'CASH_CONTAINER',
      entityId: containerId,
      entityLabel: c.code,
      messageAr: `تم فك ربط حاوية ${c.name_ar} (${c.code}) عن خزنة ${box.name_ar}`,
      after: { boxId: box.id }
    });
    const updated = (await enrichContainers(db, pid)).find((x) => x.id === containerId);
    return { container: updated };
  });
  res.json(out);
});

// ===== CASH CONTAINERS — MONEY MOVEMENTS =====
/**
 * Optional explicit box for a container movement (migration 023):
 * accepts `cashBoxId` or `cash_box_id` in the request body. When
 * given, the movement lands in THAT box's portion of the container
 * (the link is auto-created by applyContainerDelta when missing);
 * when absent, the container's primary box portion is used.
 * Returns null when no box was given.
 */
function cashBoxIdFromBody(b: Record<string, unknown>): number | null {
  const v = b.cashBoxId ?? b.cash_box_id;
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}
// QA28 roles P0: owner-money movements (capital deposit, profit
// withdrawal, equity withdrawal) by anyone but hotel manager / system
// admin become a manager approval request (SoD) instead of executing
// on cash.operate alone — a treasurer must not move owner money solo.
async function ownerMovementApproval(
  db: Db, req: AuthedRequest, kind: string, containerId: number, amount: number, currency: string,
  reason: string, extra: Record<string, unknown>
): Promise<{ statusCode: number; body: Record<string, unknown> } | null> {
  if (['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(req.user!.roleCode)) return null;
  const approval = await createApprovalRequest(db, {
    propertyId: req.user!.propertyId,
    operationType: 'OWNER_CASH_MOVEMENT',
    entityType: 'CASH_CONTAINER',
    entityId: containerId,
    amount,
    currency,
    reason,
    payload: { kind, containerId, amount, currency, reason, ...extra },
    requestedBy: req.user!.id
  });
  return {
    statusCode: 202,
    body: {
      ok: false, approvalRequired: true,
      approvalRequestId: approval.id, approvalRequestNumber: approval.requestNumber,
      message: `حركة مالك (رأس مال/أرباح) تحتاج اعتماد مدير الفندق — أُرسل الطلب ${approval.requestNumber} ولم يتحرك أي مال بعد`
    }
  };
}

financeRouter.post('/cash/containers/:id/deposit', requireAuth, requirePermission('cash.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const pid = req.user!.propertyId;
    const c = await getContainerOrThrow(db, pid, Number(req.params.id));
    const { amount, notes } = (req.body || {}) as { amount?: unknown; notes?: string };
    const boxId = cashBoxIdFromBody(req.body || {});
    const amt = parseStrictMoney(amount, { decimals: currencyDecimals(c.currency) });
    if (amt === null) throw new AccountingError('INVALID_AMOUNT', 'مبلغ الإيداع يجب أن يكون رقمًا أكبر من صفر وبأصغر وحدة في العملة بالضبط — راجع المبلغ والأصفار');
    const pendingApproval = await ownerMovementApproval(db, req, 'CAPITAL_DEPOSIT', c.id, amt, c.currency,
      `إيداع رأس مال في حاوية ${c.name_ar}${notes ? ` — ${notes}` : ''}`, { boxId });
    if (pendingApproval) return pendingApproval;
    const mv = await containerMovementBase(db, pid, c.currency, amt);
    const capitalId = await getAccountIdByRole(db, pid, 'CAPITAL');
    const je = await postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'CASH_CONTAINER',
      referenceNumber: c.code,
      description: `إيداع في حاوية ${c.name_ar}: ${notes || ''}`,
      createdBy: req.user!.id,
      lines: [
        { accountId: c.account_id, debit: mv.baseAmount, credit: 0, description: `إيداع ${c.code} (${amt} ${c.currency}${mv.fxRate ? ` بسعر ${mv.fxRate}` : ''})` },
        { accountId: capitalId, debit: 0, credit: mv.baseAmount, description: 'إيداع من المالك — رأس المال' }
      ]
    });
    const after = await applyContainerDelta(db, pid, c, amt, {
      txType: 'DEPOSIT',
      boxTxType: 'DEPOSIT',
      description: `إيداع من المالك${notes ? ` — ${notes}` : ''}`,
      journalEntryId: je.id,
      boxId,
      fxRate: mv.fxRate,
      fxSource: mv.fxSource,
      amountConverted: mv.baseAmount,
      userId: req.user!.id
    });
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CASH_CONTAINER_DEPOSIT',
      entityType: 'CASH_CONTAINER',
      entityId: c.id,
      entityLabel: c.code,
      messageAr: `تم إيداع ${amt} ${c.currency} في حاوية ${c.name_ar} — الرصيد الآن ${after} ${c.currency}`,
      after: { amount: amt, balanceAfter: after, journalEntryId: je.id }
    });
    const portionBoxId = await resolvePortionBoxId(db, pid, c, boxId);
    return { body: { ok: true, balance: after, journalEntryId: je.id, boxId: portionBoxId, portionBalance: portionBoxId ? await getPortionBalance(db, pid, c.id, portionBoxId) : null } };
  });
});

financeRouter.post('/cash/containers/:id/withdraw', requireAuth, requirePermission('cash.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const pid = req.user!.propertyId;
    const c = await getContainerOrThrow(db, pid, Number(req.params.id));
    const { amount, counterAccountId, notes } = (req.body || {}) as { amount?: unknown; counterAccountId?: number; notes?: string };
    const boxId = cashBoxIdFromBody(req.body || {});
    const amt = parseStrictMoney(amount, { decimals: currencyDecimals(c.currency) });
    if (amt === null) throw new AccountingError('INVALID_AMOUNT', 'مبلغ السحب يجب أن يكون رقمًا أكبر من صفر وبأصغر وحدة في العملة بالضبط — راجع المبلغ والأصفار');
    if (!counterAccountId) throw new AccountingError('VALIDATION_ERROR', 'اختر الحساب المقابل للسحب (مصروف / التزام / حقوق ملكية)');
    const counter = await db.prepare('SELECT id, code, name_ar, account_type, is_postable, is_active FROM chart_of_accounts WHERE id = ? AND property_id = ?').get(Number(counterAccountId), pid) as
      | { id: number; code: string; name_ar: string; account_type: string; is_postable: number; is_active: number }
      | undefined;
    if (!counter || !counter.is_postable || !counter.is_active) {
      throw new AccountingError('INVALID_ACCOUNT', 'الحساب المقابل غير موجود أو غير قابل للترحيل', 404);
    }
    if (counter.id === c.account_id) throw new AccountingError('INVALID_ACCOUNT', 'الحساب المقابل لا يمكن أن يكون حساب الحاوية نفسه');
    if (counter.account_type === 'EQUITY') {
      const pendingApproval = await ownerMovementApproval(db, req, 'EQUITY_WITHDRAWAL', c.id, amt, c.currency,
        `سحب من حاوية ${c.name_ar} إلى حقوق ملكية ${counter.name_ar}${notes ? ` — ${notes}` : ''}`,
        { boxId, counterAccountId: counter.id });
      if (pendingApproval) return pendingApproval;
    }
    const mv = await containerMovementBase(db, pid, c.currency, amt);
    const je = await postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'CASH_CONTAINER',
      referenceNumber: c.code,
      description: `سحب من حاوية ${c.name_ar} إلى ${counter.name_ar}: ${notes || ''}`,
      createdBy: req.user!.id,
      lines: [
        { accountId: counter.id, debit: mv.baseAmount, credit: 0, description: `سحب من ${c.code} (${amt} ${c.currency}${mv.fxRate ? ` بسعر ${mv.fxRate}` : ''}) — ${notes || ''}` },
        { accountId: c.account_id, debit: 0, credit: mv.baseAmount, description: `سحب من حاوية ${c.name_ar}` }
      ]
    });
    const after = await applyContainerDelta(db, pid, c, -amt, {
      txType: 'WITHDRAWAL',
      boxTxType: 'WITHDRAWAL',
      description: `سحب إلى ${counter.name_ar}${notes ? ` — ${notes}` : ''}`,
      journalEntryId: je.id,
      boxId,
      fxRate: mv.fxRate,
      fxSource: mv.fxSource,
      amountConverted: mv.baseAmount,
      userId: req.user!.id
    });
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CASH_CONTAINER_WITHDRAWAL',
      entityType: 'CASH_CONTAINER',
      entityId: c.id,
      entityLabel: c.code,
      messageAr: `تم سحب ${amt} ${c.currency} من حاوية ${c.name_ar} إلى ${counter.name_ar} — الرصيد الآن ${after} ${c.currency}`,
      after: { amount: amt, counterAccountId: counter.id, balanceAfter: after, journalEntryId: je.id }
    });
    const portionBoxId = await resolvePortionBoxId(db, pid, c, boxId);
    return { body: { ok: true, balance: after, journalEntryId: je.id, boxId: portionBoxId, portionBalance: portionBoxId ? await getPortionBalance(db, pid, c.id, portionBoxId) : null } };
  });
});

// ===== PROFIT WITHDRAWAL (سحب أرباح) =====
financeRouter.post('/cash/containers/:id/profit-withdrawal', requireAuth, requirePermission('cash.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const pid = req.user!.propertyId;
    const c = await getContainerOrThrow(db, pid, Number(req.params.id));
    const { amount, recipient, reason } = (req.body || {}) as { amount?: unknown; recipient?: string; reason?: string };
    const boxId = cashBoxIdFromBody(req.body || {});
    const amt = parseStrictMoney(amount, { decimals: currencyDecimals(c.currency) });
    if (amt === null) throw new AccountingError('INVALID_AMOUNT', 'مبلغ سحب الأرباح يجب أن يكون رقمًا أكبر من صفر وبأصغر وحدة في العملة بالضبط — راجع المبلغ والأصفار');
    const who = String(recipient || '').trim();
    const why = String(reason || '').trim();
    if (!who) throw new AccountingError('VALIDATION_ERROR', 'اسم المستلم (المالك) مطلوب لسحب الأرباح');
    if (why.length < 3) throw new AccountingError('REASON_REQUIRED', 'سبب سحب الأرباح مطلوب (3 أحرف على الأقل)');
    // Migration 043 (§10.2): a REGISTERED partner must never withdraw
    // through the old 3201 path (no approval, no cap) — that would
    // bypass every control of the profit-distribution scheme. Match
    // is by name (Arabic or English, case-insensitive); the 3201 path
    // stays open only for a non-partner owner.
    const partnerMatch = await db
      .prepare(
        `SELECT id, name_ar FROM partners
         WHERE property_id = ? AND (LOWER(TRIM(name_ar)) = LOWER(TRIM(?)) OR (name_en <> '' AND LOWER(TRIM(name_en)) = LOWER(TRIM(?)))) LIMIT 1`
      )
      .get(pid, who, who) as { id: number; name_ar: string } | undefined;
    if (partnerMatch) {
      throw new AccountingError(
        'USE_PARTNER_WITHDRAWAL',
        `«${partnerMatch.name_ar}» شريك مسجَّل في مخطط توزيع الأرباح — سحب الشريك يتم من صفحة «توزيع الأرباح» فقط (مستحق معتمد + اعتماد مدير)، وليس من مسار سحب الأرباح المباشر`,
        409
      );
    }
    const pendingApproval = await ownerMovementApproval(db, req, 'PROFIT_WITHDRAWAL', c.id, amt, c.currency,
      `سحب أرباح للمالك ${who} من حاوية ${c.name_ar}: ${why}`, { boxId, recipient: who });
    if (pendingApproval) return pendingApproval;
    const mv = await containerMovementBase(db, pid, c.currency, amt);
    const drawingsId = await getAccountIdByRole(db, pid, 'OWNER_DRAWINGS');
    const je = await postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'CASH_CONTAINER',
      referenceNumber: c.code,
      description: `سحب أرباح للمالك ${who} من حاوية ${c.name_ar}: ${why}`,
      createdBy: req.user!.id,
      lines: [
        { accountId: drawingsId, debit: mv.baseAmount, credit: 0, description: `سحب أرباح — ${who} — ${why} (${amt} ${c.currency}${mv.fxRate ? ` بسعر ${mv.fxRate}` : ''})` },
        { accountId: c.account_id, debit: 0, credit: mv.baseAmount, description: `سحب أرباح من حاوية ${c.name_ar}` }
      ]
    });
    const after = await applyContainerDelta(db, pid, c, -amt, {
      txType: 'PROFIT_WITHDRAWAL',
      boxTxType: 'WITHDRAWAL',
      description: `سحب أرباح للمالك ${who} — ${why}`,
      journalEntryId: je.id,
      boxId,
      fxRate: mv.fxRate,
      fxSource: mv.fxSource,
      amountConverted: mv.baseAmount,
      userId: req.user!.id
    });
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CASH_PROFIT_WITHDRAWAL',
      entityType: 'CASH_CONTAINER',
      entityId: c.id,
      entityLabel: c.code,
      messageAr: `تم سحب أرباح ${amt} ${c.currency} للمالك ${who} من حاوية ${c.name_ar} (${why}) — الرصيد الآن ${after} ${c.currency}`,
      reason: why,
      after: { amount: amt, recipient: who, balanceAfter: after, journalEntryId: je.id }
    });
    const portionBoxId = await resolvePortionBoxId(db, pid, c, boxId);
    return { body: { ok: true, balance: after, journalEntryId: je.id, boxId: portionBoxId, portionBalance: portionBoxId ? await getPortionBalance(db, pid, c.id, portionBoxId) : null } };
  });
});

// ===== CONTAINER → CONTAINER TRANSFER — PREVIEW / COVER HELPERS =====

type TransferPreviewIssue = { code: string; message: string; maxAvailable?: number };
type TransferCoverLeg = { boxId: number; boxCode: string; boxName: string; amount: number };
type TransferCover = { needed: number; legs: TransferCoverLeg[] };

type CashBoxRowLite = { id: number; code: string; name_ar: string; currency: string; current_balance: number };

async function getCashBoxRowOrThrow(db: Db, propertyId: number, boxId: number): Promise<CashBoxRowLite> {
  const box = await db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(boxId, propertyId) as
    | CashBoxRowLite
    | undefined;
  if (!box) throw new AccountingError('CASH_BOX_NOT_FOUND', 'Cash box not found', 404);
  return box;
}

/**
 * Plan how a transfer amount is taken from the FROM container's
 * portions (migration 023 model): the source box's portion first,
 * then — only when autoCover is on — the same container's portions
 * in other boxes, CB-MAIN first, then by box id. Every leg is at most
 * the portion available in that box, so no leg ever overdraws.
 */
async function planContainerCover(
  db: Db,
  propertyId: number,
  from: ContainerRow,
  sourceBoxId: number,
  amount: number
): Promise<{
  sourcePortion: number;
  sourceTaken: number;
  needed: number;
  legs: TransferCoverLeg[];
  totalAvailable: number;
  fullyCovered: boolean;
}> {
  const portions = await getContainerPortions(db, propertyId, from.id);
  const sourcePortion = roundMoney(portions.find((p) => p.box_id === sourceBoxId)?.balance ?? 0);
  const totalAvailable = roundMoney(portions.reduce((s, p) => s + p.balance, 0));
  const sourceTaken = Math.min(sourcePortion, amount);
  const needed = roundMoney(amount - sourceTaken);
  const legs: TransferCoverLeg[] = [];
  if (needed > 0) {
    let remaining = needed;
    const others = portions
      .filter((p) => p.box_id !== sourceBoxId && p.balance > 0)
      .sort((a, b) => (a.box_code === 'CB-MAIN' ? 0 : 1) - (b.box_code === 'CB-MAIN' ? 0 : 1) || a.box_id - b.box_id);
    for (const p of others) {
      if (remaining <= 0) break;
      const take = roundMoney(Math.min(p.balance, remaining));
      legs.push({ boxId: p.box_id, boxCode: p.box_code, boxName: p.box_name_ar, amount: take });
      remaining = roundMoney(remaining - take);
    }
  }
  return {
    sourcePortion,
    sourceTaken,
    needed,
    legs,
    totalAvailable,
    fullyCovered: totalAvailable >= amount
  };
}

/**
 * Per-box totals in the hotel base currency, from the portion model:
 * every box total is the sum of its containers' portions, each
 * converted at the latest STORED rate (a portion in a currency with
 * no stored rate is excluded, never added 1:1). The box totals
 * partition the grand total — a shared container is counted once per
 * box it actually sits in, never once per link.
 */
/**
 * Value box totals from an explicit portions list, the way the Cash
 * page does: every foreign portion at its latest STORED rate, never
 * at a transfer rate, never 1:1 (a portion with no stored rate is
 * excluded). The transfer preview reuses this with hypothetical
 * post-transfer portions, so its totals match what the page will
 * show after the transfer executes.
 */
async function valueBoxTotalsFromPortions(
  db: Db,
  propertyId: number,
  portions: Array<{ box_id: number; balance: number; currency: string }>
): Promise<Array<{ boxId: number; boxCode: string; total: number }>> {
  const base = await getBaseCurrency(db, propertyId);
  const boxes = await db
    .prepare('SELECT id, code FROM cash_boxes WHERE property_id = ? ORDER BY id ASC')
    .all(propertyId) as Array<{ id: number; code: string }>;
  return await Promise.all(boxes.map(async (b) => {
    let total = 0;
    for (const p of portions) {
      if (p.box_id !== b.id || p.balance === 0) continue;
      const cur = String(p.currency || base).toUpperCase();
      if (cur === base.toUpperCase()) total = roundMoney(total + p.balance);
      else {
        const stored = await getStoredRate(db, propertyId, cur, base);
        if (stored) total = roundMoney(total + roundMoney(p.balance * stored.rate));
      }
    }
    return { boxId: b.id, boxCode: b.code, total: roundMoney(total) };
  }));
}

async function computeBoxTotalsBase(
  db: Db,
  propertyId: number
): Promise<Array<{ boxId: number; boxCode: string; total: number }>> {
  const portions = await db
    .prepare(
      `SELECT cbc.cash_box_id AS box_id, COALESCE(cbc.balance, 0) AS balance, cc.currency AS currency
       FROM cash_box_containers cbc JOIN cash_containers cc ON cc.id = cbc.container_id
       WHERE cbc.property_id = ?`
    )
    .all(propertyId) as Array<{ box_id: number; balance: number; currency: string }>;
  return await valueBoxTotalsFromPortions(db, propertyId, portions);
}

/**
 * Non-throwing FX resolution for the transfer preview: the caller
 * collects the issues instead of the request failing. Same rules as
 * resolveContainerFxRate — stored rate only, never 1:1; a manual
 * rate needs payments.fx_override and must sit within 0.2×–5× of
 * the last known rate (when one exists).
 */
async function resolvePreviewFx(
  db: Db,
  propertyId: number,
  fromCurrency: string,
  toCurrency: string,
  manualRate: number | null,
  canOverrideFx: boolean
): Promise<{ rate: number | null; source: 'stored' | 'manual' | 'same-currency'; fetchedAt: string | null; issues: TransferPreviewIssue[] }> {
  const fromU = String(fromCurrency || '').toUpperCase();
  const toU = String(toCurrency || '').toUpperCase();
  if (fromU === toU) return { rate: 1, source: 'same-currency', fetchedAt: null, issues: [] };
  const issues: TransferPreviewIssue[] = [];
  const stored = await getStoredRate(db, propertyId, fromU, toU);
  if (manualRate !== null) {
    if (!canOverrideFx) {
      issues.push({ code: 'FX_OVERRIDE_FORBIDDEN', message: 'ليس لديك صلاحية تعديل سعر الصرف يدويًا' });
    }
    if (!Number.isFinite(manualRate) || manualRate <= 0) {
      issues.push({ code: 'FX_RATE_INVALID', message: 'سعر الصرف اليدوي يجب أن يكون رقمًا موجبًا' });
      return { rate: null, source: 'manual', fetchedAt: null, issues };
    }
    if (stored && (manualRate < stored.rate * 0.2 || manualRate > stored.rate * 5)) {
      issues.push({
        code: 'FX_RATE_OUT_OF_RANGE',
        message: `سعر الصرف اليدوي (${manualRate}) خارج النطاق المقبول مقارنة بآخر سعر معروف (${stored.rate}) — المسموح من ${roundMoney(stored.rate * 0.2)} إلى ${roundMoney(stored.rate * 5)}`
      });
    }
    return { rate: manualRate, source: 'manual', fetchedAt: new Date().toISOString(), issues };
  }
  if (!stored) {
    issues.push({
      code: 'FX_RATE_UNKNOWN',
      message: `لا يوجد سعر صرف معروف من ${fromU} إلى ${toU} — أدخل السعر يدويًا أو حدّث الأسعار أولًا`
    });
    return { rate: null, source: 'stored', fetchedAt: null, issues };
  }
  return { rate: stored.rate, source: 'stored', fetchedAt: stored.fetchedAt, issues };
}

/**
 * The journal amount of a container transfer, in the base currency —
 * the same rule as the execute endpoint, so the preview's box totals
 * move exactly like the real transfer's journal: the source amount
 * when it already is base currency, the converted amount when the
 * destination is base currency, otherwise the source amount at the
 * latest stored from→base rate (null when no such rate is known).
 */
async function transferBaseAmount(
  db: Db,
  propertyId: number,
  fromCurrency: string,
  toCurrency: string,
  amount: number,
  converted: number | null
): Promise<number | null> {
  const base = await getBaseCurrency(db, propertyId);
  if (String(fromCurrency).toUpperCase() === base.toUpperCase()) return amount;
  if (String(toCurrency).toUpperCase() === base.toUpperCase()) return converted;
  const fromBase = await getStoredRate(db, propertyId, fromCurrency, base);
  return fromBase ? roundMoney(amount * fromBase.rate) : null;
}

// ===== CONTAINER TRANSFER PREVIEW (read-only — no writes of any kind) =====
// POST /api/cash/containers/transfer/preview — validates a planned
// transfer and shows its exact effect (portions, FX, box totals,
// auto-cover legs) without changing any data. It never rejects with
// 409: every problem is reported in `issues` and `canExecute` is
// false while any error issue exists. Balances "after" reflect the
// plan only when the transfer could execute; otherwise they equal
// the balances "before".
financeRouter.post('/cash/containers/transfer/preview', requireAuth, requirePermission('cash.view'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const body = (req.body || {}) as Record<string, unknown>;
  const issues: TransferPreviewIssue[] = [];

  const from = await getContainerOrThrow(db, pid, Number(body.fromContainerId));
  const to = await getContainerOrThrow(db, pid, Number(body.toContainerId));
  const amtParsed = parseStrictMoney(body.amount, { decimals: currencyDecimals(from.currency) });
  const amt = amtParsed ?? 0;
  if (amtParsed === null) {
    issues.push({ code: 'AMOUNT_INVALID', message: 'مبلغ التحويل يجب أن يكون رقمًا أكبر من صفر وبأصغر وحدة في عملة الحاوية المصدر بالضبط' });
  }
  const optBox = (v: unknown): number | null => {
    const n = Number(v);
    return v !== undefined && v !== null && v !== '' && Number.isFinite(n) && n > 0 ? n : null;
  };
  const fromBoxId = optBox(body.fromCashBoxId ?? body.from_cash_box_id) ?? await resolvePortionBoxId(db, pid, from, null);
  const toBoxId = optBox(body.toCashBoxId ?? body.to_cash_box_id) ?? await resolvePortionBoxId(db, pid, to, null);
  if (!fromBoxId) throw new AccountingError('CASH_BOX_NOT_FOUND', `الحاوية ${from.name_ar} غير مرتبطة بأي خزنة`, 404);
  if (!toBoxId) throw new AccountingError('CASH_BOX_NOT_FOUND', `الحاوية ${to.name_ar} غير مرتبطة بأي خزنة`, 404);
  const fromBox = await getCashBoxRowOrThrow(db, pid, fromBoxId);
  const toBox = await getCashBoxRowOrThrow(db, pid, toBoxId);
  const fromPortion = await getPortionBalance(db, pid, from.id, fromBoxId);
  const toPortion = await getPortionBalance(db, pid, to.id, toBoxId);

  if (from.id === to.id && fromBoxId === toBoxId) {
    issues.push({
      code: 'SAME_CONTAINER',
      message: `لا يمكن التحويل من حاوية ${from.name_ar} في ${fromBox.name_ar} إلى نفس الحاوية في نفس الخزنة`
    });
  }

  const manualRateRaw =
    body.fxRate !== undefined && body.fxRate !== null && body.fxRate !== '' ? body.fxRate : null;
  const manualRate = manualRateRaw === null ? null : parseStrictRate(manualRateRaw);
  if (manualRateRaw !== null && manualRate === null) {
    issues.push({ code: 'FX_RATE_INVALID', message: 'سعر الصرف اليدوي يجب أن يكون رقمًا موجبًا' });
  }
  const canOverrideFx = req.user!.permissions.includes('payments.fx_override');
  const fx = await resolvePreviewFx(db, pid, from.currency, to.currency, manualRate, canOverrideFx);
  issues.push(...fx.issues);
  const converted = fx.rate !== null && amt > 0 ? roundMoneyDecimals(amt * fx.rate, currencyDecimals(to.currency)) : null;

  const autoCover = body.autoCover === true;
  let cover: TransferCover | null = null;
  let sourceTaken = 0;
  if (amt > 0) {
    if (fromPortion >= amt) {
      sourceTaken = amt;
    } else if (autoCover) {
      const plan = await planContainerCover(db, pid, from, fromBoxId, amt);
      if (plan.fullyCovered) {
        cover = { needed: plan.needed, legs: plan.legs };
        sourceTaken = plan.sourceTaken;
      } else {
        issues.push({
          code: 'INSUFFICIENT_PORTION',
          message: `إجمالي الحصص المتاحة من حاوية ${from.name_ar} في كل الخزن ${plan.totalAvailable} ${from.currency} والمبلغ المطلوب ${amt} ${from.currency}`,
          maxAvailable: plan.totalAvailable
        });
      }
    } else {
      issues.push({
        code: 'INSUFFICIENT_PORTION',
        message: `الحصة المتاحة في ${fromBox.name_ar} ${fromPortion} والمبلغ المطلوب ${amt}`,
        maxAvailable: fromPortion
      });
    }
  }

  // The base-currency journal amount must be computable for the box
  // totals to move; when it is not (cross-currency with no from→base
  // rate) the transfer cannot execute either.
  let baseAmount: number | null = null;
  if (amt > 0 && converted !== null) {
    baseAmount = await transferBaseAmount(db, pid, from.currency, to.currency, amt, converted);
    if (baseAmount === null) {
      issues.push({
        code: 'FX_RATE_UNKNOWN',
        message: `لا يوجد سعر صرف معروف من ${from.currency} إلى ${await getBaseCurrency(db, pid)} لحساب إجمالي الخزن`
      });
    }
  }

  const canExecute = issues.length === 0;
  const willMove = canExecute && baseAmount !== null;

  const fromBalanceAfter = roundMoneyDecimals(fromPortion - (willMove ? sourceTaken : 0), currencyDecimals(from.currency));
  const toBalanceAfter = roundMoneyDecimals(toPortion + (willMove && converted !== null ? converted : 0), currencyDecimals(to.currency));

  const boxTotalsBefore = await computeBoxTotalsBase(db, pid);
  let boxTotalsAfter: Array<{ boxCode: string; total: number }> = boxTotalsBefore.map((t) => ({
    boxCode: t.boxCode,
    total: t.total
  }));
  let grandTotalUnchanged = true;
  // Non-blocking warnings: they explain the preview, they never stop
  // the transfer (canExecute ignores them).
  const warnings: TransferPreviewIssue[] = [];
  if (willMove && baseAmount !== null && converted !== null) {
    // Value the POST-transfer portions exactly the way the Cash page
    // values them — foreign portions at the latest STORED rate. A
    // manual transfer rate only decides how much destination currency
    // arrives; it must not revalue the balances. (The old code valued
    // the source legs at the transfer rate, so a manual rate of 60
    // against a stored 50 claimed the grand total would not move
    // while the page total actually moved by +1,000.)
    const portionRows = await db
      .prepare(
        `SELECT cbc.cash_box_id AS box_id, cbc.container_id AS container_id, COALESCE(cbc.balance, 0) AS balance, cc.currency AS currency
         FROM cash_box_containers cbc JOIN cash_containers cc ON cc.id = cbc.container_id
         WHERE cbc.property_id = ?`
      )
      .all(pid) as Array<{ box_id: number; container_id: number; balance: number; currency: string }>;
    const applyDelta = (boxId: number, containerId: number, delta: number) => {
      const row = portionRows.find((r) => r.box_id === boxId && r.container_id === containerId);
      if (row) row.balance = roundMoney(row.balance + delta);
    };
    if (sourceTaken > 0) applyDelta(fromBoxId, from.id, -sourceTaken);
    if (cover) for (const leg of cover.legs) applyDelta(leg.boxId, from.id, -leg.amount);
    applyDelta(toBoxId, to.id, converted);
    boxTotalsAfter = (await valueBoxTotalsFromPortions(db, pid, portionRows)).map((t) => ({ boxCode: t.boxCode, total: t.total }));
    const sumBefore = roundMoney(boxTotalsBefore.reduce((s, t) => s + t.total, 0));
    const sumAfter = roundMoney(boxTotalsAfter.reduce((s, t) => s + t.total, 0));
    grandTotalUnchanged = sumBefore === sumAfter;
    if (fx.source === 'manual' && !grandTotalUnchanged) {
      const storedPair = await getStoredRate(db, pid, from.currency, to.currency);
      if (storedPair && storedPair.rate !== fx.rate) {
        const base = await getBaseCurrency(db, pid);
        const delta = roundMoney(sumAfter - sumBefore);
        warnings.push({
          code: 'MANUAL_RATE_TOTAL_SHIFT',
          message: `السعر اليدوي (${fx.rate}) يختلف عن آخر سعر مخزّن (${storedPair.rate}) — إجمالي صفحة الخزائن سيتغير بمقدار ${delta > 0 ? '+' : ''}${delta} ${base} بعد التنفيذ`
        });
      }
    }
  }

  res.json({
    from: {
      containerId: from.id,
      containerCode: from.code,
      nameAr: from.name_ar,
      currency: from.currency,
      boxId: fromBoxId,
      boxCode: fromBox.code,
      boxName: fromBox.name_ar,
      balanceBefore: fromPortion,
      balanceAfter: fromBalanceAfter
    },
    to: {
      containerId: to.id,
      containerCode: to.code,
      nameAr: to.name_ar,
      currency: to.currency,
      boxId: toBoxId,
      boxCode: toBox.code,
      boxName: toBox.name_ar,
      balanceBefore: toPortion,
      balanceAfter: toBalanceAfter
    },
    amount: amt,
    amountConverted: converted,
    fxRate: fx.rate,
    fxSource: fx.source,
    fxRateAt: fx.fetchedAt,
    boxTotalsBefore: boxTotalsBefore.map((t) => ({ boxCode: t.boxCode, total: t.total })),
    boxTotalsAfter,
    grandTotalUnchanged,
    cover,
    issues,
    warnings,
    canExecute
  });
});

// ===== CONTAINER → CONTAINER TRANSFER =====
financeRouter.post('/cash/containers/transfer', requireAuth, requirePermission('cash.operate'), requireBusinessDayOpen, async (req: AuthedRequest, res) => {
  await runIdempotent(req, res, async (db) => {
    const pid = req.user!.propertyId;
    const { fromContainerId, toContainerId, amount, notes, fxRate } = (req.body || {}) as {
      fromContainerId?: number; toContainerId?: number; amount?: number; notes?: string; fxRate?: number;
    };
    // Optional explicit portion boxes (migration 023): the money

    // leaves the FROM container's portion in fromCashBoxId and lands
    // in the TO container's portion in toCashBoxId.
    const optBox = (v: unknown): number | null => {
      const n = Number(v);
      return v !== undefined && v !== null && v !== '' && Number.isFinite(n) && n > 0 ? n : null;
    };
    const rb = req.body as Record<string, unknown>;
    const autoCover = rb.autoCover === true;
    const fromBoxIdExplicit = optBox(rb.fromCashBoxId ?? rb.from_cash_box_id);
    const toBoxIdExplicit = optBox(rb.toCashBoxId ?? rb.to_cash_box_id);
    const from = await getContainerOrThrow(db, pid, Number(fromContainerId));
    const to = await getContainerOrThrow(db, pid, Number(toContainerId));
    const amt = parseStrictMoney(amount, { decimals: currencyDecimals(from.currency) });
    if (amt === null) {
      throw new AccountingError('INVALID_TRANSFER', 'مبلغ التحويل يجب أن يكون رقمًا أكبر من صفر وبأصغر وحدة في عملة الحاوية المصدر بالضبط — راجع المبلغ والأصفار');
    }
    // The portion boxes resolve like any other container movement:
    // explicit box wins, else the container's primary box, else its
    // first linked box.
    const fromBoxId = fromBoxIdExplicit ?? await resolvePortionBoxId(db, pid, from, null);
    const toBoxId = toBoxIdExplicit ?? await resolvePortionBoxId(db, pid, to, null);
    if (!fromBoxId) throw new AccountingError('CASH_BOX_NOT_FOUND', `الحاوية ${from.name_ar} غير مرتبطة بأي خزنة`, 404);
    if (!toBoxId) throw new AccountingError('CASH_BOX_NOT_FOUND', `الحاوية ${to.name_ar} غير مرتبطة بأي خزنة`, 404);
    // Same container is only a no-op when it is also the same box:
    // moving the shared container between two boxes is a real
    // transfer of its portion from one drawer to another.
    if (from.id === to.id && fromBoxId === toBoxId) {
      throw new AccountingError('INVALID_TRANSFER', 'مبلغ صحيح أكبر من صفر وحاويتان مختلفتان مطلوبان للتحويل');
    }
    const fromBox = await getCashBoxRowOrThrow(db, pid, fromBoxId);
    const toBox = await getCashBoxRowOrThrow(db, pid, toBoxId);

    // Sufficiency is against the source PORTION, not the container
    // total — money sitting in another box's portion is not in this
    // drawer. With autoCover the shortfall is taken from the same
    // container's portions in other boxes (CB-MAIN first); without
    // it the transfer is refused 409 and nothing changes.
    const fromPortion = await getPortionBalance(db, pid, from.id, fromBoxId);
    let cover: TransferCover | null = null;
    let sourceTaken = amt;
    if (fromPortion < amt) {
      if (!autoCover) {
        throw new AccountingError(
          'INSUFFICIENT_CASH',
          `الحصة المتاحة في ${fromBox.name_ar} ${fromPortion} والمبلغ المطلوب ${amt}`,
          409
        );
      }
      const plan = await planContainerCover(db, pid, from, fromBoxId, amt);
      if (!plan.fullyCovered) {
        throw new AccountingError(
          'INSUFFICIENT_CASH',
          `إجمالي الحصص المتاحة من حاوية ${from.name_ar} في كل الخزن ${plan.totalAvailable} ${from.currency} والمبلغ المطلوب ${amt} ${from.currency}`,
          409
        );
      }
      cover = { needed: plan.needed, legs: plan.legs };
      sourceTaken = plan.sourceTaken;
    }

    let converted = amt;
    let fx: { rate: number; source: string } | null = null;
    if (from.currency !== to.currency) {
      // A manual rate is a privileged override (same rule as payment
      // FX): it needs payments.fx_override; the range check itself
      // lives in resolveContainerFxRate (0.2×–5× of last known rate).
      const manualRaw = (req.body as Record<string, unknown>).fxRate;
      const manual = manualRaw !== undefined && manualRaw !== null && manualRaw !== '' ? manualRaw : null;
      if (manual !== null && !req.user!.permissions.includes('payments.fx_override')) {
        throw new AccountingError('FX_OVERRIDE_FORBIDDEN', 'ليس لديك صلاحية تعديل سعر الصرف يدويًا', 403);
      }
      fx = await resolveContainerFxRate(db, pid, from.currency, to.currency, fxRate ?? null);
      converted = roundMoneyDecimals(amt * fx.rate, currencyDecimals(to.currency));
      // A converted amount that rounds to 0.00 destroys the source
      // money (deducted, never arrives); a non-finite one corrupts it.
      if (!Number.isFinite(converted) || converted <= 0) {
        throw new AccountingError('INVALID_TRANSFER', `قيمة التحويل بعد الصرف (${converted} ${to.currency}) غير منطقية — المبلغ أصغر من أن يُحوَّل بهذا السعر، راجع المبلغ وسعر الصرف`);
      }
    }
    // The journal is posted in the base currency when the transfer
    // crosses currencies, so debit == credit exactly; same-currency
    // transfers post the raw amount (same precedent as box transfers).
    // The FX rate and both currency amounts are stored on the
    // container transactions either way.
    const base = await getBaseCurrency(db, pid);
    let baseAmount: number;
    if (from.currency.toUpperCase() === base.toUpperCase()) {
      baseAmount = amt; // the source amount already is base currency
    } else if (to.currency.toUpperCase() === base.toUpperCase()) {
      baseAmount = converted; // converted into base by the transfer rate
    } else {
      const fromBase = await getStoredRate(db, pid, from.currency, base);
      if (!fromBase) throw new AccountingError('FX_RATE_UNKNOWN', `لا يوجد سعر صرف معروف من ${from.currency} إلى ${base} لترحيل القيد`, 400);
      baseAmount = roundMoney(amt * fromBase.rate);
    }

    // ONE balanced journal for the whole transfer, however many
    // portions the source side draws from: total out of the FROM
    // container (across all legs) equals total into the TO container
    // after FX. Every leg shares this journal (same reference).
    const je = await postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'CASH_CONTAINER_TRANSFER',
      description: `تحويل بين حاويتين من ${from.name_ar} (${from.currency}) إلى ${to.name_ar} (${to.currency})${fx ? ` بسعر ${fx.rate} (${fx.source})` : ''}${cover ? ` — تغطية النقص ${cover.needed} ${from.currency} من خزن أخرى` : ''}: ${notes || ''}`,
      createdBy: req.user!.id,
      lines: [
        { accountId: to.account_id, debit: baseAmount, credit: 0, description: `تحويل وارد من ${from.name_ar}` },
        { accountId: from.account_id, debit: 0, credit: baseAmount, description: `تحويل صادر إلى ${to.name_ar}` }
      ]
    });

    // One TRANSFER_OUT movement row per source portion drawn from
    // (the source box first, then each cover leg), all under the
    // same journal — then a single TRANSFER_IN on the destination.
    // The whole handler runs inside runIdempotent's transaction, so
    // any failure rolls the journal and every movement back.
    const outDescription = `تحويل إلى حاوية ${to.name_ar}${fx ? ` — ${amt} ${from.currency} = ${converted} ${to.currency} بسعر ${fx.rate}` : ''}${notes ? ` — ${notes}` : ''}`;
    const sourceLegs = [
      ...(sourceTaken > 0 ? [{ boxId: fromBoxId, amount: sourceTaken, coverLeg: false }] : []),
      ...(cover ? cover.legs.map((l) => ({ boxId: l.boxId, amount: l.amount, coverLeg: true })) : [])
    ];
    let fromAfter = await containerLiveBalance(db, pid, from);
    for (const leg of sourceLegs) {
      const legBox = await getCashBoxRowOrThrow(db, pid, leg.boxId);
      fromAfter = await applyContainerDelta(db, pid, from, -leg.amount, {
        txType: 'TRANSFER_OUT',
        boxTxType: 'TRANSFER_OUT',
        description: outDescription + (leg.coverLeg ? ` — تغطية من خزنة ${legBox.name_ar}` : ''),
        journalEntryId: je.id,
        counterContainerId: to.id,
        boxId: leg.boxId,
        fxRate: fx?.rate ?? null,
        fxSource: fx?.source || '',
        amountConverted: fx ? converted : null,
        userId: req.user!.id
      });
    }
    const toAfter = await applyContainerDelta(db, pid, to, converted, {
      txType: 'TRANSFER_IN',
      boxTxType: 'TRANSFER_IN',
      description: `تحويل من حاوية ${from.name_ar}${fx ? ` — ${amt} ${from.currency} = ${converted} ${to.currency} بسعر ${fx.rate}` : ''}${notes ? ` — ${notes}` : ''}`,
      journalEntryId: je.id,
      counterContainerId: from.id,
      boxId: toBoxId,
      fxRate: fx?.rate ?? null,
      fxSource: fx?.source || '',
      amountConverted: fx ? amt : null,
      userId: req.user!.id
    });

    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: req.user!.id,
      username: req.user!.username,
      action: 'CASH_CONTAINER_TRANSFER',
      entityType: 'CASH_CONTAINER',
      entityId: from.id,
      entityLabel: from.code,
      messageAr: `تم تحويل ${amt} ${from.currency} من حاوية ${from.name_ar} إلى حاوية ${to.name_ar}${fx ? ` = ${converted} ${to.currency} (سعر ${fx.rate})` : ''}${cover ? ` — بتغطية ${cover.needed} ${from.currency} من ${cover.legs.map((l) => `${l.boxName} (${l.amount})`).join('، ')}` : ''} — رصيد المصدر الآن ${fromAfter} ${from.currency} ورصيد المستلم ${toAfter} ${to.currency}`,
      after: { fromContainerId: from.id, toContainerId: to.id, amount: amt, converted, fxRate: fx?.rate ?? null, fromBalanceAfter: fromAfter, toBalanceAfter: toAfter, journalEntryId: je.id, cover }
    });
    const fromPortions = await Promise.all(sourceLegs.map(async (leg) => {
      const legBox = await getCashBoxRowOrThrow(db, pid, leg.boxId);
      return { boxId: leg.boxId, boxCode: legBox.code, balanceAfter: await getPortionBalance(db, pid, from.id, leg.boxId) };
    }));
    return {
      body: {
        ok: true,
        fromBalance: fromAfter,
        toBalance: toAfter,
        converted,
        fxRate: fx?.rate ?? null,
        journalEntryId: je.id,
        journalNumber: je.entryNumber,
        fromBoxId,
        toBoxId,
        cover,
        fromPortions,
        toPortion: { boxId: toBoxId, boxCode: toBox.code, balanceAfter: await getPortionBalance(db, pid, to.id, toBoxId) }
      }
    };
  });
});
