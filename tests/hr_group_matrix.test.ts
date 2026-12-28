import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

// GAP item 2 — group attendance & payroll (V1):
// daily team matrix + risk list + bulk approval + balance review &
// month close (migration 044). All of it is an operational view over
// the existing QR/attendance/payroll data (migration 037) — nothing
// here replaces the QR tokens, the approval gate or the journal.
// November 2026 is the planted test month (30 days, Cairo = UTC+2).

process.env.HR_QR_SECRET = 'item2-test-secret';

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-item2-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  // Legacy advance scenarios predate the earned-days cap (migration
  // 060, covered in advance_earned_cap.test.ts) — cap off here.
  {
    const db0 = getDb();
    const pid0 = (db0.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id;
    db0.prepare(`INSERT INTO hotel_settings (property_id, setting_key, setting_value) VALUES (?, 'hr_advance_earned_cap_enabled', '0')
      ON CONFLICT(property_id, setting_key) DO UPDATE SET setting_value = '0'`).run(pid0);
  }
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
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
  hr: string;
  rec: string;
  treasurer: string;
  admin: string;
  db: ReturnType<typeof getDb>;
  pid: number;
  egpContainerId: number;
  mainBoxId: number;
}

async function setupCtx(baseUrl: string): Promise<Ctx> {
  const api = makeApi(baseUrl);
  const mgr = await loginAs(api, 'manager');
  const hr = await loginAs(api, 'hr');
  const rec = await loginAs(api, 'reception');
  const treasurer = await loginAs(api, 'treasurer');
  const admin = await loginAs(api, 'admin');
  const db = getDb();
  const pid = (db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id;
  const mainBoxId = (db.prepare(`SELECT id FROM cash_boxes WHERE code = 'CB-MAIN' AND property_id = ?`).get(pid) as { id: number }).id;
  const container = db
    .prepare(
      `SELECT cc.id FROM cash_containers cc
       JOIN cash_box_containers cbc ON cbc.container_id = cc.id
       WHERE cbc.property_id = ? AND cbc.cash_box_id = ? AND cc.currency = 'EGP' AND cbc.balance >= 50000
       ORDER BY cbc.balance DESC LIMIT 1`
    )
    .get(pid, mainBoxId) as { id: number } | undefined;
  assert.ok(container, 'No EGP container with a CB-MAIN portion >= 50000 in seed');
  return { api, mgr, hr, rec, treasurer, admin, db, pid, egpContainerId: container.id, mainBoxId };
}

function trialBalanceBalanced(db: ReturnType<typeof getDb>, pid: number): boolean {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(jl.debit), 0) AS d, COALESCE(SUM(jl.credit), 0) AS c
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id
       WHERE je.property_id = ? AND je.status = 'POSTED'`
    )
    .get(pid) as { d: number; c: number };
  return Math.round(Number(row.d || 0) * 100) === Math.round(Number(row.c || 0) * 100);
}

function accountBalance(db: ReturnType<typeof getDb>, pid: number, code: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(jl.debit), 0) - COALESCE(SUM(jl.credit), 0) AS b
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND coa.code = ? AND je.status = 'POSTED'`
    )
    .get(pid, code) as { b: number } | undefined;
  return Number(row?.b || 0);
}

/** Cairo wall time -> UTC ISO (Nov/Dec 2026: Cairo = UTC+2). */
function cairoToUtc(date: string, hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), h - 2, m, 0));
  return d.toISOString();
}

async function createEmployee(ctx: Ctx, code: string, name: string, baseSalary = 6000): Promise<number> {
  const res = await ctx.api('/api/hr/employees', {
    method: 'POST',
    token: ctx.hr,
    body: {
      employeeCode: code,
      fullName: name,
      department: 'الاستقبال',
      jobTitle: 'موظف استقبال',
      hireDate: '2026-11-01',
      baseSalary,
      shiftName: 'MORNING',
      allowances: [{ key: 'transport', label_ar: 'بدل انتقال', amount: 500 }],
      salaryEffectiveFrom: '2026-11-01'
    }
  });
  assert.equal(res.status, 201, `Create employee failed: ${JSON.stringify(res.json)}`);
  return Number((res.json.employee as { id: number }).id);
}

/** Plant Nov 2026 IN 08:00 / OUT 16:00 Cairo for the given days (default 1–28). */
function plantDays(ctx: Ctx, empId: number, days: number[], lateDays: Record<number, string> = {}): void {
  const ins = ctx.db.prepare(
    `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, device_id)
     VALUES (?, ?, ?, ?, ?, 'QR', 'DESK-01')`
  );
  for (const d of days) {
    const date = `2026-11-${String(d).padStart(2, '0')}`;
    const inTime = lateDays[d] || '08:00';
    ins.run(ctx.pid, empId, cairoToUtc(date, inTime), date, 'IN');
    ins.run(ctx.pid, empId, cairoToUtc(date, '16:00'), date, 'OUT');
  }
}

/** Plant an open session: IN with no OUT (missing checkout). */
function plantOpenSession(ctx: Ctx, empId: number, day: number): void {
  const date = `2026-11-${String(day).padStart(2, '0')}`;
  ctx.db
    .prepare(
      `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, device_id)
       VALUES (?, ?, ?, ?, 'IN', 'QR', 'DESK-01')`
    )
    .run(ctx.pid, empId, cairoToUtc(date, '08:00'), date);
}

function plantBuffetBalance(ctx: Ctx, empId: number, amount: number): void {
  ctx.db
    .prepare(
      `INSERT INTO pos_orders (property_id, order_number, order_type, buyer_type, staff_employee_id, payment_status, staff_pay_status, subtotal, total_amount)
       VALUES (?, ?, 'ROOM_CHARGE', 'STAFF', ?, 'CHARGED_TO_ROOM', 'ON_ACCOUNT', ?, ?)`
    )
    .run(ctx.pid, `TEST-BUF-${empId}-${Date.now()}`, empId, amount, amount);
}

async function approveRequest(ctx: Ctx, approvalId: number, token: string, decision = 'APPROVED', reason = 'ok') {
  return ctx.api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token, body: { decision, reason } });
}

/** Full worked-example run for 2026-11, paid. Returns the run id. */
async function paidWorkedRun(ctx: Ctx, empId: number): Promise<number> {
  plantBuffetBalance(ctx, empId, 300);
  const advRes = await ctx.api('/api/hr/advances', { method: 'POST', token: ctx.hr, body: { employeeId: empId, amount: 1000, installments: 1, reason: 'سلفة اختبار' } });
  assert.equal(advRes.status, 201, `Advance request failed: ${JSON.stringify(advRes.json)}`);
  const advance = advRes.json.advance as { id: number };
  const dec = await approveRequest(ctx, Number(advRes.json.approvalRequestId), ctx.mgr);
  assert.equal(dec.status, 200, `Advance approve failed: ${JSON.stringify(dec.json)}`);
  const disb = await ctx.api(`/api/hr/advances/${advance.id}/disburse`, { method: 'POST', token: ctx.treasurer, body: { containerId: ctx.egpContainerId } });
  assert.equal(disb.status, 200, `Disburse failed: ${JSON.stringify(disb.json)}`);
  const runRes = await ctx.api('/api/hr/payroll/runs', { method: 'POST', token: ctx.hr, body: { periodMonth: '2026-11' } });
  assert.equal(runRes.status, 201, `Create run failed: ${JSON.stringify(runRes.json)}`);
  const run = runRes.json.run as { id: number; voucher_number: string };
  const sub = await ctx.api(`/api/hr/payroll/runs/${run.id}/submit`, { method: 'POST', token: ctx.hr });
  assert.equal(sub.status, 200, `Submit failed: ${JSON.stringify(sub.json)}`);
  const appr = await approveRequest(ctx, Number(sub.json.approvalRequestId), ctx.mgr);
  assert.equal(appr.status, 200, `Run approve failed: ${JSON.stringify(appr.json)}`);
  const pay = await ctx.api(`/api/hr/payroll/runs/${run.id}/pay`, { method: 'POST', token: ctx.treasurer, body: { containerId: ctx.egpContainerId } });
  assert.equal(pay.status, 200, `Pay failed: ${JSON.stringify(pay.json)}`);
  return run.id;
}

test('migration 044: hr_month_closes table exists', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const row = ctx.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'hr_month_closes'`).get() as { name: string } | undefined;
    assert.ok(row, 'missing table hr_month_closes');
    const cols = ctx.db.prepare('PRAGMA table_info(hr_month_closes)').all() as Array<{ name: string }>;
    for (const c of ['period_month', 'status', 'run_id', 'gross_total', 'net_total', 'trial_balance_debit', 'snapshot_json', 'closed_by', 'closed_at', 'reopen_reason']) {
      assert.ok(cols.some((x) => x.name === c), `hr_month_closes missing ${c}`);
    }
    const mig = ctx.db.prepare(`SELECT id FROM schema_migrations WHERE id = '044'`).get() as { id: string } | undefined;
    assert.ok(mig, 'migration 044 not recorded');
  } finally {
    await close();
  }
});

test('matrix: whole-team daily grid matches the per-employee month view', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    // Employee A: present 1–25, late on 5 (09:00 = 45 min beyond grace),
    // absent 26–30. Employee B: present 1–10 only.
    const empA = await createEmployee(ctx, 'EMP-M1', 'موظف المصفوفة أ');
    const empB = await createEmployee(ctx, 'EMP-M2', 'موظف المصفوفة ب');
    plantDays(ctx, empA, Array.from({ length: 25 }, (_, i) => i + 1), { 5: '09:00' });
    plantDays(ctx, empB, Array.from({ length: 10 }, (_, i) => i + 1));
    const res = await ctx.api('/api/hr/attendance/matrix?month=2026-11', { token: ctx.mgr });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const matrix = res.json as {
      periodMonth: string;
      daysInMonth: number;
      employees: Array<{
        employeeId: number;
        days: Array<{ date: string; code: string; lateMinutes: number }>;
        presentDays: number;
        lateDays: number;
        absentDays: number;
        restDays: number;
        lateMinutesTotal: number;
      }>;
      dayTotals: Array<{ date: string; present: number; late: number; absent: number }>;
    };
    assert.equal(matrix.periodMonth, '2026-11');
    assert.equal(matrix.daysInMonth, 30);
    const rowA = matrix.employees.find((r) => r.employeeId === empA)!;
    const rowB = matrix.employees.find((r) => r.employeeId === empB)!;
    assert.ok(rowA && rowB, 'matrix rows missing');
    // Nov 5 is late (45 min), Nov 1 present, Nov 26 absent, Nov 30
    // absent, Nov 27 (Friday) is weekly rest — never an absence.
    assert.equal(rowA.days[4].code, 'L');
    assert.equal(rowA.days[4].lateMinutes, 45);
    assert.equal(rowA.days[0].code, 'P');
    assert.equal(rowA.days[25].code, 'A');
    assert.equal(rowA.days[26].code, 'R');
    assert.equal(rowA.days[29].code, 'A');
    assert.equal(rowA.presentDays, 25);
    assert.equal(rowA.lateDays, 1);
    assert.equal(rowA.absentDays, 4);
    assert.equal(rowA.restDays, 1);
    assert.equal(rowA.lateMinutesTotal, 45);
    assert.equal(rowB.presentDays, 10);
    assert.equal(rowB.absentDays, 17);
    assert.equal(rowB.restDays, 3);
    // Day totals: Nov 1 has A + B present (seed employees are absent
    // all month — they add to the absent column, never to present).
    assert.equal(matrix.dayTotals[0].present, 2);
    assert.equal(matrix.dayTotals[4].late, 1);
    assert.equal(matrix.dayTotals[4].present, 1);
    // Same numbers as the per-employee month endpoint (one source).
    const one = await ctx.api(`/api/hr/attendance/month?employeeId=${empA}&month=2026-11`, { token: ctx.mgr });
    const att = (one.json as { attendance: { presentDays: number; absentDays: number; lateMinutesTotal: number } }).attendance;
    // Month presentDays counts the paid rest day as present (payroll);
    // the matrix splits it out as R. Absence agrees exactly.
    assert.equal(att.presentDays, rowA.presentDays + rowA.restDays);
    assert.equal(att.absentDays, rowA.absentDays);
    assert.equal(att.lateMinutesTotal, rowA.lateMinutesTotal);
    // HR (hr.attendance.view) can read the matrix; the receptionist
    // holds hr.view + hr.attendance.manage (scan) but NOT
    // hr.attendance.view, so the matrix 403s for her — same boundary
    // as the existing /today and /month endpoints.
    const hrRead = await ctx.api('/api/hr/attendance/matrix?month=2026-11', { token: ctx.hr });
    assert.equal(hrRead.status, 200);
    const rec = await ctx.api('/api/hr/attendance/matrix?month=2026-11', { token: ctx.rec });
    assert.equal(rec.status, 403);
    const bad = await ctx.api('/api/hr/attendance/matrix?month=2026-13', { token: ctx.mgr });
    assert.equal(bad.status, 400);
  } finally {
    await close();
  }
});

test('matrix: approved leave shows V, unpaid leave shows U, future days are not absence', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const emp = await createEmployee(ctx, 'EMP-M3', 'موظف الإجازة');
    plantDays(ctx, emp, [1, 2, 3]);
    // Paid annual leave Nov 10–11, unpaid leave Nov 12.
    const l1 = await ctx.api('/api/hr/leaves', { method: 'POST', token: ctx.hr, body: { employeeId: emp, leaveType: 'ANNUAL', startDate: '2026-11-10', endDate: '2026-11-11', reason: 'سنوية' } });
    assert.equal(l1.status, 201, JSON.stringify(l1.json));
    const d1 = await approveRequest(ctx, Number(l1.json.approvalRequestId), ctx.mgr);
    assert.equal(d1.status, 200, JSON.stringify(d1.json));
    const l2 = await ctx.api('/api/hr/leaves', { method: 'POST', token: ctx.hr, body: { employeeId: emp, leaveType: 'UNPAID', startDate: '2026-11-12', endDate: '2026-11-12', reason: 'بدون أجر' } });
    assert.equal(l2.status, 201, JSON.stringify(l2.json));
    const d2 = await approveRequest(ctx, Number(l2.json.approvalRequestId), ctx.mgr);
    assert.equal(d2.status, 200, JSON.stringify(d2.json));
    const res = await ctx.api('/api/hr/attendance/matrix?month=2026-11', { token: ctx.mgr });
    assert.equal(res.status, 200);
    const matrix = res.json as { employees: Array<{ employeeId: number; days: Array<{ code: string }>; paidLeaveDays: number; unpaidLeaveDays: number }> };
    const row = matrix.employees.find((r) => r.employeeId === emp)!;
    assert.equal(row.days[9].code, 'V');
    assert.equal(row.days[10].code, 'V');
    assert.equal(row.days[11].code, 'U');
    assert.equal(row.paidLeaveDays, 2);
    assert.equal(row.unpaidLeaveDays, 1);
  } finally {
    await close();
  }
});

test('risks: repeated absence / lateness / missing checkout / no-registration day', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    // A: present 1–20 only (9 absences; Nov 27 Friday is weekly
    // rest, not absence) + late on 3 days.
    const empA = await createEmployee(ctx, 'EMP-R1', 'موظف المخاطر أ');
    plantDays(ctx, empA, Array.from({ length: 20 }, (_, i) => i + 1), { 2: '09:00', 3: '09:30', 4: '09:00' });
    // B: present 1–5 + open session on Nov 6 (missing checkout).
    const empB = await createEmployee(ctx, 'EMP-R2', 'موظف المخاطر ب');
    plantDays(ctx, empB, [1, 2, 3, 4, 5]);
    plantOpenSession(ctx, empB, 6);
    const res = await ctx.api('/api/hr/attendance/risks?month=2026-11', { token: ctx.mgr });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const items = (res.json as { items: Array<{ kind: string; severity: string; employeeId?: number; count: number }> }).items;
    const byKind = (kind: string, empId?: number) => items.find((i) => i.kind === kind && (empId === undefined || i.employeeId === empId));
    const repAbs = byKind('REPEATED_ABSENCE', empA)!;
    assert.ok(repAbs, 'REPEATED_ABSENCE missing for A');
    assert.equal(repAbs.count, 9);
    assert.equal(repAbs.severity, 'high');
    const repLate = byKind('REPEATED_LATE', empA)!;
    assert.ok(repLate, 'REPEATED_LATE missing for A');
    assert.equal(repLate.count, 3);
    const missing = byKind('MISSING_CHECKOUT', empB)!;
    assert.ok(missing, 'MISSING_CHECKOUT missing for B');
    assert.equal(missing.count, 1);
    // Nov 2026 has no team-wide no-registration day here (A/B planted
    // Nov 1–20), but days 21–30 have events only from nobody... A is
    // absent 21–30 and B absent 7–30, so 21–30 ARE no-registration
    // days — the seeded employees have no events either.
    const noReg = byKind('NO_REGISTRATION_DAY')!;
    assert.ok(noReg, 'NO_REGISTRATION_DAY missing');
    assert.ok(noReg.count >= 1);
    assert.ok((noReg as unknown as { dates: string[] }).dates.includes('2026-11-30'));
  } finally {
    await close();
  }
});

test('bulk approval: HR items decided in one call, SoD still applies per item', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const emp = await createEmployee(ctx, 'EMP-B1', 'موظف الاعتماد الجماعي');
    // Two pending HR approvals requested BY THE MANAGER (he holds
    // approvals.decide, so he is the one SoD must stop — HR staff
    // cannot decide at all: no approvals.decide permission).
    const l = await ctx.api('/api/hr/leaves', { method: 'POST', token: ctx.mgr, body: { employeeId: emp, leaveType: 'ANNUAL', startDate: '2026-11-10', endDate: '2026-11-11', reason: 'سنوية' } });
    assert.equal(l.status, 201, JSON.stringify(l.json));
    const leaveAppr = Number(l.json.approvalRequestId);
    const a = await ctx.api('/api/hr/advances', { method: 'POST', token: ctx.mgr, body: { employeeId: emp, amount: 500, installments: 1, reason: 'سلفة' } });
    assert.equal(a.status, 201, JSON.stringify(a.json));
    const advAppr = Number(a.json.approvalRequestId);
    // Pending list shows both, with HR summaries.
    const list = await ctx.api('/api/hr/approvals/pending', { token: ctx.mgr });
    assert.equal(list.status, 200, JSON.stringify(list.json));
    const pending = (list.json as { approvals: Array<{ id: number; operationType: string; summaryAr: string }> }).approvals;
    assert.ok(pending.some((p) => p.id === leaveAppr && p.operationType === 'LEAVE_REQUEST'));
    assert.ok(pending.some((p) => p.id === advAppr && p.operationType === 'SALARY_ADVANCE'));
    // The requester (manager) bulk-approves his own items: SoD refuses
    // EACH item individually, nothing goes through.
    const self = await ctx.api('/api/hr/approvals/bulk-decide', {
      method: 'POST', token: ctx.mgr, body: { approvalIds: [leaveAppr, advAppr], decision: 'APPROVED', reason: 'ok' }
    });
    assert.equal(self.status, 200, JSON.stringify(self.json));
    const selfOut = self.json as { results: Array<{ ok: boolean; error?: string }>; decided: number; failed: number };
    assert.equal(selfOut.decided, 0);
    assert.equal(selfOut.failed, 2);
    assert.ok(selfOut.results.every((r) => r.error === 'SOD_VIOLATION'));
    // HR staff cannot bulk-decide at all (no approvals.decide).
    const hrTry = await ctx.api('/api/hr/approvals/bulk-decide', {
      method: 'POST', token: ctx.hr, body: { approvalIds: [leaveAppr, advAppr], decision: 'APPROVED', reason: 'ok' }
    });
    assert.equal(hrTry.status, 403);
    // A different approver (System Admin) bulk-approves both: both go
    // through, leave becomes APPROVED, advance becomes APPROVED.
    const adm = await ctx.api('/api/hr/approvals/bulk-decide', {
      method: 'POST', token: ctx.admin, body: { approvalIds: [leaveAppr, advAppr], decision: 'APPROVED', reason: 'ok' }
    });
    assert.equal(adm.status, 200, JSON.stringify(adm.json));
    const admOut = adm.json as { results: Array<{ ok: boolean }>; decided: number; failed: number };
    assert.equal(admOut.decided, 2);
    assert.equal(admOut.failed, 0);
    const leaveRow = ctx.db.prepare(`SELECT status FROM leave_requests WHERE id = ?`).get(Number((l.json.leave as { id: number }).id)) as { status: string };
    assert.equal(leaveRow.status, 'APPROVED');
    const advRow = ctx.db.prepare(`SELECT status FROM employee_advances WHERE id = ?`).get(Number((a.json.advance as { id: number }).id)) as { status: string };
    assert.equal(advRow.status, 'APPROVED');
    // Mixed result: one already-decided + one fresh pending -> the
    // fresh one still goes through.
    const l2 = await ctx.api('/api/hr/leaves', { method: 'POST', token: ctx.hr, body: { employeeId: emp, leaveType: 'SICK', startDate: '2026-11-20', endDate: '2026-11-20', reason: 'مرضية' } });
    assert.equal(l2.status, 201);
    const l2Appr = Number(l2.json.approvalRequestId);
    const mixed = await ctx.api('/api/hr/approvals/bulk-decide', {
      method: 'POST', token: ctx.mgr, body: { approvalIds: [leaveAppr, l2Appr], decision: 'APPROVED', reason: 'ok' }
    });
    assert.equal(mixed.status, 200);
    const mixedOut = mixed.json as { results: Array<{ ok: boolean; error?: string }>; decided: number; failed: number };
    assert.equal(mixedOut.decided, 1);
    assert.equal(mixedOut.failed, 1);
    assert.equal(mixedOut.results.find((r) => !r.ok)?.error, 'ALREADY_DECIDED');
    // Non-HR approval ids are refused per item (seed payment approval).
    const seedPay = ctx.db.prepare(
      `SELECT id FROM approval_requests WHERE property_id = ? AND operation_type NOT IN ('PAYROLL_RUN','SALARY_ADVANCE','LEAVE_REQUEST') AND status = 'PENDING_APPROVAL' LIMIT 1`
    ).get(ctx.pid) as { id: number } | undefined;
    assert.ok(seedPay, 'seed non-HR pending approval missing');
    const nonHr = await ctx.api('/api/hr/approvals/bulk-decide', {
      method: 'POST', token: ctx.mgr, body: { approvalIds: [seedPay.id], decision: 'APPROVED', reason: 'ok' }
    });
    assert.equal(nonHr.status, 200);
    const nonHrOut = nonHr.json as { results: Array<{ ok: boolean; error?: string }>; decided: number; failed: number };
    assert.equal(nonHrOut.decided, 0);
    assert.equal(nonHrOut.results[0].error, 'NOT_HR_APPROVAL');
    // Validation: empty list and bad decision are 400s, not 200s.
    const empty = await ctx.api('/api/hr/approvals/bulk-decide', {
      method: 'POST', token: ctx.mgr, body: { approvalIds: [], decision: 'APPROVED' }
    });
    assert.equal(empty.status, 400);
    const badDec = await ctx.api('/api/hr/approvals/bulk-decide', {
      method: 'POST', token: ctx.mgr, body: { approvalIds: [l2Appr], decision: 'MAYBE' }
    });
    assert.equal(badDec.status, 400);
    // Receptionist cannot bulk-decide (no approvals.decide).
    const rec = await ctx.api('/api/hr/approvals/bulk-decide', {
      method: 'POST', token: ctx.rec, body: { approvalIds: [l2Appr], decision: 'APPROVED' }
    });
    assert.equal(rec.status, 403);
  } finally {
    await close();
  }
});

test('month close: worked example 4777.50, review blockers, close locks, reopen unlocks', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const empId = await createEmployee(ctx, 'EMP-C1', 'موظف الإغلاق');
    // Same planting as the hr_track worked example: present Nov 1–28,
    // Nov 5 IN 09:00 (45 min late -> 22.5), absent Nov 29–30 (400).
    plantDays(ctx, empId, Array.from({ length: 28 }, (_, i) => i + 1), { 5: '09:00' });

    // Review BEFORE any run: blocker NO_PAID_RUN.
    const rev0 = await ctx.api('/api/hr/payroll/month-review?month=2026-11', { token: ctx.mgr });
    assert.equal(rev0.status, 200, JSON.stringify(rev0.json));
    const review0 = (rev0.json as { review: { blockers: Array<{ code: string }>; canClose: boolean; trialBalance: { balanced: boolean } } }).review;
    assert.equal(review0.canClose, false);
    assert.ok(review0.blockers.some((b) => b.code === 'NO_PAID_RUN'));
    assert.equal(review0.trialBalance.balanced, true);
    const close0 = await ctx.api('/api/hr/payroll/month-close', { method: 'POST', token: ctx.mgr, body: { periodMonth: '2026-11' } });
    assert.equal(close0.status, 409);
    assert.ok(String((close0.json as { message: string }).message).includes('NO_PAID_RUN'));

    // Full worked-example lifecycle, paid (advance 1000, buffet 300).
    const runId = await paidWorkedRun(ctx, empId);
    // The worked example line is exact.
    const detail = await ctx.api(`/api/hr/payroll/runs/${runId}`, { token: ctx.mgr });
    const lines = (detail.json as { lines: Array<Record<string, number>> }).lines;
    const mine = lines.find((l) => Number(l.employee_id) === empId)!;
    assert.equal(mine.base_salary, 6000);
    assert.equal(mine.allowances, 500);
    assert.equal(mine.absent_days, 2);
    assert.equal(mine.absence_deduction, 400);
    assert.equal(mine.late_minutes, 45);
    assert.equal(mine.late_deduction, 22.5);
    assert.equal(mine.gross_salary, 6077.5);
    assert.equal(mine.advance_installment, 1000);
    assert.equal(mine.buffet_deduction, 300);
    assert.equal(mine.net_salary, 4777.5);
    // After pay: 2302 and 1207 are zero and the trial balance is
    // balanced. 1203 is NOT zero here — the planted buffet order is a
    // raw DB row, so no POS journal ever debited 1203 at order time;
    // the accrual still credited it 300. In the real POS flow the
    // order itself debits 1203 and it nets to zero; the review below
    // must surface this 300 as a warning, not hide it.
    assert.equal(accountBalance(ctx.db, ctx.pid, '2302'), 0);
    assert.equal(accountBalance(ctx.db, ctx.pid, '1207'), 0);
    assert.equal(accountBalance(ctx.db, ctx.pid, '1203'), -300);
    assert.ok(trialBalanceBalanced(ctx.db, ctx.pid));

    // Review AFTER pay: clean enough to close (warnings don't block),
    // trial balance balanced, 2302/1207 zero, 1203 flagged as a
    // warning (credit 300 — see the planted-order note above).
    const rev1 = await ctx.api('/api/hr/payroll/month-review?month=2026-11', { token: ctx.mgr });
    assert.equal(rev1.status, 200, JSON.stringify(rev1.json));
    const review1 = (rev1.json as {
      review: {
        canClose: boolean; blockers: unknown[]; warnings: string[]; run: { status: string; grossTotal: number; netTotal: number } | null;
        glBalances: Array<{ code: string; debitBalance: number; creditBalance: number }>;
        trialBalance: { totalDebit: number; totalCredit: number; balanced: boolean };
      };
    }).review;
    assert.equal(review1.canClose, true);
    assert.deepEqual(review1.blockers, []);
    assert.equal(review1.run?.status, 'PAID');
    assert.equal(review1.trialBalance.balanced, true);
    assert.equal(review1.trialBalance.totalDebit, review1.trialBalance.totalCredit);
    const byCode1 = new Map(review1.glBalances.map((b) => [b.code, b]));
    assert.equal(byCode1.get('2302')?.debitBalance, 0);
    assert.equal(byCode1.get('2302')?.creditBalance, 0);
    assert.equal(byCode1.get('1207')?.debitBalance, 0);
    assert.equal(byCode1.get('1207')?.creditBalance, 0);
    assert.equal(byCode1.get('1203')?.debitBalance, 0);
    assert.equal(byCode1.get('1203')?.creditBalance, 300);
    assert.ok(review1.warnings.some((w) => w.includes('1203')), `1203 warning missing: ${review1.warnings}`);
    // QA 2026-12-26: reception lost hr.view in the 2026-12-25 role
    // tightening — month review is 403, not totals-hidden.
    const revRec = await ctx.api('/api/hr/payroll/month-review?month=2026-11', { token: ctx.rec });
    assert.equal(revRec.status, 403);

    // Close (manager). Second close -> 409 ALREADY_CLOSED.
    const close1 = await ctx.api('/api/hr/payroll/month-close', { method: 'POST', token: ctx.mgr, body: { periodMonth: '2026-11', notes: 'إغلاق اختبار' } });
    assert.equal(close1.status, 200, JSON.stringify(close1.json));
    const closeRow = (close1.json as { close: { id: number; status: string; period_month: string; gross_total: number; net_total: number; trial_balance_debit: number; trial_balance_credit: number } }).close;
    assert.equal(closeRow.status, 'CLOSED');
    assert.equal(closeRow.gross_total, review1.run!.grossTotal);
    assert.equal(closeRow.net_total, review1.run!.netTotal);
    assert.equal(closeRow.trial_balance_debit, closeRow.trial_balance_credit);
    const close2 = await ctx.api('/api/hr/payroll/month-close', { method: 'POST', token: ctx.mgr, body: { periodMonth: '2026-11' } });
    assert.equal(close2.status, 409);
    assert.ok(String((close2.json as { message: string }).message).includes('ALREADY_CLOSED'));

    // The lock: new run, correction and leave approval all refuse 409.
    const newRun = await ctx.api('/api/hr/payroll/runs', { method: 'POST', token: ctx.hr, body: { periodMonth: '2026-11' } });
    assert.equal(newRun.status, 409);
    assert.equal((newRun.json as { error: string }).error, 'MONTH_CLOSED');
    const corr = await ctx.api('/api/hr/attendance/correct', {
      method: 'POST', token: ctx.mgr,
      body: { employeeId: empId, eventDate: '2026-11-05', eventType: 'IN', eventAt: '2026-11-05T08:00:00', reason: 'تصحيح بعد الإغلاق' }
    });
    assert.equal(corr.status, 409);
    assert.equal((corr.json as { error: string }).error, 'MONTH_CLOSED');
    // Reopen needs a reason; without it 400.
    const reopenNoReason = await ctx.api('/api/hr/payroll/month-reopen', { method: 'POST', token: ctx.mgr, body: { periodMonth: '2026-11', reason: '' } });
    assert.equal(reopenNoReason.status, 400);
    // Reopen (manager) unlocks: correction works again.
    const reopen = await ctx.api('/api/hr/payroll/month-reopen', { method: 'POST', token: ctx.mgr, body: { periodMonth: '2026-11', reason: 'تصحيح خطأ في الحضور' } });
    assert.equal(reopen.status, 200, JSON.stringify(reopen.json));
    assert.equal((reopen.json as { close: { status: string } }).close.status, 'REOPENED');
    const corr2 = await ctx.api('/api/hr/attendance/correct', {
      method: 'POST', token: ctx.mgr,
      body: { employeeId: empId, eventDate: '2026-11-05', eventType: 'IN', eventAt: '2026-11-05T08:00:00', reason: 'تصحيح بعد إعادة الفتح' }
    });
    assert.equal(corr2.status, 200, JSON.stringify(corr2.json));
    // Audit trail has both events (entity_id is TEXT in audit_logs).
    const audits = ctx.db.prepare(
      `SELECT action FROM audit_logs WHERE property_id = ? AND entity_type = 'HR_MONTH_CLOSE' AND CAST(entity_id AS INTEGER) = ? ORDER BY id ASC`
    ).all(ctx.pid, closeRow.id) as Array<{ action: string }>;
    assert.ok(audits.some((a) => a.action === 'HR_MONTH_CLOSED'));
    assert.ok(audits.some((a) => a.action === 'HR_MONTH_REOPENED'));
    assert.ok(trialBalanceBalanced(ctx.db, ctx.pid));
  } finally {
    await close();
  }
});

test('month close: pending leave and open session block the close', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const empId = await createEmployee(ctx, 'EMP-C2', 'موظف الموانع');
    plantDays(ctx, empId, Array.from({ length: 28 }, (_, i) => i + 1));
    plantOpenSession(ctx, empId, 29);
    // Pending leave overlapping November.
    const l = await ctx.api('/api/hr/leaves', { method: 'POST', token: ctx.hr, body: { employeeId: empId, leaveType: 'ANNUAL', startDate: '2026-11-15', endDate: '2026-11-16', reason: 'سنوية' } });
    assert.equal(l.status, 201);
    // A DRAFT run exists (not paid) — RUN_NOT_PAID also blocks.
    const runRes = await ctx.api('/api/hr/payroll/runs', { method: 'POST', token: ctx.hr, body: { periodMonth: '2026-11' } });
    assert.equal(runRes.status, 201);
    const rev = await ctx.api('/api/hr/payroll/month-review?month=2026-11', { token: ctx.mgr });
    assert.equal(rev.status, 200, JSON.stringify(rev.json));
    const review = (rev.json as { review: { blockers: Array<{ code: string }>; canClose: boolean } }).review;
    assert.equal(review.canClose, false);
    const codes = review.blockers.map((b) => b.code);
    assert.ok(codes.includes('RUN_NOT_PAID'), `missing RUN_NOT_PAID in ${codes}`);
    assert.ok(codes.includes('PENDING_LEAVES'), `missing PENDING_LEAVES in ${codes}`);
    assert.ok(codes.includes('OPEN_SESSIONS'), `missing OPEN_SESSIONS in ${codes}`);
    // Receptionist cannot close (not a manager).
    const closeRec = await ctx.api('/api/hr/payroll/month-close', { method: 'POST', token: ctx.rec, body: { periodMonth: '2026-11' } });
    assert.equal(closeRec.status, 403);
  } finally {
    await close();
  }
});
