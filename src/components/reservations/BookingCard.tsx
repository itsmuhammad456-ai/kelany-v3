import React from 'react';
import {
  Eye, LogIn, LogOut, CreditCard, Edit3, Printer, XCircle,
  BedDouble, Calendar, Users, Globe, Layers, Clock, PenLine, UtensilsCrossed
} from 'lucide-react';
import type { Lang, UserSession } from '../../types';
import { fmtMoney } from '../../i18n';

export interface StaySummary {
  id: number;
  stay_number: string;
  room_id: number;
  room_number: string;
  room_type_id?: number;
  room_type_name_ar: string;
  room_type_name_en?: string;
  check_in_date: string;
  check_out_date: string;
  nightly_rate: number;
  total_room_amount: number;
  status: string;
  adults: number;
  children: number;
  meal_plan: string;
  half_day_before?: number | boolean;
  half_day_after?: number | boolean;
  half_day_amount?: number;
  effectiveCheckInDate?: string;
  effectiveCheckOutDate?: string;
  suite_id?: number | null;
  suite_name_ar?: string;
  suite_name_en?: string;
}

export interface ServicesSummaryItem {
  key: 'buffet' | 'laundry' | 'tours' | 'transfers' | 'extras' | string;
  labelAr: string;
  labelEn: string;
  count: number;
  unitAr: string;
  unitEn: string;
  total: number;
}

export interface BookingRow {
  id: number;
  booking_number: string;
  booking_group_id?: number | null;
  booking_source_id?: number | null;
  status: string;
  currency?: string;
  discount_type?: string;
  discount_value?: number;
  deposit_expected?: number;
  tax_exempt?: number;
  full_name: string;
  full_name_ar: string;
  phone: string;
  group_code?: string;
  group_name?: string;
  source_name_ar?: string;
  source_name_en?: string;
  payment_methods?: string;
  created_at: string;
  notes: string;
  half_day_mode?: 'NONE' | 'BEFORE' | 'AFTER' | 'BOTH' | string;
  suite_id?: number | null;
  suite_mode?: 'NONE' | 'WHOLE' | 'ROOMS' | string;
  stays: StaySummary[];
  servicesSummary?: { items: ServicesSummaryItem[]; total: number };
  /** Buffet-only summary for this booking (server-enriched): buffet
      total / approved-paid / remaining and order count. The booking card
      shows this line so the buffet is visible from the reservation,
      while the buffet card itself shows buffet numbers only. */
  buffet?: { total: number; paid: number; remaining: number; ordersCount: number };
  financials: {
    totalCharges: number;
    plannedUnpostedRoomAmount: number;
    approvedCollected: number;
    approvedAwaitingGateway: number;
    pendingApprovalAmount: number;
    rejectedAmount: number;
    balanceDue: number;
    /** True when a legacy payment could not be converted (no stored FX
        rate): its amount is NOT in Paid, so Due may be overstated.
        `legacyFxCurrencies` names the unconverted currencies. */
    legacyFxUnknown?: boolean;
    legacyFxCurrencies?: string[];
    depositExpected?: number;
    depositPaid?: number;
    depositRemaining?: number;
    depositStatus?: 'NONE' | 'UNPAID' | 'PARTIAL' | 'PAID';
    servicesTotal?: number;
    halfDayTotal?: number;
    grossTotal?: number;
    totalAmount?: number;
    overpayment?: number;
    roomTotal?: number;
    discountAmount?: number;
  };
}

export const BOOKING_STATUS_META: Record<string, { ar: string; en: string; cls: string }> = {
  DRAFT:       { ar: 'مؤقت',         en: 'Draft',       cls: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300' },
  CONFIRMED:   { ar: 'مؤكد',         en: 'Confirmed',   cls: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300' },
  PARTIAL_IN:  { ar: 'وصول جزئي',    en: 'Partial In',  cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
  CHECKED_IN:  { ar: 'مقيم',         en: 'Checked In',  cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300' },
  PARTIAL_OUT: { ar: 'مغادرة جزئية', en: 'Partial Out', cls: 'bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-300' },
  CHECKED_OUT: { ar: 'غادر',         en: 'Checked Out', cls: 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-300' },
  CANCELLED:   { ar: 'ملغى',         en: 'Cancelled',   cls: 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300' },
  NO_SHOW:     { ar: 'لم يحضر',      en: 'No Show',     cls: 'bg-orange-100 text-orange-700 dark:bg-orange-900/40 dark:text-orange-300' },
};

export const STAY_STATUS_META: Record<string, { ar: string; en: string; cls: string }> = {
  CONFIRMED:   { ar: 'مؤكد',    en: 'Confirmed',   cls: 'bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300' },
  CHECKED_IN:  { ar: 'مقيم',    en: 'Checked In',  cls: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300' },
  CHECKED_OUT: { ar: 'غادر',    en: 'Checked Out', cls: 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400' },
  CANCELLED:   { ar: 'ملغى',    en: 'Cancelled',   cls: 'bg-rose-50 text-rose-600 dark:bg-rose-900/30 dark:text-rose-300' },
  NO_SHOW:     { ar: 'لم يحضر', en: 'No Show',     cls: 'bg-orange-50 text-orange-600 dark:bg-orange-900/30 dark:text-orange-300' },
};

export function nightsBetween(a: string, b: string) {
  return Math.max(1, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 86400000));
}

export function getBookingTotal(b: BookingRow): number {
  const f = b.financials;
  const staysSum = b.stays.filter(s => s.status !== 'CANCELLED').reduce((acc, s) => acc + (s.total_room_amount || 0), 0);
  return Math.max(f.totalCharges + f.plannedUnpostedRoomAmount, staysSum);
}

interface BookingCardProps {
  booking: BookingRow;
  lang: Lang;
  currency: string;
  user: UserSession;
  onOpenDetails: (b: BookingRow) => void;
  onStayAction: (b: BookingRow, stay: StaySummary, action: 'checkin' | 'checkout' | 'edit' | 'cancel') => void;
  onOpenPayment: (b: BookingRow) => void;
  onPrint: (b: BookingRow) => void;
  /** Full booking edit (guest, pricing, stays, half-day). Optional — when absent only stay edit is offered. */
  onOpenEdit?: (b: BookingRow) => void;
  /** Open this booking's buffet card (buffet page). */
  onOpenBuffet?: (b: BookingRow) => void;
}

export const BookingCard: React.FC<BookingCardProps> = ({
  booking, lang, currency, user, onOpenDetails, onStayAction, onOpenPayment, onPrint, onOpenEdit, onOpenBuffet
}) => {
  const ar = lang === 'ar';
  const perms = new Set(user.permissions);
  const canOperate = perms.has('frontdesk.operate');
  const canEdit = perms.has('reservations.edit');
  const canCancel = perms.has('reservations.cancel');
  const canPay = perms.has('payments.record');

  const statusMeta = BOOKING_STATUS_META[booking.status] || BOOKING_STATUS_META.CONFIRMED;
  const activeStays = booking.stays.filter(s => s.status !== 'CANCELLED');
  const displayStays = activeStays.length > 0 ? activeStays : booking.stays;
  const firstStay = displayStays[0];
  const minIn = displayStays.reduce((m, s) => (!m || s.check_in_date < m ? s.check_in_date : m), '');
  const maxOut = displayStays.reduce((m, s) => (!m || s.check_out_date > m ? s.check_out_date : m), '');
  const totalNights = minIn && maxOut ? nightsBetween(minIn, maxOut) : 0;
  const totalGuests = displayStays.reduce((sum, s) => sum + (s.adults || 1) + (s.children || 0), 0);

  const totalAmount = getBookingTotal(booking);
  const paidAmount = booking.financials.approvedCollected;
  const balanceDue = booking.financials.balanceDue;
  const paidPct = totalAmount > 0 ? Math.min(100, Math.round((paidAmount / totalAmount) * 100)) : 0;

  const firstConfirmedStay = booking.stays.find(s => s.status === 'CONFIRMED');
  const firstCheckedInStay = booking.stays.find(s => s.status === 'CHECKED_IN');
  const primaryEditableStay = firstConfirmedStay || firstCheckedInStay || firstStay;

  const payIndicator =
    balanceDue <= 0.01 && totalAmount > 0
      ? { label: ar ? 'مدفوع بالكامل' : 'Paid', bar: 'bg-emerald-500', text: 'text-emerald-600 dark:text-emerald-400' }
      : paidAmount > 0
      ? { label: ar ? 'مدفوع جزئياً' : 'Partial', bar: 'bg-amber-500', text: 'text-amber-600 dark:text-amber-400' }
      : { label: ar ? 'غير مدفوع' : 'Unpaid', bar: 'bg-rose-500', text: 'text-rose-600 dark:text-rose-400' };

  return (
    <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm hover:shadow-md hover:border-blue-300 dark:hover:border-blue-700 transition-all flex flex-col justify-between overflow-hidden">
      {/* Top Header */}
      <div className="p-3.5 pb-2.5 border-b border-slate-100 dark:border-slate-800/80">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <button
              onClick={() => onOpenDetails(booking)}
              className="text-start font-bold text-sm text-slate-900 dark:text-white hover:text-blue-600 dark:hover:text-blue-400 truncate block w-full cursor-pointer"
            >
              {booking.full_name_ar || booking.full_name}
            </button>
            <div className="flex items-center gap-1.5 mt-0.5 text-[11px] text-slate-500">
              <span className="font-mono font-semibold text-slate-700 dark:text-slate-300">{booking.booking_number}</span>
              {booking.phone && <span>• {booking.phone}</span>}
            </div>
          </div>
          <span className={`shrink-0 px-2 py-0.5 rounded-full text-[11px] font-bold ${statusMeta.cls}`}>
            {ar ? statusMeta.ar : statusMeta.en}
          </span>
        </div>

        {/* Suite pill: whole-suite booking vs individual rooms of a suite */}
        {(booking.suite_mode === 'WHOLE' || booking.suite_mode === 'ROOMS') && (
          <div className="flex flex-wrap items-center gap-1.5 mt-2">
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-violet-100 dark:bg-violet-900/40 text-[10px] font-bold text-violet-700 dark:text-violet-300">
              <BedDouble className="w-3 h-3" />
              {booking.suite_mode === 'WHOLE'
                ? (ar ? `سويت كامل: ${booking.stays[0]?.suite_name_ar || ''}` : `Whole suite: ${booking.stays[0]?.suite_name_en || ''}`)
                : (ar ? `غرفة من سويت: ${booking.stays[0]?.suite_name_ar || ''}` : `Room from suite: ${booking.stays[0]?.suite_name_en || ''}`)}
            </span>
          </div>
        )}

        {/* Source & Group pills */}
        {(booking.source_name_ar || booking.group_code || (booking as any).channel_id) && (
          <div className="flex flex-wrap items-center gap-1.5 mt-2">
            {booking.source_name_ar && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 dark:bg-slate-800 text-[10px] font-medium text-slate-600 dark:text-slate-300">
                <Globe className="w-3 h-3" /> {ar ? booking.source_name_ar : (booking.source_name_en || booking.source_name_ar)}
              </span>
            )}
            {/* Channel badge + collection mode: who collects the room rate */}
            {(booking as any).channel_id && (
              <>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-100 dark:bg-amber-900/40 text-[10px] font-bold text-amber-700 dark:text-amber-300">
                  <Globe className="w-3 h-3" /> {ar ? 'قناة' : 'Channel'}
                </span>
                <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold ${(booking as any).collection_mode === 'CHANNEL_COLLECTED' ? 'bg-sky-100 dark:bg-sky-900/40 text-sky-700 dark:text-sky-300' : 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300'}`}>
                  {(booking as any).collection_mode === 'CHANNEL_COLLECTED'
                    ? (ar ? 'تحصيل القناة' : 'Channel collects')
                    : (ar ? 'دفع في الفندق' : 'Pay at property')}
                </span>
              </>
            )}
            {booking.group_code && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-50 dark:bg-indigo-900/30 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300">
                <Layers className="w-3 h-3" /> {booking.group_name || booking.group_code}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Middle: Room(s) & Dates */}
      <div className="p-3.5 py-2.5 space-y-2 text-xs">
        {booking.stays.length <= 1 && firstStay ? (
          <div className="flex items-center justify-between gap-2 bg-slate-50 dark:bg-slate-800/60 rounded-xl px-2.5 py-2">
            <div className="flex items-center gap-2 min-w-0">
              <BedDouble className="w-4 h-4 text-blue-500 shrink-0" />
              <div className="truncate">
                <span className="font-bold text-slate-800 dark:text-slate-100">#{firstStay.room_number}</span>
                <span className="text-slate-500 mx-1">•</span>
                <span className="text-slate-600 dark:text-slate-300">{ar ? firstStay.room_type_name_ar : (firstStay.room_type_name_en || firstStay.room_type_name_ar)}</span>
                <span className="text-slate-500 mx-1">•</span>
                <span className="font-bold text-emerald-600">{fmtMoney(firstStay.nightly_rate, currency)}{ar ? ' / ليلة' : ' / night'}</span>
              </div>
            </div>
            <span className="inline-flex items-center gap-1 text-[11px] text-slate-500 shrink-0">
              <Users className="w-3 h-3" /> {totalGuests}
            </span>
          </div>
        ) : (
          <div className="bg-slate-50 dark:bg-slate-800/60 rounded-xl p-2 space-y-1">
            <div className="flex items-center justify-between text-[11px] font-semibold text-slate-600 dark:text-slate-300 px-1">
              <span className="flex items-center gap-1"><BedDouble className="w-3.5 h-3.5 text-blue-500" /> {booking.stays.length} {ar ? 'غرف' : 'Rooms'}</span>
              <span className="flex items-center gap-1"><Users className="w-3 h-3" /> {totalGuests} {ar ? 'نزلاء' : 'Guests'}</span>
            </div>
            <div className="space-y-1 max-h-20 overflow-y-auto">
              {booking.stays.map(st => {
                const sm = STAY_STATUS_META[st.status] || STAY_STATUS_META.CONFIRMED;
                return (
                  <div key={st.id} className="flex items-center justify-between text-[11px] bg-white dark:bg-slate-900 rounded-lg px-2 py-1 border border-slate-100 dark:border-slate-800">
                    <span className="font-bold">#{st.room_number} <span className="font-normal text-slate-500">({st.room_type_name_ar} • {fmtMoney(st.nightly_rate, currency)}{ar ? '/ليلة' : '/night'})</span></span>
                    <span className={`px-1.5 py-0.2 rounded text-[10px] font-semibold ${sm.cls}`}>{ar ? sm.ar : sm.en}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Dates & Nights */}
        {minIn && maxOut && (
          <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-400 px-0.5">
            <span className="flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-slate-400" />
              <span className="font-medium text-slate-700 dark:text-slate-300">{minIn}</span>
              <span>→</span>
              <span className="font-medium text-slate-700 dark:text-slate-300">{maxOut}</span>
            </span>
            <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 font-bold text-slate-700 dark:text-slate-300">
              {totalNights} {ar ? 'ليالٍ' : 'N'}
            </span>
          </div>
        )}

        {/* Financial Summary & Progress */}
        <div className="pt-1.5 space-y-1.5">
          <div className="grid grid-cols-3 gap-1.5 text-center bg-slate-50 dark:bg-slate-800/40 rounded-xl p-2 border border-slate-100 dark:border-slate-800">
            <div>
              <div className="text-[10px] text-slate-500">{ar ? 'الإجمالي' : 'Total'}</div>
              <div className="font-bold text-slate-800 dark:text-slate-100 text-[11px]">{fmtMoney(totalAmount, currency)}</div>
            </div>
            <div>
              <div className="text-[10px] text-slate-500">{ar ? 'المدفوع' : 'Paid'}</div>
              <div className="font-bold text-emerald-600 dark:text-emerald-400 text-[11px]">{fmtMoney(paidAmount, currency)}</div>
            </div>
            <div>
              <div className="text-[10px] text-slate-500">{ar ? 'المتبقي' : 'Due'}</div>
              <div className={`font-bold text-[11px] ${balanceDue > 0.01 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                {fmtMoney(balanceDue, currency)}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <div className="flex-1 h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
              <div className={`h-full rounded-full transition-all ${payIndicator.bar}`} style={{ width: `${paidPct}%` }} />
            </div>
            <span className={`text-[10px] font-bold shrink-0 ${payIndicator.text}`}>{payIndicator.label}</span>
          </div>

          {booking.financials.pendingApprovalAmount > 0 && (
            <div className="flex items-center gap-1 text-[10px] text-amber-600 dark:text-amber-400 font-medium">
              <Clock className="w-3 h-3" />
              {ar ? `بانتظار موافقة: ${fmtMoney(booking.financials.pendingApprovalAmount, currency)}` : `Pending approval: ${fmtMoney(booking.financials.pendingApprovalAmount, currency)}`}
            </div>
          )}

          {/* Track 1 P0 — money exceptions, each its own line, only when
              it exists. Pending never reduces Due; gateway money is in
              flight (not paid yet); overpayment is shown, never netted
              silently; rejected money is not hidden. */}
          {booking.financials.approvedAwaitingGateway > 0 && (
            <div className="flex items-center gap-1 text-[10px] text-sky-600 dark:text-sky-400 font-medium">
              <Clock className="w-3 h-3" />
              {ar ? `بانتظار التسوية من البوابة: ${fmtMoney(booking.financials.approvedAwaitingGateway, currency)}` : `Awaiting gateway settlement: ${fmtMoney(booking.financials.approvedAwaitingGateway, currency)}`}
            </div>
          )}

          {(booking.financials.overpayment || 0) > 0 && (
            <div className="flex items-center gap-1 text-[10px] text-emerald-600 dark:text-emerald-400 font-medium">
              <CreditCard className="w-3 h-3" />
              {ar ? `مدفوع زيادة: ${fmtMoney(booking.financials.overpayment || 0, currency)}` : `Overpaid: ${fmtMoney(booking.financials.overpayment || 0, currency)}`}
            </div>
          )}

          {booking.financials.rejectedAmount > 0 && (
            <div className="flex items-center gap-1 text-[10px] text-slate-500 dark:text-slate-400 font-medium">
              <XCircle className="w-3 h-3" />
              {ar ? `مدفوعات مرفوضة: ${fmtMoney(booking.financials.rejectedAmount, currency)}` : `Rejected payments: ${fmtMoney(booking.financials.rejectedAmount, currency)}`}
            </div>
          )}

          {booking.financials.legacyFxUnknown && (
            <div className="flex items-start gap-1 rounded-md bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 px-1.5 py-1 text-[10px] text-amber-700 dark:text-amber-300 font-bold">
              <span>⚠</span>
              <span>
                {ar
                  ? `لا يوجد سعر صرف لتحويل دفعة قديمة (${(booking.financials.legacyFxCurrencies || []).join('، ') || 'عملة أجنبية'}) — لم تُحتسب في المدفوع، والمتبقي قد يكون أعلى من الحقيقي`
                  : `No exchange rate for a legacy payment (${(booking.financials.legacyFxCurrencies || []).join(', ') || 'foreign currency'}) — not counted in Paid, so Due may be overstated`}
              </span>
            </div>
          )}

          {(booking.financials.depositExpected || 0) > 0 && (
            <div
              className={`flex items-center gap-1 text-[10px] font-bold ${
                booking.financials.depositStatus === 'PAID'
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-amber-600 dark:text-amber-400'
              }`}
            >
              <Clock className="w-3 h-3" />
              {ar
                ? `العربون: ${fmtMoney(booking.financials.depositPaid || 0, currency)} / ${fmtMoney(booking.financials.depositExpected || 0, currency)}${booking.financials.depositStatus === 'PAID' ? ' — مدفوع' : ` — متبقٍ ${fmtMoney(booking.financials.depositRemaining || 0, currency)}`}`
                : `Deposit: ${fmtMoney(booking.financials.depositPaid || 0, currency)} / ${fmtMoney(booking.financials.depositExpected || 0, currency)}${booking.financials.depositStatus === 'PAID' ? ' — paid' : ` — remaining ${fmtMoney(booking.financials.depositRemaining || 0, currency)}`}`}
            </div>
          )}

          {/* Half-day badge — one small badge only */}
          {((booking.financials.halfDayTotal || 0) > 0 || booking.half_day_mode) && booking.half_day_mode !== 'NONE' && (
            <div className="flex items-center gap-1">
              <span className="px-1.5 py-0.5 rounded-md bg-violet-100 dark:bg-violet-900/40 text-violet-700 dark:text-violet-300 text-[10px] font-bold">
                {ar
                  ? `نصف يوم ${booking.half_day_mode === 'BEFORE' ? 'قبل الوصول' : booking.half_day_mode === 'AFTER' ? 'بعد المغادرة' : booking.half_day_mode === 'BOTH' ? 'قبل الوصول وبعد المغادرة' : ''}${(booking.financials.halfDayTotal || 0) > 0 ? ` +${fmtMoney(booking.financials.halfDayTotal || 0, currency)}` : ''}`
                  : `Half-day ${booking.half_day_mode === 'BEFORE' ? 'before arrival' : booking.half_day_mode === 'AFTER' ? 'after departure' : booking.half_day_mode === 'BOTH' ? 'before + after' : ''}${(booking.financials.halfDayTotal || 0) > 0 ? ` +${fmtMoney(booking.financials.halfDayTotal || 0, currency)}` : ''}`}
              </span>
            </div>
          )}
          {((booking.financials.halfDayTotal || 0) > 0) && (!booking.half_day_mode || booking.half_day_mode === 'NONE') && (
            <div className="flex items-center gap-1">
              <span className="px-1.5 py-0.5 rounded-md bg-violet-100 dark:bg-violet-900/40 text-violet-700 dark:text-violet-300 text-[10px] font-bold">
                {ar ? `نصف يوم +${fmtMoney(booking.financials.halfDayTotal || 0, currency)}` : `Half-day +${fmtMoney(booking.financials.halfDayTotal || 0, currency)}`}
              </span>
            </div>
          )}

          {/* Services — one line max */}
          {(() => {
            const items = (booking.servicesSummary?.items || []).filter(i => i.count > 0);
            const servicesTotal = booking.financials.servicesTotal ?? booking.servicesSummary?.total ?? 0;
            if (items.length === 0 && servicesTotal <= 0) return null;
            const label = items.length > 0
              ? items.map(i => `${ar ? i.labelAr : i.labelEn} ${i.count}`).join(' • ')
              : (ar ? 'خدمات' : 'Services');
            return (
              <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate" title={label}>
                {label} • {fmtMoney(servicesTotal, currency)}
              </div>
            );
          })()}

          {/* Buffet orders — the booking card says it has buffet orders
              for X (buffet total + its remaining), with a button that
              opens that booking's buffet card. */}
          {(booking.buffet && booking.buffet.total > 0) && (
            <button
              onClick={() => onOpenBuffet?.(booking)}
              className="w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-[11px] font-bold text-amber-800 dark:text-amber-200 hover:bg-amber-100 dark:hover:bg-amber-900/40 transition-colors cursor-pointer"
            >
              <span className="flex items-center gap-1.5 min-w-0">
                <UtensilsCrossed className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">
                  {ar ? `طلبات بوفيه: ${fmtMoney(booking.buffet.total, currency)}` : `Buffet orders: ${fmtMoney(booking.buffet.total, currency)}`}
                  {booking.buffet.remaining > 0 && (
                    <span className="text-red-600 dark:text-red-400"> • {ar ? `متبقي ${fmtMoney(booking.buffet.remaining, currency)}` : `due ${fmtMoney(booking.buffet.remaining, currency)}`}</span>
                  )}
                </span>
              </span>
              <span className="shrink-0 underline">{ar ? 'كارت البوفيه' : 'Buffet card'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Bottom Quick Actions */}
      <div className="px-3 py-2 bg-slate-50/80 dark:bg-slate-800/50 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-1">
        <div className="flex items-center gap-1">
          <button onClick={() => onOpenDetails(booking)} title={ar ? 'عرض التفاصيل' : 'Details'}
            className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700 hover:text-blue-600 transition-colors cursor-pointer">
            <Eye className="w-4 h-4" />
          </button>
          {canPay && booking.status !== 'CANCELLED' && (
            <button onClick={() => onOpenPayment(booking)} title={ar ? 'تسجيل دفعة' : 'Payment'}
              className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700 hover:text-emerald-600 transition-colors cursor-pointer">
              <CreditCard className="w-4 h-4" />
            </button>
          )}
          {canEdit && primaryEditableStay && !['CHECKED_OUT', 'CANCELLED'].includes(booking.status) && (
            <button onClick={() => onStayAction(booking, primaryEditableStay, 'edit')} title={ar ? 'تعديل / تمديد' : 'Edit / Extend'}
              className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700 hover:text-amber-600 transition-colors cursor-pointer">
              <Edit3 className="w-4 h-4" />
            </button>
          )}
          {canEdit && onOpenEdit && !['CHECKED_OUT', 'CANCELLED'].includes(booking.status) && (
            <button onClick={() => onOpenEdit(booking)} title={ar ? 'تعديل الحجز' : 'Edit Booking'}
              className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700 hover:text-blue-600 transition-colors cursor-pointer">
              <PenLine className="w-4 h-4" />
            </button>
          )}
          <button onClick={() => onPrint(booking)} title={ar ? 'طباعة' : 'Print'}
            className="p-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-700 hover:text-indigo-600 transition-colors cursor-pointer">
            <Printer className="w-4 h-4" />
          </button>
          {canCancel && firstConfirmedStay && (
            <button onClick={() => onStayAction(booking, firstConfirmedStay, 'cancel')} title={ar ? 'إلغاء' : 'Cancel'}
              className="p-1.5 rounded-lg text-slate-500 hover:bg-white dark:hover:bg-slate-700 hover:text-rose-600 transition-colors cursor-pointer">
              <XCircle className="w-4 h-4" />
            </button>
          )}
        </div>

        <div className="flex items-center gap-1">
          {canOperate && firstConfirmedStay && (
            <button onClick={() => onStayAction(booking, firstConfirmedStay, 'checkin')}
              className="btn-xs btn-green flex items-center gap-1">
              <LogIn className="w-3.5 h-3.5" /> {ar ? 'وصول' : 'Check-in'}
            </button>
          )}
          {canOperate && !firstConfirmedStay && firstCheckedInStay && (
            <button
              onClick={() => onStayAction(booking, firstCheckedInStay, 'checkout')}
              title={balanceDue > 0.01
                ? (ar ? `يوجد رصيد مستحق ${fmtMoney(balanceDue, currency)} — يجب تحصيله أولاً (أو تجاوز مدير بسبب)` : `Balance due ${fmtMoney(balanceDue, currency)} — collect it first (or manager override with reason)`)
                : undefined}
              className="btn-xs bg-blue-600 hover:bg-blue-700 text-white flex items-center gap-1">
              <LogOut className="w-3.5 h-3.5" /> {ar ? 'مغادرة' : 'Check-out'}
              {balanceDue > 0.01 && (
                <span className="font-bold">• {ar ? `متبقٍ ${fmtMoney(balanceDue, currency)}` : `due ${fmtMoney(balanceDue, currency)}`}</span>
              )}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
