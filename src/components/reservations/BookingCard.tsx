import React from 'react';
import {
  Eye, LogIn, LogOut, CreditCard, BedDouble, Calendar, Users, Globe, Layers, Clock, UtensilsCrossed, XCircle, ChevronLeft, Wallet
} from 'lucide-react';
import type { Lang, UserSession } from '../../types';
import { fmtMoney } from '../../i18n';
import { confirmedCollectedOf, guestDueOf, isGuestSettled } from '../../lib/guestDue';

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
  /** Payment schedule (migration 034): FULL | DEPOSIT_BALANCE | PER_DAY. */
  payment_schedule?: string;
  reminder_interval_days?: number;
  /** Trusted guest — pays later; reminder is a manager follow-up. */
  pay_later?: number;
  pay_later_note?: string;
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
    /** Server contract: remaining on the GUEST = total − approved − pending.
        Optional until the server sends it — `guestDueOf` derives the same
        number from balanceDue − pendingApprovalAmount meanwhile. */
    guestDue?: number;
    /** Server contract: the part of the due covered by pending payments. */
    pendingCoveredDue?: number;
    /** Confirmed collected (approved − refunded). Falls back to approvedCollected. */
    netCollected?: number;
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
    /** Guest credit of the primary guest (migration 041), in the
        booking currency — null when unconvertible. */
    guestCredit?: { currency: string; balance: number; available: number; pendingTopUp: number } | null;
  };
}

export const BOOKING_STATUS_META: Record<string, { ar: string; en: string; cls: string }> = {
  DRAFT:       { ar: 'مؤقت',         en: 'Draft',       cls: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300' },
  CONFIRMED:   { ar: 'مؤكد',         en: 'Confirmed',   cls: 'bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-300' },
  PARTIAL_IN:  { ar: 'وصول جزئي',    en: 'Partial In',  cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
  CHECKED_IN:  { ar: 'مقيم',         en: 'Checked In',  cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300' },
  PARTIAL_OUT: { ar: 'مغادرة جزئية', en: 'Partial Out', cls: 'bg-teal-100 text-teal-800 dark:bg-teal-900/30 dark:text-teal-300' },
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

/**
 * Booking card — Track 1 P1 redesign (D-6 / D-7 / D-8).
 *
 * The old card stacked ~10 bands (10–11px type, four competing accents,
 * an internally-scrolling room list) so the Due — the one number a
 * receptionist needs in 3 seconds — was the same size as the services
 * footnote. The redesign keeps every money behaviour (P0: check-out
 * block, FX warning, gateway / overpayment / rejected lines; pending
 * counts as collected on the guest — see src/lib/guestDue.ts) and
 * subtracts everything else:
 *
 * - ONE primary action per card (the context's next step: Check-in, or
 *   Check-out, or Pay when there is a due, else Details) PLUS a pay
 *   button next to it whenever the GUEST still owes anything — paying is
 *   a daily receptionist action and must never hide inside the drawer.
 *   Everything else lives in the details drawer (edit / amend / cancel /
 *   print are one click away there).
 * - Due is the single large number, with the booking currency code next
 *   to it (P1-15); Total / Paid are small grey text underneath, not a
 *   3-equal-column grid.
 * - Half-day, services and buffet collapse into ONE quiet "extras" line;
 *   the details live in the drawer.
 * - No internal scroll: the room list shows at most 2 rows, then
 *   "+N more rooms" opens the drawer. All cards share one height
 *   (h-full + flex column), so the wall reads as a calm table.
 */
export const BookingCard: React.FC<BookingCardProps> = ({
  booking, lang, currency, user, onOpenDetails, onStayAction, onOpenPayment, onPrint, onOpenEdit, onOpenBuffet
}) => {
  const ar = lang === 'ar';
  const perms = new Set(user.permissions);
  const canOperate = perms.has('frontdesk.operate');
  const canPay = perms.has('payments.record');

  // Amounts on this card are in the BOOKING's currency — format them
  // with its code (P1-15), not the property currency: a USD booking in
  // an EGP hotel used to show USD amounts with no "USD" label at all.
  const cur = booking.currency || currency;

  const statusMeta = BOOKING_STATUS_META[booking.status] || BOOKING_STATUS_META.CONFIRMED;
  const activeStays = booking.stays.filter(s => s.status !== 'CANCELLED');
  const displayStays = activeStays.length > 0 ? activeStays : booking.stays;
  const firstStay = displayStays[0];
  const minIn = displayStays.reduce((m, s) => (!m || s.check_in_date < m ? s.check_in_date : m), '');
  const maxOut = displayStays.reduce((m, s) => (!m || s.check_out_date > m ? s.check_out_date : m), '');
  const totalNights = minIn && maxOut ? nightsBetween(minIn, maxOut) : 0;
  const totalGuests = displayStays.reduce((sum, s) => sum + (s.adults || 1) + (s.children || 0), 0);

  const totalAmount = getBookingTotal(booking);
  // Guest-account rule — "محصّل بانتظار التأكيد": a recorded payment
  // counts as collected on the guest the moment it is recorded, so the
  // guest's remaining (`guestDue`) already subtracts pending payments.
  // `balanceDue` stays the OFFICIAL figure (approved only) and is used
  // nowhere on this card except as the fallback inside guestDueOf.
  const paidAmount = confirmedCollectedOf(booking.financials);
  const pendingAmount = booking.financials.pendingApprovalAmount || 0;
  const guestDue = guestDueOf(booking.financials);
  const guestSettled = isGuestSettled(booking.financials);
  const paidPct = totalAmount > 0 ? Math.min(100, Math.round(((totalAmount - guestDue) / totalAmount) * 100)) : 0;

  const firstConfirmedStay = booking.stays.find(s => s.status === 'CONFIRMED');
  const firstCheckedInStay = booking.stays.find(s => s.status === 'CHECKED_IN');

  // Pay indicator — from the GUEST's point of view: settled means
  // nothing more is owed, even if part of it still awaits confirmation.
  const payIndicator =
    guestSettled && totalAmount > 0
      ? pendingAmount > 0
        ? { label: ar ? 'بانتظار التأكيد' : 'Awaiting confirmation', bar: 'bg-amber-500', text: 'text-amber-600 dark:text-amber-400' }
        : { label: ar ? 'مدفوع بالكامل' : 'Paid', bar: 'bg-emerald-500', text: 'text-emerald-600 dark:text-emerald-400' }
      : paidAmount > 0 || pendingAmount > 0
      ? { label: ar ? 'مدفوع جزئياً' : 'Partial', bar: 'bg-amber-500', text: 'text-amber-600 dark:text-amber-400' }
      : { label: ar ? 'غير مدفوع' : 'Unpaid', bar: 'bg-rose-500', text: 'text-rose-600 dark:text-rose-400' };

  // One quiet "extras" line (D-7): half-day + services + buffet, each
  // only when it exists. The buffet link opens the buffet card.
  const extras: React.ReactNode[] = [];
  if ((booking.financials.halfDayTotal || 0) > 0) {
    extras.push(<span key="hd">{ar ? `نصف يوم +${fmtMoney(booking.financials.halfDayTotal || 0, cur)}` : `Half-day +${fmtMoney(booking.financials.halfDayTotal || 0, cur)}`}</span>);
  }
  const serviceItems = (booking.servicesSummary?.items || []).filter(i => i.count > 0);
  const servicesTotal = booking.financials.servicesTotal ?? booking.servicesSummary?.total ?? 0;
  if (serviceItems.length > 0 || servicesTotal > 0) {
    extras.push(
      <span key="sv">
        {serviceItems.length > 0
          ? serviceItems.map(i => `${ar ? i.labelAr : i.labelEn} ${i.count}`).join(' • ')
          : (ar ? 'خدمات' : 'Services')}
        {` • ${fmtMoney(servicesTotal, cur)}`}
      </span>
    );
  }
  if (booking.buffet && booking.buffet.total > 0) {
    extras.push(
      <button key="bf" onClick={() => onOpenBuffet?.(booking)} className="inline-flex items-center gap-1 font-bold text-amber-700 dark:text-amber-300 hover:underline cursor-pointer">
        <UtensilsCrossed className="w-3 h-3" />
        {ar ? `بوفيه ${fmtMoney(booking.buffet.total, cur)}` : `Buffet ${fmtMoney(booking.buffet.total, cur)}`}
        {booking.buffet.remaining > 0 && <span className="text-rose-600 dark:text-rose-400">({ar ? `متبقٍ ${fmtMoney(booking.buffet.remaining, cur)}` : `due ${fmtMoney(booking.buffet.remaining, cur)}`})</span>}
      </button>
    );
  }

  const roomRows = displayStays.slice(0, 2);
  const extraRooms = displayStays.length - roomRows.length;

  // D-6: one primary action — the context's next step. Everything else
  // (edit / amend / cancel / print) lives in the details drawer.
  // EXCEPTION — pay: paying is a daily receptionist action, so the pay
  // button is ALWAYS visible next to the primary action whenever
  // anything is due (even when the primary is check-in / check-out),
  // instead of hiding inside the drawer. When pay IS the primary
  // action there is nothing extra to add.
  const primaryAction =
    canOperate && firstConfirmedStay
      ? { kind: 'checkin' as const, label: ar ? 'تسجيل وصول' : 'Check-in', cls: 'bg-emerald-600 hover:bg-emerald-700 text-white', icon: <LogIn className="w-4 h-4" /> }
      : canOperate && firstCheckedInStay
      ? { kind: 'checkout' as const, label: ar ? 'تسجيل مغادرة' : 'Check-out', cls: 'bg-blue-600 hover:bg-blue-700 text-white', icon: <LogOut className="w-4 h-4" /> }
      : canPay && guestDue > 0.01 && booking.status !== 'CANCELLED'
      ? { kind: 'pay' as const, label: ar ? `دفع ${fmtMoney(guestDue, cur)}` : `Pay ${fmtMoney(guestDue, cur)}`, cls: 'bg-emerald-600 hover:bg-emerald-700 text-white', icon: <CreditCard className="w-4 h-4" /> }
      : { kind: 'details' as const, label: ar ? 'التفاصيل' : 'Details', cls: 'bg-[#0d2a45] hover:bg-[#123a5e] text-white', icon: <Eye className="w-4 h-4" /> };

  const runPrimary = () => {
    if (primaryAction.kind === 'checkin' && firstConfirmedStay) onStayAction(booking, firstConfirmedStay, 'checkin');
    else if (primaryAction.kind === 'checkout' && firstCheckedInStay) onStayAction(booking, firstCheckedInStay, 'checkout');
    else if (primaryAction.kind === 'pay') onOpenPayment(booking);
    else onOpenDetails(booking);
  };

  // Pay button next to the primary action whenever the GUEST still owes
  // anything (guestDue — pending already counts as collected, so a guest
  // fully covered by pending payments gets NO pay button at all: charging
  // him again is exactly the bug this track fixes). Hidden when nothing
  // is due, when the user cannot record payments, when the booking is
  // cancelled, or when pay is already the primary action.
  const showPay =
    canPay && guestDue > 0.01 && booking.status !== 'CANCELLED' && primaryAction.kind !== 'pay';

  // Guest fully covered by pending payments only: no pay button — an
  // amber "awaiting confirmation" badge takes its place in the footer.
  const showPendingBadge =
    pendingAmount > 0 && guestDue <= 0.01 && booking.status !== 'CANCELLED' && primaryAction.kind !== 'details';

  return (
    <div className="h-full bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm hover:shadow-md hover:border-blue-300 dark:hover:border-blue-700 transition-all flex flex-col overflow-hidden">
      {/* Header: guest + status */}
      <div className="px-4 pt-3.5 pb-2.5">
        <div className="flex items-start justify-between gap-2">
          <button
            onClick={() => onOpenDetails(booking)}
            className="min-w-0 text-start font-bold text-[15px] leading-5 text-slate-900 dark:text-white hover:text-blue-600 dark:hover:text-blue-400 truncate cursor-pointer"
          >
            {booking.full_name_ar || booking.full_name}
          </button>
          <span className={`shrink-0 px-2 py-0.5 rounded-full text-[11px] font-bold ${statusMeta.cls}`}>
            {ar ? statusMeta.ar : statusMeta.en}
          </span>
        </div>
        <div className="flex items-center gap-1.5 mt-0.5 text-xs text-slate-500">
          <span className="font-mono font-semibold text-slate-700 dark:text-slate-300">{booking.booking_number}</span>
          {booking.phone && <span>• {booking.phone}</span>}
        </div>
        {/* One quiet meta line: source / group / suite / channel — only
            when present, grey, never a row of coloured pills. */}
        {(() => {
          const bits: React.ReactNode[] = [];
          if (booking.source_name_ar) bits.push(<span key="src" className="inline-flex items-center gap-1"><Globe className="w-3 h-3" />{ar ? booking.source_name_ar : (booking.source_name_en || booking.source_name_ar)}</span>);
          if (booking.group_code) bits.push(<span key="grp" className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-300"><Layers className="w-3 h-3" />{booking.group_name || booking.group_code}</span>);
          if ((booking.suite_mode === 'WHOLE' || booking.suite_mode === 'ROOMS') && booking.stays[0]?.suite_name_ar) {
            bits.push(<span key="suite" className="inline-flex items-center gap-1"><BedDouble className="w-3 h-3" />{booking.suite_mode === 'WHOLE' ? (ar ? `سويت كامل: ${booking.stays[0].suite_name_ar}` : `Whole suite: ${booking.stays[0].suite_name_en || ''}`) : (ar ? `غرفة من سويت: ${booking.stays[0].suite_name_ar}` : `Room from suite: ${booking.stays[0].suite_name_en || ''}`)}</span>);
          }
          if ((booking as any).channel_id) bits.push(<span key="ch">{(booking as any).collection_mode === 'CHANNEL_COLLECTED' ? (ar ? 'تحصيل القناة' : 'Channel collects') : (ar ? 'دفع في الفندق' : 'Pay at property')}</span>);
          // Payment schedule + trusted pay-later (migration 034): quiet
          // chips on the same grey meta line — the balance due itself
          // never changes because the guest is trusted.
          if (booking.payment_schedule === 'PER_DAY') bits.push(<span key="sched" className="inline-flex items-center gap-1 font-bold text-[#0d2a45] dark:text-amber-300">{ar ? 'دفع يومي' : 'Pay per day'}</span>);
          if (booking.payment_schedule === 'DEPOSIT_BALANCE') bits.push(<span key="sched" className="inline-flex items-center gap-1 font-bold text-[#0d2a45] dark:text-amber-300">{ar ? 'عربون + باقي' : 'Deposit + balance'}</span>);
          if (Number(booking.pay_later || 0) === 1) bits.push(<span key="pl" className="inline-flex items-center gap-1 font-bold text-amber-700 dark:text-amber-300">{ar ? `دفع آجل${booking.pay_later_note ? ` — ${booking.pay_later_note}` : ''}` : `Pay later${booking.pay_later_note ? ` — ${booking.pay_later_note}` : ''}`}</span>);
          if (bits.length === 0) return null;
          return <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-1 text-[11px] text-slate-500 dark:text-slate-400">{bits}</div>;
        })()}
      </div>

      {/* Rooms + dates */}
      <div className="px-4 pb-2 space-y-1.5">
        <div className="space-y-1">
          {roomRows.map(st => {
            const sm = STAY_STATUS_META[st.status] || STAY_STATUS_META.CONFIRMED;
            return (
              <div key={st.id} className="flex items-center justify-between gap-2 text-xs">
                <span className="flex items-center gap-1.5 min-w-0 text-slate-700 dark:text-slate-200">
                  <BedDouble className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                  <span className="font-bold">#{st.room_number}</span>
                  <span className="text-slate-500 truncate">{ar ? st.room_type_name_ar : (st.room_type_name_en || st.room_type_name_ar)}</span>
                  <span className="text-slate-400 shrink-0">• {fmtMoney(st.nightly_rate, cur)}{ar ? '/ليلة' : '/night'}</span>
                </span>
                <span className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-bold ${sm.cls}`}>{ar ? sm.ar : sm.en}</span>
              </div>
            );
          })}
          {extraRooms > 0 && (
            <button onClick={() => onOpenDetails(booking)} className="flex items-center gap-1 text-[11px] font-bold text-blue-600 dark:text-blue-400 hover:underline cursor-pointer">
              <ChevronLeft className="w-3 h-3" />
              {ar ? `+${extraRooms} غرف أخرى` : `+${extraRooms} more rooms`}
            </button>
          )}
          {displayStays.length === 0 && (
            <div className="text-xs text-slate-400">{ar ? 'لا توجد غرف' : 'No rooms'}</div>
          )}
        </div>
        {minIn && maxOut && (
          <div className="flex items-center justify-between text-xs text-slate-500">
            <span className="flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-slate-400" />
              <span className="font-medium text-slate-700 dark:text-slate-300">{minIn} → {maxOut}</span>
            </span>
            <span className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1"><Users className="w-3.5 h-3.5 text-slate-400" />{totalGuests}</span>
              <span className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 font-bold text-slate-700 dark:text-slate-300">{totalNights} {ar ? 'ليالٍ' : 'N'}</span>
            </span>
          </div>
        )}
      </div>

      {/* Money hero (D-7): Due is the one large number; Total/Paid small grey.
          Three guest lines: مؤكد (approved − refunded) / معلّق — تم التحصيل،
          بانتظار التأكيد / المتبقي على النزيل (guestDue — pending counts). */}
      <div className="px-4 pb-2">
        <div className="rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-100 dark:border-slate-800 px-3 py-2.5">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[11px] font-medium text-slate-500">{ar ? 'المتبقي' : 'Balance Due'}</span>
            <span className={`text-xl font-black leading-none ${guestDue > 0.01 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
              {fmtMoney(guestDue, cur)}
            </span>
          </div>
          <div className="flex items-center justify-between mt-1.5 text-[11px] text-slate-500">
            <span>{ar ? 'الإجمالي' : 'Total'} <span className="font-bold text-slate-700 dark:text-slate-200">{fmtMoney(totalAmount, cur)}</span></span>
            <span>{ar ? 'مؤكد' : 'Confirmed'} <span className="font-bold text-slate-700 dark:text-slate-200">{fmtMoney(paidAmount, cur)}</span></span>
            {pendingAmount > 0 && (
              <span className="font-bold text-amber-600 dark:text-amber-400">{ar ? `معلّق ${fmtMoney(pendingAmount, cur)}` : `Pending ${fmtMoney(pendingAmount, cur)}`}</span>
            )}
            <span className={`font-bold ${payIndicator.text}`}>{payIndicator.label}</span>
          </div>
          <div className="h-1 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden mt-2">
            <div className={`h-full rounded-full ${payIndicator.bar}`} style={{ width: `${paidPct}%` }} />
          </div>
          {pendingAmount > 0 && (
            <div className="flex items-center gap-1 mt-2 text-[11px] text-amber-600 dark:text-amber-400 font-medium">
              <Clock className="w-3 h-3 shrink-0" />
              {ar ? `معلّق — تم التحصيل، بانتظار التأكيد: ${fmtMoney(pendingAmount, cur)}` : `Pending — collected, awaiting confirmation: ${fmtMoney(pendingAmount, cur)}`}
            </div>
          )}
        </div>
      </div>

      {/* Exceptions — each its own line, ONLY when it exists (P0 kept).
          Gateway money is in flight (not paid yet); overpayment is shown,
          never netted silently; rejected money is not hidden; a legacy
          payment with no FX rate warns honestly. Pending is NOT listed
          here any more — it has its own line in the money hero above. */}
      <div className="px-4 pb-2 space-y-1">
        {booking.financials.approvedAwaitingGateway > 0 && (
          <div className="flex items-center gap-1 text-[11px] text-sky-600 dark:text-sky-400 font-medium">
            <Clock className="w-3 h-3 shrink-0" />
            {ar ? `بانتظار التسوية من البوابة: ${fmtMoney(booking.financials.approvedAwaitingGateway, cur)}` : `Awaiting gateway settlement: ${fmtMoney(booking.financials.approvedAwaitingGateway, cur)}`}
          </div>
        )}
        {(booking.financials.overpayment || 0) > 0 && (
          <div className="flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400 font-medium">
            <CreditCard className="w-3 h-3 shrink-0" />
            {ar ? `مدفوع زيادة: ${fmtMoney(booking.financials.overpayment || 0, cur)} — تتحول لرصيد الضيف عند الاعتماد` : `Overpaid: ${fmtMoney(booking.financials.overpayment || 0, cur)} — becomes guest credit on approval`}
          </div>
        )}
        {booking.financials.guestCredit && (booking.financials.guestCredit.available > 0 || booking.financials.guestCredit.pendingTopUp > 0) && (
          <div className="flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400 font-medium">
            <Wallet className="w-3 h-3 shrink-0" />
            {ar
              ? `رصيد الضيف: ${fmtMoney(booking.financials.guestCredit.available, booking.financials.guestCredit.currency)} متاح للصرف${booking.financials.guestCredit.pendingTopUp > 0 ? ` • شحن معلّق ${fmtMoney(booking.financials.guestCredit.pendingTopUp, booking.financials.guestCredit.currency)}` : ''}`
              : `Guest credit: ${fmtMoney(booking.financials.guestCredit.available, booking.financials.guestCredit.currency)} available${booking.financials.guestCredit.pendingTopUp > 0 ? ` • pending top-up ${fmtMoney(booking.financials.guestCredit.pendingTopUp, booking.financials.guestCredit.currency)}` : ''}`}
          </div>
        )}
        {booking.financials.rejectedAmount > 0 && (
          <div className="flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 font-medium">
            <XCircle className="w-3 h-3 shrink-0" />
            {ar ? `مدفوعات مرفوضة: ${fmtMoney(booking.financials.rejectedAmount, cur)}` : `Rejected payments: ${fmtMoney(booking.financials.rejectedAmount, cur)}`}
          </div>
        )}
        {(booking.financials.depositExpected || 0) > 0 && booking.financials.depositStatus !== 'PAID' && (
          <div className="flex items-center gap-1 text-[11px] font-bold text-amber-600 dark:text-amber-400">
            <Clock className="w-3 h-3 shrink-0" />
            {ar
              ? `العربون: ${fmtMoney(booking.financials.depositPaid || 0, cur)} / ${fmtMoney(booking.financials.depositExpected || 0, cur)} — متبقٍ ${fmtMoney(booking.financials.depositRemaining || 0, cur)}`
              : `Deposit: ${fmtMoney(booking.financials.depositPaid || 0, cur)} / ${fmtMoney(booking.financials.depositExpected || 0, cur)} — remaining ${fmtMoney(booking.financials.depositRemaining || 0, cur)}`}
          </div>
        )}
        {booking.financials.legacyFxUnknown && (
          <div className="flex items-start gap-1 rounded-md bg-amber-50 dark:bg-amber-900/30 border border-amber-200 dark:border-amber-800 px-1.5 py-1 text-[11px] text-amber-700 dark:text-amber-300 font-bold">
            <span>⚠</span>
            <span>
              {ar
                ? `لا يوجد سعر صرف لتحويل دفعة قديمة (${(booking.financials.legacyFxCurrencies || []).join('، ') || 'عملة أجنبية'}) — لم تُحتسب في المدفوع، والمتبقي قد يكون أعلى من الحقيقي`
                : `No exchange rate for a legacy payment (${(booking.financials.legacyFxCurrencies || []).join(', ') || 'foreign currency'}) — not counted in Paid, so Due may be overstated`}
            </span>
          </div>
        )}
        {extras.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400 pt-0.5">
            {extras}
          </div>
        )}
      </div>

      {/* Footer: primary action + pay (when due) — at most two buttons.
          When pay is shown it takes the second slot (details stays one
          click away via the guest name / card). When nothing is due the
          quiet details icon is shown instead, as before. */}
      <div className="mt-auto px-4 py-2.5 border-t border-slate-100 dark:border-slate-800 flex items-center gap-2">
        <button
          onClick={runPrimary}
          title={primaryAction.kind === 'checkout' && guestDue > 0.01
            ? (ar ? `يوجد رصيد مستحق ${fmtMoney(guestDue, cur)} — يجب تحصيله أولاً (أو تجاوز مدير بسبب)` : `Balance due ${fmtMoney(guestDue, cur)} — collect it first (or manager override with reason)`)
            : primaryAction.kind === 'checkout' && pendingAmount > 0
            ? (ar ? `المتبقي على النزيل صفر — ${fmtMoney(pendingAmount, cur)} معلّق بانتظار التأكيد` : `Guest due is zero — ${fmtMoney(pendingAmount, cur)} awaits confirmation`)
            : undefined}
          className={`flex-1 min-w-0 h-9 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${primaryAction.cls}`}
        >
          <span className="shrink-0">{primaryAction.icon}</span>
          <span className="truncate">
            {primaryAction.label}
            {primaryAction.kind === 'checkout' && guestDue > 0.01 && !showPay && (
              <> • {ar ? `متبقٍ ${fmtMoney(guestDue, cur)}` : `due ${fmtMoney(guestDue, cur)}`}</>
            )}
          </span>
        </button>
        {showPay ? (
          <button
            onClick={() => onOpenPayment(booking)}
            title={ar ? `دفع ${fmtMoney(guestDue, cur)}` : `Pay ${fmtMoney(guestDue, cur)}`}
            className="flex-1 min-w-0 h-9 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 bg-[#c9a227] hover:bg-[#b8941f] text-[#0d2a45] transition-colors cursor-pointer"
          >
            <CreditCard className="w-4 h-4 shrink-0" />
            <span className="truncate">{ar ? `دفع ${fmtMoney(guestDue, cur)}` : `Pay ${fmtMoney(guestDue, cur)}`}</span>
          </button>
        ) : showPendingBadge ? (
          <span
            title={ar ? `تم تحصيل ${fmtMoney(pendingAmount, cur)} — بانتظار تأكيد المدير` : `${fmtMoney(pendingAmount, cur)} collected — awaiting manager confirmation`}
            className="flex-1 min-w-0 h-9 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 border border-amber-300 dark:border-amber-700"
          >
            <Clock className="w-4 h-4 shrink-0" />
            <span className="truncate">{ar ? 'بانتظار التأكيد' : 'Awaiting confirmation'}</span>
          </span>
        ) : primaryAction.kind !== 'details' ? (
          <button onClick={() => onOpenDetails(booking)} title={ar ? 'عرض التفاصيل' : 'Details'}
            className="h-9 w-9 shrink-0 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-blue-600 hover:border-blue-300 dark:hover:border-blue-700 flex items-center justify-center transition-colors cursor-pointer">
            <Eye className="w-4 h-4" />
          </button>
        ) : null}
      </div>
    </div>
  );
};
