import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import { setSetting } from '../server/services/fxService.ts';

// Employee board acceptance tests. Attendance is fingerprint device
// + manager manual only — QR/self check-in removed 2026-12-22.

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
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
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

// ---------- board flow ----------

test('board/me: shape, arrivals/departures/collections, own attendance + absence', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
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

test('QR attendance removed: no self check-in, no scan, no employee QR endpoints', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    for (const [method, url] of [
      ['POST', '/api/board/me/check-in'],
      ['POST', '/api/board/me/check-out'],
      ['GET', '/api/board/check-in/verify?token=x'],
      ['POST', '/api/hr/attendance/scan'],
      ['GET', '/api/hr/attendance/geofence-attempts'],
      ['POST', `/api/hr/employees/${ctx.empReception}/qr-issue`],
      ['POST', `/api/hr/employees/${ctx.empReception}/qr-revoke`],
      ['GET', `/api/hr/employees/${ctx.empReception}/qr-card`],
      ['GET', `/api/hr/employees/${ctx.empReception}/checkin-link`]
    ] as const) {
      const res = await ctx.api(url, { method, token: ctx.mgr, body: method === 'POST' ? {} : undefined });
      assert.equal(res.status, 404, `${method} ${url} should be gone, got ${res.status}`);
    }
    // Board itself still works read-only.
    const board = await ctx.api('/api/board/me', { token: ctx.rec });
    assert.equal(board.status, 200);
    // Scan/geofence permissions and QR settings are gone after migration 060.
    const perms = await ctx.db.prepare(
      `SELECT code FROM permissions WHERE code IN ('hr.attendance.scan','hr.geofence.view','hr.geofence.manage')`
    ).all() as unknown[];
    assert.equal(perms.length, 0);
    const settings = await ctx.db.prepare(
      `SELECT setting_key FROM hotel_settings WHERE setting_key IN ('hr_qr_token_days','hr_self_scan_enabled','hotel_latitude','hotel_longitude','hotel_geofence_radius_m')`
    ).all() as unknown[];
    assert.equal(settings.length, 0);
  } finally {
    await close();
  }
});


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
      token: ctx.mgr,
      body: { employeeId: ctx.empBuffet, eventType: 'OUT', reason: 'بصمة معطلة' }
    });
    assert.equal(manual.status, 200, JSON.stringify(manual.json));
    const manEvent = (manual.json as Record<string, unknown>).event as Record<string, unknown>;
    const manRow = await ctx.db.prepare(`SELECT * FROM attendance_events WHERE id = ?`).get(Number(manEvent.id)) as Record<string, unknown>;
    const recId = (await ctx.db.prepare(`SELECT id FROM users WHERE username = 'reception'`).get() as { id: number }).id;
    assert.equal(manRow.recorded_by, ctx.mgrId);
    assert.match(String(manRow.notes), /بصمة معطلة/);
    const manAudit = await ctx.db
      .prepare(`SELECT * FROM audit_logs WHERE action = 'ATTENDANCE_MANUAL_RECORDED' AND entity_id = ?`)
      .get(String(manEvent.id)) as Record<string, unknown> | undefined;
    assert.ok(manAudit, 'no ATTENDANCE_MANUAL_RECORDED audit row');
    assert.equal(manAudit.user_id, ctx.mgrId);
  } finally {
    await close();
  }
});
