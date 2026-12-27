import React, { useEffect, useRef, useState } from 'react';
import { X, CalendarDays, BedDouble, Users, Percent, CheckCircle2, Search, AlertTriangle, ChevronLeft, ChevronRight, ChevronDown, ScanText, Minus, Plus, LogIn, Printer, MessageCircle, Clock } from 'lucide-react';
import type { Lang, UserSession } from '../../types';
import { apiFetch, isQueuedOffline } from '../../lib/api';
import { rankRoomsForGuests, roomCapacity, roomFit, suggestionSummary } from '../../lib/roomSuggestions';
import { fmtMoney } from '../../i18n';
import { OcrScanModal } from '../lazyModals';
import type { OcrConfirmedGuest } from '../OcrScanModal';
import { MultiCurrencyPaymentModal } from './MultiCurrencyPaymentModal';
import { fetchContainers, type ContainerOption } from '../../lib/containers';
import { guestDueOf } from '../../lib/guestDue';
import { activeQuickNights, capacityShortfall, capacityWithExtraBeds, clampExtraBeds, clampOccupancy, discountProblem, normalizeBookingStatus, paginateList, QUICK_NIGHT_OPTIONS, quickNightsCheckout, shouldOfferCollection, suggestedDepositAmount, type WizardBookingStatus } from '../../lib/bookingWizardFlow';
import { bookingWizardDraftStorage, clearBookingWizardDraft, draftHasContent, loadBookingWizardDraft, saveBookingWizardDraft, type BookingWizardDraft, type DraftGuestSnapshot } from '../../lib/bookingWizardDraft';
import { checkInNowState, tentativeDeadlineLabel, whatsAppConfirmationLink, type ConfirmationData } from '../../lib/bookingConfirmation';
import { BookingConfirmationModal } from './BookingConfirmationModal';
import { CheckInNowModal } from './CheckInNowModal';
import { errMessage } from '../../lib/errors';
import { cairoToday, cairoDatePlus } from '../../lib/dates';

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
  suite_id?: number | null;
  suite_name_ar?: string;
  suite_name_en?: string;
  suite_whole_rate?: number | null;
}

interface SuiteChildOption {
  room_id: number;
  room_number: string;
  room_type_name_ar: string;
  room_type_name_en: string;
  effective_rate: number;
  available?: boolean;
  bathroom_type?: string;
}

interface SuiteOption {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  whole_rate: number;
  max_adults: number;
  max_children: number;
  description_ar?: string;
  children: SuiteChildOption[];
  available: boolean;
  blockedRooms: string[];
}

interface GuestOption {
  id: number;
  guest_code: string;
  full_name: string;
  full_name_ar: string;
  phone: string;
  id_number: string;
  /** Guest flags (migration 049) ride on GET /api/guests (g.*). */
  is_blacklisted?: number | boolean;
  blacklist_reason?: string;
}

interface PricingPreview {
  nights: number;
  mealPlan: string;
  nightlyRate: number;
  subtotalRoom: number;
  serviceCharge: number;
  taxAmount: number;
  cityTaxAmount?: number;
  totalRoomAmount: number;
  halfDayAmount?: number;
  halfDayPercent?: number;
  halfDayCount?: number;
  /** Extra-bed quote from the server (migration 053): price/night in
   *  the booking currency + line total; disabled = setting price is 0. */
  extraBeds?: number;
  extraBedPrice?: number;
  extraBedAmount?: number;
  extraBedDisabled?: boolean;
  suiteMode?: string;
  suiteRate?: number;
  /** Seasonal rates (migration 073): per-night breakdown from the
   * server — the same numbers createBooking freezes on the stay. */
  seasonal?: {
    applied: boolean;
    reason: 'APPLIED' | 'OVERRIDE' | 'NO_RULE';
    nights: Array<{
      date: string;
      baseRate: number;
      rate: number;
      adjustmentAmount: number;
      ruleId: number | null;
      ruleNameAr: string | null;
      adjustmentType: 'PERCENT' | 'FIXED' | null;
      adjustmentValue: number | null;
      clamped: boolean;
    }>;
    subtotal: number;
    baseSubtotal: number;
    adjustmentTotal: number;
    appliedRules: Array<{ id: number; nameAr: string; nights: number }>;
  };
  perRoom?: Array<{ roomId: number; nightlyRate: number; subtotalRoom: number; taxAmount: number; serviceChargeAmount: number; totalRoomAmount: number }>;
}

type SeasonalNightPreview = NonNullable<PricingPreview['seasonal']>['nights'][number];

/** Group consecutive nights sharing rule + rate, so a boundary-crossing
 * stay reads as 2-3 clear lines instead of one row per night. */
function groupSeasonalNights(nights: SeasonalNightPreview[]) {
  const groups: Array<{ from: string; to: string; count: number; rate: number; baseRate: number; ruleNameAr: string | null; adjustmentType: string | null; adjustmentValue: number | null; sum: number }> = [];
  for (const n of nights) {
    const last = groups[groups.length - 1];
    if (last && last.ruleNameAr === n.ruleNameAr && last.rate === n.rate) {
      last.to = n.date;
      last.count += 1;
      last.sum = Math.round((last.sum + n.rate) * 100) / 100;
    } else {
      groups.push({ from: n.date, to: n.date, count: 1, rate: n.rate, baseRate: n.baseRate, ruleNameAr: n.ruleNameAr, adjustmentType: n.adjustmentType, adjustmentValue: n.adjustmentValue, sum: n.rate });
    }
  }
  return groups;
}

interface StayDraft {
  roomId: number;
  roomNumber: string;
  roomTypeName: string;
  checkInDate: string;
  checkOutDate: string;
  adults: number;
  children: number;
  nightlyRateOverride?: number;
  /** Explicit half-day TOTAL for the stay (reference model: half-day is
   * an independent adjustable line, default = half the nightly rate per
   * slot). Sent as halfDayAmountOverride; the server applies it. */
  halfDayOverride?: { before?: number; after?: number };
  guestIds: number[];
  /** Extra beds for this stay (+1 capacity each, priced per night
   *  from settings; 0/absent = none). Sent as extraBeds on create. */
  extraBeds?: number;
}

interface BookingWizardModalProps {
  open: boolean;
  lang: Lang;
  baseCurrency: string;
  ratePlans: Array<{ id: number; name_ar: string; name_en: string; meal_plan: string }>;
  bookingSources: Array<{ id: number; name_ar: string; name_en: string }>;
  corporateAccounts: Array<{ id: number; name: string }>;
  groups: Array<{ id: number; group_code: string; group_name: string }>;
  initialGroupId?: number | null;
  /** Rooming pre-fill: open the wizard with this room + dates already
   *  chosen — the room is auto-selected once availability loads. */
  initialCheckInDate?: string;
  initialCheckOutDate?: string;
  initialRoomId?: number | null;
  /** Batch C: guest-card «حجز جديد» — this guest starts as primary. */
  initialGuestId?: number | null;
  /** Passed through to OcrScanModal for permission gating (ocr.scan / ocr.approve). */
  user?: UserSession;
  onClose: () => void;
  /** 'refresh' = booking exists, update lists but keep the wizard's
   *  success screen open; 'open' = user chose to open the booking. */
  onCreated: (bookingId: number, action?: 'refresh' | 'open') => void;
}

const CURRENCIES = ['EGP', 'USD', 'EUR', 'SAR', 'AED', 'GBP'];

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

export const BookingWizardModal: React.FC<BookingWizardModalProps> = ({
  open, lang, baseCurrency, ratePlans, bookingSources, corporateAccounts, groups, initialGroupId, initialCheckInDate, initialCheckOutDate, initialRoomId, initialGuestId, user, onClose, onCreated
}) => {
  const ar = lang === 'ar';
  // Track 4 OCR: the wizard may not be passed a session (callers are out
  // of scope for this track) — resolve it via /api/auth/me when needed.
  const [meUser, setMeUser] = useState<UserSession | null>(null);
  useEffect(() => {
    if (!open || user) return;
    apiFetch<{ user: UserSession }>('/api/auth/me').then((d) => setMeUser(d.user)).catch(() => {});
  }, [open, user]);
  const effectiveUser = user || meUser;
  const canScanId = !!effectiveUser?.permissions.includes('ocr.scan');
  const canDiscount = !effectiveUser || effectiveUser.permissions.includes('reservations.discount');
  /** System Admin applies a rate cut immediately (audited, by name);
   * everyone else sends a pending approval request. Unknown user =
   * non-admin (safe default; the server is the real gate). */
  const isSystemAdmin = effectiveUser?.roleCode === 'SYSTEM_ADMIN';
  const todayStr = cairoToday();
  const tomorrowStr = cairoDatePlus(1);

  const [step, setStep] = useState(1);
  // Track 4 OCR (WP-6): scan an ID/passport from the guest step; the
  // confirmed guest is selected as primary automatically (see handleOcrLinked).
  const [ocrOpen, setOcrOpen] = useState(false);
  const [checkIn, setCheckIn] = useState(todayStr);
  const [checkOut, setCheckOut] = useState(tomorrowStr);
  // Guest count sits next to the dates (Muhammad, 2026-12-19): rooms are
  // suggested exact-capacity first, then the next size up.
  const [guestCount, setGuestCount] = useState(2);
  const [availRooms, setAvailRooms] = useState<RoomOption[]>([]);
  const [availSuites, setAvailSuites] = useState<SuiteOption[]>([]);
  const [availLoading, setAvailLoading] = useState(false);
  // D-3 — the wizard is 3 steps, not 7: the dates the availability was
  // last fetched for. If the user edits the dates afterwards, the room
  // list is stale and Next is blocked until they re-check availability
  // (re-fetch clears the selection, so nothing stale can be booked).
  const [fetchedRange, setFetchedRange] = useState<{ in: string; out: string } | null>(null);
  const datesStale = fetchedRange !== null && (fetchedRange.in !== checkIn || fetchedRange.out !== checkOut);
  const nights = Math.max(0, Math.round((new Date(checkOut).getTime() - new Date(checkIn).getTime()) / 86400000));

  // Composite suite choice: WHOLE books every child room at the suite
  // price (server-split); otherwise rooms are booked individually.
  const [suiteChoice, setSuiteChoice] = useState<{ suiteId: number } | null>(null);
  const [suiteId, setSuiteId] = useState<number | null>(null);
  const [suiteMode, setSuiteMode] = useState<'NONE' | 'WHOLE' | 'ROOMS'>('NONE');

  const [stays, setStays] = useState<StayDraft[]>([]);
  const [guests, setGuests] = useState<GuestOption[]>([]);
  const [guestSearch, setGuestSearch] = useState('');
  const [guestSearchError, setGuestSearchError] = useState('');
  const [primaryGuestId, setPrimaryGuestId] = useState<number | null>(null);
  /** Blacklist two-step (same pattern as check-in): first «التالي» tap
   * with a blacklisted guest only arms + warns; the second proceeds.
   * Warn, never hard-block. */
  const [armedBlacklistGuestId, setArmedBlacklistGuestId] = useState<number | null>(null);

  const [ratePlanId, setRatePlanId] = useState<number | null>(null);
  const [halfDayMode, setHalfDayMode] = useState<'NONE' | 'BEFORE' | 'AFTER' | 'BOTH'>('NONE');
  const [bookingSourceId, setBookingSourceId] = useState<number | null>(null);
  const [corpId, setCorpId] = useState<number | null>(null);
  const [groupId, setGroupId] = useState<number | null>(initialGroupId ?? null);
  const [currency, setCurrency] = useState(baseCurrency);
  const [discountType, setDiscountType] = useState<'NONE' | 'PERCENT' | 'FIXED'>('NONE');
  const [discountValue, setDiscountValue] = useState(0);
  // Tax / service charge are OPT-IN per booking: off by default unless
  // the hotel enabled tax_default_on in Settings (then the box starts
  // ticked; reception can still untick). Master switches still gate it.
  const [applyTax, setApplyTax] = useState(false);
  // Configured hotel rates (from /api/settings) — shown in the toggle hint.
  // taxEnabled/serviceEnabled are the hotel-level master switches: when a
  // hotel never charges tax, the toggle is hidden entirely.
  const [taxRates, setTaxRates] = useState<{ tax: number; service: number; taxEnabled: boolean; serviceEnabled: boolean } | null>(null);
  // Channel booking: when the booking source maps to a channel, the stay is
  // priced at the channel rate and the collection mode decides who collects
  // (CHANNEL_COLLECTED = the channel collects; PROPERTY_COLLECTED = pay at property).
  const [channels, setChannels] = useState<{ id: number; code: string; name_ar: string; name_en: string; booking_source_id: number | null; default_collection_mode: string; commission_rate: number }[]>([]);
  const [collectionMode, setCollectionMode] = useState<'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED'>('CHANNEL_COLLECTED');
  const [externalCode, setExternalCode] = useState('');
  // Hotel default deposit % (Settings → booking) — suggested, not forced.
  const [depositPercent, setDepositPercent] = useState(0);
  const selectedChannel = channels.find(c => c.booking_source_id && c.booking_source_id === bookingSourceId) ?? null;
  useEffect(() => {
    if (open) {
      apiFetch<{ channels: any[] }>('/api/channels').then(d => setChannels(d.channels || [])).catch(() => {});
    }
  }, [open]);
  useEffect(() => {
    if (selectedChannel) setCollectionMode(selectedChannel.default_collection_mode === 'PROPERTY_COLLECTED' ? 'PROPERTY_COLLECTED' : 'CHANNEL_COLLECTED');
  }, [selectedChannel?.id]);
  const [notes, setNotes] = useState('');
  // Payment belongs AFTER creation (Muhammad, 2026-12-19): the wizard
  // creates the booking first; the success screen then offers
  // «تحصيل دفعة الآن» / «لاحقًا». Deposit expectation + payment
  // schedule stay editable afterwards in BookingEditModal, and the
  // hotel-default deposit % only prefills the post-booking collection.
  // Per-booking reminder rhythm (days): 1 = every day. A 3-day booking
  // reminded yesterday is not nagged again until the rhythm elapses.
  const [reminderIntervalDays, setReminderIntervalDays] = useState(1);
  // Trusted guest — pays later (e.g. a company will pay, date unknown).
  // The reminder becomes a MANAGER follow-up, never a collection nag;
  // the balance due stays real and visible everywhere.
  const [payLater, setPayLater] = useState(false);
  const [payLaterNote, setPayLaterNote] = useState('');
  // Booking status (migration 053): مؤكد default; قيد الانتظار holds the
  // room but is not confirmed revenue until converted.
  const [bookingStatus, setBookingStatus] = useState<WizardBookingStatus>('CONFIRMED');
  // Extra-bed nightly price (base currency, from availability; 0 = off,
  // stepper hidden entirely).
  const [extraBedPrice, setExtraBedPrice] = useState(0);
  // Draft auto-save: a stored draft awaiting the resume/discard choice.
  // While undecided, auto-save is paused so typing fresh cannot
  // overwrite the draft before the receptionist decides.
  const [pendingDraft, setPendingDraft] = useState<BookingWizardDraft | null>(null);
  // Instant per-room availability check when a room's own dates change:
  // roomId -> conflict message (server remains the truth at confirm).
  const [roomConflicts, setRoomConflicts] = useState<Record<number, string>>({});
  const [roomChecking, setRoomChecking] = useState<Record<number, boolean>>({});
  // Companions: own search + pagination + quick-create (never first-12).
  const [companionSearch, setCompanionSearch] = useState('');
  const [companionResults, setCompanionResults] = useState<GuestOption[]>([]);
  const [companionPage, setCompanionPage] = useState(1);
  const [companionKnown, setCompanionKnown] = useState<Record<number, DraftGuestSnapshot>>({});
  const [companionQuickOpen, setCompanionQuickOpen] = useState(false);
  const [companionQuickName, setCompanionQuickName] = useState('');
  const [companionQuickPhone, setCompanionQuickPhone] = useState('');
  const [companionQuickSaving, setCompanionQuickSaving] = useState(false);
  const [convertingStatus, setConvertingStatus] = useState(false);
  // Tentative deadline settings (batch C) — helper text + success
  // screen. Defaults mirror the server (24h hold / 4h warning).
  const [tentativeHoldHours, setTentativeHoldHours] = useState(24);
  const [checkInNowOpen, setCheckInNowOpen] = useState(false);
  const [checkedInNow, setCheckedInNow] = useState(false);
  const [confirmPrintOpen, setConfirmPrintOpen] = useState(false);

  const [previews, setPreviews] = useState<Record<number, PricingPreview>>({});
  // Whole-suite quote, priced ONCE on the suite total by the server
  // (see /reservations/calculate with suiteMode=WHOLE) — the single
  // source of truth for a whole-suite booking's totals.
  const [suitePreview, setSuitePreview] = useState<PricingPreview | null>(null);
  // A failed price quote must never leave Confirm disabled forever
  // behind «الأسعار بتتحسب...»: Arabic error + retry (bump re-runs).
  const [priceError, setPriceError] = useState('');
  const [priceRetry, setPriceRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  /** Post-booking success screen: the booking EXISTS; payment is an
   *  optional next action here, never a creation step. Carries the
   *  rate-approval notice when a cut went to the manager (§4.4). */
  const [createdBooking, setCreatedBooking] = useState<{
    bookingId: number; bookingNumber: string; stayId?: number;
    guestDue: number; currency: string; channelCollected: boolean;
    approvalNumbers: string[]; approvalMessage: string;
    status: WizardBookingStatus;
    /** Tentative confirmation deadline (migration 054), null when confirmed. */
    tentativeDeadlineAt: string | null;
    stayRooms: Array<{ stayId: number; roomNumber: string }>;
    total: number;
    pending: number;
  } | null>(null);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const [paymentDone, setPaymentDone] = useState(false);
  const [containers, setContainers] = useState<ContainerOption[]>([]);
  // Quick guest creation at the desk (walk-in / phone): name + phone,
  // no leaving the wizard. Full ID data still comes from OCR/guests page.
  const [quickGuestOpen, setQuickGuestOpen] = useState(false);
  const [quickGuestName, setQuickGuestName] = useState('');
  const [quickGuestPhone, setQuickGuestPhone] = useState('');
  const [quickGuestSaving, setQuickGuestSaving] = useState(false);
  /** Standard nightly rate per room, captured from the server preview
   * while no override is typed (rate plan / channel / FX included, in
   * the booking currency) — the reference the cut is measured against. */
  const [standardNightly, setStandardNightly] = useState<Record<number, number>>({});
  /** Typed "إجمالي الليالي" per room (the two-way field). */
  const [roomTotalInput, setRoomTotalInput] = useState<Record<number, string>>({});
  /** Reason for a rate / half-day cut (mandatory for non-admins). */
  const [rateReason, setRateReason] = useState('');

  useEffect(() => {
    if (open) {
      // D-3 — a fresh wizard every time it opens: the old wizard kept
      // the previous booking's step, dates and rooms when reopened, so
      // a second booking started on the old review step.
      setStep(1);
      setCheckIn(initialCheckInDate ?? todayStr);
      setCheckOut(initialCheckOutDate ?? tomorrowStr);
      setGuestCount(2);
      setAvailRooms([]);
      setAvailSuites([]);
      setFetchedRange(null);
      setStays([]);
      setSuiteChoice(null);
      setSuiteId(null);
      setSuiteMode('NONE');
      setGuests([]);
      setGuestSearch('');
      setPrimaryGuestId(null);
      setArmedBlacklistGuestId(null);
      setRatePlanId(null);
      setHalfDayMode('NONE');
      setBookingSourceId(null);
      setCorpId(null);
      setDiscountType('NONE');
      setDiscountValue(0);
      setApplyTax(false);
      setNotes('');
      setReminderIntervalDays(1);
      setPayLater(false);
      setPayLaterNote('');
      setExternalCode('');
      setCollectionMode('CHANNEL_COLLECTED');
      setPreviews({});
      setSuitePreview(null);
      setPriceError('');
      setGuestSearchError('');
      setError('');
      setCreatedBooking(null);
      setPaymentOpen(false);
      setPaymentDone(false);
      setQuickGuestOpen(false);
      setQuickGuestName('');
      setQuickGuestPhone('');
      setStandardNightly({});
      setRoomTotalInput({});
      setRateReason('');
      setGroupId(initialGroupId ?? null);
      setCurrency(baseCurrency);
      setBookingStatus('CONFIRMED');
      setExtraBedPrice(0);
      setRoomConflicts({});
      setRoomChecking({});
      setCompanionSearch('');
      setCompanionResults([]);
      setCompanionPage(1);
      setCompanionKnown({});
      setCompanionQuickOpen(false);
      setCompanionQuickName('');
      setCompanionQuickPhone('');
      setConvertingStatus(false);
      setApplyTax(false);
      setCheckInNowOpen(false);
      setCheckedInNow(false);
      setConfirmPrintOpen(false);
      // Draft auto-save: offer the interrupted booking back (resume /
      // discard banner). Stale (>24h) or empty drafts never appear —
      // loadBookingWizardDraft drops them.
      const storage = bookingWizardDraftStorage();
      setPendingDraft(storage ? loadBookingWizardDraft(storage) : null);
      apiFetch<{ guests: GuestOption[] }>('/api/guests?limit=40').then(d => setGuests(d.guests || [])).catch((e) => setGuestSearchError(errMessage(e)));
      // Batch C preselect: fetch the one guest (he may not be in the
      // first 40) and start him as primary; blacklist warning still
      // applies at the guest step exactly as a manual pick.
      if (initialGuestId) {
        apiFetch<{ guest: GuestOption }>(`/api/guests/${initialGuestId}`)
          .then(d => {
            if (!d.guest) return;
            setGuests(prev => (prev.some(g => g.id === d.guest.id) ? prev : [d.guest, ...prev]));
            setPrimaryGuestId(d.guest.id);
          })
          .catch(() => {});
      }
      apiFetch<{ property?: { tax_rate?: number; service_charge_rate?: number }; taxPolicy?: { taxEnabled: boolean; serviceEnabled: boolean; taxDefaultOn?: boolean }; bookingPolicy?: { depositPercent: number; tentativeHoldHours?: number } }>('/api/settings')
        .then(d => {
          setTaxRates({ tax: d.property?.tax_rate ?? 0, service: d.property?.service_charge_rate ?? 0, taxEnabled: d.taxPolicy?.taxEnabled ?? false, serviceEnabled: d.taxPolicy?.serviceEnabled ?? false });
          // tax_default_on: start ticked only when the hotel opted in
          // AND tax/service themselves are enabled. A resumed draft
          // (setApplyTax(d.applyTax)) still wins over this default.
          if (d.taxPolicy?.taxDefaultOn && (d.taxPolicy.taxEnabled || d.taxPolicy.serviceEnabled)) setApplyTax(true);
          setDepositPercent(d.bookingPolicy?.depositPercent ?? 0);
          if (d.bookingPolicy?.tentativeHoldHours) setTentativeHoldHours(d.bookingPolicy.tentativeHoldHours);
        })
        .catch(() => { setTaxRates(null); setDepositPercent(0); });
    }
  }, [open, initialGroupId, initialCheckInDate, initialCheckOutDate, initialRoomId, initialGuestId, baseCurrency]);

  useEffect(() => {
    if (!open || stays.length === 0) return;
    if (suiteMode === 'WHOLE' && suiteId) return; // suite quote below
    stays.forEach(s => {
      apiFetch<PricingPreview>('/api/reservations/calculate', {
        method: 'POST',
        body: JSON.stringify({
          roomId: s.roomId,
          ratePlanId,
          checkInDate: s.checkInDate,
          checkOutDate: s.checkOutDate,
          nightlyRateOverride: s.nightlyRateOverride,
          extraBeds: clampExtraBeds(s.extraBeds || 0),
          halfDayAmountOverride: halfDayOverrideTotal(s),
          taxExempt: !applyTax,
          halfDayMode,
          // Quote in the booking currency — the server converts the
          // base-currency room rate at the live FX rate.
          currency
        })
      })
        .then(p => {
          setPriceError('');
          setPreviews(prev => ({ ...prev, [s.roomId]: p }));
          // No override typed: this preview IS the standard rate.
          if (s.nightlyRateOverride === undefined) {
            setStandardNightly(prev => (prev[s.roomId] === p.nightlyRate ? prev : { ...prev, [s.roomId]: p.nightlyRate }));
          }
        })
        .catch((e) => setPriceError(errMessage(e)));
    });
  }, [open, stays, ratePlanId, applyTax, halfDayMode, suiteMode, suiteId, currency, priceRetry]);

  useEffect(() => {
    if (!open || suiteMode !== 'WHOLE' || !suiteId || stays.length === 0) { setSuitePreview(null); return; }
    apiFetch<PricingPreview>('/api/reservations/calculate', {
      method: 'POST',
      body: JSON.stringify({
        suiteId,
        suiteMode: 'WHOLE',
        extraBeds: stays.reduce((a, st) => a + clampExtraBeds(st.extraBeds || 0), 0),
        checkInDate: stays[0].checkInDate,
        checkOutDate: stays[0].checkOutDate,
        taxExempt: !applyTax,
        halfDayMode,
        // Quote in the booking currency — the server converts the
        // base-currency suite rate at the live FX rate.
        currency
      })
    })
      .then(p => { setPriceError(''); setSuitePreview(p); })
      .catch((e) => { setSuitePreview(null); setPriceError(errMessage(e)); });
  }, [open, suiteMode, suiteId, stays, applyTax, halfDayMode, currency, priceRetry]);

  // (The early return lives just before the JSX below, NOT here: a hook
  // (the initialRoomId effect) sits after this point, and returning early
  // here would change the hook count between closed/open renders and
  // crash React with "rendered more hooks than during the previous
  // render" every time the wizard opens.)

  // Fast typing at a busy desk must never show a stale search result:
  // only the latest query may write the list.
  const guestSearchSeq = useRef(0);
  const searchGuests = (q: string) => {
    setGuestSearch(q);
    const seq = ++guestSearchSeq.current;
    apiFetch<{ guests: GuestOption[] }>(`/api/guests${q ? `?q=${encodeURIComponent(q)}` : '?limit=40'}`)
      .then(d => { if (guestSearchSeq.current === seq) { setGuests(d.guests || []); setGuestSearchError(''); } })
      .catch((e) => { if (guestSearchSeq.current === seq) setGuestSearchError(errMessage(e)); });
  };

  /** Track 4 OCR (WP-6): an approved scan lands the guest back in the wizard as primary. */
  const handleOcrLinked = (g: OcrConfirmedGuest) => {
    if (!g.guestId) return;
    const opt: GuestOption = {
      id: g.guestId, guest_code: '', full_name: g.fullName, full_name_ar: g.fullNameAr,
      phone: g.phone, id_number: g.idNumber
    };
    setGuests((prev) => (prev.some((x) => x.id === g.guestId) ? prev : [opt, ...prev]));
    // Batch B sequence: the wife's card scan adds her to the guest
    // list but must NEVER replace the primary booking guest. A back
    // scan carries no name/number — it also leaves primary untouched
    // (it is the same guest the front scan already selected).
    if (g.sequenceRole !== 'wife' && g.idNumber) setPrimaryGuestId(g.guestId);
    searchGuests('');
  };

  const canCreateGuest = !effectiveUser || effectiveUser.permissions.includes('guests.manage');
  const canRecordPayment = !effectiveUser || effectiveUser.permissions.includes('payments.record');
  const createQuickGuest = async () => {
    const name = quickGuestName.trim();
    if (!name) { setError(ar ? 'اكتب اسم النزيل أولاً' : 'Enter the guest name first'); return; }
    setQuickGuestSaving(true);
    setError('');
    try {
      const res = await apiFetch<{ guest: GuestOption }>('/api/guests', {
        method: 'POST',
        body: JSON.stringify({ fullName: name, fullNameAr: name, phone: quickGuestPhone.trim() })
      });
      const g = res.guest;
      setGuests(prev => (prev.some(x => x.id === g.id) ? prev : [g, ...prev]));
      setPrimaryGuestId(g.id);
      setQuickGuestOpen(false);
      setQuickGuestName('');
      setQuickGuestPhone('');
    } catch (e: unknown) {
      setError(errMessage(e));
    } finally {
      setQuickGuestSaving(false);
    }
  };

  const fetchAvailability = async (ci: string = checkIn, co: string = checkOut, preselectRoomId?: number, opts?: { preserveStays?: boolean }) => {
    if (co <= ci) {
      setError(ar ? 'تاريخ المغادرة يجب أن يكون بعد تاريخ الوصول' : 'Check-out must be after check-in');
      return;
    }
    setError('');
    setAvailLoading(true);
    try {
      const res = await apiFetch<{ rooms: RoomOption[]; suites: SuiteOption[]; extraBedPrice?: number }>(`/api/reservations/availability?checkInDate=${ci}&checkOutDate=${co}`);
      setAvailRooms(res.rooms || []);
      setAvailSuites(res.suites || []);
      setFetchedRange({ in: ci, out: co });
      setRoomConflicts({});
      // Extra-bed price rides along (0 = off). If it was switched off
      // since a draft was saved, beds are stripped so creation can
      // never hit EXTRA_BED_DISABLED from a resumed draft.
      const bedPrice = Number(res.extraBedPrice) || 0;
      setExtraBedPrice(bedPrice);
      if (opts?.preserveStays) {
        // Draft resume: keep the chosen rooms that are STILL available
        // for the draft dates; anything taken meanwhile is dropped
        // with a clear notice, never silently booked.
        const availableIds = new Set((res.rooms || []).map(r => r.id));
        // A whole suite resumed after one of its rooms was taken can
        // no longer be priced as a suite — drop it whole (with the
        // notice below) rather than keep split rates on part of it.
        const chosenSuite = suiteChoice ? (res.suites || []).find(su => su.id === suiteChoice.suiteId) : null;
        const suiteBroken = suiteMode === 'WHOLE' && (!chosenSuite || !chosenSuite.available);
        const brokenSuiteRoomIds = new Set((chosenSuite?.children || []).map(c => c.room_id));
        if (suiteBroken) { setSuiteChoice(null); setSuiteId(null); setSuiteMode('NONE'); }
        setStays(prev => {
          let kept = prev.filter(st => availableIds.has(st.roomId) && !(suiteBroken && (brokenSuiteRoomIds.size === 0 || brokenSuiteRoomIds.has(st.roomId))));
          const dropped = prev.length - kept.length;
          if (bedPrice <= 0) kept = kept.map(st => ({ ...st, extraBeds: 0 }));
          if (dropped > 0) {
            setError(ar
              ? `تنبيه: ${dropped} غرفة من المسودة لم تعد متاحة في هذه التواريخ وتم حذفها — اختر بديلاً من القائمة.`
              : `Note: ${dropped} room(s) from the draft are no longer available for these dates and were removed — pick a replacement from the list.`);
          }
          return kept;
        });
      } else {
        setStays([]);
        setSuiteChoice(null);
        setSuiteId(null);
        setSuiteMode('NONE');
      }
      // Rooming pre-fill: auto-select the room the wizard was opened
      // for (it is in the available list or the server refused it —
      // either way the list on screen is the truth).
      if (preselectRoomId) {
        const target = (res.rooms || []).find((r) => r.id === preselectRoomId);
        if (target) {
          if (target.suite_id) { setSuiteId(target.suite_id); setSuiteMode('ROOMS'); }
          setStays([{
            roomId: target.id,
            roomNumber: target.room_number,
            roomTypeName: ar ? target.room_type_name_ar : target.room_type_name_en,
            checkInDate: ci,
            checkOutDate: co,
            adults: 1,
            children: 0,
            guestIds: []
          }]);
        }
      }
      // D-3: step 1 IS dates + rooms — the room list appears on this
      // same step, the wizard does not advance.
    } catch (e: unknown) {
      setError(errMessage(e));
    } finally {
      setAvailLoading(false);
    }
  };

  // Availability loads by itself when the wizard opens (walk-in at the
  // desk: no extra «عرض الغرف» tap), pre-selecting the rooming room
  // when the wizard was opened for one.
  useEffect(() => {
    if (!open) return;
    fetchAvailability(initialCheckInDate ?? todayStr, initialCheckOutDate ?? tomorrowStr, initialRoomId ?? undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Dates edited before any room is picked: refresh the list by itself.
  // Once rooms are selected we never auto-clear them — the stale-dates
  // warning asks the receptionist to re-check explicitly.
  useEffect(() => {
    if (!open || step !== 1 || !datesStale || stays.length > 0 || availLoading) return;
    const t = setTimeout(() => { fetchAvailability(checkIn, checkOut); }, 450);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, step, datesStale, stays.length, checkIn, checkOut]);

  /** Split the whole-suite nightly rate across its children, to the cent. */
  const splitSuiteRate = (wholeRate: number, count: number): number[] => {
    const per = Math.floor((Math.round(wholeRate * 100) / 100 / count) * 100) / 100;
    const rates = Array.from({ length: count }, () => per);
    const remainder = Math.round((wholeRate - per * count) * 100) / 100;
    if (rates.length > 0) rates[rates.length - 1] = Math.round((rates[rates.length - 1] + remainder) * 100) / 100;
    return rates;
  };

  const chooseWholeSuite = (suite: SuiteOption) => {
    if (!suite.available) return;
    const rates = splitSuiteRate(suite.whole_rate, suite.children.length);
    setSuiteChoice({ suiteId: suite.id });
    setSuiteId(suite.id);
    setSuiteMode('WHOLE');
    setStays(
      suite.children.map((c, idx) => ({
        roomId: c.room_id,
        roomNumber: c.room_number,
        roomTypeName: ar ? c.room_type_name_ar : c.room_type_name_en,
        checkInDate: checkIn,
        checkOutDate: checkOut,
        adults: 1,
        children: 0,
        nightlyRateOverride: rates[idx],
        guestIds: []
      }))
    );
  };

  const clearWholeSuite = () => {
    setSuiteChoice(null);
    setSuiteId(null);
    setSuiteMode('NONE');
    setStays([]);
  };

  const toggleRoom = (r: RoomOption) => {
    // Picking a room individually out of a chosen whole suite breaks the
    // suite apart — clear the whole-suite choice first.
    if (suiteChoice && r.suite_id === suiteChoice.suiteId) {
      clearWholeSuite();
    }
    setStays(prev => {
      const exists = prev.find(s => s.roomId === r.id);
      if (exists) {
        const next = prev.filter(s => s.roomId !== r.id);
        if (next.length === 0 && suiteMode === 'ROOMS') { setSuiteId(null); setSuiteMode('NONE'); }
        return next;
      }
      if (r.suite_id) { setSuiteId(r.suite_id); setSuiteMode('ROOMS'); }
      return [
        ...prev,
        {
          roomId: r.id,
          roomNumber: r.room_number,
          roomTypeName: ar ? r.room_type_name_ar : r.room_type_name_en,
          checkInDate: checkIn,
          checkOutDate: checkOut,
          // Pre-fill occupancy from the requested guest count, capped by
          // the room's adult capacity; per-room config stays editable.
          adults: Math.max(1, Math.min(guestCount, r.max_adults || guestCount)),
          children: 0,
          guestIds: []
        }
      ];
    });
  };

  const updateStay = (roomId: number, patch: Partial<StayDraft>) => {
    setStays(prev => prev.map(s => (s.roomId === roomId ? { ...s, ...patch } : s)));
  };

  const toggleStayGuest = (roomId: number, gId: number) => {
    setStays(prev =>
      prev.map(s => {
        if (s.roomId !== roomId) return s;
        const has = s.guestIds.includes(gId);
        return { ...s, guestIds: has ? s.guestIds.filter(x => x !== gId) : [...s.guestIds, gId] };
      })
    );
  };

  // ---- Draft auto-save (device-local, debounced) ----
  // Saved as the receptionist types; cleared on successful creation
  // and on explicit discard. Paused while a stored draft awaits the
  // resume/discard choice, and after creation (success screen).
  useEffect(() => {
    if (!open || createdBooking || pendingDraft) return;
    const storage = bookingWizardDraftStorage();
    if (!storage) return;
    const t = setTimeout(() => {
      const primary = guests.find(g => g.id === primaryGuestId) || null;
      const draft: BookingWizardDraft = {
        version: 1,
        savedAt: Date.now(),
        step,
        checkIn,
        checkOut,
        guestCount,
        stays: stays.map(st => ({ ...st, extraBeds: clampExtraBeds(st.extraBeds || 0) })),
        suiteChoice,
        suiteId,
        suiteMode,
        primaryGuestId,
        primaryGuest: primary
          ? { id: primary.id, name: primary.full_name_ar || primary.full_name, phone: primary.phone || '' }
          : null,
        companionGuests: Object.values(companionKnown),
        ratePlanId,
        halfDayMode,
        bookingSourceId,
        corpId,
        groupId,
        currency,
        discountType,
        discountValue,
        applyTax,
        collectionMode,
        externalCode,
        notes,
        reminderIntervalDays,
        payLater,
        payLaterNote,
        bookingStatus,
        rateReason,
      };
      // Only real work is stored; an untouched wizard leaves no draft.
      if (draftHasContent(draft)) saveBookingWizardDraft(storage, draft);
    }, 600);
    return () => clearTimeout(t);
  }, [open, createdBooking, pendingDraft, step, checkIn, checkOut, guestCount, stays, suiteChoice, suiteId, suiteMode, primaryGuestId, guests, companionKnown, ratePlanId, halfDayMode, bookingSourceId, corpId, groupId, currency, discountType, discountValue, applyTax, collectionMode, externalCode, notes, reminderIntervalDays, payLater, payLaterNote, bookingStatus, rateReason]);

  const discardDraft = () => {
    const storage = bookingWizardDraftStorage();
    if (storage) clearBookingWizardDraft(storage);
    setPendingDraft(null);
  };

  const resumeDraft = async () => {
    const d = pendingDraft;
    if (!d) return;
    setPendingDraft(null);
    setCheckIn(d.checkIn);
    setCheckOut(d.checkOut);
    setGuestCount(d.guestCount);
    setStays(d.stays.map(st => ({ ...st })));
    setSuiteChoice(d.suiteChoice);
    setSuiteId(d.suiteId);
    setSuiteMode(d.suiteMode);
    setPrimaryGuestId(d.primaryGuestId);
    setRatePlanId(d.ratePlanId);
    setHalfDayMode(d.halfDayMode);
    setBookingSourceId(d.bookingSourceId);
    setCorpId(d.corpId);
    setGroupId(d.groupId);
    if (d.currency) setCurrency(d.currency);
    setDiscountType(d.discountType);
    setDiscountValue(d.discountValue);
    setApplyTax(d.applyTax);
    setCollectionMode(d.collectionMode);
    setExternalCode(d.externalCode);
    setNotes(d.notes);
    setReminderIntervalDays(d.reminderIntervalDays);
    setPayLater(d.payLater);
    setPayLaterNote(d.payLaterNote);
    setBookingStatus(normalizeBookingStatus(d.bookingStatus));
    setRateReason(d.rateReason);
    const known: Record<number, DraftGuestSnapshot> = {};
    d.companionGuests.forEach(g => { known[g.id] = g; });
    setCompanionKnown(known);
    // Make sure the primary guest is displayable even if the fresh
    // guest list does not contain them yet (name/phone snapshot only).
    if (d.primaryGuest) {
      const snap = d.primaryGuest;
      setGuests(prev => (prev.some(g => g.id === snap.id)
        ? prev
        : [{ id: snap.id, guest_code: '', full_name: snap.name, full_name_ar: snap.name, phone: snap.phone, id_number: '' }, ...prev]));
    }
    setStep(d.stays.length > 0 ? d.step : 1);
    setError('');
    // Re-verify the draft rooms against live availability for the
    // draft dates (taken rooms drop out with a notice).
    await fetchAvailability(d.checkIn, d.checkOut, undefined, { preserveStays: true });
  };

  // ---- Companions: search by name/phone, paginated, quick-create ----
  const companionSearchSeq = useRef(0);
  const searchCompanions = (q: string) => {
    setCompanionSearch(q);
    setCompanionPage(1);
    const seq = ++companionSearchSeq.current;
    apiFetch<{ guests: GuestOption[] }>(`/api/guests${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : '?limit=40'}`)
      .then(d => {
        if (companionSearchSeq.current !== seq) return;
        const list = d.guests || [];
        setCompanionResults(list);
        setCompanionKnown(prev => {
          const next = { ...prev };
          list.forEach(g => { next[g.id] = { id: g.id, name: g.full_name_ar || g.full_name, phone: g.phone || '' }; });
          return next;
        });
      })
      .catch(() => {});
  };
  const createQuickCompanion = async () => {
    const name = companionQuickName.trim();
    if (!name) { setError(ar ? 'اكتب اسم المرافق أولاً' : 'Enter the companion name first'); return; }
    setCompanionQuickSaving(true);
    setError('');
    try {
      const res = await apiFetch<{ guest: GuestOption }>('/api/guests', {
        method: 'POST',
        body: JSON.stringify({ fullName: name, fullNameAr: name, phone: companionQuickPhone.trim() })
      });
      const g = res.guest;
      setCompanionKnown(prev => ({ ...prev, [g.id]: { id: g.id, name: g.full_name_ar || g.full_name, phone: g.phone || '' } }));
      setCompanionResults(prev => (prev.some(x => x.id === g.id) ? prev : [g, ...prev]));
      setCompanionPage(1);
      // Assign straight to the first room — reception can move them
      // with the room chips; one less tap at a busy desk.
      if (stays.length > 0 && !stays[0].guestIds.includes(g.id)) toggleStayGuest(stays[0].roomId, g.id);
      setCompanionQuickOpen(false);
      setCompanionQuickName('');
      setCompanionQuickPhone('');
    } catch (e: unknown) {
      setError(errMessage(e));
    } finally {
      setCompanionQuickSaving(false);
    }
  };

  // ---- Instant availability check for a room's own dates ----
  // Debounced server check the moment a stay's dates differ from the
  // fetched range: a conflict shows on that room card immediately
  // instead of failing at confirm. The server still decides at create.
  const roomCheckSeq = useRef<Record<number, number>>({});
  useEffect(() => {
    if (!open || step !== 1 || stays.length === 0 || !fetchedRange) return;
    const timers: ReturnType<typeof setTimeout>[] = [];
    stays.forEach(st => {
      if (st.checkInDate === fetchedRange.in && st.checkOutDate === fetchedRange.out) {
        setRoomConflicts(prev => {
          if (!(st.roomId in prev)) return prev;
          const next = { ...prev };
          delete next[st.roomId];
          return next;
        });
        return;
      }
      if (st.checkOutDate <= st.checkInDate) {
        setRoomConflicts(prev => ({ ...prev, [st.roomId]: ar ? 'تاريخ المغادرة يجب أن يكون بعد الوصول لهذه الغرفة' : 'Check-out must be after check-in for this room' }));
        return;
      }
      const seq = (roomCheckSeq.current[st.roomId] || 0) + 1;
      roomCheckSeq.current[st.roomId] = seq;
      timers.push(setTimeout(() => {
        setRoomChecking(prev => ({ ...prev, [st.roomId]: true }));
        apiFetch<{ rooms: RoomOption[] }>(`/api/reservations/availability?checkInDate=${st.checkInDate}&checkOutDate=${st.checkOutDate}`)
          .then(res => {
            if (roomCheckSeq.current[st.roomId] !== seq) return;
            const free = (res.rooms || []).some(r => r.id === st.roomId);
            setRoomConflicts(prev => {
              const next = { ...prev };
              if (free) delete next[st.roomId];
              else next[st.roomId] = ar
                ? `الغرفة #${st.roomNumber} محجوزة في جزء من هذه التواريخ (${st.checkInDate} ← ${st.checkOutDate}) — غيّر التواريخ أو اختر غرفة تانية`
                : `Room #${st.roomNumber} is booked for part of these dates (${st.checkInDate} → ${st.checkOutDate}) — change the dates or pick another room`;
              return next;
            });
          })
          .catch(() => { /* network hiccup: no verdict, server decides at confirm */ })
          .finally(() => {
            if (roomCheckSeq.current[st.roomId] === seq) {
              setRoomChecking(prev => ({ ...prev, [st.roomId]: false }));
            }
          });
      }, 500));
    });
    return () => timers.forEach(clearTimeout);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, step, stays, fetchedRange]);

  const hasRoomConflict = Object.keys(roomConflicts).length > 0;

  /** Extra-bed stepper shared by room configuration (step 1) and the
   *  price card (step 2). Rendered only when the hotel priced beds. */
  const extraBedStepper = (s: StayDraft) => {
    if (extraBedPrice <= 0) return null;
    const beds = clampExtraBeds(s.extraBeds || 0);
    const n = Math.max(0, Math.round((new Date(s.checkOutDate).getTime() - new Date(s.checkInDate).getTime()) / 86400000));
    const previewPrice = previews[s.roomId]?.extraBedPrice;
    return (
      <div className="flex flex-wrap items-center gap-2 px-2.5 py-2 rounded-lg bg-sky-50 dark:bg-sky-900/20 border border-sky-200 dark:border-sky-800 text-xs">
        <span className="font-bold text-sky-800 dark:text-sky-200">
          {ar ? 'سرير إضافي' : 'Extra bed'} — {fmtMoney(previewPrice ?? extraBedPrice, previewPrice !== undefined ? currency : baseCurrency)}{ar ? ' /ليلة' : ' /night'}
        </span>
        <span className="flex items-center gap-1">
          <button type="button" aria-label={ar ? 'تقليل الأسرّة الإضافية' : 'Fewer extra beds'} disabled={beds <= 0}
            onClick={() => updateStay(s.roomId, { extraBeds: clampExtraBeds(beds - 1) })}
            className="btn-secondary px-2 py-1 cursor-pointer disabled:opacity-40"><Minus className="w-3.5 h-3.5" /></button>
          <strong className="w-6 text-center">{beds}</strong>
          <button type="button" aria-label={ar ? 'زيادة الأسرّة الإضافية' : 'More extra beds'} disabled={beds >= 10}
            onClick={() => updateStay(s.roomId, { extraBeds: clampExtraBeds(beds + 1) })}
            className="btn-secondary px-2 py-1 cursor-pointer disabled:opacity-40"><Plus className="w-3.5 h-3.5" /></button>
        </span>
        {beds > 0 && (
          <span className="text-sky-700 dark:text-sky-300 font-semibold">
            {ar ? `+${beds} مكان نوم • الإجمالي ${fmtMoney(previews[s.roomId]?.extraBedAmount ?? beds * extraBedPrice * n, previews[s.roomId]?.extraBedAmount !== undefined ? currency : baseCurrency)}` : `+${beds} sleeping place(s) • total ${fmtMoney(previews[s.roomId]?.extraBedAmount ?? beds * extraBedPrice * n, previews[s.roomId]?.extraBedAmount !== undefined ? currency : baseCurrency)}`}
          </span>
        )}
      </div>
    );
  };

  // Totals: for a whole-suite booking the suite quote (priced once on the
  // suite total) is the source of truth; otherwise the per-room previews.
  // Tax/service are OPT-IN (applyTax): when off, tax and service are 0
  // and their lines are hidden — the total is just the room subtotal.
  const isWholeSuite = suiteMode === 'WHOLE' && suitePreview !== null;
  const roomsSubtotal = isWholeSuite
    ? suitePreview.subtotalRoom
    : stays.reduce((acc, s) => acc + (previews[s.roomId]?.subtotalRoom || 0), 0);
  const taxTotal = isWholeSuite
    ? suitePreview.taxAmount
    : stays.reduce((acc, s) => acc + (previews[s.roomId]?.taxAmount || 0), 0);
  const serviceTotal = isWholeSuite
    ? suitePreview.serviceCharge
    : stays.reduce((acc, s) => acc + (previews[s.roomId]?.serviceCharge || 0), 0);
  const cityTaxTotal = isWholeSuite
    ? (suitePreview.cityTaxAmount || 0)
    : stays.reduce((acc, s) => acc + (previews[s.roomId]?.cityTaxAmount || 0), 0);
  const rawTotal = Math.round((roomsSubtotal + taxTotal + serviceTotal + cityTaxTotal) * 100) / 100;
  // Half-day is priced by the server (same hotel_settings.half_day_percent
  // policy as the edit flow) and shown separately from the nights.
  const halfDayTotal = isWholeSuite
    ? (suitePreview.halfDayAmount || 0)
    : stays.reduce((acc, s) => acc + (previews[s.roomId]?.halfDayAmount || 0), 0);
  // Extra beds: own breakdown line «سرير إضافي» (like half-day, no
  // tax), priced by the server preview so FX matches the saved folio.
  const extraBedTotal = isWholeSuite
    ? (suitePreview.extraBedAmount || 0)
    : stays.reduce((acc, s) => acc + (previews[s.roomId]?.extraBedAmount || 0), 0);
  const totalExtraBeds = stays.reduce((acc, s) => acc + clampExtraBeds(s.extraBeds || 0), 0);
  const extraBedDisabled = totalExtraBeds > 0 && (isWholeSuite
    ? Boolean(suitePreview.extraBedDisabled)
    : stays.some(s => previews[s.roomId]?.extraBedDisabled));
  const grossTotal = Math.round((rawTotal + halfDayTotal + extraBedTotal) * 100) / 100;
  const discountAmt = discountType === 'PERCENT' ? Math.round((grossTotal * discountValue) / 100 * 100) / 100 : discountType === 'FIXED' ? discountValue : 0;
  const netTotal = Math.max(0, Math.round((grossTotal - discountAmt) * 100) / 100);

  // ---- Nightly ↔ total (two-way) + half-day + per-day table ----
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const stayNights = (s: StayDraft) =>
    Math.max(0, Math.round((new Date(s.checkOutDate).getTime() - new Date(s.checkInDate).getTime()) / 86400000));
  /** Standard rate for the stay: server preview (no override) first,
   * else the catalogue base when the booking is in base currency. */
  const stayStandard = (s: StayDraft): number | null => {
    if (standardNightly[s.roomId] !== undefined) return standardNightly[s.roomId];
    if (currency === baseCurrency) {
      const room = availRooms.find(r => r.id === s.roomId);
      if (room) return room.base_rate;
    }
    return null;
  };
  const effectiveNightly = (s: StayDraft): number => {
    if (s.nightlyRateOverride !== undefined) return s.nightlyRateOverride;
    return previews[s.roomId]?.nightlyRate ?? stayStandard(s) ?? 0;
  };
  const stayIsCut = (s: StayDraft): boolean => {
    if (isWholeSuite) return false;
    const base = stayStandard(s);
    return base != null && effectiveNightly(s) < base - 0.005;
  };
  const anyCut = stays.some(stayIsCut);
  const hdSlots = halfDayMode === 'BOTH' ? 2 : halfDayMode === 'NONE' ? 0 : 1;
  const halfDayDefaultPerSlot = (s: StayDraft): number =>
    hdSlots > 0 ? round2((previews[s.roomId]?.halfDayAmount || 0) / hdSlots) : 0;
  /** Explicit half-day TOTAL for the stay (sum of the enabled slots),
   * or undefined when untouched — the server then uses its default. */
  const halfDayOverrideTotal = (s: StayDraft): number | undefined => {
    if (!s.halfDayOverride || hdSlots === 0 || isWholeSuite) return undefined;
    const def = halfDayDefaultPerSlot(s);
    const before = halfDayMode === 'BEFORE' || halfDayMode === 'BOTH' ? (s.halfDayOverride.before ?? def) : 0;
    const after = halfDayMode === 'AFTER' || halfDayMode === 'BOTH' ? (s.halfDayOverride.after ?? def) : 0;
    return round2(before + after);
  };
  const anyHalfDayCut = stays.some(s => {
    const ov = halfDayOverrideTotal(s);
    const defTotal = previews[s.roomId]?.halfDayAmount || 0;
    return ov !== undefined && ov < defTotal - 0.005;
  });
  /** A cut of any kind needs a reason from a non-admin. */
  const needsRateReason = anyCut || anyHalfDayCut;
  const setNightly = (roomId: number, value: number) => {
    const s = stays.find(x => x.roomId === roomId);
    if (!s) return;
    const v = round2(Math.max(0, value));
    updateStay(roomId, { nightlyRateOverride: v });
    setRoomTotalInput(prev => ({ ...prev, [roomId]: String(round2(v * stayNights(s))) }));
  };
  const setStayTotal = (roomId: number, text: string) => {
    const s = stays.find(x => x.roomId === roomId);
    if (!s) return;
    setRoomTotalInput(prev => ({ ...prev, [roomId]: text }));
    const total = Number(text);
    const n = stayNights(s);
    if (Number.isFinite(total) && total >= 0 && n > 0) updateStay(roomId, { nightlyRateOverride: round2(total / n) });
  };
  const resetStayRate = (roomId: number) => {
    updateStay(roomId, { nightlyRateOverride: undefined });
    setRoomTotalInput(prev => { const next = { ...prev }; delete next[roomId]; return next; });
  };
  const setHalfDaySlot = (roomId: number, slot: 'before' | 'after', value: number) => {
    const s = stays.find(x => x.roomId === roomId);
    if (!s) return;
    updateStay(roomId, { halfDayOverride: { ...(s.halfDayOverride || {}), [slot]: round2(Math.max(0, value)) } });
  };
  // Receptionist-eye guards: previews must be in before totals are
  // trusted, capacity shortfall is warned (never silently booked
  // undersized), and a mistyped discount is caught here.
  const previewsReady = stays.length > 0 && (isWholeSuite || stays.every(st => previews[st.roomId] !== undefined));
  // Effective capacity includes +1 per extra bed, so adding a bed
  // visibly closes the shortfall warning.
  const selectedCapacities = isWholeSuite
    ? [capacityWithExtraBeds(roomCapacity(availSuites.find(su => su.id === suiteChoice?.suiteId) || { max_adults: 0, max_children: 0 }), totalExtraBeds)]
    : stays.map(st => {
        const room = availRooms.find(r => r.id === st.roomId);
        return capacityWithExtraBeds(room ? roomCapacity(room) : st.adults + st.children, st.extraBeds || 0);
      });
  const shortfall = stays.length > 0 ? capacityShortfall(guestCount, selectedCapacities) : 0;
  const discountIssue = discountProblem(discountType, discountValue, grossTotal);
  const discountIssueText = discountIssue === 'PERCENT_OVER_100'
    ? (ar ? 'نسبة الخصم لا يمكن أن تتجاوز 100%' : 'Discount percent cannot exceed 100%')
    : discountIssue === 'FIXED_OVER_TOTAL'
      ? (ar ? 'قيمة الخصم أكبر من إجمالي الحجز — راجع الرقم' : 'Discount is larger than the booking total — check the number')
      : discountIssue === 'NEGATIVE'
        ? (ar ? 'الخصم لا يمكن أن يكون سالباً' : 'Discount cannot be negative')
        : '';
  const selectedGuest = guests.find(g => g.id === primaryGuestId) || null;
  const wizardDirty = !createdBooking && (stays.length > 0 || primaryGuestId !== null || notes.trim() !== '' || discountValue > 0);
  const requestClose = () => {
    if (wizardDirty && !window.confirm(ar ? 'عندك حجز لسه ما اتحفظش — هيتخزن كمسودة على الجهاز ده وتقدر تكمله لما تفتح المعالج تاني. تقفل دلوقتي؟' : 'This booking is not saved yet — it stays as a draft on this device and you can resume it when you reopen the wizard. Close now?')) return;
    onClose();
  };
  /** One-tap «تأكيد الحجز الآن» for a tentative booking, straight
   *  from the success screen (convert endpoint, reservations.edit). */
  const confirmTentativeNow = async () => {
    if (!createdBooking || createdBooking.status !== 'TENTATIVE') return;
    setConvertingStatus(true);
    setError('');
    try {
      await apiFetch(`/api/reservations/bookings/${createdBooking.bookingId}/status`, {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ status: 'CONFIRMED' })
      });
      setCreatedBooking(prev => (prev ? { ...prev, status: 'CONFIRMED', tentativeDeadlineAt: null } : prev));
      setBookingStatus('CONFIRMED');
      onCreated(createdBooking.bookingId, 'refresh');
    } catch (e: unknown) {
      setError(errMessage(e));
    } finally {
      setConvertingStatus(false);
    }
  };
  const openCollectNow = async () => {
    if (containers.length === 0) {
      try { setContainers(await fetchContainers()); } catch { /* modal shows its own container guidance */ }
    }
    setPaymentOpen(true);
  };

  const handleConfirm = async () => {
    if (!primaryGuestId) { setError(ar ? 'اختر النزيل الرئيسي' : 'Select primary guest'); return; }
    if (selectedGuest?.is_blacklisted && armedBlacklistGuestId !== selectedGuest.id) {
      setArmedBlacklistGuestId(selectedGuest.id);
      setStep(2);
      setError(ar ? '⚠ هذا الضيف في القائمة السوداء — راجع السبب، واضغط «التالي» مرة أخرى للمتابعة رغم التحذير.' : '⚠ This guest is blacklisted — check the reason, then press Next again to continue.');
      return;
    }
    if (stays.length === 0) { setError(ar ? 'اختر غرفة واحدة على الأقل' : 'Select at least one room'); return; }
    if (discountIssue) { setError(discountIssueText); return; }
    if (!previewsReady) { setError(priceError ? (ar ? `تعذّر حساب الأسعار — ${priceError} اضغط «إعادة حساب الأسعار».` : `Price calculation failed — ${priceError}`) : (ar ? 'الأسعار لسه بتتحسب — استنى لحظة ثم أكّد' : 'Prices are still calculating — wait a moment, then confirm')); return; }
    if (extraBedDisabled) {
      setError(ar ? 'السرير الإضافي غير مفعّل حالياً (سعره 0 في الإعدادات) — شيل الأسرّة الإضافية أو حدّد سعرها من الإعدادات ← الحجز' : 'Extra beds are currently disabled (price 0 in settings) — remove the extra beds or set their price in Settings → Booking');
      return;
    }
    if (hasRoomConflict) {
      setError(ar ? 'في غرفة تواريخها متعارضة مع حجز تاني — راجع التنبيه على بطاقة الغرفة في الخطوة الأولى' : 'A room conflicts with another booking for its dates — see the warning on the room card in step 1');
      return;
    }
    if (needsRateReason && !isSystemAdmin && !rateReason.trim()) {
      setError(ar ? 'سبب خفض السعر إجباري — اكتبه أسفل سعر الليلة قبل التأكيد' : 'A reason for the rate cut is required — write it under the nightly rate before confirming');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const res = await apiFetch<{
        bookingId: number;
        bookingNumber?: string;
        tentativeDeadlineAt?: string | null;
        stays?: Array<{ id?: number; roomNumber?: string }>;
        financials?: { guestDue?: number; balanceDue: number; pendingApprovalAmount?: number; pendingCoveredDue?: number; totalAmount?: number };
        approvalRequired?: boolean;
        rateApprovals?: Array<{ approvalRequestNumber?: string }>;
        message?: string;
        queuedOffline?: boolean;
        offlineOpId?: string;
      }>('/api/reservations/bookings', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
          status: normalizeBookingStatus(bookingStatus),
          primaryGuestId,
          bookingGroupId: groupId,
          bookingSourceId,
          channelId: selectedChannel ? selectedChannel.id : null,
          collectionMode: selectedChannel ? collectionMode : undefined,
          externalReservationCode: selectedChannel && externalCode.trim() ? externalCode.trim() : undefined,
          corporateAccountId: corpId,
          ratePlanId,
          currency,
          discountType,
          discountValue,
          taxExempt: !applyTax,
          depositExpected: 0,
          notes,
          halfDayMode,
          paymentSchedule: 'FULL',
          reminderIntervalDays,
          payLater,
          payLaterNote: payLater ? payLaterNote.trim() : '',
          suiteId,
          suiteMode,
          reason: rateReason.trim() || undefined,
          stays: stays.map(s => ({
            roomId: s.roomId,
            checkInDate: s.checkInDate,
            checkOutDate: s.checkOutDate,
            ratePlanId,
            adults: s.adults,
            children: s.children,
            nightlyRateOverride: s.nightlyRateOverride,
            // The standard rate quoted to the guest: if it changed
            // while this booking sat in the offline queue, the server
            // refuses with PRICE_CHANGED instead of silently
            // repricing (QA 2026-12-26).
            quotedNightlyRate: s.nightlyRateOverride === undefined && !isWholeSuite
              ? previews[s.roomId]?.nightlyRate : undefined,
            extraBeds: clampExtraBeds(s.extraBeds || 0),
            halfDayAmountOverride: halfDayOverrideTotal(s),
            guestIds: s.guestIds
          }))
        })
      });
      if (isQueuedOffline(res)) {
        // Offline: saved on this device, NOT server-confirmed. Clear
        // the draft (the queue owns it now) and say so plainly.
        const ds = bookingWizardDraftStorage();
        if (ds) clearBookingWizardDraft(ds);
        window.alert(ar
          ? 'غير متصل — الحجز اتحفظ على الجهاز ده وهتتزامن تلقائيًا أول ما الاتصال يرجع. لسه ما اتأكدش من الخادم، ولو الغرفة اتحجزت في النص هيظهر تعارض محتاج قرارك في الشريط اللي فوق.'
          : 'Offline — booking saved on this device and will sync automatically. Not server-confirmed yet.');
        onClose();
        return;
      }
      // Booking first, payment after: land on the success screen
      // (collect now / open booking / later) instead of closing.
      const approvalNumbers = (res.rateApprovals || []).map(a => a.approvalRequestNumber || '').filter(Boolean);
      const approvalMessage = res.approvalRequired
        ? (res.message || (ar
            ? 'تم إنشاء الحجز بالسعر الأساسي، وطُلب خفض السعر بانتظار اعتماد المدير.'
            : 'The booking was created at the standard rate; a rate-reduction request awaits manager approval.'))
        : (needsRateReason && !isSystemAdmin)
          ? (ar
              ? 'تم إنشاء الحجز. لم يرد من الخادم تأكيد بأن خفض السعر أُرسل للاعتماد — راجع مركز الاعتماد وتأكد من وجود الطلب قبل اعتبار السعر المخفّض ساريًا.'
              : 'Booking created. The server did not confirm that the rate cut was sent for approval — check the Approvals Center to confirm the request exists before treating the reduced rate as in force.')
          : '';
      // Booking exists — the draft has served its purpose.
      const draftStorage = bookingWizardDraftStorage();
      if (draftStorage) clearBookingWizardDraft(draftStorage);
      setCreatedBooking({
        status: normalizeBookingStatus(bookingStatus),
        bookingId: res.bookingId,
        bookingNumber: res.bookingNumber || `#${res.bookingId}`,
        stayId: res.stays?.[0]?.id,
        guestDue: guestDueOf(res.financials) || netTotal,
        currency,
        channelCollected: Boolean(selectedChannel) && collectionMode === 'CHANNEL_COLLECTED',
        approvalNumbers,
        approvalMessage,
        tentativeDeadlineAt: res.tentativeDeadlineAt ?? null,
        stayRooms: (res.stays || [])
          .filter((st) => st.id)
          .map((st, i) => ({ stayId: Number(st.id), roomNumber: String(st.roomNumber || stays[i]?.roomNumber || '') })),
        total: res.financials?.totalAmount ?? netTotal,
        pending: res.financials?.pendingApprovalAmount || 0
      });
      onCreated(res.bookingId, 'refresh');
    } catch (e: unknown) {
      setError(errMessage(e));
    } finally {
      setSaving(false);
    }
  };

  // D-3 — 3 steps: Dates & Rooms, Guest & Pricing, Review & Confirm.
  // (Was 7: Dates / Available / Rooms config / Guests / Pricing /
  // Review / Confirm — the same fields, grouped, with the price
  // summary pinned above the body on every step.)
  const stepsList = ar
    ? ['التواريخ والغرف', 'النزيل والأسعار', 'المراجعة والتأكيد']
    : ['Dates & Rooms', 'Guest & Pricing', 'Review & Confirm'];

  if (!open) return null;

  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-4xl max-h-[96dvh] flex flex-col shadow-2xl">
        {/* Header */}
        <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div>
            <h3 className="font-extrabold text-base text-slate-900 dark:text-white">{createdBooking ? (ar ? 'تم إنشاء الحجز' : 'Booking created') : (ar ? 'إنشاء حجز جديد' : 'Create New Reservation')}</h3>
            <p className="text-xs text-slate-500">{createdBooking ? createdBooking.bookingNumber : (ar ? 'التحقق من التوافر والأسعار يتم مباشرة عبر الخادم' : 'Availability and pricing verified live on server')}</p>
          </div>
          <button onClick={requestClose} aria-label={ar ? 'إغلاق' : 'Close'} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-5 h-5" /></button>
        </div>

        {/* 3-Step Stepper */}
        {!createdBooking && (<div className="px-5 py-2 bg-slate-50 dark:bg-slate-800/50 border-b border-slate-200 dark:border-slate-800 flex items-center gap-1.5 overflow-x-auto">
          {stepsList.map((label, idx) => {
            const num = idx + 1;
            const active = step === num;
            const done = step > num;
            return (
              <button
                key={num}
                disabled={num > 1 && availRooms.length === 0}
                onClick={() => num <= step && setStep(num)}
                className={`px-2.5 py-1.5 rounded-xl text-[11px] font-bold flex items-center gap-1.5 shrink-0 transition-colors cursor-pointer disabled:opacity-50 ${
                  active ? 'bg-blue-600 text-white' : done ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300' : 'bg-white dark:bg-slate-800 text-slate-500 border border-slate-200 dark:border-slate-700'
                }`}
              >
                <span className="w-4 h-4 rounded-full bg-black/10 flex items-center justify-center text-[10px]">{num}</span>
                <span>{label}</span>
              </button>
            );
          })}
        </div>)}

        {/* Draft auto-save: an interrupted booking offered back. */}
        {!createdBooking && pendingDraft && (
          <div className="px-5 py-2.5 bg-amber-50 dark:bg-amber-900/30 border-b border-amber-200 dark:border-amber-800 flex flex-wrap items-center gap-2 text-xs">
            <span className="font-bold text-amber-800 dark:text-amber-200">
              {ar
                ? `عندك مسودة حجز لسه ما اكتملتش${pendingDraft.primaryGuest?.name ? ` — ${pendingDraft.primaryGuest.name}` : ''} • ${pendingDraft.checkIn} ← ${pendingDraft.checkOut}${pendingDraft.stays.length > 0 ? ` • ${pendingDraft.stays.length} غرفة (${pendingDraft.stays.map(st => `#${st.roomNumber}`).join('، ')})` : ''}`
                : `You have an unfinished booking draft${pendingDraft.primaryGuest?.name ? ` — ${pendingDraft.primaryGuest.name}` : ''} • ${pendingDraft.checkIn} → ${pendingDraft.checkOut}${pendingDraft.stays.length > 0 ? ` • ${pendingDraft.stays.length} room(s) (${pendingDraft.stays.map(st => `#${st.roomNumber}`).join(', ')})` : ''}`}
            </span>
            <span className="flex gap-2 ms-auto">
              <button type="button" onClick={resumeDraft} className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold cursor-pointer">
                {ar ? 'استكمال المسودة' : 'Resume draft'}
              </button>
              <button type="button" onClick={discardDraft} className="px-3 py-1.5 rounded-lg border border-amber-300 dark:border-amber-700 font-bold cursor-pointer">
                {ar ? 'تجاهل المسودة' : 'Discard draft'}
              </button>
            </span>
          </div>
        )}

        {/* Pinned price summary — visible on steps 1 and 3 once rooms are
            picked, so the receptionist always sees the money. Hidden on
            step 2: the body already shows the same remaining/total there,
            and the bar costs 37px the no-scroll step-2 layout needs. */}
        {!createdBooking && stays.length > 0 && !datesStale && step !== 2 && (
          <div className="px-5 py-2 bg-blue-50/80 dark:bg-blue-900/20 border-b border-blue-100 dark:border-blue-900/40 flex flex-wrap items-center gap-x-4 gap-y-0.5 text-xs">
            <span className="font-bold text-slate-700 dark:text-slate-200">
              {stays.length} {ar ? 'غرفة' : 'room(s)'} • {nights} {ar ? 'ليلة' : 'night(s)'}
            </span>
            <span>
              <span className="text-slate-500">{ar ? 'الإجمالي:' : 'Total:'}</span>{' '}
              <strong className="text-blue-700 dark:text-blue-300 text-sm">{fmtMoney(netTotal, currency)}</strong>
            </span>
            {discountAmt > 0 && (
              <span className="text-emerald-600 font-semibold">
                {ar ? 'خصم:' : 'Discount:'} −{fmtMoney(discountAmt, currency)}
              </span>
            )}
            {halfDayTotal > 0 && (
              <span className="text-violet-600 font-semibold">
                {ar ? 'نصف يوم:' : 'Half-day:'} {fmtMoney(halfDayTotal, currency)}
              </span>
            )}
            {extraBedTotal > 0 && (
              <span className="text-sky-600 font-semibold">
                {ar ? 'سرير إضافي:' : 'Extra bed:'} {fmtMoney(extraBedTotal, currency)}
              </span>
            )}
            <span>
              <span className="text-slate-500">{ar ? 'المستحق بعد إنشاء الحجز:' : 'Due after booking:'}</span>{' '}
              <strong className="text-rose-600">{fmtMoney(netTotal, currency)}</strong>
            </span>
          </div>
        )}

        {/* Body — step 2 is a two-column grid on wide screens so the
            whole step (guest + prices + payment + day schedule) fits
            without scrolling at 1366×900 and 1920×1080; other steps
            stay a single stacked column. */}
        {!createdBooking && (<div className={step === 2 ? 'p-3 overflow-y-auto flex-1 grid gap-2 lg:grid-cols-2 items-start' : 'p-5 overflow-y-auto flex-1 space-y-4'}>
          {error && (
            <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 text-xs font-semibold flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" /> {error}
            </div>
          )}

          {/* Step 1: Dates & Rooms — dates on top, the room list appears
              on this same step after checking availability, and the
              per-room configuration appears below once rooms are picked. */}
          {step === 1 && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 items-end">
                <div>
                  <label className="label">{ar ? 'تاريخ الوصول' : 'Check-in Date'}</label>
                  <input type="date" value={checkIn} onChange={e => setCheckIn(e.target.value)} className="input" />
                </div>
                <div>
                  <label className="label">{ar ? 'تاريخ المغادرة' : 'Check-out Date'}</label>
                  <input type="date" value={checkOut} onChange={e => setCheckOut(e.target.value)} className="input" />
                </div>
                <div>
                  <label className="label">{ar ? 'عدد النزلاء' : 'Guests'}</label>
                  <div className="flex items-center gap-1">
                    <button type="button" aria-label={ar ? 'تقليل عدد النزلاء' : 'Fewer guests'} onClick={() => setGuestCount(c => Math.max(1, c - 1))} className="btn-secondary px-2 py-2 cursor-pointer disabled:opacity-40" disabled={guestCount <= 1}>
                      <Minus className="w-4 h-4" />
                    </button>
                    <input type="number" min={1} max={50} value={guestCount} onChange={e => setGuestCount(Math.min(50, Math.max(1, Number(e.target.value) || 1)))} className="input text-center font-bold" />
                    <button type="button" aria-label={ar ? 'زيادة عدد النزلاء' : 'More guests'} onClick={() => setGuestCount(c => Math.min(50, c + 1))} className="btn-secondary px-2 py-2 cursor-pointer">
                      <Plus className="w-4 h-4" />
                    </button>
                  </div>
                </div>
                <button onClick={() => fetchAvailability()} disabled={availLoading} className="btn-primary flex items-center justify-center gap-2">
                  {availLoading ? (ar ? 'جاري فحص التوافر...' : 'Checking availability...') : (ar ? 'عرض الغرف المتاحة' : 'Show Available Rooms')}
                </button>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-bold text-slate-500">{ar ? 'مدة سريعة:' : 'Quick stay:'}</span>
                {QUICK_NIGHT_OPTIONS.map(n => {
                  const active = activeQuickNights(checkIn, checkOut) === n;
                  const label = ar
                    ? (n === 1 ? 'ليلة' : n === 2 ? 'ليلتين' : n === 3 ? '3 ليالي' : 'أسبوع')
                    : (n === 1 ? '1 night' : n === 7 ? '1 week' : `${n} nights`);
                  return (
                    <button key={n} type="button" aria-pressed={active}
                      onClick={() => setCheckOut(quickNightsCheckout(checkIn, n))}
                      className={`px-3 py-1.5 rounded-full text-xs font-bold border cursor-pointer transition-colors ${active ? 'bg-blue-600 text-white border-blue-600' : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:border-blue-300'}`}>
                      {label}
                    </button>
                  );
                })}
                <span className="text-[11px] text-slate-500">{nights > 0 ? (ar ? `${nights} ليلة • المغادرة ${checkOut}` : `${nights} night(s) • out ${checkOut}`) : ''}</span>
              </div>
              <p className="text-[11px] text-slate-500">
                {ar ? 'سيعرض النظام الغرف المتاحة فعلياً فقط لهذه الفترة، مرتبة حسب عدد النزلاء: المناسبة بالضبط أولاً ثم الأكبر — اختر غرفة أو أكثر، ثم خصّص كل غرفة بالأسفل.' : 'Only actually available rooms will be shown for this range, ranked by guest count: exact fit first, then larger — pick one or more rooms, then configure each one below.'}
              </p>
              {datesStale && (
                <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 text-xs font-semibold">
                  {ar ? 'غيّرت التواريخ بعد فحص التوافر — اضغط «عرض الغرف المتاحة» لتحديث القائمة قبل المتابعة.' : 'You changed the dates after checking availability — press “Show Available Rooms” to refresh the list before continuing.'}
                </div>
              )}
            </div>
          )}

          {/* Step 1 (continued): Available Rooms */}
          {step === 1 && availRooms.length > 0 && !datesStale && (
            <div className="space-y-3">
              {/* Composite suites: whole-suite vs individual rooms */}
              {availSuites.length > 0 && (
                <div className="space-y-2">
                  <div className="font-bold text-xs text-slate-700 dark:text-slate-300">
                    {ar ? 'الأجنحة المركبة — سويت كامل أو غرفة غرفة' : 'Composite Suites — whole suite or room by room'}
                  </div>
                  <p className="text-[11px] text-slate-500">
                    {ar
                      ? 'كل غرفة في السويت لها سعرها وتُحجز منفردة إذا كانت فاضية، والسويت الكامل له سعره الخاص ولا يُحجز إلا إذا كانت كل غرفه فاضية في نفس التواريخ. لو غرفة واحدة محجوزة، باقي الغرف تتحجز منفردة لكن السويت الكامل يتقفل.'
                      : 'Each room in a suite has its own price and is bookable individually when free; the whole suite has its own price and is bookable only when every room is free for the dates. If one room is booked, the others stay bookable individually but the whole suite closes.'}
                  </p>
                  {availSuites.map(suite => {
                    const roomsSum = suite.children.reduce((a, c) => a + (c.effective_rate || 0), 0);
                    const chosen = suiteChoice?.suiteId === suite.id;
                    return (
                      <div key={suite.id} className={`p-3.5 rounded-xl border text-xs space-y-2 ${chosen ? 'border-violet-600 bg-violet-50/70 dark:bg-violet-900/20 ring-2 ring-violet-500/30' : 'border-slate-200 dark:border-slate-700'}`}>
                        <div className="flex items-center justify-between gap-2">
                          <div className="font-extrabold text-sm">{ar ? suite.name_ar : suite.name_en}</div>
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${suite.available ? 'bg-emerald-100 text-emerald-800' : 'bg-rose-100 text-rose-700'}`}>
                            {suite.available ? (ar ? 'متاح كاملاً' : 'Fully available') : (ar ? 'غير متاح كاملاً' : 'Not fully available')}
                          </span>
                        </div>
                        <div className="flex flex-wrap gap-x-3 gap-y-1 text-slate-600 dark:text-slate-300">
                          <span className="flex items-center gap-1"><Users className="w-3.5 h-3.5" />{ar ? `يسع ${roomCapacity(suite)}` : `Sleeps ${roomCapacity(suite)}`}</span>
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            roomFit(roomCapacity(suite), guestCount) === 'exact' ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300'
                              : roomFit(roomCapacity(suite), guestCount) === 'larger' ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'
                                : 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300'
                          }`}>
                            {roomFit(roomCapacity(suite), guestCount) === 'exact' ? (ar ? 'مناسب' : 'Exact fit') : roomFit(roomCapacity(suite), guestCount) === 'larger' ? (ar ? 'أكبر' : 'Larger') : (ar ? 'لا يناسب العدد' : 'Too small')}
                          </span>
                          <span>{ar ? 'سعر السويت الكامل:' : 'Whole suite:'} <strong className="text-violet-700 dark:text-violet-300">{fmtMoney(suite.whole_rate, baseCurrency)} / {ar ? 'ليلة' : 'night'}</strong></span>
                          <span>{ar ? 'مجموع الغرف:' : 'Rooms sum:'} <strong>{fmtMoney(roomsSum, baseCurrency)}</strong></span>
                          <span className="text-emerald-600 font-bold">{ar ? `وفّر ${fmtMoney(Math.max(roomsSum - suite.whole_rate, 0), baseCurrency)}` : `Save ${fmtMoney(Math.max(roomsSum - suite.whole_rate, 0), baseCurrency)}`}</span>
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {suite.children.map(c => (
                            <span key={c.room_id} className={`px-2 py-1 rounded-lg border text-[11px] font-semibold ${c.available ? 'border-slate-200 dark:border-slate-700' : 'border-rose-200 bg-rose-50 dark:bg-rose-900/20 text-rose-600 line-through'}`}>
                              #{c.room_number} • {fmtMoney(c.effective_rate, baseCurrency)} {c.available ? '' : (ar ? '(محجوزة)' : '(booked)')}
                            </span>
                          ))}
                        </div>
                        {!suite.available && suite.blockedRooms.length > 0 && (
                          <p className="text-[11px] text-amber-600 dark:text-amber-400 font-semibold">
                            {ar ? `الغرف المحجوزة: ${suite.blockedRooms.join('، ')} — يمكنك حجز باقي الغرف منفردة من القائمة بالأسفل، لكن السويت الكامل غير متاح.` : `Booked rooms: ${suite.blockedRooms.join(', ')} — you can book the other rooms individually below, but the whole suite is unavailable.`}
                          </p>
                        )}
                        <div className="flex gap-2">
                          {chosen ? (
                            <button type="button" onClick={clearWholeSuite} className="px-3 py-1.5 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold cursor-pointer">
                              {ar ? 'إلغاء اختيار السويت الكامل' : 'Cancel Whole Suite'}
                            </button>
                          ) : (
                            <button type="button" disabled={!suite.available} onClick={() => chooseWholeSuite(suite)} className="px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-700 text-white font-bold cursor-pointer disabled:opacity-50">
                              {ar ? `احجز السويت كاملاً — ${fmtMoney(suite.whole_rate, baseCurrency)} / ليلة` : `Book Whole Suite — ${fmtMoney(suite.whole_rate, baseCurrency)} / night`}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
              <div className="flex items-center justify-between text-xs">
                <span className="font-bold text-slate-700 dark:text-slate-300">
                  {ar ? `الغرف المتاحة من ${checkIn} إلى ${checkOut} (${availRooms.length} غرفة)` : `Available Rooms ${checkIn} → ${checkOut} (${availRooms.length})`}
                </span>
                <span className="text-blue-600 font-bold">{ar ? `المختار: ${stays.length}` : `Selected: ${stays.length}`}</span>
              </div>
              {(() => {
                const summary = suggestionSummary(availRooms, guestCount);
                if (summary.exact > 0) return null;
                return (
                  <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 text-xs font-semibold">
                    {summary.larger > 0
                      ? (ar ? `لا توجد غرفة بسعة ${guestCount} بالضبط في هذه التواريخ — الأقرب الأكبر معروض أولاً.` : `No room sleeps exactly ${guestCount} for these dates — the next size up is shown first.`)
                      : (ar ? `لا توجد غرفة تسع ${guestCount} نزلاء في هذه التواريخ — الغرف الأصغر بالأسفل ولا تناسب العدد.` : `No room sleeps ${guestCount} guests for these dates — the smaller rooms below do not fit the count.`)}
                  </div>
                );
              })()}
              {availRooms.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-500 border border-dashed rounded-xl">{ar ? 'لا توجد غرف متاحة في هذه التواريخ' : 'No rooms available for selected dates'}</div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2.5">
                  {rankRoomsForGuests(availRooms, guestCount).map(({ room: r, capacity, fit }) => {
                    const selected = stays.some(s => s.roomId === r.id);
                    const inChosenSuite = suiteChoice !== null && r.suite_id === suiteChoice.suiteId;
                    return (
                      <button
                        key={r.id}
                        type="button"
                        onClick={() => toggleRoom(r)}
                        className={`p-3 rounded-xl border text-start transition-all cursor-pointer ${
                          inChosenSuite
                            ? 'border-violet-600 bg-violet-50/70 dark:bg-violet-900/30 ring-2 ring-violet-500/30'
                            : selected
                              ? 'border-blue-600 bg-blue-50/70 dark:bg-blue-900/30 ring-2 ring-blue-500/30'
                              : 'border-slate-200 dark:border-slate-700 hover:border-blue-300'
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-extrabold text-sm flex items-center gap-1.5"><BedDouble className="w-4 h-4 text-blue-500" /> #{r.room_number}</span>
                          <span className="text-xs font-bold text-emerald-600">{fmtMoney(r.base_rate, baseCurrency)}</span>
                        </div>
                        <div className="text-xs text-slate-600 dark:text-slate-300 mt-1">{ar ? r.room_type_name_ar : r.room_type_name_en}</div>
                        <div className="flex items-center gap-1.5 mt-1">
                          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                            fit === 'exact' ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300'
                              : fit === 'larger' ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'
                                : 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300'
                          }`}>
                            {fit === 'exact' ? (ar ? 'مناسبة' : 'Exact fit') : fit === 'larger' ? (ar ? 'أكبر' : 'Larger') : (ar ? 'لا تناسب العدد' : 'Too small')}
                          </span>
                          <span className="text-[11px] text-slate-500 flex items-center gap-1"><Users className="w-3.5 h-3.5" />{ar ? `تسع ${capacity}` : `Sleeps ${capacity}`}</span>
                        </div>
                        <div className="text-[11px] text-slate-400 mt-0.5">{r.building_name_ar} • {r.floor_name_ar}</div>
                        {r.suite_id && (
                          <div className="text-[11px] font-bold text-violet-600 mt-1">
                            {inChosenSuite
                              ? (ar ? 'ضمن السويت الكامل المختار' : 'Part of the chosen whole suite')
                              : (ar ? `من سويت: ${r.suite_name_ar}` : `From suite: ${r.suite_name_en}`)}
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Step 1 (continued): Room Configuration — per-room dates &
              occupancy, shown once rooms are picked. */}
          {step === 1 && stays.length > 0 && !datesStale && (
            <div className="space-y-2">
              <div className="text-xs font-bold text-slate-700 dark:text-slate-300">{ar ? 'تخصيص كل غرفة — افتح الغرفة اللي عايز تعدّلها بس' : 'Configure each room — open only the room you need to change'}</div>
              {shortfall > 0 && (
                <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 text-xs font-semibold">
                  {ar ? `تنبيه: الغرف المختارة تسع ${guestCount - shortfall} من ${guestCount} نزلاء — ناقص مكان لـ ${shortfall}.${extraBedPrice > 0 ? ' تقدر تضيف سرير إضافي من تخصيص الغرفة بالأسفل.' : ' الاختيار لسه متاح لو هتوزّع النزلاء، بس ما تعتمدش إنها تكفي.'}` : `Warning: selected rooms sleep ${guestCount - shortfall} of ${guestCount} guests — short by ${shortfall}.${extraBedPrice > 0 ? ' You can add an extra bed in the room configuration below.' : ' You can still book (split guests), but do not assume it fits.'}`}
                </div>
              )}
              {stays.map(s => (
                <Collapsible key={s.roomId} title={`#${s.roomNumber} — ${s.roomTypeName}`} summary={`${s.checkInDate} → ${s.checkOutDate} • ${s.adults} ${ar ? 'بالغ' : 'adults'}${s.children > 0 ? ` • ${s.children} ${ar ? 'طفل' : 'children'}` : ''}${clampExtraBeds(s.extraBeds || 0) > 0 ? ` • ${clampExtraBeds(s.extraBeds || 0)} ${ar ? 'سرير إضافي' : 'extra bed(s)'}` : ''}${roomConflicts[s.roomId] ? ` • ⚠ ${ar ? 'تعارض في التواريخ' : 'date conflict'}` : ''}`}>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 items-end text-xs">
                  <div>
                    <label className="text-[11px] text-slate-500 block mb-1">{ar ? 'الوصول' : 'Check-in'}</label>
                    <input type="date" value={s.checkInDate} onChange={e => updateStay(s.roomId, { checkInDate: e.target.value })} className="input py-1.5 text-xs" />
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-500 block mb-1">{ar ? 'المغادرة' : 'Check-out'}</label>
                    <input type="date" value={s.checkOutDate} onChange={e => updateStay(s.roomId, { checkOutDate: e.target.value })} className="input py-1.5 text-xs" />
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-500 block mb-1">{ar ? 'البالغين' : 'Adults'}</label>
                    <input type="number" min={1} value={s.adults} onChange={e => updateStay(s.roomId, clampOccupancy(Number(e.target.value), s.children))} className="input py-1.5 text-xs" />
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-500 block mb-1">{ar ? 'الأطفال' : 'Children'}</label>
                    <input type="number" min={0} value={s.children} onChange={e => updateStay(s.roomId, clampOccupancy(s.adults, Number(e.target.value)))} className="input py-1.5 text-xs" />
                  </div>
                </div>
                {roomChecking[s.roomId] && !roomConflicts[s.roomId] && (
                  <p className="text-[11px] text-slate-500 font-semibold mt-2">{ar ? 'جاري فحص توافر الغرفة في التواريخ الجديدة...' : 'Checking this room for the new dates...'}</p>
                )}
                {roomConflicts[s.roomId] && (
                  <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 text-xs font-bold mt-2 flex items-center gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0" /> {roomConflicts[s.roomId]}
                  </div>
                )}
                {extraBedPrice > 0 && (shortfall > 0 || clampExtraBeds(s.extraBeds || 0) > 0) && (
                  <div className="mt-2">{extraBedStepper(s)}</div>
                )}
                </Collapsible>
              ))}
            </div>
          )}

          {/* Step 2: Guest & Pricing — the primary guest first, then the
              pricing choices (currency, rate plan, discount, deposit,
              half-day, tax opt-in) with the pinned total above. */}
          {step === 2 && (
            <div className="space-y-4 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="font-extrabold text-sm text-slate-800 dark:text-slate-100">{ar ? 'النزيل الرئيسي' : 'Primary Guest'}</div>
                {canScanId && effectiveUser && (
                  <button
                    type="button"
                    onClick={() => setOcrOpen(true)}
                    className="px-2.5 py-1.5 rounded-lg bg-amber-500 text-slate-950 font-bold flex items-center gap-1.5 cursor-pointer"
                  >
                    <ScanText className="w-4 h-4" /> {ar ? 'مسح بطاقة / جواز (OCR)' : 'Scan ID (OCR)'}
                  </button>
                )}
              </div>
              <div>
                <div className="relative mb-2">
                  <Search className="w-4 h-4 text-slate-400 absolute top-2.5 start-3" />
                  <input type="text" value={guestSearch} onChange={e => searchGuests(e.target.value)} placeholder={ar ? 'ابحث بالاسم أو الهاتف أو الهوية...' : 'Search guest...'} className="input ps-9" />
                </div>
                {guestSearchError && (
                  <div className="mb-2 p-2.5 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 font-semibold flex items-center justify-between gap-2">
                    <span>{ar ? 'تعذّر البحث عن النزلاء — ' : 'Guest search failed — '}{guestSearchError}</span>
                    <button type="button" onClick={() => searchGuests(guestSearch)} className="shrink-0 px-2 py-1 rounded-lg bg-rose-600 text-white font-bold cursor-pointer">{ar ? 'إعادة المحاولة' : 'Retry'}</button>
                  </div>
                )}
                {selectedGuest && (
                  <div className="mb-2 px-3 py-2 rounded-xl bg-emerald-50 dark:bg-emerald-900/30 border border-emerald-200 dark:border-emerald-800 flex items-center justify-between gap-2">
                    <span className="font-bold text-emerald-800 dark:text-emerald-200">{ar ? 'النزيل المختار:' : 'Selected guest:'} {selectedGuest.full_name_ar || selectedGuest.full_name}{selectedGuest.phone ? ` • ${selectedGuest.phone}` : ''}</span>
                    <button type="button" onClick={() => { setPrimaryGuestId(null); setArmedBlacklistGuestId(null); }} className="text-[11px] font-bold text-emerald-700 dark:text-emerald-300 cursor-pointer shrink-0">{ar ? 'تغيير' : 'Change'}</button>
                  </div>
                )}
                {selectedGuest?.is_blacklisted ? (
                  <div className="mb-2 p-3 rounded-xl border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-950/50 text-red-800 dark:text-red-200">
                    <div className="font-extrabold">⚠ {ar ? 'تحذير: هذا الضيف في القائمة السوداء' : 'Warning: this guest is blacklisted'}</div>
                    <div className="mt-0.5">{ar ? 'السبب: ' : 'Reason: '}{selectedGuest.blacklist_reason || (ar ? 'بدون سبب مسجل — راجع المدير' : 'No reason on file — check with the manager')}</div>
                    <div className="mt-1 font-bold">
                      {armedBlacklistGuestId === selectedGuest.id
                        ? (ar ? 'اضغط «التالي» مرة أخرى للمتابعة رغم التحذير.' : 'Press Next again to continue despite the warning.')
                        : (ar ? 'راجع المدير قبل إتمام الحجز — المتابعة تحتاج تأكيدًا ثانيًا.' : 'Check with the manager before booking — continuing needs a second confirmation.')}
                    </div>
                  </div>
                ) : null}
                <div className="grid grid-cols-2 gap-2 max-h-[100px] overflow-y-auto">
                  {guests.map(g => (
                    <button key={g.id} type="button" onClick={() => { setPrimaryGuestId(g.id); setArmedBlacklistGuestId(null); }}
                      className={`p-2 rounded-xl border text-start cursor-pointer min-w-0 ${primaryGuestId === g.id ? 'border-blue-600 bg-blue-50 dark:bg-blue-900/30' : g.is_blacklisted ? 'border-red-300 dark:border-red-700' : 'border-slate-200 dark:border-slate-700'}`}>
                      <div className="font-bold truncate">
                        {g.full_name_ar || g.full_name}
                        {g.is_blacklisted ? <span className="ms-1 px-1.5 py-0.5 rounded-full bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300 font-extrabold text-[10px] whitespace-nowrap">⚠ {ar ? 'قائمة سوداء' : 'Blacklist'}</span> : null}
                      </div>
                      <div className="text-[11px] text-slate-500 truncate">{g.guest_code} • {g.phone}</div>
                    </button>
                  ))}
                  {guests.length === 0 && (
                    <div className="col-span-2 p-3 text-center text-slate-500 border border-dashed rounded-xl">
                      {ar ? 'لا يوجد نزيل بهذا البحث — أنشئه بسرعة بالأسفل أو امسح بطاقته.' : 'No guest matches — create one quickly below or scan their ID.'}
                    </div>
                  )}
                </div>
                {canCreateGuest && !quickGuestOpen && (
                  <button type="button" onClick={() => { setQuickGuestOpen(true); if (guestSearch.trim() && !/^[0-9+\s-]+$/.test(guestSearch.trim())) setQuickGuestName(guestSearch.trim()); }} className="mt-2 text-xs font-bold text-blue-600 cursor-pointer">
                    {ar ? '+ نزيل جديد بسرعة (اسم + هاتف)' : '+ New guest quickly (name + phone)'}
                  </button>
                )}
                {canCreateGuest && quickGuestOpen && (
                  <div className="mt-2 p-3 rounded-xl border border-blue-200 dark:border-blue-800 bg-blue-50/60 dark:bg-blue-900/20 space-y-2">
                    <div className="font-bold">{ar ? 'نزيل جديد — الاسم والهاتف يكفوا دلوقتي، بيانات البطاقة تكمل بعدين' : 'New guest — name and phone are enough now; ID details can follow'}</div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input type="text" value={quickGuestName} onChange={e => setQuickGuestName(e.target.value)} placeholder={ar ? 'اسم النزيل *' : 'Guest name *'} className="input" />
                      <input type="tel" value={quickGuestPhone} onChange={e => setQuickGuestPhone(e.target.value)} placeholder={ar ? 'رقم الهاتف' : 'Phone'} className="input" />
                    </div>
                    <div className="flex gap-2">
                      <button type="button" disabled={quickGuestSaving || !quickGuestName.trim()} onClick={createQuickGuest} className="btn-primary text-xs disabled:opacity-50">
                        {quickGuestSaving ? (ar ? 'جاري الإنشاء...' : 'Creating...') : (ar ? 'إنشاء واختيار النزيل' : 'Create & select guest')}
                      </button>
                      <button type="button" onClick={() => setQuickGuestOpen(false)} className="btn-secondary text-xs">{ar ? 'إلغاء' : 'Cancel'}</button>
                    </div>
                  </div>
                )}
              </div>

            </div>
          )}

          {/* Step 2 (continued): booking source/channel + booking status
              are ESSENTIALS (Muhammad, 2026-12-19) — visible here, not
              buried in additional options. Channel price/collection
              rules are unchanged; only the group selector stayed folded. */}
          {step === 2 && (
            <div className="space-y-3 text-xs">
              <div className="font-extrabold text-sm text-slate-800 dark:text-slate-100">{ar ? 'مصدر الحجز وحالته' : 'Booking source & status'}</div>
              <div>
                <label className="label">{ar ? 'مصدر الحجز' : 'Booking source'}</label>
                <select value={bookingSourceId ?? ''} onChange={e => setBookingSourceId(e.target.value ? Number(e.target.value) : null)} className="input">
                  <option value="">{ar ? 'مباشر (حضور / هاتف)' : 'Direct (walk-in / phone)'}</option>
                  {bookingSources.map(bs => <option key={bs.id} value={bs.id}>{ar ? bs.name_ar : bs.name_en}</option>)}
                </select>
              </div>
              {selectedChannel && (
                <div className="rounded-lg border-2 border-amber-300 bg-amber-50 dark:bg-amber-950/30 px-2 py-1.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="inline-flex items-center gap-1 rounded-full bg-amber-500 text-white px-2 py-0.5 text-xs font-bold">🌐 {ar ? selectedChannel.name_ar : selectedChannel.name_en}</span>
                    <span className="text-xs text-amber-800 dark:text-amber-200">{ar ? `عمولة القناة ${Math.round(selectedChannel.commission_rate * 100)}% — السعر يسعر بسعر القناة (وليس السعر المباشر)` : `Channel commission ${Math.round(selectedChannel.commission_rate * 100)}% — priced at the channel rate, not the direct rate`}</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 mt-1.5">
                    <div>
                      <label className="label">{ar ? 'من يحصّل؟' : 'Who collects?'}</label>
                      <select value={collectionMode} onChange={e => setCollectionMode(e.target.value as typeof collectionMode)} className="input">
                        <option value="CHANNEL_COLLECTED">{ar ? 'القناة تحصل (الحساب عند القناة)' : 'Channel collects (receivable from channel)'}</option>
                        <option value="PROPERTY_COLLECTED">{ar ? 'الدفع في الفندق' : 'Pay at property'}</option>
                      </select>
                    </div>
                    <div>
                      <label className="label">{ar ? 'كود حجز القناة (اختياري)' : 'Channel reservation code (optional)'}</label>
                      <input value={externalCode} onChange={e => setExternalCode(e.target.value)} className="input" placeholder="BKG-…" />
                    </div>
                  </div>
                  {collectionMode === 'CHANNEL_COLLECTED' && (
                    <p className="text-[11px] text-amber-700 dark:text-amber-300 mt-1">{ar ? 'الضيف لا يدفع سعر الغرفة في الفندق — ولا يُعتبر المبلغ «مُحصَّلاً» إلا بعد استلام دفعة القناة فعلياً.' : 'The guest pays nothing at the hotel for the room rate — only “collected” once the channel payout is actually received.'}</p>
                  )}
                </div>
              )}
              <div>
                <label className="label">{ar ? 'حالة الحجز' : 'Booking status'}</label>
                <div className="grid grid-cols-2 gap-2" role="group" aria-label={ar ? 'حالة الحجز' : 'Booking status'}>
                  <button type="button" aria-pressed={bookingStatus === 'CONFIRMED'} onClick={() => setBookingStatus('CONFIRMED')}
                    className={`px-3 py-2.5 rounded-xl border font-extrabold cursor-pointer transition-colors ${bookingStatus === 'CONFIRMED' ? 'bg-emerald-600 text-white border-emerald-600' : 'bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'}`}>
                    {ar ? 'مؤكد' : 'Confirmed'}
                  </button>
                  <button type="button" aria-pressed={bookingStatus === 'TENTATIVE'} onClick={() => setBookingStatus('TENTATIVE')}
                    className={`px-3 py-2.5 rounded-xl border font-extrabold cursor-pointer transition-colors ${bookingStatus === 'TENTATIVE' ? 'bg-amber-500 text-slate-950 border-amber-500' : 'bg-white dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300'}`}>
                    {ar ? 'قيد الانتظار' : 'Tentative'}
                  </button>
                </div>
                <p className="text-[11px] text-slate-500 mt-1">
                  {bookingStatus === 'TENTATIVE'
                    ? (ar ? `قيد الانتظار يحجز الغرفة ولا يُحسب إيرادًا مؤكدًا — مهلة التأكيد ${tentativeHoldHours} ساعة من دلوقتي (وبحد أقصى يوم الوصول 6 مساءً بتوقيت القاهرة)، وبعدها يُحرَّر تلقائيًا. تقدر تأكده بضغطة واحدة بعد الحفظ أو من صفحة الحجز.` : `Tentative holds the room and does not count as confirmed revenue — confirmation deadline ${tentativeHoldHours}h from now (at most arrival day 18:00 Cairo), then it is released automatically. Confirm it in one tap after saving or from the booking page.`)
                    : (ar ? 'مؤكد: الحجز نهائي ويُحسب في الإيرادات والتقارير من دلوقتي.' : 'Confirmed: final booking, counted in revenue and reports right away.')}
                </p>
              </div>
            </div>
          )}

          {/* Step 2 (continued): Nightly rate & total per room — the
              primary price controls. Everything else lives in the single
              "خيارات إضافية" section below (nothing removed, only folded). */}
          {step === 2 && stays.length > 0 && !datesStale && (
            <div className="space-y-3 text-xs">
              <div className="font-extrabold text-sm text-slate-800 dark:text-slate-100">{ar ? 'سعر الليلة والإجمالي لكل غرفة' : 'Nightly rate & total per room'}</div>
              {stays.map(s => {
                const n = stayNights(s);
                const std = stayStandard(s);
                const eff = effectiveNightly(s);
                const cut = stayIsCut(s);
                const seasonal = previews[s.roomId]?.seasonal;
                const seasonalApplied = Boolean(seasonal?.applied) && s.nightlyRateOverride === undefined;
                const totalText = roomTotalInput[s.roomId] ?? String(seasonalApplied ? previews[s.roomId].subtotalRoom : round2(eff * n));
                if (isWholeSuite) {
                  const per = suitePreview?.perRoom?.find(pr => pr.roomId === s.roomId);
                  return (
                    <div key={s.roomId} className="p-3.5 rounded-xl border border-violet-200 dark:border-violet-800 bg-violet-50/50 dark:bg-violet-900/10 space-y-1">
                      <div className="font-bold">#{s.roomNumber} — {s.roomTypeName}</div>
                      <div className="text-slate-500">{ar ? `حصة السويت: ${fmtMoney(per?.nightlyRate ?? eff, currency)} / ليلة — سعر السويت يُحسب مرة واحدة على الإجمالي.` : `Suite share: ${fmtMoney(per?.nightlyRate ?? eff, currency)} / night — the suite is priced once on its total.`}</div>
                      {extraBedPrice > 0 && (shortfall > 0 || clampExtraBeds(s.extraBeds || 0) > 0) && extraBedStepper(s)}
                    </div>
                  );
                }
                return (
                  <div key={s.roomId} className="p-3 rounded-xl border border-slate-200 dark:border-slate-700 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-sm">#{s.roomNumber} — {s.roomTypeName}</span>
                      <span className="text-slate-500">{n} {ar ? 'ليلة' : 'night(s)'} • {s.checkInDate} → {s.checkOutDate}</span>
                    </div>
                    {std != null && (
                      <div className="text-[11px] text-slate-500">
                        {ar ? 'السعر الأساسي:' : 'Standard rate:'} <strong className="text-slate-700 dark:text-slate-200">{fmtMoney(std, currency)}{ar ? ' /ليلة' : ' /night'}</strong>
                        {eff !== std && (<span> • {ar ? 'سعر الحجز:' : 'Booking rate:'} <strong className="text-slate-700 dark:text-slate-200">{fmtMoney(eff, currency)}{ar ? ' /ليلة' : ' /night'}</strong></span>)}
                      </div>
                    )}
                    {seasonalApplied && seasonal && (
                      <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 space-y-1">
                        <div className="font-extrabold text-amber-800 dark:text-amber-200">
                          {ar ? 'أسعار موسمية مطبقة تلقائيًا — ليلة بليلة:' : 'Seasonal rates applied automatically — night by night:'}
                        </div>
                        {groupSeasonalNights(seasonal.nights).map((g, gi) => (
                          <div key={gi} className="flex flex-wrap items-center justify-between gap-2">
                            <span>
                              {g.from === g.to ? g.from : `${g.from} ← ${g.to}`} ({g.count} {ar ? 'ليلة' : 'night(s)'})
                              {g.ruleNameAr
                                ? <strong> • {g.ruleNameAr} ({g.adjustmentType === 'PERCENT' ? `${(g.adjustmentValue ?? 0) > 0 ? '+' : ''}${g.adjustmentValue}٪` : `${(g.adjustmentValue ?? 0) > 0 ? '+' : ''}${fmtMoney(g.adjustmentValue ?? 0, baseCurrency)}`})</strong>
                                : <span className="text-slate-500"> • {ar ? 'السعر القياسي' : 'standard rate'}</span>}
                            </span>
                            <span>{fmtMoney(g.rate, currency)} × {g.count} = <strong>{fmtMoney(g.sum, currency)}</strong></span>
                          </div>
                        ))}
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-amber-200 dark:border-amber-800 pt-1 font-bold">
                          <span>{ar ? `إجمالي الليالي (القياسي ${fmtMoney(seasonal.baseSubtotal, currency)} ${seasonal.adjustmentTotal >= 0 ? '+' : '−'} موسمي ${fmtMoney(Math.abs(seasonal.adjustmentTotal), currency)})` : `Nights total (standard ${fmtMoney(seasonal.baseSubtotal, currency)} ${seasonal.adjustmentTotal >= 0 ? '+' : '−'} seasonal ${fmtMoney(Math.abs(seasonal.adjustmentTotal), currency)})`}</span>
                          <span>{fmtMoney(seasonal.subtotal, currency)}</span>
                        </div>
                        <div className="text-[11px] text-slate-500">{ar ? 'سعر الليلة بالأسفل هو المتوسط. تعديله يدويًا يلغي الموسمي لهذا الحجز.' : 'The nightly rate below is the average. Editing it manually overrides the seasonal price for this booking.'}</div>
                      </div>
                    )}
                    <div className="grid grid-cols-2 gap-3">
                      <div>
                        <label className="label">{seasonalApplied ? (ar ? `متوسط سعر الليلة (${currency})` : `Average nightly rate (${currency})`) : (ar ? `سعر الليلة (${currency})` : `Nightly rate (${currency})`)}</label>
                        <input type="number" step="0.01" min={0} value={eff} onChange={e => setNightly(s.roomId, Number(e.target.value))} className="input" />
                      </div>
                      <div>
                        <label className="label">{ar ? `إجمالي الليالي (${currency})` : `Nights total (${currency})`}</label>
                        <input type="number" step="0.01" min={0} value={totalText} onChange={e => setStayTotal(s.roomId, e.target.value)} className="input" />
                      </div>
                    </div>
                    <p className="text-[11px] text-slate-500 flex items-center justify-between gap-2">
                      <span>{ar ? 'عدّل سعر الليلة أو الإجمالي — الآخر يتحدث تلقائيًا' : 'Edit the nightly rate or the total — the other updates automatically'}</span>
                      {s.nightlyRateOverride !== undefined && (
                        <button type="button" onClick={() => resetStayRate(s.roomId)} className="text-[11px] text-blue-600 font-semibold cursor-pointer shrink-0">
                          {ar ? 'إعادة للسعر الأساسي' : 'Reset to standard rate'}
                        </button>
                      )}
                    </p>
                    {cut && std != null && (
                      <div className="px-2 py-1 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 font-semibold">
                        {ar
                          ? `خصم ${fmtMoney(round2(std - eff), currency)} /ليلة (${Math.round(((std - eff) / std) * 100)}%) — ${isSystemAdmin ? 'سيُطبَّق فورًا ويُسجَّل باسمك.' : 'سيُرسل طلب اعتماد للمدير.'}`
                          : `Cut of ${fmtMoney(round2(std - eff), currency)} /night (${Math.round(((std - eff) / std) * 100)}%) — ${isSystemAdmin ? 'applies immediately and is recorded under your name.' : 'will be sent to the manager for approval.'}`}
                      </div>
                    )}
                    {extraBedPrice > 0 && (shortfall > 0 || clampExtraBeds(s.extraBeds || 0) > 0) && extraBedStepper(s)}
                  </div>
                );
              })}
              {/* Remaining — always visible under the prices. Nothing is
                  paid yet before creation. */}
              {extraBedDisabled && (
                <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 font-bold">
                  {ar ? 'السرير الإضافي غير مفعّل حالياً (سعره 0 في الإعدادات) — شيل الأسرّة الإضافية قبل التأكيد.' : 'Extra beds are currently disabled (price 0 in settings) — remove them before confirming.'}
                </div>
              )}
              <div className="p-2 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 flex flex-wrap gap-x-4 gap-y-1 font-semibold">
                {extraBedTotal > 0 && <span>{ar ? 'سرير إضافي:' : 'Extra bed:'} <strong className="text-sky-600">{fmtMoney(extraBedTotal, currency)}</strong></span>}
                <span>{ar ? 'المستحق بعد إنشاء الحجز:' : 'Due after booking:'} <strong className="text-rose-600">{fmtMoney(netTotal, currency)}</strong></span>
                <span>{ar ? 'المدفوع الحالي:' : 'Paid so far:'} <strong>{fmtMoney(0, currency)}</strong></span>
                <span>{ar ? 'العملة:' : 'Currency:'} <strong>{currency}</strong></span>
              </div>
              {needsRateReason && !isSystemAdmin && (
                <div>
                  <label className="label">{ar ? 'سبب خفض السعر *' : 'Reason for the rate cut *'}</label>
                  <input type="text" value={rateReason} onChange={e => setRateReason(e.target.value)} className="input" placeholder={ar ? 'مثال: نزيل دائم — خصم تشجيعي بموافقة شفهية من المدير' : 'e.g. Regular guest — loyalty cut agreed with the manager'} />
                </div>
              )}
              {needsRateReason && isSystemAdmin && (
                <div className="px-2 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 font-semibold">
                  {ar ? 'أنت مدير النظام — الخفض سيُطبَّق فورًا ويُسجَّل في سجل التدقيق باسمك.' : 'You are the System Admin — the cut applies immediately and is recorded in the audit log under your name.'}
                </div>
              )}
            </div>
          )}

          {/* Payment is deliberately NOT a wizard step (Muhammad,
              2026-12-19): create first, then the success screen offers
              collect-now / later. Schedule + expected deposit remain
              editable after creation in BookingEditModal. */}

          {/* Step 2 (continued): «خيارات إضافية» — EACH option opens
              by itself (Muhammad, 2026-12-19), closed by default, with
              its current value in the summary so a changed option is
              visible without opening it. Nothing was removed. */}
          {step === 2 && (
            <div className="space-y-2">
              <div className="font-extrabold text-sm text-slate-800 dark:text-slate-100">{ar ? 'خيارات إضافية — كل خيار يفتح لوحده' : 'More options — each opens on its own'}</div>
              <Collapsible title={ar ? 'المرافقون لكل غرفة' : 'Room companions'} summary={stays.some(st => st.guestIds.length > 0) ? (ar ? `مُعيَّن ${stays.reduce((a, st) => a + st.guestIds.length, 0)} مرافق` : `${stays.reduce((a, st) => a + st.guestIds.length, 0)} assigned`) : (ar ? 'اختياري — بدون مرافقين' : 'Optional — none assigned')}>
              {stays.length > 0 && (
                <div className="space-y-2 text-xs">
                  <div className="font-bold">{ar ? 'تعيين مرافقين لكل غرفة (اختياري) — ابحث بالاسم أو الهاتف' : 'Assign room guests (optional) — search by name or phone'}</div>
                  {stays.some(st => st.guestIds.length > 0) && (
                    <div className="flex flex-wrap gap-1.5">
                      {stays.flatMap(st => st.guestIds.map(gId => (
                        <span key={`${st.roomId}-${gId}`} className="inline-flex items-center gap-1 px-2 py-1 rounded-full bg-blue-100 dark:bg-blue-900/40 text-blue-800 dark:text-blue-200 font-bold text-[11px]">
                          {companionKnown[gId]?.name || guests.find(g => g.id === gId)?.full_name_ar || guests.find(g => g.id === gId)?.full_name || `#${gId}`} • #{st.roomNumber}
                          <button type="button" aria-label={ar ? 'إزالة المرافق' : 'Remove companion'} onClick={() => toggleStayGuest(st.roomId, gId)} className="cursor-pointer font-extrabold">×</button>
                        </span>
                      )))}
                    </div>
                  )}
                  <div className="relative">
                    <Search className="w-4 h-4 text-slate-400 absolute top-2.5 start-3" />
                    <input type="text" value={companionSearch}
                      onFocus={() => { if (companionResults.length === 0) searchCompanions(companionSearch); }}
                      onChange={e => searchCompanions(e.target.value)}
                      placeholder={ar ? 'ابحث عن مرافق بالاسم أو رقم الهاتف...' : 'Search companion by name or phone...'} className="input ps-9" />
                  </div>
                  {(() => {
                    const { pageItems, page, pages } = paginateList(companionResults, companionPage, 8);
                    if (companionResults.length === 0) {
                      return (
                        <div className="p-3 text-center text-slate-500 border border-dashed rounded-xl">
                          {companionSearch.trim()
                            ? (ar ? 'لا يوجد مرافق بهذا البحث — أنشئه بسرعة بالأسفل.' : 'No companion matches — create one quickly below.')
                            : (ar ? 'اكتب اسم أو هاتف المرافق للبحث.' : 'Type a companion name or phone to search.')}
                        </div>
                      );
                    }
                    return (
                      <div className="space-y-1.5">
                        {pageItems.map(g => (
                          <div key={g.id} className="p-2 rounded-xl border border-slate-200 dark:border-slate-700 flex flex-wrap items-center gap-2">
                            <span className="font-bold min-w-0 truncate">{g.full_name_ar || g.full_name}</span>
                            <span className="text-[11px] text-slate-500">{g.phone}</span>
                            <span className="flex gap-1 ms-auto">
                              {stays.map(st => {
                                const picked = st.guestIds.includes(g.id);
                                return (
                                  <button key={st.roomId} type="button" aria-pressed={picked} onClick={() => toggleStayGuest(st.roomId, g.id)}
                                    className={`px-2 py-1 rounded-lg text-[11px] font-bold border cursor-pointer ${picked ? 'bg-blue-600 text-white border-blue-600' : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700'}`}>
                                    #{st.roomNumber}
                                  </button>
                                );
                              })}
                            </span>
                          </div>
                        ))}
                        {pages > 1 && (
                          <div className="flex items-center justify-center gap-2 pt-1">
                            <button type="button" disabled={page <= 1} onClick={() => setCompanionPage(page - 1)} className="btn-secondary px-2.5 py-1 text-[11px] cursor-pointer disabled:opacity-40">{ar ? 'السابق' : 'Prev'}</button>
                            <span className="text-[11px] font-bold text-slate-500">{ar ? `صفحة ${page} من ${pages}` : `Page ${page} of ${pages}`}</span>
                            <button type="button" disabled={page >= pages} onClick={() => setCompanionPage(page + 1)} className="btn-secondary px-2.5 py-1 text-[11px] cursor-pointer disabled:opacity-40">{ar ? 'التالي' : 'Next'}</button>
                          </div>
                        )}
                      </div>
                    );
                  })()}
                  {canCreateGuest && !companionQuickOpen && (
                    <button type="button" onClick={() => { setCompanionQuickOpen(true); if (companionSearch.trim() && !/^[0-9+\s-]+$/.test(companionSearch.trim())) setCompanionQuickName(companionSearch.trim()); }} className="text-xs font-bold text-blue-600 cursor-pointer">
                      {ar ? '+ مرافق جديد بسرعة (اسم + هاتف)' : '+ New companion quickly (name + phone)'}
                    </button>
                  )}
                  {canCreateGuest && companionQuickOpen && (
                    <div className="p-3 rounded-xl border border-blue-200 dark:border-blue-800 bg-blue-50/60 dark:bg-blue-900/20 space-y-2">
                      <div className="font-bold">{ar ? 'مرافق جديد — الاسم والهاتف يكفوا دلوقتي' : 'New companion — name and phone are enough now'}</div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <input type="text" value={companionQuickName} onChange={e => setCompanionQuickName(e.target.value)} placeholder={ar ? 'اسم المرافق *' : 'Companion name *'} className="input" />
                        <input type="tel" value={companionQuickPhone} onChange={e => setCompanionQuickPhone(e.target.value)} placeholder={ar ? 'رقم الهاتف' : 'Phone'} className="input" />
                      </div>
                      <div className="flex gap-2">
                        <button type="button" disabled={companionQuickSaving || !companionQuickName.trim()} onClick={createQuickCompanion} className="btn-primary text-xs disabled:opacity-50">
                          {companionQuickSaving ? (ar ? 'جاري الإنشاء...' : 'Creating...') : (ar ? 'إنشاء وإضافة للغرفة الأولى' : 'Create & add to first room')}
                        </button>
                        <button type="button" onClick={() => setCompanionQuickOpen(false)} className="btn-secondary text-xs">{ar ? 'إلغاء' : 'Cancel'}</button>
                      </div>
                    </div>
                  )}
                </div>
              )}
              </Collapsible>
              <Collapsible title={ar ? 'العملة وخطة السعر' : 'Currency & rate plan'} summary={`${currency}${ratePlanId ? ` • ${ar ? ratePlans.find(rp => rp.id === ratePlanId)?.name_ar : ratePlans.find(rp => rp.id === ratePlanId)?.name_en}` : ` • ${ar ? 'السعر الأساسي' : 'Standard rate'}`}`}>
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="label">{ar ? 'العملة' : 'Currency'}</label>
                  <select value={currency} onChange={e => setCurrency(e.target.value)} className="input">
                    {CURRENCIES.map(c => <option key={c} value={c}>{c}</option>)}
                  </select>
                </div>
                <div>
                  <label className="label">{ar ? 'خطة السعر' : 'Rate Plan'}</label>
                  <select value={ratePlanId ?? ''} onChange={e => setRatePlanId(e.target.value ? Number(e.target.value) : null)} className="input">
                    <option value="">{ar ? 'السعر الأساسي' : 'Standard Rate'}</option>
                    {ratePlans.map(rp => <option key={rp.id} value={rp.id}>{ar ? rp.name_ar : rp.name_en} ({rp.meal_plan})</option>)}
                  </select>
                </div>
              </div>
              </Collapsible>
              <Collapsible title={ar ? 'المجموعة' : 'Group'} summary={groupId ? groups.find(g => g.id === groupId)?.group_name : (ar ? 'بدون مجموعة' : 'No group')}>
              <div className="text-xs">
                <label className="label">{ar ? 'المجموعة' : 'Group'}</label>
                <select value={groupId ?? ''} onChange={e => setGroupId(e.target.value ? Number(e.target.value) : null)} className="input">
                  <option value="">{ar ? 'بدون مجموعة' : 'No Group'}</option>
                  {groups.map(g => <option key={g.id} value={g.id}>{g.group_name} ({g.group_code})</option>)}
                </select>
              </div>
              </Collapsible>
              <Collapsible title={ar ? 'الخصم والضريبة' : 'Discount & tax'} summary={discountType !== 'NONE' && discountValue > 0 ? (ar ? `خصم ${discountType === 'PERCENT' ? `${discountValue}%` : fmtMoney(discountValue, currency)}${applyTax ? ' + ضريبة وخدمة' : ''}` : `Discount ${discountType === 'PERCENT' ? `${discountValue}%` : fmtMoney(discountValue, currency)}${applyTax ? ' + tax & service' : ''}`) : applyTax ? (ar ? 'ضريبة وخدمة مفعّلة' : 'Tax & service on') : (ar ? 'بدون خصم — بدون ضريبة' : 'No discount — no tax')}>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 items-end text-xs">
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
                  <input type="number" step="0.01" disabled={discountType === 'NONE' || !canDiscount} value={discountValue} onChange={e => setDiscountValue(Number(e.target.value))} className="input disabled:opacity-50" />
                </div>
                {(!taxRates || taxRates.taxEnabled || taxRates.serviceEnabled) && (
                <label className="flex items-start gap-2 pb-2 cursor-pointer">
                  <input type="checkbox" checked={applyTax} onChange={e => setApplyTax(e.target.checked)} className="mt-0.5" />
                  <span>
                    <span className="font-semibold block">{ar ? 'إضافة الضريبة ورسوم الخدمة' : 'Add tax & service charge'}</span>
                    <span className="text-[11px] text-slate-500 block">
                      {ar
                        ? (taxRates
                            ? (taxRates.tax + taxRates.service > 0
                                ? `حسب نسب الفندق: ضريبة ${taxRates.tax}% + رسم خدمة ${taxRates.service}% — تُضاف مرة واحدة على الإجمالي.`
                                : 'النسب الحالية في الإعدادات 0% — لن تُضاف أي مبالغ حتى تحدد النسب من الإعدادات.')
                            : 'تُحسب حسب نسب الفندق المحددة في الإعدادات، وتظهر في المراجعة.')
                        : (taxRates
                            ? (taxRates.tax + taxRates.service > 0
                                ? `Hotel rates: tax ${taxRates.tax}% + service ${taxRates.service}% — applied once on the total.`
                                : 'Current rates in settings are 0% — no amounts will be added until rates are set.')
                            : 'Calculated from the hotel rates in settings, shown in the review.')}
                    </span>
                  </span>
                </label>
                )}
              </div>
              {discountIssueText && <p className="text-[11px] text-rose-600 font-bold mt-1">{discountIssueText}</p>}
              </Collapsible>
              <Collapsible title={ar ? 'نصف يوم' : 'Half-day'} summary={halfDayMode === 'NONE' ? (ar ? 'بدون نصف يوم' : 'No half-day') : halfDayMode === 'BEFORE' ? (ar ? 'قبل الوصول (دخول مبكر)' : 'Before arrival (early check-in)') : halfDayMode === 'AFTER' ? (ar ? 'بعد المغادرة (خروج متأخر)' : 'After departure (late check-out)') : (ar ? 'قبل الوصول وبعد المغادرة' : 'Before + after')}>

              {/* Half-day: independent adjustable line (reference model).
                  Default = none unless requested; each enabled slot has
                  its own editable amount, default = half the nightly rate. */}
              <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50/60 dark:bg-amber-900/20 p-3 space-y-2 text-xs">
                <div className="font-bold text-amber-800 dark:text-amber-200">{ar ? 'نصف يوم (بند مستقل بسعر قابل للتعديل)' : 'Half-day (independent adjustable line)'}</div>
                <div>
                  <label className="label">{ar ? 'نصف اليوم' : 'Half-day'}</label>
                  <select value={halfDayMode} onChange={e => setHalfDayMode(e.target.value as typeof halfDayMode)} className="input">
                    <option value="NONE">{ar ? 'بدون نصف يوم' : 'No half-day'}</option>
                    <option value="BEFORE">{ar ? 'نصف يوم قبل الوصول (دخول مبكر)' : 'Half-day before arrival (early check-in)'}</option>
                    <option value="AFTER">{ar ? 'نصف يوم بعد المغادرة (خروج متأخر)' : 'Half-day after departure (late check-out)'}</option>
                    <option value="BOTH">{ar ? 'نصف يوم قبل الوصول وبعد المغادرة' : 'Half-day before + after'}</option>
                  </select>
                  <p className="text-[11px] text-slate-500 mt-1">
                    {ar
                      ? 'يُحسب بسعر نسبة من الليلة حسب سياسة الفندق، ويحجز الغرفة اليوم الإضافي في التقويم، ويظهر منفصلاً في المراجعة والفاتورة.'
                      : 'Priced as a percentage of the nightly rate per hotel policy, blocks the extra day on the calendar, and shows separately on the review and invoice.'}
                  </p>
                </div>
                {hdSlots > 0 && !isWholeSuite && stays.map(s => {
                  const def = halfDayDefaultPerSlot(s);
                  const ov = s.halfDayOverride || {};
                  const curTotal = halfDayOverrideTotal(s);
                  const defTotal = previews[s.roomId]?.halfDayAmount || 0;
                  return (
                    <div key={s.roomId} className="p-2.5 rounded-lg border border-amber-200 dark:border-amber-800 bg-white/60 dark:bg-slate-900/40 space-y-2">
                      <div className="font-semibold">#{s.roomNumber} — {ar ? `الافتراضي: نصف سعر الليلة = ${fmtMoney(def, currency)} / خانة` : `Default: half the nightly rate = ${fmtMoney(def, currency)} / slot`}</div>
                      <div className="grid grid-cols-2 gap-3">
                        {(halfDayMode === 'BEFORE' || halfDayMode === 'BOTH') && (
                          <div>
                            <label className="label">{ar ? 'قبل الوصول (دخول مبكر)' : 'Before arrival (early check-in)'}</label>
                            <input type="number" step="0.01" min={0} value={ov.before ?? def} onChange={e => setHalfDaySlot(s.roomId, 'before', Number(e.target.value))} className="input" />
                          </div>
                        )}
                        {(halfDayMode === 'AFTER' || halfDayMode === 'BOTH') && (
                          <div>
                            <label className="label">{ar ? 'بعد المغادرة (خروج متأخر)' : 'After departure (late check-out)'}</label>
                            <input type="number" step="0.01" min={0} value={ov.after ?? def} onChange={e => setHalfDaySlot(s.roomId, 'after', Number(e.target.value))} className="input" />
                          </div>
                        )}
                      </div>
                      {curTotal !== undefined && curTotal < defTotal - 0.005 && (
                        <div className="text-amber-700 dark:text-amber-300 font-semibold">
                          {ar ? `أقل من الافتراضي بفرق ${fmtMoney(round2(defTotal - curTotal), currency)} — ` : `Below the default by ${fmtMoney(round2(defTotal - curTotal), currency)} — `}
                          {isSystemAdmin
                            ? (ar ? 'سيُطبَّق فورًا ويُسجَّل في التدقيق باسمك.' : 'applies immediately and is recorded in the audit log under your name.')
                            : (ar ? 'يحتاج اعتماد المدير — السبب إجباري في قسم السعر أعلاه.' : 'needs manager approval — a reason is required in the price section above.')}
                        </div>
                      )}
                    </div>
                  );
                })}
                {isWholeSuite && hdSlots > 0 && <p className="text-[11px] text-slate-500">{ar ? 'حجز سويت كامل — نصف اليوم يُحسب مرة واحدة على سعر السويت.' : 'Whole-suite booking — half-day is priced once on the suite rate.'}</p>}
              </div>
              </Collapsible>
              <Collapsible title={ar ? 'حساب شركة وملاحظات' : 'Corporate & notes'} summary={corpId ? corporateAccounts.find(c => c.id === corpId)?.name : notes.trim() ? notes.trim().slice(0, 40) : (ar ? 'فردي — بدون ملاحظات' : 'Individual — no notes')}>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="label">{ar ? 'حساب شركة' : 'Corporate Account'}</label>
                  <select value={corpId ?? ''} onChange={e => setCorpId(e.target.value ? Number(e.target.value) : null)} className="input">
                    <option value="">{ar ? 'فردي' : 'Individual'}</option>
                    {corporateAccounts.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="label">{ar ? 'ملاحظات الحجز' : 'Booking Notes'}</label>
                  <input type="text" value={notes} onChange={e => setNotes(e.target.value)} className="input" placeholder={ar ? 'طلبات خاصة...' : 'Special requests...'} />
                </div>
              </div>
              </Collapsible>
              <Collapsible title={ar ? 'تذكير التحصيل والدفع الآجل' : 'Collection reminder & pay later'} summary={payLater ? (ar ? 'دفع آجل — متابعة مدير' : 'Pay later — manager follow-up') : (ar ? `تذكير كل ${reminderIntervalDays} ${reminderIntervalDays === 1 ? 'يوم' : 'أيام'}` : `Remind every ${reminderIntervalDays} day(s)`)}>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end text-xs">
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
                  <p className="text-[11px] text-slate-500 mt-1">
                    {ar ? 'مثال: كل ٣ أيام — لن يُذكَّر بهذا الحجز يومياً.' : 'E.g. every 3 days — this booking is not nagged daily.'}
                  </p>
                </div>
                <label className="flex items-start gap-2 cursor-pointer">
                  <input type="checkbox" checked={payLater} onChange={e => setPayLater(e.target.checked)} className="mt-0.5" />
                  <span>
                    <span className="font-semibold block">{ar ? 'دفع آجل / ضيف موثوق' : 'Pay later / trusted guest'}</span>
                    <span className="text-[11px] text-slate-500 block">
                      {ar ? 'التذكير يصبح متابعة مدير فقط — والمبلغ المستحق يبقى ظاهراً وحقيقياً في كل مكان.' : 'Reminder becomes a manager follow-up only — the balance due stays real and visible everywhere.'}
                    </span>
                  </span>
                </label>
              </div>
              {payLater && (
                <div className="text-xs">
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
              </Collapsible>
            </div>
          )}

          {/* Step 3: Review & Confirm */}
          {step === 3 && (
            <div className="space-y-4 text-xs">
              <div className="p-4 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 space-y-2">
                <div className="font-bold text-sm">{ar ? 'ملخص الحجز النهائي' : 'Final Reservation Summary'}</div>
                {suiteMode === 'WHOLE' && suiteChoice && (
                  <div className="px-2.5 py-1.5 rounded-lg bg-violet-100 dark:bg-violet-900/40 text-violet-700 dark:text-violet-300 text-[11px] font-bold">
                    {ar
                      ? `حجز سويت كامل: ${availSuites.find(s => s.id === suiteChoice.suiteId)?.name_ar || ''} — سعر السويت ${fmtMoney(availSuites.find(s => s.id === suiteChoice.suiteId)?.whole_rate || 0, currency)} / ليلة، موزع على ${stays.length} غرف، وإلغاء أي غرفة يلغي السويت كاملاً.`
                      : `Whole-suite booking: ${availSuites.find(s => s.id === suiteChoice.suiteId)?.name_en || ''} — suite price ${fmtMoney(availSuites.find(s => s.id === suiteChoice.suiteId)?.whole_rate || 0, currency)} / night, split across ${stays.length} rooms; cancelling any room cancels the whole suite.`}
                  </div>
                )}
                {suiteMode === 'ROOMS' && suiteId && (
                  <div className="px-2.5 py-1.5 rounded-lg bg-violet-50 dark:bg-violet-900/20 text-violet-700 dark:text-violet-300 text-[11px] font-bold">
                    {ar ? 'حجز غرف منفردة من سويت — كل غرفة بسعرها الخاص.' : 'Individual rooms from a suite — each room at its own price.'}
                  </div>
                )}
                <div className="grid grid-cols-2 gap-2">
                  <div><span className="text-slate-500">{ar ? 'النزيل:' : 'Guest:'}</span> <strong>{guests.find(g => g.id === primaryGuestId)?.full_name_ar || '—'}</strong></div>
                  <div><span className="text-slate-500">{ar ? 'العملة:' : 'Currency:'}</span> <strong>{currency}</strong></div>
                  <div><span className="text-slate-500">{ar ? 'عدد الغرف:' : 'Rooms:'}</span> <strong>{stays.length}</strong></div>
                  <div><span className="text-slate-500">{(taxTotal + serviceTotal + cityTaxTotal) > 0 ? (isWholeSuite ? (ar ? 'سعر السويت قبل الضريبة:' : 'Suite subtotal (before tax):') : (ar ? 'الإقامة قبل الضريبة:' : 'Rooms subtotal (before tax):')) : (isWholeSuite ? (ar ? 'سعر السويت:' : 'Suite price:') : (ar ? 'الإقامة:' : 'Rooms:'))}</span> <strong>{fmtMoney(roomsSubtotal, currency)}</strong></div>
                  {!isWholeSuite && stays.some(st => previews[st.roomId]?.seasonal?.applied && st.nightlyRateOverride === undefined) && (
                    <div><span className="text-slate-500">{ar ? 'منها تعديل موسمي:' : 'Of which seasonal:'}</span> <strong className="text-amber-600">{fmtMoney(stays.reduce((acc, st) => acc + (st.nightlyRateOverride === undefined ? (previews[st.roomId]?.seasonal?.adjustmentTotal || 0) : 0), 0), currency)}</strong></div>
                  )}
                  {taxTotal > 0 && <div><span className="text-slate-500">{ar ? 'الضريبة:' : 'Tax:'}</span> <strong>{fmtMoney(taxTotal, currency)}</strong></div>}
                  {serviceTotal > 0 && <div><span className="text-slate-500">{ar ? 'رسم الخدمة:' : 'Service charge:'}</span> <strong>{fmtMoney(serviceTotal, currency)}</strong></div>}
                  {cityTaxTotal > 0 && <div><span className="text-slate-500">{ar ? 'ضريبة المدينة:' : 'City tax:'}</span> <strong>{fmtMoney(cityTaxTotal, currency)}</strong></div>}
                  <div><span className="text-slate-500">{(taxTotal + serviceTotal + cityTaxTotal) > 0 ? (ar ? 'إجمالي الليالي (شامل الضريبة والخدمة):' : 'Nights total (incl. tax & service):') : (ar ? 'إجمالي الليالي:' : 'Nights total:')}</span> <strong>{fmtMoney(rawTotal, currency)}</strong></div>
                  {halfDayTotal > 0 && (
                    <div><span className="text-slate-500">{ar ? 'نصف اليوم:' : 'Half-day:'}</span> <strong className="text-violet-600">{fmtMoney(halfDayTotal, currency)}</strong> <span className="text-slate-400">({halfDayMode === 'BOTH' ? (ar ? 'قبل وبعد' : 'before + after') : halfDayMode === 'BEFORE' ? (ar ? 'قبل الوصول' : 'before arrival') : (ar ? 'بعد المغادرة' : 'after departure')})</span></div>
                  )}
                  {extraBedTotal > 0 && (
                    <div><span className="text-slate-500">{ar ? 'سرير إضافي:' : 'Extra bed:'}</span> <strong className="text-sky-600">{fmtMoney(extraBedTotal, currency)}</strong> <span className="text-slate-400">({totalExtraBeds} {ar ? 'سرير' : 'bed(s)'})</span></div>
                  )}
                  <div><span className="text-slate-500">{ar ? 'مصدر الحجز:' : 'Source:'}</span> <strong>{selectedChannel ? (ar ? selectedChannel.name_ar : selectedChannel.name_en) : bookingSourceId ? (ar ? bookingSources.find(bs => bs.id === bookingSourceId)?.name_ar : bookingSources.find(bs => bs.id === bookingSourceId)?.name_en) : (ar ? 'مباشر (حضور / هاتف)' : 'Direct (walk-in / phone)')}</strong></div>
                  <div><span className="text-slate-500">{ar ? 'حالة الحجز:' : 'Status:'}</span> <span className={`px-2 py-0.5 rounded-full text-[10px] font-extrabold ${bookingStatus === 'TENTATIVE' ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300'}`}>{bookingStatus === 'TENTATIVE' ? (ar ? 'قيد الانتظار — يحجز الغرفة ولا يُحسب إيرادًا مؤكدًا' : 'Tentative — holds the room, not confirmed revenue') : (ar ? 'مؤكد' : 'Confirmed')}</span></div>
                  <div><span className="text-slate-500">{ar ? 'الصافي بعد الخصم:' : 'Net Total:'}</span> <strong className="text-emerald-600 text-sm">{fmtMoney(netTotal, currency)}</strong></div>
                  <div><span className="text-slate-500">{ar ? 'الدفع:' : 'Payment:'}</span> <strong>{ar ? 'بعد إنشاء الحجز — تحصيل الآن أو لاحقًا' : 'After booking — collect now or later'}</strong></div>
                  <div><span className="text-slate-500">{ar ? 'المستحق:' : 'Due:'}</span> <strong className="text-rose-600">{fmtMoney(netTotal, currency)}</strong></div>
                  <div><span className="text-slate-500">{ar ? 'تذكير التحصيل:' : 'Collection reminder:'}</span> <strong>{ar ? `كل ${reminderIntervalDays} ${reminderIntervalDays === 1 ? 'يوم' : 'أيام'}` : `Every ${reminderIntervalDays} day(s)`}</strong></div>
                  {payLater && (
                    <div><span className="text-slate-500">{ar ? 'دفع آجل:' : 'Pay later:'}</span> <strong className="text-amber-600">{payLaterNote || (ar ? 'ضيف موثوق — الدافع غير محدد بعد' : 'Trusted guest — payer not specified yet')}</strong></div>
                  )}
                </div>
              </div>

              {shortfall > 0 && (
                <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 font-semibold">
                  {ar ? `تنبيه أخير قبل التأكيد: الغرف تسع ${guestCount - shortfall} من ${guestCount} نزلاء — ناقص مكان لـ ${shortfall}.` : `Final warning: rooms sleep ${guestCount - shortfall} of ${guestCount} guests — short by ${shortfall}.`}
                </div>
              )}
              <div className="space-y-2">
                {stays.map(s => {
                  const p = previews[s.roomId];
                  // Whole-suite: each room shows its distributed share of the
                  // suite total (split nightly rate + its share of tax/service).
                  const suitePerRoom = isWholeSuite ? suitePreview.perRoom?.find(pr => pr.roomId === s.roomId) : undefined;
                  const roomExtraBed = suitePerRoom ? 0 : (p?.extraBedAmount || 0);
                  const roomTotal = suitePerRoom
                    ? suitePerRoom.totalRoomAmount
                    : p
                      ? p.totalRoomAmount + (p.halfDayAmount || 0) + roomExtraBed
                      : null;
                  const roomHalfDay = suitePerRoom ? 0 : (p?.halfDayAmount || 0);
                  // Standard rate of the room (catalogue, base currency)
                  // vs the booking rate actually charged (booking currency).
                  const catalogBase = suitePerRoom
                    ? (availSuites.find(su => su.id === suiteChoice?.suiteId)?.whole_rate ?? null)
                    : (availRooms.find(r => r.id === s.roomId)?.base_rate ?? null);
                  const actualNightly = suitePerRoom ? suitePerRoom.nightlyRate : p?.nightlyRate;
                  const sameCurrency = currency === baseCurrency;
                  const hdOv = halfDayOverrideTotal(s);
                  return (
                    <div key={s.roomId} className="p-3 rounded-xl border border-slate-200 dark:border-slate-700 flex items-center justify-between">
                      <div>
                        <div className="font-bold">#{s.roomNumber} — {s.roomTypeName}</div>
                        <div className="text-slate-500">{s.checkInDate} → {s.checkOutDate} • {s.adults} {ar ? 'بالغ' : 'A'}, {s.children} {ar ? 'طفل' : 'C'}</div>
                        {suitePerRoom && <div className="text-slate-400 text-[11px]">{ar ? `حصة السويت: ${fmtMoney(suitePerRoom.nightlyRate, currency)} / ليلة${applyTax ? ' + ضريبة وخدمة' : ''}` : `Suite share: ${fmtMoney(suitePerRoom.nightlyRate, currency)} / night${applyTax ? ' + tax & service' : ''}`}</div>}
                        {!suitePerRoom && catalogBase != null && actualNightly != null && (
                          <div className="text-[11px] mt-1 space-y-0.5">
                            <div className="text-slate-500">
                              {ar ? 'سعر الغرفة الأساسي:' : 'Room standard rate:'}
                              {' '}<strong className="text-slate-700 dark:text-slate-200">{fmtMoney(catalogBase, baseCurrency)}{ar ? ' /ليلة' : ' /night'}</strong>
                              {' • '}{ar ? 'سعر الحجز:' : 'Booking rate:'}
                              {' '}<strong className="text-slate-700 dark:text-slate-200">{fmtMoney(actualNightly, currency)}{ar ? ' /ليلة' : ' /night'}</strong>
                            </div>
                            {sameCurrency && actualNightly < catalogBase && (
                              <div className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 font-bold inline-block">
                                {ar
                                  ? `أقل من السعر الأساسي بفرق ${fmtMoney(catalogBase - actualNightly, currency)} /ليلة — سيُنشأ الحجز بالسعر الأساسي ويُرسل طلب اعتماد للمدير.`
                                  : `Below the standard rate by ${fmtMoney(catalogBase - actualNightly, currency)} /night — the booking is created at the standard rate and an approval request goes to the manager.`}
                              </div>
                            )}
                            {hdOv !== undefined && p && (
                              <div className="text-violet-600 font-semibold">
                                {ar ? `نصف يوم معدَّل: ${fmtMoney(hdOv, currency)} (الافتراضي: ${fmtMoney(p.halfDayAmount || 0, currency)})` : `Adjusted half-day: ${fmtMoney(hdOv, currency)} (default: ${fmtMoney(p.halfDayAmount || 0, currency)})`}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                      <div className="text-end font-bold">
                        {roomTotal !== null ? fmtMoney(roomTotal, currency) : '…'}
                        {roomHalfDay > 0 && <div className="text-[11px] font-semibold text-violet-600">{ar ? `منها نصف يوم: ${fmtMoney(roomHalfDay, currency)}` : `incl. half-day: ${fmtMoney(roomHalfDay, currency)}`}</div>}
                        {roomExtraBed > 0 && <div className="text-[11px] font-semibold text-sky-600">{ar ? `منها سرير إضافي: ${fmtMoney(roomExtraBed, currency)}` : `incl. extra bed: ${fmtMoney(roomExtraBed, currency)}`}</div>}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>)}

        {/* Success screen — booking first, payment after (Muhammad,
            2026-12-19). Collect now opens the existing payment popup
            for this guest/stay; later leaves the due tracked by the
            collection reminders. Rate-approval notice (§4.4) rides
            along here instead of closing silently. */}
        {createdBooking && (
          <div className="p-5 space-y-4 text-xs overflow-y-auto">
            <div className="text-center space-y-1">
              <CheckCircle2 className="w-12 h-12 mx-auto text-emerald-500" />
              <div className="font-extrabold text-lg text-slate-900 dark:text-white">{ar ? 'تم إنشاء الحجز' : 'Booking created'}</div>
              <div className="font-mono font-bold text-slate-500">{createdBooking.bookingNumber}</div>
              <div>
                <span className={`px-2.5 py-1 rounded-full text-[11px] font-extrabold ${createdBooking.status === 'TENTATIVE' ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300'}`}>
                  {createdBooking.status === 'TENTATIVE' ? (ar ? 'قيد الانتظار — الغرفة محجوزة، والإيراد غير مؤكد' : 'Tentative — room held, revenue not confirmed') : (ar ? 'حجز مؤكد' : 'Confirmed booking')}
                </span>
              </div>
              <div className="text-slate-600 dark:text-slate-300">
                {selectedGuest ? `${selectedGuest.full_name_ar || selectedGuest.full_name} • ` : ''}{stays.map(st => `#${st.roomNumber}`).join('، ')} • {checkIn} → {checkOut}
              </div>
            </div>
            {error && (
              <div className="p-3 rounded-xl bg-rose-50 dark:bg-rose-900/30 text-rose-700 dark:text-rose-300 font-semibold flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" /> {error}
              </div>
            )}
            {createdBooking.status === 'TENTATIVE' && (
              <>
                {createdBooking.tentativeDeadlineAt && (
                  <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-200 font-bold flex items-center gap-2">
                    <Clock className="w-4 h-4 shrink-0" />
                    {ar
                      ? `ينتهي التأكيد: ${tentativeDeadlineLabel(createdBooking.tentativeDeadlineAt)} — هيوصلك تحذير قبلها، وبعدها يُحرَّر الحجز تلقائيًا ما لم يُؤكَّد`
                      : `Confirm by: ${tentativeDeadlineLabel(createdBooking.tentativeDeadlineAt)} — you will be warned before, then it is released automatically unless confirmed`}
                  </div>
                )}
                <button onClick={confirmTentativeNow} disabled={convertingStatus} className="w-full py-3 rounded-xl bg-amber-500 hover:bg-amber-600 text-slate-950 font-extrabold text-sm cursor-pointer disabled:opacity-50">
                  {convertingStatus ? (ar ? 'جاري التأكيد...' : 'Confirming...') : (ar ? 'تأكيد الحجز الآن' : 'Confirm booking now')}
                </button>
              </>
            )}
            {/* تسجيل وصول الآن (item 1): only when arrival is today —
                opens the existing check-in flow with all its warnings.
                Tentative offers confirm-first above; other states say
                why instead of a dead button. */}
            {(() => {
              const arrival = stays.map(st => st.checkInDate).sort()[0] || checkIn;
              const state = checkInNowState({ status: createdBooking.status, arrivalDate: arrival, today: todayStr, checkedIn: checkedInNow });
              if (state.kind === 'ready') {
                return (
                  <button onClick={() => setCheckInNowOpen(true)} className="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-sm cursor-pointer flex items-center justify-center gap-2">
                    <LogIn className="w-4 h-4" />
                    {ar ? 'تسجيل وصول الآن — النزيل وصل اليوم' : 'Check in now — guest arrives today'}
                  </button>
                );
              }
              if (state.kind === 'already-in') {
                return (
                  <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-900/30 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 font-bold text-center">
                    {ar ? 'تم تسجيل وصول النزيل ✓' : 'Guest checked in ✓'}
                  </div>
                );
              }
              if (state.kind === 'tentative' && arrival === todayStr) {
                return (
                  <p className="text-center text-[11px] font-bold text-amber-700 dark:text-amber-300">
                    {ar ? 'الوصول اليوم — أكّد الحجز الأول من الزر اللي فوق، وبعدها هيظهر تسجيل الوصول.' : 'Arrival is today — confirm the booking first (button above), then check-in appears.'}
                  </p>
                );
              }
              if (state.kind === 'not-today') {
                return (
                  <p className="text-center text-[11px] text-slate-500">
                    {ar ? `تسجيل الوصول متاح يوم الوصول (${state.arrivalDate}) من صفحة الحجز.` : `Check-in is available on the arrival day (${state.arrivalDate}) from the booking page.`}
                  </p>
                );
              }
              return null;
            })()}
            {/* WhatsApp / print confirmation (item 8): wa.me deep link
                with a prefilled Arabic message — receptionist sends it
                himself; hidden when the guest has no usable phone. */}
            {(() => {
              const conf: ConfirmationData = {
                bookingNumber: createdBooking.bookingNumber,
                guestName: selectedGuest ? (selectedGuest.full_name_ar || selectedGuest.full_name) : '',
                roomNumbers: stays.map(st => `#${st.roomNumber}`),
                checkInDate: stays.map(st => st.checkInDate).sort()[0] || checkIn,
                checkOutDate: stays.map(st => st.checkOutDate).sort().slice(-1)[0] || checkOut,
                nights,
                total: createdBooking.total,
                paid: Math.max(0, createdBooking.total - createdBooking.guestDue - createdBooking.pending),
                pending: createdBooking.pending,
                due: createdBooking.guestDue,
                currency: createdBooking.currency,
                status: createdBooking.status,
                tentativeDeadlineAt: createdBooking.tentativeDeadlineAt
              };
              const wa = whatsAppConfirmationLink(selectedGuest?.phone, conf);
              return (
                <div className="flex gap-2">
                  {wa && (
                    <a href={wa} target="_blank" rel="noreferrer" className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold flex items-center justify-center gap-2">
                      <MessageCircle className="w-4 h-4" />
                      {ar ? 'تأكيد واتساب للنزيل' : 'WhatsApp confirmation'}
                    </a>
                  )}
                  <button onClick={() => setConfirmPrintOpen(true)} className="flex-1 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-extrabold cursor-pointer flex items-center justify-center gap-2">
                    <Printer className="w-4 h-4" />
                    {ar ? 'طباعة تأكيد الحجز' : 'Print confirmation'}
                  </button>
                </div>
              );
            })()}
            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 flex items-center justify-between">
              <span className="font-bold">{ar ? 'المستحق على النزيل:' : 'Guest due:'}</span>
              <strong className="text-rose-600 text-base">{fmtMoney(createdBooking.guestDue, createdBooking.currency)}</strong>
            </div>
            {createdBooking.channelCollected && (
              <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-200 font-semibold">
                {ar ? 'الحجز ده القناة هي اللي بتحصّله — النزيل لا يدفع سعر الغرفة في الفندق، والمبلغ مستحق من القناة مش من النزيل.' : 'This booking is channel-collected — the guest pays nothing at the hotel for the room; the amount is receivable from the channel, not the guest.'}
              </div>
            )}
            {payLater && !createdBooking.channelCollected && (
              <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-200 font-semibold">
                {ar ? `دفع آجل${payLaterNote ? ` — ${payLaterNote}` : ''}: التذكير متابعة مدير، والمستحق يفضل ظاهر.` : `Pay later${payLaterNote ? ` — ${payLaterNote}` : ''}: manager follow-up, due stays visible.`}
              </div>
            )}
            {createdBooking.approvalMessage && (
              <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-800 text-amber-800 dark:text-amber-200 space-y-1.5">
                <div className="font-bold flex items-center gap-1.5"><AlertTriangle className="w-4 h-4" /> {ar ? 'طلب خفض السعر بانتظار اعتماد المدير' : 'Rate-reduction request awaiting manager approval'}</div>
                <div>{createdBooking.approvalMessage}</div>
                {createdBooking.approvalNumbers.length > 0 && <div className="font-mono font-bold">{createdBooking.approvalNumbers.join(' • ')}</div>}
                {createdBooking.approvalNumbers.length > 0 && <div>{ar ? 'السعر الظاهر في الحجز الآن هو السعر الأساسي — لن يتغيّر إلا بعد اعتماد المدير.' : 'The booking currently shows the standard rate — it changes only after the manager approves.'}</div>}
              </div>
            )}
            {paymentDone ? (
              <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-900/30 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 font-bold text-center">
                {ar ? 'تم تسجيل الدفعة ✓ — لو كانت معلّقة هتظهر «معلّق» لحد تأكيد المدير، ومش هتتطلب من النزيل تاني.' : 'Payment recorded ✓ — if pending it shows as pending until manager confirmation and will not be asked from the guest again.'}
              </div>
            ) : shouldOfferCollection({ guestDue: createdBooking.guestDue, channelCollected: createdBooking.channelCollected, canRecordPayment }) && (
              <div className="space-y-1.5">
                <button onClick={openCollectNow} className="btn-primary w-full py-3 text-sm">
                  {ar ? 'تحصيل دفعة الآن' : 'Collect a payment now'}
                </button>
                {depositPercent > 0 && (
                  <p className="text-center text-[11px] text-slate-500">
                    {ar ? `العربون المقترح حسب سياسة الفندق (${depositPercent}%): ${fmtMoney(suggestedDepositAmount(createdBooking.guestDue, depositPercent), createdBooking.currency)} — هيتعبّى جاهز وقابل للتعديل، أو حصّل أي مبلغ.` : `Suggested deposit per hotel policy (${depositPercent}%): ${fmtMoney(suggestedDepositAmount(createdBooking.guestDue, depositPercent), createdBooking.currency)} — prefilled and editable, or collect any amount.`}
                  </p>
                )}
              </div>
            )}
            <div className="flex gap-2">
              <button onClick={() => { onCreated(createdBooking.bookingId, 'open'); onClose(); }} className="flex-1 px-3 py-2.5 rounded-xl bg-[#0d2a45] text-white font-bold cursor-pointer">
                {ar ? 'فتح الحجز' : 'Open booking'}
              </button>
              <button onClick={onClose} className="flex-1 px-3 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold cursor-pointer">
                {ar ? 'لاحقًا' : 'Later'}
              </button>
            </div>
            <p className="text-center text-[11px] text-slate-500">
              {ar ? 'جدول الدفع (عربون + باقي / دفع يومي) والعربون المتوقع يتظبطوا بعد الحجز من «تعديل الحجز».' : 'Payment schedule (deposit + balance / per day) and expected deposit are set after booking from “Edit booking”.'}
            </p>
          </div>
        )}

        {/* Footer */}
        {!createdBooking && (<div className="px-5 py-2.5 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50/70 dark:bg-slate-800/40">
          <div className="text-xs font-bold text-slate-700 dark:text-slate-300">
            {stays.length > 0 && <>{ar ? 'الإجمالي التقديري:' : 'Est. Total:'} <span className="text-blue-600">{previewsReady ? fmtMoney(netTotal, currency) : (ar ? 'بيتحسب...' : 'calculating...')}</span>{halfDayTotal > 0 && previewsReady && <span className="text-violet-600"> ({ar ? 'يشمل نصف يوم' : 'incl. half-day'} {fmtMoney(halfDayTotal, currency)})</span>}{extraBedTotal > 0 && previewsReady && <span className="text-sky-600"> ({ar ? 'يشمل سرير إضافي' : 'incl. extra bed'} {fmtMoney(extraBedTotal, currency)})</span>}</>}
            <span className="block text-[11px] font-semibold text-amber-600">
              {step === 1 && hasRoomConflict ? (ar ? 'تعارض في تواريخ غرفة — عدّلها قبل المتابعة' : 'Room date conflict — fix it before continuing')
                : step === 1 && datesStale && stays.length > 0 ? (ar ? 'التواريخ تغيّرت — أعد فحص التوافر' : 'Dates changed — re-check availability')
                : step === 1 && stays.length === 0 ? (availLoading ? (ar ? 'جاري عرض الغرف المتاحة...' : 'Loading available rooms...') : (ar ? 'اختر غرفة للمتابعة' : 'Pick a room to continue'))
                : step === 2 && !primaryGuestId ? (ar ? 'اختر النزيل الرئيسي للمتابعة' : 'Pick the primary guest to continue')
                : step >= 2 && !previewsReady && priceError ? (ar ? `تعذّر حساب الأسعار — ${priceError}` : `Price calculation failed — ${priceError}`)
                : step >= 2 && !previewsReady ? (ar ? 'الأسعار بتتحسب...' : 'Prices calculating...')
                : ''}
            </span>
          </div>
          <div className="flex items-center gap-2">
            {step > 1 && (
              <button onClick={() => setStep(s => s - 1)} className="btn-secondary text-xs flex items-center gap-1">
                {ar ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />} {ar ? 'السابق' : 'Back'}
              </button>
            )}
            {step === 1 && (
              <button
                onClick={() => {
                  if (datesStale) { setError(ar ? 'التواريخ تغيّرت — أعد فحص التوافر أولاً' : 'Dates changed — re-check availability first'); return; }
                  if (stays.length === 0) { setError(ar ? 'اختر غرفة واحدة على الأقل' : 'Select at least one room'); return; }
                  if (hasRoomConflict) { setError(ar ? 'في غرفة تواريخها متعارضة — راجع التنبيه الأحمر على بطاقة الغرفة وعدّل التواريخ أو الغرفة' : 'A room conflicts for its dates — see the red warning on the room card and change the dates or room'); return; }
                  setError('');
                  setStep(2);
                }}
                className="btn-primary text-xs flex items-center gap-1"
              >
                {ar ? 'التالي' : 'Next'} {ar ? <ChevronLeft className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
              </button>
            )}
            {step === 2 && (
              <button
                onClick={() => {
                  if (!primaryGuestId) { setError(ar ? 'اختر النزيل الرئيسي' : 'Select primary guest'); return; }
                  if (discountIssue) { setError(discountIssueText); return; }
                  // Blacklist two-step (check-in pattern): warn first,
                  // proceed on the second tap — never a hard block.
                  if (selectedGuest?.is_blacklisted && armedBlacklistGuestId !== selectedGuest.id) {
                    setArmedBlacklistGuestId(selectedGuest.id);
                    setError(ar ? '⚠ هذا الضيف في القائمة السوداء — راجع السبب أعلاه، واضغط «التالي» مرة أخرى للمتابعة رغم التحذير.' : '⚠ This guest is blacklisted — check the reason above, then press Next again to continue.');
                    return;
                  }
                  setError('');
                  setStep(3);
                }}
                className="btn-primary text-xs flex items-center gap-1"
              >
                {ar ? 'التالي' : 'Next'} {ar ? <ChevronLeft className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
              </button>
            )}
            {step === 3 && priceError && !previewsReady && (
              <button onClick={() => { setPriceError(''); setPriceRetry(n => n + 1); }} className="btn-primary text-xs flex items-center gap-1.5">
                {ar ? 'إعادة حساب الأسعار' : 'Retry prices'}
              </button>
            )}
            {step === 3 && (
              <button onClick={handleConfirm} disabled={saving || !previewsReady} className="btn-primary bg-emerald-600 hover:bg-emerald-700 text-xs flex items-center gap-1.5 disabled:opacity-50">
                <CheckCircle2 className="w-4 h-4" /> {saving ? (ar ? 'جاري الحفظ...' : 'Saving...') : bookingStatus === 'TENTATIVE' ? (ar ? 'حفظ كقيد الانتظار' : 'Save as tentative') : (ar ? 'تأكيد وحفظ الحجز' : 'Confirm Reservation')}
              </button>
            )}
          </div>
        </div>)}

        {/* Collect-now popup above the success screen — the existing
            payment flow (containers, FX, pending rules unchanged). */}
        {paymentOpen && createdBooking && (
          <MultiCurrencyPaymentModal
            open={paymentOpen}
            lang={lang}
            baseCurrency={baseCurrency}
            bookingId={createdBooking.bookingId}
            bookingNumber={createdBooking.bookingNumber}
            guestId={primaryGuestId ?? undefined}
            stayId={createdBooking.stayId}
            balanceDue={createdBooking.guestDue}
            containers={containers}
            defaultAmount={suggestedDepositAmount(createdBooking.guestDue, depositPercent) || undefined}
            canOverrideFx={!!effectiveUser?.permissions.includes('payments.fx_override')}
            onClose={() => setPaymentOpen(false)}
            onSuccess={() => { setPaymentOpen(false); setPaymentDone(true); onCreated(createdBooking.bookingId, 'refresh'); }}
          />
        )}
      </div>

      {/* Check-in now + print confirmation popups above the success screen. */}
      {createdBooking && (
        <>
          <CheckInNowModal
            open={checkInNowOpen}
            lang={lang}
            bookingId={createdBooking.bookingId}
            bookingNumber={createdBooking.bookingNumber}
            guestName={selectedGuest ? (selectedGuest.full_name_ar || selectedGuest.full_name) : ''}
            stays={createdBooking.stayRooms}
            onClose={() => setCheckInNowOpen(false)}
            onDone={() => { setCheckedInNow(true); onCreated(createdBooking.bookingId, 'refresh'); }}
          />
          <BookingConfirmationModal
            open={confirmPrintOpen}
            lang={lang}
            guestPhone={selectedGuest?.phone}
            data={{
              bookingNumber: createdBooking.bookingNumber,
              guestName: selectedGuest ? (selectedGuest.full_name_ar || selectedGuest.full_name) : '',
              roomNumbers: stays.map(st => `#${st.roomNumber}`),
              checkInDate: stays.map(st => st.checkInDate).sort()[0] || checkIn,
              checkOutDate: stays.map(st => st.checkOutDate).sort().slice(-1)[0] || checkOut,
              nights,
              total: createdBooking.total,
              paid: Math.max(0, createdBooking.total - createdBooking.guestDue - createdBooking.pending),
                pending: createdBooking.pending,
              due: createdBooking.guestDue,
              currency: createdBooking.currency,
              status: createdBooking.status,
              tentativeDeadlineAt: createdBooking.tentativeDeadlineAt
            }}
            onClose={() => setConfirmPrintOpen(false)}
          />
        </>
      )}

      {/* Track 4 OCR (WP-6): popup modal above the wizard (z-70 > wizard z-50). */}
      {ocrOpen && effectiveUser && (
        <OcrScanModal
          open={ocrOpen}
          lang={lang}
          user={effectiveUser}
          onClose={() => setOcrOpen(false)}
          onLinked={handleOcrLinked}
        />
      )}
    </div>
  );
};
