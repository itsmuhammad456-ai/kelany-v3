import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import { computeMonthAttendance } from '../server/services/attendanceService.ts';

/**
 * Migration 057: per-employee leave policies + shift types.
 * Synthetic employees only. November 2026 = 30 days, Fridays
 * 6/13/20/27. Cairo = UTC+2, so 08:00 Cairo = 06:00Z.
 */

async function bootFresh() {
  const dbPath = path.resolve(`./data/kelany-leave-shifts-${Date.now()}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      closeDatabase();
      for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
    }
  };
}

test('leave policies + shift types drive absence, late and hours', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'manager', password: 'Kelany@2026' })
    }).then((r) => r.json()) as any;
    const mgr = String(login.token);
    const mk = async (code: string, extra: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/api/hr/employees`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mgr}` },
        body: JSON.stringify({
          employeeCode: code, fullName: `موظف اختبار ${code}`, department: 'اختبار',
          jobTitle: 'اختبار', hireDate: '2026-01-01', baseSalary: 3000, ...extra
        })
      });
      const json = await res.json() as any;
      assert.equal(res.status, 201, JSON.stringify(json));
      return Number(json.employee.id);
    };
    const db = getDb();
    const pid = 1;
    const punch = async (empId: number, date: string, inUtc: string, outUtc: string) => {
      for (const [type, at] of [['IN', inUtc], ['OUT', outUtc]] as const) {
        await db.prepare(
          `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method)
           VALUES (?, ?, ?, ?, ?, 'FINGERPRINT')`
        ).run(pid, empId, at, new Date(Date.parse(at) + 2 * 3600000).toISOString().slice(0, 10), type);
      }
      void date;
    };
    const presentExcept = async (empId: number, skip: Set<number>) => {
      for (let d = 1; d <= 30; d++) {
        if (skip.has(d)) continue;
        const dd = String(d).padStart(2, '0');
        await punch(empId, dd, `2026-11-${dd}T06:00:00.000Z`, `2026-11-${dd}T14:00:00.000Z`);
      }
    };
    const fridays = new Set([6, 13, 20, 27]);

    // WEEKLY rest Friday: 26 present + 4 rest = 0 absence.
    const weekly = await mk('LS-W', { shiftName: 'MORNING', leavePolicy: 'WEEKLY', leaveWeeklyRestDays: 1, leaveRestWeekday: 5 });
    await presentExcept(weekly, fridays);
    let att = await computeMonthAttendance(db, pid, weekly, '2026-11');
    assert.equal(att.presentDays, 30);
    assert.equal(att.restDays, 4);
    assert.equal(att.absentDays, 0);

    // MONTHLY_DAYS N=4: same pattern = 0 absence, balance used 4/4.
    const monthly4 = await mk('LS-M4', { shiftName: 'MORNING', leavePolicy: 'MONTHLY_DAYS', leaveMonthlyDays: 4 });
    await presentExcept(monthly4, fridays);
    att = await computeMonthAttendance(db, pid, monthly4, '2026-11');
    assert.equal(att.absentDays, 0);
    assert.equal(att.leaveUsed, 4);
    assert.equal(att.leaveRemaining, 0);

    // MONTHLY_DAYS N=8 (per-employee number): 22 present + 8 leave = 0 absence.
    const monthly8 = await mk('LS-M8', { shiftName: 'EVENING', leavePolicy: 'MONTHLY_DAYS', leaveMonthlyDays: 8 });
    await presentExcept(monthly8, new Set([1, 2, 3, 4, 5, 6, 7, 8]));
    att = await computeMonthAttendance(db, pid, monthly8, '2026-11');
    assert.equal(att.leaveAllowance, 8);
    assert.equal(att.leaveUsed, 8);
    assert.equal(att.absentDays, 0);
    // One more non-attendance day beyond the 8 would deduct: verify
    // via a 9th skipped day on a second employee with N=8.
    const monthly8b = await mk('LS-M8B', { shiftName: 'MORNING', leavePolicy: 'MONTHLY_DAYS', leaveMonthlyDays: 8 });
    await presentExcept(monthly8b, new Set([1, 2, 3, 4, 5, 6, 7, 8, 9]));
    att = await computeMonthAttendance(db, pid, monthly8b, '2026-11');
    assert.equal(att.absentDays, 1);

    // NONE: 26 present + 4 non-attendance = 4 absence deducted.
    const none = await mk('LS-N', { shiftName: 'MORNING', leavePolicy: 'NONE' });
    await presentExcept(none, fridays);
    att = await computeMonthAttendance(db, pid, none, '2026-11');
    assert.equal(att.absentDays, 4);
    assert.equal(att.restDays, 0);

    // NIGHT crossing midnight: IN 22:30 Cairo Nov 2, OUT 06:00 Nov 3
    // counts on Nov 2; an IN at 01:30 Cairo Nov 4 belongs to Nov 3.
    const night = await mk('LS-NIGHT', { shiftName: 'NIGHT', leavePolicy: 'NONE' });
    await punch(night, '02', '2026-11-02T20:30:00.000Z', '2026-11-03T04:00:00.000Z');
    await punch(night, '03', '2026-11-03T23:30:00.000Z', '2026-11-04T04:00:00.000Z');
    att = await computeMonthAttendance(db, pid, night, '2026-11');
    assert.equal(att.days.find((d) => d.date === '2026-11-02')?.status, 'LATE'); // 22:30, grace to 22:15
    assert.equal(att.days.find((d) => d.date === '2026-11-02')?.lateMinutes, 15);
    assert.notEqual(att.days.find((d) => d.date === '2026-11-03')?.status, 'ABSENT');
    assert.equal(att.days.find((d) => d.date === '2026-11-04')?.status, 'ABSENT');

    // SPLIT: two sessions merge, hours sum, second-period late counts.
    const split = await mk('LS-SPLIT', { shiftName: 'SPLIT', leavePolicy: 'NONE' });
    await punch(split, '02', '2026-11-02T06:00:00.000Z', '2026-11-02T10:00:00.000Z'); // 08-12 Cairo
    await punch(split, '02', '2026-11-02T14:30:00.000Z', '2026-11-02T18:00:00.000Z'); // 16:30-20 Cairo
    att = await computeMonthAttendance(db, pid, split, '2026-11');
    const splitDay = att.days.find((d) => d.date === '2026-11-02');
    assert.equal(splitDay?.workedHours, 7.5);
    assert.equal(splitDay?.lateMinutes, 15); // 16:30 vs 16:00+15 grace

    // FLEXIBLE: hours counted, never late.
    const flex = await mk('LS-FLEX', { shiftName: 'FLEXIBLE', leavePolicy: 'NONE' });
    await punch(flex, '02', '2026-11-02T09:00:00.000Z', '2026-11-02T15:00:00.000Z'); // 11-17 Cairo
    att = await computeMonthAttendance(db, pid, flex, '2026-11');
    const flexDay = att.days.find((d) => d.date === '2026-11-02');
    assert.equal(flexDay?.status, 'PRESENT');
    assert.equal(flexDay?.lateMinutes, 0);
    assert.equal(flexDay?.workedHours, 6);

    // Leave-balance endpoint reflects the employee's own number.
    const bal = await fetch(`${baseUrl}/api/hr/employees/${monthly8}/leave-balance?month=2026-11`, {
      headers: { Authorization: `Bearer ${mgr}` }
    }).then((r) => r.json()) as any;
    assert.equal(bal.allowance, 8);
    assert.equal(bal.used, 8);
    assert.equal(bal.remaining, 0);
  } finally {
    await close();
  }
});
