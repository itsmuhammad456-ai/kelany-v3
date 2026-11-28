import { Router } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { getDb, withTransaction } from '../db/connection.ts';
import { formatDateISO, roundMoney } from '../utils/crypto.ts';
import { type AuthedRequest, requireAuth, requirePermission, runIdempotent, writeArabicAuditLog, writeAuditLog } from '../middleware/auth.ts';
import {
  AccountingError,
  getAccountIdByRole,
  getFinancialStatements,
  getTrialBalance,
  nextSequenceNumber,
  postJournalEntry,
  reverseJournalEntry
} from '../services/accountingService.ts';
import { createApprovalRequest, decideApprovalRequest } from '../services/approvalService.ts';
import { getBookingFinancialSummary } from '../services/reservationService.ts';
import { getEnabledPaymentMethods } from '../services/settingsService.ts';
import {
  convertAmount,
  convertAmountToCurrency,
  fetchLiveRate,
  getActiveCurrencies,
  getBaseCurrency,
  getExchangeRate,
  getFxStaleHours,
  getStoredRate
} from '../services/fxService.ts';
import { broadcastEvent } from '../ws.ts';

export const financeRouter = Router();

export type ResolvedFx = {
  currency: string;
  originalAmount: number;
  exchangeRate: number;
  exchangeRateSource: string;
  exchangeRateAt: string;
  exchangeRateStale: number;
  manualRateOverride: number;
  accountingAmount: number;
  /** Same payment expressed in the booking's currency (frozen at payment time). */
  bookingAmount: number;
  bookingCurrency: string;
};

/**
 * Resolve the FX terms for one payment. `amount` (base currency) is only
 * accepted as a cross-check: when the client sends both originalAmount and
 * amount, they must agree with the computed accounting amount.
 * Throws AccountingError with an Arabic message on FX problems.
 */
export async function resolvePaymentFx(
  db: DatabaseSync,
  propertyId: number,
  user: { permissions: string[] },
  body: {
    currency?: string;
    originalAmount?: number | string;
    amount?: number | string;
    exchangeRate?: number | string;
    staleRateConfirmed?: boolean;
    bookingId?: number | string;
  }
): Promise<ResolvedFx> {
  const base = getBaseCurrency(db, propertyId);
  const currency = String(body.currency || base).toUpperCase();
  const originalAmount = roundMoney(Number(body.originalAmount ?? body.amount ?? 0));
  if (!(originalAmount > 0)) {
    throw new AccountingError('INVALID_AMOUNT', 'مبلغ الدفعة يجب أن يكون أكبر من صفر');
  }

  // The booking's currency decides what the payment is worth against the
  // due: a payment is NEVER subtracted 1:1 from a due in another currency.
  const bookingRow = body.bookingId
    ? (db.prepare('SELECT currency FROM bookings WHERE id = ? AND property_id = ?').get(Number(body.bookingId), propertyId) as
        | { currency: string }
        | undefined)
    : undefined;
  const bookingCurrency = (bookingRow?.currency || base).toUpperCase();
  const toBookingAmount = async (acctAmt: number): Promise<number> => {
    if (bookingCurrency === base) return acctAmt;
    if (currency === bookingCurrency) return originalAmount;
    const conv = await convertAmountToCurrency(db, propertyId, acctAmt, base, bookingCurrency);
    if (conv.unknown) {
      throw new AccountingError(
        'FX_RATE_UNKNOWN',
        `تعذر الحصول على سعر صرف ${base} إلى ${bookingCurrency} لحساب قيمة الدفعة مقابل الحجز — تحقق من الاتصال أو أدخل السعر يدويًا`
      );
    }
    if (conv.stale && !body.staleRateConfirmed) {
      const staleHours = getFxStaleHours(db, propertyId);
      throw new AccountingError(
        'FX_RATE_STALE',
        `سعر صرف ${base} إلى ${bookingCurrency} قديم (منذ ${conv.staleHours ?? '?'} ساعة، والحد المسموح ${staleHours} ساعة) — أكّد استخدام السعر القديم أو حدّثه قبل المتابعة`,
        409
      );
    }
    return conv.amount;
  };

  if (currency === base) {
    return {
      currency,
      originalAmount,
      exchangeRate: 1,
      exchangeRateSource: '—',
      exchangeRateAt: '',
      exchangeRateStale: 0,
      manualRateOverride: 0,
      accountingAmount: originalAmount,
      bookingAmount: await toBookingAmount(originalAmount),
      bookingCurrency
    };
  }

  // Manual rate override — restricted permission, sanity-bounded.
  if (body.exchangeRate !== undefined && body.exchangeRate !== null && body.exchangeRate !== '') {
    if (!user.permissions.includes('payments.fx_override')) {
      throw new AccountingError('FX_OVERRIDE_FORBIDDEN', 'ليس لديك صلاحية تعديل سعر الصرف يدويًا', 403);
    }
    const rate = Number(body.exchangeRate);
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new AccountingError('FX_INVALID_RATE', 'سعر الصرف اليدوي يجب أن يكون رقمًا موجبًا');
    }
    const lastKnown = getStoredRate(db, propertyId, currency, base);
    if (lastKnown && (rate < lastKnown.rate * 0.2 || rate > lastKnown.rate * 5)) {
      throw new AccountingError(
        'FX_RATE_OUT_OF_RANGE',
        `سعر الصرف اليدوي (${rate}) خارج النطاق المقبول مقارنة بآخر سعر معروف (${lastKnown.rate})`
      );
    }
    const accountingAmount = convertAmount(originalAmount, rate);
    if (body.originalAmount !== undefined && body.originalAmount !== null && body.amount !== undefined && body.amount !== null) {
      if (Math.abs(roundMoney(Number(body.amount)) - accountingAmount) > 0.01) {
        throw new AccountingError('FX_MISMATCH', 'المبلغ بالعملة الأساسية لا يطابق المبلغ الأصلي مضروبًا في سعر الصرف');
      }
    }
    return {
      currency,
      originalAmount,
      exchangeRate: rate,
      exchangeRateSource: 'MANUAL',
      exchangeRateAt: new Date().toISOString(),
      exchangeRateStale: 0,
      manualRateOverride: 1,
      accountingAmount,
      bookingAmount: await toBookingAmount(accountingAmount),
      bookingCurrency
    };
  }

  const fx = await getExchangeRate(db, propertyId, currency, base);
  if (fx.unknown || fx.rate === null || fx.rate === undefined) {
    throw new AccountingError(
      'FX_RATE_UNKNOWN',
      `تعذر الحصول على سعر صرف ${currency} إلى ${base} ولا يوجد سعر محفوظ — تحقق من الاتصال أو أدخل السعر يدويًا`
    );
  }
  if (fx.stale && !body.staleRateConfirmed) {
    const staleHours = getFxStaleHours(db, propertyId);
    throw new AccountingError(
      'FX_RATE_STALE',
      `سعر صرف ${currency} قديم (منذ ${fx.staleHours ?? '?'} ساعة، والحد المسموح ${staleHours} ساعة) — أكّد استخدام السعر القديم أو حدّثه قبل المتابعة`,
      409
    );
  }
  const accountingAmount = convertAmount(originalAmount, fx.rate);
  if (body.originalAmount !== undefined && body.originalAmount !== null && body.amount !== undefined && body.amount !== null) {
    if (Math.abs(roundMoney(Number(body.amount)) - accountingAmount) > 0.01) {
      throw new AccountingError('FX_MISMATCH', 'المبلغ بالعملة الأساسية لا يطابق المبلغ الأصلي مضروبًا في سعر الصرف');
    }
  }
  return {
    currency,
    originalAmount,
    exchangeRate: fx.rate,
    exchangeRateSource: fx.source,
    exchangeRateAt: fx.fetchedAt || '',
    exchangeRateStale: fx.stale ? 1 : 0,
    manualRateOverride: 0,
    accountingAmount,
    bookingAmount: await toBookingAmount(accountingAmount),
    bookingCurrency
  };
}

export type CreatePaymentInput = {
  propertyId: number;
  user: AuthedRequest['user'] & { id: number; username: string };
  body: Record<string, unknown>;
  fx: ResolvedFx;
};

/**
 * Create one payment row (PENDING_APPROVAL) + its approval request.
 * Shared by POST /payments and POST /payments/split. The caller must
 * already have resolved FX (resolvePaymentFx) and run inside a
 * transaction / runIdempotent — this helper does no FX fetching and no
 * transaction of its own.
 */
export function createPaymentRecord(db: DatabaseSync, input: CreatePaymentInput) {
  const { propertyId: pid, user, body: b, fx } = input;
  const amount = fx.accountingAmount;
  const direction = String(b.direction || 'INBOUND');
  if (!['INBOUND', 'OUTBOUND', 'REFUND'].includes(direction)) {
    throw new AccountingError('INVALID_DIRECTION', 'Invalid payment direction');
  }
  const cashBoxId = Number(b.cashBoxId);
  const cb = db.prepare('SELECT id FROM cash_boxes WHERE id = ? AND property_id = ?').get(cashBoxId, pid);
  if (!cb) throw new AccountingError('CASH_BOX_NOT_FOUND', 'Cash box not found', 404);
  // Payment method must be enabled in Settings (hotel policy) — a
  // disabled method can never be recorded, even by a direct API call.
  const method = String(b.paymentMethod || 'CASH');
  const enabledMethods = getEnabledPaymentMethods(db, pid);
  if (!enabledMethods.includes(method)) {
    throw new AccountingError('PAYMENT_METHOD_DISABLED', `طريقة الدفع ${method} غير مفعلة في إعدادات الفندق`, 400);
  }

  const bookingId = b.bookingId ? Number(b.bookingId) : null;
  const bookingRow = bookingId
    ? (db.prepare('SELECT booking_number FROM bookings WHERE id = ? AND property_id = ?').get(bookingId, pid) as
        | { booking_number: string }
        | undefined)
    : undefined;
  if (bookingId && !bookingRow) throw new AccountingError('BOOKING_NOT_FOUND', 'الحجز غير موجود', 404);

  const paymentNumber = nextSequenceNumber(db, 'payments', 'payment_number', 'PAY', pid);
  const opType =
    direction === 'REFUND' ? 'REFUND' : direction === 'OUTBOUND' ? 'EXPENSE_PAYMENT' : 'PAYMENT_RECEIPT';

  const notes = String(b.notes || '');
  const ins = db
    .prepare(
      `INSERT INTO payments (
        property_id, payment_number, direction, booking_id, stay_id, guest_id, supplier_id, invoice_id,
        cash_box_id, payment_method, amount, currency, original_amount, exchange_rate,
        exchange_rate_source, exchange_rate_at, exchange_rate_stale, manual_rate_override,
        amount_booking_currency, booking_currency,
        status, gateway_status, gateway_reference, notes, recorded_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, ?, ?, ?)`
    )
    .run(
      pid,
      paymentNumber,
      direction,
      bookingId,
      b.stayId ? Number(b.stayId) : null,
      b.guestId ? Number(b.guestId) : null,
      b.supplierId ? Number(b.supplierId) : null,
      b.invoiceId ? Number(b.invoiceId) : null,
      cashBoxId,
      String(b.paymentMethod || 'CASH'),
      amount,
      fx.currency,
      fx.originalAmount,
      fx.exchangeRate,
      fx.exchangeRateSource,
      fx.exchangeRateAt,
      fx.exchangeRateStale,
      fx.manualRateOverride,
      fx.bookingAmount,
      fx.bookingCurrency,
      String(b.paymentMethod || 'CASH') === 'CARD' ? 'PENDING_GATEWAY' : 'NOT_APPLICABLE',
      String(b.gatewayReference || ''),
      notes,
      user.id
    );

  const paymentId = Number(ins.lastInsertRowid);
  const approval = createApprovalRequest(db, {
    propertyId: pid,
    operationType: opType,
    entityType: 'PAYMENT',
    entityId: paymentId,
    bookingId,
    guestId: b.guestId ? Number(b.guestId) : null,
    supplierId: b.supplierId ? Number(b.supplierId) : null,
    cashBoxId,
    paymentMethod: String(b.paymentMethod || 'CASH'),
    amount,
    currency: getBaseCurrency(db, pid),
    reason: notes || `${opType} ${paymentNumber}`,
    payload: {
      paymentId,
      direction,
      expenseAccountId: b.expenseAccountId ? Number(b.expenseAccountId) : null
    },
    requestedBy: user.id
  });

  db.prepare('UPDATE payments SET approval_request_id = ? WHERE id = ?').run(approval.id, paymentId);

  const base = getBaseCurrency(db, pid);
  writeArabicAuditLog(db, {
    propertyId: pid,
    userId: user.id,
    username: user.username,
    action: 'PAYMENT_RECORDED_PENDING',
    entityType: 'PAYMENT',
    entityId: paymentId,
    entityLabel: paymentNumber,
    messageAr: `تم تسجيل دفعة بقيمة ${fx.originalAmount} ${fx.currency} بسعر صرف ${fx.exchangeRate} (${amount} ${base} = ${fx.bookingAmount} ${fx.bookingCurrency}) للحجز ${bookingRow?.booking_number || '—'} — بانتظار الاعتماد`,
    after: { paymentNumber, amount, originalAmount: fx.originalAmount, currency: fx.currency, exchangeRate: fx.exchangeRate, status: 'PENDING_APPROVAL', approvalId: approval.id }
  });

  broadcastEvent(pid, 'PAYMENT_PENDING', { paymentId, bookingId });
  const financials = bookingId ? getBookingFinancialSummary(db, bookingId) : null;
  return {
    paymentId,
    paymentNumber,
    status: 'PENDING_APPROVAL',
    approvalRequestId: approval.id,
    approvalRequestNumber: approval.requestNumber,
    accountingAmount: amount,
    originalAmount: fx.originalAmount,
    currency: fx.currency,
    bookingAmount: fx.bookingAmount,
    bookingCurrency: fx.bookingCurrency,
    exchangeRate: fx.exchangeRate,
    exchangeRateSource: fx.exchangeRateSource,
    exchangeRateStale: fx.exchangeRateStale,
    dueAfter: financials ? financials.balanceDue : null,
    overpayment: financials ? financials.overpayment : null
  };
}

// ===== PAYMENTS (PENDING APPROVAL BY DEFAULT) =====
financeRouter.get('/payments', requireAuth, requirePermission('payments.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const status = req.query.status ? String(req.query.status) : '';
  const rows = db
    .prepare(
      `SELECT p.*, g.full_name_ar AS guest_name_ar, g.full_name AS guest_name_en,
              bk.booking_number, cb.name_ar AS cash_box_name_ar, cb.name_en AS cash_box_name_en,
              u1.full_name AS recorded_by_name, u2.full_name AS approved_by_name
       FROM payments p
       LEFT JOIN guests g ON g.id = p.guest_id
       LEFT JOIN bookings bk ON bk.id = p.booking_id
       JOIN cash_boxes cb ON cb.id = p.cash_box_id
       JOIN users u1 ON u1.id = p.recorded_by
       LEFT JOIN users u2 ON u2.id = p.approved_by
       WHERE p.property_id = ? AND (? = '' OR p.status = ?)
       ORDER BY p.created_at DESC LIMIT 150`
    )
    .all(pid, status, status);
  res.json({ payments: rows });
});

financeRouter.post('/payments', requireAuth, requirePermission('payments.record'), async (req: AuthedRequest, res) => {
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
  runIdempotent(req, res, (txDb) => {
    const out = createPaymentRecord(txDb, { propertyId: req.user!.propertyId, user: req.user!, body: b, fx });
    return { statusCode: 201, body: out };
  });
});

// Split payment: one booking paid in several currencies / methods at once.
// Every part is validated (FX included) before anything is written, then
// all parts are created inside one transaction. One Idempotency-Key
// covers the whole split (runIdempotent wraps the route).
financeRouter.post('/payments/split', requireAuth, requirePermission('payments.record'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const b = req.body || {};
  const parts = Array.isArray(b.parts) ? b.parts : [];
  if (parts.length === 0) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'parts مطلوبة: قائمة أجزاء الدفعة فارغة' });
    return;
  }
  if (!b.bookingId) {
    res.status(400).json({ error: 'VALIDATION_ERROR', message: 'bookingId مطلوب للدفع المقسّم' });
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
    const cashBoxId = Number(part.cashBoxId);
    const cb = db.prepare('SELECT id FROM cash_boxes WHERE id = ? AND property_id = ?').get(cashBoxId, pid);
    if (!cb) throw new AccountingError('CASH_BOX_NOT_FOUND', 'Cash box not found', 404);
    resolved.push({ part, fx });
  }
  runIdempotent(req, res, (txDb) => {
    const payments = resolved.map(({ part, fx }) => {
      const notes = [String(part.notes || '')];
      if (part.paymentDate) notes.push(`تاريخ الدفع: ${String(part.paymentDate)}`);
      return createPaymentRecord(txDb, {
        propertyId: pid,
        user: req.user!,
        body: {
          ...b,
          bookingId: b.bookingId,
          stayId: b.stayId ?? part.stayId,
          guestId: b.guestId ?? part.guestId,
          cashBoxId: part.cashBoxId,
          paymentMethod: part.paymentMethod,
          gatewayReference: part.reference || '',
          notes: notes.filter(Boolean).join(' — ')
        },
        fx
      });
    });
    const totalAccounting = roundMoney(payments.reduce((s, p) => s + p.accountingAmount, 0));
    const financials = getBookingFinancialSummary(txDb, Number(b.bookingId));
    return {
      statusCode: 201,
      body: { payments, totalAccounting, dueAfter: financials.balanceDue, overpayment: financials.overpayment }
    };
  });
});

// ===== FX RATES =====
financeRouter.get('/fx/rates', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const base = getBaseCurrency(db, pid);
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
    activeCurrencies: getActiveCurrencies(db, pid)
  });
});

financeRouter.get('/fx/rates/all', requireAuth, async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const base = getBaseCurrency(db, pid);
  const rates = [];
  for (const from of getActiveCurrencies(db, pid)) {
    if (from === base) continue;
    const fx = await getExchangeRate(db, pid, from, base);
    rates.push({
      from,
      to: base,
      rate: fx.rate,
      source: fx.source,
      fetchedAt: fx.fetchedAt,
      stale: fx.stale,
      staleHours: fx.staleHours ?? null,
      unknown: Boolean(fx.unknown)
    });
  }
  res.json({ baseCurrency: base, rates });
});

financeRouter.post('/fx/refresh', requireAuth, requirePermission('admin.settings', 'payments.record'), async (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const base = getBaseCurrency(db, pid);
  const results = [];
  let anyLive = false;
  for (const from of getActiveCurrencies(db, pid)) {
    if (from === base) continue;
    const live = await fetchLiveRate(from, base, db, pid);
    if (live) {
      anyLive = true;
      results.push({ from, to: base, rate: live.rate, source: live.source, fetchedAt: live.fetchedAt, stale: false });
    } else {
      const stored = getStoredRate(db, pid, from, base);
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

// Explicit Card Gateway / Bank Settlement Confirmation (distinct from Manager Approval!)
financeRouter.post('/payments/:id/gateway-settle', requireAuth, requirePermission('payments.gateway_settle'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const pid = req.user!.propertyId;
    const paymentId = Number(req.params.id);
    const { targetBankCashBoxId, gatewayReference } = req.body || {};

    const p = db.prepare('SELECT * FROM payments WHERE id = ? AND property_id = ?').get(paymentId, pid) as
      | {
          id: number;
          payment_number: string;
          status: string;
          gateway_status: string;
          amount: number;
          cash_box_id: number;
          invoice_id: number | null;
          booking_id: number | null;
        }
      | undefined;

    if (!p) throw new AccountingError('NOT_FOUND', 'Payment not found', 404);
    if (p.status !== 'APPROVED') {
      throw new AccountingError('NOT_APPROVED', 'Manager must approve the payment before gateway settlement', 409);
    }
    if (p.gateway_status !== 'PENDING_GATEWAY') {
      throw new AccountingError('ALREADY_SETTLED', `Payment gateway status is ${p.gateway_status}`, 409);
    }

    const bankBox = db
      .prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?')
      .get(Number(targetBankCashBoxId || p.cash_box_id), pid) as
      | { id: number; account_id: number; current_balance: number; name_ar: string }
      | undefined;
    if (!bankBox) throw new AccountingError('CASH_BOX_NOT_FOUND', 'Target bank cash box not found', 404);

    const clearingAccId = getAccountIdByRole(db, pid, 'CARD_CLEARING');
    const je = postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'GATEWAY_SETTLEMENT',
      sourceId: p.id,
      referenceNumber: gatewayReference || p.payment_number,
      description: `تسوية تحصيل بطاقة من بوابة الدفع للبنك - ${p.payment_number}`,
      createdBy: req.user!.id,
      lines: [
        { accountId: bankBox.account_id, debit: p.amount, credit: 0, description: gatewayReference || 'Bank Settlement' },
        { accountId: clearingAccId, debit: 0, credit: p.amount, description: p.payment_number }
      ]
    });

    const newBal = roundMoney(bankBox.current_balance + p.amount);
    db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newBal, bankBox.id);
    db.prepare(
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

    db.prepare(
      "UPDATE payments SET gateway_status = 'SETTLED', gateway_reference = COALESCE(NULLIF(?,''), gateway_reference), settled_at = datetime('now') WHERE id = ?"
    ).run(gatewayReference || '', p.id);

    if (p.invoice_id) {
      const inv = db.prepare('SELECT id, total_amount, paid_amount FROM invoices WHERE id = ?').get(p.invoice_id) as
        | { id: number; total_amount: number; paid_amount: number }
        | undefined;
      if (inv) {
        const newPaid = roundMoney(inv.paid_amount + p.amount);
        db.prepare('UPDATE invoices SET paid_amount = ?, status = ? WHERE id = ?').run(
          newPaid,
          newPaid >= inv.total_amount ? 'PAID' : 'PARTIALLY_PAID',
          inv.id
        );
      }
    }

    broadcastEvent(pid, 'PAYMENT_SETTLED', { paymentId: p.id, bookingId: p.booking_id });
    return { body: { ok: true, gatewayStatus: 'SETTLED', journalEntryId: je.id } };
  });
});

// ===== APPROVAL CENTER =====
financeRouter.get('/approvals', requireAuth, requirePermission('approvals.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const status = req.query.status ? String(req.query.status) : '';
  const rows = db
    .prepare(
      `SELECT ar.*, u1.full_name AS requester_name, u1.username AS requester_username,
              u2.full_name AS decider_name, g.full_name_ar AS guest_name_ar, g.full_name AS guest_name_en,
              bk.booking_number, cb.name_ar AS cash_box_name_ar
       FROM approval_requests ar
       JOIN users u1 ON u1.id = ar.requested_by
       LEFT JOIN users u2 ON u2.id = ar.final_decision_by
       LEFT JOIN guests g ON g.id = ar.guest_id
       LEFT JOIN bookings bk ON bk.id = ar.booking_id
       LEFT JOIN cash_boxes cb ON cb.id = ar.cash_box_id
       WHERE ar.property_id = ? AND (? = '' OR ar.status = ?)
       ORDER BY CASE WHEN ar.status = 'PENDING_APPROVAL' THEN 0 ELSE 1 END, ar.requested_at DESC LIMIT 150`
    )
    .all(pid, status, status) as Array<{ id: number }>;

  const enriched = rows.map((r) => ({
    ...r,
    decisions: db
      .prepare(
        `SELECT ad.*, u.full_name AS decider_name FROM approval_decisions ad
         JOIN users u ON u.id = ad.decided_by WHERE ad.approval_request_id = ? ORDER BY ad.level ASC`
      )
      .all(r.id)
  }));
  res.json({ approvals: enriched });
});

financeRouter.post('/approvals/:id/decide', requireAuth, requirePermission('approvals.decide'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const { decision, reason } = req.body || {};
    if (!['APPROVED', 'REJECTED'].includes(decision)) {
      throw new AccountingError('INVALID_DECISION', 'decision must be APPROVED or REJECTED');
    }
    const out = decideApprovalRequest(db, {
      propertyId: req.user!.propertyId,
      approvalId: Number(req.params.id),
      decision,
      reason,
      user: req.user!
    });
    return { body: out };
  });
});

financeRouter.post('/approvals/request', requireAuth, requirePermission('reservations.discount', 'cash.operate', 'invoices.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const b = req.body || {};
  const out = withTransaction(db, () =>
    createApprovalRequest(db, {
      propertyId: req.user!.propertyId,
      operationType: String(b.operationType),
      entityType: String(b.entityType || 'GENERAL'),
      entityId: b.entityId || '0',
      bookingId: b.bookingId ? Number(b.bookingId) : null,
      guestId: b.guestId ? Number(b.guestId) : null,
      cashBoxId: b.cashBoxId ? Number(b.cashBoxId) : null,
      amount: Number(b.amount || 0),
      reason: String(b.reason || ''),
      payload: b.payload || {},
      requestedBy: req.user!.id
    })
  );
  res.status(201).json(out);
});

// ===== INVOICES =====
financeRouter.get('/invoices', requireAuth, requirePermission('invoices.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT inv.*, g.full_name_ar AS guest_name_ar, g.full_name AS guest_name_en, bk.booking_number
       FROM invoices inv
       LEFT JOIN guests g ON g.id = inv.guest_id
       LEFT JOIN bookings bk ON bk.id = inv.booking_id
       WHERE inv.property_id = ? ORDER BY inv.id DESC LIMIT 100`
    )
    .all(req.user!.propertyId);
  res.json({ invoices: rows });
});

financeRouter.post('/invoices/generate', requireAuth, requirePermission('invoices.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const bookingId = Number(req.body?.bookingId);
  const out = withTransaction(db, () => {
    const bk = db.prepare('SELECT * FROM bookings WHERE id = ? AND property_id = ?').get(bookingId, pid) as
      | { id: number; primary_guest_id: number; corporate_account_id: number | null }
      | undefined;
    if (!bk) throw new AccountingError('BOOKING_NOT_FOUND', 'Booking not found', 404);

    const charges = db
      .prepare("SELECT * FROM folio_charges WHERE booking_id = ? AND status = 'POSTED'")
      .all(bookingId) as Array<{
      id: number;
      description: string;
      quantity: number;
      unit_price: number;
      tax_amount: number;
      total_amount: number;
    }>;

    if (charges.length === 0) throw new AccountingError('NO_CHARGES', 'No posted folio charges to invoice');

    const total = roundMoney(charges.reduce((s, c) => s + c.total_amount, 0));
    const taxTotal = roundMoney(charges.reduce((s, c) => s + c.tax_amount, 0));
    const subtotal = roundMoney(total - taxTotal);

    // Paid in the booking currency (same rule as the financial summary —
    // never sum base-currency amounts against a booking-currency total).
    const paidRow = db
      .prepare(
        `SELECT COALESCE(SUM(COALESCE(p.amount_booking_currency, CASE WHEN p.currency = bk.currency THEN COALESCE(p.original_amount, p.amount) ELSE p.amount END)), 0) AS paid
         FROM payments p JOIN bookings bk ON bk.id = p.booking_id
         WHERE p.booking_id = ? AND p.status = 'APPROVED' AND p.direction = 'INBOUND' AND p.gateway_status != 'PENDING_GATEWAY'`
      )
      .get(bookingId) as { paid: number };
    const paid = roundMoney(Math.min(total, paidRow.paid));
    const status = paid >= total ? 'PAID' : paid > 0 ? 'PARTIALLY_PAID' : 'ISSUED';
    const invNum = nextSequenceNumber(db, 'invoices', 'invoice_number', 'INV', pid);

    const ins = db
      .prepare(
        `INSERT INTO invoices (
          property_id, invoice_number, invoice_type, booking_id, guest_id, corporate_account_id,
          issue_date, subtotal, tax_amount, total_amount, paid_amount, status, created_by
        ) VALUES (?, ?, 'GUEST_FOLIO', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(pid, invNum, bookingId, bk.primary_guest_id, bk.corporate_account_id, formatDateISO(), subtotal, taxTotal, total, paid, status, req.user!.id);

    const invId = Number(ins.lastInsertRowid);
    for (const c of charges) {
      db.prepare(
        'INSERT INTO invoice_lines (invoice_id, folio_charge_id, description, quantity, unit_price, tax_amount, line_total) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(invId, c.id, c.description, c.quantity, c.unit_price, c.tax_amount, c.total_amount);
    }
    return { invoiceId: invId, invoiceNumber: invNum, total, paid, status };
  });
  res.status(201).json(out);
});

financeRouter.post('/invoices/:id/void-request', requireAuth, requirePermission('invoices.manage'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const invId = Number(req.params.id);
  const reason = String(req.body?.reason || '').trim();
  if (!reason) {
    res.status(400).json({ error: 'REASON_REQUIRED', message: 'Void reason is required' });
    return;
  }
  const out = withTransaction(db, () => {
    const inv = db.prepare('SELECT * FROM invoices WHERE id = ? AND property_id = ?').get(invId, pid) as
      | { id: number; invoice_number: string; total_amount: number; booking_id: number | null; guest_id: number | null; status: string }
      | undefined;
    if (!inv || inv.status === 'VOIDED') throw new AccountingError('INVALID_INVOICE', 'Invoice cannot be voided', 409);
    db.prepare("UPDATE invoices SET status = 'VOID_PENDING' WHERE id = ?").run(invId);
    return createApprovalRequest(db, {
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

function validateCoaParent(db: DatabaseSync, propertyId: number, parentId: number | null, selfId?: number): void {
  if (parentId === null || parentId === undefined) return;
  if (selfId !== undefined && parentId === selfId) {
    throw new AccountingError('INVALID_PARENT', 'لا يمكن أن يكون الحساب أبًا لنفسه');
  }
  const parent = db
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
    const row = db.prepare('SELECT parent_id FROM chart_of_accounts WHERE id = ?').get(cursor) as
      | { parent_id: number | null }
      | undefined;
    cursor = row?.parent_id ?? null;
  }
}

financeRouter.get('/accounting/coa', requireAuth, requirePermission('accounting.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const accounts = db.prepare('SELECT * FROM chart_of_accounts WHERE property_id = ? ORDER BY code ASC').all(pid);
  const costCenters = db.prepare('SELECT * FROM cost_centers WHERE property_id = ? ORDER BY code ASC').all(pid);
  const periods = db.prepare('SELECT * FROM fiscal_periods WHERE property_id = ? ORDER BY start_date DESC').all(pid);
  res.json({ accounts, costCenters, periods });
});

financeRouter.post('/accounting/coa', requireAuth, requirePermission('accounting.post_manual'), (req: AuthedRequest, res) => {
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
  validateCoaParent(db, pid, parent);
  const out = withTransaction(db, () => {
    const r = db
      .prepare(
        'INSERT INTO chart_of_accounts (property_id, code, name_ar, name_en, account_type, parent_id, is_postable) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(pid, cleanCode, cleanNameAr, cleanNameEn, accountType, parent, isPostable ? 1 : 0);
    const id = Number(r.lastInsertRowid);
    writeAuditLog(db, {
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

financeRouter.put('/accounting/coa/:id', requireAuth, requirePermission('accounting.post_manual'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  assertCoaAdmin(req);
  const id = Number(req.params.id);
  const { nameAr, nameEn, accountType, isPostable, parentId, isActive } = req.body || {};
  const out = withTransaction(db, () => {
    const acc = db.prepare('SELECT * FROM chart_of_accounts WHERE id = ? AND property_id = ?').get(id, pid) as
      | { id: number; code: string; name_ar: string; name_en: string; account_type: string; system_role: string; is_postable: number }
      | undefined;
    if (!acc) throw new AccountingError('NOT_FOUND', 'الحساب غير موجود', 404);

    const hasLines = (db.prepare('SELECT COUNT(*) AS cnt FROM journal_lines WHERE account_id = ?').get(id) as { cnt: number }).cnt > 0;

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

    const parent = parentId === null || parentId === undefined || parentId === '' ? null : Number(parentId);
    validateCoaParent(db, pid, parent, id);

    db.prepare(
      `UPDATE chart_of_accounts
       SET name_ar = ?, name_en = ?, account_type = ?, is_postable = ?, parent_id = ?, is_active = ?
       WHERE id = ? AND property_id = ?`
    ).run(
      String(nameAr || '').trim() || acc.name_ar,
      String(nameEn || '').trim() || acc.name_en,
      accountType || acc.account_type,
      isPostable === undefined ? acc.is_postable : isPostable ? 1 : 0,
      parent,
      isActive === undefined ? 1 : isActive ? 1 : 0,
      id,
      pid
    );
    // name_ar / name_en fall back to the existing values when blank.
    writeAuditLog(db, {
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

financeRouter.delete('/accounting/coa/:id', requireAuth, requirePermission('accounting.post_manual'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  assertCoaAdmin(req);
  const id = Number(req.params.id);
  const out = withTransaction(db, () => {
    const acc = db.prepare('SELECT * FROM chart_of_accounts WHERE id = ? AND property_id = ?').get(id, pid) as
      | { id: number; code: string; system_role: string }
      | undefined;
    if (!acc) throw new AccountingError('NOT_FOUND', 'الحساب غير موجود', 404);
    if (acc.system_role) {
      throw new AccountingError('SYSTEM_ACCOUNT', `الحساب ${acc.code} حساب نظام (${acc.system_role}) ولا يمكن حذفه`, 409);
    }
    const lineCount = (db.prepare('SELECT COUNT(*) AS cnt FROM journal_lines WHERE account_id = ?').get(id) as { cnt: number }).cnt;
    if (lineCount > 0) {
      throw new AccountingError('ACCOUNT_HAS_ENTRIES', `لا يمكن حذف الحساب ${acc.code} — لديه ${lineCount} قيد محاسبي`, 409);
    }
    const childCount = (db.prepare('SELECT COUNT(*) AS cnt FROM chart_of_accounts WHERE parent_id = ?').get(id) as { cnt: number }).cnt;
    if (childCount > 0) {
      throw new AccountingError('ACCOUNT_HAS_CHILDREN', `لا يمكن حذف الحساب ${acc.code} — لديه ${childCount} حساب فرعي`, 409);
    }
    const boxCount = (db.prepare('SELECT COUNT(*) AS cnt FROM cash_boxes WHERE account_id = ?').get(id) as { cnt: number }).cnt;
    if (boxCount > 0) {
      throw new AccountingError('ACCOUNT_IN_USE', `لا يمكن حذف الحساب ${acc.code} — مرتبط بخزينة/حساب بنكي`, 409);
    }
    db.prepare('DELETE FROM chart_of_accounts WHERE id = ? AND property_id = ?').run(id, pid);
    writeAuditLog(db, {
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

financeRouter.post('/accounting/periods/:id/close', requireAuth, requirePermission('accounting.close_period'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const id = Number(req.params.id);
  db.prepare("UPDATE fiscal_periods SET status = 'CLOSED', closed_by = ?, closed_at = datetime('now') WHERE id = ? AND property_id = ?").run(
    req.user!.id,
    id,
    pid
  );
  writeAuditLog(db, {
    propertyId: pid,
    userId: req.user!.id,
    username: req.user!.username,
    action: 'FISCAL_PERIOD_CLOSED',
    entityType: 'FISCAL_PERIOD',
    entityId: id
  });
  res.json({ ok: true });
});

financeRouter.get('/accounting/journals', requireAuth, requirePermission('accounting.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const startDate = req.query.startDate ? String(req.query.startDate) : '';
  const endDate = req.query.endDate ? String(req.query.endDate) : '';
  const accountId = Number(req.query.accountId || 0);
  const sourceModule = req.query.sourceModule ? String(req.query.sourceModule) : '';
  const status = req.query.status ? String(req.query.status) : '';
  const limit = Math.min(Math.max(Number(req.query.limit || 100), 1), 500);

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

  const entries = db
    .prepare(
      `SELECT je.*, u.full_name AS created_by_name
       FROM journal_entries je LEFT JOIN users u ON u.id = je.created_by
       WHERE ${where.join(' AND ')} ORDER BY je.id DESC LIMIT ?`
    )
    .all(...params, limit) as Array<{ id: number }>;

  const enriched = entries.map((e) => ({
    ...e,
    lines: db
      .prepare(
        `SELECT jl.*, coa.code AS account_code, coa.name_ar AS account_name_ar, coa.name_en AS account_name_en
         FROM journal_lines jl JOIN chart_of_accounts coa ON coa.id = jl.account_id
         WHERE jl.journal_entry_id = ?`
      )
      .all(e.id)
  }));
  res.json({ journals: enriched });
});

financeRouter.post('/accounting/journals', requireAuth, requirePermission('accounting.post_manual'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const { entryDate, description, referenceNumber, lines } = req.body || {};
    const out = postJournalEntry(db, {
      propertyId: req.user!.propertyId,
      entryDate,
      sourceModule: 'MANUAL',
      referenceNumber,
      description,
      isManual: true,
      createdBy: req.user!.id,
      approvedBy: req.user!.id,
      lines
    });
    return { statusCode: 201, body: out };
  });
});

financeRouter.post('/accounting/journals/:id/reverse', requireAuth, requirePermission('accounting.post_manual'), (req: AuthedRequest, res) => {
  const db = getDb();
  const out = withTransaction(db, () =>
    reverseJournalEntry(db, req.user!.propertyId, Number(req.params.id), req.user!.id, req.user!.username, String(req.body?.reason || ''))
  );
  res.json(out);
});

financeRouter.get('/accounting/trial-balance', requireAuth, requirePermission('accounting.view'), (req: AuthedRequest, res) => {
  const tb = getTrialBalance(
    getDb(),
    req.user!.propertyId,
    req.query.startDate ? String(req.query.startDate) : undefined,
    req.query.endDate ? String(req.query.endDate) : undefined
  );
  res.json(tb);
});

financeRouter.get('/accounting/statements', requireAuth, requirePermission('accounting.view'), (req: AuthedRequest, res) => {
  const statements = getFinancialStatements(
    getDb(),
    req.user!.propertyId,
    req.query.startDate ? String(req.query.startDate) : undefined,
    req.query.endDate ? String(req.query.endDate) : undefined
  );
  res.json(statements);
});

financeRouter.get('/accounting/ledger', requireAuth, requirePermission('accounting.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const accountId = Number(req.query.accountId);
  const rows = db
    .prepare(
      `SELECT jl.*, je.entry_number, je.entry_date, je.description AS entry_description, je.source_module, je.status
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       WHERE je.property_id = ? AND (? = 0 OR jl.account_id = ?)
       ORDER BY je.entry_date ASC, je.id ASC LIMIT 300`
    )
    .all(req.user!.propertyId, accountId || 0, accountId || 0);
  res.json({ lines: rows });
});

// ===== CASH & BANKS =====
financeRouter.get('/cash/boxes', requireAuth, requirePermission('cash.view'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const boxes = db
    .prepare(
      `SELECT cb.*, coa.code AS account_code, coa.name_ar AS account_name_ar,
              (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.cash_box_id = cb.id AND p.status = 'PENDING_APPROVAL') AS pending_amount
       FROM cash_boxes cb
       JOIN chart_of_accounts coa ON coa.id = cb.account_id
       WHERE cb.property_id = ? ORDER BY cb.id ASC`
    )
    .all(pid);
  const transactions = db
    .prepare(
      `SELECT cbt.*, cb.name_ar AS cash_box_name_ar, u.full_name AS user_name
       FROM cash_box_transactions cbt
       JOIN cash_boxes cb ON cb.id = cbt.cash_box_id
       LEFT JOIN users u ON u.id = cbt.created_by
       WHERE cbt.property_id = ? ORDER BY cbt.id DESC LIMIT 100`
    )
    .all(pid);
  const reconciliations = db
    .prepare(
      `SELECT cr.*, cb.name_ar AS cash_box_name_ar, u.full_name AS performed_by_name
       FROM cash_reconciliations cr
       JOIN cash_boxes cb ON cb.id = cr.cash_box_id
       LEFT JOIN users u ON u.id = cr.performed_by
       WHERE cr.property_id = ? ORDER BY cr.id DESC LIMIT 50`
    )
    .all(pid);
  res.json({ boxes, transactions, reconciliations });
});

financeRouter.post('/cash/transfer', requireAuth, requirePermission('cash.operate'), (req: AuthedRequest, res) => {
  runIdempotent(req, res, (db) => {
    const pid = req.user!.propertyId;
    const { fromBoxId, toBoxId, amount, notes } = req.body || {};
    const amt = roundMoney(Number(amount || 0));
    if (amt <= 0 || fromBoxId === toBoxId) {
      throw new AccountingError('INVALID_TRANSFER', 'Valid positive amount and distinct cash boxes required');
    }

    const fromBox = db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(Number(fromBoxId), pid) as
      | { id: number; current_balance: number; account_id: number; name_ar: string }
      | undefined;
    const toBox = db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(Number(toBoxId), pid) as
      | { id: number; current_balance: number; account_id: number; name_ar: string }
      | undefined;

    if (!fromBox || !toBox) throw new AccountingError('NOT_FOUND', 'Cash box not found', 404);
    if (fromBox.current_balance < amt) {
      throw new AccountingError('INSUFFICIENT_CASH', `Insufficient balance in ${fromBox.name_ar}`, 409);
    }

    const je = postJournalEntry(db, {
      propertyId: pid,
      entryDate: formatDateISO(),
      sourceModule: 'CASH_TRANSFER',
      description: `تحويل نقدي من ${fromBox.name_ar} إلى ${toBox.name_ar}: ${notes || ''}`,
      createdBy: req.user!.id,
      lines: [
        { accountId: toBox.account_id, debit: amt, credit: 0 },
        { accountId: fromBox.account_id, debit: 0, credit: amt }
      ]
    });

    const newFrom = roundMoney(fromBox.current_balance - amt);
    const newTo = roundMoney(toBox.current_balance + amt);
    db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newFrom, fromBox.id);
    db.prepare('UPDATE cash_boxes SET current_balance = ? WHERE id = ?').run(newTo, toBox.id);

    db.prepare(
      `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, description, journal_entry_id, created_by)
       VALUES (?, ?, 'TRANSFER_OUT', ?, ?, ?, ?, ?, ?)`
    ).run(pid, fromBox.id, amt, -amt, newFrom, `تحويل إلى ${toBox.name_ar}`, je.id, req.user!.id);

    db.prepare(
      `INSERT INTO cash_box_transactions (property_id, cash_box_id, tx_type, amount, signed_amount, balance_after, description, journal_entry_id, created_by)
       VALUES (?, ?, 'TRANSFER_IN', ?, ?, ?, ?, ?, ?)`
    ).run(pid, toBox.id, amt, amt, newTo, `تحويل من ${fromBox.name_ar}`, je.id, req.user!.id);

    return { body: { ok: true, fromBalance: newFrom, toBalance: newTo, journalEntryId: je.id } };
  });
});

financeRouter.post('/cash/reconcile', requireAuth, requirePermission('cash.operate'), (req: AuthedRequest, res) => {
  const db = getDb();
  const pid = req.user!.propertyId;
  const { cashBoxId, reconcileType, actualBalance, statementRef, notes } = req.body || {};
  const out = withTransaction(db, () => {
    const cb = db.prepare('SELECT * FROM cash_boxes WHERE id = ? AND property_id = ?').get(Number(cashBoxId), pid) as
      | { id: number; current_balance: number }
      | undefined;
    if (!cb) throw new AccountingError('NOT_FOUND', 'Cash box not found', 404);
    const actual = roundMoney(Number(actualBalance));
    const variance = roundMoney(actual - cb.current_balance);
    const r = db
      .prepare(
        `INSERT INTO cash_reconciliations (property_id, cash_box_id, reconcile_date, reconcile_type, system_balance, actual_balance, variance, statement_ref, notes, performed_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(pid, cb.id, formatDateISO(), reconcileType || 'CASH_COUNT', cb.current_balance, actual, variance, statementRef || '', notes || '', req.user!.id);
    return { id: Number(r.lastInsertRowid), systemBalance: cb.current_balance, actualBalance: actual, variance };
  });
  res.status(201).json(out);
});
