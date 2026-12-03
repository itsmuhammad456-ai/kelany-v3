import test from 'node:test';
import assert from 'node:assert/strict';
import { addDaysISO, diffDaysISO } from '../src/lib/dates.ts';

/**
 * Regression: the booking wizard froze the moment a room was picked on
 * the user's machine (Africa/Cairo, UTC+2). Root cause: the wizard's
 * day step parsed local midnight (`T00:00:00`) then read back UTC, so
 * +1 day returned the SAME date and the day-by-day while loop never
 * advanced. Run this file with TZ=Africa/Cairo to exercise the user's
 * timezone: TZ=Africa/Cairo node --test tests/booking_wizard_dates.test.ts
 */
test('addDaysISO advances one UTC day per step (Cairo TZ)', () => {
  assert.equal(addDaysISO('2026-12-04', 1), '2026-12-05');
  assert.equal(addDaysISO('2026-12-04', 2), '2026-12-06');
  assert.equal(addDaysISO('2026-12-04', -1), '2026-12-03');
  assert.equal(addDaysISO('2026-12-31', 1), '2027-01-01');
  assert.equal(addDaysISO('2026-02-28', 1), '2026-03-01');
  assert.equal(addDaysISO('2026-12-04', 0), '2026-12-04');
});

test('day-by-day loop terminates with one row per night', () => {
  // Exact loop shape from the wizard's allDayDates computation.
  const minIn = '2026-12-03';
  const maxOut = '2026-12-06';
  const rows: string[] = [];
  let d = minIn;
  while (d < maxOut && rows.length < 366) { rows.push(d); d = addDaysISO(d, 1); }
  assert.deepEqual(rows, ['2026-12-03', '2026-12-04', '2026-12-05']);
});

test('diffDaysISO counts nights across month boundaries', () => {
  assert.equal(diffDaysISO('2026-12-03', '2026-12-04'), 1);
  assert.equal(diffDaysISO('2026-12-03', '2026-12-06'), 3);
  assert.equal(diffDaysISO('2026-12-31', '2027-01-02'), 2);
});
