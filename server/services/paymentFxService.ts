import type { Db } from '../db/database.ts';
import { currencyDecimals, parseStrictMoney, parseStrictRate, roundMoney, roundMoneyDecimals } from '../utils/crypto.ts';
import { AccountingError } from './accountingService.ts';
import {
  convertAmount,
  convertAmountToCurrency,
  getActiveCurrencies,
  getBaseCurrency,
  getExchangeRate,
  getFxStaleHours,
  getStoredRate
} from './fxService.ts';

/**
 * Payment FX resolution — the ONE pattern every collection follows
 * (booking payments first, buffet/laundry POS now): the payment
 * carries its own currency + original amount, the exchange rate is
 * frozen on the payment with its source and time, the accounting
 * (journal) amount is the base-currency conversion rounded to the
 * piastre, and a foreign amount is NEVER subtracted 1:1 from a due
 * in another currency. Moved verbatim from financeRoutes so the POS
 * services can share it without an import cycle; financeRoutes
 * re-exports these names for its existing importers.
 */

/**
 * Strict entity-id parsing for money writes (QA 2026-12-26): a
 * malformed bookingId ("1; DROP…", true, [5], 1.5) used to coerce
 * through Number() to NaN, skip the existence check (NaN is falsy)
 * and insert an ORPHAN payment with booking_id NULL — money recorded
 * against nothing, sync reporting success. Digit strings from forms
 * stay legal; everything else is an Arabic 400 before any row.
 */
export function strictPaymentId(value: unknown, labelAr: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim()) && Number(value) > 0) return Number(value);
  throw new AccountingError('VALIDATION_ERROR', `${labelAr} غير صحيح — حدّث الصفحة واختر من جديد قبل تسجيل الدفعة`, 400);
}


/**
 * Base-currency value of a container movement (QA 2026-12-28).
 * Owner deposit / withdraw / profit-withdrawal / opening balance on a
 * FOREIGN container used to post the raw amount to the GL — 100 USD
 * became 100 EGP of capital while the cash was worth 5,000. The GL
 * is base-currency: convert at the latest STORED rate (same rule as
 * container transfers), store rate + converted amount on the
 * container transaction, and refuse in Arabic when no rate exists —
 * never 1:1, never a live-fetch surprise inside a cash movement.
 */
export async function containerMovementBase(
  db: Db, pid: number, currency: string, amt: number
): Promise<{ baseAmount: number; fxRate: number | null; fxSource: string }> {
  const base = await getBaseCurrency(db, pid);
  const cur = String(currency || base).toUpperCase();
  if (cur === base.toUpperCase()) return { baseAmount: roundMoney(amt), fxRate: null, fxSource: '' };
  const stored = await getStoredRate(db, pid, cur, base);
  if (!stored || !(stored.rate > 0)) {
    throw new AccountingError(
      'FX_RATE_UNKNOWN',
      `لا يوجد سعر صرف مخزّن من ${cur} إلى ${base} لترحيل الحركة في الدفتر — حدّث أسعار الصرف أولًا ثم أعد المحاولة`,
      400
    );
  }
  const baseAmount = roundMoney(amt * stored.rate);
  if (!Number.isFinite(baseAmount) || baseAmount <= 0) {
    throw new AccountingError('INVALID_AMOUNT', `قيمة الحركة بعد التحويل (${baseAmount} ${base}) غير منطقية — راجع المبلغ وسعر الصرف`, 400);
  }
  return { baseAmount, fxRate: stored.rate, fxSource: stored.source || 'STORED' };
}

export type ResolvedFx = {
  currency: string;
  originalAmount: number;
  exchangeRate: number;
  exchangeRateSource: string;
  exchangeRateAt: string | null;
  exchangeRateStale: boolean;
  manualRateOverride: boolean;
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
  db: Db,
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
  const base = await getBaseCurrency(db, propertyId);
  const currency = String(body.currency || base).toUpperCase();
  // Strict amount parsing (track B 2026-12-23): Number(true)=1 and
  // Number([100])=100 used to record payments; 1e308 overflowed to
  // Infinity and stored NULL. Only a plain decimal number/string,
  // at most 2 decimals (piastre), within a sane hotel bound.
  const rawAmount = body.originalAmount ?? body.amount;
  const amountText = typeof rawAmount === 'string'
    ? rawAmount.trim().replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace('٫', '.')
    : rawAmount;
  if ((typeof amountText !== 'number' && typeof amountText !== 'string') ||
      (typeof amountText === 'string' && !/^[+-]?\d+(\.\d+)?$/.test(amountText))) {
    throw new AccountingError('INVALID_AMOUNT', 'مبلغ الدفعة يجب أن يكون رقمًا صحيحًا أكبر من صفر — راجع المبلغ');
  }
  const parsedAmount = Number(amountText);
  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    throw new AccountingError('INVALID_AMOUNT', 'مبلغ الدفعة يجب أن يكون أكبر من صفر');
  }
  if (parsedAmount > 10_000_000) {
    throw new AccountingError('INVALID_AMOUNT', 'مبلغ الدفعة أكبر من الحد المنطقي (10,000,000) — راجع الأصفار، ولو المبلغ صحيح فعلًا قسّمه أو راجع الإدارة');
  }
  // Minor unit by currency (QA 2026-12-28): KWD/BHD/OMR/JOD carry
  // fils (3 decimals) — 10.125 KWD is exact money, not noise.
  const payDecimals = currencyDecimals(currency);
  const payFactor = 10 ** payDecimals;
  if (Math.abs(parsedAmount * payFactor - Math.round(parsedAmount * payFactor)) > 1e-6) {
    throw new AccountingError('INVALID_AMOUNT', payDecimals === 3
      ? `المبلغ لا يقبل كسورًا أصغر من فلس في ${currency} — اكتبه بثلاث خانات عشرية كحد أقصى (مثال: 10.125)`
      : 'المبلغ لا يقبل كسورًا أصغر من قرش — اكتبه بمنزلتين عشريتين كحد أقصى (مثال: 100.50)');
  }
  const originalAmount = roundMoneyDecimals(parsedAmount, payDecimals);

  // The booking's currency decides what the payment is worth against the
  // due: a payment is NEVER subtracted 1:1 from a due in another currency.
  const fxBookingId = strictPaymentId(body.bookingId, 'رقم الحجز');
  const bookingRow = fxBookingId
    ? (await db.prepare('SELECT currency FROM bookings WHERE id = ? AND property_id = ?').get(fxBookingId, propertyId) as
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
      const staleHours = await getFxStaleHours(db, propertyId);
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
      exchangeRateAt: null, // NULL, never '': exchange_rate_at is timestamptz on Postgres (22007)
      exchangeRateStale: false,
      manualRateOverride: false,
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
    const rate = parseStrictRate(body.exchangeRate);
    if (rate === null) {
      throw new AccountingError('FX_INVALID_RATE', 'سعر الصرف اليدوي يجب أن يكون رقمًا موجبًا');
    }
    const lastKnown = await getStoredRate(db, propertyId, currency, base);
    // Bound the override against the last known rate — and when there is
    // no stored rate at all, against a live rate. Previously, with no
    // stored rate, the range check was skipped entirely and ANY positive
    // rate was accepted, so a first-ever payment in a currency could be
    // booked at a mistyped rate (e.g. 5 instead of 50).
    let boundRate = lastKnown ? lastKnown.rate : null;
    if (boundRate === null) {
      const live = await getExchangeRate(db, propertyId, currency, base);
      if (live.rate) boundRate = live.rate;
    }
    if (boundRate === null) {
      throw new AccountingError(
        'FX_RATE_UNKNOWN',
        `لا يوجد سعر صرف مرجعي لـ ${currency} — لا يمكن قبول سعر يدوي بدون مرجع، حدّث الأسعار أولاً`
      );
    }
    if (rate < boundRate * 0.2 || rate > boundRate * 5) {
      throw new AccountingError(
        'FX_RATE_OUT_OF_RANGE',
        `سعر الصرف اليدوي (${rate}) خارج النطاق المقبول مقارنة بآخر سعر معروف (${boundRate})`
      );
    }
    const accountingAmount = convertAmount(originalAmount, rate);
    if (body.originalAmount !== undefined && body.originalAmount !== null && body.amount !== undefined && body.amount !== null) {
      const claimedBase = parseStrictMoney(body.amount, { allowZero: true });
      if (claimedBase === null || Math.abs(claimedBase - accountingAmount) > 0.01) {
        throw new AccountingError('FX_MISMATCH', 'المبلغ بالعملة الأساسية لا يطابق المبلغ الأصلي مضروبًا في سعر الصرف');
      }
    }
    return {
      currency,
      originalAmount,
      exchangeRate: rate,
      exchangeRateSource: 'MANUAL',
      exchangeRateAt: new Date().toISOString(),
      exchangeRateStale: false,
      manualRateOverride: true,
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
    const staleHours = await getFxStaleHours(db, propertyId);
    throw new AccountingError(
      'FX_RATE_STALE',
      `سعر صرف ${currency} قديم (منذ ${fx.staleHours ?? '?'} ساعة، والحد المسموح ${staleHours} ساعة) — أكّد استخدام السعر القديم أو حدّثه قبل المتابعة`,
      409
    );
  }
  const accountingAmount = convertAmount(originalAmount, fx.rate);
  if (body.originalAmount !== undefined && body.originalAmount !== null && body.amount !== undefined && body.amount !== null) {
    const claimedBase = parseStrictMoney(body.amount, { allowZero: true });
      if (claimedBase === null || Math.abs(claimedBase - accountingAmount) > 0.01) {
      throw new AccountingError('FX_MISMATCH', 'المبلغ بالعملة الأساسية لا يطابق المبلغ الأصلي مضروبًا في سعر الصرف');
    }
  }
  return {
    currency,
    originalAmount,
    exchangeRate: fx.rate,
    exchangeRateSource: fx.source,
    exchangeRateAt: fx.fetchedAt || null,
    exchangeRateStale: fx.stale ? true : false,
    manualRateOverride: false,
    accountingAmount,
    bookingAmount: await toBookingAmount(accountingAmount),
    bookingCurrency
  };
}


// ===== Buffet / laundry POS payments (Muhammad, 2026-12-28) =====
// «دفع البوفية ممكن زبون يدفع بدولار ليه حكمها بالجنية مصري بس
// وكمان لاندري» — the buffet and the laundry take the hotel's
// ENABLED currencies (Settings → active_currencies), not only the
// base currency, through the exact booking-payment pattern above:
// currency + original amount + frozen rate (source + time) + base
// conversion to the piastre + a container in the payment currency.
// The order/laundry total itself stays priced in the base currency;
// only the COLLECTION is foreign.
//
// Tendered vs collected: the cashier types what the guest handed
// over (tenderedAmount, in the payment currency). What is COLLECTED
// (stored) never exceeds the due: when the tendered value covers
// the due, the stored original amount is the due's equivalent in
// the payment currency (rounded to its minor unit) and the stored
// base amount is the due exactly — so a 120 EGP buffet paid with
// 3 USD at 50 stores 2.40 USD / 120 EGP and the 30 EGP change is
// INFORMATION ONLY (returned to the caller, shown in the window and
// on the receipt, never stored as a collection — the house rule
// since migration 020). A partial tender collects exactly what was
// handed over, converted at the frozen rate.

export type PosFx = ResolvedFx & {
  baseCurrency: string;
  /** What the guest handed over, in the payment currency. */
  tenderedAmount: number;
  /** Base-currency value of the tendered amount at the frozen rate. */
  tenderedBaseAmount: number;
  /** Change to hand back, base currency — info only, never stored. */
  changeBaseAmount: number;
  /** Change expressed in the payment currency — info only. */
  changeOriginalAmount: number;
};

export type PosFxBody = {
  currency?: unknown;
  /** Collected amount in the payment currency (booking naming). */
  originalAmount?: unknown;
  /** Legacy collected amount in the BASE currency. */
  amount?: unknown;
  /** What the guest handed over, in the payment currency. */
  tenderedAmount?: unknown;
  exchangeRate?: unknown;
  staleRateConfirmed?: boolean;
};

/**
 * Settle a resolved FX tender against a known base-currency due:
 * cap the collection at the due (exact settlement) and compute the
 * change. Pure math on the frozen rate — safe inside a transaction
 * (direct buffet/laundry orders learn their total only after the
 * items are priced, so they resolve the rate first and settle here).
 * A tender below the due is a partial collection, unchanged.
 */
export function settlePosFx(fx: ResolvedFx, baseCurrency: string, tenderedAmount: number, dueBase: number): PosFx {
  const dec = currencyDecimals(fx.currency);
  const tenderedBaseAmount = fx.currency === baseCurrency
    ? roundMoney(tenderedAmount)
    : roundMoney(tenderedAmount * fx.exchangeRate);
  const due = roundMoney(dueBase);
  if (due > 0 && tenderedBaseAmount >= due - 0.005 && fx.accountingAmount > due) {
    // Exact settlement: collect the due, no more. The stored
    // original is the due's equivalent at the frozen rate; the
    // excess tendered is change (info only).
    const originalAmount = fx.currency === baseCurrency
      ? due
      : roundMoneyDecimals(due / fx.exchangeRate, dec);
    const bookingAmount = fx.bookingCurrency === baseCurrency
      ? due
      : fx.currency === fx.bookingCurrency
        ? originalAmount
        : roundMoney(fx.bookingAmount * (due / fx.accountingAmount));
    return {
      ...fx,
      originalAmount,
      accountingAmount: due,
      bookingAmount,
      baseCurrency,
      tenderedAmount: roundMoneyDecimals(tenderedAmount, dec),
      tenderedBaseAmount,
      changeBaseAmount: roundMoney(Math.max(0, tenderedBaseAmount - due)),
      changeOriginalAmount: roundMoneyDecimals(Math.max(0, tenderedAmount - originalAmount), dec)
    };
  }
  return {
    ...fx,
    baseCurrency,
    tenderedAmount: roundMoneyDecimals(tenderedAmount, dec),
    tenderedBaseAmount,
    changeBaseAmount: roundMoney(Math.max(0, tenderedBaseAmount - fx.accountingAmount)),
    changeOriginalAmount: roundMoneyDecimals(Math.max(0, tenderedAmount - fx.originalAmount), dec)
  };
}

/**
 * Resolve one buffet/laundry collection. `dueBase` is the remaining
 * due in the base currency when known before the transaction
 * (order/card/staff/credit pay); direct orders pass no due and
 * settle later with settlePosFx once the total is priced.
 * Refuses in Arabic: a currency not enabled in Settings, a missing
 * rate, a stale rate without confirmation (resolvePaymentFx), a
 * tendered amount below the collected amount.
 */
export async function resolvePosPaymentFx(
  db: Db,
  propertyId: number,
  user: { permissions: string[] },
  body: PosFxBody,
  opts: { dueBase?: number; bookingId?: number | string; noCap?: boolean } = {}
): Promise<PosFx> {
  const base = await getBaseCurrency(db, propertyId);
  if (body.currency !== undefined && body.currency !== null && typeof body.currency !== 'string') {
    throw new AccountingError('VALIDATION_ERROR', 'عملة الدفع غير صحيحة — اختر عملة من الكروت', 400);
  }
  const currency = String(body.currency || base).trim().toUpperCase();
  const active = await getActiveCurrencies(db, propertyId);
  if (!active.includes(currency)) {
    throw new AccountingError(
      'CURRENCY_NOT_ENABLED',
      `العملة ${currency} غير مفعّلة في إعدادات الفندق — العملات المفعلة: ${active.join('، ')}. فعّلها من الإعدادات أولاً أو اختر عملة مفعلة`,
      400
    );
  }
  const dec = currencyDecimals(currency);
  if (currency !== base && body.tenderedAmount === undefined && body.originalAmount === undefined) {
    // A foreign payment must name the foreign amount handed over;
    // a lone legacy `amount` is a BASE amount and reading it as
    // foreign would collect it 1:1 in the wrong currency.
    throw new AccountingError(
      'INVALID_AMOUNT',
      `اكتب المبلغ المستلم بعملة ${currency} أولاً — الدفع بعملة أجنبية يحتاج المبلغ بعملتها، مش ما يعادله بالعملة الأساسية`,
      400
    );
  }
  const tenderedRaw = body.tenderedAmount ?? body.originalAmount ?? body.amount;
  const tendered = parseStrictMoney(tenderedRaw, { decimals: dec });
  if (tendered === null) {
    throw new AccountingError('INVALID_AMOUNT', 'المبلغ المدفوع يجب أن يكون رقمًا أكبر من صفر — راجع المبلغ', 400);
  }
  // An explicit originalAmount is the COLLECTED foreign amount; the
  // tendered amount may be higher (change). Without it, the whole
  // tender is the collection until settlePosFx caps it at the due.
  const collectedRaw = body.originalAmount ?? (currency === base ? body.amount : undefined);
  const collected = collectedRaw === undefined || collectedRaw === null
    ? tendered
    : parseStrictMoney(collectedRaw, { decimals: dec });
  if (collected === null) {
    throw new AccountingError('INVALID_AMOUNT', 'مبلغ الدفعة يجب أن يكون رقمًا أكبر من صفر — راجع المبلغ', 400);
  }
  if (tendered + 1e-9 < collected) {
    throw new AccountingError('INVALID_AMOUNT', 'المبلغ المستلم من العميل أقل من مبلغ الدفعة — راجع المبلغين', 400);
  }
  const fx = await resolvePaymentFx(db, propertyId, user, {
    currency,
    originalAmount: collected,
    // Cross-check only when the caller sent a base amount for a
    // base-currency payment (legacy callers); a foreign payment's
    // base amount is computed here, never trusted from the client.
    amount: currency === base ? collected : undefined,
    exchangeRate: body.exchangeRate as number | string | undefined,
    staleRateConfirmed: body.staleRateConfirmed === true,
    bookingId: opts.bookingId
  });
  // Legacy callers naming a collected BASE amount above the due
  // keep the old refusal (409) — only an explicit tendered amount
  // above the due is change. Refunds pass noCap: returning more
  // than was collected refuses, never silently caps.
  if (!opts.noCap && opts.dueBase !== undefined && body.tenderedAmount === undefined && body.originalAmount === undefined
      && currency === base && collected > roundMoney(opts.dueBase)) {
    throw new AccountingError(
      'PAYMENT_EXCEEDS_REMAINING',
      `المبلغ ${collected} ${base} أكبر من المتبقي (${roundMoney(opts.dueBase)} ${base}) — لا يمكن تحصيل أكثر من المتبقي`,
      409
    );
  }
  const settled = settlePosFx(fx, base, tendered, opts.noCap ? 0 : (opts.dueBase ?? 0));
  // When the due was known and the tender covers it but the caller
  // named a smaller collected amount, the collection stays as named
  // (partial) and the rest of the tender is change — settlePosFx
  // already reports it that way.
  return settled;
}

/**
 * A buffet/laundry collection lands in a container OF ITS OWN
 * currency — a USD payment into the USD container, never converted
 * into the base till (the cashier-facing pickers already offer only
 * same-currency containers; this is the server backstop, stricter
 * than the booking rule that also accepts a base container for
 * bank settlements). Legacy box-only targets follow the same rule.
 */
export function assertPosContainerCurrency(
  target: { container: { currency: string; name_ar: string } | null; box: { currency?: string | null; name_ar?: string | null } },
  fx: { currency: string }
): void {
  const pay = String(fx.currency || '').toUpperCase();
  if (target.container) {
    const cur = String(target.container.currency || '').toUpperCase();
    if (cur !== pay) {
      throw new AccountingError(
        'CURRENCY_MISMATCH',
        `دفعة بعملة ${pay} لازم تدخل حاوية بنفس العملة (${pay}) — الحاوية المختارة «${target.container.name_ar}» بعملة ${cur}. اختر حاوية ${pay}، ولو مش موجودة أنشئها من صفحة الخزينة أولاً`,
        409
      );
    }
    return;
  }
  const boxCur = String(target.box.currency || '').toUpperCase();
  if (boxCur && boxCur !== pay) {
    throw new AccountingError(
      'CURRENCY_MISMATCH',
      `دفعة بعملة ${pay} لازم تدخل خزينة/حاوية بنفس العملة (${pay}) — الخزينة المختارة «${target.box.name_ar || ''}» بعملة ${boxCur}. اختر حاوية ${pay} أولاً`,
      409
    );
  }
}

/** Columns frozen on a direct POS collection row (migration 092). */
export function posFxColumns(fx: PosFx): {
  pay_currency: string;
  pay_original_amount: number;
  pay_exchange_rate: number;
  pay_exchange_rate_source: string;
  pay_exchange_rate_at: string | null;
  pay_exchange_rate_stale: boolean;
  pay_manual_rate_override: boolean;
} {
  return {
    pay_currency: fx.currency,
    pay_original_amount: fx.originalAmount,
    pay_exchange_rate: fx.exchangeRate,
    pay_exchange_rate_source: fx.exchangeRateSource,
    pay_exchange_rate_at: fx.exchangeRateAt || null,
    pay_exchange_rate_stale: fx.exchangeRateStale,
    pay_manual_rate_override: fx.manualRateOverride
  };
}

/** Arabic one-liner for audit/operations logs: «2.4 USD بسعر 50 = 120 EGP». */
export function posFxLabelAr(fx: PosFx): string {
  if (fx.currency === fx.baseCurrency) return `${fx.accountingAmount} ${fx.baseCurrency}`;
  return `${fx.originalAmount} ${fx.currency} بسعر ${fx.exchangeRate} (${fx.exchangeRateSource}) = ${fx.accountingAmount} ${fx.baseCurrency}`;
}

/** Response shape every POS collection returns (change = info only). */
export function payFxResponse(fx: PosFx) {
  return {
    currency: fx.currency,
    originalAmount: fx.originalAmount,
    tenderedAmount: fx.tenderedAmount,
    exchangeRate: fx.exchangeRate,
    exchangeRateSource: fx.exchangeRateSource,
    exchangeRateAt: fx.exchangeRateAt,
    exchangeRateStale: fx.exchangeRateStale,
    baseCurrency: fx.baseCurrency,
    baseAmount: fx.accountingAmount,
    changeBaseAmount: fx.changeBaseAmount,
    changeOriginalAmount: fx.changeOriginalAmount
  };
}
