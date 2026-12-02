import React, { useEffect, useState } from 'react';
import { X, CalendarDays, BedDouble, Users, Percent, CheckCircle2, Search, AlertTriangle, ChevronLeft, ChevronRight, ScanText } from 'lucide-react';
import type { Lang, UserSession } from '../../types';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import { OcrScanModal, type OcrConfirmedGuest } from '../OcrScanModal';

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
  suiteMode?: string;
  suiteRate?: number;
  perRoom?: Array<{ roomId: number; nightlyRate: number; subtotalRoom: number; taxAmount: number; serviceChargeAmount: number; totalRoomAmount: number }>;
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
  guestIds: number[];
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
  /** Passed through to OcrScanModal for permission gating (ocr.scan / ocr.approve). */
  user?: UserSession;
  onClose: () => void;
  onCreated: (bookingId: number) => void;
}

const CURRENCIES = ['EGP', 'USD', 'EUR', 'SAR', 'AED', 'GBP'];

export const BookingWizardModal: React.FC<BookingWizardModalProps> = ({
  open, lang, baseCurrency, ratePlans, bookingSources, corporateAccounts, groups, initialGroupId, initialCheckInDate, initialCheckOutDate, initialRoomId, user, onClose, onCreated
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
  const todayStr = new Date().toISOString().slice(0, 10);
  const tomorrowStr = new Date(Date.now() + 86400000).toISOString().slice(0, 10);

  const [step, setStep] = useState(1);
  // Track 4 OCR (WP-6): scan an ID/passport from the guest step; the
  // confirmed guest is selected as primary automatically (see handleOcrLinked).
  const [ocrOpen, setOcrOpen] = useState(false);
  const [checkIn, setCheckIn] = useState(todayStr);
  const [checkOut, setCheckOut] = useState(tomorrowStr);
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
  const [primaryGuestId, setPrimaryGuestId] = useState<number | null>(null);

  const [ratePlanId, setRatePlanId] = useState<number | null>(null);
  const [halfDayMode, setHalfDayMode] = useState<'NONE' | 'BEFORE' | 'AFTER' | 'BOTH'>('NONE');
  const [bookingSourceId, setBookingSourceId] = useState<number | null>(null);
  const [corpId, setCorpId] = useState<number | null>(null);
  const [groupId, setGroupId] = useState<number | null>(initialGroupId ?? null);
  const [currency, setCurrency] = useState(baseCurrency);
  const [discountType, setDiscountType] = useState<'NONE' | 'PERCENT' | 'FIXED'>('NONE');
  const [discountValue, setDiscountValue] = useState(0);
  // Tax / service charge are OPT-IN: off by default, the hotel charges no
  // tax unless this box is ticked for the booking.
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
  const [depositExpected, setDepositExpected] = useState(0);
  const [notes, setNotes] = useState('');
  // Payment schedule (migration 034): how the guest pays — in full,
  // deposit + balance at checkout, or one night per day (due each
  // morning, reminded by the collections window). First-class: shown
  // on the booking card, editable later.
  const [paymentSchedule, setPaymentSchedule] = useState<'FULL' | 'DEPOSIT_BALANCE' | 'PER_DAY'>('FULL');
  // Per-booking reminder rhythm (days): 1 = every day. A 3-day booking
  // reminded yesterday is not nagged again until the rhythm elapses.
  const [reminderIntervalDays, setReminderIntervalDays] = useState(1);
  // Trusted guest — pays later (e.g. a company will pay, date unknown).
  // The reminder becomes a MANAGER follow-up, never a collection nag;
  // the balance due stays real and visible everywhere.
  const [payLater, setPayLater] = useState(false);
  const [payLaterNote, setPayLaterNote] = useState('');

  const [previews, setPreviews] = useState<Record<number, PricingPreview>>({});
  // Whole-suite quote, priced ONCE on the suite total by the server
  // (see /reservations/calculate with suiteMode=WHOLE) — the single
  // source of truth for a whole-suite booking's totals.
  const [suitePreview, setSuitePreview] = useState<PricingPreview | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      // D-3 — a fresh wizard every time it opens: the old wizard kept
      // the previous booking's step, dates and rooms when reopened, so
      // a second booking started on the old review step.
      setStep(1);
      setCheckIn(initialCheckInDate ?? todayStr);
      setCheckOut(initialCheckOutDate ?? tomorrowStr);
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
      setRatePlanId(null);
      setHalfDayMode('NONE');
      setBookingSourceId(null);
      setCorpId(null);
      setDiscountType('NONE');
      setDiscountValue(0);
      setApplyTax(false);
      setDepositExpected(0);
      setNotes('');
      setPaymentSchedule('FULL');
      setReminderIntervalDays(1);
      setPayLater(false);
      setPayLaterNote('');
      setExternalCode('');
      setCollectionMode('CHANNEL_COLLECTED');
      setPreviews({});
      setSuitePreview(null);
      setError('');
      setGroupId(initialGroupId ?? null);
      setCurrency(baseCurrency);
      apiFetch<{ guests: GuestOption[] }>('/api/guests?limit=40').then(d => setGuests(d.guests || [])).catch(() => {});
      apiFetch<{ property?: { tax_rate?: number; service_charge_rate?: number }; taxPolicy?: { taxEnabled: boolean; serviceEnabled: boolean }; bookingPolicy?: { depositPercent: number } }>('/api/settings')
        .then(d => {
          setTaxRates({ tax: d.property?.tax_rate ?? 0, service: d.property?.service_charge_rate ?? 0, taxEnabled: d.taxPolicy?.taxEnabled ?? false, serviceEnabled: d.taxPolicy?.serviceEnabled ?? false });
          setDepositPercent(d.bookingPolicy?.depositPercent ?? 0);
        })
        .catch(() => { setTaxRates(null); setDepositPercent(0); });
    }
  }, [open, initialGroupId, initialCheckInDate, initialCheckOutDate, initialRoomId, baseCurrency]);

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
          taxExempt: !applyTax,
          halfDayMode,
          // Quote in the booking currency — the server converts the
          // base-currency room rate at the live FX rate.
          currency
        })
      })
        .then(p => setPreviews(prev => ({ ...prev, [s.roomId]: p })))
        .catch(() => {});
    });
  }, [open, stays, ratePlanId, applyTax, halfDayMode, suiteMode, suiteId, currency]);

  useEffect(() => {
    if (!open || suiteMode !== 'WHOLE' || !suiteId || stays.length === 0) { setSuitePreview(null); return; }
    apiFetch<PricingPreview>('/api/reservations/calculate', {
      method: 'POST',
      body: JSON.stringify({
        suiteId,
        suiteMode: 'WHOLE',
        checkInDate: stays[0].checkInDate,
        checkOutDate: stays[0].checkOutDate,
        taxExempt: !applyTax,
        halfDayMode,
        // Quote in the booking currency — the server converts the
        // base-currency suite rate at the live FX rate.
        currency
      })
    })
      .then(p => setSuitePreview(p))
      .catch(() => setSuitePreview(null));
  }, [open, suiteMode, suiteId, stays, applyTax, halfDayMode, currency]);

  // (The early return lives just before the JSX below, NOT here: a hook
  // (the initialRoomId effect) sits after this point, and returning early
  // here would change the hook count between closed/open renders and
  // crash React with "rendered more hooks than during the previous
  // render" every time the wizard opens.)

  const searchGuests = (q: string) => {
    setGuestSearch(q);
    apiFetch<{ guests: GuestOption[] }>(`/api/guests${q ? `?q=${encodeURIComponent(q)}` : '?limit=40'}`)
      .then(d => setGuests(d.guests || []))
      .catch(() => {});
  };

  /** Track 4 OCR (WP-6): an approved scan lands the guest back in the wizard as primary. */
  const handleOcrLinked = (g: OcrConfirmedGuest) => {
    if (!g.guestId) return;
    const opt: GuestOption = {
      id: g.guestId, guest_code: '', full_name: g.fullName, full_name_ar: g.fullNameAr,
      phone: g.phone, id_number: g.idNumber
    };
    setGuests((prev) => (prev.some((x) => x.id === g.guestId) ? prev : [opt, ...prev]));
    setPrimaryGuestId(g.guestId);
    searchGuests('');
  };

  const fetchAvailability = async (ci: string = checkIn, co: string = checkOut, preselectRoomId?: number) => {
    if (co <= ci) {
      setError(ar ? 'تاريخ المغادرة يجب أن يكون بعد تاريخ الوصول' : 'Check-out must be after check-in');
      return;
    }
    setError('');
    setAvailLoading(true);
    try {
      const res = await apiFetch<{ rooms: RoomOption[]; suites: SuiteOption[] }>(`/api/reservations/availability?checkInDate=${ci}&checkOutDate=${co}`);
      setAvailRooms(res.rooms || []);
      setAvailSuites(res.suites || []);
      setFetchedRange({ in: ci, out: co });
      setStays([]);
      setSuiteChoice(null);
      setSuiteId(null);
      setSuiteMode('NONE');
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
      setError((e as Error).message);
    } finally {
      setAvailLoading(false);
    }
  };

  // Rooming pre-fill: when the wizard opens for a specific room, fetch
  // availability for the pre-filled dates right away so the room is
  // already selected (placed after fetchAvailability's definition).
  useEffect(() => {
    if (!open || !initialRoomId) return;
    fetchAvailability(initialCheckInDate ?? todayStr, initialCheckOutDate ?? tomorrowStr, initialRoomId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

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
          adults: 1,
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
  const grossTotal = Math.round((rawTotal + halfDayTotal) * 100) / 100;
  const discountAmt = discountType === 'PERCENT' ? Math.round((grossTotal * discountValue) / 100 * 100) / 100 : discountType === 'FIXED' ? discountValue : 0;
  const netTotal = Math.max(0, Math.round((grossTotal - discountAmt) * 100) / 100);

  const handleConfirm = async () => {
    if (!primaryGuestId) { setError(ar ? 'اختر النزيل الرئيسي' : 'Select primary guest'); return; }
    if (stays.length === 0) { setError(ar ? 'اختر غرفة واحدة على الأقل' : 'Select at least one room'); return; }
    if (depositExpected < 0) { setError(ar ? 'العربون لا يمكن أن يكون سالباً' : 'Deposit cannot be negative'); return; }
    if (depositExpected > netTotal) { setError(ar ? `العربون (${fmtMoney(depositExpected, baseCurrency)}) لا يمكن أن يتجاوز الإجمالي (${fmtMoney(netTotal, baseCurrency)})` : `Deposit (${fmtMoney(depositExpected, baseCurrency)}) cannot exceed the total (${fmtMoney(netTotal, baseCurrency)})`); return; }
    setSaving(true);
    setError('');
    try {
      const res = await apiFetch<{ bookingId: number }>('/api/reservations/bookings', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({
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
          depositExpected,
          notes,
          halfDayMode,
          paymentSchedule,
          reminderIntervalDays,
          payLater,
          payLaterNote: payLater ? payLaterNote.trim() : '',
          suiteId,
          suiteMode,
          stays: stays.map(s => ({
            roomId: s.roomId,
            checkInDate: s.checkInDate,
            checkOutDate: s.checkOutDate,
            ratePlanId,
            adults: s.adults,
            children: s.children,
            nightlyRateOverride: s.nightlyRateOverride,
            guestIds: s.guestIds
          }))
        })
      });
      onCreated(res.bookingId);
      onClose();
    } catch (e: unknown) {
      setError((e as Error).message);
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
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-4xl max-h-[92vh] flex flex-col shadow-2xl">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div>
            <h3 className="font-extrabold text-base text-slate-900 dark:text-white">{ar ? 'إنشاء حجز جديد' : 'Create New Reservation'}</h3>
            <p className="text-xs text-slate-500">{ar ? 'التحقق من التوافر والأسعار يتم مباشرة عبر الخادم' : 'Availability and pricing verified live on server'}</p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-5 h-5" /></button>
        </div>

        {/* 3-Step Stepper */}
        <div className="px-5 py-3 bg-slate-50 dark:bg-slate-800/50 border-b border-slate-200 dark:border-slate-800 flex items-center gap-1.5 overflow-x-auto">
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
        </div>

        {/* Pinned price summary — visible on every step once rooms are
            picked, so the receptionist always sees the money while
            choosing the guest, the discount and the deposit. */}
        {stays.length > 0 && !datesStale && (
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
            <span>
              <span className="text-slate-500">{ar ? 'العربون:' : 'Deposit:'}</span>{' '}
              <strong>{fmtMoney(depositExpected, currency)}</strong>
            </span>
            <span>
              <span className="text-slate-500">{ar ? 'المتبقي بعد العربون:' : 'Due after deposit:'}</span>{' '}
              <strong className="text-rose-600">{fmtMoney(Math.max(netTotal - depositExpected, 0), currency)}</strong>
            </span>
          </div>
        )}

        {/* Body */}
        <div className="p-5 overflow-y-auto flex-1 space-y-4">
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
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 items-end">
                <div>
                  <label className="label">{ar ? 'تاريخ الوصول' : 'Check-in Date'}</label>
                  <input type="date" value={checkIn} onChange={e => setCheckIn(e.target.value)} className="input" />
                </div>
                <div>
                  <label className="label">{ar ? 'تاريخ المغادرة' : 'Check-out Date'}</label>
                  <input type="date" value={checkOut} onChange={e => setCheckOut(e.target.value)} className="input" />
                </div>
                <button onClick={() => fetchAvailability()} disabled={availLoading} className="btn-primary flex items-center justify-center gap-2">
                  {availLoading ? (ar ? 'جاري فحص التوافر...' : 'Checking availability...') : (ar ? 'عرض الغرف المتاحة' : 'Show Available Rooms')}
                </button>
              </div>
              <p className="text-[11px] text-slate-500">
                {ar ? 'سيعرض النظام الغرف المتاحة فعلياً فقط لهذه الفترة — اختر غرفة أو أكثر، ثم خصّص كل غرفة بالأسفل.' : 'Only actually available rooms will be shown for this range — pick one or more rooms, then configure each one below.'}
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
              {availRooms.length === 0 ? (
                <div className="p-8 text-center text-xs text-slate-500 border border-dashed rounded-xl">{ar ? 'لا توجد غرف متاحة في هذه التواريخ' : 'No rooms available for selected dates'}</div>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2.5">
                  {availRooms.map(r => {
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
            <div className="space-y-3">
              <div className="text-xs font-bold text-slate-700 dark:text-slate-300">{ar ? 'تخصيص التواريخ وعدد النزلاء لكل غرفة' : 'Configure dates & occupancy per room'}</div>
              {stays.map(s => (
                <div key={s.roomId} className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 grid grid-cols-2 sm:grid-cols-5 gap-3 items-end text-xs">
                  <div>
                    <div className="font-bold text-sm">#{s.roomNumber}</div>
                    <div className="text-slate-500">{s.roomTypeName}</div>
                  </div>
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
                    <input type="number" min={1} value={s.adults} onChange={e => updateStay(s.roomId, { adults: Number(e.target.value) })} className="input py-1.5 text-xs" />
                  </div>
                  <div>
                    <label className="text-[11px] text-slate-500 block mb-1">{ar ? 'الأطفال' : 'Children'}</label>
                    <input type="number" min={0} value={s.children} onChange={e => updateStay(s.roomId, { children: Number(e.target.value) })} className="input py-1.5 text-xs" />
                  </div>
                </div>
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
                <label className="label">{ar ? 'النزيل الرئيسي للحجز *' : 'Primary Guest *'}</label>
                <div className="relative mb-2">
                  <Search className="w-4 h-4 text-slate-400 absolute top-2.5 start-3" />
                  <input type="text" value={guestSearch} onChange={e => searchGuests(e.target.value)} placeholder={ar ? 'ابحث بالاسم أو الهاتف أو الهوية...' : 'Search guest...'} className="input ps-9" />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-44 overflow-y-auto">
                  {guests.map(g => (
                    <button key={g.id} type="button" onClick={() => setPrimaryGuestId(g.id)}
                      className={`p-2.5 rounded-xl border text-start cursor-pointer ${primaryGuestId === g.id ? 'border-blue-600 bg-blue-50 dark:bg-blue-900/30' : 'border-slate-200 dark:border-slate-700'}`}>
                      <div className="font-bold">{g.full_name_ar || g.full_name}</div>
                      <div className="text-[11px] text-slate-500">{g.guest_code} • {g.phone}</div>
                    </button>
                  ))}
                </div>
              </div>

              {stays.length > 0 && (
                <div className="space-y-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                  <div className="font-bold">{ar ? 'تعيين مرافقين لكل غرفة (اختياري)' : 'Assign room guests (optional)'}</div>
                  {stays.map(s => (
                    <div key={s.roomId} className="p-2.5 rounded-xl border border-slate-200 dark:border-slate-700">
                      <div className="font-semibold mb-1.5">#{s.roomNumber} ({s.roomTypeName})</div>
                      <div className="flex flex-wrap gap-1.5">
                        {guests.slice(0, 12).map(g => {
                          const picked = s.guestIds.includes(g.id);
                          return (
                            <button key={g.id} type="button" onClick={() => toggleStayGuest(s.roomId, g.id)}
                              className={`px-2 py-1 rounded-lg text-[11px] border cursor-pointer ${picked ? 'bg-blue-600 text-white border-blue-600' : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700'}`}>
                              {g.full_name_ar || g.full_name}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Step 2 (continued): Pricing, Currency & Discounts */}
          {step === 2 && (
            <div className="space-y-4 text-xs">
              <div className="font-extrabold text-sm text-slate-800 dark:text-slate-100 pt-2 border-t border-slate-200 dark:border-slate-800">{ar ? 'الأسعار والخصم' : 'Pricing & Discount'}</div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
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
                <div>
                  <label className="label">{ar ? 'مصدر الحجز' : 'Source'}</label>
                  <select value={bookingSourceId ?? ''} onChange={e => setBookingSourceId(e.target.value ? Number(e.target.value) : null)} className="input">
                    <option value="">{ar ? 'مباشر' : 'Direct'}</option>
                    {bookingSources.map(bs => <option key={bs.id} value={bs.id}>{ar ? bs.name_ar : bs.name_en}</option>)}
                  </select>
                </div>
                <div>
                  <label className="label">{ar ? 'المجموعة' : 'Group'}</label>
                  <select value={groupId ?? ''} onChange={e => setGroupId(e.target.value ? Number(e.target.value) : null)} className="input">
                    <option value="">{ar ? 'بدون مجموعة' : 'No Group'}</option>
                    {groups.map(g => <option key={g.id} value={g.id}>{g.group_name} ({g.group_code})</option>)}
                  </select>
                </div>
              </div>

              {/* Channel booking: shown only when the chosen source is a channel */}
              {selectedChannel && (
                <div className="mt-1 rounded-lg border-2 border-amber-300 bg-amber-50 dark:bg-amber-950/30 px-2 py-1.5">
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

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 items-end">
                <div>
                  <label className="label">{ar ? 'نوع الخصم' : 'Discount Type'}</label>
                  <select value={discountType} onChange={e => setDiscountType(e.target.value as typeof discountType)} className="input">
                    <option value="NONE">{ar ? 'بدون خصم' : 'None'}</option>
                    <option value="PERCENT">{ar ? 'نسبة مئوية %' : 'Percentage %'}</option>
                    <option value="FIXED">{ar ? 'مبلغ ثابت' : 'Fixed Amount'}</option>
                  </select>
                </div>
                <div>
                  <label className="label">{ar ? 'قيمة الخصم' : 'Discount Value'}</label>
                  <input type="number" step="0.01" disabled={discountType === 'NONE'} value={discountValue} onChange={e => setDiscountValue(Number(e.target.value))} className="input disabled:opacity-50" />
                </div>
                <div>
                  <label className="label">{ar ? 'العربون المتوقع' : 'Expected Deposit'}</label>
                  <input type="number" step="0.01" value={depositExpected} onChange={e => setDepositExpected(Number(e.target.value))} className="input" />
                  {depositPercent > 0 && depositExpected === 0 && (
                    <button type="button" onClick={() => setDepositExpected(Math.round(netTotal * depositPercent) / 100)} className="text-[11px] text-amber-600 font-semibold mt-1">
                      {ar ? `تطبيق عربون الفندق الافتراضي (${depositPercent}%)` : `Apply hotel default deposit (${depositPercent}%)`}
                    </button>
                  )}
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

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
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
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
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

              {/* Payment schedule + reminder rhythm + trusted pay-later
                  (migration 034). Per-day = one night's amount due each
                  morning, reminded by the collections window. */}
              <div className="space-y-3 rounded-xl border border-slate-200 dark:border-slate-700 p-3">
                <div className="font-bold">{ar ? 'طريقة الدفع والتذكير' : 'Payment schedule & reminders'}</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                  {([
                    { v: 'FULL', ar: 'دفع كامل', en: 'Pay in full', hintAr: 'كل المبلغ دفعة واحدة', hintEn: 'Everything in one payment' },
                    { v: 'DEPOSIT_BALANCE', ar: 'عربون + باقي', en: 'Deposit + balance', hintAr: 'عربون الآن والباقي عند المغادرة', hintEn: 'Deposit now, balance at checkout' },
                    { v: 'PER_DAY', ar: 'دفع يومي', en: 'Pay per day', hintAr: 'قسط كل ليلة يُستحق كل صباح', hintEn: 'One night due each morning' }
                  ] as const).map((o) => (
                    <button
                      key={o.v}
                      type="button"
                      onClick={() => setPaymentSchedule(o.v)}
                      className={`p-2.5 rounded-xl border text-start cursor-pointer ${paymentSchedule === o.v ? 'border-[#c9a227] bg-amber-50 dark:bg-amber-950/30 ring-1 ring-[#c9a227]/40' : 'border-slate-200 dark:border-slate-700'}`}
                    >
                      <div className="font-bold">{ar ? o.ar : o.en}</div>
                      <div className="text-[11px] text-slate-500">{ar ? o.hintAr : o.hintEn}</div>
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
                  {taxTotal > 0 && <div><span className="text-slate-500">{ar ? 'الضريبة:' : 'Tax:'}</span> <strong>{fmtMoney(taxTotal, currency)}</strong></div>}
                  {serviceTotal > 0 && <div><span className="text-slate-500">{ar ? 'رسم الخدمة:' : 'Service charge:'}</span> <strong>{fmtMoney(serviceTotal, currency)}</strong></div>}
                  {cityTaxTotal > 0 && <div><span className="text-slate-500">{ar ? 'ضريبة المدينة:' : 'City tax:'}</span> <strong>{fmtMoney(cityTaxTotal, currency)}</strong></div>}
                  <div><span className="text-slate-500">{(taxTotal + serviceTotal + cityTaxTotal) > 0 ? (ar ? 'إجمالي الليالي (شامل الضريبة والخدمة):' : 'Nights total (incl. tax & service):') : (ar ? 'إجمالي الليالي:' : 'Nights total:')}</span> <strong>{fmtMoney(rawTotal, currency)}</strong></div>
                  {halfDayTotal > 0 && (
                    <div><span className="text-slate-500">{ar ? 'نصف اليوم:' : 'Half-day:'}</span> <strong className="text-violet-600">{fmtMoney(halfDayTotal, currency)}</strong> <span className="text-slate-400">({halfDayMode === 'BOTH' ? (ar ? 'قبل وبعد' : 'before + after') : halfDayMode === 'BEFORE' ? (ar ? 'قبل الوصول' : 'before arrival') : (ar ? 'بعد المغادرة' : 'after departure')})</span></div>
                  )}
                  <div><span className="text-slate-500">{ar ? 'الصافي بعد الخصم:' : 'Net Total:'}</span> <strong className="text-emerald-600 text-sm">{fmtMoney(netTotal, currency)}</strong></div>
                  <div><span className="text-slate-500">{ar ? 'العربون المتوقع:' : 'Expected deposit:'}</span> <strong>{fmtMoney(depositExpected, currency)}</strong></div>
                  <div><span className="text-slate-500">{ar ? 'المتبقي بعد العربون:' : 'Remaining after deposit:'}</span> <strong>{fmtMoney(Math.max(netTotal - depositExpected, 0), currency)}</strong></div>
                  <div><span className="text-slate-500">{ar ? 'طريقة الدفع:' : 'Payment schedule:'}</span> <strong>{paymentSchedule === 'PER_DAY' ? (ar ? 'دفع يومي (قسط كل ليلة)' : 'Pay per day (one night at a time)') : paymentSchedule === 'DEPOSIT_BALANCE' ? (ar ? 'عربون + باقي عند المغادرة' : 'Deposit + balance at checkout') : (ar ? 'دفع كامل' : 'Pay in full')}</strong></div>
                  <div><span className="text-slate-500">{ar ? 'تذكير التحصيل:' : 'Collection reminder:'}</span> <strong>{ar ? `كل ${reminderIntervalDays} ${reminderIntervalDays === 1 ? 'يوم' : 'أيام'}` : `Every ${reminderIntervalDays} day(s)`}</strong></div>
                  {payLater && (
                    <div><span className="text-slate-500">{ar ? 'دفع آجل:' : 'Pay later:'}</span> <strong className="text-amber-600">{payLaterNote || (ar ? 'ضيف موثوق — الدافع غير محدد بعد' : 'Trusted guest — payer not specified yet')}</strong></div>
                  )}
                </div>
                {depositExpected > 0 && (
                  <p className="text-[11px] text-amber-600 dark:text-amber-400 font-semibold">
                    {ar ? 'لن يتم تسجيل الوصول قبل دفع العربون كاملاً.' : 'Check-in will be blocked until the deposit is fully paid.'}
                  </p>
                )}
              </div>

              <div className="space-y-2">
                {stays.map(s => {
                  const p = previews[s.roomId];
                  // Whole-suite: each room shows its distributed share of the
                  // suite total (split nightly rate + its share of tax/service).
                  const suitePerRoom = isWholeSuite ? suitePreview.perRoom?.find(pr => pr.roomId === s.roomId) : undefined;
                  const roomTotal = suitePerRoom
                    ? suitePerRoom.totalRoomAmount
                    : p
                      ? p.totalRoomAmount + (p.halfDayAmount || 0)
                      : null;
                  const roomHalfDay = suitePerRoom ? 0 : (p?.halfDayAmount || 0);
                  return (
                    <div key={s.roomId} className="p-3 rounded-xl border border-slate-200 dark:border-slate-700 flex items-center justify-between">
                      <div>
                        <div className="font-bold">#{s.roomNumber} — {s.roomTypeName}</div>
                        <div className="text-slate-500">{s.checkInDate} → {s.checkOutDate} • {s.adults} {ar ? 'بالغ' : 'A'}, {s.children} {ar ? 'طفل' : 'C'}</div>
                        {suitePerRoom && <div className="text-slate-400 text-[11px]">{ar ? `حصة السويت: ${fmtMoney(suitePerRoom.nightlyRate, currency)} / ليلة${applyTax ? ' + ضريبة وخدمة' : ''}` : `Suite share: ${fmtMoney(suitePerRoom.nightlyRate, currency)} / night${applyTax ? ' + tax & service' : ''}`}</div>}
                      </div>
                      <div className="text-end font-bold">
                        {roomTotal !== null ? fmtMoney(roomTotal, currency) : '…'}
                        {roomHalfDay > 0 && <div className="text-[11px] font-semibold text-violet-600">{ar ? `منها نصف يوم: ${fmtMoney(roomHalfDay, currency)}` : `incl. half-day: ${fmtMoney(roomHalfDay, currency)}`}</div>}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50/70 dark:bg-slate-800/40">
          <div className="text-xs font-bold text-slate-700 dark:text-slate-300">
            {stays.length > 0 && <>{ar ? 'الإجمالي التقديري:' : 'Est. Total:'} <span className="text-blue-600">{fmtMoney(netTotal, currency)}</span>{halfDayTotal > 0 && <span className="text-violet-600"> ({ar ? 'يشمل نصف يوم' : 'incl. half-day'} {fmtMoney(halfDayTotal, currency)})</span>}</>}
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
                  setError('');
                  setStep(3);
                }}
                className="btn-primary text-xs flex items-center gap-1"
              >
                {ar ? 'التالي' : 'Next'} {ar ? <ChevronLeft className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
              </button>
            )}
            {step === 3 && (
              <button onClick={handleConfirm} disabled={saving} className="btn-primary bg-emerald-600 hover:bg-emerald-700 text-xs flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4" /> {saving ? (ar ? 'جاري التأكيد...' : 'Confirming...') : (ar ? 'تأكيد وحفظ الحجز' : 'Confirm Reservation')}
              </button>
            )}
          </div>
        </div>
      </div>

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
