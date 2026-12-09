/**
 * Reservations-page filters (Land of Gold / Kelany 1 set, GAP §15) +
 * cards-per-page density.
 *
 * The scope filter (All / Current / Upcoming / Finished / Checkout
 * Today) already exists as the clickable summary cards (program item
 * 15, `bookingSummary.ts`) — it is NOT duplicated here. This module
 * adds the rest of the V1 reservations-hub set that v3 was missing:
 *
 * - القناة (channel): direct vs Booking.com vs Airbnb vs other, from
 *   the channel the list payload already carries (channel_code /
 *   channel names / source). No new endpoint.
 * - حالة الدفع (payment status): مدفوع بالكامل / عليه متبقي / معلّق
 *   بانتظار التأكيد — from the guest account (guestDue: pending
 *   already counts as collected, so a guest fully covered by pending
 *   payments is NOT "due"; see `guestDue.ts`). Disjoint buckets that
 *   match the card footer exactly: DUE when the guest still owes
 *   anything, else PENDING when something awaits confirmation, else
 *   PAID. A channel-collected booking reads PAID from the guest's
 *   side (the guest owes 0 — the channel receivable lives on the
 *   Channels page, never as guest debt).
 * - الفلتر السريع (quick filter): one-click common cases — عليه متبقي /
 *   معلّق / يحتاج انتباه (due OR pending OR pay-later) / دفع آجل.
 * - الترتيب الذكي (smart sort): today's arrivals first, then
 *   in-house by check-out, then upcoming by check-in, then finished
 *   most-recent-first — the desk's working order.
 *
 * All filters are client-side over the SAME `bookings` array the list
 * renders (like the summary cards and the KPI quick filter) — the
 * server list is already capped at 200 rows, and these filters never
 * see a row the list does not show. Pure functions: unit-tested in
 * tests/reservation_filters.test.ts.
 *
 * Density (cards per page by resolution): columns from the viewport
 * width (a card needs ~300px), rows from the MEASURED available
 * height (viewport − grid top − pagination reserve) over the MEASURED
 * first-card height. Auto = cols × rows; the manual override (a
 * per-page number persisted in localStorage) is re-interpreted as a
 * columns choice and capped at what fits, so a manual choice can
 * never clip the page (the no-scroll rule).
 *
 * Explicit counts (bookings UX track): the receptionist may also
 * choose exactly 10 or 20 cards per page. Those counts only fit
 * because the card SHRINKS with the count — 10 uses the compact card
 * (~260px wide, ~180px tall: 5 cols × 2 rows at 1366×768) and 20
 * uses the dense card (~180px wide, ~116px tall: 7 cols × 3 rows).
 * The same measure effect reads the first card's real height, so the
 * fit is verified live, not assumed. `explicitPerPage` recognises
 * only 10/20; any other stored number is the legacy columns
 * preference (or auto) — see `perPageFromStored`.
 */

import { DUE_EPS, guestDueOf, type GuestDueFinancials } from './guestDue.ts';

/** The only shape the filters need — BookingRow satisfies it. */
export interface FilterBookingLike {
  id: number;
  status: string;
  channel_id?: number | null;
  channel_code?: string | null;
  channel_name_ar?: string | null;
  channel_name_en?: string | null;
  /** The list payload carries the channel as a nested object
      (`channel.code` / `channel.nameAr` / `channel.nameEn`); the
      top-level code/name fields arrive on the detail payload. */
  channel?: { code?: string | null; nameAr?: string | null; nameEn?: string | null } | null;
  source_name_ar?: string | null;
  source_name_en?: string | null;
  collection_mode?: string | null;
  pay_later?: number;
  stays: Array<{ status: string; check_in_date: string; check_out_date: string }>;
  financials: GuestDueFinancials & { pendingApprovalAmount?: number };
}

/* ------------------------------------------------------------------ */
/* Channel                                                             */
/* ------------------------------------------------------------------ */

/** 'DIRECT' = no channel; otherwise the normalised channel code.
    Order matters (same as the card's `resolveChannel`): an explicit
    code first, then the channel/source NAME text (the list payload
    has no top-level code — the name is what identifies Booking.com
    there), and only then "some channel, name unknown" for a bare
    channel_id. Checking the id before the name would lump every real
    channel booking into OTHER. */
export function channelKeyOf(b: FilterBookingLike): string {
  const code = (b.channel_code || b.channel?.code || '').trim().toUpperCase();
  if (code) return code;
  const text = `${b.channel_name_ar || b.channel?.nameAr || ''} ${b.channel_name_en || b.channel?.nameEn || ''} ${b.source_name_ar || ''} ${b.source_name_en || ''}`.toLowerCase();
  if (text.includes('booking') || text.includes('بوكينج')) return 'BOOKING_COM';
  if (text.includes('airbnb') || text.includes('إير بي')) return 'AIRBNB';
  if (b.channel_id != null) return 'OTHER';
  return 'DIRECT';
}

export interface ChannelOption {
  key: string;
  labelAr: string;
  labelEn: string;
  count: number;
}

/** Distinct channels present in the fetched list, most-booked first. */
export function channelOptions(bookings: FilterBookingLike[]): ChannelOption[] {
  const byKey = new Map<string, ChannelOption>();
  for (const b of bookings) {
    const key = channelKeyOf(b);
    const cur = byKey.get(key);
    if (cur) {
      cur.count += 1;
      continue;
    }
    const labelAr =
      key === 'DIRECT' ? 'مباشر' : key === 'OTHER' ? 'قناة أخرى' : b.channel_name_ar || b.channel?.nameAr || b.source_name_ar || key;
    const labelEn =
      key === 'DIRECT' ? 'Direct' : key === 'OTHER' ? 'Other channel' : b.channel_name_en || b.channel?.nameEn || b.source_name_en || key;
    byKey.set(key, { key, labelAr, labelEn, count: 1 });
  }
  return [...byKey.values()].sort((a, b) => b.count - a.count);
}

export function filterBookingsByChannel<T extends FilterBookingLike>(bookings: T[], key: string): T[] {
  if (!key) return [...bookings];
  return bookings.filter((b) => channelKeyOf(b) === key);
}

/* ------------------------------------------------------------------ */
/* Payment status + quick filter (guest account)                       */
/* ------------------------------------------------------------------ */

export type PaymentFilterKey = '' | 'PAID' | 'DUE' | 'PENDING';
export type QuickFilterKey = '' | 'DUE' | 'PENDING' | 'ATTENTION' | 'PAY_LATER';

export function pendingOf(b: FilterBookingLike): number {
  return Math.max(0, b.financials?.pendingApprovalAmount || 0);
}

export function dueOf(b: FilterBookingLike): number {
  return guestDueOf(b.financials);
}

/** Disjoint bucket, matching the card footer: DUE wins over PENDING
    (when the guest still owes anything there IS something to collect,
    even if another part awaits confirmation); PENDING only when the
    due is fully covered by pending payments; PAID otherwise. */
export function paymentStatusOf(b: FilterBookingLike): 'PAID' | 'DUE' | 'PENDING' {
  if (dueOf(b) > DUE_EPS) return 'DUE';
  if (pendingOf(b) > DUE_EPS) return 'PENDING';
  return 'PAID';
}

export function filterBookingsByPayment<T extends FilterBookingLike>(bookings: T[], key: PaymentFilterKey): T[] {
  if (!key) return [...bookings];
  return bookings.filter((b) => paymentStatusOf(b) === key);
}

export function filterBookingsByQuick<T extends FilterBookingLike>(bookings: T[], key: QuickFilterKey): T[] {
  switch (key) {
    case '':
      return [...bookings];
    case 'DUE':
      return bookings.filter((b) => dueOf(b) > DUE_EPS);
    case 'PENDING':
      return bookings.filter((b) => pendingOf(b) > DUE_EPS);
    case 'ATTENTION':
      return bookings.filter((b) => dueOf(b) > DUE_EPS || pendingOf(b) > DUE_EPS || (b.pay_later || 0) === 1);
    case 'PAY_LATER':
      return bookings.filter((b) => (b.pay_later || 0) === 1);
  }
}

/* ------------------------------------------------------------------ */
/* KPI quick scope (today's guests / arrivals / departures)           */
/* ------------------------------------------------------------------ */

/** The shift-driving scopes the KPI strip and the filters panel's
 *  quick chips share: ARRIVALS = confirmed arrival today,
 *  DEPARTURES = in-house check-out today, INHOUSE = currently
 *  checked in (today's guests). Pure function: unit-tested in
 *  tests/bookings_ux_payment.test.ts. */
export type KpiFilterKey = '' | 'ARRIVALS' | 'DEPARTURES' | 'INHOUSE';

export function filterBookingsByKpi<T extends FilterBookingLike>(bookings: T[], key: KpiFilterKey, today: string): T[] {
  switch (key) {
    case '':
      return [...bookings];
    case 'ARRIVALS':
      return bookings.filter((b) => b.stays.some((s) => s.check_in_date === today && s.status === 'CONFIRMED'));
    case 'DEPARTURES':
      return bookings.filter((b) => b.stays.some((s) => s.check_out_date === today && s.status === 'CHECKED_IN'));
    case 'INHOUSE':
      return bookings.filter((b) => b.stays.some((s) => s.status === 'CHECKED_IN'));
  }
}

/* ------------------------------------------------------------------ */
/* Sort (incl. smart)                                                  */
/* ------------------------------------------------------------------ */

export type ReservationSortKey = 'created_desc' | 'checkin_asc' | 'checkout_asc' | 'status' | 'smart' | 'due_desc';

function firstStay(b: FilterBookingLike) {
  return b.stays?.[0];
}

/** Desk working order: arriving today, then in-house (earliest
    check-out first), then upcoming (earliest check-in first), then
    everything finished/cancelled (most recent check-out first). */
export function sortBookings<T extends FilterBookingLike>(bookings: T[], sortBy: ReservationSortKey, today: string): T[] {
  const list = [...bookings];
  if (sortBy === 'checkin_asc') {
    return list.sort((a, b) => (firstStay(a)?.check_in_date || '9999').localeCompare(firstStay(b)?.check_in_date || '9999'));
  }
  if (sortBy === 'checkout_asc') {
    return list.sort((a, b) => (firstStay(a)?.check_out_date || '9999').localeCompare(firstStay(b)?.check_out_date || '9999'));
  }
  if (sortBy === 'status') {
    return list.sort((a, b) => a.status.localeCompare(b.status));
  }
  if (sortBy === 'due_desc') {
    // Highest remaining first — the collections order («أعلى متبقي»):
    // the guest's remaining (guestDue — pending already counts as
    // collected), then newest first.
    return list.sort((a, b) => (dueOf(b) - dueOf(a)) || (b.id - a.id));
  }
  if (sortBy === 'smart') {
    const rank = (b: T): number => {
      const stays = b.stays || [];
      if (stays.some((s) => s.status === 'CONFIRMED' && s.check_in_date === today)) return 0;
      if (stays.some((s) => s.status === 'CHECKED_IN')) return 1;
      if (stays.some((s) => s.status === 'CONFIRMED')) return 2;
      return 3;
    };
    return list.sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      if (ra !== rb) return ra - rb;
      if (ra === 1) return (firstStay(a)?.check_out_date || '9999').localeCompare(firstStay(b)?.check_out_date || '9999');
      if (ra === 2) return (firstStay(a)?.check_in_date || '9999').localeCompare(firstStay(b)?.check_in_date || '9999');
      if (ra === 3) return (firstStay(b)?.check_out_date || '').localeCompare(firstStay(a)?.check_out_date || '');
      return b.id - a.id;
    });
  }
  return list.sort((a, b) => b.id - a.id);
}

/* ------------------------------------------------------------------ */
/* Density — cards per page by resolution                              */
/* ------------------------------------------------------------------ */

/** How many card columns fit: a booking card needs ~300px. Mobile 1,
    tablet 2, desktop 3–6 by width — the same breakpoints the grid
    used before (1 / 2 / 4), now stretched on wide screens instead of
    leaving a 380px empty band under one row of 4. `minCardW` is the
    card's own minimum width: the compact card needs ~260px and the
    dense card ~180px, so the same width fits more (narrower) cards —
    that is how 10 / 20 per page fit without scrolling. */
export function columnsForWidth(width: number, minCardW = 300): number {
  if (width < 640) return 1;
  if (width < 1024) return 2;
  // Cap 6 for full cards (the f45fc975 rule — 2560 stays 6, not 8);
  // the shrunken variants need more columns to fit 10/20 per page
  // (dense needs 7 at 1366 and 10 at 1920), so the cap is 10 when
  // the card itself is narrower than 300px.
  const cap = minCardW < 300 ? 10 : 6;
  return Math.min(cap, Math.max(3, Math.floor((width - 32) / minCardW)));
}

/** Minimum card widths (px) for the shrunken variants — the card
 *  shrinks when the per-page count grows. */
export const COMPACT_CARD_MIN_W = 260;
export const DENSE_CARD_MIN_W = 180;

/** Rows that fit in the measured available height (viewport − grid
    top − pagination reserve) for the measured card height. Never 0,
    never more than 3 — a page is not a scroll. */
export function rowsForHeight(availableH: number, cardH: number): number {
  if (!(cardH > 0) || !(availableH > 0)) return 1;
  return Math.min(3, Math.max(1, Math.floor(availableH / cardH)));
}

/** Per-page counts the density select can offer at this resolution:
    every column count from 3 (desktop) / 1 (small) up to the fitting
    maximum, times the fitting rows. Every option fits by construction. */
export function densityOptions(colsMax: number, rows: number): number[] {
  const minCols = colsMax >= 3 ? 3 : 1;
  const out = new Set<number>();
  for (let c = minCols; c <= colsMax; c++) out.add(c * rows);
  return [...out].sort((a, b) => a - b);
}

/** Re-interpret a persisted per-page number at the current resolution:
    the stored number is a columns preference (cards per row at one
    row); the effective columns are clamped to what fits, and the
    per-page count follows. `null` = auto. */
export function perPageFromStored(
  stored: number | null,
  colsMax: number,
  rows: number
): { perPage: number; cols: number } {
  if (stored == null || !(stored > 0)) return { perPage: colsMax * rows, cols: colsMax };
  const cols = Math.min(colsMax, Math.max(1, Math.round(stored / Math.max(1, rows))));
  return { perPage: cols * rows, cols };
}

/**
 * The explicit per-page choice (bookings UX track): only 10 or 20
 * are exact counts — the card shrinks to fit them. Any other stored
 * value is NOT an explicit count (legacy columns preference, or
 * auto) and returns null, so the caller falls back to auto density.
 * Pure function: unit-tested in tests/bookings_ux_payment.test.ts.
 */
export function explicitPerPage(stored: number | 'auto' | null): 10 | 20 | null {
  if (stored === 10 || stored === 20) return stored;
  return null;
}

export const CARDS_PER_PAGE_STORAGE_KEY = 'kelany:reservations:cardsPerPage';
