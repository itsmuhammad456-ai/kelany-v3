import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CreditCard, Plus, Trash2, X, Banknote, AlertTriangle, RefreshCw } from 'lucide-react';
import type { Lang } from '../../types';
import { apiFetch, isQueuedOffline } from '../../lib/api';
import { guestDueOf } from '../../lib/guestDue';
import { containerLabel, containersForCurrency, type ContainerOption } from '../../lib/containers';
import { resolveCashContainer, methodAvailableForCurrency, CASH_CONTEXTS, type CashContext } from '../../lib/cashResolve';
import { fmtMoney } from '../../i18n';
import { MethodButtons, needsProof, METHOD_OPTIONS, type MethodChoice } from '../payments/MethodButtons';
import { ProofCapture } from '../payments/ProofCapture';
import { errMessage } from '../../lib/errors';
import { cairoToday } from '../../lib/dates';

interface PaymentPart {
  key: number;
  currency: string;
  originalAmount: string;
  exchangeRate: string;
  paymentMethod: string;
  /** The container the money lands in — the user picks a container,
   *  never a cash box; the box is derived from it on the server. */
  containerId: number;
  paymentDate: string;
  reference: string;
  notes: string;
  /** D6: stored proof-photo path — mandatory for electronic methods. */
  proofPhotoPath: string;
  /** True only when the user typed a rate by hand (needs payments.fx_override). */
  manualRate: boolean;
}

interface FxInfo {
  /** Payment currency -> hotel base currency (the accounting rate). */
  rateToBase: number | null;
  /** Payment currency -> booking currency (shown in the preview only). */
  rateToBooking: number | null;
  source: string;
  fetchedAt: string | null;
  stale: boolean;
  staleHours: number | null;
  unknown: boolean;
  loading: boolean;
}

export interface BookingFinancialsFull {
  totalCharges: number;
  plannedUnpostedRoomAmount: number;
  roomTotal: number;
  servicesTotal: number;
  halfDayTotal: number;
  grossTotal: number;
  discountAmount: number;
  totalAmount: number;
  approvedCollected: number;
  approvedAwaitingGateway: number;
  pendingApprovalAmount: number;
  rejectedAmount: number;
  netCollected: number;
  balanceDue: number;
  /** Server contract — remaining on the GUEST (total − approved −
      pending). Optional until the server sends it; the modal derives
      the same number from balanceDue − pendingApprovalAmount meanwhile
      (see src/lib/guestDue.ts). The modal NEVER offers more than this:
      charging beyond it would collect a pending payment twice. */
  guestDue?: number;
  pendingCoveredDue?: number;
  overpayment: number;
  depositExpected: number;
  depositPaid: number;
  depositRemaining: number;
  depositStatus: string;
  currency: string;
  baseCurrency: string;
  pendingApprovalAmountBase?: number;
  netCollectedBase?: number;
  /** A legacy payment could not be valued — no stored FX rate. Paid totals exclude it; warn, don't trust the figure. */
  legacyFxUnknown?: boolean;
}

export interface ServicesSummary {
  items: Array<{ key: string; labelAr: string; labelEn: string; count: number; unitAr: string; unitEn: string; total: number }>;
  total: number;
  details: Array<{ source: string; nameAr: string; quantity: number; unitPrice: number; total: number; serviceDate: string; billingStatusAr: string; billingStatusEn: string }>;
}

const FALLBACK_CURRENCIES = ['EGP', 'USD', 'EUR', 'SAR', 'AED', 'GBP'];
const ALL_PAYMENT_METHODS = [
  { code: 'CASH', ar: 'سداد نقدي', en: 'Cash' },
  { code: 'CARD', ar: 'بطاقة ائتمان', en: 'Card' },
  // WALLET is the method for every e-wallet app — InstaPay, Vodafone
  // Cash and Fawry are told apart by the CONTAINER KIND, not the
  // method (there is no INSTAPAY payment_method).
  { code: 'WALLET', ar: 'محفظة إلكترونية', en: 'E-Wallet' },
  { code: 'BANK_TRANSFER', ar: 'تحويل بنكي / إنستاباي', en: 'Bank / InstaPay' },
  { code: 'CORPORATE_AR', ar: 'آجل شركات', en: 'Corporate AR' }
];

interface MultiCurrencyPaymentModalProps {
  open: boolean;
  lang: Lang;
  baseCurrency: string;
  bookingId: number;
  bookingNumber: string;
  guestId?: number;
  stayId?: number;
  balanceDue: number;
  /** Cash containers to pay into (the user picks a container, never a
   *  cash box — the box is derived from the container on the server). */
  containers: ContainerOption[];
  /**
   * Optional exact amount to prefill (booking currency) — e.g. today's
   * collection due from the reminder window. When set, the financials
   * fetch does NOT overwrite it with the full balance due: the
   * receptionist pays exactly this day's amount in one tap.
   */
  defaultAmount?: number;
  /** User has the payments.fx_override permission — only then is manual rate edit allowed. */
  canOverrideFx?: boolean;
  /**
   * Operation context (bookings UX track): the cash box a CASH payment
   * belongs to — booking → CB-FD (الإقامة), buffet → CB-FB, laundry →
   * CB-FD, tours → CB-TOURS. Cash never shows a container picker: the
   * container is derived from (payment currency + this context box).
   * Default BOOKING — every current caller pays a booking.
   */
  context?: CashContext;
  onClose: () => void;
  onSuccess: () => void;
}

export const MultiCurrencyPaymentModal: React.FC<MultiCurrencyPaymentModalProps> = ({
  open, lang, baseCurrency, bookingId, bookingNumber, guestId, stayId, balanceDue, containers, defaultAmount, canOverrideFx = false, context = 'BOOKING', onClose, onSuccess
}) => {
  const ar = lang === 'ar';
  const todayStr = cairoToday();
  /** The context box code + Arabic label for the read-only cash
   *  destination line («يُسجَّل في: النقدية المشتركة — الإقامة»). */
  const contextBoxCode = CASH_CONTEXTS[context].boxCode;
  /** First container a payment in `currency` may land in: a container
   *  in that SAME currency only — never a container in another
   *  currency (the server refuses those with 409). When none exists
   *  the picker shows "no container in this currency" and submit is
   *  blocked until the hotel creates one (Cash page). */
  const firstContainerFor = useCallback(
    (currency: string) => containersForCurrency(containers, currency)[0]?.id || 0,
    [containers, baseCurrency]
  );

  /** Cash is never picked: the container is DERIVED from (payment
   *  currency + context box) — see resolveCashContainer. The default
   *  method is CASH, so the default part already lands in the right
   *  pot without the receptionist ever seeing a container picker. */
  const cashContainerFor = useCallback(
    (currency: string) => resolveCashContainer(containers, currency, contextBoxCode),
    [containers, contextBoxCode]
  );

  /** Migration 023: a booking payment belongs to the FRONT-DESK box
   *  (CB-FD) — the shared cash pot's FD portion, not its primary
   *  (buffet) portion. The server derives the box from the container
   *  alone when no cashBoxId is sent, which lands shared-cash booking
   *  payments in the buffet drawer, so the modal sends the context
   *  box of the chosen container explicitly. A container not linked
   *  to the context box (e.g. the bank account) sends no cashBoxId
   *  and the server keeps its primary box — bank money was never in
   *  the front-desk drawer. Generalised from CB-FD to the context box
   *  (bookings UX track): for BOOKING the box IS CB-FD, exactly as
   *  before. */
  const contextBoxIdForContainer = useCallback(
    (containerId: number): number | undefined => {
      const c = containers.find((x) => x.id === containerId);
      return c?.boxes?.find((b) => b.box_code === contextBoxCode)?.box_id;
    },
    [containers, contextBoxCode]
  );

  const [parts, setParts] = useState<PaymentPart[]>([]);
  const [currencies, setCurrencies] = useState<string[]>(FALLBACK_CURRENCIES);
  // Payment methods enabled in Settings (hotel policy); default = all.
  const [enabledMethods, setEnabledMethods] = useState<string[]>(ALL_PAYMENT_METHODS.map((m) => m.code));
  const [financials, setFinancials] = useState<BookingFinancialsFull | null>(null);
  const [services, setServices] = useState<ServicesSummary | null>(null);
  const [finLoading, setFinLoading] = useState(false);
  const [fxInfo, setFxInfo] = useState<Record<number, FxInfo>>({});
  /** Base -> booking currency rate (fetched once per modal open). The server
   *  converts every payment to the booking currency through this same leg,
   *  so the preview must mirror it exactly. */
  const [baseToBooking, setBaseToBooking] = useState<{ rate: number | null; stale: boolean; unknown: boolean; loading: boolean }>({ rate: null, stale: false, unknown: false, loading: false });
  const [staleConfirmed, setStaleConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ dueAfter: number; overpayment: number } | null>(null);
  const openedForRef = useRef(0);

  const makePart = useCallback((key: number, amount: string, currency: string): PaymentPart => ({
    key,
    currency,
    originalAmount: amount,
    // Never default to 1: the rate is unknown until the server answers,
    // unless the payment currency is the base currency.
    exchangeRate: currency === baseCurrency ? '1' : '',
    paymentMethod: 'CASH',
    // Default method is CASH — its container is derived, never picked.
    // When the currency has no cash container at all the id is 0 (not
    // the first container of another kind — cash must never land in a
    // bank container): the destination line says so and submit blocks.
    containerId: cashContainerFor(currency)?.container.id ?? 0,
    paymentDate: todayStr,
    reference: '',
    notes: '',
    proofPhotoPath: '',
    manualRate: false
  }), [cashContainerFor, todayStr, baseCurrency]);

  /**
   * Fetch both legs for one part: payment currency -> base (accounting)
   * and payment currency -> booking currency (preview). The booking
   * equivalent is computed exactly like the server does it: accounting
   * amount x (base -> booking) rate, so preview and server can never
   * disagree. A rate is never guessed as 1 for different currencies.
   */
  const fetchRate = useCallback(async (partKey: number, currency: string, bookingCur: string) => {
    if (currency === baseCurrency) {
      setFxInfo(prev => ({
        ...prev,
        [partKey]: {
          rateToBase: 1, rateToBooking: bookingCur === baseCurrency ? 1 : null,
          source: '—', fetchedAt: null, stale: false, staleHours: null, unknown: false, loading: false
        }
      }));
      setParts(prev => prev.map(p => (p.key === partKey ? { ...p, exchangeRate: '1', manualRate: false } : p)));
      return;
    }
    setFxInfo(prev => ({ ...prev, [partKey]: { ...(prev[partKey] || { rateToBase: null, rateToBooking: null, source: '', fetchedAt: null, stale: false, staleHours: null, unknown: false }), loading: true } }));
    try {
      const [toBase, toBooking] = await Promise.all([
        apiFetch<{ rate: number | null; source: string; fetchedAt: string | null; stale: boolean; staleHours: number | null; unknown: boolean }>(
          `/api/fx/rates?from=${encodeURIComponent(currency)}&to=${encodeURIComponent(baseCurrency)}`
        ),
        currency === bookingCur
          ? Promise.resolve({ rate: 1, source: '—', fetchedAt: null, stale: false, staleHours: null, unknown: false })
          : apiFetch<{ rate: number | null; source: string; fetchedAt: string | null; stale: boolean; staleHours: number | null; unknown: boolean }>(
              `/api/fx/rates?from=${encodeURIComponent(currency)}&to=${encodeURIComponent(bookingCur)}`
            )
      ]);
      setFxInfo(prev => ({
        ...prev,
        [partKey]: {
          rateToBase: toBase.rate, rateToBooking: toBooking.rate,
          source: toBase.source || '', fetchedAt: toBase.fetchedAt,
          stale: Boolean(toBase.stale || toBooking.stale), staleHours: toBase.staleHours ?? toBooking.staleHours ?? null,
          unknown: Boolean(toBase.unknown || toBooking.unknown), loading: false
        }
      }));
      // Auto-fill the accounting rate from the server (only when the user
      // has not typed one by hand).
      if (toBase.rate !== null && toBase.rate !== undefined) {
        setParts(prev => prev.map(p => (p.key === partKey && !p.manualRate ? { ...p, exchangeRate: String(toBase.rate) } : p)));
      }
    } catch {
      setFxInfo(prev => ({ ...prev, [partKey]: { rateToBase: null, rateToBooking: null, source: '', fetchedAt: null, stale: false, staleHours: null, unknown: true, loading: false } }));
    }
  }, [baseCurrency]);

  // On open: reset state, fetch server-computed financials + active currencies.
  useEffect(() => {
    if (!open) return;
    const token = ++openedForRef.current;
    setError('');
    setResult(null);
    setStaleConfirmed(false);
    setFinancials(null);
    setServices(null);
    setFxInfo({});
    setParts([makePart(1, defaultAmount !== undefined ? String(defaultAmount) : (balanceDue > 0 ? String(balanceDue) : ''), baseCurrency)]);
    setBaseToBooking({ rate: null, stale: false, unknown: false, loading: false });
    setFinLoading(true);
    apiFetch<{ financials: BookingFinancialsFull; services: ServicesSummary }>(`/api/reservations/bookings/${bookingId}/financials`)
      .then(res => {
        if (openedForRef.current !== token) return;
        setFinancials(res.financials);
        setServices(res.services || null);
        const finCur = res.financials.currency || res.financials.baseCurrency || baseCurrency;
        // Base -> booking rate (the leg the server uses to value every
        // payment against the due). Fetched once per modal open.
        if (finCur === baseCurrency) {
          setBaseToBooking({ rate: 1, stale: false, unknown: false, loading: false });
        } else {
          setBaseToBooking(prev => ({ ...prev, loading: true }));
          apiFetch<{ rate: number | null; stale: boolean; unknown: boolean }>(`/api/fx/rates?from=${encodeURIComponent(baseCurrency)}&to=${encodeURIComponent(finCur)}`)
            .then(r => { if (openedForRef.current === token) setBaseToBooking({ rate: r.rate, stale: Boolean(r.stale), unknown: Boolean(r.unknown), loading: false }); })
            .catch(() => { if (openedForRef.current === token) setBaseToBooking({ rate: null, stale: false, unknown: true, loading: false }); });
        }
        // The default part amount is a BOOKING-currency amount, so the
        // default part currency must be the booking currency — never the
        // base currency with the booking amount pasted into it (that was
        // the screenshot bug: 6048 USD due prefilled as "6048 EGP").
        // When defaultAmount is set (e.g. today's collection due), keep
        // it: the receptionist pays exactly that day's amount, and the
        // full balance due stays visible only as context.
        setParts(prev => prev.map((p, i) => {
          if (i !== 0) return p;
          if (defaultAmount !== undefined) {
            return { ...p, currency: finCur, exchangeRate: finCur === baseCurrency ? '1' : p.exchangeRate };
          }
          const untouched = p.originalAmount === '' || p.originalAmount === String(balanceDue);
          if (!untouched) return p;
          return {
            ...p,
            currency: finCur,
            // Prefill with the GUEST's remaining (guestDue) — never the
            // official balanceDue: the difference is exactly the pending
            // money already collected from this guest.
            originalAmount: guestDueOf(res.financials) > 0 ? String(guestDueOf(res.financials)) : '',
            exchangeRate: finCur === baseCurrency ? '1' : ''
          };
        }));
        // Fetch the rates for the (now booking-currency) default part.
        const first = 1;
        if (finCur !== baseCurrency) void fetchRate(first, finCur, finCur);
      })
      .catch(() => { /* keep the balanceDue prop as fallback */ })
      .finally(() => { if (openedForRef.current === token) setFinLoading(false); });
    apiFetch<{ paymentMethods?: string[] }>('/api/settings')
      .then((d) => { if (openedForRef.current === token && Array.isArray(d.paymentMethods) && d.paymentMethods.length > 0) setEnabledMethods(d.paymentMethods); })
      .catch(() => { /* keep all methods */ });
    apiFetch<{ baseCurrency: string; rates: Array<{ from: string }> }>('/api/fx/rates/all')
      .then(res => {
        if (openedForRef.current !== token) return;
        const list = [res.baseCurrency, ...(res.rates || []).map(r => r.from)].filter(Boolean);
        if (list.length > 0) setCurrencies([...new Set(list)]);
      })
      .catch(() => { /* keep fallback currency list */ });
  }, [open, bookingId, balanceDue, defaultAmount, baseCurrency, makePart, fetchRate]);

  if (!open) return null;

  // The cap for this payment: what the GUEST still owes (pending already
  // counts as collected). Callers pass guestDue as the `balanceDue` prop,
  // and the fetched financials carry the server's guestDue when present.
  const effectiveDue = financials ? guestDueOf(financials) : balanceDue;
  const finCur = financials?.currency || financials?.baseCurrency || baseCurrency;

  const addPart = () => {
    const key = Date.now();
    setParts(prev => [...prev, makePart(key, '', finCur)]);
    if (finCur !== baseCurrency) void fetchRate(key, finCur, finCur);
  };

  const removePart = (key: number) => {
    setParts(prev => (prev.length > 1 ? prev.filter(p => p.key !== key) : prev));
    setFxInfo(prev => { const next = { ...prev }; delete next[key]; return next; });
  };

  const updatePart = (key: number, field: keyof PaymentPart, value: string | number | boolean) => {
    if (field === 'currency') {
      const cur = String(value);
      setParts(prev => prev.map(p => {
        if (p.key !== key) return p;
        const next = { ...p, currency: cur, exchangeRate: cur === baseCurrency ? '1' : '', manualRate: false };
        // Cash re-derives with the new currency; a non-cash method
        // keeps its container when it is still valid in the currency.
        if (p.paymentMethod === 'CASH') {
          next.containerId = cashContainerFor(cur)?.container.id ?? 0;
        } else {
          const valid = containersForCurrency(containers, cur).some(c => c.id === p.containerId);
          if (!valid) next.containerId = firstContainerFor(cur);
        }
        return next;
      }));
      void fetchRate(key, cur, finCur);
      return;
    }
    if (field === 'exchangeRate') {
      setParts(prev => prev.map(p => (p.key === key ? { ...p, exchangeRate: String(value), manualRate: true } : p)));
      return;
    }
    setParts(prev => prev.map(p => (p.key === key ? { ...p, [field]: value } : p)));
  };

  /** The MethodButtons value for a part: method + the kind of its
   *  chosen container (what tells InstaPay apart from Vodafone Cash). */
  const partChoice = useCallback((p: PaymentPart): MethodChoice => {
    const c = containers.find((x) => x.id === p.containerId);
    return { method: p.paymentMethod as MethodChoice['method'], containerKind: c?.kind ?? null };
  }, [containers]);

  /** Pick an app button for a part: set the method and pre-select the
   *  first container of that app's kind in the part's currency. Cash
   *  is derived, never picked — tapping نقدي resolves its container
   *  from (currency + context box). */
  const pickMethodForPart = useCallback((key: number, choice: MethodChoice) => {
    setParts((prev) => prev.map((p) => {
      if (p.key !== key) return p;
      const next: PaymentPart = { ...p, paymentMethod: choice.method };
      if (choice.method === 'CASH') {
        next.containerId = cashContainerFor(p.currency)?.container.id ?? 0;
        return next;
      }
      const sameCurrency = containersForCurrency(containers, p.currency);
      const kindMatch = choice.containerKind ? sameCurrency.find((c) => c.kind === choice.containerKind) : undefined;
      if (kindMatch) next.containerId = kindMatch.id;
      else if (!sameCurrency.some((c) => c.id === p.containerId)) next.containerId = firstContainerFor(p.currency);
      return next;
    }));
  }, [containers, firstContainerFor, cashContainerFor]);

  /** D6 needs for a part (reference / proof photo). */
  const partNeedsProof = useCallback((p: PaymentPart) => {
    const c = containers.find((x) => x.id === p.containerId);
    return needsProof(p.paymentMethod, c?.kind ?? null);
  }, [containers]);

  /** App buttons the hotel's enabled-methods policy allows AND that
   *  actually exist for this part: a method shows only when the hotel
   *  has somewhere to put its money (an active container of the
   *  method's kind in the part's currency) — a method with no
   *  configured container is hidden, never invented. Cash is resolved
   *  by the context (currency + box); CORPORATE_AR needs no container
   *  (a receivable). GUEST_CREDIT never appears here (the caller
   *  never offers it). */
  const methodOptionsForPart = useCallback((p: PaymentPart) =>
    METHOD_OPTIONS
      .filter((o) => enabledMethods.includes(o.method))
      .filter((o) => methodAvailableForCurrency(o.method, o.containerKind, containers, p.currency, contextBoxCode))
      .map((o) => o.key),
    [enabledMethods, containers, contextBoxCode]);

  /** Accounting rate for a part (payment currency -> base). Never 1 for
   *  different currencies: unknown means "no number yet", not 1. */
  const partRateToBase = (p: PaymentPart): number | null => {
    if (p.currency === baseCurrency) return 1;
    const typed = parseFloat(p.exchangeRate);
    if (Number.isFinite(typed) && typed > 0) return typed;
    const fetched = fxInfo[p.key]?.rateToBase;
    if (typeof fetched === 'number' && fetched > 0) return fetched;
    return null;
  };

  /** Value of the part in the HOTEL BASE currency (accounting value). */
  const partAccountingAmount = (p: PaymentPart) => {
    const orig = parseFloat(p.originalAmount) || 0;
    const rate = partRateToBase(p);
    if (rate === null) return 0;
    return Math.round(orig * rate * 100) / 100;
  };

  /**
   * Value of the part in the BOOKING currency — the only number that may
   * ever be subtracted from the due. Mirrors the server exactly:
   * accounting amount x (base -> booking) rate, or the original amount
   * when the payment is already in the booking currency.
   */
  const partBookingAmount = (p: PaymentPart) => {
    const orig = parseFloat(p.originalAmount) || 0;
    if (p.currency === finCur) return Math.round(orig * 100) / 100;
    if (baseToBooking.rate === null || baseToBooking.rate === undefined) return 0;
    return Math.round(partAccountingAmount(p) * baseToBooking.rate * 100) / 100;
  };

  const totalPaying = parts.reduce((s, p) => s + partAccountingAmount(p), 0);
  const totalPayingBooking = parts.reduce((s, p) => s + partBookingAmount(p), 0);
  const remaining = Math.max(0, Math.round((effectiveDue - totalPayingBooking) * 100) / 100);
  const overpayment = Math.max(0, Math.round((totalPayingBooking - effectiveDue) * 100) / 100);
  /** Remaining expressed in the (single) payment part's own currency, for the preview line. */
  const remainingInPayCurrency =
    parts.length === 1 && totalPayingBooking > 0
      ? Math.round((remaining * (parseFloat(parts[0].originalAmount) || 0)) / totalPayingBooking * 100) / 100
      : null;

  // A part is stale/unknown when its currency differs from base and the
  // fetched rate is stale, unknown, or still missing after a failed fetch.
  const partFxProblem = (p: PaymentPart): FxInfo | null => {
    if (p.currency === baseCurrency) return null;
    const info = fxInfo[p.key];
    if (!info) return null;
    if (info.unknown || info.stale || info.rateToBase === null) return info;
    return null;
  };
  const anyFxProblem = parts.some(p => partFxProblem(p) !== null);
  const anyForeign = parts.some(p => p.currency !== baseCurrency);

  const handleSubmit = async () => {
    setError('');
    setResult(null);
    for (const p of parts) {
      if (!p.containerId) { setError(ar ? `لا توجد حاوية بعملة ${p.currency} — أنشئ حاوية بهذه العملة من صفحة الخزينة (النقدية) أولاً` : `No container in ${p.currency} — create one from the Cash page first`); return; }
      if (partAccountingAmount(p) <= 0) { setError(ar ? 'أدخل مبلغاً صحيحاً لكل جزء' : 'Enter valid amount for each part'); return; }
      // D6: electronic methods are refused by the server without a
      // transaction reference + proof photo — block here with the same
      // Arabic message instead of letting the submit fail.
      const need = partNeedsProof(p);
      if (need.reference && !p.reference.trim()) { setError(ar ? 'رقم المرجع إجباري للمدفوعات الإلكترونية (تحويل بنكي / إنستاباي / محفظة / فوري) — بدونه يرفض الخادم الدفعة' : 'Reference is mandatory for electronic payments — the server refuses the payment without it'); return; }
      if (need.photo && !p.proofPhotoPath.trim()) { setError(ar ? 'صورة إثبات التحويل إجبارية — الصق لقطة واتساب (Ctrl+V) في خانة الصورة' : 'Transfer proof photo is mandatory — paste the WhatsApp screenshot (Ctrl+V)'); return; }
      if (p.currency !== baseCurrency && !p.manualRate) {
        const info = fxInfo[p.key];
        if (info?.unknown || info?.rateToBase === null || info?.rateToBase === undefined) {
          setError(ar ? `لا يوجد سعر صرف معروف لـ ${p.currency} — أدخل السعر يدوياً (إن كان لديك الصلاحية) أو اختر عملة أخرى` : `No known exchange rate for ${p.currency}`);
          return;
        }
      }
      if (p.currency !== finCur && (baseToBooking.rate === null || baseToBooking.rate === undefined)) {
        setError(ar ? `تعذّر حساب قيمة الدفعة بعملة الحجز (${finCur}) — تحقق من الاتصال قبل الإرسال` : `Could not value the payment in the booking currency (${finCur})`);
        return;
      }
    }
    if (anyFxProblem && !staleConfirmed) {
      setError(ar ? 'سعر الصرف قديم أو غير معروف لأحد الأجزاء — أكّد المربع أدناه قبل الإرسال' : 'A rate is stale or unknown — tick the confirmation checkbox below first');
      return;
    }
    setSubmitting(true);
    try {
      // One call for the whole split, one idempotency key (apiFetch idempotent:true).
      // NOTE: exchangeRate is sent ONLY when the user typed it by hand and has
      // the override permission — the server treats any supplied rate as a
      // manual override (403 without the permission) and otherwise resolves
      // the rate itself from its stored/live rates.
      const res = await apiFetch<{ payments: unknown[]; totalAccounting: number; dueAfter: number; overpayment: number; queuedOffline?: boolean }>('/api/payments/split', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          bookingId,
          stayId,
          guestId,
          staleRateConfirmed: anyFxProblem ? true : undefined,
          parts: parts.map(p => {
            const ctxBoxId = contextBoxIdForContainer(p.containerId);
            return {
              currency: p.currency,
              originalAmount: parseFloat(p.originalAmount) || 0,
              ...(p.currency !== baseCurrency && p.manualRate && canOverrideFx ? { exchangeRate: parseFloat(p.exchangeRate) || 1 } : {}),
              paymentMethod: p.paymentMethod,
              containerId: p.containerId,
              // Booking → front-desk box (migration 023); omitted when
              // the container is not linked to the context box (server
              // falls back to the container's primary box).
              ...(ctxBoxId !== undefined ? { cashBoxId: ctxBoxId } : {}),
              paymentDate: p.paymentDate,
              reference: p.reference,
              notes: p.notes,
              ...(p.proofPhotoPath ? { proofPhotoPath: p.proofPhotoPath } : {})
            };
          })
        })
      });
      if (isQueuedOffline(res)) {
        window.alert(ar
          ? 'غير متصل — الدفعة اتحفظت على الجهاز ده وهتتزامن تلقائيًا أول ما الاتصال يرجع. لسه ما اتسجلتش على الخادم، ومش هتتكرر عند المزامنة.'
          : 'Offline — payment saved on this device and will sync automatically, exactly once.');
        onClose();
        return;
      }
      setResult({ dueAfter: res.dueAfter ?? 0, overpayment: res.overpayment ?? 0 });
      onSuccess();
      onClose();
    } catch (e: unknown) {
      // Surface the server's Arabic message verbatim.
      setError(errMessage(e));
    } finally {
      setSubmitting(false);
    }
  };

  const finRow = (label: string, value: number, opts?: { bold?: boolean; color?: string; suffix?: string }) => (
    <div className="flex items-center justify-between py-1">
      <span className="text-slate-500">{label}</span>
      <span className={`font-bold ${opts?.bold ? 'text-sm' : ''} ${opts?.color || 'text-slate-800 dark:text-slate-100'}`}>
        {fmtMoney(value, finCur)}{opts?.suffix ? ` ${opts.suffix}` : ''}
      </span>
    </div>
  );

  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-3xl max-h-[90dvh] flex flex-col shadow-2xl">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-xl bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300">
              <Banknote className="w-5 h-5" />
            </div>
            <div>
              <h3 className="font-bold text-base text-slate-900 dark:text-white">
                {ar ? 'تسجيل دفعة متعددة العملات' : 'Multi-Currency Split Payment'}
              </h3>
              <p className="text-xs text-slate-500">{bookingNumber} • {ar ? 'المستحق:' : 'Balance Due:'} <strong>{fmtMoney(effectiveDue, finCur)}</strong></p>
            </div>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-5 h-5" /></button>
        </div>

        {/* Body */}
        <div className="p-5 overflow-y-auto space-y-3 flex-1">
          {error && <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 text-xs font-semibold">{error}</div>}

          {/* Server-computed breakdown */}
          <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/40 text-xs">
            <div className="font-bold text-slate-700 dark:text-slate-200 mb-1 flex items-center gap-2">
              {ar ? 'تفصيل الحساب (من الخادم)' : 'Account Breakdown (server-computed)'}
              {finLoading && <RefreshCw className="w-3.5 h-3.5 animate-spin text-slate-400" />}
            </div>
            {financials ? (
              <div className="divide-y divide-slate-100 dark:divide-slate-800">
                {finRow(ar ? 'إجمالي الحجز' : 'Booking gross total', financials.grossTotal)}
                {finRow(ar ? 'الخدمات' : 'Services', financials.servicesTotal)}
                {(financials.halfDayTotal || 0) > 0 && finRow(ar ? 'نصف اليوم' : 'Half-day', financials.halfDayTotal)}
                {(financials.discountAmount || 0) > 0 && finRow(ar ? 'الخصم' : 'Discount', -(financials.discountAmount), { color: 'text-emerald-600' })}
                {finRow(ar ? 'الإجمالي المستحق' : 'Total amount due', financials.totalAmount, { bold: true })}
                {finRow(ar ? 'المدفوع المعتمد' : 'Approved collected', financials.approvedCollected, { color: 'text-emerald-600' })}
                {(financials.pendingApprovalAmount || 0) > 0 && (
                  <div className="flex items-center justify-between py-1">
                    <span className="text-amber-600 dark:text-amber-400 font-semibold">{ar ? 'معلّق — تم التحصيل، بانتظار التأكيد' : 'Pending — collected, awaiting confirmation'}</span>
                    <span className="font-bold text-amber-600 dark:text-amber-400">{fmtMoney(financials.pendingApprovalAmount, finCur)}</span>
                  </div>
                )}
                {(financials.approvedAwaitingGateway || 0) > 0 && finRow(ar ? 'معتمد بانتظار البوابة' : 'Approved awaiting gateway', financials.approvedAwaitingGateway, { color: 'text-amber-600' })}
                {finRow(ar ? 'المتبقي على النزيل' : 'Guest balance due', guestDueOf(financials), { bold: true, color: guestDueOf(financials) > 0 ? 'text-rose-600' : 'text-emerald-600' })}
                {financials.balanceDue > guestDueOf(financials) + 0.01 && (
                  <div className="flex items-center justify-between py-1 text-[11px]">
                    <span className="text-slate-400">{ar ? 'المستحق الرسمي (معتمد فقط — للمحاسبة)' : 'Official due (approved only — accounting)'}</span>
                    <span className="font-semibold text-slate-500">{fmtMoney(financials.balanceDue, finCur)}</span>
                  </div>
                )}
                {financials.legacyFxUnknown && (
                  <div className="pt-1 text-[11px] font-semibold text-amber-700 dark:text-amber-300">
                    {ar ? 'تنبيه: توجد دفعة قديمة بعملة مختلفة بلا سعر صرف مخزّن — لم تُحتسب ضمن المدفوع أعلاه، حدّث الأسعار أولاً.' : 'Warning: an old payment in another currency has no stored FX rate — it is not counted in the paid figure above; update rates first.'}
                  </div>
                )}
                {(financials.overpayment || 0) > 0 && finRow(ar ? 'الزيادة المدفوعة — تتحول لرصيد الضيف عند اعتماد الدفعة' : 'Overpayment — becomes guest credit on approval', financials.overpayment, { color: 'text-amber-600' })}
                {services && services.items.filter(i => i.count > 0).length > 0 && (
                  <div className="pt-1 text-[11px] text-slate-500">
                    {services.items.filter(i => i.count > 0).map(i => `${ar ? i.labelAr : i.labelEn} ${i.count}`).join(' • ')}
                  </div>
                )}
              </div>
            ) : (
              <div className="text-slate-500">
                {finLoading
                  ? (ar ? 'جاري تحميل تفصيل الحساب...' : 'Loading breakdown...')
                  : (ar ? `تعذّر تحميل التفصيل — يُعرض المستحق الممرَّر: ${fmtMoney(balanceDue, baseCurrency)}` : `Breakdown unavailable — showing passed balance: ${fmtMoney(balanceDue, baseCurrency)}`)}
              </div>
            )}
          </div>

          {parts.map((p, idx) => {
            const acctAmt = partAccountingAmount(p);
            const info = fxInfo[p.key];
            const problem = partFxProblem(p);
            const rateReadOnly = p.currency === baseCurrency || !canOverrideFx;
            // Cash destination, derived (currency + context box) — null
            // when the method is not cash or no cash container exists.
            const cashRes = p.paymentMethod === 'CASH' ? cashContainerFor(p.currency) : null;
            return (
              <div key={p.key} className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/40 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-slate-700 dark:text-slate-300">
                    {ar ? `جزء الدفع #${idx + 1}` : `Payment Part #${idx + 1}`}
                  </span>
                  <div className="flex items-center gap-3">
                    <span className="text-xs font-semibold text-emerald-600 dark:text-emerald-400">
                      ≈ {fmtMoney(partBookingAmount(p), finCur)} {ar ? 'بعملة الحجز' : 'in booking currency'}
                    </span>
                    <span className="text-xs font-semibold text-blue-600 dark:text-blue-400">
                      {ar ? 'القيمة المحاسبية:' : 'Accounting:'} {fmtMoney(acctAmt, baseCurrency)}
                    </span>
                    {parts.length > 1 && (
                      <button onClick={() => removePart(p.key)} className="text-rose-500 hover:text-rose-700 cursor-pointer">
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'العملة' : 'Currency'}</label>
                    <select value={p.currency} onChange={e => updatePart(p.key, 'currency', e.target.value)} className="input py-1.5 text-xs">
                      {currencies.map(c => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'المبلغ الأصلي' : 'Original Amount'}</label>
                    <input type="number" step="0.01" value={p.originalAmount} onChange={e => updatePart(p.key, 'originalAmount', e.target.value)} className="input py-1.5 text-xs" placeholder="0.00" />
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'سعر الصرف' : 'Exchange Rate'}</label>
                    <input
                      type="number" step="0.0001" value={p.exchangeRate}
                      disabled={rateReadOnly}
                      onChange={e => updatePart(p.key, 'exchangeRate', e.target.value)}
                      className="input py-1.5 text-xs disabled:opacity-60"
                      title={rateReadOnly ? (ar ? 'يُملأ تلقائياً من النظام' : 'Auto-filled by the system') : undefined}
                    />
                    {p.currency !== baseCurrency && !canOverrideFx && (
                      <div className="text-[10px] text-slate-400 mt-0.5">{ar ? 'يُملأ تلقائياً — التعديل اليدوي يتطلب صلاحية' : 'Auto-filled — manual edit needs permission'}</div>
                    )}
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'تاريخ الدفع' : 'Payment Date'}</label>
                    <input type="date" value={p.paymentDate} onChange={e => updatePart(p.key, 'paymentDate', e.target.value)} className="input py-1.5 text-xs" />
                  </div>
                </div>

                {/* FX source / stale / unknown */}
                {p.currency !== baseCurrency && (
                  <div className="text-[11px] space-y-1">
                    {info?.loading && <div className="text-slate-500 flex items-center gap-1"><RefreshCw className="w-3 h-3 animate-spin" /> {ar ? 'جاري جلب سعر الصرف...' : 'Fetching exchange rate...'}</div>}
                    {info && !info.loading && info.rateToBase !== null && (
                      <div className="text-slate-500">
                        {ar ? `المصدر: ${info.source || '—'} • آخر تحديث: ${info.fetchedAt ? info.fetchedAt.slice(0, 19).replace('T', ' ') : '—'} • السعر: 1 ${p.currency} = ${info.rateToBase} ${baseCurrency}` : `Source: ${info.source || '—'} • Fetched: ${info.fetchedAt || '—'} • Rate: 1 ${p.currency} = ${info.rateToBase} ${baseCurrency}`}
                      </div>
                    )}
                    {info && !info.loading && info.rateToBooking !== null && p.currency !== finCur && (
                      <div className="text-slate-500">
                        {ar ? `ما يعادلها بعملة الحجز: 1 ${p.currency} = ${info.rateToBooking} ${finCur}` : `In booking currency: 1 ${p.currency} = ${info.rateToBooking} ${finCur}`}
                      </div>
                    )}
                    {problem && problem.unknown && (
                      <div className="flex items-start gap-1.5 p-2 rounded-lg bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 font-semibold">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{ar ? 'لا يوجد سعر صرف معروف لهذه العملة' : 'No known exchange rate for this currency'}</span>
                      </div>
                    )}
                    {problem && !problem.unknown && problem.stale && (
                      <div className="flex items-start gap-1.5 p-2 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 font-semibold">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{ar ? `سعر الصرف قديم منذ ${problem.staleHours ?? '?'} ساعة — تحقق قبل الدفع` : `Exchange rate is stale (${problem.staleHours ?? '?'}h old) — verify before paying`}</span>
                      </div>
                    )}
                    {problem && !problem.unknown && !problem.stale && problem.rateToBase === null && (
                      <div className="flex items-start gap-1.5 p-2 rounded-lg bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 font-semibold">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{ar ? 'تعذّر جلب سعر الصرف لهذه العملة' : 'Could not fetch the exchange rate'}</span>
                      </div>
                    )}
                  </div>
                )}

                {/* D6 — big app-coloured method buttons (the cashier
                    taps what he sees on the guest's screen); InstaPay
                    / Vodafone Cash / Fawry are separate taps, all
                    method WALLET, told apart by container kind. */}
                <div>
                  <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'طريقة الدفع' : 'Method'}</label>
                  <MethodButtons value={partChoice(p)} onPick={(c) => pickMethodForPart(p.key, c)} ar={ar} options={methodOptionsForPart(p)} />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  {p.paymentMethod === 'CASH' ? (
                    // Cash never asks for a container (or a wallet): the
                    // container is derived from (currency + context
                    // box) and the destination is shown read-only.
                    // When the container is linked to the context box
                    // the context name is shown («الإقامة»); when it
                    // falls back to the container's primary box (e.g.
                    // USD cash lives only in CB-MAIN) the real box
                    // name is shown instead — never a wrong box.
                    <div>
                      <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'وجهة النقدي' : 'Cash destination'}</label>
                      {cashRes ? (
                        <div data-testid="cash-destination" className="py-1.5 text-xs font-bold text-emerald-700 dark:text-emerald-300">
                          {ar ? 'يُسجَّل في: ' : 'Recorded in: '}
                          {ar ? cashRes.container.name_ar : cashRes.container.name_en}
                          {' — '}
                          {cashRes.linkedToContextBox
                            ? (ar ? CASH_CONTEXTS[context].labelAr : CASH_CONTEXTS[context].labelEn)
                            : (cashRes.box?.box_name_ar || cashRes.box?.box_code || '')}
                        </div>
                      ) : (
                        <div className="text-[11px] font-semibold text-amber-600 dark:text-amber-400 py-1.5">
                          {ar ? `لا توجد حاوية نقدية بعملة ${p.currency} — أنشئ واحدة من صفحة الخزينة أولاً` : `No cash container in ${p.currency} — create one from the Cash page first`}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div>
                      <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'الحاوية المرتبطة بالطريقة' : 'Linked container'}</label>
                      <select data-testid="container-picker" value={p.containerId} onChange={e => updatePart(p.key, 'containerId', Number(e.target.value))} className="input py-1.5 text-xs">
                        {containersForCurrency(containers, p.currency).length === 0 && (
                          <option value={0}>{ar ? `لا توجد حاوية بعملة ${p.currency}` : `No container in ${p.currency}`}</option>
                        )}
                        {containersForCurrency(containers, p.currency).filter(c => p.paymentMethod === 'BANK_TRANSFER' ? ['BANK','INSTAPAY'].includes(c.kind) : p.paymentMethod === 'WALLET' ? ['WALLET','FAWRY'].includes(c.kind) : p.paymentMethod === 'CARD' ? ['BANK','OTHER'].includes(c.kind) : true).map(c => (
                          <option key={c.id} value={c.id}>{containerLabel(c, ar)}</option>
                        ))}
                      </select>
                      {containersForCurrency(containers, p.currency).length === 0 && (
                        <div className="text-[10px] text-amber-600 dark:text-amber-400 mt-0.5">{ar ? 'أنشئ حاوية بهذه العملة من صفحة الخزينة (النقدية) أولاً — الدفع بهذه العملة يحتاج حاوية بنفس العملة.' : 'Create a container in this currency from the Cash page first — paying in this currency needs a same-currency container.'}</div>
                      )}
                    </div>
                  )}
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">
                      {ar ? 'مرجع العملية' : 'Reference'}{partNeedsProof(p).reference ? ' *' : ''}
                    </label>
                    <input type="text" value={p.reference} onChange={e => updatePart(p.key, 'reference', e.target.value)} className="input py-1.5 text-xs" placeholder={ar ? 'رقم العملية / الإيصال' : 'Transaction / receipt number'} />
                    {partNeedsProof(p).reference && !p.reference.trim() && (
                      <div className="text-[10px] text-rose-600 mt-0.5 font-semibold">{ar ? 'المرجع إجباري لهذه الطريقة — بدونه يرفض الخادم الدفعة' : 'Reference is mandatory for this method'}</div>
                    )}
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">{ar ? 'ملاحظات' : 'Notes'}</label>
                    <input type="text" value={p.notes} onChange={e => updatePart(p.key, 'notes', e.target.value)} className="input py-1.5 text-xs" placeholder={ar ? 'ملاحظة...' : 'Note...'} />
                  </div>
                </div>

                {/* D6 — proof photo for electronic methods; cash needs
                    neither (the count is the proof). */}
                {p.paymentMethod === 'CASH' && (
                  <div className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                    {ar ? 'النقدي لا يحتاج صورة — العدّ هو الإثبات.' : 'Cash needs no photo — the count is the proof.'}
                  </div>
                )}
                {partNeedsProof(p).photo && (
                  <ProofCapture ar={ar} value={p.proofPhotoPath} onChange={(path) => updatePart(p.key, 'proofPhotoPath', path)} />
                )}
              </div>
            );
          })}

          <button onClick={addPart} className="btn-secondary text-xs flex items-center gap-1.5">
            <Plus className="w-4 h-4" /> {ar ? 'إضافة جزء دفع آخر (عملة / طريقة أخرى)' : 'Add Another Payment Part'}
          </button>

          {anyFxProblem && (
            <label className="flex items-start gap-2 p-3 rounded-xl bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 text-xs font-semibold text-amber-800 dark:text-amber-200 cursor-pointer">
              <input type="checkbox" checked={staleConfirmed} onChange={e => setStaleConfirmed(e.target.checked)} className="mt-0.5" />
              <span>{ar ? 'أؤكد استخدام سعر الصرف القديم / غير المعروف على مسؤوليتي، بعد التحقق منه' : 'I confirm using the stale / unknown exchange rate on my responsibility, after verifying it'}</span>
            </label>
          )}
          {result && (
            <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 text-xs font-semibold">
              {ar ? `تم الإرسال — المتبقي بعد الدفع: ${fmtMoney(result.dueAfter, finCur)}` : `Submitted — due after: ${fmtMoney(result.dueAfter, finCur)}`}
            </div>
          )}
        </div>

        {/* Summary Footer */}
        <div className="px-5 py-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/50 space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center text-xs">
            <div className="p-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
              <div className="text-slate-500 text-[11px]">{ar ? 'المستحق' : 'Balance Due'}</div>
              <div className="font-bold text-slate-900 dark:text-white">{fmtMoney(effectiveDue, finCur)}</div>
            </div>
            <div className="p-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
              <div className="text-slate-500 text-[11px]">{ar ? 'إجمالي المدفوع الآن' : 'Paying Now'}</div>
              <div className="font-bold text-emerald-600">{fmtMoney(totalPayingBooking, finCur)}</div>
              <div className="text-[10px] text-slate-400">({fmtMoney(totalPaying, baseCurrency)} {ar ? 'محاسبياً' : 'accounting'})</div>
            </div>
            <div className="p-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
              <div className="text-slate-500 text-[11px]">{ar ? 'المتبقي بعد السداد' : 'Remaining'}</div>
              <div className={`font-bold ${remaining > 0 ? 'text-rose-600' : 'text-emerald-600'}`}>{fmtMoney(remaining, finCur)}</div>
              <div className="text-[10px] text-slate-400">
                {remainingInPayCurrency !== null && parts.length === 1
                  ? `≈ ${fmtMoney(remainingInPayCurrency, parts[0].currency)}`
                  : `≈ ${fmtMoney(remaining > 0 && baseToBooking.rate ? Math.round((remaining / baseToBooking.rate) * 100) / 100 : 0, baseCurrency)}`}
              </div>
            </div>
            <div className="p-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
              <div className="text-slate-500 text-[11px]">{ar ? 'الزيادة / الرصيد الدائن' : 'Overpayment'}</div>
              <div className={`font-bold ${overpayment > 0 ? 'text-amber-600' : 'text-slate-400'}`}>{fmtMoney(overpayment, finCur)}</div>
              {overpayment > 0 && (
                <div className="text-[10px] text-amber-600 font-bold">{ar ? 'ستتحول لرصيد الضيف عند اعتماد الدفعة' : 'Becomes guest credit on approval'}</div>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[11px] text-slate-500 min-w-0 flex-1">
              {ar ? 'تُرسل الدفعات إلى قائمة الموافقات المالية قبل الترحيل للخزينة' : 'Payments are submitted for financial approval before posting'}
            </span>
            <div className="flex items-center gap-2">
              <button onClick={onClose} className="btn-secondary text-xs">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={handleSubmit} disabled={submitting || totalPaying <= 0} className="btn-primary text-xs flex items-center gap-1.5">
                <CreditCard className="w-4 h-4" />
                {submitting ? (ar ? 'جاري الإرسال...' : 'Submitting...') : (ar ? 'إرسال للموافقة' : 'Submit for Approval')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
