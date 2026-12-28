import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * QA 2026-12-25 — HR / punches / roles adversarial round.
 * Synthetic data only, local SQLite.
 * Breaks found & locked here:
 *  - SAHAR (00:00-08:00) punch-in 23:58 the evening before counted as
 *    1423 late minutes on the wrong day + absent on the real day;
 *    EVENING punch-in 00:10 after midnight counted present next day.
 *  - hireDate ''/garbage accepted; with '' a 1970 punch became real
 *    attendance (before-hire quarantine compared against '').
 *  - device ingest stored 100k-char personId/authType, coerced
 *    array/object personIds and boolean result into punches.
 *  - duplicate window: punch exactly at the window edge flipped
 *    IN->OUT (window was <, not <=).
 *  - extra shift: creator/beneficiary approved his own future-dated
 *    coverage (money) with no SoD; invalid calendar dates accepted.
 *  - payroll: future-month run created/paid-able; employee terminated
 *    mid-month vanished from a later run (final salary lost) while a
 *    stale line survived recompute; salary rounding to nearest 5
 *    broke gross = net + advance + buffet so approval refused.
 *  - advance disbursed to an employee terminated after approval.
 *  - own payslip via HR route had every money field stripped (own
 *    salary invisible), staff CSV leaked open-advance remaining to
 *    reports.export holders with no HR/money permission, and a
 *    trainee could export /reports/:tab/csv (guard regex missed it).
 */

const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
const month = today.slice(0, 7);
const D = Number(today.slice(8, 10));
const shiftMonth = (m: string, delta: number) => {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(Date.UTC(y, mo - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
};
const prevMonth = shiftMonth(month, -1);
const nextMonth = shiftMonth(month, 1);
const at = (date: string, hh: number, mm = 0) =>
  new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), hh - 2, mm)).toISOString();
const AR = /[\u0600-\u06FF]/;

test('qa25 hr: punches, advances, roles, payroll', async () => {
  const dbPath = path.resolve(`./data/kelany-qa25hr-${Date.now()}.db`);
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
    return { status: res.status, json, raw: t };
  };
  try {
    const login = async (u: string) => {
      const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
      assert.equal(r.status, 200, `login ${u}`);
      // Shift gate (2026-12-28): receptionist writes need his open shift.
      if (u === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((r.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
      return String(r.json.token);
    };
    const mgr = await login('manager');
    const hr = await login('hr');
    const fd = await login('fd_manager');
    const rec = await login('reception');
    const buffet = await login('buffet');
    const treas = await login('treasurer');
    const admin = await login('admin');
    const db: any = getDb();
    const pid = db.prepare('SELECT id FROM properties LIMIT 1').get().id;
    const mkEmp = async (code: string, extra: any = {}) => {
      const r = await api('/api/hr/employees', {
        method: 'POST', token: mgr,
        body: { employeeCode: code, fullName: `تجريبي ${code}`, baseSalary: 3000, hireDate: `${prevMonth}-01`, ...extra }
      });
      assert.equal(r.status, 201, `${code}: ${JSON.stringify(r.json)}`);
      return Number(r.json.id);
    };
    const dev = await api('/api/hr/attendance-devices', { method: 'POST', token: mgr, body: { name: 'جهاز اختبار ٢٥' } });
    const devToken = String(dev.json.token);
    const punch = (events: any[], token = devToken) => api('/api/devices/attendance/events', { method: 'POST', token, body: { events } });
    const P = (personId: any, ts: any, extra: any = {}) => ({ personId, timestamp: ts, authType: 'fingerprint', result: 'success', ...extra });
    const eventsOf = (id: number) => db.prepare('SELECT event_at,event_date,event_type FROM attendance_events WHERE employee_id=? ORDER BY event_at,id').all(id);
    const attMonth = async (id: number, m = prevMonth) => {
      const r = await api(`/api/hr/attendance/month?employeeId=${id}&month=${m}`, { token: mgr });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return r.json.attendance;
    };
    const dayOf = (att: any, date: string) => att.days.find((d: any) => d.date === date);

    // ===== 1. anomalous punches =====
    // SAHAR 00-08: in 23:58 evening before, out 08:00 -> present on the
    // shift day, zero late; the evening before is not a late day.
    const sahar = await mkEmp('Q25-SAHAR', { devicePersonId: '8101', shiftName: 'SAHAR' });
    await punch([P('8101', at(`${prevMonth}-18`, 23, 58)), P('8101', at(`${prevMonth}-19`, 8))]);
    let att = await attMonth(sahar);
    assert.equal(dayOf(att, `${prevMonth}-19`).status, 'PRESENT', 'sahar shift day present');
    assert.equal(dayOf(att, `${prevMonth}-19`).lateMinutes, 0, 'sahar early punch not late');
    assert.ok(!att.lateDays.some((l: any) => l.minutes > 600), `no phantom mega-late: ${JSON.stringify(att.lateDays)}`);
    // EVENING 16-00: in 00:10 after midnight belongs to previous day.
    const eve = await mkEmp('Q25-EVE', { devicePersonId: '8102', shiftName: 'EVENING' });
    await punch([P('8102', at(`${prevMonth}-19`, 0, 10)), P('8102', at(`${prevMonth}-19`, 8))]);
    att = await attMonth(eve);
    assert.ok(dayOf(att, `${prevMonth}-18`).checkInAt, 'evening after-midnight in attributed to start day');
    assert.equal(dayOf(att, `${prevMonth}-19`).checkInAt, null, 'no phantom present next day');
    // NIGHT crossing midnight counted to start day (23:30 -> 07:30).
    const night = await mkEmp('Q25-NIGHT', { devicePersonId: '8103', shiftName: 'NIGHT' });
    await punch([P('8103', at(`${prevMonth}-18`, 23, 30)), P('8103', at(`${prevMonth}-19`, 7, 30))]);
    att = await attMonth(night);
    assert.equal(dayOf(att, `${prevMonth}-18`).status, 'LATE');
    assert.ok(dayOf(att, `${prevMonth}-18`).checkOutAt, 'night checkout paired on start day');
    assert.equal(dayOf(att, `${prevMonth}-19`).checkInAt, null);
    // Exit-before-entry / lone punch: one IN, missing checkout, no
    // phantom OUT and no second present day.
    const lone = await mkEmp('Q25-LONE', { devicePersonId: '8104' });
    await punch([P('8104', at(`${prevMonth}-20`, 16))]);
    assert.deepEqual(eventsOf(lone).map((e: any) => e.event_type), ['IN']);
    att = await attMonth(lone);
    assert.equal(dayOf(att, `${prevMonth}-20`).missingCheckout, true);
    // Same second x3 + exactly-at-window double tap stays one event;
    // outside window flips to OUT.
    const dup = await mkEmp('Q25-DUP', { devicePersonId: '8105' });
    let r = await punch([P('8105', at(`${prevMonth}-20`, 8)), P('8105', at(`${prevMonth}-20`, 8)), P('8105', at(`${prevMonth}-20`, 8))]);
    assert.deepEqual([r.json.inserted, r.json.duplicates], [1, 2], 'same second');
    r = await punch([P('8105', at(`${prevMonth}-20`, 8, 15))]);
    assert.equal(r.json.inserted, 0, 'exactly at 15min window edge is a double-tap');
    assert.equal(eventsOf(dup).length, 1);
    r = await punch([P('8105', at(`${prevMonth}-20`, 16))]);
    assert.equal(r.json.inserted, 1);
    assert.deepEqual(eventsOf(dup).map((e: any) => e.event_type), ['IN', 'OUT']);
    // Future / ancient / unmapped / wrong secret / other device.
    r = await punch([
      P('8105', new Date(Date.now() + 2 * 864e5).toISOString()),
      P('8105', '1970-01-01T06:00:00.000Z'),
      P('8999', at(`${prevMonth}-20`, 8))
    ]);
    assert.equal(r.json.inserted, 0, 'future/ancient/unmapped never attendance');
    assert.equal(r.json.unmapped, 3);
    assert.equal((await punch([P('8105', at(`${prevMonth}-22`, 8))], 'kdev_wrong_secret')).status, 401, 'wrong device secret');
    const dev2 = await api('/api/hr/attendance-devices', { method: 'POST', token: mgr, body: { name: 'جهاز ثان ٢٥' } });
    r = await punch([P('8105', at(`${prevMonth}-20`, 8))], String(dev2.json.token));
    assert.equal(r.json.inserted, 0, 'same punch via another device deduped by window');
    // Malformed types / giant strings: failed, never stored, no crash.
    const inboxBefore = db.prepare('SELECT COUNT(*) c FROM device_punch_inbox').get().c;
    r = await punch([
      P('9'.repeat(100000), at(`${prevMonth}-20`, 8)),
      P({ a: 1 }, at(`${prevMonth}-20`, 8)),
      P(['8105'], at(`${prevMonth}-22`, 8)),
      P('8105', at(`${prevMonth}-22`, 9), { authType: 'x'.repeat(100000) }),
      P('8105', at(`${prevMonth}-22`, 10), { result: true }),
      P('8105', 1234567890),
      null, 'junk', 42
    ]);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.inserted, 0, `malformed batch inserts nothing: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.failed, 9);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM device_punch_inbox').get().c, inboxBefore, 'malformed not stored');
    assert.ok(db.prepare('SELECT COALESCE(MAX(LENGTH(person_id)),0) p, COALESCE(MAX(LENGTH(auth_type)),0) a FROM device_punch_inbox').get().p <= 64);
    // hireDate validation + ancient punch with cleared hire date.
    r = await api('/api/hr/employees', { method: 'POST', token: mgr, body: { employeeCode: 'Q25-BADHIRE', fullName: 'x', baseSalary: 3000, hireDate: 'not-a-date' } });
    assert.equal(r.status, 400, 'garbage hireDate refused');
    assert.match(r.json.message, AR);
    r = await api('/api/hr/employees', { method: 'POST', token: mgr, body: { employeeCode: 'Q25-BADHIRE2', fullName: 'x', baseSalary: 3000, hireDate: '2026-02-31' } });
    assert.equal(r.status, 400, 'impossible hireDate refused');
    r = await api(`/api/hr/employees/${dup}`, { method: 'PUT', token: mgr, body: { hireDate: '' } });
    assert.equal(r.status, 400, 'clearing hireDate refused');
    assert.match(r.json.message, AR);

    // ===== 2. advances =====
    const attended = Math.min(10, D);
    const seedAtt = (id: number) => {
      const ins = db.prepare(`INSERT INTO attendance_events (property_id,employee_id,event_at,event_date,event_type,method,source) VALUES (?,?,?,?,?,'FINGERPRINT','hikvision')`);
      for (let d = 1; d <= attended; d++) {
        const date = `${month}-${String(d).padStart(2, '0')}`;
        ins.run(pid, id, at(date, 8), date, 'IN');
        if (d < D) ins.run(pid, id, at(date, 16), date, 'OUT');
      }
    };
    const adv = (token: string, body: any) => api('/api/hr/advances', { method: 'POST', token, body });
    const a1 = await mkEmp('Q25-A1'); seedAtt(a1);
    const cap = attended * 100;
    const each = Math.floor(cap * 0.7);
    const conc = await Promise.all([
      adv(hr, { employeeId: a1, amount: each, reason: '١' }),
      adv(hr, { employeeId: a1, amount: each, reason: '٢' })
    ]);
    assert.deepEqual(conc.map((c) => c.status).sort(), [201, 409], 'concurrent pair cannot both pass cap');
    // No attendance / zero salary / override without reason or permission.
    const aNone = await mkEmp('Q25-ANONE');
    assert.equal((await adv(hr, { employeeId: aNone, amount: 100, reason: 'x' })).status, 409, 'no attendance, no advance');
    assert.equal((await adv(mgr, { employeeId: aNone, amount: 100, reason: 'x' })).status, 400, 'manager override needs reason');
    assert.equal((await adv(hr, { employeeId: aNone, amount: 100, reason: 'x', capOverrideReason: 'سبب' })).status, 409, 'override needs permission');
    const aZero = await mkEmp('Q25-AZERO', { baseSalary: 0 }); seedAtt(aZero);
    assert.equal((await adv(mgr, { employeeId: aZero, amount: 100, reason: 'x', capOverrideReason: 'سبب' })).status, 409, 'zero salary');
    // Approved then terminated: disbursement must refuse, no journal.
    const aTerm = await mkEmp('Q25-ATERM'); seedAtt(aTerm);
    r = await adv(hr, { employeeId: aTerm, amount: 100, reason: 'قبل الإنهاء' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const termAdvId = r.json.advance.id;
    r = await api(`/api/approvals/${r.json.approvalRequestId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED' } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    await api(`/api/hr/employees/${aTerm}/terminate`, { method: 'POST', token: mgr, body: { reason: 'اختبار' } });
    const cont = db.prepare('SELECT cc.id FROM cash_containers cc JOIN cash_box_containers cbc ON cbc.container_id=cc.id WHERE cbc.balance>=50000 LIMIT 1').get();
    r = await api(`/api/hr/advances/${termAdvId}/disburse`, { method: 'POST', token: treas, body: { containerId: cont.id } });
    assert.equal(r.status, 409, 'no disbursement to terminated employee');
    assert.match(r.json.message, AR);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM journal_entries WHERE source_module='HR_ADVANCE' AND source_id=?").get(termAdvId).c, 0);

    // ===== 3. roles server-side =====
    // Extra shift: fd_manager creates for himself, cannot approve own;
    // future / impossible dates refused; manager approval works.
    const fdUser = db.prepare("SELECT id FROM users WHERE username='fd_manager'").get();
    const fdEmp = await mkEmp('Q25-FD', { userId: fdUser.id });
    r = await api('/api/hr/extra-shifts', { method: 'POST', token: fd, body: { employeeId: fdEmp, workDate: `${prevMonth}-20`, shiftCode: 'EVENING', reason: 'تغطية' } });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    const extraId = r.json.extraShift.id;
    r = await api(`/api/hr/extra-shifts/${extraId}/decide`, { method: 'POST', token: fd, body: { decision: 'APPROVED' } });
    assert.equal(r.status, 403, 'creator/beneficiary cannot approve own extra shift');
    assert.match(r.json.message, AR);
    assert.equal(db.prepare('SELECT status FROM extra_shifts WHERE id=?').get(extraId).status, 'PENDING');
    r = await api('/api/hr/extra-shifts', { method: 'POST', token: fd, body: { employeeId: fdEmp, workDate: '2099-01-01', shiftCode: 'MORNING', reason: 'مستقبل' } });
    assert.equal(r.status, 400, 'future extra shift refused');
    r = await api('/api/hr/extra-shifts', { method: 'POST', token: fd, body: { employeeId: fdEmp, workDate: '2026-02-31', shiftCode: 'MORNING', reason: 'تاريخ وهمي' } });
    assert.equal(r.status, 400, 'impossible extra-shift date refused');
    r = await api(`/api/hr/extra-shifts/${extraId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED' } });
    assert.equal(r.status, 200, 'manager approves extra shift');
    // Leave: impossible / absurd-span dates refused.
    r = await api('/api/hr/leaves', { method: 'POST', token: fd, body: { employeeId: fdEmp, leaveType: 'ANNUAL', startDate: '2026-02-31', endDate: '2026-03-02', reason: 'x' } });
    assert.equal(r.status, 400, 'impossible leave date refused');
    r = await api('/api/hr/leaves', { method: 'POST', token: fd, body: { employeeId: fdEmp, leaveType: 'ANNUAL', startDate: '2020-01-01', endDate: '9999-12-31', reason: 'x' } });
    assert.equal(r.status, 400, 'absurd leave span refused');
    // Correction with mismatched date / foreign correctsEventId refused.
    // QA28: fdEmp is the fd manager's OWN file — self-correction is now
    // refused 403 before the mismatch check (stronger refusal).
    r = await api('/api/hr/attendance/correct', { method: 'POST', token: fd, body: { employeeId: fdEmp, eventDate: `${prevMonth}-10`, eventType: 'IN', eventAt: `${prevMonth}-20T08:00`, reason: 'تلاعب' } });
    assert.equal(r.status, 403, 'self-correction refused (QA28)');
    const foreignEvent = db.prepare('SELECT id FROM attendance_events WHERE employee_id=? LIMIT 1').get(sahar);
    r = await api('/api/hr/attendance/correct', { method: 'POST', token: fd, body: { employeeId: fdEmp, eventDate: `${prevMonth}-20`, eventType: 'IN', eventAt: `${prevMonth}-20T08:00`, reason: 'x', correctsEventId: foreignEvent.id } });
    assert.equal(r.status, 403, 'self-correction refused before foreign-event check (QA28)');
    // Owner view-only + housekeeping supervisor + buffet HR walls.
    const mkUser = async (username: string, roleCode: string) => {
      const role = db.prepare('SELECT id FROM roles WHERE code=?').get(roleCode);
      const rr = await api('/api/admin/users', { method: 'POST', token: mgr, body: { username, fullName: username, roleId: role.id, password: 'Kelany@2026' } });
      assert.equal(rr.status, 201, JSON.stringify(rr.json));
      return login(username);
    };
    const owner = await mkUser('q25_owner', 'OWNER');
    const hks = await mkUser('q25_hks', 'HOUSEKEEPING_SUPERVISOR');
    for (const [label, token, method, p, body] of [
      ['owner create employee', owner, 'POST', '/api/hr/employees', { employeeCode: 'Q25-X', fullName: 'x' }],
      ['owner advance', owner, 'POST', '/api/hr/advances', { employeeId: a1, amount: 1 }],
      ['owner payroll create', owner, 'POST', '/api/hr/payroll/runs', { periodMonth: prevMonth }],
      ['owner payroll pay', owner, 'POST', '/api/hr/payroll/runs/1/pay', {}],
      ['owner employees list', owner, 'GET', '/api/hr/employees', undefined],
      ['hks payroll pay', hks, 'POST', '/api/hr/payroll/runs/1/pay', {}],
      ['hks extra decide', hks, 'POST', `/api/hr/extra-shifts/${extraId}/decide`, { decision: 'APPROVED' }],
      ['hks employees', hks, 'GET', '/api/hr/employees', undefined],
      ['buffet cash boxes', buffet, 'GET', '/api/cash/boxes', undefined],
      ['buffet trial balance', buffet, 'GET', '/api/accounting/trial-balance', undefined],
      ['buffet payroll runs', buffet, 'GET', '/api/hr/payroll/runs', undefined],
      ['rec advance create', rec, 'POST', '/api/hr/advances', { employeeId: a1, amount: 1 }],
      ['rec attendance correct', rec, 'POST', '/api/hr/attendance/correct', { employeeId: a1, eventDate: today, eventType: 'IN', eventAt: `${today}T08:00`, reason: 'x' }],
      ['rec manual attendance', rec, 'POST', '/api/hr/attendance/manual', { employeeId: a1 }]
    ] as any[]) {
      const rr = await api(p, { method, token, body });
      assert.equal(rr.status, 403, `${label}: ${rr.status}`);
      assert.match(String(rr.json.message || ''), AR, `${label} Arabic`);
    }
    // Staff CSV must not leak open-advance remaining to fd_manager
    // (reports.export, no hr.view / accounting.view).
    const openRemaining = db.prepare(
      "SELECT COALESCE(SUM(remaining),0) t FROM employee_advances WHERE property_id=? AND status IN ('DISBURSED','RECOVERING')"
    ).get(pid).t;
    r = await api('/api/reports/staff/csv', { token: fd });
    assert.equal(r.status, 200, r.raw.slice(0, 200));
    if (Number(openRemaining) > 0) assert.ok(!r.raw.includes(String(openRemaining)), 'staff csv advance remaining leaked');
    assert.ok(/سلف مفتوحة \(متبقٍ\),,,,0/.test(r.raw) || !r.raw.includes('سلف مفتوحة (متبقٍ)'),
      `staff csv remaining redacted: ${r.raw.slice(-200)}`);
    // Trainee: exports + writes blocked, incl. /reports/:tab/csv and
    // the official guest register.
    const hrUser = db.prepare("SELECT id FROM users WHERE username='hr'").get();
    r = await api('/api/training/enable', { method: 'POST', token: mgr, body: { userId: hrUser.id } });
    assert.equal(r.status, 200);
    for (const p of ['/api/reports/staff/csv', '/api/guest-register/export.csv' /* view allowed per 2026-12-24 matrix; trainee-read = Muhammad pending */, `/api/hr/attendance/month-report/export?month=${month}`]) {
      const rr = await api(p, { token: hr });
      assert.equal(rr.status, 403, `trainee ${p}`);
      assert.equal(rr.json.error, 'TRAINING_MODE_ACTIVE', `trainee ${p} guard: ${JSON.stringify(rr.json)}`);
    }
    r = await api('/api/hr/advances', { method: 'POST', token: hr, body: { employeeId: a1, amount: 1, reason: 'x' } });
    assert.equal(r.status, 403, 'trainee write blocked');
    await api('/api/training/exit', { method: 'POST', token: hr, body: {} });

    // ===== 4. payroll =====
    // Future month refused outright.
    r = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: nextMonth } });
    assert.equal(r.status, 400, 'future payroll month refused');
    assert.match(r.json.message, AR);
    // Rounding to nearest 5 + buffet over salary + terminated mid-month.
    r = await api('/api/settings', { method: 'PUT', token: mgr, body: { settings: { hr_salary_rounding: 'five' } } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const plantMonth = (id: number) => {
      const ins = db.prepare(`INSERT INTO attendance_events (property_id,employee_id,event_at,event_date,event_type,method,source) VALUES (?,?,?,?,?,'FINGERPRINT','hikvision')`);
      const days = new Date(Date.UTC(+prevMonth.slice(0, 4), +prevMonth.slice(5, 7), 0)).getUTCDate();
      for (let d = 1; d <= days; d++) {
        const date = `${prevMonth}-${String(d).padStart(2, '0')}`;
        ins.run(pid, id, at(date, 8), date, 'IN');
        ins.run(pid, id, at(date, 16), date, 'OUT');
      }
    };
    const roundEmp = await mkEmp('Q25-ROUND', { baseSalary: 1003 });
    db.prepare("UPDATE employees SET leave_policy='NONE' WHERE id=?").run(roundEmp);
    plantMonth(roundEmp);
    const buffetEmp = await mkEmp('Q25-BUFFET', { baseSalary: 3000 });
    db.prepare("UPDATE employees SET leave_policy='NONE' WHERE id=?").run(buffetEmp);
    plantMonth(buffetEmp);
    db.prepare(
      `INSERT INTO pos_orders (property_id, order_number, order_type, buyer_type, staff_employee_id, payment_status, staff_pay_status, subtotal, total_amount)
       VALUES (?, 'Q25-BUF-1', 'ROOM_CHARGE', 'STAFF', ?, 'CHARGED_TO_ROOM', 'ON_ACCOUNT', 99999, 99999)`
    ).run(pid, buffetEmp);
    const termMid = await mkEmp('Q25-TERMMID', { baseSalary: 3000 });
    db.prepare("UPDATE employees SET leave_policy='NONE' WHERE id=?").run(termMid);
    plantMonth(termMid);
    await api(`/api/hr/employees/${termMid}/terminate`, { method: 'POST', token: mgr, body: { reason: 'منتصف الشهر' } });
    // Concurrent create same month: exactly one run.
    const creates = await Promise.all([
      api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: prevMonth } }),
      api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: prevMonth } }),
      api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: prevMonth } })
    ]);
    assert.deepEqual(creates.map((c) => c.status).sort(), [201, 409, 409], 'one run per month under concurrency');
    for (const c of creates.filter((c) => c.status === 409)) assert.match(c.json.message, AR);
    const run = creates.find((c) => c.status === 201)!.json.run;
    let det = await api(`/api/hr/payroll/runs/${run.id}`, { token: mgr });
    const lineOf = (id: number) => det.json.lines.find((l: any) => l.employee_id === id);
    assert.ok(lineOf(termMid), 'terminated mid-month keeps final-salary line');
    const bufLine = lineOf(buffetEmp);
    assert.ok(bufLine.buffet_deduction <= bufLine.gross_salary, 'buffet deduction capped at gross');
    assert.equal(bufLine.net_salary, 0, 'buffet over salary floors net at 0, never negative');
    for (const l of det.json.lines.filter((x: any) => !x.excluded)) {
      const lhs = Math.round(Number(l.gross_salary) * 100);
      const rhs = Math.round((Number(l.net_salary) + Number(l.advance_installment) + Number(l.buffet_deduction)) * 100);
      assert.equal(lhs, rhs, `line balanced emp ${l.employee_id}: gross ${l.gross_salary} net ${l.net_salary}`);
    }
    assert.equal(lineOf(roundEmp).net_salary, 1005, 'rounded to nearest 5');
    // Own payslip visible to owner of the line only.
    const recEmp = db.prepare("SELECT e.id FROM employees e JOIN users u ON u.id=e.user_id WHERE u.username='reception'").get();
    assert.ok(recEmp, 'seed reception linked employee');
    r = await api(`/api/hr/payroll/runs/${run.id}/payslip/${recEmp.id}`, { token: rec });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(Number(r.json.payslip.line.net_salary), Number(lineOf(recEmp.id).net_salary), 'own net salary visible');
    r = await api(`/api/hr/payroll/runs/${run.id}/payslip/${buffetEmp}`, { token: rec });
    assert.equal(r.status, 403, 'colleague payslip blocked');
    // Submit + double approve concurrent: one accrual journal.
    r = await api(`/api/hr/payroll/runs/${run.id}/submit`, { method: 'POST', token: hr, body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const approvalId = r.json.approvalRequestId;
    const decides = await Promise.all([
      api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED' } }),
      api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token: admin, body: { decision: 'APPROVED' } })
    ]);
    assert.deepEqual(decides.map((d) => d.status).sort(), [200, 409], `double approve: ${decides.map((d) => d.status)}`);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM journal_entries WHERE source_module='HR_PAYROLL' AND reference_number=?").get(run.voucher_number).c, 1, 'one accrual journal');
    // Policy edit after approval must not change approved amounts.
    det = await api(`/api/hr/payroll/runs/${run.id}`, { token: mgr });
    const approvedNet = Number(det.json.run.net_total);
    await api('/api/settings', { method: 'PUT', token: mgr, body: { settings: { hr_salary_rounding: 'cent', hr_late_deduction_per_minute: '99' } } });
    r = await api(`/api/hr/payroll/runs/${run.id}/recompute`, { method: 'POST', token: hr, body: {} });
    assert.equal(r.status, 409, 'approved run never recomputes');
    // Concurrent pay: one payment journal, approved net unchanged,
    // buffet remainder survives for next month.
    const pays = await Promise.all([
      api(`/api/hr/payroll/runs/${run.id}/pay`, { method: 'POST', token: treas, body: { containerId: cont.id } }),
      api(`/api/hr/payroll/runs/${run.id}/pay`, { method: 'POST', token: treas, body: { containerId: cont.id } })
    ]);
    assert.ok(pays.every((p) => p.status === 200), `pay statuses ${pays.map((p) => p.status)}`);
    assert.equal(db.prepare("SELECT COUNT(*) c FROM journal_entries WHERE source_module='HR_PAYROLL_PAYMENT' AND reference_number=?").get(run.voucher_number).c, 1, 'one payment journal');
    det = await api(`/api/hr/payroll/runs/${run.id}`, { token: mgr });
    assert.equal(Number(det.json.run.net_total), approvedNet, 'approved net unchanged by policy edit');
    const bufPaid = db.prepare('SELECT COALESCE(SUM(amount),0) t FROM staff_buffet_payments WHERE employee_id=?').get(buffetEmp).t;
    assert.ok(Number(bufPaid) <= 3000, `buffet settled only up to salary: ${bufPaid}`);
    assert.ok(99999 - Number(bufPaid) > 90000, 'buffet remainder carries forward');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  }
});
