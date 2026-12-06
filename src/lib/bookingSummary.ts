/**
 * Booking summary cards (program item 15, GAP §15): the clickable
 * summary row above the reservations list — الكل / الحالية / القادمة /
 * المنتهية / خروج اليوم.
 *
 * Single-source rule: the counters are computed from the SAME bookings
 * array the list renders (`bookings` in ReservationsPage — the list the
 * server already returned for the current search / advanced filters),
 * never from a second endpoint or a second query. A card's count is
 * exactly the number of rows its filter shows: `filterBookingsBySummary`
 * uses the same predicates as `countBookingSummaries`, and the page
 * applies the summary filter on top of that same array.
 *
 * Category rules (per booking, from its stays; `today` is YYYY-MM-DD):
 * - CURRENT (الحالية): at least one stay CHECKED_IN — the guest is
 *   in-house right now, whatever the other stays of the booking are.
 * - UPCOMING (القادمة): no stay CHECKED_IN, and at least one stay
 *   still CONFIRMED. A confirmed stay whose check-in date already
 *   passed is still "to come" from the desk's point of view (an
 *   overdue arrival, not a finished stay) — it stays UPCOMING until
 *   it is checked in, cancelled, or marked no-show.
 * - FINISHED (المنتهية): every stay is terminal (CHECKED_OUT /
 *   CANCELLED / NO_SHOW) and the booking has at least one stay. A
 *   fully cancelled booking counts as finished — it ended without a
 *   stay. A booking with no stays at all (draft) counts in ALL only.
 * - CHECKOUT_TODAY (خروج اليوم): at least one stay CHECKED_IN whose
 *   check_out_date is today. This is a SUBSET of CURRENT by design —
 *   a guest leaving today is still a current guest until he leaves —
 *   so the two counts overlap on purpose; each count still equals
 *   the rows its own filter shows.
 * - ALL (الإجمالي): every booking in the list.
 *
 * CURRENT / UPCOMING / FINISHED are mutually exclusive; CHECKOUT_TODAY
 * overlaps CURRENT. A booking in none of the three (e.g. a draft with
 * no stays) appears in ALL only.
 */

export type BookingSummaryKey = 'ALL' | 'CURRENT' | 'UPCOMING' | 'FINISHED' | 'CHECKOUT_TODAY';

/** The only shape the classifier needs — a booking's stays. */
export interface SummaryStayLike {
  status: string;
  check_in_date: string;
  check_out_date: string;
}

export interface SummaryBookingLike {
  stays: SummaryStayLike[] | null | undefined;
}

const TERMINAL_STAY = new Set(['CHECKED_OUT', 'CANCELLED', 'NO_SHOW']);

export function isCurrentBooking(b: SummaryBookingLike): boolean {
  return (b.stays || []).some((s) => s.status === 'CHECKED_IN');
}

export function isUpcomingBooking(b: SummaryBookingLike): boolean {
  const stays = b.stays || [];
  return !stays.some((s) => s.status === 'CHECKED_IN') && stays.some((s) => s.status === 'CONFIRMED');
}

export function isFinishedBooking(b: SummaryBookingLike): boolean {
  const stays = b.stays || [];
  return stays.length > 0 && stays.every((s) => TERMINAL_STAY.has(s.status));
}

export function isCheckoutTodayBooking(b: SummaryBookingLike, today: string): boolean {
  return (b.stays || []).some((s) => s.status === 'CHECKED_IN' && s.check_out_date === today);
}

export type BookingSummaryCounts = Record<BookingSummaryKey, number>;

export function countBookingSummaries(
  bookings: SummaryBookingLike[],
  today: string
): BookingSummaryCounts {
  const counts: BookingSummaryCounts = {
    ALL: bookings.length,
    CURRENT: 0,
    UPCOMING: 0,
    FINISHED: 0,
    CHECKOUT_TODAY: 0,
  };
  for (const b of bookings) {
    if (isCurrentBooking(b)) counts.CURRENT += 1;
    if (isUpcomingBooking(b)) counts.UPCOMING += 1;
    if (isFinishedBooking(b)) counts.FINISHED += 1;
    if (isCheckoutTodayBooking(b, today)) counts.CHECKOUT_TODAY += 1;
  }
  return counts;
}

/** The rows a summary card shows — the same predicates as the counts. */
export function filterBookingsBySummary<T extends SummaryBookingLike>(
  bookings: T[],
  key: BookingSummaryKey,
  today: string
): T[] {
  switch (key) {
    case 'ALL':
      return [...bookings];
    case 'CURRENT':
      return bookings.filter(isCurrentBooking);
    case 'UPCOMING':
      return bookings.filter(isUpcomingBooking);
    case 'FINISHED':
      return bookings.filter(isFinishedBooking);
    case 'CHECKOUT_TODAY':
      return bookings.filter((b) => isCheckoutTodayBooking(b, today));
  }
}
