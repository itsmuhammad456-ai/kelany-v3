import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveCashContainer, methodAvailableForCurrency,
  type CashContainerLike,
} from '../src/lib/cashResolve.ts';
import {
  sortBookings, columnsForWidth, rowsForHeight, explicitPerPage,
  filterBookingsByKpi, type FilterBookingLike,
} from '../src/lib/reservationFilters.ts';

/**
 * Bookings UX + payment track: cash auto-resolution (currency +
 * context box), methods-that-actually-exist, highest-due sort,
 * KPI scopes, 10/20 density helpers.
 * Synthetic containers/bookings only — no real data. Container
 * fixtures mirror the fresh seed exactly (server/db/seed.ts):
 * every container is linked to every box (one cash_box_containers
 * row per (container, box), portion 0 where no money), so `boxes`
 * always carries all four box codes; the shared cash pot is the
 * only EGP CASH container, USD has a CASH pot + a BANK account,
 * EUR has a CASH pot only, SAR has nothing.
 */

const BOXES_ALL = [
  { box_id: 1, box_code: 'CB-MAIN', box_name_ar: 'الخزينة الرئيسية', is_primary: 0 },
  { box_id: 2, box_code: 'CB-FD', box_name_ar: 'خزينة الاستقبال', is_primary: 0 },
  { box_id: 3, box_code: 'CB-FB', box_name_ar: 'خزينة البوفيه', is_primary: 1 },
  { box_id: 4, box_code: 'CB-TOURS', box_name_ar: 'خزينة الرحلات', is_primary: 0 },
];

function container(partial: Partial<CashContainerLike> & { id: number; code: string }): CashContainerLike {
  return {
    name_ar: 'حاوية اختبار',
    name_en: 'Test container',
    kind: 'CASH',
    currency: 'EGP',
    is_active: 1,
    boxes: BOXES_ALL.map((b) => ({ ...b, is_primary: b.box_code === 'CB-MAIN' ? 1 : 0 })),
    ...partial,
  } as CashContainerLike;
}

/** The fresh seed's containers (ids in seed order). */
function seedContainers(): CashContainerLike[] {
  return [
    container({ id: 1, code: 'CNT-CB-FB', name_ar: 'النقدية المشتركة', name_en: 'Shared Cash', kind: 'CASH', currency: 'EGP', boxes: BOXES_ALL }),
    container({ id: 2, code: 'CNT-CB-BANK', name_ar: 'الحساب البنكي الرئيسي', name_en: 'Main Bank Account', kind: 'BANK', currency: 'EGP' }),
    container({ id: 3, code: 'CNT-CB-INSTAPAY', name_ar: 'محفظة إنستا باي', name_en: 'InstaPay Wallet', kind: 'INSTAPAY', currency: 'EGP' }),
    container({ id: 4, code: 'CNT-CB-VODACASH', name_ar: 'محفظة فودافون كاش', name_en: 'Vodafone Cash Wallet', kind: 'WALLET', currency: 'EGP' }),
    container({ id: 5, code: 'CNT-CB-POS', name_ar: 'حساب تسوية البطاقات', name_en: 'Card Terminal Clearing', kind: 'OTHER', currency: 'EGP' }),
    container({ id: 6, code: 'CNT-FAWRY', name_ar: 'ماكينة فوري', name_en: 'Fawry Machine', kind: 'FAWRY', currency: 'EGP' }),
    container({ id: 7, code: 'CNT-USD-CASH', name_ar: 'دولار نقدي', name_en: 'USD Cash', kind: 'CASH', currency: 'USD' }),
    container({ id: 8, code: 'CNT-EUR-CASH', name_ar: 'يورو نقدي', name_en: 'EUR Cash', kind: 'CASH', currency: 'EUR' }),
    container({ id: 9, code: 'CNT-USD-BANK', name_ar: 'دولار بنكي', name_en: 'USD Bank', kind: 'BANK', currency: 'USD' }),
  ];
}

/* ------------------------------------------------------------------ */
/* Cash auto-resolution                                                */
/* ------------------------------------------------------------------ */

test('cash: EGP booking → shared cash in CB-FD (linked)', () => {
  const r = resolveCashContainer(seedContainers(), 'EGP', 'CB-FD');
  assert.ok(r);
  assert.equal(r.container.code, 'CNT-CB-FB');
  assert.equal(r.box?.box_code, 'CB-FD');
  assert.equal(r.linkedToContextBox, true);
});

test('cash: EGP buffet → shared cash in CB-FB; EGP laundry → CB-FD; EUR tours → EUR cash in CB-TOURS', () => {
  const fb = resolveCashContainer(seedContainers(), 'EGP', 'CB-FB');
  assert.ok(fb);
  assert.equal(fb.container.code, 'CNT-CB-FB');
  assert.equal(fb.box?.box_code, 'CB-FB');
  const laundry = resolveCashContainer(seedContainers(), 'EGP', 'CB-FD');
  assert.ok(laundry);
  assert.equal(laundry.box?.box_code, 'CB-FD');
  const tours = resolveCashContainer(seedContainers(), 'EUR', 'CB-TOURS');
  assert.ok(tours);
  assert.equal(tours.container.code, 'CNT-EUR-CASH');
  assert.equal(tours.box?.box_code, 'CB-TOURS');
  assert.equal(tours.linkedToContextBox, true);
});

test('cash: USD booking → USD cash in CB-FD (seed links every container to every box)', () => {
  const r = resolveCashContainer(seedContainers(), 'USD', 'CB-FD');
  assert.ok(r);
  assert.equal(r.container.code, 'CNT-USD-CASH');
  assert.equal(r.box?.box_code, 'CB-FD');
  assert.equal(r.linkedToContextBox, true);
});

test('cash: no cash container in the currency → null (SAR)', () => {
  assert.equal(resolveCashContainer(seedContainers(), 'SAR', 'CB-FD'), null);
});

test('cash: inactive cash container is ignored; non-cash containers never resolve', () => {
  const onlyInactive = [container({ id: 1, code: 'CNT-X', kind: 'CASH', currency: 'EGP', is_active: 0 })];
  assert.equal(resolveCashContainer(onlyInactive, 'EGP', 'CB-FD'), null);
  const onlyBank = [container({ id: 2, code: 'CNT-B', kind: 'BANK', currency: 'EGP' })];
  assert.equal(resolveCashContainer(onlyBank, 'EGP', 'CB-FD'), null);
});

test('cash: container with no link row for the box falls back to its primary box (linked=false)', () => {
  // A container created later from the Cash page: linked only to MAIN.
  const late = container({
    id: 10, code: 'CNT-LATE', kind: 'CASH', currency: 'EGP',
    boxes: [{ box_id: 1, box_code: 'CB-MAIN', box_name_ar: 'الخزينة الرئيسية', is_primary: 1 }],
  });
  const r = resolveCashContainer([late], 'EGP', 'CB-FD');
  assert.ok(r);
  assert.equal(r.container.code, 'CNT-LATE');
  assert.equal(r.box?.box_code, 'CB-MAIN');
  assert.equal(r.linkedToContextBox, false);
});

test('cash: currency match is case-insensitive', () => {
  const r = resolveCashContainer(seedContainers(), 'egp', 'CB-FD');
  assert.ok(r);
  assert.equal(r.container.code, 'CNT-CB-FB');
});

/* ------------------------------------------------------------------ */
/* Methods that actually exist                                         */
/* ------------------------------------------------------------------ */

// (method, containerKind) pairs mirror METHOD_OPTIONS
// (src/components/payments/MethodButtons.tsx).
const METHOD_KINDS: Array<[string, string | null]> = [
  ['CASH', 'CASH'],
  ['CARD', 'BANK'],
  ['INSTAPAY', 'INSTAPAY'],
  ['VODAFONE', 'WALLET'],
  ['FAWRY', 'FAWRY'],
  ['BANK_TRANSFER', 'BANK'],
  ['CHEQUE', 'BANK'],
  ['CORPORATE_AR', null],
  ['GUEST_CREDIT', null],
];

function availableMethods(currency: string): string[] {
  const cs = seedContainers();
  return METHOD_KINDS
    .filter(([m, k]) => methodAvailableForCurrency(m, k, cs, currency, 'CB-FD'))
    .map(([m]) => m);
}

test('methods: EGP shows all except GUEST_CREDIT (never offered by this modal)', () => {
  assert.deepEqual(availableMethods('EGP'), ['CASH', 'CARD', 'INSTAPAY', 'VODAFONE', 'FAWRY', 'BANK_TRANSFER', 'CHEQUE', 'CORPORATE_AR']);
});

test('methods: USD shows cash + bank-kind methods + corporate only (no InstaPay/Vodafone/Fawry in USD)', () => {
  assert.deepEqual(availableMethods('USD'), ['CASH', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'CORPORATE_AR']);
});

test('methods: EUR shows cash + corporate only (no EUR bank container)', () => {
  assert.deepEqual(availableMethods('EUR'), ['CASH', 'CORPORATE_AR']);
});

test('methods: SAR shows corporate only (no SAR container at all)', () => {
  assert.deepEqual(availableMethods('SAR'), ['CORPORATE_AR']);
});

/* ------------------------------------------------------------------ */
/* Sort: highest remaining first + KPI scopes + density                */
/* ------------------------------------------------------------------ */

function bk(partial: Partial<FilterBookingLike> & { id: number }): FilterBookingLike {
  return {
    status: 'CONFIRMED',
    stays: [{ status: 'CONFIRMED', check_in_date: '2026-12-06', check_out_date: '2026-12-09' }],
    financials: { balanceDue: 0, pendingApprovalAmount: 0 },
    ...partial,
  } as FilterBookingLike;
}

const TODAY = '2026-12-06';

test('sort due_desc: highest guest remaining first (pending already counts as collected)', () => {
  const list = [
    bk({ id: 1, financials: { balanceDue: 500, pendingApprovalAmount: 0 } }),
    bk({ id: 2, financials: { balanceDue: 2000, pendingApprovalAmount: 0 } }),
    bk({ id: 3, financials: { balanceDue: 0, pendingApprovalAmount: 0 } }),
    // 1500 due but 1000 pending → guest owes 500, ties with id 1; newest first.
    bk({ id: 4, financials: { balanceDue: 1500, pendingApprovalAmount: 1000 } }),
  ];
  assert.deepEqual(sortBookings(list, 'due_desc', TODAY).map((b) => b.id), [2, 4, 1, 3]);
});

test('kpi scopes: arrivals / departures / in-house (today\'s guests)', () => {
  const arr = bk({ id: 1, stays: [{ status: 'CONFIRMED', check_in_date: TODAY, check_out_date: '2026-12-09' }] });
  const dep = bk({ id: 2, stays: [{ status: 'CHECKED_IN', check_in_date: '2026-12-04', check_out_date: TODAY }] });
  const inhouse = bk({ id: 3, stays: [{ status: 'CHECKED_IN', check_in_date: '2026-12-05', check_out_date: '2026-12-08' }] });
  const upcoming = bk({ id: 4, stays: [{ status: 'CONFIRMED', check_in_date: '2026-12-10', check_out_date: '2026-12-12' }] });
  const list = [arr, dep, inhouse, upcoming];
  assert.deepEqual(filterBookingsByKpi(list, 'ARRIVALS', TODAY).map((b) => b.id), [1]);
  assert.deepEqual(filterBookingsByKpi(list, 'DEPARTURES', TODAY).map((b) => b.id), [2]);
  assert.deepEqual(filterBookingsByKpi(list, 'INHOUSE', TODAY).map((b) => b.id), [2, 3]);
  assert.equal(filterBookingsByKpi(list, '', TODAY).length, 4);
});

test('density: columns by width for full / compact / dense cards', () => {
  assert.equal(columnsForWidth(1366), 4);
  assert.equal(columnsForWidth(1366, 260), 5);
  assert.equal(columnsForWidth(1366, 180), 7);
  assert.equal(columnsForWidth(1920), 6);
  assert.equal(columnsForWidth(1920, 260), 7);
  assert.equal(columnsForWidth(1920, 180), 10);
  assert.equal(columnsForWidth(800), 2);
  assert.equal(columnsForWidth(390), 1);
});

test('density: rows from measured height — compact 2 rows, dense 3 rows at 1366 (378px available)', () => {
  assert.equal(rowsForHeight(378, 354), 1); // full card: 1 row (today's auto)
  assert.equal(rowsForHeight(378, 180), 2); // compact card: 2 rows → 5×2 = 10
  assert.equal(rowsForHeight(378, 116), 3); // dense card: 3 rows → 7×3 = 21 ≥ 20
  assert.equal(rowsForHeight(650, 180), 3); // capped at 3
  assert.equal(rowsForHeight(0, 180), 1);
});

test('density: explicitPerPage recognises only 10 / 20', () => {
  assert.equal(explicitPerPage(10), 10);
  assert.equal(explicitPerPage(20), 20);
  assert.equal(explicitPerPage(12), null);
  assert.equal(explicitPerPage('auto'), null);
  assert.equal(explicitPerPage(null), null);
});
