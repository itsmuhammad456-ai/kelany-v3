import React, { useMemo, useState } from 'react';
import {
  Eye, LogIn, LogOut, CreditCard, BedDouble, Calendar, Users, Globe, Layers, Clock, UtensilsCrossed, XCircle, ChevronLeft, ChevronDown, Wallet, Home, HelpCircle, Printer
} from 'lucide-react';
import type { Lang, UserSession } from '../../types';
import { fmtMoney } from '../../i18n';
import { confirmedCollectedOf, guestDueOf, isGuestSettled } from '../../lib/guestDue';
import { apiFetch } from '../../lib/api';
import { tentativeDeadlineLabel } from '../../lib/bookingConfirmation';
import { errMessage } from '../../lib/errors';

export interface PendingRateRequest {
  stayId?: number;
  approvalRequestId?: number;
  requestNumber?: string;
  request_number?: string;
  requestedNightlyRate?: number;
  requested_nightly_rate?: number;
}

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
  /** Frozen standard rate at booking time (migration 042). NULL for
      pre-042 bookings — the live catalogue rate is the fallback. */
  base_nightly_rate?: number | null;
  /** Current catalogue standard rate (live fallback when the frozen
      base is NULL). */
  live_base_rate?: number | null;
  /** Channel money snapshot (migration 028) — non-zero only on
      CHANNEL_COLLECTED channel stays (never on extensions, never on
      direct stays). */
  channel_gross?: number | null;
  channel_commission?: number | null;
  channel_commission_rate?: number | null;
  channel_net_receivable?: number | null;
  collection_mode?: string | null;
  extension_of_stay_id?: number | null;
  /** Direct (non-channel) nightly rate for this stay — supplied by the
      server when it can resolve it; absent until the backend adds it. */
  direct_nightly_rate?: number | null;
  /** Pending RATE_OVERRIDE request on this stay, if any. */
  pendingRateRequest?: PendingRateRequest | null;
  pending_rate_request?: PendingRateRequest | null;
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
  /** Server-supplied per-day schedule rows, when the backend sends
      them (none today — see buildDaySchedule). When present they win
      over the local computation below. */
  payment_schedule_rows?: PaymentScheduleRowInput[];
  reminder_interval_days?: number;
  /** Trusted guest — pays later; reminder is a manager follow-up. */
  pay_later?: number;
  pay_later_note?: string;
  full_name: string;
  full_name_ar: string;
  phone: string;
  /** Guest flags (migration 049), from the reservations list payload. */
  is_blacklisted?: number | boolean;
  blacklist_reason?: string;
  vip_level?: string;
  vip_reason?: string;
  group_code?: string;
  group_name?: string;
  source_name_ar?: string;
  source_name_en?: string;
  /** Booking channel (migration 028). The list payload carries the
      channel as a nested object (`channel.code` / `channel.nameAr` /
      `channel.nameEn`) plus channel_id / collection_mode /
      external_reservation_code; the detail payload also has the flat
      channel_code / channel_name_ar / channel_name_en fields. All
      optional — the badge degrades to «غير محدد» when they are absent. */
  channel_id?: number | null;
  channel_code?: string | null;
  channel_name_ar?: string | null;
  channel_name_en?: string | null;
  channel?: { code?: string | null; nameAr?: string | null; nameEn?: string | null } | null;
  collection_mode?: string | null;
  external_reservation_code?: string | null;
  payment_methods?: string;
  /** Tentative confirmation deadline (migration 054) — null unless
      the booking is قيد الانتظار with a live deadline. */
  tentative_deadline_at?: string | null;
  tentative_warned_at?: string | null;
  created_at: string;
  notes: string;
  half_day_mode?: 'NONE' | 'BEFORE' | 'AFTER' | 'BOTH' | string;
  suite_id?: number | null;
  suite_mode?: 'NONE' | 'WHOLE' | 'ROOMS' | string;
  stays: StaySummary[];
  /** Pending RATE_OVERRIDE requests on this booking (server-enriched,
      one per stay). Shown as a badge; the displayed rate stays the
      current rate until the manager approves. */
  pendingRateRequests?: PendingRateRequest[];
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
  TENTATIVE:   { ar: 'قيد الانتظار', en: 'Tentative',   cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
  PARTIAL_IN:  { ar: 'وصول جزئي',    en: 'Partial In',  cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
  CHECKED_IN:  { ar: 'مقيم',         en: 'Checked In',  cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300' },
  PARTIAL_OUT: { ar: 'مغادرة جزئية', en: 'Partial Out', cls: 'bg-teal-100 text-teal-800 dark:bg-teal-900/30 dark:text-teal-300' },
  CHECKED_OUT: { ar: 'غادر',         en: 'Checked Out', cls: 'bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-300' },
  CANCELLED:   { ar: 'ملغى',         en: 'Cancelled',   cls: 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300' },
  NO_SHOW:     { ar: 'لم يحضر',      en: 'No Show',     cls: 'bg-orange-100 text-orange-700 dark:bg-orange-900/40 dark:text-orange-300' },
};

export const STAY_STATUS_META: Record<string, { ar: string; en: string; cls: string }> = {
  CONFIRMED:   { ar: 'مؤكد',    en: 'Confirmed',   cls: 'bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300' },
  TENTATIVE:   { ar: 'قيد الانتظار', en: 'Tentative', cls: 'bg-amber-50 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300' },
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

/* ------------------------------------------------------------------ */
/* Base rate vs booking rate (rate-override track, design §10.1).      */
/* The FROZEN base (stays.base_nightly_rate, migration 042) is the     */
/* standard rate at booking time; when it is NULL (pre-042 booking)    */
/* the LIVE catalogue rate is shown as "current standard rate" with    */
/* NO discount badge — a catalogue change after booking is not a cut.  */
/* ------------------------------------------------------------------ */

/** { base, frozen } — base is null when neither source is known. */
export function stayBaseRate(stay: Pick<StaySummary, 'base_nightly_rate' | 'live_base_rate'>): { base: number | null; frozen: boolean } {
  if (stay.base_nightly_rate != null) return { base: stay.base_nightly_rate, frozen: true };
  if (stay.live_base_rate != null) return { base: stay.live_base_rate, frozen: false };
  return { base: null, frozen: false };
}

/** Pending RATE_OVERRIDE request on a stay, from either field shape. */
export function stayPendingRate(stay: StaySummary): PendingRateRequest | null {
  return stay.pendingRateRequest || stay.pending_rate_request || null;
}

/** Pending RATE_OVERRIDE requests on a booking (stay-level or booking-level). */
export function bookingPendingRates(b: BookingRow): PendingRateRequest[] {
  const fromStays = (b.stays || []).flatMap(s => {
    const p = stayPendingRate(s);
    return p ? [{ ...p, stayId: p.stayId ?? s.id }] : [];
  });
  if (fromStays.length > 0) return fromStays;
  return b.pendingRateRequests || [];
}

export function pendingRateNumber(p: PendingRateRequest): string {
  return p.requestNumber || p.request_number || '';
}

/** Per-night difference actual − base, and its % of the base. */
export function rateDiff(base: number, actual: number): { diff: number; pct: number } {
  const diff = Math.round((actual - base) * 100) / 100;
  const pct = base > 0 ? Math.round((diff / base) * 1000) / 10 : 0;
  return { diff, pct };
}

/**
 * The two rate lines (§10.1): standard rate + booking rate + the
 * difference badge. Renders nothing when the two rates are equal (one
 * line, as today — no noise) or when no base is known. A live (not
 * frozen) base is labelled "current standard rate" and never gets a
 * discount badge.
 */
export const RateLines: React.FC<{ stay: StaySummary; currency: string; ar: boolean }> = ({ stay, currency, ar }) => {
  const { base, frozen } = stayBaseRate(stay);
  if (base == null) return null;
  const actual = stay.nightly_rate;
  if (Math.abs(actual - base) < 0.005) return null;
  const { diff, pct } = rateDiff(base, actual);
  const cut = diff < 0;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
      <span className="text-slate-500">
        {frozen
          ? (ar ? 'سعر الغرفة:' : 'Room rate:')
          : (ar ? 'السعر الأساسي الحالي:' : 'Current standard rate:')}
        {' '}<span className="font-bold text-slate-700 dark:text-slate-200">{fmtMoney(base, currency)}{ar ? ' /ليلة' : ' /night'}</span>
      </span>
      <span className="text-slate-500">
        {ar ? 'سعر الحجز:' : 'Booking rate:'}
        {' '}<span className="font-bold text-slate-700 dark:text-slate-200">{fmtMoney(actual, currency)}{ar ? ' /ليلة' : ' /night'}</span>
      </span>
      {frozen && (
        <span className={`px-1.5 py-0.5 rounded-full font-bold ${cut ? 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'}`}>
          {cut
            ? (ar ? `خصم ${fmtMoney(Math.abs(diff), currency)} /ليلة (${pct}%)` : `−${fmtMoney(Math.abs(diff), currency)} /night (${pct}%)`)
            : (ar ? `زيادة ${fmtMoney(diff, currency)} /ليلة (+${pct}%)` : `+${fmtMoney(diff, currency)} /night (+${pct}%)`)}
        </span>
      )}
    </div>
  );
};

/** Amber "rate approval pending" badge for a stay/booking. */
export const PendingRateBadge: React.FC<{ request: PendingRateRequest; ar: boolean; currency?: string }> = ({ request, ar, currency }) => (
  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 text-[10px] font-bold">
    {ar ? 'بانتظار اعتماد سعر' : 'Rate approval pending'}
    {pendingRateNumber(request) ? ` — ${pendingRateNumber(request)}` : ''}
    {(request.requestedNightlyRate != null || request.requested_nightly_rate != null) && currency
      ? ` (${ar ? 'المطلوب' : 'requested'} ${fmtMoney(request.requestedNightlyRate ?? request.requested_nightly_rate ?? 0, currency)})`
      : ''}
  </span>
);

/* ------------------------------------------------------------------ */
/* Booking channel badge (channel track).                               */
/*                                                                      */
/* The list/detail payloads (bk.*) already carry channel_id,            */
/* collection_mode and external_reservation_code, and stays (s.*)      */
/* carry the channel money snapshot (gross / commission / net). What   */
/* they do NOT carry yet is the channel CODE/NAME join, the direct     */
/* (non-channel) nightly rate, or a per-booking settlement status on   */
/* the list — the backend track adds those. Everything here is         */
/* defensive: a missing field degrades to «غير محدد» / a shorter      */
/* line, never a crash and never an invented number.                    */
/*                                                                      */
/* Colours (one per channel, fixed): Booking.com blue, Airbnb rose,    */
/* direct green, any other channel violet, channel-without-a-name      */
/* amber, no source at all grey.                                        */
/* ------------------------------------------------------------------ */

export interface ChannelSource {
  channel_id?: number | null;
  channel_code?: string | null;
  channel_name_ar?: string | null;
  channel_name_en?: string | null;
  collection_mode?: string | null;
  external_reservation_code?: string | null;
  source_name_ar?: string | null;
  source_name_en?: string | null;
}

export type ChannelKind = 'BOOKING_COM' | 'AIRBNB' | 'DIRECT' | 'OTHER' | 'CHANNEL_UNKNOWN' | 'UNKNOWN';

export interface ResolvedChannel {
  kind: ChannelKind;
  labelAr: string;
  labelEn: string;
  cls: string;
  /** A real channel booking (not direct, not unknown). */
  isChannel: boolean;
  collectionMode: 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED' | null;
}

const channelKindFromText = (ar?: string | null, en?: string | null): ChannelKind | null => {
  const t = `${(ar || '').trim().toLowerCase()} ${(en || '').trim().toLowerCase()}`;
  if (!t.trim()) return null;
  if (t.includes('بوكينج') || t.includes('booking')) return 'BOOKING_COM';
  if (t.includes('إير') || t.includes('اير') || t.includes('airbnb')) return 'AIRBNB';
  if (t.includes('مباشر') || t.includes('direct') || t.includes('walk')) return 'DIRECT';
  return null;
};

/**
 * Resolve a booking's channel from whatever the API sent. Priority:
 * channel_code → channel name → booking-source name → channel_id
 * (a channel booking whose name never arrived) → UNKNOWN (no source
 * at all — legacy data). The source name is a real fallback: channels
 * are linked to their booking source, so «بوكينج دوت كوم» as a source
 * already identifies Booking.com even before the code join lands.
 */
export function resolveChannel(src: ChannelSource | null | undefined): ResolvedChannel {
  const code = (src?.channel_code || '').trim().toUpperCase();
  let kind: ChannelKind | null = null;
  if (code === 'BOOKING_COM' || code === 'BOOKING.COM' || code === 'BOOKINGCOM') kind = 'BOOKING_COM';
  else if (code === 'AIRBNB') kind = 'AIRBNB';
  else if (code === 'DIRECT') kind = 'DIRECT';
  else if (code) kind = 'OTHER';
  if (!kind) kind = channelKindFromText(src?.channel_name_ar, src?.channel_name_en);
  if (!kind) kind = channelKindFromText(src?.source_name_ar, src?.source_name_en);
  if (!kind) kind = src?.channel_id != null ? 'CHANNEL_UNKNOWN' : 'UNKNOWN';
  const nameAr = src?.channel_name_ar || src?.source_name_ar || '';
  const nameEn = src?.channel_name_en || src?.source_name_en || '';
  const mode = src?.collection_mode === 'CHANNEL_COLLECTED' || src?.collection_mode === 'PROPERTY_COLLECTED'
    ? src.collection_mode : null;
  switch (kind) {
    case 'BOOKING_COM':
      return { kind, labelAr: 'بوكينج دوت كوم', labelEn: 'Booking.com', cls: 'bg-blue-600 text-white', isChannel: true, collectionMode: mode };
    case 'AIRBNB':
      return { kind, labelAr: 'إير بي إن بي', labelEn: 'Airbnb', cls: 'bg-rose-500 text-white', isChannel: true, collectionMode: mode };
    case 'DIRECT':
      return { kind, labelAr: 'مباشر', labelEn: 'Direct', cls: 'bg-emerald-600 text-white', isChannel: false, collectionMode: mode };
    case 'OTHER':
      return { kind, labelAr: nameAr || 'قناة حجز', labelEn: nameEn || 'Channel', cls: 'bg-violet-600 text-white', isChannel: true, collectionMode: mode };
    case 'CHANNEL_UNKNOWN':
      return { kind, labelAr: nameAr || 'حجز قناة', labelEn: nameEn || 'Channel booking', cls: 'bg-amber-500 text-white', isChannel: true, collectionMode: mode };
    default:
      return { kind, labelAr: 'غير محدد', labelEn: 'Unspecified', cls: 'bg-slate-200 text-slate-600 dark:bg-slate-700 dark:text-slate-300', isChannel: false, collectionMode: mode };
  }
}

export const ChannelBadge: React.FC<{ channel: ChannelSource | null | undefined; ar: boolean }> = ({ channel, ar }) => {
  const r = resolveChannel(channel);
  const Icon = r.kind === 'DIRECT' ? Home : r.kind === 'UNKNOWN' ? HelpCircle : Globe;
  return (
    <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold shrink-0 ${r.cls}`}>
      <Icon className="w-3 h-3 shrink-0" />
      {ar ? r.labelAr : r.labelEn}
    </span>
  );
};

/** Channel money snapshot summed over a booking's channel stays. */
export interface ChannelStayTotals { gross: number; commission: number; net: number; hasChannelStays: boolean; }

export function channelStayTotals(stays: StaySummary[] | undefined | null): ChannelStayTotals {
  let gross = 0, commission = 0, net = 0, has = false;
  (stays || []).forEach((s) => {
    if (s.status === 'CANCELLED') return;
    if (s.collection_mode !== 'CHANNEL_COLLECTED' || s.extension_of_stay_id) return;
    has = true;
    gross += s.channel_gross || 0;
    commission += s.channel_commission || 0;
    net += s.channel_net_receivable || 0;
  });
  return { gross, commission, net, hasChannelStays: has };
}

/**
 * First channel stay's nightly (channel) rate + the direct rate when
 * known — from the stay's direct_nightly_rate (backend-added) or a
 * caller-supplied catalogue fallback (RoomingPage passes the room's
 * base rate). Returns null when the booking has no channel stay, so
 * the caller shows no price line instead of a guessed one.
 */
export function channelRateCompare(
  stays: StaySummary[] | undefined | null,
  isChannel: boolean,
  directRateFallback?: number | null,
): { channelRate: number; directRate: number | null } | null {
  if (!isChannel) return null;
  for (const s of stays || []) {
    if (s.status === 'CANCELLED') continue;
    if (s.extension_of_stay_id) continue;
    return { channelRate: s.nightly_rate, directRate: s.direct_nightly_rate ?? directRateFallback ?? null };
  }
  return null;
}

/** Settlement state from the channel money endpoint (outstanding vs net). */
export function channelSettlementStatus(
  outstanding: number | null | undefined,
  net: number | null | undefined,
): { key: 'SETTLED' | 'PARTIAL' | 'OUTSTANDING'; ar: string; en: string; cls: string } | null {
  if (net == null || net <= 0 || outstanding == null) return null;
  if (outstanding <= 0.005) return { key: 'SETTLED', ar: 'مسوّى — وصل المال كاملاً', en: 'Settled — fully received', cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300' };
  if (outstanding < net - 0.005) return { key: 'PARTIAL', ar: 'قيد التسوية — وصل جزء', en: 'Settling — partly received', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' };
  return { key: 'OUTSTANDING', ar: 'مستحق من القناة — لم يصل بعد', en: 'Receivable from channel — not yet received', cls: 'bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300' };
}

/**
 * One compact channel line beside the price: badge + collection mode +
 * channel-vs-direct rate — ONLY when the direct rate is known and
 * differs (otherwise the nightly rate is already on the room rows, and
 * repeating it here would just add noise) + settlement chip (only when
 * the money endpoint supplied outstanding/net) + channel reservation
 * code when present and asked for (details view only).
 */
export const ChannelRow: React.FC<{
  channel: ChannelSource | null | undefined;
  stays?: StaySummary[] | null;
  currency: string;
  ar: boolean;
  /** Direct nightly rate fallback (room catalogue) — RoomingPage only. */
  directRate?: number | null;
  settlement?: { outstanding?: number | null; net?: number | null } | null;
  /** Show the channel reservation code (details view only). */
  showExternalCode?: boolean;
}> = ({ channel, stays, currency, ar, directRate, settlement, showExternalCode }) => {
  const r = resolveChannel(channel);
  const cmp = channelRateCompare(stays, r.isChannel, directRate);
  const settle = settlement ? channelSettlementStatus(settlement.outstanding, settlement.net) : null;
  const showCompare = cmp != null && cmp.directRate != null && Math.abs(cmp.channelRate - cmp.directRate) >= 0.005;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
      <ChannelBadge channel={channel} ar={ar} />
      {r.collectionMode === 'CHANNEL_COLLECTED' && (
        <span className="inline-flex items-center px-1.5 py-0.5 rounded-full bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300 font-bold">{ar ? 'تحصيل القناة' : 'Channel collects'}</span>
      )}
      {r.collectionMode === 'PROPERTY_COLLECTED' && r.isChannel && (
        <span className="inline-flex items-center px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300 font-bold">{ar ? 'دفع في الفندق' : 'Pay at property'}</span>
      )}
      {showCompare && (
        <span className="text-slate-500">
          {ar ? 'سعر القناة' : 'Channel rate'} <span className="font-bold text-slate-700 dark:text-slate-200">{fmtMoney(cmp!.channelRate, currency)}{ar ? ' /ليلة' : ' /night'}</span>
          {' / '}{ar ? 'السعر المباشر' : 'Direct'} <span className="font-bold text-slate-700 dark:text-slate-200">{fmtMoney(cmp!.directRate as number, currency)}{ar ? ' /ليلة' : ' /night'}</span>
        </span>
      )}
      {settle && <span className={`px-1.5 py-0.5 rounded-full font-bold ${settle.cls}`}>{ar ? settle.ar : settle.en}</span>}
      {showExternalCode && channel?.external_reservation_code && (
        <span className="text-slate-400 font-mono" dir="ltr">{channel.external_reservation_code}</span>
      )}
    </div>
  );
};

/**
 * Channel receivable note (DISPLAY ONLY — no money rule changes):
 * a CHANNEL_COLLECTED booking is never a guest debt — the server
 * already excludes those nights from the guest due (design §7.4), so
 * the net receivable sits on the CHANNEL and the commission is an
 * expense. Renders nothing for direct / property-collected bookings
 * or when the stay snapshots carry no net (legacy rows).
 */
export const ChannelReceivableNote: React.FC<{
  channel: ChannelSource | null | undefined;
  stays?: StaySummary[] | null;
  currency: string;
  ar: boolean;
  totals?: ChannelStayTotals | null;
}> = ({ channel, stays, currency, ar, totals }) => {
  const r = resolveChannel(channel);
  const t = totals ?? channelStayTotals(stays);
  if (!r.isChannel || r.collectionMode !== 'CHANNEL_COLLECTED' || !t.hasChannelStays || t.net <= 0) return null;
  return (
    <div className="text-[11px] font-bold text-sky-700 dark:text-sky-300">
      {ar ? `مستحق من ${r.labelAr} ${fmtMoney(t.net, currency)} — وليس دينًا على الضيف` : `Receivable from ${r.labelEn} ${fmtMoney(t.net, currency)} — not a guest debt`}
      {t.commission > 0 && <span className="font-medium text-slate-500"> {ar ? `• العمولة ${fmtMoney(t.commission, currency)} مصروف` : `• commission ${fmtMoney(t.commission, currency)} is an expense`}</span>}
    </div>
  );
};

/**
 * Day-by-day payment schedule (migration 034) — DISPLAY ONLY.
 *
 * No schedule endpoint exists today: the list/detail payloads carry
 * only `payment_schedule` (FULL / DEPOSIT_BALANCE / PER_DAY), the
 * deposit fields and the financials. So the table is computed locally
 * from the booking's own data, mirroring the server's collection
 * rules in `server/services/collectionService.ts`:
 *  - one row per night: the stay's total_room_amount split across its
 *    nights (equal shares, remainder on the last night), due on the
 *    night's date;
 *  - half-day and services become one clearly-labelled extra row each
 *    (never silently folded into a night);
 *  - confirmed money (approved − refunded) covers rows FIFO, earliest
 *    first; pending-approval money covers what is left, FIFO after it
 *    — pending NEVER counts as confirmed: a row is «مدفوع» only when
 *    approved money covers it in full, «معلّق» when approved + pending
 *    cover it, «مستحق» otherwise.
 * The footer totals always come from `financials` (the card's hero
 * numbers), never from the row sums, so the table can never restate
 * the booking's due. If the backend later sends
 * `payment_schedule_rows`, those rows are used verbatim instead.
 */
export interface PaymentScheduleRowInput {
  date: string;
  amount: number;
  labelAr?: string;
  labelEn?: string;
  kind?: 'NIGHT' | 'HALF_DAY' | 'SERVICE' | 'DEPOSIT' | 'OTHER';
  /** Approved-covered part (server-supplied). Absent → FIFO allocation. */
  paid?: number;
  /** Pending-covered part (server-supplied). Absent → FIFO allocation. */
  pending?: number;
}

export type DayRowStatus = 'PAID' | 'PENDING' | 'DUE';

export interface DayScheduleRow {
  date: string;
  labelAr: string;
  labelEn: string;
  kind: 'NIGHT' | 'HALF_DAY' | 'SERVICE';
  roomNumber?: string;
  amount: number;
  /** Approved-covered part. */
  paid: number;
  /** Pending-covered part (recorded, awaiting confirmation). */
  pending: number;
  status: DayRowStatus;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function addDaysISO(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return date;
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Split a total across N nights: equal shares, remainder on the last night. */
function splitAcrossNights(total: number, nights: number): number[] {
  if (nights <= 0) return [];
  const per = Math.floor(Math.round(total * 100) / nights) / 100;
  const amounts = Array.from({ length: nights }, () => per);
  const remainder = round2(total - per * nights);
  amounts[amounts.length - 1] = round2(amounts[amounts.length - 1] + remainder);
  return amounts;
}

function dayRowStatus(amount: number, paid: number, pending: number): DayRowStatus {
  if (paid >= amount - 0.01) return 'PAID';
  if (paid + pending >= amount - 0.01) return 'PENDING';
  return 'DUE';
}

export function buildDaySchedule(booking: BookingRow): DayScheduleRow[] {
  const fin = booking.financials;
  // Server-supplied rows win when present.
  if (booking.payment_schedule_rows && booking.payment_schedule_rows.length > 0) {
    let aLeft = Math.max(0, confirmedCollectedOf(fin));
    let pLeft = Math.max(0, fin.pendingApprovalAmount || 0);
    return booking.payment_schedule_rows.map((r) => {
      const amount = Math.max(0, r.amount || 0);
      const paid = r.paid != null ? Math.min(amount, Math.max(0, r.paid)) : Math.min(amount, aLeft);
      if (r.paid == null) aLeft = round2(aLeft - paid);
      const pending = r.pending != null
        ? Math.min(Math.max(0, amount - paid), Math.max(0, r.pending))
        : Math.min(Math.max(0, amount - paid), pLeft);
      if (r.pending == null) pLeft = round2(pLeft - pending);
      return {
        date: r.date,
        labelAr: r.labelAr || '',
        labelEn: r.labelEn || r.labelAr || '',
        kind: r.kind === 'HALF_DAY' || r.kind === 'SERVICE' ? r.kind : 'NIGHT',
        amount, paid, pending,
        status: dayRowStatus(amount, paid, pending),
      };
    });
  }
  // Local computation from the booking's own data.
  interface Raw { date: string; labelAr: string; labelEn: string; kind: 'NIGHT' | 'HALF_DAY' | 'SERVICE'; roomNumber?: string; amount: number; order: number }
  const raw: Raw[] = [];
  const stays = (booking.stays || []).filter((s) => s.status !== 'CANCELLED' && s.status !== 'NO_SHOW');
  stays.forEach((s) => {
    const n = nightsBetween(s.check_in_date, s.check_out_date);
    splitAcrossNights(s.total_room_amount || 0, n).forEach((amt, i) => {
      if (amt <= 0.005) return;
      raw.push({
        date: addDaysISO(s.check_in_date, i),
        labelAr: `غرفة ${s.room_number} — ليلة ${i + 1}`,
        labelEn: `Room ${s.room_number} — night ${i + 1}`,
        kind: 'NIGHT', roomNumber: s.room_number, amount: amt, order: 1,
      });
    });
  });
  const halfDay = fin.halfDayTotal || 0;
  if (halfDay > 0.005) {
    const hdStay = stays.find((s) => s.half_day_before || s.half_day_after);
    const date = hdStay
      ? (hdStay.half_day_after && !hdStay.half_day_before ? hdStay.check_out_date : hdStay.check_in_date)
      : (stays[0]?.check_in_date || '');
    if (date) raw.push({ date, labelAr: 'نصف يوم', labelEn: 'Half-day', kind: 'HALF_DAY', amount: halfDay, order: 0 });
  }
  const services = fin.servicesTotal ?? booking.servicesSummary?.total ?? 0;
  if (services > 0.005) {
    const lastOut = stays.reduce((m, s) => (!m || s.check_out_date > m ? s.check_out_date : m), '');
    if (lastOut) raw.push({ date: lastOut, labelAr: 'خدمات', labelEn: 'Services', kind: 'SERVICE', amount: services, order: 2 });
  }
  raw.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.order - b.order));
  let aLeft = Math.max(0, confirmedCollectedOf(fin));
  let pLeft = Math.max(0, fin.pendingApprovalAmount || 0);
  return raw.map((r) => {
    const paid = Math.min(r.amount, aLeft);
    aLeft = round2(aLeft - paid);
    const pending = Math.min(Math.max(0, r.amount - paid), pLeft);
    pLeft = round2(pLeft - pending);
    return {
      date: r.date, labelAr: r.labelAr, labelEn: r.labelEn, kind: r.kind,
      roomNumber: r.roomNumber, amount: r.amount, paid, pending,
      status: dayRowStatus(r.amount, paid, pending),
    };
  });
}

const DAY_STATUS_META: Record<DayRowStatus, { ar: string; en: string; cls: string }> = {
  PAID: { ar: 'مدفوع', en: 'Paid', cls: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300' },
  PENDING: { ar: 'معلّق', en: 'Pending', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
  DUE: { ar: 'مستحق', en: 'Due', cls: 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300' },
};

/**
 * Collapsible day-by-day payment schedule on the booking card —
 * CLOSED by default so the card stays compact. One row per night
 * (date, amount, status); long stays show the first 8 nights with a
 * «show all» toggle — no internal scroll, the card just grows.
 */
export const PaymentScheduleSection: React.FC<{ booking: BookingRow; currency: string; ar: boolean }> = ({ booking, currency, ar }) => {
  const [open, setOpen] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const rows = useMemo(() => buildDaySchedule(booking), [booking]);
  if (rows.length === 0) return null;
  const fin = booking.financials;
  const paidTotal = confirmedCollectedOf(fin);
  const pendTotal = fin.pendingApprovalAmount || 0;
  const dueTotal = guestDueOf(fin);
  const schedule = booking.payment_schedule === 'PER_DAY' ? 'PER_DAY' : booking.payment_schedule === 'DEPOSIT_BALANCE' ? 'DEPOSIT_BALANCE' : 'FULL';
  const rule = schedule === 'PER_DAY'
    ? (ar ? 'دفع يومي — كل ليلة تستحق في يومها' : 'Pay per day — each night falls due on its day')
    : schedule === 'DEPOSIT_BALANCE'
    ? (ar
      ? `عربون + باقي — العربون ${fmtMoney(fin.depositExpected || 0, currency)} (مدفوع ${fmtMoney(fin.depositPaid || 0, currency)})، والباقي يستحق يوم المغادرة`
      : `Deposit + balance — deposit ${fmtMoney(fin.depositExpected || 0, currency)} (paid ${fmtMoney(fin.depositPaid || 0, currency)}), balance falls due on check-out day`)
    : (ar ? 'دفع كامل — يستحق المبلغ بالكامل يوم الوصول' : 'Pay in full — the whole amount falls due on arrival day');
  const visible = showAll ? rows : rows.slice(0, 8);
  return (
    <div className="px-4 pb-1.5">
    <div className="rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
      <button
        onClick={() => setOpen((o) => !o)}
        className="w-full flex items-center justify-between gap-2 px-3 py-1.5 bg-slate-50 dark:bg-slate-800/50 hover:bg-slate-100 dark:hover:bg-slate-800 text-start cursor-pointer"
      >
        <span className="flex items-center gap-1.5 text-xs font-bold text-slate-700 dark:text-slate-200">
          <Calendar className="w-3.5 h-3.5 text-slate-400" />
          {ar ? 'جدول الدفع — يوم بيوم' : 'Payment schedule — day by day'}
          <span className="text-slate-400 font-semibold">({rows.length})</span>
        </span>
        <ChevronDown className={`w-3.5 h-3.5 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="px-1 py-1">
          <div className="px-2 pt-1 pb-1.5 text-[11px] text-slate-500">
            {rule}
          </div>
          {visible.map((r, i) => {
            const sm = DAY_STATUS_META[r.status];
            return (
              <div key={`${r.date}-${r.roomNumber || r.kind}-${i}`} className="flex items-center justify-between gap-2 px-2 py-1.5 border-t border-slate-100 dark:border-slate-800 text-[11px]">
                <span className="min-w-0 flex items-center gap-2">
                  <span className="font-bold text-slate-700 dark:text-slate-200 shrink-0" dir="ltr">{r.date}</span>
                  <span className="text-slate-500 truncate">{ar ? r.labelAr : r.labelEn}</span>
                </span>
                <span className="flex items-center gap-2 shrink-0">
                  {r.paid > 0 && r.status !== 'PAID' && (
                    <span className="text-emerald-600 dark:text-emerald-400 font-semibold">{ar ? `مدفوع ${fmtMoney(r.paid, currency)}` : `paid ${fmtMoney(r.paid, currency)}`}</span>
                  )}
                  {r.pending > 0 && r.status === 'DUE' && (
                    <span className="text-amber-600 dark:text-amber-400 font-semibold">{ar ? `معلّق ${fmtMoney(r.pending, currency)}` : `pending ${fmtMoney(r.pending, currency)}`}</span>
                  )}
                  <span className="font-bold text-slate-700 dark:text-slate-200">{fmtMoney(r.amount, currency)}</span>
                  <span className={`px-1.5 py-0.5 rounded-full font-bold ${sm.cls}`}>{ar ? sm.ar : sm.en}</span>
                </span>
              </div>
            );
          })}
          {rows.length > 8 && (
            <button onClick={() => setShowAll((v) => !v)} className="w-full text-center py-1.5 text-[11px] font-bold text-blue-600 dark:text-blue-400 hover:underline cursor-pointer">
              {showAll ? (ar ? 'عرض أقل' : 'Show less') : (ar ? `عرض كل الليالي (${rows.length})` : `Show all nights (${rows.length})`)}
            </button>
          )}
          <div className="flex items-center justify-between gap-2 px-2 py-1.5 border-t border-slate-200 dark:border-slate-700 text-[11px] text-slate-500">
            <span>{ar ? 'الإجمالي' : 'Total'} <span className="font-bold text-slate-700 dark:text-slate-200">{fmtMoney(rows.reduce((s, r) => s + r.amount, 0), currency)}</span></span>
            <span>{ar ? 'مدفوع مؤكد' : 'Confirmed'} <span className="font-bold text-emerald-600 dark:text-emerald-400">{fmtMoney(paidTotal, currency)}</span></span>
            {pendTotal > 0 && <span>{ar ? 'معلّق' : 'Pending'} <span className="font-bold text-amber-600 dark:text-amber-400">{fmtMoney(pendTotal, currency)}</span></span>}
            <span>{ar ? 'المتبقي' : 'Due'} <span className={`font-bold ${dueTotal > 0.01 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>{fmtMoney(dueTotal, currency)}</span></span>
          </div>
        </div>
      )}
    </div>
    </div>
  );
};

interface BookingCardProps {
  booking: BookingRow;
  lang: Lang;
  currency: string;
  user: UserSession;
  onOpenDetails: (b: BookingRow) => void;
  onStayAction: (b: BookingRow, stay: StaySummary, action: 'checkin' | 'checkout' | 'edit' | 'cancel') => void;
  onOpenPayment: (b: BookingRow) => void;
  onPrint: (b: BookingRow) => void;
  /** Print the stay's guest documents (per-stay sheet, V2 "طباعة وثائق
      النزلاء"). Optional — when absent no button is shown. */
  onPrintStayDocuments?: (b: BookingRow) => void;
  /** Full booking edit (guest, pricing, stays, half-day). Optional — when absent only stay edit is offered. */
  onOpenEdit?: (b: BookingRow) => void;
  /** Open this booking's buffet card (buffet page). */
  onOpenBuffet?: (b: BookingRow) => void;
  /** After a one-tap tentative confirm from the card — parent reloads. */
  onStatusChanged?: (b: BookingRow) => void;
  /**
   * Card size (bookings UX track): the card SHRINKS when the
   * per-page count grows — 'compact' is the 10-per-page card
   * (guest + one room + dates + money + actions, no secondary
   * sections) and 'dense' is the 20-per-page card (guest + room +
   * dates + due + one action). Both drop everything the details
   * drawer already shows (channel row, exceptions, schedule,
   * extras) so the wall stays a scannable table. Default 'full'.
   */
  variant?: 'full' | 'compact' | 'dense';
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
  booking, lang, currency, user, onOpenDetails, onStayAction, onOpenPayment, onPrint, onPrintStayDocuments, onOpenEdit, onOpenBuffet, onStatusChanged, variant = 'full'
}) => {
  const ar = lang === 'ar';
  const perms = new Set(user.permissions);
  const canOperate = perms.has('frontdesk.operate');
  const canPay = perms.has('payments.record');
  const canEditBooking = perms.has('reservations.edit');
  const isTentative = booking.status === 'TENTATIVE';
  const [confirmingTentative, setConfirmingTentative] = useState(false);
  const [tentativeError, setTentativeError] = useState('');
  /** One-tap «تأكيد الحجز» for a tentative booking (convert endpoint,
   *  reservations.edit, audited server-side). Errors surface in
   *  Arabic on the card — never a silent no-op. */
  const confirmTentative = async () => {
    setConfirmingTentative(true);
    setTentativeError('');
    try {
      await apiFetch(`/api/reservations/bookings/${booking.id}/status`, {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ status: 'CONFIRMED' })
      });
      onStatusChanged?.(booking);
    } catch (e: unknown) {
      setTentativeError(errMessage(e));
    } finally {
      setConfirmingTentative(false);
    }
  };
  const compact = variant === 'compact';
  const dense = variant === 'dense';

  // Amounts on this card are in the BOOKING's currency — format them
  // with its code (P1-15), not the property currency: a USD booking in
  // an EGP hotel used to show USD amounts with no "USD" label at all.
  const cur = booking.currency || currency;

  const statusMeta = BOOKING_STATUS_META[booking.status] || { ar: 'حالة غير معروفة', en: 'Unknown status', cls: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300' };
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

  const roomRows = displayStays.slice(0, compact ? 1 : 2);
  const extraRooms = displayStays.length - roomRows.length;

  // D-6: one primary action — the context's next step. Everything else
  // (edit / amend / cancel / print) lives in the details drawer.
  // EXCEPTION — pay: paying is a daily receptionist action, so the pay
  // button is ALWAYS visible next to the primary action whenever
  // anything is due (even when the primary is check-in / check-out),
  // instead of hiding inside the drawer. When pay IS the primary
  // action there is nothing extra to add.
  const primaryAction =
    isTentative && canEditBooking
      ? { kind: 'confirm-tentative' as const, label: confirmingTentative ? (ar ? 'جاري التأكيد...' : 'Confirming...') : (ar ? 'تأكيد الحجز' : 'Confirm booking'), cls: 'bg-amber-500 hover:bg-amber-600 text-slate-950', icon: <Clock className="w-4 h-4" /> }
      : canOperate && firstConfirmedStay
      ? { kind: 'checkin' as const, label: ar ? 'تسجيل وصول' : 'Check-in', cls: 'bg-emerald-600 hover:bg-emerald-700 text-white', icon: <LogIn className="w-4 h-4" /> }
      : canOperate && firstCheckedInStay
      ? { kind: 'checkout' as const, label: ar ? 'تسجيل مغادرة' : 'Check-out', cls: 'bg-blue-600 hover:bg-blue-700 text-white', icon: <LogOut className="w-4 h-4" /> }
      : canPay && guestDue > 0.01 && booking.status !== 'CANCELLED'
      ? { kind: 'pay' as const, label: ar ? `دفع ${fmtMoney(guestDue, cur)}` : `Pay ${fmtMoney(guestDue, cur)}`, cls: 'bg-emerald-600 hover:bg-emerald-700 text-white', icon: <CreditCard className="w-4 h-4" /> }
      : { kind: 'details' as const, label: ar ? 'التفاصيل' : 'Details', cls: 'bg-[#0d2a45] hover:bg-[#123a5e] text-white', icon: <Eye className="w-4 h-4" /> };

  const runPrimary = () => {
    if (primaryAction.kind === 'confirm-tentative') void confirmTentative();
    else if (primaryAction.kind === 'checkin' && firstConfirmedStay) onStayAction(booking, firstConfirmedStay, 'checkin');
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

  // Exceptions block: render ONLY when at least one line exists — the
  // wrapper alone costs 8px of dead padding on every plain card, and
  // the page budget at 1366×768 has no room for dead space.
  const fin = booking.financials;
  const hasExceptions =
    (fin.approvedAwaitingGateway || 0) > 0 ||
    (fin.overpayment || 0) > 0 ||
    (fin.guestCredit && (fin.guestCredit.available > 0 || fin.guestCredit.pendingTopUp > 0)) ||
    (fin.rejectedAmount || 0) > 0 ||
    ((fin.depositExpected || 0) > 0 && fin.depositStatus !== 'PAID') ||
    Boolean(fin.legacyFxUnknown) ||
    extras.length > 0;

  // ---- Dense variant (20 per page): guest + room + dates + due +
  // one action. Everything else lives in the details drawer — the
  // wall is a scannable table, not 20 full cards. ----
  if (dense) {
    const st = displayStays[0];
    const shortLabel =
      primaryAction.kind === 'confirm-tentative' ? (ar ? 'تأكيد' : 'Confirm') :
      primaryAction.kind === 'checkin' ? (ar ? 'وصول' : 'In') :
      primaryAction.kind === 'checkout' ? (ar ? 'مغادرة' : 'Out') :
      primaryAction.kind === 'pay' ? (ar ? 'دفع' : 'Pay') :
      (ar ? 'التفاصيل' : 'Details');
    return (
      <div className="h-full bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm flex flex-col overflow-hidden px-3 py-2 gap-1">
        <div className="flex items-center justify-between gap-1.5 min-w-0">
          <button
            onClick={() => onOpenDetails(booking)}
            className="min-w-0 text-start font-bold text-xs leading-4 text-slate-900 dark:text-white hover:text-blue-600 dark:hover:text-blue-400 truncate cursor-pointer"
          >
            {booking.full_name_ar || booking.full_name}
          </button>
          <span className={`shrink-0 px-1.5 py-0 rounded-full text-[10px] font-bold ${statusMeta.cls}`}>
            {ar ? statusMeta.ar : statusMeta.en}
          </span>
        </div>
        <div className="flex items-center gap-1.5 text-[11px] text-slate-500 truncate">
          {st ? (
            <>
              <span className="font-bold text-slate-700 dark:text-slate-200 shrink-0">#{st.room_number}</span>
              {minIn && maxOut && <span className="truncate">{minIn} → {maxOut}</span>}
              {totalNights > 0 && <span className="shrink-0 font-bold">{totalNights} {ar ? 'ليالٍ' : 'N'}</span>}
              {displayStays.length > 1 && <span className="shrink-0 text-blue-600 dark:text-blue-400 font-bold">+{displayStays.length - 1}</span>}
            </>
          ) : (
            <span>{ar ? 'لا توجد غرف' : 'No rooms'}</span>
          )}
        </div>
        <div className="mt-auto flex items-center justify-between gap-2">
          <span className={`text-base font-black leading-none ${guestDue > 0.01 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
            {fmtMoney(guestDue, cur)}
          </span>
          <button
            onClick={runPrimary}
            className={`shrink-0 h-7 px-2.5 rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer ${primaryAction.cls}`}
          >
            <span className="shrink-0 [&>svg]:w-3.5 [&>svg]:h-3.5">{primaryAction.icon}</span>
            {shortLabel}
          </button>
        </div>
      </div>
    );
  }

  // ---- Compact variant (10 per page): five tight rows — guest,
  // room, dates, due, actions. No secondary sections at all (channel,
  // RateLines, exceptions, schedule, extras, print icon all live in
  // the details drawer), so the height is deterministic (~145px)
  // whatever the booking contains. The money row keeps the one number
  // reception acts on (guestDue) + the pay state word. ----
  if (compact) {
    const st = displayStays[0];
    return (
      <div className="h-full bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 shadow-sm flex flex-col overflow-hidden px-3 py-2 gap-1">
        <div className="flex items-center gap-1.5 min-w-0">
          <button
            onClick={() => onOpenDetails(booking)}
            className="min-w-0 flex-1 text-start font-bold text-xs leading-4 text-slate-900 dark:text-white hover:text-blue-600 dark:hover:text-blue-400 truncate cursor-pointer"
          >
            {booking.full_name_ar || booking.full_name}
          </button>
          <span className="shrink-0 text-[10px] font-semibold text-slate-400 dark:text-slate-500" dir="ltr">{booking.booking_number}</span>
          <span className={`shrink-0 px-1.5 py-0 rounded-full text-[10px] font-bold ${statusMeta.cls}`}>
            {ar ? statusMeta.ar : statusMeta.en}
          </span>
        </div>
        <div className="flex items-center gap-1.5 text-[11px] text-slate-500 truncate">
          {st ? (
            <>
              <span className="font-bold text-slate-700 dark:text-slate-200 shrink-0">#{st.room_number}</span>
              <span className="truncate">{ar ? st.room_type_name_ar : (st.room_type_name_en || st.room_type_name_ar)}</span>
              <span className="shrink-0">• {fmtMoney(st.nightly_rate, cur)}{ar ? '/ليلة' : '/night'}</span>
              {displayStays.length > 1 && <span className="shrink-0 text-blue-600 dark:text-blue-400 font-bold">+{displayStays.length - 1}</span>}
            </>
          ) : (
            <span>{ar ? 'لا توجد غرف' : 'No rooms'}</span>
          )}
        </div>
        {minIn && maxOut && (
          <div className="flex items-center gap-1.5 text-[11px] text-slate-500 truncate">
            <span dir="ltr" className="font-medium text-slate-700 dark:text-slate-300">{minIn} → {maxOut}</span>
            {totalNights > 0 && <span className="shrink-0 font-bold text-slate-700 dark:text-slate-300">{totalNights} {ar ? 'ليالٍ' : 'N'}</span>}
            {totalGuests > 0 && <span className="shrink-0">• {totalGuests} {ar ? 'ضيوف' : 'guests'}</span>}
          </div>
        )}
        {isTentative && booking.tentative_deadline_at && (
          <div className="text-[10px] font-bold text-amber-700 dark:text-amber-300 truncate">
            {ar ? `ينتهي التأكيد: ${tentativeDeadlineLabel(booking.tentative_deadline_at)}` : `Confirm by: ${tentativeDeadlineLabel(booking.tentative_deadline_at)}`}
          </div>
        )}
        {tentativeError && <div className="text-[10px] font-bold text-rose-600 dark:text-rose-400 truncate">{tentativeError}</div>}
        <div className="flex items-baseline gap-1.5">
          <span className="text-[11px] font-medium text-slate-500 shrink-0">{ar ? 'المتبقي' : 'Due'}</span>
          <span className={`text-lg font-black leading-none ${guestDue > 0.01 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
            {fmtMoney(guestDue, cur)}
          </span>
          <span className={`text-[11px] font-bold ${payIndicator.text}`}>{payIndicator.label}</span>
        </div>
        <div className="mt-auto flex items-center gap-2">
          <button
            onClick={runPrimary}
            className={`flex-1 min-w-0 h-8 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${primaryAction.cls}`}
          >
            <span className="shrink-0 [&>svg]:w-3.5 [&>svg]:h-3.5">{primaryAction.icon}</span>
            <span className="truncate">{primaryAction.label}</span>
          </button>
          {showPay ? (
            <button
              onClick={() => onOpenPayment(booking)}
              className="flex-1 min-w-0 h-8 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 bg-[#c9a227] hover:bg-[#b8941f] text-[#0d2a45] transition-colors cursor-pointer"
            >
              <CreditCard className="w-4 h-4 shrink-0" />
              <span className="truncate">{ar ? `دفع ${fmtMoney(guestDue, cur)}` : `Pay ${fmtMoney(guestDue, cur)}`}</span>
            </button>
          ) : showPendingBadge ? (
            <span className="flex-1 min-w-0 h-8 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 border border-amber-300 dark:border-amber-700">
              <Clock className="w-4 h-4 shrink-0" />
              <span className="truncate">{ar ? 'بانتظار التأكيد' : 'Awaiting confirmation'}</span>
            </span>
          ) : primaryAction.kind !== 'details' ? (
            <button onClick={() => onOpenDetails(booking)} title={ar ? 'عرض التفاصيل' : 'Details'}
              className="h-8 w-8 shrink-0 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-blue-600 hover:border-blue-300 dark:hover:border-blue-700 flex items-center justify-center transition-colors cursor-pointer">
              <Eye className="w-4 h-4" />
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm hover:shadow-md hover:border-blue-300 dark:hover:border-blue-700 transition-all flex flex-col overflow-hidden">
      {/* Header: guest + status */}
      <div className={compact ? 'px-3 pt-2 pb-1.5' : 'px-4 pt-3 pb-2'}>
        <div className="flex items-start justify-between gap-2">
          <button
            onClick={() => onOpenDetails(booking)}
            className={`min-w-0 text-start font-bold leading-5 text-slate-900 dark:text-white hover:text-blue-600 dark:hover:text-blue-400 truncate cursor-pointer ${compact ? 'text-sm' : 'text-[15px]'}`}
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
        {isTentative && booking.tentative_deadline_at && (
          <div className="mt-1 text-[11px] font-bold text-amber-700 dark:text-amber-300 flex items-center gap-1">
            <Clock className="w-3 h-3 shrink-0" />
            {ar ? `ينتهي التأكيد: ${tentativeDeadlineLabel(booking.tentative_deadline_at)}` : `Confirm by: ${tentativeDeadlineLabel(booking.tentative_deadline_at)}`}
          </div>
        )}
        {tentativeError && (
          <div className="mt-1 text-[11px] font-bold text-rose-600 dark:text-rose-400">{tentativeError}</div>
        )}
        {/* One quiet meta line: group / suite / schedule — only when
            present, grey, never a row of coloured pills. The booking
            SOURCE is no longer here: the channel badge row below shows
            it (Booking.com / Airbnb / direct / unspecified) with its
            own colour, next to the price. Dropped in the compact card:
            the details drawer shows it. */}
        {!compact && (() => {
          const bits: React.ReactNode[] = [];
          if (booking.group_code) bits.push(<span key="grp" className="inline-flex items-center gap-1 text-indigo-600 dark:text-indigo-300"><Layers className="w-3 h-3" />{booking.group_name || booking.group_code}</span>);
          if ((booking.suite_mode === 'WHOLE' || booking.suite_mode === 'ROOMS') && booking.stays[0]?.suite_name_ar) {
            bits.push(<span key="suite" className="inline-flex items-center gap-1"><BedDouble className="w-3 h-3" />{booking.suite_mode === 'WHOLE' ? (ar ? `سويت كامل: ${booking.stays[0].suite_name_ar}` : `Whole suite: ${booking.stays[0].suite_name_en || ''}`) : (ar ? `غرفة من سويت: ${booking.stays[0].suite_name_ar}` : `Room from suite: ${booking.stays[0].suite_name_en || ''}`)}</span>);
          }
          // Payment schedule + trusted pay-later (migration 034): quiet
          // chips on the same grey meta line — the balance due itself
          // never changes because the guest is trusted.
          if (booking.payment_schedule === 'PER_DAY') bits.push(<span key="sched" className="inline-flex items-center gap-1 font-bold text-[#0d2a45] dark:text-amber-300">{ar ? 'دفع يومي' : 'Pay per day'}</span>);
          if (booking.payment_schedule === 'DEPOSIT_BALANCE') bits.push(<span key="sched" className="inline-flex items-center gap-1 font-bold text-[#0d2a45] dark:text-amber-300">{ar ? 'عربون + باقي' : 'Deposit + balance'}</span>);
          if (Number(booking.pay_later || 0) === 1) bits.push(<span key="pl" className="inline-flex items-center gap-1 font-bold text-amber-700 dark:text-amber-300">{ar ? `دفع آجل${booking.pay_later_note ? ` — ${booking.pay_later_note}` : ''}` : `Pay later${booking.pay_later_note ? ` — ${booking.pay_later_note}` : ''}`}</span>);
          if (bits.length === 0) return null;
          return <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-1 text-[11px] text-slate-500 dark:text-slate-400">{bits}</div>;
        })()}
        {/* Channel badge row — one compact line beside the price: the
            channel (Booking.com / Airbnb / direct / other / unspecified)
            + collection mode + channel-vs-direct rate when known.
            Dropped in the compact card (details drawer shows it). */}
        {!compact && (
          <div className="mt-1">
            <ChannelRow channel={booking} stays={booking.stays} currency={cur} ar={ar} />
          </div>
        )}
      </div>

      {/* Rooms + dates */}
      <div className={compact ? 'px-3 pb-1.5 space-y-1' : 'px-4 pb-2 space-y-1.5'}>
        {(() => {
          const shownIds = new Set(roomRows.map(s => s.id));
          const hiddenPending = bookingPendingRates(booking).filter(p => p.stayId == null || !shownIds.has(p.stayId));
          if (hiddenPending.length === 0) return null;
          return (
            <div className="flex flex-wrap gap-1">
              {hiddenPending.map((p, i) => <PendingRateBadge key={i} request={p} ar={ar} currency={cur} />)}
            </div>
          );
        })()}
        <div className="space-y-1">
          {roomRows.map(st => {
            const sm = STAY_STATUS_META[st.status] || STAY_STATUS_META.CONFIRMED;
            const pending = stayPendingRate(st);
            return (
              <div key={st.id} className="space-y-0.5">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="flex items-center gap-1.5 min-w-0 text-slate-700 dark:text-slate-200">
                    <BedDouble className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    <span className="font-bold">#{st.room_number}</span>
                    <span className="text-slate-500 truncate">{ar ? st.room_type_name_ar : (st.room_type_name_en || st.room_type_name_ar)}</span>
                    <span className="text-slate-400 shrink-0">• {fmtMoney(st.nightly_rate, cur)}{ar ? '/ليلة' : '/night'}</span>
                  </span>
                  <span className={`shrink-0 px-1.5 py-0.5 rounded text-[10px] font-bold ${sm.cls}`}>{ar ? sm.ar : sm.en}</span>
                </div>
                <RateLines stay={st} currency={cur} ar={ar} />
                {pending && <PendingRateBadge request={pending} ar={ar} currency={cur} />}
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
          بانتظار التأكيد / المتبقي على النزيل (guestDue — pending counts).
          Compact: the pending-detail line and the channel-receivable note
          are dropped (the small line still shows the pending amount). */}
      <div className={compact ? 'px-3 pb-1.5' : 'px-4 pb-2'}>
        <div className={`rounded-xl bg-slate-50 dark:bg-slate-800/50 border border-slate-100 dark:border-slate-800 ${compact ? 'px-2.5 py-1.5' : 'px-3 py-1.5'}`}>
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[11px] font-medium text-slate-500">{ar ? 'المتبقي' : 'Balance Due'}</span>
            <span className={`${compact ? 'text-lg' : 'text-xl'} font-black leading-none ${guestDue > 0.01 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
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
          <div className="h-1 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden mt-1.5">
            <div className={`h-full rounded-full ${payIndicator.bar}`} style={{ width: `${paidPct}%` }} />
          </div>
          {!compact && pendingAmount > 0 && (
            <div className="flex items-center gap-1 mt-2 text-[11px] text-amber-600 dark:text-amber-400 font-medium">
              <Clock className="w-3 h-3 shrink-0" />
              {ar ? `معلّق — تم التحصيل، بانتظار التأكيد: ${fmtMoney(pendingAmount, cur)}` : `Pending — collected, awaiting confirmation: ${fmtMoney(pendingAmount, cur)}`}
            </div>
          )}
        </div>
        {/* Channel receivable (display only — see ChannelReceivableNote):
            a channel-collected booking is never a guest debt. Dropped in
            the compact card. */}
        {!compact && (
          <div className="mt-1.5">
            <ChannelReceivableNote channel={booking} stays={booking.stays} currency={cur} ar={ar} />
          </div>
        )}
      </div>

      {/* Exceptions — each its own line, ONLY when it exists (P0 kept).
          Gateway money is in flight (not paid yet); overpayment is shown,
          never netted silently; rejected money is not hidden; a legacy
          payment with no FX rate warns honestly. Pending is NOT listed
          here any more — it has its own line in the money hero above.
          Dropped in the compact card (the details drawer shows them). */}
      {!compact && hasExceptions && (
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
      )}

      {/* Day-by-day payment schedule (migration 034) — collapsible,
          closed by default so the card stays compact. Display only:
          pending never counts as confirmed. The section owns its own
          padding: when it renders nothing (no schedule rows) the card
          gets no dead space from the wrapper. Dropped in the compact
          card (the details drawer shows the schedule). */}
      {!compact && <PaymentScheduleSection booking={booking} currency={cur} ar={ar} />}

      {/* Footer: primary action + pay (when due) — at most two buttons.
          When pay is shown it takes the second slot (details stays one
          click away via the guest name / card). When nothing is due the
          quiet details icon is shown instead, as before. Compact: the
          stay-documents print icon is dropped (details has it). */}
      <div className={`mt-auto border-t border-slate-100 dark:border-slate-800 flex items-center gap-2 ${compact ? 'px-3 py-1.5' : 'px-4 py-1.5'}`}>
        <button
          onClick={runPrimary}
          title={primaryAction.kind === 'checkout' && guestDue > 0.01
            ? (ar ? `يوجد رصيد مستحق ${fmtMoney(guestDue, cur)} — يجب تحصيله أولاً (أو تجاوز مدير بسبب)` : `Balance due ${fmtMoney(guestDue, cur)} — collect it first (or manager override with reason)`)
            : primaryAction.kind === 'checkout' && pendingAmount > 0
            ? (ar ? `المتبقي على النزيل صفر — ${fmtMoney(pendingAmount, cur)} معلّق بانتظار التأكيد` : `Guest due is zero — ${fmtMoney(pendingAmount, cur)} awaits confirmation`)
            : undefined}
          className={`flex-1 min-w-0 ${compact ? 'h-8' : 'h-9'} rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${primaryAction.cls}`}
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
            className={`flex-1 min-w-0 ${compact ? 'h-8' : 'h-9'} rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 bg-[#c9a227] hover:bg-[#b8941f] text-[#0d2a45] transition-colors cursor-pointer`}
          >
            <CreditCard className="w-4 h-4 shrink-0" />
            <span className="truncate">{ar ? `دفع ${fmtMoney(guestDue, cur)}` : `Pay ${fmtMoney(guestDue, cur)}`}</span>
          </button>
        ) : showPendingBadge ? (
          <span
            title={ar ? `تم تحصيل ${fmtMoney(pendingAmount, cur)} — بانتظار تأكيد المدير` : `${fmtMoney(pendingAmount, cur)} collected — awaiting manager confirmation`}
            className={`flex-1 min-w-0 ${compact ? 'h-8' : 'h-9'} rounded-xl text-xs font-bold flex items-center justify-center gap-1.5 bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300 border border-amber-300 dark:border-amber-700`}
          >
            <Clock className="w-4 h-4 shrink-0" />
            <span className="truncate">{ar ? 'بانتظار التأكيد' : 'Awaiting confirmation'}</span>
          </span>
        ) : primaryAction.kind !== 'details' ? (
          <button onClick={() => onOpenDetails(booking)} title={ar ? 'عرض التفاصيل' : 'Details'}
            className={`${compact ? 'h-8 w-8' : 'h-9 w-9'} shrink-0 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-blue-600 hover:border-blue-300 dark:hover:border-blue-700 flex items-center justify-center transition-colors cursor-pointer`}>
            <Eye className="w-4 h-4" />
          </button>
        ) : null}
        {/* Stay documents (V2 "طباعة وثائق النزلاء") — one compact icon
            button on the card itself; the footer stays one row. Read-only
            on guests.view. Dropped in the compact card (details has it). */}
        {!compact && onPrintStayDocuments && perms.has('guests.view') && (
          <button onClick={() => onPrintStayDocuments(booking)} title={ar ? 'طباعة وثائق النزلاء' : 'Print guest documents'}
            className="h-9 w-9 shrink-0 rounded-xl border border-slate-200 dark:border-slate-700 text-slate-500 hover:text-blue-600 hover:border-blue-300 dark:hover:border-blue-700 flex items-center justify-center transition-colors cursor-pointer">
            <Printer className="w-4 h-4" />
          </button>
        )}
      </div>
    </div>
  );
};
