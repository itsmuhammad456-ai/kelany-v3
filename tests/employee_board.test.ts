import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import { setSetting } from '../server/services/fxService.ts';
import { buildQrToken } from '../server/services/qrService.ts';

// Employee board + geofence (migration 039) acceptance tests.
// Every test boots its own FRESH-SEED app+DB in /tmp. Hotel location
// used for the geofence tests: Cairo 30.0444, 31.2357 (radius 150 m).

process.env.HR_QR_SECRET = 'test-board-qr-secret-2026';

const HOTEL_LAT = 30.0444;
const HOTEL_LNG = 31.2357;
const INSIDE = { latitude: 30.04445, longitude: 31.23575 }; // ~7 m from the hotel
const OUTSIDE = { latitude: 30.0544, longitude: 31.2357 }; // ~1,112 m from the hotel

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`/tmp/kelany-board-test-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try {
          fs.unlinkSync(dbPath + suffix);
        } catch {
          // ignore cleanup race
        }
      }
    }
  };
  return { baseUrl, close };
}

function makeApi(baseUrl: string) {
  return async (
    urlPath: string,
    options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
  ) => {
    const headers: Record<string, string> = { ...(options.headers || {}) };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}

interface Ctx {
  api: ReturnType<typeof makeApi>;
  mgr: string;
  rec: string;
  hk: string;
  db: ReturnType<typeof getDb>;
  pid: number;
  empReception: number;
  empHousekeeping: number;
  empBuffet: number;
  mgrId: number;
}

async function setupCtx(baseUrl: string): Promise<Ctx> {
  const api = makeApi(baseUrl);
  const mgr = await loginAs(api, 'manager');
  const rec = await loginAs(api, 'reception');
  const hk = await loginAs(api, 'housekeeping');
  const db = getDb();
  const pid = (await db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id;
  const mgrId = (await db.prepare(`SELECT id FROM users WHERE username = 'manager'`).get() as { id: number }).id;
  const emp = async (code: string) =>
    (await db.prepare('SELECT id FROM employees WHERE property_id = ? AND employee_code = ?').get(pid, code) as { id: number }).id;
  return { api, mgr, rec, hk, db, pid, empReception: await emp('EMP-001'), empHousekeeping: await emp('EMP-002'), empBuffet: await emp('EMP-004'), mgrId };
}

async function setGeofence(ctx: Ctx): Promise<void> {
  await setSetting(ctx.db, ctx.pid, 'hotel_latitude', String(HOTEL_LAT));
  await setSetting(ctx.db, ctx.pid, 'hotel_longitude', String(HOTEL_LNG));
  await setSetting(ctx.db, ctx.pid, 'hotel_geofence_radius_m', '150');
  // Disable the 5-minute duplicate window so sequential taps in the
  // test are real events, not "already recorded" echoes.
  await setSetting(ctx.db, ctx.pid, 'hr_scan_duplicate_window_minutes', '0');
}

// ---------- board + geofence flow ----------

test('board/me: shape, arrivals/departures/collections, own attendance + absence', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    await setGeofence(ctx);
    const res = await ctx.api('/api/board/me', { token: ctx.rec });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const j = res.json as Record<string, unknown>;
    const emp = j.employee as Record<string, unknown>;
    assert.equal(emp.employeeCode, 'EMP-001');
    assert.ok(Array.isArray(j.arrivals));
    assert.ok(Array.isArray(j.departures));
    const coll = j.collections as Record<string, unknown>;
    assert.ok(Array.isArray(coll.rows));
    const att = j.attendance as Record<string, unknown>;
    assert.equal(att.status, 'ABSENT');
    const abs = j.absence as Record<string, unknown>;
    assert.equal(typeof abs.absentDays, 'number');
    assert.ok(Array.isArray(abs.absentDates));
    // Absence counts ELAPSED days only: on a fresh seed the count must
    // equal the listed dates (never the whole month incl. future days).
    assert.equal(abs.absentDays, (abs.absentDates as unknown[]).length);
    assert.ok((abs.absentDates as string[]).every((d) => d <= String(att.date)));
  } finally {
    await close();
  }
});

test('board/me: unauthenticated 401; manager without an employee file 404', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const anon = await ctx.api('/api/board/me');
    assert.equal(anon.status, 401);
    const mgr = await ctx.api('/api/board/me', { token: ctx.mgr });
    assert.equal(mgr.status, 404);
    assert.equal(mgr.json.error, 'EMPLOYEE_NOT_LINKED');
  } finally {
    await close();
  }
});

test('geofence: inside accepted, open-session rules, outside denied + logged, manager lists attempts', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    await setGeofence(ctx);

    const inRes = await ctx.api('/api/board/me/check-in', { method: 'POST', token: ctx.rec, body: { ...INSIDE, deviceLabel: 'هاتف عمر' } });
    assert.equal(inRes.status, 200, JSON.stringify(inRes.json));
    assert.equal((inRes.json as Record<string, unknown>).eventType, 'IN');
    assert.equal(((inRes.json as Record<string, unknown>).geofence as Record<string, unknown>).allowed, true);

    const again = await ctx.api('/api/board/me/check-in', { method: 'POST', token: ctx.rec, body: INSIDE });
    assert.equal(again.status, 409);
    assert.equal(again.json.error, 'ALREADY_CHECKED_IN');

    const outRes = await ctx.api('/api/board/me/check-out', { method: 'POST', token: ctx.rec, body: INSIDE });
    assert.equal(outRes.status, 200, JSON.stringify(outRes.json));
    assert.equal((outRes.json as Record<string, unknown>).eventType, 'OUT');

    const outAgain = await ctx.api('/api/board/me/check-out', { method: 'POST', token: ctx.rec, body: INSIDE });
    assert.equal(outAgain.status, 409);
    assert.equal(outAgain.json.error, 'NO_OPEN_SESSION');

    const far = await ctx.api('/api/board/me/check-in', { method: 'POST', token: ctx.rec, body: OUTSIDE });
    assert.equal(far.status, 409, JSON.stringify(far.json));
    assert.equal(far.json.error, 'GEOFENCE_DENIED');
    assert.equal(far.json.reason, 'OUT_OF_RANGE');
    const dist = Number(far.json.distanceM);
    assert.ok(dist > 1000 && dist < 1200, `distanceM=${dist}`);
    assert.match(String(far.json.message), /خارج نطاق الفندق/);

    // The denied attempt is persisted (not rolled back).
    const attempts = await ctx.api('/api/hr/attendance/geofence-attempts', { token: ctx.mgr });
    assert.equal(attempts.status, 200, JSON.stringify(attempts.json));
    const list = (attempts.json as Record<string, unknown>).attempts as Array<Record<string, unknown>>;
    assert.ok(list.length >= 5, `attempts=${list.length}`);
    const denied = list.find((a) => a.result === 'DENIED');
    assert.ok(denied, 'no DENIED attempt logged');
    assert.equal(denied.reason, 'OUT_OF_RANGE');
    assert.ok(Number(denied.distance_m) > 1000);
    assert.equal(denied.employee_id, ctx.empReception);
    assert.ok(list.some((a) => a.result === 'ALLOWED'));

    // Receptionist may not read the attempts log.
    const forbidden = await ctx.api('/api/hr/attendance/geofence-attempts', { token: ctx.rec });
    assert.equal(forbidden.status, 403);
  } finally {
    await close();
  }
});

test('board taps skip the scan duplicate window: check-out seconds after check-in is a real OUT (integrator regression)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    // Hotel coords ONLY — the duplicate window stays at its DEFAULT
    // 5 minutes on purpose. Before the fix, the OUT below was
    // swallowed as a duplicate and answered 200 with the old IN event
    // (isDuplicate: true) while nothing was recorded.
    await setSetting(ctx.db, ctx.pid, 'hotel_latitude', String(HOTEL_LAT));
    await setSetting(ctx.db, ctx.pid, 'hotel_longitude', String(HOTEL_LNG));
    await setSetting(ctx.db, ctx.pid, 'hotel_geofence_radius_m', '150');

    const inRes = await ctx.api('/api/board/me/check-in', { method: 'POST', token: ctx.rec, body: INSIDE });
    assert.equal(inRes.status, 200, JSON.stringify(inRes.json));
    assert.equal((inRes.json as Record<string, unknown>).eventType, 'IN');
    assert.equal((inRes.json as Record<string, unknown>).isDuplicate, false);

    const outRes = await ctx.api('/api/board/me/check-out', { method: 'POST', token: ctx.rec, body: INSIDE });
    assert.equal(outRes.status, 200, JSON.stringify(outRes.json));
    assert.equal((outRes.json as Record<string, unknown>).eventType, 'OUT');
    assert.equal((outRes.json as Record<string, unknown>).isDuplicate, false);

    // The OUT really landed: a second check-out now has no open session.
    const outAgain = await ctx.api('/api/board/me/check-out', { method: 'POST', token: ctx.rec, body: INSIDE });
    assert.equal(outAgain.status, 409);
    assert.equal(outAgain.json.error, 'NO_OPEN_SESSION');
  } finally {
    await close();
  }
});

test('geofence: unset hotel location denies with NOT_CONFIGURED (never implicitly allows)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    // Fresh seed: hotel_latitude / hotel_longitude are '' (migration 039 + seed).
    const lat = await ctx.db.prepare(`SELECT setting_value FROM hotel_settings WHERE property_id = ? AND setting_key = 'hotel_latitude'`).get(ctx.pid) as { setting_value: string };
    assert.equal(lat.setting_value, '');
    const res = await ctx.api('/api/board/me/check-in', { method: 'POST', token: ctx.rec, body: INSIDE });
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.equal(res.json.error, 'GEOFENCE_DENIED');
    assert.equal(res.json.reason, 'NOT_CONFIGURED');
    assert.match(String(res.json.message), /لم يحدد المدير موقع الفندق بعد/);
    const attempts = await ctx.api('/api/hr/attendance/geofence-attempts', { token: ctx.mgr });
    const list = (attempts.json as Record<string, unknown>).attempts as Array<Record<string, unknown>>;
    assert.equal(list.length, 1);
    assert.equal(list[0].reason, 'NOT_CONFIGURED');
    assert.equal(list[0].distance_m, null);
  } finally {
    await close();
  }
});

test('checkin-link: 404 before issue, reception can read the link after issue', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const before = await ctx.api(`/api/hr/employees/${ctx.empReception}/checkin-link`, { token: ctx.rec });
    assert.equal(before.status, 404);
    assert.equal(before.json.error, 'NO_ACTIVE_TOKEN');
    const issued = await ctx.api(`/api/hr/employees/${ctx.empReception}/qr-issue`, { method: 'POST', token: ctx.mgr, body: {} });
    assert.equal(issued.status, 200, JSON.stringify(issued.json));
    const link = await ctx.api(`/api/hr/employees/${ctx.empReception}/checkin-link`, { token: ctx.rec });
    assert.equal(link.status, 200, JSON.stringify(link.json));
    assert.match(String(link.json.checkinPath), /^\/check-in\?token=kel1\./);
    assert.ok(link.json.expiresAt);
  } finally {
    await close();
  }
});

// ---------- payslip isolation ----------

async function seedPayslips(ctx: Ctx): Promise<void> {
  const run = await ctx.db
    .prepare(
      `INSERT INTO payroll_runs (property_id, period_month, voucher_number, status, settings_snapshot, prepared_by)
       VALUES (?, '2026-12', 'PAY-2026-0001', 'APPROVED', '{}', ?)`
    )
    .run(ctx.pid, ctx.mgrId);
  const runId = Number(run.lastInsertRowid);
  const ins = ctx.db.prepare(
    `INSERT INTO payroll_entries (property_id, employee_id, period_month, base_salary, bonuses, advances, deductions, net_salary,
       status, created_by, run_id, allowances, overtime_amount, overtime_hours, late_minutes, late_deduction,
       absent_days, absence_deduction, buffet_deduction, advance_installment, gross_salary, present_days, payslip_number, excluded)
     VALUES (?, ?, '2026-12', ?, 0, ?, ?, ?, 'APPROVED', ?, ?, ?, 0, 0, ?, ?, 0, ?, ?, ?, ?, ?, ?, 0)`
  );
  // Placeholders in order: base_salary, advances, deductions,
  // net_salary, created_by, run_id, allowances, late_minutes,
  // late_deduction, absence_deduction, buffet_deduction,
  // advance_installment, gross_salary, present_days, payslip_number.
  // EMP-001: base 9500 + 500 allowances = 10000 gross; -500 advance -200 buffet -25 late = 9275 net.
  await ins.run(ctx.pid, ctx.empReception, 9500, 500, 25, 9275, ctx.mgrId, runId, 500, 25, 25, 0, 200, 500, 10000, 30, 'PAY-2026-0001/E01');
  // EMP-002: plain 7800, no deductions.
  await ins.run(ctx.pid, ctx.empHousekeeping, 7800, 0, 0, 7800, ctx.mgrId, runId, 0, 0, 0, 0, 0, 0, 7800, 30, 'PAY-2026-0001/E02');
}

test('payslip: visible to its owner, isolated from a colleague, hidden when the setting is off', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    await seedPayslips(ctx);

    const own = await ctx.api('/api/board/me/payslip', { token: ctx.rec });
    assert.equal(own.status, 200, JSON.stringify(own.json));
    const slip = (own.json as Record<string, unknown>).payslip as Record<string, unknown>;
    assert.equal((slip.employee as Record<string, unknown>).id, ctx.empReception);
    assert.equal((slip.line as Record<string, unknown>).net_salary, 9275);
    assert.deepEqual(slip.deductions, { advance: 500, buffet: 200, absence: 0, late: 25, total: 725 });

    // A colleague gets HER OWN payslip, never the receptionist's.
    const colleague = await ctx.api('/api/board/me/payslip', { token: ctx.hk });
    assert.equal(colleague.status, 200, JSON.stringify(colleague.json));
    const cslip = (colleague.json as Record<string, unknown>).payslip as Record<string, unknown>;
    assert.equal((cslip.employee as Record<string, unknown>).id, ctx.empHousekeeping);
    assert.equal((cslip.line as Record<string, unknown>).net_salary, 7800);

    // Setting off: hidden from everyone (including the owner).
    await setSetting(ctx.db, ctx.pid, 'hr_employee_sees_own_salary', '0');
    const hiddenOwn = await ctx.api('/api/board/me/payslip', { token: ctx.rec });
    assert.equal(hiddenOwn.status, 403);
    assert.equal(hiddenOwn.json.error, 'SALARY_HIDDEN');
    const hiddenCol = await ctx.api('/api/board/me/payslip', { token: ctx.hk });
    assert.equal(hiddenCol.status, 403);

    // Setting back on: visible again.
    await setSetting(ctx.db, ctx.pid, 'hr_employee_sees_own_salary', '1');
    const visible = await ctx.api('/api/board/me/payslip', { token: ctx.rec });
    assert.equal(visible.status, 200);
  } finally {
    await close();
  }
});

test('payslip: 404 when the employee has no payroll line yet', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const res = await ctx.api('/api/board/me/payslip', { token: ctx.rec });
    assert.equal(res.status, 404);
    assert.equal(res.json.error, 'NO_PAYSLIP');
  } finally {
    await close();
  }
});

// ---------- QR-token board check-in ----------

test('token check-in: token-only works inside the geofence; expired/revoked tokens refused; token/user mismatch 403', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    await setGeofence(ctx);
    const issued = await ctx.api(`/api/hr/employees/${ctx.empReception}/qr-issue`, { method: 'POST', token: ctx.mgr, body: {} });
    assert.equal(issued.status, 200, JSON.stringify(issued.json));
    const token = String((issued.json as Record<string, unknown>).token);
    assert.match(token, /^kel1\./);

    // No Authorization header at all — the token IS the credential.
    const inRes = await ctx.api('/api/board/me/check-in', { method: 'POST', body: { ...INSIDE, token } });
    assert.equal(inRes.status, 200, JSON.stringify(inRes.json));
    assert.equal((inRes.json as Record<string, unknown>).eventType, 'IN');
    const outRes = await ctx.api('/api/board/me/check-out', { method: 'POST', body: { ...INSIDE, token } });
    assert.equal(outRes.status, 200, JSON.stringify(outRes.json));

    // Crafted token with a past expiry (same version, valid signature).
    const version = (await ctx.db.prepare('SELECT qr_token_version FROM employees WHERE id = ?').get(ctx.empReception) as { qr_token_version: number }).qr_token_version;
    const expired = buildQrToken({ v: 1, eid: ctx.empReception, ver: version, exp: new Date(Date.now() - 3600_000).toISOString() });
    const expRes = await ctx.api('/api/board/me/check-in', { method: 'POST', body: { ...INSIDE, token: expired } });
    assert.equal(expRes.status, 401);
    assert.equal(expRes.json.error, 'INVALID_QR');

    // Revoked token refused.
    const revoked = await ctx.api(`/api/hr/employees/${ctx.empReception}/qr-revoke`, { method: 'POST', token: ctx.mgr, body: {} });
    assert.equal(revoked.status, 200, JSON.stringify(revoked.json));
    const revRes = await ctx.api('/api/board/me/check-in', { method: 'POST', body: { ...INSIDE, token } });
    assert.equal(revRes.status, 401);
    assert.equal(revRes.json.error, 'INVALID_QR');

    // Token of another employee + a different logged-in user → 403.
    const issuedHk = await ctx.api(`/api/hr/employees/${ctx.empHousekeeping}/qr-issue`, { method: 'POST', token: ctx.mgr, body: {} });
    assert.equal(issuedHk.status, 200, JSON.stringify(issuedHk.json));
    const hkToken = String((issuedHk.json as Record<string, unknown>).token);
    const mismatch = await ctx.api('/api/board/me/check-in', {
      method: 'POST',
      token: ctx.rec,
      body: { ...INSIDE, token: hkToken }
    });
    assert.equal(mismatch.status, 403);
    assert.equal(mismatch.json.error, 'TOKEN_USER_MISMATCH');
  } finally {
    await close();
  }
});

// ---------- manual attendance audit ----------

test('manual attendance records who/when/why in audit_logs (manual entry + correction)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    await setSetting(ctx.db, ctx.pid, 'hr_scan_duplicate_window_minutes', '0');
    const today = new Date().toISOString().slice(0, 10);
    const now = new Date().toISOString();

    const corrected = await ctx.api('/api/hr/attendance/correct', {
      method: 'POST',
      token: ctx.mgr,
      body: { employeeId: ctx.empBuffet, eventDate: today, eventType: 'IN', eventAt: now, reason: 'تصحيح اختبار التدقيق' }
    });
    assert.equal(corrected.status, 200, JSON.stringify(corrected.json));
    const corrRow = await ctx.db
      .prepare(`SELECT * FROM attendance_events WHERE id = ?`)
      .get(Number((corrected.json as Record<string, unknown>).event ? ((corrected.json as Record<string, unknown>).event as Record<string, unknown>).id : 0)) as Record<string, unknown> | undefined;
    assert.ok(corrRow, 'corrected event row missing');
    assert.equal(corrRow.verified_by, ctx.mgrId);
    assert.equal(corrRow.verification_note, 'تصحيح اختبار التدقيق');
    assert.equal(corrRow.is_correction, 1);
    const corrAudit = await ctx.db
      .prepare(`SELECT * FROM audit_logs WHERE action = 'ATTENDANCE_CORRECTED' AND entity_id = ?`)
      .get(String(corrRow.id)) as Record<string, unknown> | undefined;
    assert.ok(corrAudit, 'no ATTENDANCE_CORRECTED audit row');
    assert.equal(corrAudit.user_id, ctx.mgrId);
    assert.match(String(corrAudit.reason), /تصحيح اختبار التدقيق/);

    const manual = await ctx.api('/api/hr/attendance/manual', {
      method: 'POST',
      token: ctx.rec,
      body: { employeeId: ctx.empBuffet, eventType: 'OUT', reason: 'بصمة معطلة' }
    });
    assert.equal(manual.status, 200, JSON.stringify(manual.json));
    const manEvent = (manual.json as Record<string, unknown>).event as Record<string, unknown>;
    const manRow = await ctx.db.prepare(`SELECT * FROM attendance_events WHERE id = ?`).get(Number(manEvent.id)) as Record<string, unknown>;
    const recId = (await ctx.db.prepare(`SELECT id FROM users WHERE username = 'reception'`).get() as { id: number }).id;
    assert.equal(manRow.recorded_by, recId);
    assert.match(String(manRow.notes), /بصمة معطلة/);
    const manAudit = await ctx.db
      .prepare(`SELECT * FROM audit_logs WHERE action = 'ATTENDANCE_MANUAL_RECORDED' AND entity_id = ?`)
      .get(String(manEvent.id)) as Record<string, unknown> | undefined;
    assert.ok(manAudit, 'no ATTENDANCE_MANUAL_RECORDED audit row');
    assert.equal(manAudit.user_id, recId);
  } finally {
    await close();
  }
});
