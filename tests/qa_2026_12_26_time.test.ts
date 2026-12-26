import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import {
  cairoDayWindowUtc, cairoToday, cairoWallTimeToUtc, parseCairoTimestamp, salaryOnDate
} from '../server/services/hrService.ts';
import { validateDateRange } from '../server/services/reservationService.ts';
import { nightAuditReview } from '../server/services/nightAuditService.ts';
import { assertDayOpen } from '../server/services/dayLockService.ts';
import { computeMonthAttendance, syncAttendanceLogs } from '../server/services/attendanceService.ts';
import { advanceEligibility } from '../server/services/advanceService.ts';
import { executeLeaveApproval } from '../server/services/leaveService.ts';
import { parseOwnerPeriod, previousOwnerPeriod } from '../server/services/ownerReportService.ts';
import { getReportsData } from '../server/services/reportsService.ts';
import { createDevice } from '../server/services/deviceAttendanceService.ts';

/**
 * QA 2026-12-26 — time boundaries + anomalous punches (adversarial).
 * Cairo (Africa/Cairo) is the reference clock; night shift crosses
 * midnight; Friday weekly rest; late grace 15m then per-minute;
 * absence = base/30. Synthetic marked data only, local SQLite.
 *
 * Defects locked in here (all reproduced numerically before fixing):
 *  - night audit + reports filtered date(created_at) = the UTC day:
 *    Dec 31 close collected 555 instead of Cairo-truth 444, Jan 1
 *    collected 0 instead of 222 (00:00-02:00 Cairo money shifted).
 *  - hired Dec 28 working Dec 28-31 read absent 23 + paid rest 4
 *    (net 700 for 4 days at 3000/30); now NOT_EMPLOYED outside the
 *    employment window and payroll prorates employedDays/30 -> 400.
 *  - salaryOnDate before the hire row fell back to the CURRENT
 *    salary: a December run paid a January raise (4000 not 3000).
 *  - device punch 2026-04-31 rolled over to May 1 attendance; a
 *    naive 08:00 punch was read in server time (10:00 Cairo).
 *  - Egypt spring-forward wall times (Apr 24 00:30) converted to
 *    23:30 the PREVIOUS day; now snap forward to 01:30 same day.
 *  - EVENING punch-in Jan 1 00:10 Cairo (belongs Dec 31) synced only
 *    January logs: Dec 31 stayed ABSENT in attendance_logs.
 *  - leave spanning 3 months checked/synced only the end months:
 *    approval rewrote a CLOSED middle month.
 *  - terminated Jan 1 00:30 Cairo dropped from the January payroll
 *    run (UTC timestamp string compare against month start).
 */

const AR = /[\u0600-\u06FF]/;
// Cairo wall time (winter, UTC+2) -> ISO instant, for Dec/Jan dates.
const at = (date: string, hh: number, mm = 0) =>
  new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), hh - 2, mm)).toISOString();

test('qa26 time pure: DST, strict timestamps, hostile dates, Cairo window', () => {
  // Egypt DST: spring forward last Fri of April 00:00 -> 01:00,
  // fall back last Thu of October 24:00 -> 23:00.
  assert.equal(cairoWallTimeToUtc('2026-04-24', '00:30').toISOString(), '2026-04-23T22:30:00.000Z', 'gap 00:30 snaps to 01:30 Cairo same day');
  assert.equal(cairoWallTimeToUtc('2026-04-24', '00:00').toISOString(), '2026-04-23T22:00:00.000Z', 'gap 00:00 = 01:00 Cairo');
  assert.equal(cairoWallTimeToUtc('2026-04-23', '23:30').toISOString(), '2026-04-23T21:30:00.000Z', 'before gap +2');
  assert.equal(cairoWallTimeToUtc('2026-07-01', '08:00').toISOString(), '2026-07-01T05:00:00.000Z', 'summer +3');
  assert.equal(cairoWallTimeToUtc('2026-10-29', '23:30').toISOString(), '2026-10-29T21:30:00.000Z', 'ambiguous fall-back = second occurrence (+2)');
  assert.equal(cairoWallTimeToUtc('2026-12-31', '08:00').toISOString(), '2026-12-31T06:00:00.000Z', 'winter +2');

  // Impossible days never roll into another day.
  for (const bad of ['2027-02-29T08:00', '2027-02-29T08:00:00Z', '2026-04-31T06:00:00Z', '2026-12-26T25:00:00Z', '2026-13-01T08:00', 'garbage', '2026-12-26']) {
    assert.ok(Number.isNaN(parseCairoTimestamp(bad).getTime()), `${bad} invalid`);
  }
  assert.equal(parseCairoTimestamp('2028-02-29T08:00').toISOString(), '2028-02-29T06:00:00.000Z', 'leap day naive = Cairo wall');
  assert.equal(parseCairoTimestamp('2026-12-31T23:30:00+02:00').toISOString(), '2026-12-31T21:30:00.000Z');
  assert.equal(parseCairoTimestamp('2027-01-01T00:30:00').toISOString(), '2026-12-31T22:30:00.000Z', 'naive Jan 1 00:30 Cairo');

  // Booking date ranges: year crossing, leap, max stay.
  assert.equal(validateDateRange('2026-12-31', '2027-01-02'), 2, 'Dec 31 -> Jan 2 = 2 nights');
  assert.equal(validateDateRange('2028-02-28', '2028-03-01'), 2, 'leap Feb');
  assert.throws(() => validateDateRange('2027-02-28', '2027-02-29'), AR);
  assert.throws(() => validateDateRange('2026-04-30', '2026-04-31'), AR);
  assert.throws(() => validateDateRange('2026-01-01', '2028-01-02'), AR, '731 nights refused');
  assert.equal(validateDateRange('2026-01-01', '2028-01-01'), 730, '730 nights allowed');

  const win = cairoDayWindowUtc('2025-12-31', '2025-12-31');
  assert.deepEqual(win, { startSql: '2025-12-30 22:00:00', endSql: '2025-12-31 22:00:00' }, 'Cairo Dec 31 window in UTC text');

  // Owner period across the year seam + hostile custom dates.
  const jan = parseOwnerPeriod({ kind: 'month', month: '2026-01' });
  assert.equal(previousOwnerPeriod(jan).startDate, '2025-12-01');
  assert.equal(previousOwnerPeriod(jan).endDate, '2025-12-31');
  assert.throws(() => parseOwnerPeriod({ kind: 'custom', start: '2027-02-29', end: '2027-03-01' }), AR);
  assert.throws(() => parseOwnerPeriod({ kind: 'custom', start: '2026-04-01', end: '2026-04-31' }), AR);
});

test('qa26 time boundaries: night audit, booking, punches, payroll, leave', async () => {
  const dbPath = path.resolve(`./data/kelany-qa26time-${Date.now()}.db`);
  const server = http.createServer(createApp({ dbPath, seed: true }));
  setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const api = async (p: string, o: any = {}) => {
    const headers: Record<string, string> = { ...(o.headers || {}) };
    if (o.token) headers.Authorization = `Bearer ${o.token}`;
    let body: string | undefined;
    if (o.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.body); }
    const res = await fetch(base + p, { method: o.method || 'GET', headers, body });
    const t = await res.text(); let json: any = {}; try { json = JSON.parse(t); } catch { json = { raw: t }; }
    return { status: res.status, json };
  };
  try {
    const login = async (u: string) => {
      const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
      assert.equal(r.status, 200, `login ${u}`);
      return String(r.json.token);
    };
    const mgr = await login('manager');
    const hr = await login('hr');
    const db: any = getDb();
    const pid = db.prepare('SELECT id FROM properties LIMIT 1').get().id;
    const mkEmp = async (code: string, extra: any = {}) => {
      const r = await api('/api/hr/employees', {
        method: 'POST', token: mgr,
        body: { employeeCode: code, fullName: `تجريبي ${code}`, baseSalary: 3000, hireDate: '2025-01-01', ...extra }
      });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return Number(r.json.id);
    };
    const plant = (id: number, dates: string[], inH = 8, outH = 16) => {
      const ins = db.prepare(`INSERT INTO attendance_events (property_id,employee_id,event_at,event_date,event_type,method,source) VALUES (?,?,?,?,?,'FINGERPRINT','hikvision')`);
      for (const d of dates) { ins.run(pid, id, at(d, inH), d, 'IN'); ins.run(pid, id, at(d, outH), d, 'OUT'); }
    };

    // ===== 1. Night audit + reports: Cairo day, not UTC day =====
    const mkPay = (num: string, amount: number, createdAt: string) => db.prepare(
      `INSERT INTO payments (property_id, payment_number, direction, amount, currency, payment_method, status, created_at, cash_box_id, recorded_by)
       VALUES (?,?, 'INBOUND', ?, 'EGP', 'CASH', 'APPROVED', ?, (SELECT id FROM cash_boxes LIMIT 1), (SELECT id FROM users LIMIT 1))`
    ).run(pid, num, amount, createdAt);
    mkPay('QA26-A', 111, '2025-12-30 22:30:00'); // Cairo Dec 31 00:30
    mkPay('QA26-B', 222, '2025-12-31 22:30:00'); // Cairo Jan 1 00:30
    mkPay('QA26-C', 333, '2025-12-31 10:00:00'); // Cairo Dec 31 12:00
    const rev31 = await nightAuditReview(db, pid, '2025-12-31');
    const rev01 = await nightAuditReview(db, pid, '2026-01-01');
    assert.deepEqual(rev31.collected.inboundByCurrency, [{ currency: 'EGP', amount: 444 }], 'Dec 31 Cairo collected 111+333');
    assert.deepEqual(rev01.collected.inboundByCurrency, [{ currency: 'EGP', amount: 222 }], 'Jan 1 Cairo collected 222');
    const repDec = await getReportsData(db, pid, { preset: 'custom', startDate: '2025-12-01', endDate: '2025-12-31', days: 31 });
    const decCash = repDec.payments.byMethod.find((x: any) => x.paymentMethod === 'CASH' && x.direction === 'INBOUND');
    assert.equal(decCash?.total, 444, 'December report payments = Cairo December');
    const repJan = await getReportsData(db, pid, { preset: 'custom', startDate: '2026-01-01', endDate: '2026-01-31', days: 31 });
    const janCash = repJan.payments.byMethod.find((x: any) => x.paymentMethod === 'CASH' && x.direction === 'INBOUND');
    assert.equal(janCash?.total, 222, 'January report payments = Cairo January');

    // ===== 2. Late night-audit closes: order, covered day, reopen order =====
    const CONFIRM = { cashCounted: true, arrivalsReviewed: true, duesReviewed: true };
    for (const d of ['2025-12-29', '2025-12-30', '2025-12-31']) {
      const r = await api('/api/night-audit/close', { method: 'POST', token: mgr, body: { date: d, confirmations: CONFIRM, overrideReason: 'إقفال متأخر للاختبار التعجيزي' } });
      assert.equal(r.status, 200, `close ${d}: ${JSON.stringify(r.json)}`);
    }
    let r = await api('/api/night-audit/close', { method: 'POST', token: mgr, body: { date: '2025-12-28', confirmations: CONFIRM, overrideReason: 'ترتيب خاطئ للاختبار' } });
    assert.equal(r.status, 409, 'closing a day covered by a later close refused');
    assert.match(r.json.message, AR);
    r = await api('/api/night-audit/close', { method: 'POST', token: mgr, body: { date: '2025-12-31', confirmations: CONFIRM, overrideReason: 'إقفال مكرر للاختبار' } });
    assert.equal(r.status, 409, 'repeated close refused');
    await assert.rejects(() => assertDayOpen(db, pid, '2025-12-31'), /مقفول/, 'operation dated a closed day refused');
    await assertDayOpen(db, pid, '2026-01-01'); // Jan 1 still open
    r = await api('/api/night-audit/reopen', { method: 'POST', token: mgr, body: { date: '2025-12-30', reason: 'إعادة فتح بترتيب خاطئ للاختبار' } });
    assert.equal(r.status, 409, 'reopen must go latest-first');
    assert.match(r.json.message, AR);
    const snap = db.prepare("SELECT collected_total FROM night_audits WHERE property_id=? AND audit_date='2025-12-31'").get(pid);
    assert.equal(snap.collected_total, 444, 'frozen Dec 31 snapshot = Cairo collected');

    // ===== 3. Booking across the year + seasonal seam + hostile dates =====
    r = await api('/api/settings/seasonal-rates', {
      method: 'POST', token: mgr,
      body: { nameAr: 'ذروة رأس السنة تجريبي', startDate: '2027-01-01', endDate: '2027-01-01', adjustmentType: 'PERCENT', adjustmentValue: 50 }
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const room102 = db.prepare("SELECT id FROM rooms WHERE room_number='102'").get().id;
    r = await api('/api/reservations/calculate', {
      method: 'POST', token: mgr,
      body: { roomId: room102, checkInDate: '2026-12-31', checkOutDate: '2027-01-02', currency: 'EGP' }
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.nights, 2);
    assert.deepEqual(r.json.seasonal.nights.map((n: any) => n.date), ['2026-12-31', '2027-01-01']);
    assert.equal(r.json.seasonal.nights[1].rate, Math.round(r.json.seasonal.nights[0].rate * 1.5 * 100) / 100, 'Jan 1 night +50%');
    assert.equal(r.json.subtotalRoom, Math.round((r.json.seasonal.nights[0].rate + r.json.seasonal.nights[1].rate) * 100) / 100);
    for (const [ci, co] of [['2027-02-27', '2027-02-29'], ['2026-04-29', '2026-04-31']]) {
      r = await api('/api/reservations/bookings', {
        method: 'POST', token: mgr,
        body: { primaryGuestId: 1, currency: 'EGP', stays: [{ roomId: room102, checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] }] }
      });
      assert.equal(r.status, 400, `${ci}->${co} refused`);
      assert.match(r.json.message, AR);
    }

    // ===== 4. Device agent after a long outage =====
    const dev = await api('/api/hr/attendance-devices', { method: 'POST', token: mgr, body: { name: 'جهاز اختبار الزمن' } });
    const devToken = String(dev.json.token);
    const punch = (events: any[], token = devToken) => api('/api/devices/attendance/events', { method: 'POST', token, body: { events } });
    const P = (personId: string, ts: string, result = 'success') => ({ personId, timestamp: ts, authType: 'fingerprint', result });
    const eventsOf = (id: number) => db.prepare('SELECT event_at,event_date,event_type FROM attendance_events WHERE employee_id=? ORDER BY event_at,id').all(id);

    const backlogEmp = await mkEmp('QA26-BACKLOG', { devicePersonId: '9201' });
    const backlog: any[] = [];
    for (let d = 20; d <= 25; d++) {
      backlog.push(P('9201', at(`2025-12-${d}`, 8)), P('9201', at(`2025-12-${d}`, 16)));
    }
    const shuffled = [...backlog].reverse();
    r = await punch(shuffled);
    assert.deepEqual([r.json.inserted, r.json.duplicates], [12, 0], '6-day backlog in one shuffled batch');
    r = await punch(shuffled);
    assert.deepEqual([r.json.inserted, r.json.duplicates], [0, 12], 'same batch resent = all duplicates');
    assert.equal(eventsOf(backlogEmp).length, 12);
    // Out-of-order across batches: OUT first, IN later.
    r = await punch([P('9201', at('2025-12-26', 16))]);
    assert.equal(r.json.inserted, 1);
    r = await punch([P('9201', at('2025-12-26', 8))]);
    assert.equal(r.json.inserted, 1);
    assert.deepEqual(eventsOf(backlogEmp).slice(-2).map((e: any) => e.event_type), ['IN', 'OUT'], 'late IN reclassifies stored OUT');

    // Duplicate window: exactly 15:00 = double-tap; 15:01 flips.
    const dupEmp = await mkEmp('QA26-DUPWIN', { devicePersonId: '9202' });
    await punch([P('9202', at('2025-12-20', 8, 0))]);
    r = await punch([P('9202', at('2025-12-20', 8, 15))]);
    assert.equal(r.json.duplicates, 1, 'exactly +15:00 is a double-tap');
    r = await punch([P('9202', at('2025-12-20', 8, 16))]);
    assert.equal(r.json.inserted, 1, '+16:00 is a real second punch (OUT)');
    assert.deepEqual(eventsOf(dupEmp).map((e: any) => e.event_type), ['IN', 'OUT']);

    // Hostile / skewed clocks and unknown people.
    r = await punch([
      P('9202', '2026-04-31T06:00:00Z'),                       // impossible day
      P('9202', '2027-02-29T06:00:00Z'),                       // non-leap Feb 29
      P('9202', new Date(Date.now() + 3 * 3600e3).toISOString()), // device clock +3h (future)
      P('9202', '1970-01-01T00:00:00.000Z'),                   // epoch clock
      P('9299', at('2025-12-20', 8))                           // unknown person
    ]);
    assert.deepEqual([r.json.inserted, r.json.failed, r.json.unmapped], [0, 2, 3], `hostile batch: ${JSON.stringify(r.json)}`);
    assert.equal(eventsOf(dupEmp).length, 2, 'no attendance from hostile punches');
    // Naive timestamp = Cairo wall time, not server time.
    r = await punch([P('9202', '2025-12-21T08:00:00')]);
    assert.equal(r.json.inserted, 1);
    assert.equal(eventsOf(dupEmp).at(-1).event_at, '2025-12-21T06:00:00.000Z', 'naive 08:00 stored as 06:00Z');
    // Wrong secret / another property's secret.
    r = await punch([P('9202', at('2025-12-22', 8))], 'kdev_wrong-secret');
    assert.equal(r.status, 401, 'wrong device secret refused');
    const otherProp = db.prepare("INSERT INTO properties (code, name_ar, name_en, timezone) VALUES ('QA26-OTHER', 'فندق تجريبي آخر', 'Other test hotel', 'Africa/Cairo')").run();
    const otherDev = await createDevice(db, Number(otherProp.lastInsertRowid), { name: 'جهاز فندق آخر' }, { id: 1, username: 'manager' } as any);
    const beforeCount = eventsOf(dupEmp).length;
    r = await punch([P('9202', at('2025-12-22', 8))], otherDev.token);
    assert.equal(r.json.unmapped, 1, 'other property device cannot punch this property employee');
    assert.equal(eventsOf(dupEmp).length, beforeCount);

    // Evening shift across month/year: Jan 1 00:10 Cairo belongs Dec 31,
    // and BOTH months' derived logs must reflect it.
    const eveEmp = await mkEmp('QA26-EVE', { devicePersonId: '9203', shiftName: 'EVENING' });
    await syncAttendanceLogs(db, pid, eveEmp, '2025-12');
    assert.equal(db.prepare('SELECT status FROM attendance_logs WHERE employee_id=? AND work_date=?').get(eveEmp, '2025-12-31').status, 'ABSENT');
    r = await punch([P('9203', '2025-12-31T22:10:00.000Z'), P('9203', '2026-01-01T06:00:00.000Z')]);
    assert.equal(r.json.inserted, 2);
    const eveLog = db.prepare('SELECT status, check_in_at, check_out_at FROM attendance_logs WHERE employee_id=? AND work_date=?').get(eveEmp, '2025-12-31');
    assert.ok(eveLog.check_in_at && eveLog.check_out_at, `Dec 31 log synced across the seam: ${JSON.stringify(eveLog)}`);

    // Correction surfaces: impossible date + DST gap wall time.
    r = await api('/api/hr/attendance/correct', {
      method: 'POST', token: mgr,
      body: { employeeId: dupEmp, eventDate: '2027-02-29', eventType: 'IN', eventAt: '2027-02-29T08:00', reason: 'اختبار تاريخ مستحيل' }
    });
    assert.equal(r.status, 400, 'Feb 29 2027 correction refused');
    assert.match(r.json.message, AR);
    r = await api('/api/hr/attendance/correct', {
      method: 'POST', token: mgr,
      body: { employeeId: dupEmp, eventDate: '2026-04-24', eventType: 'IN', eventAt: '2026-04-24T00:30', reason: 'اختبار توقيت صيفي' }
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const dstEv = db.prepare('SELECT event_at, event_date FROM attendance_events WHERE employee_id=? AND event_date=?').get(dupEmp, '2026-04-24');
    assert.equal(dstEv.event_at, '2026-04-23T22:30:00.000Z', 'gap 00:30 -> 01:30 Cairo same day, not yesterday 23:30');

    // ===== 5. Payroll Dec 2025 / Jan 2026 around hire/terminate =====
    const hireLate = await mkEmp('QA26-HIRE28', { hireDate: '2025-12-28' });
    plant(hireLate, ['2025-12-28', '2025-12-29', '2025-12-30', '2025-12-31']);
    // January raise must not rewrite December.
    r = await api(`/api/hr/employees/${hireLate}`, { method: 'PUT', token: mgr, body: { baseSalary: 4000, salaryEffectiveFrom: '2026-01-15' } });
    assert.equal(r.status, 200);
    assert.equal((await salaryOnDate(db, pid, hireLate, '2025-12-01')).baseSalary, 3000, 'Dec salary snapshot = hire salary');
    const attHire = await computeMonthAttendance(db, pid, hireLate, '2025-12');
    assert.deepEqual([attHire.absentDays, attHire.restDays, attHire.employedDays, attHire.workedDays], [0, 0, 4, 4], 'pre-hire days are not absent/rest');

    const hireAbsent = await mkEmp('QA26-HIRE25', { hireDate: '2025-12-25' });
    // Employed Dec 25-31 (7d), Fri 26 rest, worked 25/27/28/31, absent 29/30.
    plant(hireAbsent, ['2025-12-25', '2025-12-27', '2025-12-28', '2025-12-31']);

    const termMid = await mkEmp('QA26-TERM10');
    plant(termMid, ['2025-12-01', '2025-12-02', '2025-12-03', '2025-12-04', '2025-12-06', '2025-12-07', '2025-12-08', '2025-12-09', '2025-12-10']);
    db.prepare("UPDATE employees SET employment_status='TERMINATED', is_active=false, terminated_at='2025-12-10 10:00:00' WHERE id=?").run(termMid);

    const termJan1 = await mkEmp('QA26-TERMJAN1');
    plant(termJan1, ['2026-01-01']);
    db.prepare("UPDATE employees SET employment_status='TERMINATED', is_active=false, terminated_at='2025-12-31 22:30:00' WHERE id=?").run(termJan1);

    r = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: '2025-12' } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    let det = await api(`/api/hr/payroll/runs/${r.json.run.id}`, { token: mgr });
    const lineOf = (id: number) => det.json.lines.find((l: any) => l.employee_id === id);
    assert.deepEqual(
      [lineOf(hireLate).base_salary, lineOf(hireLate).absent_days, lineOf(hireLate).net_salary],
      [400, 0, 400], 'hired Dec 28, worked 4d: 4 x 3000/30 = 400');
    assert.deepEqual(
      [lineOf(hireAbsent).base_salary, lineOf(hireAbsent).absent_days, lineOf(hireAbsent).absence_deduction, lineOf(hireAbsent).net_salary],
      [700, 2, 200, 500], 'hired Dec 25: base 7d=700, absent 2x100, net 500');
    assert.deepEqual(
      [lineOf(termMid).base_salary, lineOf(termMid).absent_days, lineOf(termMid).net_salary],
      [1000, 0, 1000], 'terminated Dec 10: employed 10d = 1000, post-termination Fridays not paid');

    r = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: '2026-01' } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    det = await api(`/api/hr/payroll/runs/${r.json.run.id}`, { token: mgr });
    assert.ok(lineOf(termJan1), 'terminated Jan 1 00:30 Cairo keeps January line');
    assert.deepEqual(
      [lineOf(termJan1).base_salary, lineOf(termJan1).absent_days, lineOf(termJan1).net_salary],
      [100, 0, 100], 'one employed January day = 100');

    // February: a full month pays in full (28d, no proration);
    // hired Feb 15 prorates 14 employed days.
    const febFull = await mkEmp('QA26-FEBFULL', { hireDate: '2026-02-01' });
    plant(febFull, Array.from({ length: 28 }, (_, i) => `2026-02-${String(i + 1).padStart(2, '0')}`).filter((d) => ![6, 13, 20, 27].includes(Number(d.slice(8)))));
    const febHalf = await mkEmp('QA26-FEBHALF', { hireDate: '2026-02-15' });
    plant(febHalf, Array.from({ length: 14 }, (_, i) => `2026-02-${String(i + 15).padStart(2, '0')}`).filter((d) => ![20, 27].includes(Number(d.slice(8)))));
    r = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: '2026-02' } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    det = await api(`/api/hr/payroll/runs/${r.json.run.id}`, { token: mgr });
    assert.deepEqual([lineOf(febFull).base_salary, lineOf(febFull).net_salary], [3000, 3000], 'full February pays full salary');
    assert.deepEqual([lineOf(febHalf).base_salary, lineOf(febHalf).net_salary], [1400, 1400], 'hired Feb 15: 14 x 100');

    // Effective-from hostile date refused.
    r = await api('/api/hr/employees', {
      method: 'POST', token: mgr,
      body: { employeeCode: 'QA26-BADEFF', fullName: 'تجريبي', baseSalary: 3000, hireDate: '2025-12-01', salaryEffectiveFrom: '2027-02-29' }
    });
    assert.equal(r.status, 400, 'impossible salary effective date refused');
    assert.match(r.json.message, AR);

    // ===== 6. Leave spanning 3 months over a closed middle month =====
    const leaveEmp = await mkEmp('QA26-LEAVE');
    r = await api('/api/hr/leaves', {
      method: 'POST', token: hr,
      body: { employeeId: leaveEmp, leaveType: 'ANNUAL', startDate: '2025-10-15', endDate: '2025-12-15', reason: 'إجازة عابرة شهور للاختبار' }
    });
    assert.ok([200, 201].includes(r.status), JSON.stringify(r.json));
    const leaveId = Number(r.json.leave?.id ?? r.json.id);
    db.prepare(`INSERT INTO hr_month_closes (property_id, period_month, status, closed_at) VALUES (?, '2025-11', 'CLOSED', '2025-12-01 00:00:00')`).run(pid);
    const mgrUser = db.prepare("SELECT id, username FROM users WHERE username='manager'").get();
    await assert.rejects(
      () => executeLeaveApproval(db, pid, leaveId, { id: mgrUser.id, username: 'manager', propertyId: pid } as any),
      /مغلق/, 'leave approval over closed middle month refused');
    db.prepare("DELETE FROM hr_month_closes WHERE property_id=? AND period_month='2025-11'").run(pid);
    await executeLeaveApproval(db, pid, leaveId, { id: mgrUser.id, username: 'manager', propertyId: pid } as any);
    const novLog = db.prepare('SELECT status FROM attendance_logs WHERE employee_id=? AND work_date=?').get(leaveEmp, '2025-11-15');
    assert.equal(novLog?.status, 'LEAVE', 'middle month logs synced on leave approval');

    // ===== 7. Advance cap at the month seam (current month, live) =====
    const advEmp = await mkEmp('QA26-ADV', { hireDate: `${cairoToday().slice(0, 7)}-01`, devicePersonId: '9204' });
    r = await punch([P('9204', new Date(Date.now() - 3600e3).toISOString())]);
    assert.equal(r.json.inserted, 1, 'punched in today');
    const elig = await advanceEligibility(db, pid, advEmp, undefined, '2027-02-29');
    assert.equal(elig.periodMonth, cairoToday().slice(0, 7), 'impossible asOfDate falls back to Cairo today, not 2027-02');
    assert.equal(elig.attendedDays, 1);
    assert.equal(elig.earnedCap, 100, '3000/30 x 1 attended day');
    r = await api('/api/hr/advances', { method: 'POST', token: hr, body: { employeeId: advEmp, amount: 100, reason: 'سلفة بالحد للاختبار' } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    r = await api('/api/hr/advances', { method: 'POST', token: hr, body: { employeeId: advEmp, amount: 0.01, reason: 'قرش فوق الحد' } });
    assert.equal(r.status, 409, 'pending advance counts against the cap');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  }
});
