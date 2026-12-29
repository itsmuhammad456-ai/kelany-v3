import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  fmtTime, cairoWallTimeToIso, fmtHrMoney, attStatusLabel, shiftLabel,
  methodLabel, MATRIX_CELL_LETTER_AR, MATRIX_CELL_AR
} from '../src/lib/hr.ts';
import {
  resolveTodayStatus, openSessionState, isNotStartedYet
} from '../server/services/attendanceService.ts';
import { cairoWallTimeToUtc, parseCairoTimestamp } from '../server/services/hrService.ts';
// @ts-expect-error plain .mjs tool, no types
import { arabicErrorMessage } from '../tools/hikvision-sync/sync.mjs';

const tpl = (start: string, end: string, extra: Record<string, unknown> = {}) => ({
  code: 'X', labelAr: '', start, end, secondStart: '', secondEnd: '',
  graceMinutes: 15, flexible: false, ...extra
}) as never;

test('fmtTime shows Cairo wall time, not raw UTC (winter +2, summer +3)', () => {
  assert.equal(fmtTime('2026-12-22T06:00:00.000Z'), '08:00');
  assert.equal(fmtTime('2026-07-15T05:00:00.000Z'), '08:00');
  assert.equal(fmtTime('2026-12-22 08:00:00'), '08:00'); // naive = legacy Cairo wall
  assert.equal(fmtTime('08:05'), '08:05');
  assert.equal(fmtTime(null), '—');
});

test('correction wall time converts with the Cairo offset of that date', () => {
  assert.equal(cairoWallTimeToIso('2026-12-22', '08:00'), '2026-12-22T06:00:00.000Z');
  assert.equal(cairoWallTimeToIso('2026-07-15', '08:00'), '2026-07-15T05:00:00.000Z');
  assert.equal(cairoWallTimeToUtc('2026-12-22', '16:00').toISOString(), '2026-12-22T14:00:00.000Z');
  assert.equal(parseCairoTimestamp('2026-12-22T08:00:00').toISOString(), '2026-12-22T06:00:00.000Z');
  assert.equal(parseCairoTimestamp('2026-12-22T06:00:00.000Z').toISOString(), '2026-12-22T06:00:00.000Z');
});

test('evening/night/flexible staff are «لسه ما بدأش» before shift start, not absent', () => {
  const evening = tpl('16:00', '00:00');
  assert.equal(isNotStartedYet(evening, 10 * 60), true);
  assert.equal(isNotStartedYet(evening, 16 * 60 + 10), true); // inside grace
  assert.equal(isNotStartedYet(evening, 16 * 60 + 16), false);
  const r = resolveTodayStatus({ dayStatus: 'ABSENT', checkInAt: null, checkOutAt: null, tpl: evening, nowMinutes: 600 });
  assert.equal(r.status, 'NOT_STARTED');
  const flex = tpl('', '', { flexible: true });
  assert.equal(resolveTodayStatus({ dayStatus: 'ABSENT', checkInAt: null, checkOutAt: null, tpl: flex, nowMinutes: 1200 }).status, 'NOT_STARTED');
  const morning = tpl('08:00', '16:00');
  assert.equal(resolveTodayStatus({ dayStatus: 'ABSENT', checkInAt: null, checkOutAt: null, tpl: morning, nowMinutes: 600 }).status, 'ABSENT');
});

test('weekly rest is its own status, never absence', () => {
  const r = resolveTodayStatus({ dayStatus: 'REST', checkInAt: null, checkOutAt: null, tpl: tpl('08:00', '16:00'), nowMinutes: 600 });
  assert.equal(r.status, 'REST');
  assert.equal(attStatusLabel('REST'), 'راحة أسبوعية');
  assert.equal(MATRIX_CELL_AR.R, 'راحة أسبوعية');
  assert.equal(MATRIX_CELL_LETTER_AR.R, 'ر');
});

test('missing-exit only after shift end + buffer; inside-now before that', () => {
  const morning = tpl('08:00', '16:00');
  assert.deepEqual(openSessionState(morning, 12 * 60), { insideNow: true, missingCheckout: false });
  assert.deepEqual(openSessionState(morning, 16 * 60 + 30), { insideNow: true, missingCheckout: false });
  assert.deepEqual(openSessionState(morning, 17 * 60 + 1), { insideNow: false, missingCheckout: true });
  // Evening shift crossing midnight: 23:00 is still inside.
  assert.deepEqual(openSessionState(tpl('16:00', '00:00'), 23 * 60), { insideNow: true, missingCheckout: false });
  // Late + no exit: both stay visible.
  const r = resolveTodayStatus({
    dayStatus: 'LATE', checkInAt: '2026-12-22T06:30:00Z', checkOutAt: null,
    tpl: morning, nowMinutes: 18 * 60
  });
  assert.equal(r.status, 'LATE');
  assert.equal(r.missingCheckout, true);
});

test('Arabic labels never fall back to a raw enum; EGP reads ج.م', () => {
  assert.equal(attStatusLabel('NOT_STARTED'), 'لسه ما بدأش');
  assert.equal(attStatusLabel('WHATEVER'), 'حالة أخرى');
  assert.equal(shiftLabel('EVENING'), 'مسائي');
  assert.equal(shiftLabel('WHATEVER'), 'وردية أخرى');
  assert.equal(methodLabel('FINGERPRINT'), 'جهاز البصمة');
  assert.equal(methodLabel('WHATEVER'), 'طريقة تسجيل أخرى');
  assert.equal(fmtHrMoney(1500, 'EGP'), '1,500.00 ج.م');
  assert.equal(fmtHrMoney(1500, 'USD'), '1,500.00 USD');
  assert.deepEqual(
    ['P', 'L', 'A', 'V', 'U'].map((c) => MATRIX_CELL_LETTER_AR[c as keyof typeof MATRIX_CELL_LETTER_AR]),
    ['ح', 'م', 'غ', 'إ', 'ب']
  );
});

test('sync agent translates common network errors to Arabic', () => {
  const refused = Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  assert.match(arabicErrorMessage(refused), /الاتصال اترفض/);
  assert.match(arabicErrorMessage(new Error('fetch failed')), /فشل الاتصال/);
  const timeout = new Error('The operation was aborted due to timeout');
  timeout.name = 'TimeoutError';
  assert.match(arabicErrorMessage(timeout), /انتهت مهلة الاتصال/);
  assert.doesNotMatch(arabicErrorMessage(new Error('something odd')), /something odd/);
});

test('Arabic tray parses structurally: one param block, Arabic task name', () => {
  const ps1 = fs.readFileSync(new URL('../tools/hikvision-sync/setup.ps1', import.meta.url), 'utf8');
  const tray = fs.readFileSync(new URL('../tools/hikvision-sync/tray.ps1', import.meta.url), 'utf8');
  assert.equal((ps1.match(/param\(\[switch\]\$Reconfigure\)/g) || []).length, 1);
  assert.match(tray, /\$TaskName = 'مزامنة بصمة كيلاني'/);
  assert.match(tray, /RightToLeft/);
});
