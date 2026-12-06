import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  addDaysISO, weekStartISO, buildWeeklyWeek, stayStateOnDay, computeWeeklyCell,
  applyRoomFilters, countWeekMovements, EMPTY_ROOM_FILTERS,
  type WeeklyStay, type WeeklyRoom, type WeeklyBlock,
} from '../src/lib/weeklyCalendar.ts';

/**
 * Weekly color calendar (program item 9, GAP §9): one cell per room × day,
 * colored by arrival / departure / handover / staying / booked. Pure-logic
 * tests on synthetic data only — no real names or numbers.
 *
 * Fixture week: Saturday 2026-12-05 … Friday 2026-12-11.
 */

const WEEK = buildWeeklyWeek('2026-12-05');

function stay(partial: Partial<WeeklyStay> & { id: number; room_id: number }): WeeklyStay {
  return {
    booking_id: partial.id, booking_number: `BK-TEST-${partial.id}`,
    check_in_date: '2026-12-07', check_out_date: '2026-12-09',
    status: 'CONFIRMED', full_name: 'Test Guest', full_name_ar: 'ضيف اختبار',
    ...partial,
  };
}

test('week starts Saturday and spans exactly 7 days', () => {
  assert.equal(weekStartISO('2026-12-05'), '2026-12-05'); // Saturday stays
  assert.equal(weekStartISO('2026-12-06'), '2026-12-05'); // Sunday → Saturday
  assert.equal(weekStartISO('2026-12-11'), '2026-12-05'); // Friday → Saturday
  assert.equal(weekStartISO('2026-12-12'), '2026-12-12'); // next Saturday
  assert.deepEqual(WEEK, [
    '2026-12-05', '2026-12-06', '2026-12-07', '2026-12-08',
    '2026-12-09', '2026-12-10', '2026-12-11',
  ]);
  assert.equal(addDaysISO('2026-12-05', 7), '2026-12-12');
});

test('confirmed stay: arrival on check-in day, booked nights, departure on check-out day', () => {
  const s = stay({ id: 1, room_id: 101, check_in_date: '2026-12-07', check_out_date: '2026-12-10', status: 'CONFIRMED' });
  const states = WEEK.map((d) => computeWeeklyCell(101, d, [s], []).state);
  assert.deepEqual(states, ['free', 'free', 'arrival', 'booked', 'booked', 'departure', 'free']);
  assert.equal(computeWeeklyCell(101, '2026-12-07', [s], []).stay?.id, 1);
});

test('checked-in stay: arrival, staying nights, departure — on the right days', () => {
  const s = stay({ id: 2, room_id: 102, check_in_date: '2026-12-07', check_out_date: '2026-12-10', status: 'CHECKED_IN' });
  const states = WEEK.map((d) => computeWeeklyCell(102, d, [s], []).state);
  assert.deepEqual(states, ['free', 'free', 'arrival', 'staying', 'staying', 'departure', 'free']);
});

test('checked-out stay: arrival, staying nights, then handover on its checkout day', () => {
  const s = stay({ id: 3, room_id: 103, check_in_date: '2026-12-07', check_out_date: '2026-12-09', status: 'CHECKED_OUT' });
  const states = WEEK.map((d) => computeWeeklyCell(103, d, [s], []).state);
  assert.deepEqual(states, ['free', 'free', 'arrival', 'staying', 'handover', 'free', 'free']);
  assert.equal(stayStateOnDay(s, '2026-12-08'), 'staying');
});

test('turnover day: one leaves and another arrives → turnover cell with both stays', () => {
  const leaving = stay({ id: 4, room_id: 104, check_in_date: '2026-12-06', check_out_date: '2026-12-08', status: 'CHECKED_IN' });
  const arriving = stay({ id: 5, room_id: 104, check_in_date: '2026-12-08', check_out_date: '2026-12-11', status: 'CONFIRMED' });
  const cell = computeWeeklyCell(104, '2026-12-08', [leaving, arriving], []);
  assert.equal(cell.state, 'turnover');
  assert.equal(cell.stay?.id, 5); // arrival stay is the primary
  assert.equal(cell.secondStay?.id, 4); // departing stay kept for the split cell
  assert.equal(computeWeeklyCell(104, '2026-12-07', [leaving, arriving], []).state, 'staying');
  assert.equal(computeWeeklyCell(104, '2026-12-09', [leaving, arriving], []).state, 'booked');
});

test('half-day: extra blocked night shows as staying/booked, arrival stays on the real check-in day', () => {
  const before = stay({
    id: 6, room_id: 105, check_in_date: '2026-12-07', check_out_date: '2026-12-09',
    status: 'CHECKED_IN', half_day_before: 1,
  });
  assert.equal(computeWeeklyCell(105, '2026-12-06', [before], []).state, 'staying');
  assert.equal(computeWeeklyCell(105, '2026-12-07', [before], []).state, 'arrival');
  const after = stay({
    id: 7, room_id: 106, check_in_date: '2026-12-07', check_out_date: '2026-12-09',
    status: 'CONFIRMED', half_day_after: 1,
    effectiveCheckInDate: '2026-12-07', effectiveCheckOutDate: '2026-12-10',
  });
  assert.equal(computeWeeklyCell(106, '2026-12-09', [after], []).state, 'departure');
  assert.equal(computeWeeklyCell(106, '2026-12-08', [after], []).state, 'booked');
});

test('cancelled and no-show stays never color a cell', () => {
  const cancelled = stay({ id: 8, room_id: 107, status: 'CANCELLED' });
  const noShow = stay({ id: 9, room_id: 107, status: 'NO_SHOW' });
  for (const d of WEEK) {
    assert.equal(computeWeeklyCell(107, d, [cancelled, noShow], []).state, 'free');
  }
});

test('channel block colors a free day; a Kelany stay wins over a block', () => {
  const block: WeeklyBlock = { id: 1, room_id: 108, start_date: '2026-12-07', end_date: '2026-12-09', channel_name_ar: 'قناة اختبار', status: 'ACTIVE' };
  assert.equal(computeWeeklyCell(108, '2026-12-07', [], [block]).state, 'blocked');
  assert.equal(computeWeeklyCell(108, '2026-12-08', [], [block]).state, 'blocked');
  assert.equal(computeWeeklyCell(108, '2026-12-09', [], [block]).state, 'free'); // end is exclusive
  const s = stay({ id: 10, room_id: 108, check_in_date: '2026-12-07', check_out_date: '2026-12-09', status: 'CHECKED_IN' });
  assert.equal(computeWeeklyCell(108, '2026-12-07', [s], [block]).state, 'arrival');
});

test('day-header movement counts: arrivals and departures on their exact days', () => {
  const stays = [
    stay({ id: 11, room_id: 101, check_in_date: '2026-12-07', check_out_date: '2026-12-09', status: 'CONFIRMED' }),
    stay({ id: 12, room_id: 102, check_in_date: '2026-12-09', check_out_date: '2026-12-11', status: 'CHECKED_IN' }),
    stay({ id: 13, room_id: 103, check_in_date: '2026-12-07', check_out_date: '2026-12-08', status: 'CANCELLED' }),
  ];
  const counts = countWeekMovements(WEEK, stays);
  assert.deepEqual(counts['2026-12-07'], { arrivals: 1, departures: 0 });
  assert.deepEqual(counts['2026-12-09'], { arrivals: 1, departures: 1 });
  assert.deepEqual(counts['2026-12-11'], { arrivals: 0, departures: 1 });
  assert.deepEqual(counts['2026-12-05'], { arrivals: 0, departures: 0 });
});

const ROOMS: WeeklyRoom[] = [
  { id: 1, room_number: '101', status: 'OCCUPIED', building_name_ar: 'المبنى أ', floor_name_ar: 'الأول', room_type_name_ar: 'قياسية' },
  { id: 2, room_number: '102', status: 'AVAILABLE', building_name_ar: 'المبنى أ', floor_name_ar: 'الأول', room_type_name_ar: 'ديلوكس' },
  { id: 3, room_number: '201', status: 'DIRTY', building_name_ar: 'المبنى ب', floor_name_ar: 'الثاني', room_type_name_ar: 'قياسية' },
  { id: 4, room_number: '202', status: 'AVAILABLE', building_name_ar: 'المبنى ب', floor_name_ar: 'الثاني', room_type_name_ar: 'ديلوكس' },
];

test('filters actually filter: building, floor, type, status, search — and combine', () => {
  assert.deepEqual(applyRoomFilters(ROOMS, EMPTY_ROOM_FILTERS).map((r) => r.id), [1, 2, 3, 4]);
  assert.deepEqual(applyRoomFilters(ROOMS, { ...EMPTY_ROOM_FILTERS, building: 'المبنى أ' }).map((r) => r.id), [1, 2]);
  assert.deepEqual(applyRoomFilters(ROOMS, { ...EMPTY_ROOM_FILTERS, floor: 'الثاني' }).map((r) => r.id), [3, 4]);
  assert.deepEqual(applyRoomFilters(ROOMS, { ...EMPTY_ROOM_FILTERS, type: 'ديلوكس' }).map((r) => r.id), [2, 4]);
  assert.deepEqual(applyRoomFilters(ROOMS, { ...EMPTY_ROOM_FILTERS, status: 'AVAILABLE' }).map((r) => r.id), [2, 4]);
  assert.deepEqual(applyRoomFilters(ROOMS, { ...EMPTY_ROOM_FILTERS, search: '20' }).map((r) => r.id), [3, 4]);
  assert.deepEqual(applyRoomFilters(ROOMS, { ...EMPTY_ROOM_FILTERS, search: 'قياسية' }).map((r) => r.id), [1, 3]);
  assert.deepEqual(
    applyRoomFilters(ROOMS, { ...EMPTY_ROOM_FILTERS, building: 'المبنى ب', status: 'AVAILABLE' }).map((r) => r.id),
    [4],
  );
  assert.deepEqual(applyRoomFilters(ROOMS, { ...EMPTY_ROOM_FILTERS, building: 'غير موجود' }), []);
});

test('no regression: the existing Gantt calendar view is untouched in CalendarPage', () => {
  const src = fs.readFileSync(new URL('../src/pages/CalendarPage.tsx', import.meta.url), 'utf8');
  // Existing views + drag/swap flows still present.
  for (const needle of [
    "'week' | 'twoweeks' | 'month'",
    'onDragMouseDown', 'handleRoomSwap', 'getStayGeometry', 'setViewMode',
    'channelBlocks', 'SUITE_HEADER_HEIGHT',
  ]) {
    assert.ok(src.includes(needle), `CalendarPage lost: ${needle}`);
  }
  // The new weekly view is wired in as an ADDITIONAL view, not a replacement.
  for (const needle of [
    'colorweek', 'أسبوعي ملون', 'weekAnchor', 'computeWeeklyCell',
    'WEEKLY_STATE_META', 'applyRoomFilters', 'filterFloor',
  ]) {
    assert.ok(src.includes(needle), `CalendarPage missing weekly-view wiring: ${needle}`);
  }
});
