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
 * Migration 058: shift coverage (الوردية الإضافية).
 * Synthetic employees only. November 2026 = 30 days, Fridays
 * 6/13/20/27, Mondays 2/9/16/23/30. Cairo = UTC+2.
 * Basic 3000 ÷ 30 = 100/day. Covering one evening shift at the
 * default multiplier 1.0 pays +100; the absent colleague loses 100
 * unless the day is his rest day (then 0) — coverage never erases
 * absence. Pending rows never reach payroll.
 */

async function bootFresh() {
  const dbPath = path.resolve(`./data/kelany-extra-shifts-${Date.now()}.db`);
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

test('extra shifts: coverage pay, absence kept, approval gate, multiplier, night differential', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const login = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'manager', password: 'Kelany@2026' })
    }).then((r) => r.json()) as any;
    const mgr = String(login.token);
    const api = async (p: string, opts: { method?: string; body?: unknown } = {}) => {
      const res = await fetch(`${baseUrl}${p}`, {
        method: opts.method || 'GET',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mgr}` },
        body: opts.body ? JSON.stringify(opts.body) : undefined
      });
      return { status: res.status, json: await res.json() as any };
    };
    const mk = async (code: string, extra: Record<string, unknown>) => {
      const { status, json } = await api('/api/hr/employees', {
        method: 'POST',
        body: {
          employeeCode: code, fullName: `موظف اختبار ${code}`, department: 'اختبار',
          jobTitle: 'اختبار', hireDate: '2026-01-01', baseSalary: 3000, ...extra
        }
      });
      assert.equal(status, 201, JSON.stringify(json));
      return Number(json.employee.id);
    };
    const db = getDb();
    const pid = 1;
    const punch = async (empId: number, inUtc: string, outUtc: string) => {
      for (const [type, at] of [['IN', inUtc], ['OUT', outUtc]] as const) {
        await db.prepare(
          `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method)
           VALUES (?, ?, ?, ?, ?, 'FINGERPRINT')`
        ).run(pid, empId, at, new Date(Date.parse(at) + 2 * 3600000).toISOString().slice(0, 10), type);
      }
    };
    const fridays = new Set([6, 13, 20, 27]);
    const mondays = new Set([2, 9, 16, 23, 30]);
    const mornings = async (empId: number, skip: Set<number>) => {
      for (let d = 1; d <= 30; d++) {
        if (skip.has(d)) continue;
        const dd = String(d).padStart(2, '0');
        await punch(empId, `2026-11-${dd}T06:00:00.000Z`, `2026-11-${dd}T14:00:00.000Z`); // 08-16 Cairo
      }
    };
    const evenings = async (empId: number, skip: Set<number>) => {
      for (let d = 1; d <= 30; d++) {
        if (skip.has(d)) continue;
        const dd = String(d).padStart(2, '0');
        await punch(empId, `2026-11-${dd}T14:00:00.000Z`, `2026-11-${dd}T22:00:00.000Z`); // 16-24 Cairo
      }
    };

    // Cover (morning) + absent colleague (evening, rest Friday).
    // Mon Nov 2: colleague absent, cover works morning AND evening.
    const cover = await mk('XS-COVER', { shiftName: 'MORNING', leavePolicy: 'WEEKLY', leaveWeeklyRestDays: 1, leaveRestWeekday: 5 });
    const absent = await mk('XS-ABSENT', { shiftName: 'EVENING', leavePolicy: 'WEEKLY', leaveWeeklyRestDays: 1, leaveRestWeekday: 5 });
    await mornings(cover, fridays);
    await punch(cover, '2026-11-02T14:00:00.000Z', '2026-11-02T22:00:00.000Z');
    await evenings(absent, new Set([...fridays, 2]));

    // Rest-day pair: colleague rests Mondays; cover2 covers Mon Nov 9.
    const cover2 = await mk('XS-COVER2', { shiftName: 'MORNING', leavePolicy: 'WEEKLY', leaveWeeklyRestDays: 1, leaveRestWeekday: 5 });
    const resting = await mk('XS-REST', { shiftName: 'EVENING', leavePolicy: 'WEEKLY', leaveWeeklyRestDays: 1, leaveRestWeekday: 1 });
    await mornings(cover2, fridays);
    await evenings(resting, mondays);

    // Night employee for the differential (default 0 = no change).
    const night = await mk('XS-NIGHT', { shiftName: 'NIGHT', leavePolicy: 'WEEKLY', leaveWeeklyRestDays: 1, leaveRestWeekday: 5 });
    for (let d = 1; d <= 30; d++) {
      if (fridays.has(d)) continue;
      const dd = String(d).padStart(2, '0');
      const next = d === 30 ? '2026-12-01' : `2026-11-${String(d + 1).padStart(2, '0')}`;
      await punch(night, `2026-11-${dd}T20:00:00.000Z`, `${next}T04:00:00.000Z`); // 22-06 Cairo
    }

    // Auto-detection finds the Nov 2 evening block as PENDING, cost
    // 100 shown before approval, covered-for guessed as the absentee.
    const detect = await api('/api/hr/extra-shifts/detect', { method: 'POST', body: { month: '2026-11' } });
    assert.equal(detect.status, 200, JSON.stringify(detect.json));
    assert.equal(detect.json.created, 1, JSON.stringify(detect.json));
    let list = (await api('/api/hr/extra-shifts?month=2026-11')).json.extraShifts as any[];
    assert.equal(list.length, 1);
    assert.equal(list[0].employee_id, cover);
    assert.equal(list[0].covered_for_employee_id, absent);
    assert.equal(list[0].shift_code, 'EVENING');
    assert.equal(list[0].status, 'PENDING');
    assert.equal(Number(list[0].pay_amount), 100);

    // Manual coverage for the rest-day colleague (Mon Nov 9).
    const manual = await api('/api/hr/extra-shifts', {
      method: 'POST',
      body: { employeeId: cover2, coveredForEmployeeId: resting, workDate: '2026-11-09', shiftCode: 'EVENING', reason: 'تغطية يوم راحة زميل المسائي' }
    });
    assert.equal(manual.status, 201, JSON.stringify(manual.json));
    assert.equal(Number(manual.json.extraShift.pay_amount), 100);

    // Payroll before approval: pending extra shifts pay NOTHING.
    const runRes = await api('/api/hr/payroll/runs', { method: 'POST', body: { periodMonth: '2026-11' } });
    assert.equal(runRes.status, 201, JSON.stringify(runRes.json));
    const runId = Number(runRes.json.run?.id ?? runRes.json.id);
    const lineOf = async (empId: number) => {
      const detail = (await api(`/api/hr/payroll/runs/${runId}`)).json;
      const lines = detail.lines || detail.run?.lines || [];
      return lines.find((l: any) => Number(l.employee_id) === empId);
    };
    let coverLine = await lineOf(cover);
    assert.equal(Number(coverLine.extra_shifts_amount), 0);
    assert.equal(Number(coverLine.gross_salary), 3000);
    // The absent colleague loses exactly one day: 3000/30 = 100.
    const absentLine = await lineOf(absent);
    assert.equal(Number(absentLine.absent_days), 1);
    assert.equal(Number(absentLine.absence_deduction), 100);
    // Rest-day colleague: Mondays are rest, zero absence.
    const restingLine = await lineOf(resting);
    assert.equal(Number(restingLine.absent_days), 0);
    assert.equal(Number(restingLine.absence_deduction), 0);
    // Night differential default 0: no amount, hours still tracked.
    let nightLine = await lineOf(night);
    assert.equal(Number(nightLine.night_differential_amount), 0);
    assert.equal(Number(nightLine.night_hours), 208);

    // Approve both coverages -> +100 each as their own payslip line.
    for (const row of list) {
      const dec = await api(`/api/hr/extra-shifts/${row.id}/decide`, { method: 'POST', body: { decision: 'APPROVED' } });
      assert.equal(dec.status, 200, JSON.stringify(dec.json));
    }
    const dec2 = await api(`/api/hr/extra-shifts/${manual.json.extraShift.id}/decide`, { method: 'POST', body: { decision: 'APPROVED' } });
    assert.equal(dec2.status, 200, JSON.stringify(dec2.json));
    await api(`/api/hr/payroll/runs/${runId}/recompute`, { method: 'POST' });
    coverLine = await lineOf(cover);
    assert.equal(Number(coverLine.extra_shifts_count), 1);
    assert.equal(Number(coverLine.extra_shifts_amount), 100);
    assert.equal(Number(coverLine.gross_salary), 3100);
    const cover2Line = await lineOf(cover2);
    assert.equal(Number(cover2Line.extra_shifts_amount), 100);
    assert.equal(Number(cover2Line.gross_salary), 3100);

    // Multiplier 1.5 via settings -> next coverage pays 150.
    const put = await api('/api/settings', {
      method: 'PUT',
      body: { settings: { hr_extra_shift_multiplier: '1.5' } }
    });
    assert.equal(put.status, 200, JSON.stringify(put.json));
    const manual15 = await api('/api/hr/extra-shifts', {
      method: 'POST',
      body: { employeeId: cover, coveredForEmployeeId: absent, workDate: '2026-11-03', shiftCode: 'EVENING', reason: 'تغطية ثانية' }
    });
    assert.equal(manual15.status, 201, JSON.stringify(manual15.json));
    assert.equal(Number(manual15.json.extraShift.pay_amount), 150);
    await api(`/api/hr/extra-shifts/${manual15.json.extraShift.id}/decide`, { method: 'POST', body: { decision: 'APPROVED' } });

    // A still-pending coverage must not change payroll.
    const pending = await api('/api/hr/extra-shifts', {
      method: 'POST',
      body: { employeeId: cover, workDate: '2026-11-04', shiftCode: 'EVENING', reason: 'معلقة للاختبار' }
    });
    assert.equal(pending.status, 201, JSON.stringify(pending.json));
    await api(`/api/hr/payroll/runs/${runId}/recompute`, { method: 'POST' });
    coverLine = await lineOf(cover);
    assert.equal(Number(coverLine.extra_shifts_count), 2);
    assert.equal(Number(coverLine.extra_shifts_amount), 250);
    assert.equal(Number(coverLine.gross_salary), 3250);

    // Rejecting needs a reason; rejected pays nothing.
    const noReason = await api(`/api/hr/extra-shifts/${pending.json.extraShift.id}/decide`, { method: 'POST', body: { decision: 'REJECTED' } });
    assert.equal(noReason.status, 400, JSON.stringify(noReason.json));
    const rejected = await api(`/api/hr/extra-shifts/${pending.json.extraShift.id}/decide`, { method: 'POST', body: { decision: 'REJECTED', reason: 'لم تحدث تغطية فعلية' } });
    assert.equal(rejected.status, 200, JSON.stringify(rejected.json));

    // Overtime on: the covered evening hours are NOT paid twice.
    await api('/api/settings', {
      method: 'PUT',
      body: { settings: { hr_overtime_enabled: '1', hr_overtime_rate_per_hour: '30' } }
    });
    await api(`/api/hr/payroll/runs/${runId}/recompute`, { method: 'POST' });
    coverLine = await lineOf(cover);
    assert.equal(Number(coverLine.overtime_amount), 0);

    // Night differential 10%: 208h × (3000/30/8=12.5) × 10% = 260.
    await api('/api/settings', {
      method: 'PUT',
      body: { settings: { hr_night_differential_percent: '10' } }
    });
    await api(`/api/hr/payroll/runs/${runId}/recompute`, { method: 'POST' });
    nightLine = await lineOf(night);
    assert.equal(Number(nightLine.night_differential_amount), 260);

    // Guardrails: 7 straight worked days flag NO_WEEKLY_REST; the
    // Nov 2 double shift (16h) flags LONG_DAY once the threshold is 15.
    const streak = await mk('XS-STREAK', { shiftName: 'MORNING', leavePolicy: 'NONE' });
    for (let d = 1; d <= 7; d++) {
      const dd = String(d).padStart(2, '0');
      await punch(streak, `2026-11-${dd}T06:00:00.000Z`, `2026-11-${dd}T14:00:00.000Z`);
    }
    const streakAtt = await computeMonthAttendance(db, pid, streak, '2026-11');
    assert.ok(streakAtt.days.find((d) => d.date === '2026-11-07')?.flags.includes('NO_WEEKLY_REST'));
    await api('/api/settings', {
      method: 'PUT',
      body: { settings: { hr_max_daily_hours_flag: '15' } }
    });
    list = (await api('/api/hr/extra-shifts?month=2026-11&status=PENDING')).json.extraShifts as any[];
    const coverAtt = await computeMonthAttendance(db, pid, cover, '2026-11');
    assert.ok(coverAtt.days.find((d) => d.date === '2026-11-02')?.flags.includes('LONG_DAY'));
  } finally {
    await close();
  }
});
