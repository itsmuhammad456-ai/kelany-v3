import test from 'node:test';
import assert from 'node:assert/strict';
import {
  channelKeyOf, channelOptions, filterBookingsByChannel,
  paymentStatusOf, filterBookingsByPayment, filterBookingsByQuick,
  sortBookings, columnsForWidth, rowsForHeight, densityOptions,
  perPageFromStored,
  type FilterBookingLike,
} from '../src/lib/reservationFilters.ts';

/**
 * Reservations-page filters (Land of Gold set) + density.
 * Synthetic bookings only — no real data.
 */

function bk(partial: Partial<FilterBookingLike> & { id: number }): FilterBookingLike {
  return {
    status: 'CONFIRMED',
    stays: [{ status: 'CONFIRMED', check_in_date: '2026-12-06', check_out_date: '2026-12-09' }],
    financials: { balanceDue: 0, pendingApprovalAmount: 0 },
    ...partial,
  } as FilterBookingLike;
}

const TODAY = '2026-12-06';

test('channel: direct vs Booking.com vs Airbnb vs other, by code then name', () => {
  const direct = bk({ id: 1 });
  const bc = bk({ id: 2, channel_id: 1, channel_code: 'BOOKING_COM', channel_name_ar: 'بوكينج دوت كوم' });
  const ab = bk({ id: 3, channel_id: 2, channel_code: 'airbnb', channel_name_en: 'Airbnb' });
  const other = bk({ id: 4, channel_id: 9, channel_code: 'EXPEDIA' });
  const legacy = bk({ id: 5, source_name_ar: 'بوكينج دوت كوم' }); // no code/id, source names it
  // The LIST payload shape: no top-level code, nested channel object +
  // channel_id + source names. The name must win over the bare id, or
  // every real channel booking would bucket as OTHER.
  const listBc = bk({ id: 6, channel_id: 1, channel: { code: 'BOOKING_COM', nameAr: 'بوكينج دوت كوم', nameEn: 'Booking.com' }, source_name_ar: 'بوكينج دوت كوم' });
  const listAb = bk({ id: 7, channel_id: 2, channel: { code: 'AIRBNB', nameAr: 'إير بي إن بي', nameEn: 'Airbnb' }, source_name_en: 'Airbnb' });
  const listNoCode = bk({ id: 8, channel_id: 2, source_name_ar: 'إير بي إن بي' }); // code missing entirely
  assert.equal(channelKeyOf(direct), 'DIRECT');
  assert.equal(channelKeyOf(bc), 'BOOKING_COM');
  assert.equal(channelKeyOf(ab), 'AIRBNB');
  assert.equal(channelKeyOf(other), 'EXPEDIA');
  assert.equal(channelKeyOf(legacy), 'BOOKING_COM');
  assert.equal(channelKeyOf(listBc), 'BOOKING_COM');
  assert.equal(channelKeyOf(listAb), 'AIRBNB');
  assert.equal(channelKeyOf(listNoCode), 'AIRBNB');
  assert.deepEqual(filterBookingsByChannel([direct, bc, ab, other, legacy], 'BOOKING_COM').map((b) => b.id), [2, 5]);
  assert.deepEqual(filterBookingsByChannel([direct, bc, ab, other, legacy], 'DIRECT').map((b) => b.id), [1]);
  assert.equal(filterBookingsByChannel([direct, bc], '').length, 2);
});

test('channel options: distinct channels with counts, most-booked first', () => {
  const list = [
    bk({ id: 1 }),
    bk({ id: 2, channel_code: 'BOOKING_COM', channel_name_ar: 'بوكينج دوت كوم' }),
    bk({ id: 3, channel_code: 'BOOKING_COM' }),
    bk({ id: 4, channel_code: 'AIRBNB', channel_name_en: 'Airbnb' }),
  ];
  const opts = channelOptions(list);
  assert.deepEqual(opts.map((o) => o.key), ['BOOKING_COM', 'DIRECT', 'AIRBNB']);
  assert.equal(opts[0].count, 2);
  assert.equal(opts[0].labelAr, 'بوكينج دوت كوم');
  assert.equal(opts.find((o) => o.key === 'DIRECT')?.labelAr, 'مباشر');
});

test('payment status: DUE wins over PENDING; pending-covered due is PENDING, not DUE', () => {
  const paid = bk({ id: 1, financials: { balanceDue: 0, pendingApprovalAmount: 0, guestDue: 0 } });
  const due = bk({ id: 2, financials: { balanceDue: 5000, pendingApprovalAmount: 0, guestDue: 5000 } });
  const pendingCovered = bk({ id: 3, financials: { balanceDue: 2000, pendingApprovalAmount: 2000, guestDue: 0 } });
  const dueAndPending = bk({ id: 4, financials: { balanceDue: 3000, pendingApprovalAmount: 1000, guestDue: 2000 } });
  const channel = bk({ id: 5, channel_code: 'BOOKING_COM', financials: { balanceDue: 0, pendingApprovalAmount: 0, guestDue: 0 } });
  assert.equal(paymentStatusOf(paid), 'PAID');
  assert.equal(paymentStatusOf(due), 'DUE');
  assert.equal(paymentStatusOf(pendingCovered), 'PENDING');
  assert.equal(paymentStatusOf(dueAndPending), 'DUE');
  assert.equal(paymentStatusOf(channel), 'PAID'); // guest owes 0; channel receivable is separate
  assert.deepEqual(filterBookingsByPayment([paid, due, pendingCovered, dueAndPending, channel], 'DUE').map((b) => b.id), [2, 4]);
  assert.deepEqual(filterBookingsByPayment([paid, due, pendingCovered, dueAndPending, channel], 'PENDING').map((b) => b.id), [3]);
  assert.deepEqual(filterBookingsByPayment([paid, due, pendingCovered, dueAndPending, channel], 'PAID').map((b) => b.id), [1, 5]);
});

test('payment status falls back to balanceDue − pending when guestDue is absent', () => {
  const legacy = bk({ id: 1, financials: { balanceDue: 1000, pendingApprovalAmount: 400 } });
  assert.equal(paymentStatusOf(legacy), 'DUE'); // guestDue derived = 600
  const legacyCovered = bk({ id: 2, financials: { balanceDue: 400, pendingApprovalAmount: 400 } });
  assert.equal(paymentStatusOf(legacyCovered), 'PENDING');
});

test('quick filter: attention = due OR pending OR pay-later; pay-later alone', () => {
  const due = bk({ id: 1, financials: { balanceDue: 100, guestDue: 100 } });
  const pending = bk({ id: 2, financials: { balanceDue: 100, pendingApprovalAmount: 100, guestDue: 0 } });
  const trusted = bk({ id: 3, pay_later: 1, financials: { balanceDue: 0, guestDue: 0 } });
  const clean = bk({ id: 4, financials: { balanceDue: 0, guestDue: 0 } });
  assert.deepEqual(filterBookingsByQuick([due, pending, trusted, clean], 'ATTENTION').map((b) => b.id), [1, 2, 3]);
  assert.deepEqual(filterBookingsByQuick([due, pending, trusted, clean], 'PAY_LATER').map((b) => b.id), [3]);
  assert.deepEqual(filterBookingsByQuick([due, pending, trusted, clean], 'DUE').map((b) => b.id), [1]);
  assert.deepEqual(filterBookingsByQuick([due, pending, trusted, clean], 'PENDING').map((b) => b.id), [2]);
});

test('smart sort: arriving today, in-house, upcoming, finished last', () => {
  const finished = bk({ id: 1, status: 'CHECKED_OUT', stays: [{ status: 'CHECKED_OUT', check_in_date: '2026-11-20', check_out_date: '2026-11-22' }] });
  const upcoming = bk({ id: 2, stays: [{ status: 'CONFIRMED', check_in_date: '2026-12-10', check_out_date: '2026-12-12' }] });
  const inHouse = bk({ id: 3, status: 'CHECKED_IN', stays: [{ status: 'CHECKED_IN', check_in_date: '2026-12-04', check_out_date: '2026-12-08' }] });
  const arriving = bk({ id: 4, stays: [{ status: 'CONFIRMED', check_in_date: TODAY, check_out_date: '2026-12-09' }] });
  const arriving2 = bk({ id: 5, stays: [{ status: 'CONFIRMED', check_in_date: TODAY, check_out_date: '2026-12-07' }] });
  const sorted = sortBookings([finished, upcoming, inHouse, arriving, arriving2], 'smart', TODAY);
  assert.deepEqual(sorted.map((b) => b.id), [5, 4, 3, 2, 1]); // rank-0 arrivals: newest first
  // existing sorts unchanged
  assert.deepEqual(sortBookings([finished, upcoming, inHouse], 'created_desc', TODAY).map((b) => b.id), [3, 2, 1]);
});

test('density: columns by width, rows by measured height, options fit by construction', () => {
  assert.equal(columnsForWidth(390), 1);
  assert.equal(columnsForWidth(768), 2);
  assert.equal(columnsForWidth(1024), 3);
  assert.equal(columnsForWidth(1366), 4);
  assert.equal(columnsForWidth(1600), 5);
  assert.equal(columnsForWidth(1920), 6);
  assert.equal(columnsForWidth(2560), 6);
  assert.equal(rowsForHeight(395, 374), 1); // 1366x768 after chrome savings
  assert.equal(rowsForHeight(709, 374), 1); // 1920x1080
  assert.equal(rowsForHeight(1069, 374), 2); // tall monitor
  assert.equal(rowsForHeight(100, 374), 1); // never 0
  assert.equal(rowsForHeight(0, 0), 1);
  assert.deepEqual(densityOptions(4, 1), [3, 4]);
  assert.deepEqual(densityOptions(6, 1), [3, 4, 5, 6]);
  assert.deepEqual(densityOptions(6, 2), [6, 8, 10, 12]);
  assert.deepEqual(densityOptions(2, 2), [2, 4]);
  assert.deepEqual(densityOptions(1, 2), [2]);
});

test('density: stored per-page re-interpreted as columns, capped at the fit', () => {
  assert.deepEqual(perPageFromStored(null, 4, 1), { perPage: 4, cols: 4 }); // auto
  assert.deepEqual(perPageFromStored(3, 4, 1), { perPage: 3, cols: 3 }); // fewer, wider cards
  assert.deepEqual(perPageFromStored(12, 6, 2), { perPage: 12, cols: 6 }); // tall screen keeps 12
  assert.deepEqual(perPageFromStored(12, 4, 1), { perPage: 4, cols: 4 }); // capped: 12 cannot fit 1 row of 4
  assert.deepEqual(perPageFromStored(6, 6, 1), { perPage: 6, cols: 6 });
});
