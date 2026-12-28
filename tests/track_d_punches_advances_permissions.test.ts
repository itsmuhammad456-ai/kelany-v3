import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Track D (2026-12-23) adversarial: anomalous device punches,
 * advances over the earned cap, and every role against sensitive
 * operations. Synthetic data only, local SQLite.
 * Fixes locked in here:
 *  - future / before-hire punches are quarantined UNMAPPED, never
 *    attendance (was: inserted, incl. year 9999 / before hire);
 *  - mapping to a terminated employee or overwriting an existing
 *    device number is refused 409 Arabic (was: silent backfill /
 *    silent overwrite orphaning the old number);
 *  - batches > 5000 refuse loudly 413 Arabic (was: silent truncate
 *    at 500 while reporting success); month sync is deferred per
 *    batch (was: full month recompute per punch, 120 punches ~10s);
 *  - out-of-order punch reclassifies later device events
 *    (was: IN/IN, missing checkout, 0 worked hours);
 *  - advance installments must be a positive integer (was: 'abc'/-2/0
 *    silently coerced, 1.5 stored fractional when cap disabled);
 *  - approval/SoD/bulk/journal refusals are Arabic (was: English);
 *  - hr.view-only callers (reception) no longer read advance amounts
 *    or reasons (list, detail, employee file, pending-approvals text).
 */

const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo' }).format(new Date());
const month = today.slice(0, 7);
const D = Number(today.slice(8, 10));
const at = (date: string, hh: number, mm = 0) =>
  new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), hh - 2, mm)).toISOString();
const day = (d: number) => `${month}-${String(d).padStart(2, '0')}`;
const AR = /[\u0600-\u06FF]/;

test('track-d: punches + advances + role matrix', async () => {
  const dbPath = path.resolve(`./data/kelany-trackd-${Date.now()}.db`);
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
      // Shift gate (2026-12-28): receptionist writes need his open shift.
      if (u === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((r.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
      return String(r.json.token);
    };
    const mgr = await login('manager');
    const hr = await login('hr');
    const db: any = getDb();
    const pid = db.prepare('SELECT id FROM properties LIMIT 1').get().id;
    const mkEmp = async (code: string, salary = 3000, extra: any = {}) => {
      const r = await api('/api/hr/employees', { method: 'POST', token: mgr, body: { employeeCode: code, fullName: `تجريبي ${code}`, baseSalary: salary, hireDate: `${month}-01`, ...extra } });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return Number(r.json.id);
    };
    const eventsOf = (id: number) => db.prepare('SELECT event_at,event_date,event_type FROM attendance_events WHERE employee_id=? ORDER BY event_at,id').all(id);
    const dev = await api('/api/hr/attendance-devices', { method: 'POST', token: mgr, body: { name: 'جهاز اختبار د' } });
    const devToken = String(dev.json.token);
    const punch = (events: any[], token = devToken) => api('/api/devices/attendance/events', { method: 'POST', token, body: { events } });
    const P = (personId: string, ts: string, result = 'success') => ({ personId, timestamp: ts, authType: 'fingerprint', result });

    // ---- punches: dedup, alternation, double-tap, midnight ----
    const p1 = await mkEmp('TD-P1', 3000, { devicePersonId: '7001' });
    let r = await punch([P('7001', at(day(20), 8)), P('7001', at(day(20), 8)), P('7001', at(day(20), 8))]);
    assert.deepEqual([r.json.inserted, r.json.duplicates], [1, 2], 'same second x3');
    r = await punch([P('7001', at(day(20), 9)), P('7001', at(day(20), 17)), P('7001', at(day(20), 18)), P('7001', at(day(20), 18, 5))]);
    assert.deepEqual(eventsOf(p1).map((e: any) => e.event_type), ['IN', 'OUT', 'IN', 'OUT'], 'IN-OUT-IN-OUT, +5min double-tap dropped');
    const pNight = await mkEmp('TD-NIGHT', 3000, { devicePersonId: '7003' });
    await punch([P('7003', at(day(21), 23, 30)), P('7003', at(day(22), 7, 30))]);
    const nightLog = db.prepare('SELECT check_in_at,check_out_at FROM attendance_logs WHERE employee_id=? AND work_date=?').get(pNight, day(21));
    assert.ok(nightLog.check_in_at && nightLog.check_out_at, 'midnight crossing paired on start day');

    // ---- punches: future / before-hire / ancient quarantined ----
    const before = eventsOf(p1).length;
    r = await punch([
      P('7001', new Date(Date.now() + 2 * 864e5).toISOString()),
      P('7001', '9999-12-31T00:00:00.000Z'),
      P('7001', '1970-01-01T00:00:00.000Z'),
      P('7001', at(`${month === '2026-12' ? '2026-11' : month}-15`, 8))
    ]);
    assert.equal(r.json.inserted, 0, `future/before-hire must not insert: ${JSON.stringify(r.json)}`);
    assert.equal(r.json.unmapped, 4, 'quarantined as UNMAPPED, visible to manager');
    assert.equal(eventsOf(p1).length, before, 'no attendance events from quarantined punches');

    // ---- punches: terminated + unmapped mapping guards ----
    const pTerm = await mkEmp('TD-TERM', 3000, { devicePersonId: '7002' });
    await api(`/api/hr/employees/${pTerm}/terminate`, { method: 'POST', token: mgr, body: { reason: 'اختبار' } });
    r = await punch([P('7002', at(day(21), 8)), P('7999', at(day(21), 8)), P('7999', at(day(21), 16))]);
    assert.equal(r.json.unmapped, 3);
    assert.equal(eventsOf(pTerm).length, 0, 'terminated punch never attendance');
    r = await api('/api/hr/device-punches/map', { method: 'POST', token: mgr, body: { personId: '7999', employeeId: pTerm } });
    assert.equal(r.status, 409, 'map to terminated refused');
    assert.match(r.json.message, AR);
    r = await api('/api/hr/device-punches/map', { method: 'POST', token: mgr, body: { personId: '7999', employeeId: p1 } });
    assert.equal(r.status, 409, 'map overwriting existing device number refused');
    assert.match(r.json.message, AR);
    assert.equal(db.prepare('SELECT device_person_id FROM employees WHERE id=?').get(p1).device_person_id, '7001', 'old number intact');
    const pNew = await mkEmp('TD-NEW');
    r = await api('/api/hr/device-punches/map', { method: 'POST', token: mgr, body: { personId: '7999', employeeId: pNew } });
    assert.equal(r.status, 200);
    assert.equal(r.json.backfilled, 2, 'unmapped backfilled on legit map');
    assert.deepEqual(eventsOf(pNew).map((e: any) => e.event_type), ['IN', 'OUT']);

    // ---- punches: out-of-order reclassification ----
    const pOoo = await mkEmp('TD-OOO', 3000, { devicePersonId: '7004' });
    await punch([P('7004', at(day(21), 16))]);
    await punch([P('7004', at(day(21), 8))]);
    assert.deepEqual(eventsOf(pOoo).map((e: any) => e.event_type), ['IN', 'OUT'], 'late 08:00 turns stored 16:00 IN into OUT');
    const oooLog = db.prepare('SELECT check_in_at,check_out_at FROM attendance_logs WHERE employee_id=? AND work_date=?').get(pOoo, day(21));
    assert.ok(oooLog.check_in_at && oooLog.check_out_at, 'checkout no longer missing');

    // ---- punches: huge batch loud refusal + mapped batch speed ----
    const many = Array.from({ length: 5001 }, (_, i) => P('7997', new Date(Date.UTC(2026, 10, 1, 6) + i * 3600e3).toISOString()));
    r = await punch(many);
    assert.equal(r.status, 413, 'oversized batch refused, not silently truncated');
    assert.match(r.json.message, AR);
    const pBulk = await mkEmp('TD-BULK', 3000, { devicePersonId: '7005', hireDate: '2026-01-01' });
    const bulk = Array.from({ length: 120 }, (_, i) => P('7005', new Date(Date.UTC(2026, 9, 1, 6) + i * 12 * 3600e3).toISOString()));
    const t0 = Date.now();
    r = await punch(bulk);
    const bulkMs = Date.now() - t0;
    assert.equal(r.json.inserted, 120);
    assert.ok(bulkMs < 5000, `120 mapped punches deferred-sync fast enough (${bulkMs}ms, was ~10300ms)`);
    // concurrent identical batches dedup
    const pConc = await mkEmp('TD-CONC', 3000, { devicePersonId: '7006' });
    const batch = [P('7006', at(day(21), 8)), P('7006', at(day(21), 16))];
    await Promise.all([punch(batch), punch(batch), punch(batch)]);
    assert.equal(eventsOf(pConc).length, 2, 'concurrent same batch inserts once');

    // ---- advances ----
    const attended = Math.min(15, D - 1);
    const seedAtt = (id: number) => {
      const ins = db.prepare(`INSERT INTO attendance_events (property_id,employee_id,event_at,event_date,event_type,method,source) VALUES (?,?,?,?,?,'FINGERPRINT','hikvision')`);
      for (let d = 1; d <= attended; d++) { ins.run(pid, id, at(day(d), 8), day(d), 'IN'); ins.run(pid, id, at(day(d), 16), day(d), 'OUT'); }
    };
    const adv = (token: string, body: any) => api('/api/hr/advances', { method: 'POST', token, body });
    const a1 = await mkEmp('TD-A1'); seedAtt(a1);
    const elig = await api(`/api/hr/advances/eligibility?employeeId=${a1}`, { token: hr });
    const cap = Number(elig.json.eligibility.earnedCap);
    assert.equal(cap, attended * 100, '3000/30 x attended');
    r = await adv(hr, { employeeId: a1, amount: cap + 0.01, reason: 'فوق الحد' });
    assert.equal(r.status, 409); assert.match(r.json.message, AR);
    r = await adv(hr, { employeeId: a1, amount: cap, reason: 'بالحد' });
    assert.equal(r.status, 201, 'exactly at cap passes');
    const adv1Approval = r.json.approvalRequestId;
    r = await adv(hr, { employeeId: a1, amount: 0.01, reason: 'سنت زيادة' });
    assert.equal(r.status, 409, 'pending counts against cap');
    // concurrent: each inside cap, sum over
    const a2 = await mkEmp('TD-A2'); seedAtt(a2);
    const each = Math.floor(cap * 0.7);
    const conc = await Promise.all([adv(hr, { employeeId: a2, amount: each, reason: '١' }), adv(hr, { employeeId: a2, amount: each, reason: '٢' })]);
    assert.deepEqual(conc.map((c) => c.status).sort(), [201, 409], 'concurrent pair cannot both pass cap');
    // zero salary / terminated / override rules
    const aZero = await mkEmp('TD-AZERO', 0); seedAtt(aZero);
    assert.equal((await adv(mgr, { employeeId: aZero, amount: 100, reason: 'x', capOverrideReason: 'سبب' })).status, 409, 'zero salary even manager override');
    assert.equal((await adv(hr, { employeeId: pTerm, amount: 100, reason: 'x' })).status, 409, 'terminated');
    const a3 = await mkEmp('TD-A3'); seedAtt(a3);
    assert.equal((await adv(mgr, { employeeId: a3, amount: cap + 500, reason: 'x' })).status, 400, 'override without reason');
    assert.equal((await adv(hr, { employeeId: a3, amount: cap + 500, reason: 'x', capOverrideReason: 'سبب' })).status, 409, 'override without permission');
    r = await adv(mgr, { employeeId: a3, amount: cap + 500, reason: 'x', capOverrideReason: 'ظرف عائلي' });
    assert.equal(r.status, 201, 'manager override with reason');
    const mgrAdvApproval = r.json.approvalRequestId;
    // amount / installment abuse
    const a4 = await mkEmp('TD-A4'); seedAtt(a4);
    for (const body of [
      { amount: -100 }, { amount: 0 }, { amount: 0.001 }, { amount: 'abc' }, { amount: 1e12 },
      { amount: 100, installments: 1.5 }, { amount: 100, installments: 'abc' },
      { amount: 100, installments: -2 }, { amount: 100, installments: 0 },
      { amount: cap + 500, asOfDate: '2026-11-15' },
      { amount: cap + 500, capOverride: true, canExceedCap: true, roleCode: 'HOTEL_MANAGER', permissions: ['hr.advances.exceed_cap'], capOverrideReason: 'تصعيد' }
    ]) {
      const rr = await adv(hr, { employeeId: a4, reason: 'تعجيزي', ...body });
      assert.ok(rr.status >= 400, `abuse rejected ${JSON.stringify(body)} -> ${rr.status}`);
      assert.match(String(rr.json.message || ''), AR, `Arabic refusal ${JSON.stringify(body)}`);
    }
    // grant exceed_cap -> use -> revoke -> refused again (same token)
    const hrRole = db.prepare("SELECT id FROM roles WHERE code='HR_STAFF'").get().id;
    const permId = db.prepare("SELECT id FROM permissions WHERE code='hr.advances.exceed_cap'").get().id;
    db.prepare('INSERT OR IGNORE INTO role_permissions (role_id,permission_id) VALUES (?,?)').run(hrRole, permId);
    const a5 = await mkEmp('TD-A5'); seedAtt(a5);
    assert.equal((await adv(hr, { employeeId: a5, amount: cap + 200, reason: 'x', capOverrideReason: 'سبب' })).status, 201, 'override after grant');
    db.prepare('DELETE FROM role_permissions WHERE role_id=? AND permission_id=?').run(hrRole, permId);
    assert.equal((await adv(hr, { employeeId: a5, amount: 100, reason: 'x', capOverrideReason: 'سبب' })).status, 409, 'override after revoke, same token');
    // double disburse concurrent -> one journal
    const a6 = await mkEmp('TD-A6'); seedAtt(a6);
    const advD = await adv(hr, { employeeId: a6, amount: 100, reason: 'صرف' });
    await api(`/api/approvals/${advD.json.approvalRequestId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED' } });
    const cont = db.prepare('SELECT cc.id FROM cash_containers cc JOIN cash_box_containers cbc ON cbc.container_id=cc.id LIMIT 1').get();
    const treas = await login('treasurer');
    const disb = await Promise.all([
      api(`/api/hr/advances/${advD.json.advance.id}/disburse`, { method: 'POST', token: treas, body: { containerId: cont.id } }),
      api(`/api/hr/advances/${advD.json.advance.id}/disburse`, { method: 'POST', token: treas, body: { containerId: cont.id } })
    ]);
    assert.ok(disb.filter((d) => d.status === 200).length <= 1, 'at most one disburse wins');
    assert.ok(db.prepare("SELECT COUNT(*) c FROM journal_entries WHERE source_module='HR_ADVANCE' AND source_id=?").get(advD.json.advance.id).c <= 1, 'at most one journal');

    // ---- role matrix on sensitive ops ----
    const users = ['admin', 'manager', 'fd_manager', 'reception', 'acc_manager', 'accountant', 'treasurer', 'storekeeper', 'fb_manager', 'buffet', 'laundry', 'tours', 'maintenance', 'housekeeping', 'hr'];
    const tokens: Record<string, string> = { manager: mgr, hr, treasurer: treas };
    for (const u of users) if (!tokens[u]) tokens[u] = await login(u);
    // [label, method, path, body, allowedUsers(non-403 expected)]
    const ops: Array<[string, string, string, any, string[]]> = [
      ['reverse-journal', 'POST', '/api/accounting/journals/999999/reverse', { reason: 'x' }, ['admin', 'manager', 'acc_manager', 'accountant']],
      ['payroll-pay', 'POST', '/api/hr/payroll/runs/999999/pay', {}, ['admin', 'manager', 'treasurer', 'hr']],
      ['payroll-reverse', 'POST', '/api/hr/payroll/runs/999999/reverse', { reason: 'x' }, ['admin', 'manager']],
      ['payroll-delete', 'DELETE', '/api/hr/payroll/runs/999999', undefined, ['admin', 'manager']],
      ['settings-put', 'PUT', '/api/settings', { hr_advance_earned_day_divisor: '30' }, ['admin', 'manager']],
      ['device-create', 'POST', '/api/hr/attendance-devices', { name: 'جهاز مصفوفة' }, ['admin', 'manager', 'hr']],
      ['device-map', 'POST', '/api/hr/device-punches/map', { personId: '7888', employeeId: 999999 }, ['admin', 'manager', 'hr']],
      ['employee-delete', 'DELETE', '/api/hr/employees/999999', undefined, ['admin', 'manager']],
      ['advance-disburse', 'POST', '/api/hr/advances/999999/disburse', { containerId: 1 }, ['admin', 'manager', 'treasurer', 'hr']],
      ['advance-cancel', 'POST', '/api/hr/advances/999999/cancel', { reason: 'x' }, ['admin', 'manager']],
      ['user-create', 'POST', '/api/admin/users', { username: 'td_evil' }, ['admin', 'manager']],
      ['roles-list', 'GET', '/api/admin/roles', undefined, ['admin', 'manager']]
    ];
    for (const [label, method, p, body, allowed] of ops) {
      for (const u of users) {
        const rr = await api(p, { method, token: tokens[u], body });
        if (allowed.includes(u)) {
          assert.notEqual(rr.status, 403, `${label} allowed for ${u} (got 403)`);
        } else {
          assert.equal(rr.status, 403, `${label} refused for ${u} (got ${rr.status})`);
          assert.match(String(rr.json.message || ''), AR, `${label} Arabic refusal for ${u}`);
        }
      }
    }
    // decide: approvals.decide holders who are not manager get Arabic 403; others route 403
    for (const u of ['fd_manager', 'acc_manager', 'fb_manager', 'accountant', 'treasurer', 'reception', 'buffet', 'housekeeping', 'hr']) {
      const rr = await api(`/api/approvals/${adv1Approval}/decide`, { method: 'POST', token: tokens[u], body: { decision: 'APPROVED' } });
      assert.equal(rr.status, 403, `decide advance refused for ${u}`);
      assert.match(String(rr.json.message || ''), AR, `decide Arabic for ${u}: ${rr.json.message}`);
    }
    // manager self-approval SoD Arabic
    r = await api(`/api/approvals/${mgrAdvApproval}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED' } });
    assert.equal(r.status, 403, 'manager cannot self-approve');
    assert.match(r.json.message, AR);
    // escalation attempts
    const recId = db.prepare("SELECT id FROM users WHERE username='reception'").get().id;
    const adminRole = db.prepare("SELECT id FROM roles WHERE code='SYSTEM_ADMIN'").get().id;
    assert.equal((await api(`/api/admin/users/${recId}`, { method: 'PATCH', token: tokens.reception, body: { roleId: adminRole } })).status, 403);
    assert.equal((await api('/api/admin/roles/1/permissions', { method: 'PUT', token: tokens.reception, body: { permissionCodes: ['admin.users'] } })).status, 403);
    assert.equal((await api('/api/hr/attendance-devices', { method: 'POST', token: tokens.reception, body: { name: 'x' }, headers: { 'X-Role': 'HOTEL_MANAGER' } })).status, 403);
    assert.equal((await api('/api/hr/employees', { token: tokens.reception + 'tampered' })).status, 401);
    assert.equal((await api('/api/hr/employees', { token: devToken })).status, 401, 'device token is not a user token');
    assert.equal((await punch([P('7003', at(day(22), 9))], mgr)).status, 401, 'user token is not a device token');
    // reception cannot read advance money anywhere. QA 2026-12-25:
    // role tightening (069) removed hr.view from RECEPTIONIST, so the
    // list/file are now 403 outright — stronger than the old masked
    // 200 this test was written against.
    const advList = await api('/api/hr/advances', { token: tokens.reception });
    assert.equal(advList.status, 403, 'advance list forbidden for reception');
    const empDetail = await api(`/api/hr/employees/${a1}`, { token: tokens.reception });
    assert.equal(empDetail.status, 403, 'employee file forbidden for reception');
    const pending = await api('/api/hr/approvals/pending', { token: tokens.reception });
    for (const a of pending.json.approvals || []) {
      assert.equal(a.amount, null);
      assert.ok(!/\d+\s*على\s*\d+\s*قسط/.test(a.reason || ''), `pending reason must not embed amount: ${a.reason}`);
    }
    const salaryList = await api('/api/hr/employees', { token: tokens.reception });
    assert.ok(!JSON.stringify(salaryList.json).includes('base_salary'), 'no salaries for reception');
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  }
});
