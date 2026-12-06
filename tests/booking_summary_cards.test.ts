import test from 'node:test';
import assert from 'node:assert/strict';
import {
  countBookingSummaries,
  filterBookingsBySummary,
  type BookingSummaryKey,
  type SummaryBookingLike,
} from '../src/lib/bookingSummary.ts';

/**
 * Booking summary cards (program item 15, GAP §15): clickable summary
 * cards above the reservations list — ALL / CURRENT / UPCOMING /
 * FINISHED / CHECKOUT_TODAY. Pure-function tests: every counter must
 * equal the number of rows its own filter shows, from the same list.
 * Synthetic bookings only — no real names or numbers.
 *
 * Fixture "today" is 2026-12-06:
 *  bCurrent      CHECKED_IN, in 2026-12-05 → out 2026-12-09 (current)
 *  bCheckout     CHECKED_IN, in 2026-12-04 → out 2026-12-06 (current + checkout today)
 *  bArriveToday CONFIRMED,  in 2026-12-06 → out 2026-12-09 (upcoming: arrival today, not in yet)
 *  bFuture       CONFIRMED,  in 2026-12-11 → out 2026-12-13 (upcoming)
 *  bOverdue      CONFIRMED,  in 2026-12-05 → out 2026-12-07 (upcoming: overdue arrival still expected)
 *  bFinished     CHECKED_OUT, in 2026-12-01 → out 2026-12-03 (finished)
 *  bCancelled    CANCELLED,  in 2026-12-08 → out 2026-12-10 (finished: ended without a stay)
 *  bMixed        CHECKED_IN (out 2026-12-08) + CONFIRMED (in 2026-12-10) (current only)
 *  bDraft        no stays at all (ALL only)
 */

const TODAY = '2026-12-06';

function bk(stays: Array<{ status: string; in: string; out: string }>): SummaryBookingLike {
  return { stays: stays.map((s) => ({ status: s.status, check_in_date: s.in, check_out_date: s.out })) };
}

const bCurrent = bk([{ status: 'CHECKED_IN', in: '2026-12-05', out: '2026-12-09' }]);
const bCheckout = bk([{ status: 'CHECKED_IN', in: '2026-12-04', out: '2026-12-06' }]);
const bArriveToday = bk([{ status: 'CONFIRMED', in: '2026-12-06', out: '2026-12-09' }]);
const bFuture = bk([{ status: 'CONFIRMED', in: '2026-12-11', out: '2026-12-13' }]);
const bOverdue = bk([{ status: 'CONFIRMED', in: '2026-12-05', out: '2026-12-07' }]);
const bFinished = bk([{ status: 'CHECKED_OUT', in: '2026-12-01', out: '2026-12-03' }]);
const bCancelled = bk([{ status: 'CANCELLED', in: '2026-12-08', out: '2026-12-10' }]);
const bMixed = bk([
  { status: 'CHECKED_IN', in: '2026-12-05', out: '2026-12-08' },
  { status: 'CONFIRMED', in: '2026-12-10', out: '2026-12-12' },
]);
const bDraft: SummaryBookingLike = { stays: [] };

const ALL_FIXTURES = [
  bCurrent, bCheckout, bArriveToday, bFuture, bOverdue, bFinished, bCancelled, bMixed, bDraft,
];

test('counts: every card counts exactly its own bookings', () => {
  const c = countBookingSummaries(ALL_FIXTURES, TODAY);
  assert.equal(c.ALL, 9);
  assert.equal(c.CURRENT, 3); // current + checkout + mixed
  assert.equal(c.UPCOMING, 3); // arrive-today + future + overdue
  assert.equal(c.FINISHED, 2); // checked-out + cancelled
  assert.equal(c.CHECKOUT_TODAY, 1); // checkout only
});

test('filter length matches its counter for every card', () => {
  const c = countBookingSummaries(ALL_FIXTURES, TODAY);
  for (const key of ['ALL', 'CURRENT', 'UPCOMING', 'FINISHED', 'CHECKOUT_TODAY'] as BookingSummaryKey[]) {
    assert.equal(
      filterBookingsBySummary(ALL_FIXTURES, key, TODAY).length,
      c[key],
      `${key}: filter length must equal its counter`
    );
  }
});

test('checkout-today is a subset of current; current/upcoming/finished are disjoint', () => {
  const current = filterBookingsBySummary(ALL_FIXTURES, 'CURRENT', TODAY);
  const checkout = filterBookingsBySummary(ALL_FIXTURES, 'CHECKOUT_TODAY', TODAY);
  const upcoming = filterBookingsBySummary(ALL_FIXTURES, 'UPCOMING', TODAY);
  const finished = filterBookingsBySummary(ALL_FIXTURES, 'FINISHED', TODAY);
  for (const b of checkout) assert.ok(current.includes(b), 'checkout-today must also be current');
  const ids = (list: SummaryBookingLike[]) => new Set(list.map((b) => ALL_FIXTURES.indexOf(b)));
  const cur = ids(current);
  const upc = ids(upcoming);
  const fin = ids(finished);
  for (const i of cur) assert.ok(!upc.has(i) && !fin.has(i), `booking ${i} in two categories`);
  for (const i of upc) assert.ok(!fin.has(i), `booking ${i} in two categories`);
  // Every booking with stays lands in exactly one of the three; the
  // stay-less draft lands in ALL only.
  assert.equal(cur.size + upc.size + fin.size, 8);
  assert.ok(!cur.has(8) && !upc.has(8) && !fin.has(8), 'draft (no stays) is in ALL only');
});

test('checked-in guest leaving tomorrow is current but not checkout-today', () => {
  const list = [bCurrent];
  assert.equal(filterBookingsBySummary(list, 'CURRENT', TODAY).length, 1);
  assert.equal(filterBookingsBySummary(list, 'CHECKOUT_TODAY', TODAY).length, 0);
});

test('a NO_SHOW stay is terminal: booking counts as finished', () => {
  const noShow = bk([{ status: 'NO_SHOW', in: '2026-12-06', out: '2026-12-08' }]);
  const c = countBookingSummaries([noShow], TODAY);
  assert.equal(c.FINISHED, 1);
  assert.equal(c.UPCOMING, 0);
  assert.equal(c.CURRENT, 0);
});

test('empty list: all counters are zero and filters return empty', () => {
  const c = countBookingSummaries([], TODAY);
  assert.deepEqual(c, { ALL: 0, CURRENT: 0, UPCOMING: 0, FINISHED: 0, CHECKOUT_TODAY: 0 });
  for (const key of ['ALL', 'CURRENT', 'UPCOMING', 'FINISHED', 'CHECKOUT_TODAY'] as BookingSummaryKey[]) {
    assert.deepEqual(filterBookingsBySummary([], key, TODAY), []);
  }
});

test('ALL filter returns a copy of the whole list, in order', () => {
  const out = filterBookingsBySummary(ALL_FIXTURES, 'ALL', TODAY);
  assert.deepEqual(out, ALL_FIXTURES);
  assert.notEqual(out, ALL_FIXTURES);
});
