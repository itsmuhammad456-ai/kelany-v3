import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { advanceEligibility, requestAdvance } from '../server/services/advanceService.ts';
import { createApprovalRequest } from '../server/services/approvalService.ts';
import { getAuthUserByToken } from '../server/middleware/auth.ts';

// Muhammad 2026-12-22: advance = draw on salary earned by attendance.
// 3000 ÷ 30 × 15 attended days = 1500 cumulative cap; month-end pays
// only the remainder after advances + absence + late + buffet.
// Late deduction is the manager's choice (global switch + per-line
// waiver with reason; recorded late minutes never change).

process.env.HR_QR_SECRET = 'test-hr-qr-secret-advance-cap';

async function bootFresh() {
  const dbPath = path.resolve(`./data/kelany-adv-cap-${Date.now()}.db`);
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

function cairoToUtc(date: string, hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), h - 2, m, 0)).toISOString();
}

test('earned-days advance cap + month-end remainder + four deductions + late waiver', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const hr = await loginAs(api, 'hr');
    const treasurer = await loginAs(api, 'treasurer');
    const db = getDb();
    const pid = (db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id;
    const svcDb = db as unknown as Parameters<typeof advanceEligibility>[0];
    const mgrUser = await getAuthUserByToken(svcDb, mgr);
    const hrUser = await getAuthUserByToken(svcDb, hr);
    assert.ok(mgrUser && hrUser);
    const container = db.prepare(
      `SELECT cc.id FROM cash_containers cc JOIN cash_box_containers cbc ON cbc.container_id = cc.id
       JOIN cash_boxes cb ON cb.id = cbc.cash_box_id
       WHERE cbc.property_id = ? AND cb.code = 'CB-MAIN' AND cc.currency = 'EGP' AND cbc.balance >= 50000
       ORDER BY cbc.balance DESC LIMIT 1`
    ).get(pid) as { id: number };

    async function createEmployee(code: string): Promise<number> {
      const res = await api('/api/hr/employees', {
        method: 'POST', token: hr,
        body: { employeeCode: code, fullName: 'موظف اختبار السلفة', department: 'الاستقبال', jobTitle: 'موظف', hireDate: '2026-11-01', baseSalary: 3000, shiftName: 'MORNING', allowances: [], salaryEffectiveFrom: '2026-11-01' }
      });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      const id = Number(res.json.employee.id);
      db.prepare(`UPDATE employees SET leave_policy = 'NONE' WHERE id = ?`).run(id);
      return id;
    }
    function plant(empId: number, fromDay: number, toDay: number, lateDay = 0) {
      const ins = db.prepare(
        `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, device_id)
         VALUES (?, ?, ?, ?, ?, 'FINGERPRINT', 'TEST')`
      );
      for (let d = fromDay; d <= toDay; d++) {
        const date = `2026-11-${String(d).padStart(2, '0')}`;
        ins.run(pid, empId, cairoToUtc(date, d === lateDay ? '09:00' : '08:00'), date, 'IN');
        ins.run(pid, empId, cairoToUtc(date, '16:00'), date, 'OUT');
      }
    }
    async function approveAndDisburse(advanceId: number, amount: number, requesterId: number) {
      const approval = await createApprovalRequest(svcDb, {
        propertyId: pid, operationType: 'SALARY_ADVANCE', entityType: 'EMPLOYEE_ADVANCE', entityId: advanceId,
        amount, currency: 'EGP', reason: 'سلفة اختبار', payload: { advanceId }, requestedBy: requesterId
      });
      db.prepare('UPDATE employee_advances SET approval_request_id = ? WHERE id = ?').run(approval.id, advanceId);
      const dec = await api(`/api/approvals/${approval.id}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'ok' } });
      assert.equal(dec.status, 200, JSON.stringify(dec.json));
      const disb = await api(`/api/hr/advances/${advanceId}/disburse`, { method: 'POST', token: treasurer, body: { containerId: container.id } });
      assert.equal(disb.status, 200, JSON.stringify(disb.json));
    }

    // --- Cap arithmetic: 3000, attended 1–15 Nov -> cap 1500 ---
    const empCap = await createEmployee('EMP-CAP1');
    plant(empCap, 1, 15);
    const elig = await advanceEligibility(svcDb, pid, empCap, hrUser, '2026-11-15');
    assert.equal(elig.baseSalary, 3000);
    assert.equal(elig.dailyRate, 100);
    assert.equal(elig.attendedDays, 15);
    assert.equal(elig.earnedCap, 1500);
    assert.equal(elig.takenThisMonth, 0);
    assert.equal(elig.remaining, 1500);
    assert.equal(elig.canExceedCap, false);

    const adv1000 = await requestAdvance(svcDb, pid, { employeeId: empCap, amount: 1000, installments: 1, reason: 'سلفة', asOfDate: '2026-11-15' }, hrUser);
    const elig2 = await advanceEligibility(svcDb, pid, empCap, hrUser, '2026-11-15');
    assert.equal(elig2.takenThisMonth, 1000);
    assert.equal(elig2.remaining, 500);

    // 600 exceeds remaining 500 -> blocked for HR (no permission).
    await assert.rejects(
      requestAdvance(svcDb, pid, { employeeId: empCap, amount: 600, installments: 1, reason: 'سلفة', asOfDate: '2026-11-15' }, hrUser),
      (err: any) => err.code === 'ADVANCE_OVER_EARNED_CAP' && String(err.message).includes('500')
    );
    // Manager has the permission but must record a reason.
    await assert.rejects(
      requestAdvance(svcDb, pid, { employeeId: empCap, amount: 600, installments: 1, reason: 'سلفة', asOfDate: '2026-11-15' }, mgrUser),
      (err: any) => err.code === 'ADVANCE_CAP_OVERRIDE_REASON_REQUIRED'
    );
    const advOverride = await requestAdvance(svcDb, pid, { employeeId: empCap, amount: 600, installments: 1, reason: 'سلفة', capOverrideReason: 'ظرف عائلي', asOfDate: '2026-11-15' }, mgrUser);
    assert.equal(Number(advOverride.cap_override), 1);
    assert.equal(advOverride.cap_override_reason, 'ظرف عائلي');
    const audit = db.prepare(
      `SELECT COUNT(*) AS c FROM audit_logs WHERE property_id = ? AND action = 'ADVANCE_REQUESTED' AND reason = 'ظرف عائلي'`
    ).get(pid) as { c: number };
    assert.equal(Number(audit.c), 1, 'override must be audit-logged with its reason');
    void adv1000;

    // --- Month-end remainder: salary 3000, advance 1500, nothing else -> 1500 ---
    const empFull = await createEmployee('EMP-CAP2');
    plant(empFull, 1, 30);
    const adv1500 = await requestAdvance(svcDb, pid, { employeeId: empFull, amount: 1500, installments: 1, reason: 'سلفة', asOfDate: '2026-11-15' }, hrUser);
    await approveAndDisburse(adv1500.id, 1500, hrUser.id);

    // --- Four deductions: entitlement 3000 − (advances 1500 + absence 200 + late 22.5 + buffet 300) = 977.5 ---
    const empFour = await createEmployee('EMP-CAP3');
    plant(empFour, 1, 28, 5); // absent 29–30 (2×100), late day 5: 45 min beyond grace × 0.5 = 22.5
    const advFour = await requestAdvance(svcDb, pid, { employeeId: empFour, amount: 1500, installments: 1, reason: 'سلفة', asOfDate: '2026-11-15' }, hrUser);
    await approveAndDisburse(advFour.id, 1500, hrUser.id);
    db.prepare(
      `INSERT INTO pos_orders (property_id, order_number, order_type, buyer_type, staff_employee_id, payment_status, staff_pay_status, subtotal, total_amount)
       VALUES (?, ?, 'ROOM_CHARGE', 'STAFF', ?, 'CHARGED_TO_ROOM', 'ON_ACCOUNT', 300, 300)`
    ).run(pid, `TEST-BUF-CAP-${empFour}`, empFour);

    // Second employee with late only, for the global switch.
    const empLate = await createEmployee('EMP-CAP4');
    plant(empLate, 1, 30, 5);

    db.prepare(`UPDATE employees SET leave_policy = 'NONE' WHERE id NOT IN (?, ?, ?, ?)`).run(empCap, empFull, empFour, empLate);
    const runRes = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: '2026-11' } });
    assert.equal(runRes.status, 201, JSON.stringify(runRes.json));
    const runId = Number(runRes.json.run.id);
    const detail = await api(`/api/hr/payroll/runs/${runId}`, { token: mgr });
    const lines = detail.json.lines as Array<Record<string, any>>;
    const full = lines.find((l) => Number(l.employee_id) === empFull)!;
    assert.equal(full.advance_installment, 1500, 'سلف مسحوبة');
    assert.equal(full.absence_deduction, 0);
    assert.equal(full.late_deduction, 0);
    assert.equal(full.buffet_deduction, 0);
    assert.equal(full.net_salary, 1500, 'month-end pays only the remainder');

    const four = lines.find((l) => Number(l.employee_id) === empFour)!;
    const entitlement = Number(four.gross_salary) + Number(four.absence_deduction) + Number(four.late_deduction) + Number(four.early_departure_deduction || 0);
    assert.equal(entitlement, 3000);
    assert.equal(four.advance_installment, 1500);
    assert.equal(four.absence_deduction, 200);
    assert.equal(four.late_deduction, 22.5);
    assert.equal(four.buffet_deduction, 300);
    assert.equal(four.net_salary, 3000 - (1500 + 200 + 22.5 + 300));
    assert.equal(four.net_salary, 977.5);

    // --- Late waiver: HR cannot, manager needs a reason, minutes stay ---
    const waiveHr = await api(`/api/hr/payroll/runs/${runId}/lines/${four.id}/waive-late`, { method: 'POST', token: hr, body: { reason: 'x' } });
    assert.equal(waiveHr.status, 403);
    const waiveNoReason = await api(`/api/hr/payroll/runs/${runId}/lines/${four.id}/waive-late`, { method: 'POST', token: mgr, body: { reason: '' } });
    assert.equal(waiveNoReason.status, 400);
    const waived = await api(`/api/hr/payroll/runs/${runId}/lines/${four.id}/waive-late`, { method: 'POST', token: mgr, body: { reason: 'مواصلات' } });
    assert.equal(waived.status, 200, JSON.stringify(waived.json));
    assert.equal(waived.json.line.late_deduction, 0);
    assert.equal(waived.json.line.late_minutes, 45, 'recorded late minutes never change');
    assert.equal(waived.json.line.net_salary, 1000);

    // --- Global switch off: late deduction 0, minutes stay; waiver survives recompute ---
    db.prepare(
      `INSERT INTO hotel_settings (property_id, setting_key, setting_value) VALUES (?, 'hr_late_deduction_enabled', '0')
       ON CONFLICT(property_id, setting_key) DO UPDATE SET setting_value = '0'`
    ).run(pid);
    const recomp = await api(`/api/hr/payroll/runs/${runId}/recompute`, { method: 'POST', token: hr });
    assert.equal(recomp.status, 200, JSON.stringify(recomp.json));
    const detail2 = await api(`/api/hr/payroll/runs/${runId}`, { token: mgr });
    const lines2 = detail2.json.lines as Array<Record<string, any>>;
    const lateOff = lines2.find((l) => Number(l.employee_id) === empLate)!;
    assert.equal(lateOff.late_minutes, 45);
    assert.equal(lateOff.late_deduction, 0, 'global switch off -> zero late deduction');
    const fourAfter = lines2.find((l) => Number(l.employee_id) === empFour)!;
    assert.equal(fourAfter.late_deduction, 0);
    assert.equal(Number(fourAfter.late_waived), 1, 'waiver survives recompute');
    assert.equal(fourAfter.late_waiver_reason, 'مواصلات');

    // Switch back on -> deduction returns for the non-waived employee.
    db.prepare(`UPDATE hotel_settings SET setting_value = '1' WHERE property_id = ? AND setting_key = 'hr_late_deduction_enabled'`).run(pid);
    const recomp2 = await api(`/api/hr/payroll/runs/${runId}/recompute`, { method: 'POST', token: hr });
    assert.equal(recomp2.status, 200);
    const detail3 = await api(`/api/hr/payroll/runs/${runId}`, { token: mgr });
    const lateOn = (detail3.json.lines as Array<Record<string, any>>).find((l) => Number(l.employee_id) === empLate)!;
    assert.equal(lateOn.late_deduction, 22.5, 'global switch on -> late deduction applies');
  } finally {
    await close();
  }
});
