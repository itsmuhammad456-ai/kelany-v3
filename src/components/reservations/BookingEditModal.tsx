import React, { useEffect, useMemo, useState } from 'react';
import { X, Plus, Trash2, AlertTriangle, CheckCircle2, BedDouble, ChevronDown } from 'lucide-react';
import type { Lang, UserSession } from '../../types';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import { rateDiff, stayBaseRate, type PendingRateRequest } from './BookingCard';
import type { BookingFinancialsFull, ServicesSummary } from './MultiCurrencyPaymentModal';
import { errMessage } from '../../lib/errors';

const CURRENCIES = ['EGP', 'USD', 'EUR', 'SAR', 'AED', 'GBP'];

export type HalfDayMode = 'NONE' | 'BEFORE' | 'AFTER' | 'BOTH';
type HalfDayPerStay = 'none' | 'before' | 'after' | 'both';

interface RoomOption {
  id: number;
  room_number: string;
  room_type_id: number;
  room_type_name_ar: string;
  room_type_name_en: string;
  base_rate: number;
  max_adults: number;
  max_children: number;
  building_name_ar: string;
  floor_name_ar: string;
}

interface StayDraft {
  key: number;
  id?: number;
  roomId: number;
  roomNumber: string;
  roomTypeName: string;
  checkInDate: string;
  checkOutDate: string;
  adults: number;
  children: number;
  nightlyRateOverride: string;
  ratePlanId: number | null;
  halfDay: HalfDayPerStay;
  notes: string;
  guestIds: number[];
  status: string;
  /** Frozen standard rate at booking time (042) / live catalogue fallback. */
  baseNightlyRate?: number | null;
  liveBaseRate?: number | null;
  /** Rate in force when the modal opened. */
  currentNightlyRate: number;
  pendingRateRequest?: PendingRateRequest | null;
  /** Explicit half-day TOTAL for the stay (reference model: half-day is
   * an independent adjustable line, default = half the nightly rate per
   * slot). Sent as halfDayAmountOverride; the server applies it. */
  halfDayOverride?: { before?: number; after?: number };
}

interface EditDetail {
  booking: {
    id: number;
    booking_number: string;
    status: string;
    currency: string;
    discount_type: string;
    discount_value: number;
    deposit_expected: number;
    tax_exempt: number;
    notes: string;
    half_day_mode?: string;
    /** Payment schedule (migration 034). */
    payment_schedule?: string;
    reminder_interval_days?: number;
    pay_later?: number;
    pay_later_note?: string;
    booking_source_id?: number | null;
    corporate_account_id?: number | null;
    booking_group_id?: number | null;
    rate_plan_id?: number | null;
    full_name: string;
    full_name_ar: string;
    phone: string;
    email?: string;
    id_number: string;
    nationality: string;
  };
  stays: Array<{
    id: number;
    room_id: number;
    room_number: string;
    room_type_name_ar: string;
    room_type_name_en?: string;
    check_in_date: string;
    check_out_date: string;
    nightly_rate: number;
    base_nightly_rate?: number | null;
    live_base_rate?: number | null;
    pendingRateRequest?: PendingRateRequest | null;
    pending_rate_request?: PendingRateRequest | null;
    total_room_amount: number;
    status: string;
    adults: number;
    children: number;
    half_day_before?: number | boolean;
    half_day_after?: number;
    half_day_amount?: number;
    rate_plan_id?: number | null;
    notes?: string;
    guests?: Array<{ id: number }>;
  }>;
  financials: BookingFinancialsFull;
}

interface EditPreview {
  currency: string;
  old: { totalAmount: number; balanceDue: number; grossTotal: number; discountAmount: number };
  new: {
    nights: number; roomsSubtotal: number; taxAmount: number; serviceChargeAmount: number; cityTaxAmount?: number;
    halfDayTotal: number; servicesTotal: number; grossTotal: number; discountAmount: number;
    totalAmount: number; netCollected: number; balanceDue: number; overpayment: number;
    depositExpected: number; depositExceedsTotal: boolean;
  };
  diff: number;
  stays: Array<{ stayId?: number; roomId: number; roomNumber: string; nights: number; nightlyRate: number; subtotal: number; halfDayAmount: number; total: number; baseNightlyRate?: number | null; requiresApproval?: boolean; approvalAmount?: number }>;
}

interface BookingEditModalProps {
  open: boolean;
  lang: Lang;
  baseCurrency: string;
  bookingId: number;
  bookingNumber: string;
  /** Current session — drives the rate-override notice (system admin
      applies immediately, everyone else requests approval) and the
      discount-field lock. Fetched from /api/auth/me when not passed. */
  user?: UserSession;
  ratePlans: Array<{ id: number; name_ar: string; name_en: string; meal_plan: string }>;
  bookingSources: Array<{ id: number; name_ar: string; name_en: string }>;
  corporateAccounts: Array<{ id: number; name: string }>;
  groups: Array<{ id: number; group_code: string; group_name: string }>;
  onClose: () => void;
  onSaved: () => void;
}

function halfDayToFlags(h: HalfDayPerStay): { before: boolean; after: boolean } {
  return { before: h === 'before' || h === 'both', after: h === 'after' || h === 'both' };
}
function flagsToHalfDay(before: unknown, after: unknown): HalfDayPerStay {
  const b = Boolean(before);
  const a = Boolean(after);
  return b && a ? 'both' : b ? 'before' : a ? 'after' : 'none';
}

/** One collapsible section (closed by default): secondary options stay
 * reachable but never crowd the receptionist's main flow. */
const Collapsible: React.FC<{ title: string; summary?: string; children: React.ReactNode }> = ({ title, summary, children }) => {
  const [open, setOpen] = useState(false);
  return (
    <div className="rounded-xl border border-slate-200 dark:border-slate-700">
      <button type="button" onClick={() => setOpen(o => !o)} className="w-full px-3 py-2.5 flex items-center justify-between gap-2 cursor-pointer text-xs">
        <span className="font-bold text-start">{title}{summary && <span className="block text-[11px] font-normal text-slate-500">{summary}</span>}</span>
        <ChevronDown className={`w-4 h-4 shrink-0 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && <div className="px-3 pb-3 pt-2 border-t border-slate-100 dark:border-slate-800 space-y-3">{children}</div>}
    </div>
  );
};

export const BookingEditModal: React.FC<BookingEditModalProps> = ({
  open, lang, baseCurrency, bookingId, bookingNumber, user, ratePlans, bookingSources, corporateAccounts, groups, onClose, onSaved
}) => {
  const ar = lang === 'ar';

  // Who is editing — passed by the caller, else /api/auth/me. Until it
  // resolves the modal shows the approval notice (safe default: the
  // server is the real gate; the UI only warns).
  const [meUser, setMeUser] = useState<UserSession | null>(null);
  useEffect(() => {
    if (!open || user) return;
    apiFetch<{ user: UserSession }>('/api/auth/me').then(d => setMeUser(d.user)).catch(() => {});
  }, [open, user]);
  const effectiveUser = user || meUser;
  const isSystemAdmin = effectiveUser?.roleCode === 'SYSTEM_ADMIN';
  const canDiscount = !effectiveUser || effectiveUser.permissions.includes('reservations.discount');

  const [loading, setLoading] = useState(false);
  const [detail, setDetail] = useState<EditDetail | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState<EditPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const [savedFinancials, setSavedFinancials] = useState<{ financials: BookingFinancialsFull; services?: ServicesSummary } | null>(null);
  /** Rate-override approval created by this save (§4.2): the old rate
      stays in force, so the modal stays open on this banner. */
  const [rateApprovalInfo, setRateApprovalInfo] = useState<{ numbers: string[]; message: string } | null>(null);

  // Guest / booking fields
  const [fullName, setFullName] = useState('');
  const [fullNameAr, setFullNameAr] = useState('');
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [nationality, setNationality] = useState('');
  const [idNumber, setIdNumber] = useState('');
  const [currency, setCurrency] = useState(baseCurrency);
  const [discountType, setDiscountType] = useState<'NONE' | 'PERCENT' | 'FIXED'>('NONE');
  const [discountValue, setDiscountValue] = useState('');
  const [depositExpected, setDepositExpected] = useState('');
  // Payment schedule + reminder rhythm + trusted pay-later (034).
  const [paymentSchedule, setPaymentSchedule] = useState<'FULL' | 'DEPOSIT_BALANCE' | 'PER_DAY'>('FULL');
  const [reminderIntervalDays, setReminderIntervalDays] = useState(1);
  const [payLater, setPayLater] = useState(false);
  const [payLaterNote, setPayLaterNote] = useState('');
  // Tax / service charge are OPT-IN per booking. Initial value comes
  // from the booking itself; if the hotel enabled tax_default_on the
  // box starts ticked instead (visible in totals + dirty-check against
  // the stored snapshot, never a silent save).
  const [applyTax, setApplyTax] = useState(false);
  const [bookingSourceId, setBookingSourceId] = useState<number | null>(null);
  const [corporateAccountId, setCorporateAccountId] = useState<number | null>(null);
  const [bookingGroupId, setBookingGroupId] = useState<number | null>(null);
  const [ratePlanId, setRatePlanId] = useState<number | null>(null);
  const [notes, setNotes] = useState('');
  const [halfDayMode, setHalfDayMode] = useState<HalfDayMode>('NONE');
  const [reason, setReason] = useState('');

  const [stays, setStays] = useState<StayDraft[]>([]);
  const [availByStay, setAvailByStay] = useState<Record<number, RoomOption[]>>({});
  const [availLoading, setAvailLoading] = useState<Record<number, boolean>>({});
  /** Typed "إجمالي الليالي" per stay (the two-way field). */
  const [stayTotalInput, setStayTotalInput] = useState<Record<number, string>>({});

  // Original snapshot (for "reason required when dates/room/price change").
  const [original, setOriginal] = useState<string>('');

  useEffect(() => {
    if (!open) return;
    setError('');
    setSavedFinancials(null);
    setRateApprovalInfo(null);
    setStayTotalInput({});
    setReason('');
    setDetail(null);
    setLoading(true);
    apiFetch<EditDetail>(`/api/reservations/bookings/${bookingId}`)
      .then(d => {
        setDetail(d);
        const b = d.booking;
        setFullName(b.full_name || '');
        setFullNameAr(b.full_name_ar || '');
        setPhone(b.phone || '');
        setEmail(b.email || '');
        setNationality(b.nationality || '');
        setIdNumber(b.id_number || '');
        setCurrency(b.currency || baseCurrency);
        setDiscountType((b.discount_type as typeof discountType) || 'NONE');
        setDiscountValue(b.discount_value ? String(b.discount_value) : '');
        setDepositExpected(b.deposit_expected ? String(b.deposit_expected) : '');
        setPaymentSchedule(b.payment_schedule === 'PER_DAY' || b.payment_schedule === 'DEPOSIT_BALANCE' ? b.payment_schedule : 'FULL');
        setReminderIntervalDays(Math.min(30, Math.max(1, Number(b.reminder_interval_days) || 1)));
        setPayLater(Number(b.pay_later || 0) === 1);
        setPayLaterNote(b.pay_later_note || '');
        setApplyTax(!Boolean(b.tax_exempt));
        apiFetch<{ taxPolicy?: { taxEnabled: boolean; serviceEnabled: boolean; taxDefaultOn?: boolean } }>('/api/settings')
          .then(s => { if (s.taxPolicy?.taxDefaultOn && (s.taxPolicy.taxEnabled || s.taxPolicy.serviceEnabled)) setApplyTax(true); })
          .catch(() => {});
        setBookingSourceId(b.booking_source_id ?? null);
        setCorporateAccountId(b.corporate_account_id ?? null);
        setBookingGroupId(b.booking_group_id ?? null);
        setRatePlanId(b.rate_plan_id ?? null);
        setNotes(b.notes || '');
        setHalfDayMode(((b.half_day_mode as HalfDayMode) || 'NONE'));
        const drafts: StayDraft[] = d.stays.map((s, i) => ({
          key: Date.now() + i,
          id: s.id,
          roomId: s.room_id,
          roomNumber: s.room_number,
          roomTypeName: ar ? s.room_type_name_ar : (s.room_type_name_en || s.room_type_name_ar),
          checkInDate: s.check_in_date,
          checkOutDate: s.check_out_date,
          adults: s.adults || 1,
          children: s.children || 0,
          nightlyRateOverride: '',
          ratePlanId: s.rate_plan_id ?? null,
          halfDay: flagsToHalfDay(s.half_day_before, s.half_day_after),
          notes: s.notes || '',
          guestIds: (s.guests || []).map(g => g.id),
          status: s.status,
          baseNightlyRate: s.base_nightly_rate ?? null,
          liveBaseRate: s.live_base_rate ?? null,
          currentNightlyRate: s.nightly_rate,
          pendingRateRequest: s.pendingRateRequest || s.pending_rate_request || null
        }));
        setStays(drafts);
        setOriginal(JSON.stringify({
          currency: b.currency, discountType: b.discount_type, discountValue: b.discount_value,
          depositExpected: b.deposit_expected, applyTax: !Boolean(b.tax_exempt),
          halfDayMode: b.half_day_mode,
          stays: drafts.map(s => ({ roomId: s.roomId, checkInDate: s.checkInDate, checkOutDate: s.checkOutDate, halfDay: s.halfDay }))
        }));
      })
      .catch((e: unknown) => setError(errMessage(e)))
      .finally(() => setLoading(false));
  }, [open, bookingId, baseCurrency, ar]);

  const fetchAvailability = async (stay: StayDraft) => {
    if (!stay.checkInDate || !stay.checkOutDate || stay.checkOutDate <= stay.checkInDate) return;
    setAvailLoading(prev => ({ ...prev, [stay.key]: true }));
    try {
      const res = await apiFetch<{ rooms: RoomOption[] }>(
        `/api/reservations/availability?checkInDate=${stay.checkInDate}&checkOutDate=${stay.checkOutDate}${stay.id ? `&excludeStayId=${stay.id}` : ''}`
      );
      setAvailByStay(prev => ({ ...prev, [stay.key]: res.rooms || [] }));
    } catch (e: unknown) {
      setError(errMessage(e));
    } finally {
      setAvailLoading(prev => ({ ...prev, [stay.key]: false }));
    }
  };

  // Load availability for each stay once its dates are known (after detail load).
  const staysLoadedRef = React.useRef('');
  useEffect(() => {
    if (!open || stays.length === 0) return;
    const token = stays.length + stays.map(s => s.checkInDate + s.checkOutDate).join('|');
    if (staysLoadedRef.current === token) return;
    staysLoadedRef.current = token;
    stays.forEach(s => { if (!availByStay[s.key]) void fetchAvailability(s); });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, stays]);

  const updateStay = (key: number, patch: Partial<StayDraft>) => {
    setStays(prev => prev.map(s => {
      if (s.key !== key) return s;
      const next = { ...s, ...patch };
      if (patch.roomId !== undefined) {
        const room = (availByStay[s.key] || []).find(r => r.id === patch.roomId);
        if (room) {
          next.roomNumber = room.room_number; next.roomTypeName = ar ? room.room_type_name_ar : room.room_type_name_en;
          // New room → its catalogue rate is the live base for comparison.
          next.liveBaseRate = room.base_rate;
        }
      }
      return next;
    }));
    // Re-fetch availability when dates changed.
    if (patch.checkInDate !== undefined || patch.checkOutDate !== undefined) {
      const stay = stays.find(s => s.key === key);
      if (stay) void fetchAvailability({ ...stay, ...patch });
    }
  };

  const applyHalfDayMode = (mode: HalfDayMode) => {
    setHalfDayMode(mode);
    const perStay: HalfDayPerStay = mode === 'NONE' ? 'none' : mode === 'BEFORE' ? 'before' : mode === 'AFTER' ? 'after' : 'both';
    setStays(prev => prev.map(s => ({ ...s, halfDay: perStay })));
  };

  const addStay = () => {
    const first = stays[0];
    setStays(prev => [...prev, {
      key: Date.now(), roomId: 0, roomNumber: '', roomTypeName: '',
      checkInDate: first?.checkInDate || '', checkOutDate: first?.checkOutDate || '',
      adults: 1, children: 0, nightlyRateOverride: '', ratePlanId: ratePlanId ?? null,
      halfDay: halfDayMode === 'NONE' ? 'none' : halfDayMode === 'BEFORE' ? 'before' : halfDayMode === 'AFTER' ? 'after' : 'both',
      notes: '', guestIds: [], status: 'CONFIRMED', currentNightlyRate: 0
    }]);
  };

  const removeStay = (key: number) => {
    const stay = stays.find(s => s.key === key);
    if (!stay) return;
    if (stays.length <= 1) { setError(ar ? 'يجب أن يبقى في الحجز إقامة واحدة على الأقل' : 'At least one stay must remain'); return; }
    if (stay.id && stay.status === 'CONFIRMED') {
      const ok = window.confirm(ar
        ? `سيتم إلغاء إقامة الغرفة #${stay.roomNumber} (لن تُحذف، بل تُلغى وتُسجَّل في السجل). متابعة؟`
        : `Stay in room #${stay.roomNumber} will be cancelled (not deleted). Continue?`);
      if (!ok) return;
    }
    setStays(prev => prev.filter(s => s.key !== key));
  };

  // ---- Nightly ↔ total (two-way) + half-day ----
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const stayNights = (s: StayDraft) =>
    Math.max(0, Math.round((new Date(s.checkOutDate).getTime() - new Date(s.checkInDate).getTime()) / 86400000));
  const previewStay = (s: StayDraft) =>
    preview?.stays.find(ps => (s.id !== undefined && ps.stayId === s.id) || ps.roomId === s.roomId);
  /** Nightly rate in force for the stay (server preview first, then the
   * typed override, then the rate the modal opened with). */
  const effectiveNightly = (s: StayDraft): number => {
    const pv = previewStay(s);
    if (pv) return pv.nightlyRate;
    if (s.nightlyRateOverride !== '') return Number(s.nightlyRateOverride) || 0;
    return s.currentNightlyRate;
  };
  const halfDaySlotsFor = (s: StayDraft) => (s.halfDay === 'both' ? 2 : s.halfDay === 'none' ? 0 : 1);
  const halfDayDefaultPerSlot = (s: StayDraft): number => {
    const slots = halfDaySlotsFor(s);
    if (slots === 0) return 0;
    const pv = previewStay(s);
    const total = pv?.halfDayAmount ?? detail?.stays.find(ds => ds.id === s.id)?.half_day_amount ?? round2(effectiveNightly(s) / 2) * slots;
    return round2(total / slots);
  };
  /** Explicit half-day TOTAL for the stay (sum of the enabled slots),
   * or undefined when untouched — the server then uses its default. */
  const halfDayOverrideTotal = (s: StayDraft): number | undefined => {
    if (!s.halfDayOverride) return undefined;
    const slots = halfDaySlotsFor(s);
    if (slots === 0) return undefined;
    const def = halfDayDefaultPerSlot(s);
    const before = s.halfDay === 'before' || s.halfDay === 'both' ? (s.halfDayOverride.before ?? def) : 0;
    const after = s.halfDay === 'after' || s.halfDay === 'both' ? (s.halfDayOverride.after ?? def) : 0;
    return round2(before + after);
  };
  const setStayNightly = (s: StayDraft, text: string) => {
    updateStay(s.key, { nightlyRateOverride: text });
    const v = Number(text);
    const n = stayNights(s);
    if (Number.isFinite(v) && v >= 0 && n > 0) setStayTotalInput(prev => ({ ...prev, [s.key]: String(round2(v * n)) }));
  };
  const setStayTotal = (s: StayDraft, text: string) => {
    setStayTotalInput(prev => ({ ...prev, [s.key]: text }));
    const total = Number(text);
    const n = stayNights(s);
    if (Number.isFinite(total) && total >= 0 && n > 0) updateStay(s.key, { nightlyRateOverride: String(round2(total / n)) });
  };
  const resetStayRate = (s: StayDraft) => {
    updateStay(s.key, { nightlyRateOverride: '' });
    setStayTotalInput(prev => { const next = { ...prev }; delete next[s.key]; return next; });
  };
  const setHalfDaySlot = (s: StayDraft, slot: 'before' | 'after', value: number) => {
    updateStay(s.key, { halfDayOverride: { ...(s.halfDayOverride || {}), [slot]: round2(Math.max(0, value)) } });
  };

  /** Body shared by the live preview and the save — same shape, same math. */
  const previewBody = () => ({
    currency,
    discountType,
    discountValue: discountValue === '' ? 0 : Number(discountValue),
    depositExpected: depositExpected === '' ? undefined : Number(depositExpected),
    taxExempt: !applyTax,
    ratePlanId,
    halfDayMode,
    stays: stays.map(s => {
      const flags = halfDayToFlags(s.halfDay);
      return {
        id: s.id,
        roomId: s.roomId,
        checkInDate: s.checkInDate,
        checkOutDate: s.checkOutDate,
        adults: s.adults,
        children: s.children,
        nightlyRateOverride: s.nightlyRateOverride === '' ? undefined : Number(s.nightlyRateOverride),
        ratePlanId: s.ratePlanId ?? ratePlanId ?? undefined,
        halfDayAmountOverride: halfDayOverrideTotal(s),
        halfDayBefore: flags.before,
        halfDayAfter: flags.after
      };
    })
  });

  // Live total preview: recomputed on the server (same math as the save)
  // whenever anything price-relevant changes. Debounced, read-only, and
  // never blocks saving.
  useEffect(() => {
    if (!open || !detail || stays.length === 0) return;
    if (stays.some(s => !s.roomId || !s.checkInDate || !s.checkOutDate || s.checkOutDate <= s.checkInDate)) {
      setPreview(null);
      setPreviewError('');
      return;
    }
    setPreviewLoading(true);
    const timer = setTimeout(() => {
      apiFetch<EditPreview>(`/api/reservations/bookings/${bookingId}/preview`, {
        method: 'POST',
        body: JSON.stringify(previewBody())
      })
        .then(p => { setPreview(p); setPreviewError(''); })
        .catch((e: unknown) => { setPreview(null); setPreviewError(errMessage(e)); })
        .finally(() => setPreviewLoading(false));
    }, 500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, detail, bookingId, stays, currency, discountType, discountValue, depositExpected, applyTax, ratePlanId, halfDayMode]);

  /** True when dates, room or price changed vs. the loaded snapshot — reason is then required. */
  const materialChanged = useMemo(() => {
    if (!original) return false;
    try {
      const o = JSON.parse(original) as { currency: string; discountType: string; discountValue: number; depositExpected: number; applyTax: boolean; halfDayMode: string; stays: Array<{ roomId: number; checkInDate: string; checkOutDate: string; halfDay: string }> };
      if (currency !== o.currency || discountType !== o.discountType || String(discountValue || '') !== String(o.discountValue || '') || String(depositExpected || '') !== String(o.depositExpected || '') || applyTax !== o.applyTax || halfDayMode !== o.halfDayMode) return true;
      if (stays.length !== o.stays.length) return true;
      return stays.some((s, i) => {
        const os = o.stays[i];
        if (!os) return true;
        return s.roomId !== os.roomId || s.checkInDate !== os.checkInDate || s.checkOutDate !== os.checkOutDate || s.halfDay !== os.halfDay || s.nightlyRateOverride !== '' || s.halfDayOverride !== undefined;
      });
    } catch { return false; }
  }, [original, currency, discountType, discountValue, depositExpected, applyTax, halfDayMode, stays]);

  const handleSave = async () => {
    if (savedFinancials || rateApprovalInfo) { onClose(); return; }
    setError('');
    if (stays.length === 0) { setError(ar ? 'أضف إقامة واحدة على الأقل' : 'Add at least one stay'); return; }
    for (const s of stays) {
      if (!s.roomId) { setError(ar ? 'اختر غرفة لكل إقامة' : 'Select a room for each stay'); return; }
      if (s.checkOutDate <= s.checkInDate) { setError(ar ? 'تاريخ المغادرة يجب أن يكون بعد تاريخ الوصول' : 'Check-out must be after check-in'); return; }
    }
    if (materialChanged && !reason.trim()) {
      setError(ar ? 'سبب التعديل مطلوب عند تغيير التواريخ أو الغرفة أو السعر — اكتب السبب أدناه' : 'A reason is required when dates, room or price change — write it below');
      return;
    }
    const dep = depositExpected === '' ? undefined : Number(depositExpected);
    if (dep !== undefined && dep < 0) { setError(ar ? 'العربون لا يمكن أن يكون سالباً' : 'Deposit cannot be negative'); return; }
    setSaving(true);
    try {
      const res = await apiFetch<{
        bookingId: number; financials?: BookingFinancialsFull; services?: ServicesSummary;
        applied?: { financials?: BookingFinancialsFull; services?: ServicesSummary };
        approvalRequired?: boolean;
        rateApprovals?: Array<{ stayId?: number; roomNumber?: string; approvalRequestId?: number; approvalRequestNumber?: string; oldNightlyRate?: number; requestedNightlyRate?: number; baseNightlyRate?: number; amount?: number; currency?: string }>;
        message?: string;
      }>(`/api/reservations/bookings/${bookingId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          reason: reason.trim() || undefined,
          guest: {
            fullName: fullName.trim() || undefined,
            fullNameAr: fullNameAr.trim() || undefined,
            phone: phone.trim() || undefined,
            email: email.trim() || undefined,
            nationality: nationality.trim() || undefined,
            idNumber: idNumber.trim() || undefined
          },
          currency,
          discountType,
          discountValue: discountValue === '' ? 0 : Number(discountValue),
          depositExpected: dep,
          taxExempt: !applyTax,
          notes,
          paymentSchedule,
          reminderIntervalDays,
          payLater,
          payLaterNote: payLater ? payLaterNote.trim() : '',
          bookingSourceId,
          corporateAccountId,
          bookingGroupId,
          ratePlanId,
          halfDayMode,
          stays: stays.map(s => {
            const flags = halfDayToFlags(s.halfDay);
            return {
              id: s.id,
              roomId: s.roomId,
              checkInDate: s.checkInDate,
              checkOutDate: s.checkOutDate,
              adults: s.adults,
              children: s.children,
              nightlyRateOverride: s.nightlyRateOverride === '' ? undefined : Number(s.nightlyRateOverride),
              ratePlanId: s.ratePlanId ?? ratePlanId ?? undefined,
              halfDayAmountOverride: halfDayOverrideTotal(s),
              halfDayBefore: flags.before,
              halfDayAfter: flags.after,
              notes: s.notes || undefined,
              guestIds: s.guestIds.length > 0 ? s.guestIds : undefined
            };
          })
        })
      });
      // A rate cut by a non-system-admin does NOT change the stored
      // rate: the server saves the other edits and returns the pending
      // approval (§4.2). The old rate stays in force — show the request
      // numbers and keep the modal open on this banner.
      const fin = res.financials || res.applied?.financials;
      if (fin) setSavedFinancials({ financials: fin, services: res.services || res.applied?.services });
      if (res.approvalRequired) {
        const numbers = (res.rateApprovals || []).map(a => a.approvalRequestNumber || '').filter(Boolean);
        setRateApprovalInfo({
          numbers,
          message: res.message || (ar
            ? 'تم حفظ باقي التعديلات. خفض السعر بانتظار اعتماد المدير — السعر الحالي لم يتغيّر.'
            : 'Other edits were saved. The rate reduction awaits manager approval — the current rate is unchanged.')
        });
        // Clear the typed overrides so they are not re-sent by accident;
        // the pending request now carries them.
        setStays(prev => prev.map(s => ({ ...s, nightlyRateOverride: '', halfDayOverride: undefined })));
      }
      onSaved();
    } catch (e: unknown) {
      setError(errMessage(e));
    } finally {
      setSaving(false);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-4xl max-h-[92dvh] flex flex-col shadow-2xl">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div>
            <h3 className="font-extrabold text-base text-slate-900 dark:text-white">{ar ? 'تعديل الحجز' : 'Edit Booking'}</h3>
            <p className="text-xs text-slate-500">{bookingNumber}{detail ? ` • ${detail.booking.full_name_ar || detail.booking.full_name}` : ''}</p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-5 h-5" /></button>
        </div>

        <div className="p-5 overflow-y-auto flex-1 space-y-4 text-xs">
          {error && (
            <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 font-semibold flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" /> <span>{error}</span>
            </div>
          )}
          {rateApprovalInfo && (
            <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-200 space-y-1">
              <div className="font-bold flex items-center gap-1.5"><AlertTriangle className="w-4 h-4" /> {ar ? 'طلب خفض سعر معلّق بانتظار اعتماد المدير' : 'Rate-reduction request awaiting manager approval'}</div>
              <div>{rateApprovalInfo.message}</div>
              {rateApprovalInfo.numbers.length > 0 && (
                <div className="font-mono font-bold">{rateApprovalInfo.numbers.join(' • ')}</div>
              )}
              <div className="text-[11px]">{ar ? 'السعر القديم ما زال ساريًا وظاهرًا في الحجز — لن يتغيّر إلا بعد اعتماد المدير.' : 'The old rate is still in force and shown on the booking — it changes only after the manager approves.'}</div>
            </div>
          )}
          {savedFinancials && (
            <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-900/30 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 space-y-1">
              <div className="font-bold flex items-center gap-1.5"><CheckCircle2 className="w-4 h-4" /> {ar ? 'تم حفظ التعديل — الحساب بعد إعادة الحساب:' : 'Saved — recalculated financials:'}</div>
              <div className="flex flex-wrap gap-x-4 gap-y-1">
                <span>{ar ? 'الإجمالي المستحق:' : 'Total:'} <strong>{fmtMoney(savedFinancials.financials.totalAmount, savedFinancials.financials.currency || baseCurrency)}</strong></span>
                <span>{ar ? 'الخدمات:' : 'Services:'} <strong>{fmtMoney(savedFinancials.financials.servicesTotal, savedFinancials.financials.currency || baseCurrency)}</strong></span>
                <span>{ar ? 'نصف اليوم:' : 'Half-day:'} <strong>{fmtMoney(savedFinancials.financials.halfDayTotal, savedFinancials.financials.currency || baseCurrency)}</strong></span>
                <span>{ar ? 'المستحق الحالي:' : 'Balance due:'} <strong>{fmtMoney(savedFinancials.financials.balanceDue, savedFinancials.financials.currency || baseCurrency)}</strong></span>
              </div>
            </div>
          )}

          {loading || !detail ? (
            <div className="py-12 text-center text-slate-500">{ar ? 'جاري تحميل بيانات الحجز...' : 'Loading booking...'}</div>
          ) : (
            <>
              <Collapsible title={ar ? 'بيانات النزيل' : 'Guest Details'} summary={ar ? 'الاسم والهاتف والهوية' : 'Name, phone & ID'}>
              <div className="space-y-3">
                <div className="font-bold text-sm text-slate-800 dark:text-slate-100">{ar ? 'بيانات النزيل' : 'Guest Details'}</div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  <div><label className="label">{ar ? 'الاسم (إنجليزي)' : 'Full Name'}</label><input value={fullName} onChange={e => setFullName(e.target.value)} className="input" /></div>
                  <div><label className="label">{ar ? 'الاسم (عربي)' : 'Full Name (Arabic)'}</label><input value={fullNameAr} onChange={e => setFullNameAr(e.target.value)} className="input" /></div>
                  <div><label className="label">{ar ? 'الهاتف' : 'Phone'}</label><input value={phone} onChange={e => setPhone(e.target.value)} className="input" dir="ltr" /></div>
                  <div><label className="label">{ar ? 'البريد الإلكتروني' : 'Email'}</label><input type="email" value={email} onChange={e => setEmail(e.target.value)} className="input" dir="ltr" /></div>
                  <div><label className="label">{ar ? 'الجنسية' : 'Nationality'}</label><input value={nationality} onChange={e => setNationality(e.target.value)} className="input" /></div>
                  <div><label className="label">{ar ? 'رقم الهوية / الجواز' : 'ID / Passport No.'}</label><input value={idNumber} onChange={e => setIdNumber(e.target.value)} className="input" /></div>
                </div>
              </div>
              </Collapsible>

              <Collapsible title={ar ? 'الأسعار وبيانات الحجز' : 'Pricing & Booking Details'} summary={ar ? 'عملة • خصم • عربون • خطة سعر • نصف يوم • ملاحظات' : 'Currency • discount • deposit • rate plan • half-day • notes'}>
              <div className="space-y-3 pt-3 border-t border-slate-100 dark:border-slate-800">
                <div className="font-bold text-sm text-slate-800 dark:text-slate-100">{ar ? 'الأسعار وبيانات الحجز' : 'Pricing & Booking Details'}</div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 items-end">
                  <div>
                    <label className="label">{ar ? 'العملة' : 'Currency'}</label>
                    <select value={currency} onChange={e => setCurrency(e.target.value)} className="input">
                      {CURRENCIES.map(c => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="label">{ar ? 'نوع الخصم' : 'Discount Type'}</label>
                    <select value={discountType} disabled={!canDiscount} onChange={e => setDiscountType(e.target.value as typeof discountType)} className="input disabled:opacity-50">
                      <option value="NONE">{ar ? 'بدون خصم' : 'None'}</option>
                      <option value="PERCENT">{ar ? 'نسبة مئوية %' : 'Percentage %'}</option>
                      <option value="FIXED">{ar ? 'مبلغ ثابت' : 'Fixed Amount'}</option>
                    </select>
                    {!canDiscount && <p className="text-[11px] text-amber-600 font-semibold mt-1">{ar ? 'تغيير الخصم من صلاحيات المدير.' : 'Changing the discount is manager-only.'}</p>}
                  </div>
                  <div>
                    <label className="label">{ar ? 'قيمة الخصم' : 'Discount Value'}</label>
                    <input type="number" step="0.01" min={0} disabled={discountType === 'NONE' || !canDiscount} value={discountValue} onChange={e => setDiscountValue(e.target.value)} className="input disabled:opacity-50" />
                  </div>
                  <div>
                    <label className="label">{ar ? 'العربون المتوقع' : 'Expected Deposit'}</label>
                    <input type="number" step="0.01" min={0} value={depositExpected} onChange={e => setDepositExpected(e.target.value)} className="input" />
                  </div>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 items-end">
                  <div>
                    <label className="label">{ar ? 'خطة السعر' : 'Rate Plan'}</label>
                    <select value={ratePlanId ?? ''} onChange={e => setRatePlanId(e.target.value ? Number(e.target.value) : null)} className="input">
                      <option value="">{ar ? 'السعر الأساسي' : 'Standard Rate'}</option>
                      {ratePlans.map(rp => <option key={rp.id} value={rp.id}>{ar ? rp.name_ar : rp.name_en} ({rp.meal_plan})</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="label">{ar ? 'مصدر الحجز' : 'Source'}</label>
                    <select value={bookingSourceId ?? ''} onChange={e => setBookingSourceId(e.target.value ? Number(e.target.value) : null)} className="input">
                      <option value="">{ar ? 'مباشر' : 'Direct'}</option>
                      {bookingSources.map(bs => <option key={bs.id} value={bs.id}>{ar ? bs.name_ar : bs.name_en}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="label">{ar ? 'حساب شركة' : 'Corporate Account'}</label>
                    <select value={corporateAccountId ?? ''} onChange={e => setCorporateAccountId(e.target.value ? Number(e.target.value) : null)} className="input">
                      <option value="">{ar ? 'فردي' : 'Individual'}</option>
                      {corporateAccounts.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="label">{ar ? 'المجموعة' : 'Group'}</label>
                    <select value={bookingGroupId ?? ''} onChange={e => setBookingGroupId(e.target.value ? Number(e.target.value) : null)} className="input">
                      <option value="">{ar ? 'بدون مجموعة' : 'No Group'}</option>
                      {groups.map(g => <option key={g.id} value={g.id}>{g.group_name} ({g.group_code})</option>)}
                    </select>
                  </div>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                  <div>
                    <label className="label">{ar ? 'نصف اليوم — يُطبَّق على كل الإقامات' : 'Half-day — applies to all stays'}</label>
                    <select value={halfDayMode} onChange={e => applyHalfDayMode(e.target.value as HalfDayMode)} className="input">
                      <option value="NONE">{ar ? 'بدون نصف يوم' : 'No half-day'}</option>
                      <option value="BEFORE">{ar ? 'نصف يوم قبل الوصول' : 'Half-day before arrival'}</option>
                      <option value="AFTER">{ar ? 'نصف يوم بعد المغادرة' : 'Half-day after departure'}</option>
                      <option value="BOTH">{ar ? 'نصف يوم قبل الوصول وبعد المغادرة' : 'Half-day before + after'}</option>
                    </select>
                  </div>
                  <label className="flex items-start gap-2 pb-2 cursor-pointer">
                    <input type="checkbox" checked={applyTax} onChange={e => setApplyTax(e.target.checked)} className="mt-0.5" />
                    <span>
                      <span className="font-semibold block">{ar ? 'إضافة الضريبة ورسوم الخدمة' : 'Add tax & service charge'}</span>
                      <span className="text-[11px] text-slate-500 block">{ar ? 'غير مفعّلة افتراضياً — تُحسب حسب نسب الفندق وتظهر في المعاينة.' : 'Off by default — calculated from the hotel rates and shown in the preview.'}</span>
                    </span>
                  </label>
                </div>
                <div>
                  <label className="label">{ar ? 'الطلبات الخاصة والملاحظات' : 'Special Requests & Notes'}</label>
                  <textarea value={notes} onChange={e => setNotes(e.target.value)} className="input" rows={2} />
                </div>
              </div>
              </Collapsible>

              <Collapsible title={ar ? 'طريقة الدفع والتذكير' : 'Payment schedule & reminders'} summary={ar ? 'دفع كامل / عربون + باقي / يومي • تذكير التحصيل • ضيف موثوق' : 'Pay in full / deposit + balance / per day • reminders • pay later'}>
              <div className="space-y-3 rounded-xl border border-slate-200 dark:border-slate-700 p-3 text-xs">
                <div className="font-bold text-sm">{ar ? 'طريقة الدفع والتذكير' : 'Payment schedule & reminders'}</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {([
                    { v: 'FULL', ar: 'دفع كامل', en: 'Pay in full' },
                    { v: 'DEPOSIT_BALANCE', ar: 'عربون + باقي', en: 'Deposit + balance' },
                    { v: 'PER_DAY', ar: 'دفع يومي', en: 'Pay per day' }
                  ] as const).map((o) => (
                    <button
                      key={o.v}
                      type="button"
                      onClick={() => setPaymentSchedule(o.v)}
                      className={`p-2.5 rounded-xl border text-start cursor-pointer ${paymentSchedule === o.v ? 'border-[#c9a227] bg-amber-50 dark:bg-amber-950/30 ring-1 ring-[#c9a227]/40' : 'border-slate-200 dark:border-slate-700'}`}
                    >
                      <div className="font-bold">{ar ? o.ar : o.en}</div>
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                  <div>
                    <label className="label">{ar ? 'تذكير التحصيل كل' : 'Remind about collection every'}</label>
                    <div className="flex items-center gap-2">
                      <input
                        type="number"
                        min={1}
                        max={30}
                        value={reminderIntervalDays}
                        onChange={e => setReminderIntervalDays(Math.min(30, Math.max(1, Number(e.target.value) || 1)))}
                        className="input w-20"
                      />
                      <span className="text-slate-500">{ar ? 'يوم' : 'day(s)'}</span>
                    </div>
                  </div>
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input type="checkbox" checked={payLater} onChange={e => setPayLater(e.target.checked)} className="mt-0.5" />
                    <span>
                      <span className="font-semibold block">{ar ? 'دفع آجل / ضيف موثوق' : 'Pay later / trusted guest'}</span>
                      <span className="text-[11px] text-slate-500 block">
                        {ar ? 'التذكير يصبح متابعة مدير فقط — والمبلغ المستحق يبقى ظاهراً وحقيقياً.' : 'Reminder becomes a manager follow-up only — the balance due stays real and visible.'}
                      </span>
                    </span>
                  </label>
                </div>
                {payLater && (
                  <div>
                    <label className="label">{ar ? 'من سيدفع؟ (مثال: شركة — التاريخ غير معروف)' : 'Who will pay? (e.g. a company — date unknown)'}</label>
                    <input
                      type="text"
                      value={payLaterNote}
                      onChange={e => setPayLaterNote(e.target.value)}
                      className="input"
                      placeholder={ar ? 'شركة… / جهة… — التاريخ غير معروف بعد' : 'Company… / payer… — date unknown yet'}
                    />
                  </div>
                )}
              </div>
              </Collapsible>

              {/* Stays editor */}
              <div className="space-y-3 pt-3 border-t border-slate-100 dark:border-slate-800">
                <div className="flex items-center justify-between">
                  <div className="font-bold text-sm text-slate-800 dark:text-slate-100">{ar ? `الإقامات (${stays.length})` : `Stays (${stays.length})`}</div>
                  <button onClick={addStay} className="btn-secondary text-xs flex items-center gap-1"><Plus className="w-3.5 h-3.5" /> {ar ? 'إضافة إقامة' : 'Add Stay'}</button>
                </div>
                <p className="text-[11px] text-slate-500">{ar ? 'حذف إقامة من القائمة يُلغيها (لا يحذفها نهائياً) إذا كانت مؤكدة.' : 'Removing a stay from the list cancels it (never deletes it) when confirmed.'}</p>
                {stays.map(s => {
                  const avail = availByStay[s.key] || [];
                  const roomInList = avail.some(r => r.id === s.roomId);
                  return (
                    <div key={s.key} className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 space-y-3">
                      <div className="flex items-center justify-between">
                        <span className="font-bold flex items-center gap-1.5"><BedDouble className="w-4 h-4 text-blue-500" /> {s.roomNumber ? `#${s.roomNumber}` : (ar ? 'إقامة جديدة' : 'New stay')} <span className="text-slate-400 font-normal">• {s.roomTypeName}</span> <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-500">{s.status}</span></span>
                        <div className="flex items-center gap-2">
                          <button onClick={() => void fetchAvailability(s)} disabled={availLoading[s.key]} className="text-[11px] text-blue-600 font-semibold cursor-pointer disabled:opacity-50">
                            {availLoading[s.key] ? (ar ? 'جاري الفحص...' : 'Checking...') : (ar ? 'تحديث التوافر' : 'Refresh availability')}
                          </button>
                          {stays.length > 1 && (
                            <button onClick={() => removeStay(s.key)} className="text-rose-500 hover:text-rose-700 cursor-pointer"><Trash2 className="w-4 h-4" /></button>
                          )}
                        </div>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                        <div>
                          <label className="text-[11px] text-slate-500 block mb-1">{ar ? 'الغرفة' : 'Room'}</label>
                          <select value={s.roomId || ''} onChange={e => updateStay(s.key, { roomId: Number(e.target.value) })} className="input py-1.5">
                            <option value="">{ar ? 'اختر غرفة...' : 'Select room...'}</option>
                            {!roomInList && s.roomId > 0 && <option value={s.roomId}>#{s.roomNumber} — {s.roomTypeName} {ar ? '(الحالية)' : '(current)'}</option>}
                            {avail.map(r => <option key={r.id} value={r.id}>#{r.room_number} — {ar ? r.room_type_name_ar : r.room_type_name_en} ({fmtMoney(r.base_rate, baseCurrency)})</option>)}
                          </select>
                          {(() => {
                            const room = avail.find(r => r.id === s.roomId);
                            const { base } = stayBaseRate({ base_nightly_rate: s.baseNightlyRate ?? null, live_base_rate: s.liveBaseRate ?? null });
                            if (!room && base == null) return null;
                            const maxAdults = room?.max_adults;
                            const maxChildren = room?.max_children;
                            return (
                              <div className="text-[11px] text-slate-500 mt-1">
                                {ar ? 'نوع الغرفة:' : 'Room type:'} {s.roomTypeName}
                                {base != null && (<span> • {ar ? 'السعر الأساسي:' : 'Standard rate:'} <strong className="text-slate-700 dark:text-slate-200">{fmtMoney(base, currency)}</strong></span>)}
                                {maxAdults != null && (<span> • {ar ? `أقصى عدد: ${maxAdults + (maxChildren || 0)}` : `Max occupancy: ${maxAdults + (maxChildren || 0)}`}</span>)}
                              </div>
                            );
                          })()}
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-500 block mb-1">{ar ? 'الوصول' : 'Check-in'}</label>
                          <input type="date" value={s.checkInDate} onChange={e => updateStay(s.key, { checkInDate: e.target.value })} className="input py-1.5" />
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-500 block mb-1">{ar ? 'المغادرة' : 'Check-out'}</label>
                          <input type="date" value={s.checkOutDate} onChange={e => updateStay(s.key, { checkOutDate: e.target.value })} className="input py-1.5" />
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-500 block mb-1">{ar ? 'البالغين' : 'Adults'}</label>
                          <input type="number" min={1} value={s.adults} onChange={e => updateStay(s.key, { adults: Number(e.target.value) })} className="input py-1.5" />
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-500 block mb-1">{ar ? 'الأطفال' : 'Children'}</label>
                          <input type="number" min={0} value={s.children} onChange={e => updateStay(s.key, { children: Number(e.target.value) })} className="input py-1.5" />
                        </div>
                        <div className="col-span-2 sm:col-span-3 space-y-2">
                          <div className="grid grid-cols-2 gap-3">
                            <div>
                              <label className="text-[11px] text-slate-500 block mb-1">{ar ? `سعر الليلة (${currency})` : `Nightly rate (${currency})`}</label>
                              <input type="number" step="0.01" min={0} value={s.nightlyRateOverride} onChange={e => setStayNightly(s, e.target.value)} className="input py-1.5" placeholder={String(effectiveNightly(s))} />
                              <p className="text-[11px] text-slate-500 mt-1">{ar ? 'عدّل سعر الليلة ← الإجمالي يتحدث تلقائيًا' : 'Edit the nightly rate → the total updates automatically'}</p>
                            </div>
                            <div>
                              <label className="text-[11px] text-slate-500 block mb-1">{ar ? `إجمالي الليالي (${currency})` : `Nights total (${currency})`}</label>
                              <input type="number" step="0.01" min={0} value={stayTotalInput[s.key] ?? String(round2(effectiveNightly(s) * stayNights(s)))} onChange={e => setStayTotal(s, e.target.value)} className="input py-1.5" />
                              <p className="text-[11px] text-slate-500 mt-1">{ar ? 'عدّل الإجمالي ← سعر الليلة يُعاد حسابه مباشرة' : 'Edit the total → the nightly rate is recalculated'}</p>
                            </div>
                          </div>
                          {s.nightlyRateOverride !== '' && (
                            <button type="button" onClick={() => resetStayRate(s)} className="text-[11px] text-blue-600 font-semibold cursor-pointer">
                              {ar ? 'إعادة للسعر الحالي' : 'Reset to current rate'}
                            </button>
                          )}
                          {(() => {
                            const { base, frozen } = stayBaseRate({ base_nightly_rate: s.baseNightlyRate ?? null, live_base_rate: s.liveBaseRate ?? null });
                            const override = s.nightlyRateOverride === '' ? null : Number(s.nightlyRateOverride);
                            const pending = s.pendingRateRequest;
                            return (
                              <div className="mt-1 space-y-0.5 text-[11px] leading-snug">
                                {base != null && (
                                  <div className="text-slate-500">
                                    {frozen ? (ar ? 'السعر الأساسي:' : 'Standard rate:') : (ar ? 'السعر الأساسي الحالي:' : 'Current standard rate:')}
                                    {' '}<strong className="text-slate-700 dark:text-slate-200">{fmtMoney(base, currency)}</strong>
                                    {s.currentNightlyRate > 0 && s.currentNightlyRate !== base && (
                                      <span> • {ar ? 'سعر الحجز الحالي:' : 'Current booking rate:'} <strong className="text-slate-700 dark:text-slate-200">{fmtMoney(s.currentNightlyRate, currency)}</strong></span>
                                    )}
                                  </div>
                                )}
                                {pending && (
                                  <div className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 font-bold">
                                    {ar ? 'طلب خفض معلّق بانتظار الاعتماد' : 'Rate-reduction request pending approval'}
                                    {pending.requestNumber || pending.request_number ? ` — ${pending.requestNumber || pending.request_number}` : ''}
                                    {ar ? ' — السعر القديم سارٍ' : ' — old rate still in force'}
                                  </div>
                                )}
                                {override != null && base != null && override < base && (
                                  <div className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 font-semibold">
                                    {(() => { const { diff, pct } = rateDiff(base, override); return ar
                                      ? `خفض ${fmtMoney(Math.abs(diff), currency)} /ليلة (${pct}%) عن السعر الأساسي — ${isSystemAdmin ? 'سيُطبَّق فورًا ويُسجَّل في سجل التدقيق باسمك.' : 'سيُرسل طلب اعتماد للمدير ولن يسري قبل موافقته.'}`
                                      : `Cut of ${fmtMoney(Math.abs(diff), currency)} /night (${pct}%) below the standard rate — ${isSystemAdmin ? 'applies immediately and is recorded in the audit log.' : 'will be sent to the manager for approval and does not apply before approval.'}`; })()}
                                  </div>
                                )}
                                {override != null && base != null && override > base && (
                                  <div className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 font-semibold">
                                    {ar ? 'رفع سعر — يُطبَّق فورًا ويُسجَّل في سجل التدقيق.' : 'Price increase — applies immediately and is recorded in the audit log.'}
                                  </div>
                                )}
                                {override != null && base != null && override < base && !isSystemAdmin && (
                                  <div className="text-slate-500">{ar ? 'السبب إجباري أدناه — يُرسل مع طلب الاعتماد.' : 'A reason is required below — it is sent with the approval request.'}</div>
                                )}
                              </div>
                            );
                          })()}
                          {s.halfDay !== 'none' && (() => {
                            const slots = halfDaySlotsFor(s);
                            const def = halfDayDefaultPerSlot(s);
                            const ov = s.halfDayOverride || {};
                            const pv = previewStay(s);
                            const defTotal = pv?.halfDayAmount ?? detail?.stays.find(ds => ds.id === s.id)?.half_day_amount ?? round2(def * slots);
                            const curTotal = halfDayOverrideTotal(s);
                            return (
                              <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/70 dark:bg-amber-900/20 p-3 space-y-2">
                                <div className="font-bold text-amber-800 dark:text-amber-200">{ar ? 'نصف يوم (بند مستقل بسعر قابل للتعديل)' : 'Half-day (independent adjustable line)'}</div>
                                <div className="text-[11px] text-slate-500">{ar ? `الافتراضي: نصف سعر الليلة = ${fmtMoney(def, currency)} / خانة` : `Default: half the nightly rate = ${fmtMoney(def, currency)} / slot`}</div>
                                <div className="grid grid-cols-2 gap-3">
                                  {(s.halfDay === 'before' || s.halfDay === 'both') && (
                                    <div>
                                      <label className="text-[11px] text-slate-500 block mb-1">{ar ? 'قبل المغادرة (Before Checkout)' : 'Before checkout'}</label>
                                      <input type="number" step="0.01" min={0} value={ov.before ?? def} onChange={e => setHalfDaySlot(s, 'before', Number(e.target.value))} className="input py-1.5" />
                                    </div>
                                  )}
                                  {(s.halfDay === 'after' || s.halfDay === 'both') && (
                                    <div>
                                      <label className="text-[11px] text-slate-500 block mb-1">{ar ? 'بعد المغادرة (After Checkout)' : 'After checkout'}</label>
                                      <input type="number" step="0.01" min={0} value={ov.after ?? def} onChange={e => setHalfDaySlot(s, 'after', Number(e.target.value))} className="input py-1.5" />
                                    </div>
                                  )}
                                </div>
                                {curTotal !== undefined && curTotal < defTotal - 0.005 && (
                                  <div className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 font-semibold text-[11px]">
                                    {ar ? `أقل من الافتراضي بفرق ${fmtMoney(round2(defTotal - curTotal), currency)} — ` : `Below the default by ${fmtMoney(round2(defTotal - curTotal), currency)} — `}
                                    {isSystemAdmin
                                      ? (ar ? 'سيُطبَّق فورًا ويُسجَّل في التدقيق باسمك.' : 'applies immediately and is recorded under your name.')
                                      : (ar ? 'يحتاج اعتماد المدير — السبب إجباري أدناه.' : 'needs manager approval — a reason is required below.')}
                                  </div>
                                )}
                              </div>
                            );
                          })()}
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-500 block mb-1">{ar ? 'نصف اليوم لهذه الإقامة' : 'Half-day for this stay'}</label>
                          <select value={s.halfDay} onChange={e => updateStay(s.key, { halfDay: e.target.value as HalfDayPerStay })} className="input py-1.5">
                            <option value="none">{ar ? 'بدون' : 'None'}</option>
                            <option value="before">{ar ? 'قبل الوصول' : 'Before arrival'}</option>
                            <option value="after">{ar ? 'بعد المغادرة' : 'After departure'}</option>
                            <option value="both">{ar ? 'قبل وبعد' : 'Before + after'}</option>
                          </select>
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-500 block mb-1">{ar ? 'خطة السعر' : 'Rate Plan'}</label>
                          <select value={s.ratePlanId ?? ''} onChange={e => updateStay(s.key, { ratePlanId: e.target.value ? Number(e.target.value) : null })} className="input py-1.5">
                            <option value="">{ar ? 'خطة الحجز' : 'Booking plan'}</option>
                            {ratePlans.map(rp => <option key={rp.id} value={rp.id}>{ar ? rp.name_ar : rp.name_en}</option>)}
                          </select>
                        </div>
                        <div>
                          <label className="text-[11px] text-slate-500 block mb-1">{ar ? 'ملاحظات الإقامة' : 'Stay Notes'}</label>
                          <input type="text" value={s.notes} onChange={e => updateStay(s.key, { notes: e.target.value })} className="input py-1.5" />
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Remaining + payment separation — always visible. */}
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 flex flex-wrap gap-x-4 gap-y-1 font-semibold text-xs">
                <span>{ar ? 'المتبقي:' : 'Remaining:'} <strong className="text-rose-600">{fmtMoney(preview ? preview.new.balanceDue : (detail?.financials.balanceDue ?? 0), currency)}</strong></span>
                <span>{ar ? 'المدفوع الحالي (المعتمد):' : 'Paid so far (approved):'} <strong>{fmtMoney(preview ? preview.new.netCollected : (detail?.financials.netCollected ?? 0), currency)}</strong></span>
                <span>{ar ? 'العملة:' : 'Currency:'} <strong>{currency}</strong></span>
              </div>
              <p className="text-[11px] text-slate-500">{ar ? 'تم فصل الدفع عن نافذة الحجز. استخدم زر «دفع» من بطاقة الحجز.' : 'Payment is separate from the booking window. Use the “Pay” button on the booking card.'}</p>

              {/* Reason */}
              <div className="pt-3 border-t border-slate-100 dark:border-slate-800">
                <label className="label">
                  {ar ? 'سبب التعديل' : 'Reason for Change'}
                  {materialChanged && <span className="text-rose-600 font-bold"> * {ar ? '(مطلوب — تغيّرت التواريخ أو الغرفة أو السعر)' : '(required — dates, room or price changed)'}</span>}
                </label>
                <input
                  type="text" value={reason} onChange={e => setReason(e.target.value)} className="input"
                  placeholder={ar ? 'مثال: تمديد الإقامة ليلة إضافية بناءً على طلب النزيل' : 'e.g. Extended one night at guest request'}
                />
                <p className="text-[11px] text-slate-500 mt-1">{ar ? 'السبب مطلوب عند تغيير التواريخ أو الغرفة أو السعر، ويُسجَّل في سجل التدقيق.' : 'Reason is required when dates, room or price change, and is recorded in the audit log.'}</p>
                <p className="text-[11px] text-slate-500">{ar ? 'ملاحظة: التعديل لا يمسّ أي دفعة مسجلة.' : 'Note: editing never touches any recorded payment.'}</p>
              </div>

              {/* Live total preview (server-computed, before saving) */}
              <div className="pt-3 border-t border-slate-100 dark:border-slate-800">
                <div className="font-bold text-sm text-slate-800 dark:text-slate-100 flex items-center gap-2">
                  {ar ? 'معاينة الإجمالي قبل الحفظ' : 'Live Total Preview (before saving)'}
                  {previewLoading && <span className="text-[11px] font-normal text-slate-400">{ar ? 'جاري إعادة الحساب...' : 'Recalculating...'}</span>}
                </div>
                {previewError ? (
                  <div className="mt-2 p-3 rounded-xl bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 text-xs font-semibold flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{previewError}</span>
                  </div>
                ) : preview ? (
                  <div className="mt-2 p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/40 space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500">{ar ? 'الإجمالي الحالي' : 'Current total'}</span>
                      <span className="font-bold">{fmtMoney(preview.old.totalAmount, preview.currency)}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500">{ar ? 'الإجمالي الجديد' : 'New total'}</span>
                      <span className="font-bold text-base">{fmtMoney(preview.new.totalAmount, preview.currency)}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="text-slate-500">{ar ? 'الفرق' : 'Difference'}</span>
                      <span className={`font-bold ${preview.diff > 0 ? 'text-rose-600' : preview.diff < 0 ? 'text-emerald-600' : 'text-slate-400'}`}>
                        {preview.diff > 0 ? '+' : ''}{fmtMoney(preview.diff, preview.currency)}
                      </span>
                    </div>
                    <div className="pt-1.5 mt-1 border-t border-slate-200 dark:border-slate-700 space-y-1 text-slate-600 dark:text-slate-300">
                      <div className="flex items-center justify-between"><span>{ar ? `الليالي (${preview.new.nights} ليلة)` : `Nights (${preview.new.nights})`}</span><span>{fmtMoney(preview.new.roomsSubtotal, preview.currency)}</span></div>
                      {preview.new.halfDayTotal > 0 && <div className="flex items-center justify-between"><span className="text-violet-600 font-semibold">{ar ? 'نصف اليوم' : 'Half-day'}</span><span className="text-violet-600 font-semibold">{fmtMoney(preview.new.halfDayTotal, preview.currency)}</span></div>}
                      {preview.new.servicesTotal > 0 && <div className="flex items-center justify-between"><span>{ar ? 'الخدمات' : 'Services'}</span><span>{fmtMoney(preview.new.servicesTotal, preview.currency)}</span></div>}
                      {preview.new.taxAmount > 0 && <div className="flex items-center justify-between"><span>{ar ? 'الضريبة' : 'Tax'}</span><span>{fmtMoney(preview.new.taxAmount, preview.currency)}</span></div>}
                      {preview.new.serviceChargeAmount > 0 && <div className="flex items-center justify-between"><span>{ar ? 'رسوم الخدمة' : 'Service charge'}</span><span>{fmtMoney(preview.new.serviceChargeAmount, preview.currency)}</span></div>}
                      {(preview.new.cityTaxAmount || 0) > 0 && <div className="flex items-center justify-between"><span>{ar ? 'ضريبة المدينة' : 'City tax'}</span><span>{fmtMoney(preview.new.cityTaxAmount || 0, preview.currency)}</span></div>}
                      {preview.new.discountAmount > 0 && <div className="flex items-center justify-between"><span className="text-emerald-600">{ar ? 'الخصم' : 'Discount'}</span><span className="text-emerald-600">−{fmtMoney(preview.new.discountAmount, preview.currency)}</span></div>}
                      <div className="flex items-center justify-between font-bold text-slate-800 dark:text-slate-100"><span>{ar ? 'المستحق بعد التعديل' : 'Balance due after edit'}</span><span>{fmtMoney(preview.new.balanceDue, preview.currency)}</span></div>
                      <div className="flex items-center justify-between"><span>{ar ? 'المدفوع المعتمد (لا يتغير)' : 'Approved paid (unchanged)'}</span><span>{fmtMoney(preview.new.netCollected, preview.currency)}</span></div>
                    </div>
                    {preview.stays.map(ps => {
                      const draft = stays.find(s => s.id === ps.stayId || s.roomId === ps.roomId);
                      const { base } = draft ? stayBaseRate({ base_nightly_rate: draft.baseNightlyRate ?? null, live_base_rate: draft.liveBaseRate ?? null }) : { base: ps.baseNightlyRate ?? null };
                      const needsApproval = ps.requiresApproval === true || (base != null && ps.nightlyRate < base);
                      if (!needsApproval) return null;
                      const { diff } = base != null ? rateDiff(base, ps.nightlyRate) : { diff: 0 };
                      return (
                        <div key={ps.stayId ?? ps.roomId} className="pt-1 text-amber-700 dark:text-amber-300 font-semibold flex items-start gap-1.5">
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          <span>
                            {ar
                              ? `غرفة #${ps.roomNumber}: السعر المطلوب ${fmtMoney(ps.nightlyRate, preview.currency)} أقل من الأساسي ${base != null ? fmtMoney(base, preview.currency) : '—'} بفرق ${fmtMoney(Math.abs(diff), preview.currency)} /ليلة — ${isSystemAdmin ? 'سيُطبَّق فورًا ويُسجَّل في التدقيق.' : 'يحتاج اعتماد المدير ولن يسري قبل الاعتماد.'}`
                              : `Room #${ps.roomNumber}: requested ${fmtMoney(ps.nightlyRate, preview.currency)} is below the standard ${base != null ? fmtMoney(base, preview.currency) : '—'} by ${fmtMoney(Math.abs(diff), preview.currency)} /night — ${isSystemAdmin ? 'applies immediately and is recorded in the audit log.' : 'needs manager approval and does not apply before approval.'}`}
                          </span>
                        </div>
                      );
                    })}
                    {preview.new.depositExceedsTotal && (
                      <div className="pt-1 text-rose-600 font-semibold flex items-start gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>{ar ? 'تنبيه: العربون المتوقع يتجاوز الإجمالي الجديد — عدّله قبل الحفظ.' : 'Warning: expected deposit exceeds the new total — adjust it before saving.'}</span>
                      </div>
                    )}
                    <p className="text-[11px] text-slate-400">{ar ? 'المعاينة حسابية فقط — لا يُحفظ شيء قبل أن تضغط «حفظ التعديل».' : 'Preview only — nothing is saved until you press Save Changes.'}</p>
                  </div>
                ) : (
                  <p className="mt-2 text-[11px] text-slate-500">{ar ? 'ستظهر المعاينة فور اكتمال بيانات الإقامات.' : 'The preview appears once the stays are complete.'}</p>
                )}
              </div>
            </>
          )}
        </div>

        <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50/70 dark:bg-slate-800/40">
          <span className="text-[11px] text-slate-500">{ar ? 'يُعاد حساب الإجمالي والخصم ونصف اليوم على الخادم بعد الحفظ.' : 'Totals, discount and half-day are recalculated on the server after saving.'}</span>
          <div className="flex items-center gap-2">
            <button onClick={onClose} className="btn-secondary text-xs">{ar ? 'إلغاء' : 'Cancel'}</button>
            <button onClick={handleSave} disabled={saving || loading || !detail} className="btn-primary text-xs">
              {saving ? (ar ? 'جاري الحفظ...' : 'Saving...') : (savedFinancials || rateApprovalInfo) ? (ar ? 'تم الحفظ — إغلاق' : 'Saved — Close') : (ar ? 'حفظ التعديل' : 'Save Changes')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
