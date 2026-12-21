import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import { computeSalaryLine, getHrSettings } from '../server/services/hrService.ts';
import { extraShiftPayAmount } from '../server/services/extraShiftService.ts';

/**
 * Editable attendance/payroll policies (2026-12-21): defaults must
 * reproduce the old hard-coded numbers exactly (basic 3000, absent 4,
 * late 30min → net 2585), and changing divisor / multiplier /
 * rounding / early-departure must change the calculation.
 */
test('hr policies: defaults reproduce 2585; editable rules change pay; settings PUT + audit', async () => {
  const dbPath = path.resolve(`./data/kelany-hr-policies-${Date.now()}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const db = getDb();
    const s = await getHrSettings(db, 1);
    // Defaults = old hard-coded behaviour.
    assert.equal(s.workdaysPerMonth, 30);
    assert.equal(s.lateGraceMinutes, 15);
    assert.equal(s.minRestHours, 8);
    assert.equal(s.standardShiftHours, 8);
    assert.equal(s.earlyDepartureEnabled, false);
    assert.equal(s.salaryRounding, 'cent');

    const base = {
      baseSalary: 3000, allowances: 0, overtimeHours: 0,
      lateDays: [{ minutes: 30 }], absentDays: 4,
      advanceInstallment: 0, buffetBalance: 0, settings: s
    };
    // 3000 − 4×100 absence − 30×0.5 late = 2585.
    assert.equal(computeSalaryLine(base).net, 2585);
    // Divisor 26 → absence 4×(3000/26)=461.54 → net 2523.46.
    assert.equal(computeSalaryLine({ ...base, settings: { ...s, workdaysPerMonth: 26 } }).net, 2523.46);
    // Extra-shift multiplier editable: 1×100 → 1.5×100.
    assert.equal(extraShiftPayAmount(s, 3000), 100);
    assert.equal(extraShiftPayAmount({ ...s, extraShiftMultiplier: 1.5 }, 3000), 150);
    // Rounding policy: nearest 5 → 2585 stays, 2583 → 2585.
    const odd = { ...base, lateDays: [{ minutes: 34 }] }; // 3000−400−17=2583
    assert.equal(computeSalaryLine(odd).net, 2583);
    assert.equal(computeSalaryLine({ ...odd, settings: { ...s, salaryRounding: 'five' as const } }).net, 2585);
    // Early departure off by default; on: 60min × 0.5 = −30.
    const early = { ...base, earlyDays: [{ minutes: 60 }] };
    assert.equal(computeSalaryLine(early).net, 2585);
    assert.equal(computeSalaryLine({ ...early, settings: { ...s, earlyDepartureEnabled: true } }).net, 2555);

    // Settings PUT persists new policy keys and audits old/new.
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'manager', password: 'Kelany@2026' })
    }).then((r) => r.json()) as any;
    const put = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
      body: JSON.stringify({ settings: { hr_min_rest_hours: '10', hr_salary_rounding: 'five', hr_overtime_enabled: 'true' } })
    });
    assert.equal(put.status, 200, await put.clone().text());
    const after = await getHrSettings(db, 1);
    assert.equal(after.minRestHours, 10);
    assert.equal(after.salaryRounding, 'five');
    assert.equal(after.overtimeEnabled, true);
    const audit = await db.prepare(
      `SELECT before_json, after_json FROM audit_logs WHERE action = 'SETTINGS_UPDATED' ORDER BY id DESC LIMIT 1`
    ).get() as { before_json: string; after_json: string };
    assert.ok(audit.after_json.includes('hr_min_rest_hours'), 'audit after carries KV changes');
    assert.ok(audit.before_json.includes('settings'), 'audit before carries KV values');
    // Invalid policy value rejected.
    const bad = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${login.token}` },
      body: JSON.stringify({ settings: { hr_salary_rounding: 'bogus' } })
    });
    assert.equal(bad.status, 400);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const suf of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + suf)) fs.unlinkSync(dbPath + suf);
  }
});
