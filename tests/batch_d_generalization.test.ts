import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { cairoDateString, cairoMinutesOfDay, getHrSettings, parseCairoTimestamp, validTimezone } from '../server/services/hrService.ts';
import { computeMonthAttendance, resolveTodayStatus } from '../server/services/attendanceService.ts';

/**
 * Batch D — generalization / HR polish:
 * 1. Payroll/advance/leave approval currency = settings base currency
 *    (SAR hotel must not get EGP approvals).
 * 2. tax_default_on setting (default OFF) round-trips; wizard/edit
 *    start ticked only when the hotel enabled it.
 * 3. Reports title + assistant greeting use the hotel name from
 *    settings, not a hard-coded «فندق كيلاني».
 * 4. Seed duplicate-punch window = 15; rest-day punch is «داخل الآن»
 *    and never late; presentDays (paid) split from workedDays.
 * 6. HR attendance timezone from settings (default Africa/Cairo).
 */

async function bootFresh() {
  const dbPath = path.resolve(`./data/kelany-batchd-${Date.now()}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
    }
  };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close };
}

function makeApi(baseUrl: string) {
  return async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, any> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}

test('pure: timezone helpers honour settings zone, Cairo default, bad zone falls back', () => {
  // 21:30Z = 23:30 Cairo (UTC+2) but 00:30 next day Riyadh (UTC+3).
  assert.equal(cairoDateString('2026-12-22T21:30:00Z'), '2026-12-22');
  assert.equal(cairoDateString('2026-12-22T21:30:00Z', 'Asia/Riyadh'), '2026-12-23');
  assert.equal(cairoMinutesOfDay('2026-12-22T21:30:00Z', 'Asia/Riyadh'), 30);
  assert.equal(cairoMinutesOfDay('2026-12-22T21:30:00Z'), 23 * 60 + 30);
  assert.equal(parseCairoTimestamp('2026-12-22T08:00', 'Asia/Riyadh').toISOString(), '2026-12-22T05:00:00.000Z');
  assert.equal(parseCairoTimestamp('2026-12-22T08:00').toISOString(), '2026-12-22T06:00:00.000Z');
  assert.equal(validTimezone('Not/AZone'), 'Africa/Cairo');
  assert.equal(validTimezone(''), 'Africa/Cairo');
});

test('pure: rest-day open punch is inside-now, never hidden behind rest', () => {
  const tpl = { code: 'MORNING', labelAr: 'صباحي', start: '08:00', end: '16:00', secondStart: '', secondEnd: '', graceMinutes: 15, flexible: false };
  // 19:00 — past shift end + buffer: normally «نسي الخروج».
  const normal = resolveTodayStatus({ dayStatus: 'PRESENT', checkInAt: 'x', checkOutAt: null, tpl, nowMinutes: 19 * 60 });
  assert.equal(normal.missingCheckout, true);
  const rest = resolveTodayStatus({ dayStatus: 'PRESENT', checkInAt: 'x', checkOutAt: null, tpl, nowMinutes: 19 * 60, restDayWorked: true });
  assert.equal(rest.insideNow, true);
  assert.equal(rest.missingCheckout, false);
  const restStatus = resolveTodayStatus({ dayStatus: 'REST', checkInAt: 'x', checkOutAt: null, tpl, nowMinutes: 19 * 60 });
  assert.equal(restStatus.insideNow, true);
  const restNoPunch = resolveTodayStatus({ dayStatus: 'REST', checkInAt: null, checkOutAt: null, tpl, nowMinutes: 600 });
  assert.deepEqual(restNoPunch, { status: 'REST', missingCheckout: false, insideNow: false });
});

test('source: tax_default_on wiring, reports/assistant hotel name, paid-days labels', () => {
  const read = (p: string) => fs.readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
  const wizard = read('src/components/reservations/BookingWizardModal.tsx');
  assert.ok(wizard.includes('taxDefaultOn'), 'wizard reads taxDefaultOn');
  assert.ok(wizard.includes('setApplyTax(false)'), 'wizard resets tax on open');
  const edit = read('src/components/reservations/BookingEditModal.tsx');
  assert.ok(edit.includes('taxDefaultOn'), 'edit reads taxDefaultOn');
  const settingsPage = read('src/pages/SettingsPage.tsx');
  assert.ok(settingsPage.includes('tax_default_on'), 'settings page exposes tax_default_on');
  const reports = read('src/pages/ReportsPage.tsx');
  assert.ok(!reports.includes('فندق كيلاني'), 'reports title not hard-coded');
  assert.ok(reports.includes('property?.name_ar'), 'reports title from property');
  const assistant = read('server/services/assistantService.ts');
  assert.ok(assistant.includes('hotelNameAr(db, pid)'), 'assistant greeting hotel name from settings');
  assert.ok(!assistant.includes('شريكك في كيلاني'), 'greeting not hard-coded');
  const payrollPage = read('src/pages/HrPayrollPage.tsx');
  assert.ok(payrollPage.includes('أيام مدفوعة (حضور + راحة + إجازة مدفوعة)'), 'payroll paid-days label clarifies split');
});

test('live: SAR approvals, tax_default_on round-trip, duplicate window 15, tz + rest-day split', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const hr = await loginAs(api, 'hr');
    const db = getDb();
    const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
    const svcDb = db as unknown as Parameters<typeof getHrSettings>[0];

    // --- seed defaults: duplicate window 15, tax_default_on OFF ---
    const settings0 = await api('/api/settings', { token: mgr });
    assert.equal(settings0.status, 200);
    assert.equal(settings0.json.settings.hr_scan_duplicate_window_minutes, '15');
    assert.equal(settings0.json.settings.tax_default_on, '0');
    assert.equal(settings0.json.taxPolicy.taxDefaultOn, false);
    assert.equal((await getHrSettings(svcDb, pid)).duplicateWindowMinutes, 15);
    assert.equal((await getHrSettings(svcDb, pid)).timezone, 'Africa/Cairo');

    // --- rest-day worked: present, not late, worked/paid split ---
    const emp = db.prepare("SELECT id FROM employees WHERE property_id = ? AND employee_code = 'EMP-001'").get(pid) as { id: number };
    db.prepare("UPDATE employees SET leave_policy = 'WEEKLY', leave_weekly_rest_days = 1, leave_rest_weekday = 5, shift_name = 'MORNING' WHERE id = ?").run(emp.id);
    // Friday 2026-11-06, punched 11:00 Cairo (would be 165 min "late"
    // against the 08:00 shift if rest-day work counted as late).
    db.prepare(
      `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method)
       VALUES (?, ?, '2026-11-06T09:00:00.000Z', '2026-11-06', 'IN', 'FINGERPRINT')`
    ).run(pid, emp.id);
    const att = await computeMonthAttendance(svcDb, pid, emp.id, '2026-11');
    const friday = att.days.find((d) => d.date === '2026-11-06')!;
    assert.equal(friday.status, 'PRESENT');
    assert.equal(friday.restDayWorked, true);
    assert.equal(friday.lateMinutes, 0, 'rest-day work is never late');
    assert.equal(att.workedDays, 1);
    // Paid days = worked(1) + other Fridays rest (13,20,27) = 4.
    assert.equal(att.restDays, 3);
    assert.equal(att.presentDays, 4, 'presentDays = paid (worked + rest + paid leave)');

    // --- become a SAR / Riyadh hotel ---
    db.prepare("UPDATE properties SET currency = 'SAR', timezone = 'Asia/Riyadh', name_ar = 'فندق الاختبار' WHERE id = ?").run(pid);
    assert.equal((await getHrSettings(svcDb, pid)).timezone, 'Asia/Riyadh');

    // tax_default_on ON round-trips through the settings API.
    const put = await api('/api/settings', { method: 'PUT', token: mgr, body: { settings: { tax_default_on: '1' } } });
    assert.equal(put.status, 200, JSON.stringify(put.json));
    const settings1 = await api('/api/settings', { token: mgr });
    assert.equal(settings1.json.settings.tax_default_on, '1');
    assert.equal(settings1.json.taxPolicy.taxDefaultOn, true);
    const putBad = await api('/api/settings', { method: 'PUT', token: mgr, body: { settings: { tax_default_on: 'maybe' } } });
    assert.notEqual(putBad.status, 200, 'invalid tax_default_on rejected');

    // Advance approval in SAR (earned cap off for this scenario).
    db.prepare(
      `INSERT INTO hotel_settings (property_id, setting_key, setting_value) VALUES (?, 'hr_advance_earned_cap_enabled', '0')
       ON CONFLICT(property_id, setting_key) DO UPDATE SET setting_value = '0'`
    ).run(pid);
    const adv = await api('/api/hr/advances', {
      method: 'POST', token: hr,
      body: { employeeId: emp.id, amount: 500, installments: 1, reason: 'سلفة اختبار عملة' }
    });
    assert.equal(adv.status, 201, JSON.stringify(adv.json));

    // Leave approval in SAR.
    const future = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    const leave = await api('/api/hr/leaves', {
      method: 'POST', token: mgr,
      body: { employeeId: emp.id, leaveType: 'ANNUAL', startDate: future, endDate: future, reason: 'اختبار عملة' }
    });
    assert.equal(leave.status, 201, JSON.stringify(leave.json));

    // Payroll approval in SAR.
    const month = new Date().toISOString().slice(0, 7);
    const runRes = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: month } });
    assert.equal(runRes.status, 201, JSON.stringify(runRes.json));
    const sub = await api(`/api/hr/payroll/runs/${runRes.json.run.id}/submit`, { method: 'POST', token: hr });
    assert.equal(sub.status, 200, JSON.stringify(sub.json));

    const approvals = db.prepare(
      `SELECT operation_type, currency FROM approval_requests
       WHERE property_id = ? AND operation_type IN ('SALARY_ADVANCE', 'LEAVE_REQUEST', 'PAYROLL_RUN')`
    ).all(pid) as Array<{ operation_type: string; currency: string }>;
    assert.equal(approvals.length, 3, JSON.stringify(approvals));
    for (const a of approvals) {
      assert.equal(a.currency, 'SAR', `${a.operation_type} approval must be SAR, not EGP`);
    }
  } finally {
    await close();
  }
});
