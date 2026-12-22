import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

// HR Track acceptance tests (design ~/workspace/hr/design-roles-hr.md).
// Every test boots its own FRESH-SEED app+DB. Base currency EGP.
// November 2026 is the planted test month (30 days, Cairo = UTC+2).

process.env.HR_QR_SECRET = 'test-hr-qr-secret';

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-hr-${Date.now()}-${bootN}.db`);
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
  return String(res.json.token);
}

interface Ctx {
  api: ReturnType<typeof makeApi>;
  mgr: string;
  hr: string;
  rec: string;
  fdMgr: string;
  treasurer: string;
  accountant: string;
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
  const fdMgr = await loginAs(api, 'fd_manager');
  const treasurer = await loginAs(api, 'treasurer');
  const accountant = await loginAs(api, 'accountant');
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
  return { api, mgr, hr, rec, fdMgr, treasurer, accountant, admin, db, pid, egpContainerId: container.id, mainBoxId };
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

/** Account balance with the natural sign: assets are debit-positive, everything else credit-positive. */
function accountBalance(db: ReturnType<typeof getDb>, pid: number, code: string): number {
  const acc = db.prepare('SELECT account_type FROM chart_of_accounts WHERE property_id = ? AND code = ?').get(pid, code) as { account_type: string } | undefined;
  const sign = acc?.account_type === 'ASSET' ? 'debit - credit' : 'credit - debit';
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(jl.${sign}), 0) AS bal
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.status = 'POSTED' AND coa.code = ?`
    )
    .get(pid, code) as { bal: number };
  return Math.round(Number(row.bal || 0) * 100) / 100;
}

function portionBalance(db: ReturnType<typeof getDb>, pid: number, containerId: number, boxId: number): number {
  const row = db
    .prepare('SELECT COALESCE(balance, 0) AS b FROM cash_box_containers WHERE property_id = ? AND container_id = ? AND cash_box_id = ?')
    .get(pid, containerId, boxId) as { b: number } | undefined;
  return Number(row?.b || 0);
}

/** Cairo wall time -> UTC ISO (Nov/Dec 2026: Cairo = UTC+2). */
function cairoToUtc(date: string, hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)), h - 2, m, 0));
  return d.toISOString();
}

async function createWorkedEmployee(ctx: Ctx, code = 'EMP-T1'): Promise<number> {
  const res = await ctx.api('/api/hr/employees', {
    method: 'POST',
    token: ctx.hr,
    body: {
      employeeCode: code,
      fullName: 'اختبار الراتب',
      department: 'الاستقبال',
      jobTitle: 'موظف استقبال',
      hireDate: '2026-11-01',
      baseSalary: 6000,
      shiftName: 'MORNING',
      allowances: [{ key: 'transport', label_ar: 'بدل انتقال', amount: 500 }],
      salaryEffectiveFrom: '2026-11-01'
    }
  });
  assert.equal(res.status, 201, `Create employee failed: ${JSON.stringify(res.json)}`);
  return Number((res.json.employee as { id: number }).id);
}

/** Plant Nov 2026: present Nov 1–28, IN 08:00 / OUT 16:00 Cairo; Nov 5 IN at 09:00 (45 min late beyond grace). */
function plantNovember(ctx: Ctx, empId: number, skipDays: number[] = []): void {
  const ins = ctx.db.prepare(
    `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, device_id)
     VALUES (?, ?, ?, ?, ?, 'QR', 'DESK-01')`
  );
  for (let d = 1; d <= 28; d++) {
    if (skipDays.includes(d)) continue;
    const date = `2026-11-${String(d).padStart(2, '0')}`;
    const inTime = d === 5 ? '09:00' : '08:00';
    ins.run(ctx.pid, empId, cairoToUtc(date, inTime), date, 'IN');
    ins.run(ctx.pid, empId, cairoToUtc(date, '16:00'), date, 'OUT');
  }
}

function plantBuffetBalance(ctx: Ctx, empId: number, amount: number): void {
  ctx.db
    .prepare(
      `INSERT INTO pos_orders (property_id, order_number, order_type, buyer_type, staff_employee_id, payment_status, staff_pay_status, subtotal, total_amount)
       VALUES (?, ?, 'ROOM_CHARGE', 'STAFF', ?, 'CHARGED_TO_ROOM', 'ON_ACCOUNT', ?, ?)`
    )
    .run(ctx.pid, `TEST-BUF-${empId}-${Date.now()}`, empId, amount, amount);
}

async function approveRequest(ctx: Ctx, approvalId: number, token: string, decision = 'APPROVED', reason = 'ok'): Promise<{ status: number; json: Record<string, unknown> }> {
  return ctx.api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token, body: { decision, reason } });
}

test('migration 037: tables, 1207, permissions, rules, settings', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const db = ctx.db;
    for (const t of ['attendance_events', 'qr_tokens', 'employee_advances', 'employee_advance_recoveries', 'payroll_runs', 'employee_salary_history', 'role_change_logs']) {
      const row = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`).get(t) as { name: string } | undefined;
      assert.ok(row, `missing table ${t}`);
    }
    for (const c of ['national_id', 'allowances_json', 'employment_status', 'qr_token_version', 'default_container_id']) {
      const cols = db.prepare('PRAGMA table_info(employees)').all() as Array<{ name: string }>;
      assert.ok(cols.some((x) => x.name === c), `employees missing ${c}`);
    }
    for (const c of ['run_id', 'gross_salary', 'advance_installment', 'buffet_deduction', 'payslip_number', 'excluded']) {
      const cols = db.prepare('PRAGMA table_info(payroll_entries)').all() as Array<{ name: string }>;
      assert.ok(cols.some((x) => x.name === c), `payroll_entries missing ${c}`);
    }
    const acc = db.prepare(`SELECT code, system_role FROM chart_of_accounts WHERE property_id = ? AND code = '1207'`).get(ctx.pid) as { code: string; system_role: string } | undefined;
    assert.equal(acc?.system_role, 'STAFF_ADVANCES');
    for (const code of ['users.view', 'users.manage', 'roles.view', 'roles.manage', 'hr.employees.manage', 'hr.attendance.manage', 'hr.advances.request', 'hr.advances.disburse', 'hr.payroll.prepare', 'hr.payroll.approve', 'hr.payroll.pay', 'hr.settings.manage', 'hr.points.manage']) {
      const p = db.prepare('SELECT code FROM permissions WHERE code = ?').get(code) as { code: string } | undefined;
      assert.ok(p, `missing permission ${code}`);
    }
    for (const op of ['SALARY_ADVANCE', 'PAYROLL_RUN', 'LEAVE_REQUEST']) {
      const r = db.prepare(`SELECT operation_type, approver_role_code FROM approval_rules WHERE property_id = ? AND operation_type = ?`).get(ctx.pid, op) as { operation_type: string; approver_role_code: string } | undefined;
      assert.ok(r, `missing rule ${op}`);
    }
    assert.equal((db.prepare(`SELECT setting_value FROM hotel_settings WHERE property_id = ? AND setting_key = 'hr_pay_day'`).get(ctx.pid) as { setting_value: string }).setting_value, '28');
    // Partial unique index (not a plain UNIQUE constraint) on payroll_runs.
    const idx = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_payrun_one_open'`).get() as { sql: string } | undefined;
    assert.ok(idx?.sql.includes('WHERE status NOT IN'), `partial index missing: ${idx?.sql}`);
    assert.ok(trialBalanceBalanced(db, ctx.pid), 'seed trial balance must balance');
  } finally {
    await close();
  }
});

test('worked example: 6000 + 500 − 400 − 22.5 − 1000 − 300 = 4777.5, full run lifecycle', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const db = ctx.db;
    const empId = await createWorkedEmployee(ctx);
    plantNovember(ctx, empId);
    plantBuffetBalance(ctx, empId, 300);

    // Advance 1000 / 1 installment: request (HR) -> approve (manager) -> disburse (treasurer).
    const advRes = await ctx.api('/api/hr/advances', { method: 'POST', token: ctx.hr, body: { employeeId: empId, amount: 1000, installments: 1, reason: 'سلفة اختبار' } });
    assert.equal(advRes.status, 201, `Advance request failed: ${JSON.stringify(advRes.json)}`);
    const advance = advRes.json.advance as { id: number; voucher_number: string; status: string };
    assert.equal(advance.status, 'PENDING_APPROVAL');
    assert.ok(/^ADV-2026-\d{4}$/.test(advance.voucher_number));
    assert.equal(accountBalance(db, ctx.pid, '1207'), 0, 'no money moves at request time');
    const apprId = Number(advRes.json.approvalRequestId);
    const dec = await approveRequest(ctx, apprId, ctx.mgr);
    assert.equal(dec.status, 200, `Advance approve failed: ${JSON.stringify(dec.json)}`);
    const portionBefore = portionBalance(db, ctx.pid, ctx.egpContainerId, ctx.mainBoxId);
    const disb = await ctx.api(`/api/hr/advances/${advance.id}/disburse`, { method: 'POST', token: ctx.treasurer, body: { containerId: ctx.egpContainerId } });
    assert.equal(disb.status, 200, `Disburse failed: ${JSON.stringify(disb.json)}`);
    assert.equal(accountBalance(db, ctx.pid, '1207'), 1000, 'Dr 1207 after disburse');
    assert.equal(portionBalance(db, ctx.pid, ctx.egpContainerId, ctx.mainBoxId), portionBefore - 1000);
    assert.ok(trialBalanceBalanced(db, ctx.pid));

    // Seed employees: no leave system, so a fully-absent month is
    // exactly 0 (migration 057 defaults new employees to WEEKLY
    // rest, which is paid — that is covered in leave_policies_shifts).
    db.prepare(`UPDATE employees SET leave_policy = 'NONE' WHERE id != ?`).run(empId);
    // Draft run for 2026-11 — the worked example line.
    const runRes = await ctx.api('/api/hr/payroll/runs', { method: 'POST', token: ctx.hr, body: { periodMonth: '2026-11' } });
    assert.equal(runRes.status, 201, `Create run failed: ${JSON.stringify(runRes.json)}`);
    const run = runRes.json.run as { id: number; voucher_number: string; status: string };
    assert.ok(/^PAY-2026-\d{4}$/.test(run.voucher_number));
    const detail = await ctx.api(`/api/hr/payroll/runs/${run.id}`, { token: ctx.mgr });
    assert.equal(detail.status, 200);
    const lines = (detail.json as { lines: Array<Record<string, number>> }).lines;
    const mine = lines.find((l) => Number(l.employee_id) === empId)!;
    assert.ok(mine, 'worked employee line missing');
    assert.equal(mine.base_salary, 6000);
    assert.equal(mine.allowances, 500);
    assert.equal(mine.present_days, 28);
    assert.equal(mine.absent_days, 2);
    assert.equal(mine.absence_deduction, 400);
    assert.equal(mine.late_minutes, 45);
    assert.equal(mine.late_deduction, 22.5);
    assert.equal(mine.gross_salary, 6077.5);
    assert.equal(mine.advance_installment, 1000);
    assert.equal(mine.buffet_deduction, 300);
    assert.equal(mine.net_salary, 4777.5);
    // Rounding guard: a fully-absent seed employee must be exactly 0 —
    // never a negative gross (9500/30 rounds up) or a phantom 0.1
    // (8500/30 rounds down). The approve guard below enforces the same.
    for (const l of lines) {
      if (Number(l.employee_id) === empId) continue;
      assert.equal(l.gross_salary, 0, `seed line ${l.employee_id} gross must be 0`);
      assert.equal(l.net_salary, 0, `seed line ${l.employee_id} net must be 0`);
    }

    // Second run for the same month -> 409 naming the existing run.
    const dup = await ctx.api('/api/hr/payroll/runs', { method: 'POST', token: ctx.hr, body: { periodMonth: '2026-11' } });
    assert.equal(dup.status, 409);
    assert.ok(String((dup.json as { message: string }).message).includes(run.voucher_number));

    // Submit -> approve (manager; preparer HR cannot approve own run — SoD).
    const sub = await ctx.api(`/api/hr/payroll/runs/${run.id}/submit`, { method: 'POST', token: ctx.hr });
    assert.equal(sub.status, 200, `Submit failed: ${JSON.stringify(sub.json)}`);
    const runApprId = Number(sub.json.approvalRequestId);
    const sod = await approveRequest(ctx, runApprId, ctx.hr);
    assert.equal(sod.status, 403, 'preparer must not approve own run (SoD)');
    const appr = await approveRequest(ctx, runApprId, ctx.mgr);
    assert.equal(appr.status, 200, `Run approve failed: ${JSON.stringify(appr.json)}`);
    const afterApprove = await ctx.api(`/api/hr/payroll/runs/${run.id}`, { token: ctx.mgr });
    const runAfter = (afterApprove.json as { run: Record<string, unknown> }).run;
    assert.equal(runAfter.status, 'APPROVED');
    assert.ok(runAfter.journal_entry_id, 'accrual journal must exist');
    // Accrual journal: Dr 5301 Σgross = Cr 2302 Σnet + 1207 Σadv + 1203 Σbuf.
    const jeId = Number(runAfter.journal_entry_id);
    const jeLines = db.prepare(
      `SELECT coa.code, jl.debit, jl.credit FROM journal_lines jl JOIN chart_of_accounts coa ON coa.id = jl.account_id WHERE jl.journal_entry_id = ?`
    ).all(jeId) as Array<{ code: string; debit: number; credit: number }>;
    const byCode = new Map(jeLines.map((l) => [l.code, l]));
    assert.equal(byCode.get('5301')?.debit, 6077.5);
    assert.equal(byCode.get('2302')?.credit, 4777.5);
    assert.equal(byCode.get('1207')?.credit, 1000);
    assert.equal(byCode.get('1203')?.credit, 300);
    assert.equal(accountBalance(db, ctx.pid, '1207'), 0, '1207 cleared by the accrual recovery');
    assert.equal(accountBalance(db, ctx.pid, '2302'), 4777.5);
    assert.ok(trialBalanceBalanced(db, ctx.pid));
    // Recompute is blocked once APPROVED.
    const recomp = await ctx.api(`/api/hr/payroll/runs/${run.id}/recompute`, { method: 'POST', token: ctx.hr });
    assert.equal(recomp.status, 409);

    // Pay (treasurer): 2302 -> 0, container down by net, advance SETTLED, buffet 0.
    const pay = await ctx.api(`/api/hr/payroll/runs/${run.id}/pay`, { method: 'POST', token: ctx.treasurer, body: { containerId: ctx.egpContainerId } });
    assert.equal(pay.status, 200, `Pay failed: ${JSON.stringify(pay.json)}`);
    assert.equal(accountBalance(db, ctx.pid, '2302'), 0, '2302 must be 0 after a fully-paid month');
    assert.equal(portionBalance(db, ctx.pid, ctx.egpContainerId, ctx.mainBoxId), portionBefore - 1000 - 4777.5);
    const advAfter = await ctx.api(`/api/hr/advances/${advance.id}`, { token: ctx.mgr });
    const advRow = (advAfter.json as { advance: Record<string, unknown> }).advance;
    assert.equal(advRow.status, 'SETTLED');
    assert.equal(advRow.remaining, 0);
    assert.equal(advRow.installments_paid, 1);
    const bal = db.prepare(`SELECT COALESCE(SUM(total_amount),0) AS t FROM pos_orders WHERE buyer_type='STAFF' AND staff_employee_id=? AND payment_status='CHARGED_TO_ROOM'`).get(empId) as { t: number };
    const paid = db.prepare(`SELECT COALESCE(SUM(amount),0) AS p FROM staff_buffet_payments WHERE employee_id=?`).get(empId) as { p: number };
    assert.equal(Math.round((Number(bal.t) - Number(paid.p)) * 100) / 100, 0, 'buffet balance must be 0 after pay');
    assert.ok(trialBalanceBalanced(db, ctx.pid));
    // Pay again: idempotent no-op, same payment journal.
    const payJeCountBefore = (db.prepare(`SELECT COUNT(*) AS c FROM journal_entries WHERE source_module='HR_PAYROLL_PAYMENT' AND reference_number=?`).get(run.voucher_number) as { c: number }).c;
    const pay2 = await ctx.api(`/api/hr/payroll/runs/${run.id}/pay`, { method: 'POST', token: ctx.treasurer, body: { containerId: ctx.egpContainerId } });
    assert.equal(pay2.status, 200);
    assert.equal((pay2.json as { alreadyPaid: boolean }).alreadyPaid, true);
    assert.equal((db.prepare(`SELECT COUNT(*) AS c FROM journal_entries WHERE source_module='HR_PAYROLL_PAYMENT' AND reference_number=?`).get(run.voucher_number) as { c: number }).c, payJeCountBefore);

    // Reverse: mirror journals, advance + buffet + container restored, month freed.
    const rev = await ctx.api(`/api/hr/payroll/runs/${run.id}/reverse`, { method: 'POST', token: ctx.mgr, body: { reason: 'تصحيح اختبار' } });
    assert.equal(rev.status, 200, `Reverse failed: ${JSON.stringify(rev.json)}`);
    assert.ok((rev.json as { reversalJournalEntryId: number }).reversalJournalEntryId);
    assert.ok((rev.json as { paymentReversalJournalEntryId: number }).paymentReversalJournalEntryId);
    assert.equal(accountBalance(db, ctx.pid, '2302'), 0);
    assert.equal(accountBalance(db, ctx.pid, '1207'), 1000, 'advance reopens after reversal');
    assert.equal(portionBalance(db, ctx.pid, ctx.egpContainerId, ctx.mainBoxId), portionBefore - 1000, 'container restored except the disbursed advance');
    const advRev = (await ctx.api(`/api/hr/advances/${advance.id}`, { token: ctx.mgr })).json as { advance: Record<string, unknown> };
    assert.equal(advRev.advance.status, 'DISBURSED');
    assert.equal(advRev.advance.remaining, 1000);
    const paidAfterRev = db.prepare(`SELECT COALESCE(SUM(amount),0) AS p FROM staff_buffet_payments WHERE employee_id=?`).get(empId) as { p: number };
    assert.equal(Number(paidAfterRev.p), 0, 'buffet settlement voided by reversal');
    assert.ok(trialBalanceBalanced(db, ctx.pid));
    // Corrected re-run for the same month is allowed now.
    const rerun = await ctx.api('/api/hr/payroll/runs', { method: 'POST', token: ctx.hr, body: { periodMonth: '2026-11' } });
    assert.equal(rerun.status, 201, `Re-run failed: ${JSON.stringify(rerun.json)}`);
    assert.notEqual((rerun.json.run as { voucher_number: string }).voucher_number, run.voucher_number);
  } finally {
    await close();
  }
});

test('advances: cap, one-open rule, short-container 409, SoD', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const empId = await createWorkedEmployee(ctx);
    // Over cap (1 month salary = 6000).
    const over = await ctx.api('/api/hr/advances', { method: 'POST', token: ctx.hr, body: { employeeId: empId, amount: 6001, installments: 1, reason: 'x' } });
    assert.equal(over.status, 409);
    assert.ok(String((over.json as { message: string }).message).includes('6000'));
    // Valid request + approve + disburse.
    const ok = await ctx.api('/api/hr/advances', { method: 'POST', token: ctx.hr, body: { employeeId: empId, amount: 2000, installments: 2, reason: 'x' } });
    assert.equal(ok.status, 201);
    const adv = ok.json.advance as { id: number; voucher_number: string };
    const dec = await approveRequest(ctx, Number(ok.json.approvalRequestId), ctx.mgr);
    assert.equal(dec.status, 200);
    // Second open advance while the first is DISBURSED -> 409 naming the voucher.
    const disb = await ctx.api(`/api/hr/advances/${adv.id}/disburse`, { method: 'POST', token: ctx.treasurer, body: { containerId: ctx.egpContainerId } });
    assert.equal(disb.status, 200);
    const second = await ctx.api('/api/hr/advances', { method: 'POST', token: ctx.hr, body: { employeeId: empId, amount: 500, installments: 1, reason: 'y' } });
    assert.equal(second.status, 409);
    assert.ok(String((second.json as { message: string }).message).includes(adv.voucher_number));
    // Disburse with a short container -> 409 naming the available amount.
    const emp2 = await createWorkedEmployee(ctx, 'EMP-T2');
    const req2 = await ctx.api('/api/hr/advances', { method: 'POST', token: ctx.hr, body: { employeeId: emp2, amount: 2000, installments: 1, reason: 'x' } });
    assert.equal(req2.status, 201);
    const adv2 = req2.json.advance as { id: number };
    const dec2 = await approveRequest(ctx, Number(req2.json.approvalRequestId), ctx.mgr);
    assert.equal(dec2.status, 200);
    ctx.db
      .prepare('UPDATE cash_box_containers SET balance = 100 WHERE property_id = ? AND container_id = ? AND cash_box_id = ?')
      .run(ctx.pid, ctx.egpContainerId, ctx.mainBoxId);
    const short = await ctx.api(`/api/hr/advances/${adv2.id}/disburse`, { method: 'POST', token: ctx.treasurer, body: { containerId: ctx.egpContainerId } });
    assert.equal(short.status, 409);
    assert.ok(String((short.json as { message: string }).message).includes('100'), `409 must name the available 100: ${JSON.stringify(short.json)}`);
    assert.equal(accountBalance(ctx.db, ctx.pid, '1207'), 2000, 'failed disburse moves nothing (only the first advance is on 1207)');
  } finally {
    await close();
  }
});

test('QR scan: issue, IN, duplicate, OUT, revoke, terminated', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const empRes = await ctx.api('/api/hr/employees', {
      method: 'POST', token: ctx.hr,
      body: { employeeCode: 'EMP-QR1', fullName: 'موظف البطاقة', department: 'النظافة', jobTitle: 'عامل نظافة', hireDate: '2026-12-01', baseSalary: 5000, shiftName: 'MORNING' }
    });
    assert.equal(empRes.status, 201);
    const empId = Number((empRes.json.employee as { id: number }).id);
    const issue = await ctx.api(`/api/hr/employees/${empId}/qr-issue`, { method: 'POST', token: ctx.hr });
    assert.equal(issue.status, 200, `QR issue failed: ${JSON.stringify(issue.json)}`);
    const token = String((issue.json as { token: string }).token);
    assert.ok(token.startsWith('kel1.'));
    const card = await ctx.api(`/api/hr/employees/${empId}/qr-card`, { token: ctx.hr });
    assert.equal(card.status, 200);
    // Scan IN as receptionist.
    const scan1 = await ctx.api('/api/hr/attendance/scan', { method: 'POST', token: ctx.rec, body: { token, deviceId: 'DESK-01' } });
    assert.equal(scan1.status, 200, `Scan 1 failed: ${JSON.stringify(scan1.json)}`);
    assert.equal((scan1.json as { eventType: string }).eventType, 'IN');
    assert.equal((scan1.json as { isDuplicate: boolean }).isDuplicate, false);
    // Immediate re-scan: duplicate, same event, no new row.
    const scan2 = await ctx.api('/api/hr/attendance/scan', { method: 'POST', token: ctx.rec, body: { token, deviceId: 'DESK-01' } });
    assert.equal(scan2.status, 200);
    assert.equal((scan2.json as { isDuplicate: boolean }).isDuplicate, true);
    assert.equal((scan2.json as { event: { id: number } }).event.id, (scan1.json as { event: { id: number } }).event.id);
    // Backdate the IN 10 minutes, then scan -> OUT.
    ctx.db.prepare(`UPDATE attendance_events SET event_at = datetime('now', '-10 minutes') WHERE employee_id = ? AND event_type = 'IN'`).run(empId);
    const scan3 = await ctx.api('/api/hr/attendance/scan', { method: 'POST', token: ctx.rec, body: { token, deviceId: 'DESK-01' } });
    assert.equal(scan3.status, 200);
    assert.equal((scan3.json as { eventType: string }).eventType, 'OUT');
    // Revoke -> scan fails 401 INVALID_QR.
    const rev = await ctx.api(`/api/hr/employees/${empId}/qr-revoke`, { method: 'POST', token: ctx.hr });
    assert.equal(rev.status, 200);
    const scan4 = await ctx.api('/api/hr/attendance/scan', { method: 'POST', token: ctx.rec, body: { token, deviceId: 'DESK-01' } });
    assert.equal(scan4.status, 401);
    assert.equal((scan4.json as { error: string }).error, 'INVALID_QR');
    // Terminate -> fresh QR cannot be issued; login still works (separate action).
    const term = await ctx.api(`/api/hr/employees/${empId}/terminate`, { method: 'POST', token: ctx.hr, body: { reason: 'اختبار' } });
    assert.equal(term.status, 200);
    const issue2 = await ctx.api(`/api/hr/employees/${empId}/qr-issue`, { method: 'POST', token: ctx.hr });
    assert.equal(issue2.status, 409);
    assert.equal((issue2.json as { error: string }).error, 'EMPLOYEE_INACTIVE');
  } finally {
    await close();
  }
});

test('manual check-in: manager/granted only, receptionist denied (2026-12-22)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const empRes = await ctx.api('/api/hr/employees', {
      method: 'POST', token: ctx.hr,
      body: { employeeCode: 'EMP-M1', fullName: 'تسجيل يدوي', department: 'الاستقبال', jobTitle: 'موظف استقبال', hireDate: '2026-12-01', baseSalary: 5000, shiftName: 'MORNING' }
    });
    assert.equal(empRes.status, 201);
    const empId = Number((empRes.json.employee as { id: number }).id);
    const recUserId = (ctx.db.prepare(`SELECT id FROM users WHERE username = 'manager'`).get() as { id: number }).id;
    // Receptionist manual entry is denied — control is manager/granted only.
    const denied = await ctx.api('/api/hr/attendance/manual', { method: 'POST', token: ctx.rec, body: { employeeId: empId } });
    assert.equal(denied.status, 403);
    // Manual IN as receptionist (no QR token at all) — same shape as scan.
    const in1 = await ctx.api('/api/hr/attendance/manual', { method: 'POST', token: ctx.mgr, body: { employeeId: empId } });
    assert.equal(in1.status, 200, `Manual IN failed: ${JSON.stringify(in1.json)}`);
    assert.equal((in1.json as { eventType: string }).eventType, 'IN');
    assert.equal((in1.json as { isDuplicate: boolean }).isDuplicate, false);
    assert.equal((in1.json as { event: { method: string } }).event.method, 'MANUAL');
    assert.equal((in1.json as { event: { recorded_by: number } }).event.recorded_by, recUserId);
    assert.equal((in1.json as { employee: { fullName: string } }).employee.fullName, 'تسجيل يدوي');
    // Immediate repeat: duplicate window returns the first event.
    const in2 = await ctx.api('/api/hr/attendance/manual', { method: 'POST', token: ctx.mgr, body: { employeeId: empId } });
    assert.equal(in2.status, 200);
    assert.equal((in2.json as { isDuplicate: boolean }).isDuplicate, true);
    assert.equal((in2.json as { event: { id: number } }).event.id, (in1.json as { event: { id: number } }).event.id);
    // Backdate the IN 10 minutes, then an explicit OUT with a reason.
    ctx.db.prepare(`UPDATE attendance_events SET event_at = datetime('now', '-10 minutes') WHERE employee_id = ? AND event_type = 'IN'`).run(empId);
    const out1 = await ctx.api('/api/hr/attendance/manual', { method: 'POST', token: ctx.mgr, body: { employeeId: empId, eventType: 'OUT', reason: 'كاميرا معطلة' } });
    assert.equal(out1.status, 200, `Manual OUT failed: ${JSON.stringify(out1.json)}`);
    assert.equal((out1.json as { eventType: string }).eventType, 'OUT');
    assert.equal((out1.json as { event: { method: string } }).event.method, 'MANUAL');
    assert.ok(String((out1.json as { event: { notes: string } }).event.notes).includes('كاميرا معطلة'));
    // The day shows as present in the month view (IN + OUT today).
    const month = await ctx.api(`/api/hr/attendance/month?employeeId=${empId}&month=${new Date().toISOString().slice(0, 7)}`, { token: ctx.mgr });
    assert.equal(month.status, 200);
    // presentDays includes paid weekly-rest days (migration 057);
    // today itself must be a present day with the manual IN/OUT.
    const attMonth = (month.json as { attendance: { presentDays: number; restDays: number; days: Array<{ date: string; status: string }> } }).attendance;
    assert.equal(attMonth.presentDays - attMonth.restDays, 1);
    assert.equal(attMonth.days.find((d) => d.date === new Date().toISOString().slice(0, 10))?.status === 'ABSENT', false);
    // Validation: bad eventType -> 400, unknown employee -> 404, missing employeeId -> 400.
    const badType = await ctx.api('/api/hr/attendance/manual', { method: 'POST', token: ctx.mgr, body: { employeeId: empId, eventType: 'LUNCH' } });
    assert.equal(badType.status, 400);
    const unknown = await ctx.api('/api/hr/attendance/manual', { method: 'POST', token: ctx.mgr, body: { employeeId: 999999 } });
    assert.equal(unknown.status, 404);
    const missing = await ctx.api('/api/hr/attendance/manual', { method: 'POST', token: ctx.mgr, body: {} });
    assert.equal(missing.status, 400);
    // Corrections stay manager/HR only — the receptionist cannot waive
    // lateness or rewrite history through /correct.
    const correct = await ctx.api('/api/hr/attendance/correct', { method: 'POST', token: ctx.rec, body: { employeeId: empId, eventDate: new Date().toISOString().slice(0, 10), eventType: 'IN', eventAt: new Date().toISOString(), reason: 'x' } });
    assert.equal(correct.status, 403);
    // Terminated employee: manual check-in refuses with 409.
    await ctx.api(`/api/hr/employees/${empId}/terminate`, { method: 'POST', token: ctx.hr, body: { reason: 'اختبار' } });
    const term = await ctx.api('/api/hr/attendance/manual', { method: 'POST', token: ctx.mgr, body: { employeeId: empId } });
    assert.equal(term.status, 409);
    assert.equal((term.json as { error: string }).error, 'EMPLOYEE_INACTIVE');
  } finally {
    await close();
  }
});

test('employees: salary redaction, duplicate code, one-user-one-employee, terminate keeps login', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    // Receptionist (hr.view only) sees no salaries.
    const list = await ctx.api('/api/hr/employees', { token: ctx.rec });
    assert.equal(list.status, 200);
    const emps = list.json.employees as Array<Record<string, unknown>>;
    assert.ok(emps.length > 0);
    assert.ok(emps.every((e) => e.base_salary === undefined && e.allowances_json === undefined), 'salaries must be redacted for hr.view-only callers');
    const listMgr = await ctx.api('/api/hr/employees', { token: ctx.mgr });
    const empsMgr = listMgr.json.employees as Array<Record<string, unknown>>;
    assert.ok(empsMgr.some((e) => e.base_salary !== undefined), 'manager must see salaries');
    // Duplicate code -> 409.
    const dup = await ctx.api('/api/hr/employees', { method: 'POST', token: ctx.hr, body: { employeeCode: 'EMP-001', fullName: 'x', department: 'y', jobTitle: 'z', baseSalary: 1000 } });
    assert.equal(dup.status, 409);
    // One user -> one employee: seed EMP-001 already links user 'reception'.
    const receptionUserId = (ctx.db.prepare(`SELECT id FROM users WHERE username = 'reception'`).get() as { id: number }).id;
    const link = await ctx.api('/api/hr/employees', {
      method: 'POST', token: ctx.hr,
      body: { employeeCode: 'EMP-LINK', fullName: 'ربط مكرر', department: 'x', jobTitle: 'y', baseSalary: 1000, userId: receptionUserId }
    });
    assert.equal(link.status, 409);
    assert.equal((link.json as { error: string }).error, 'USER_ALREADY_LINKED');
    // Terminate EMP-001's employee row; the 'reception' login still works.
    const emp001 = (ctx.db.prepare(`SELECT id FROM employees WHERE employee_code = 'EMP-001'`).get() as { id: number }).id;
    const term = await ctx.api(`/api/hr/employees/${emp001}/terminate`, { method: 'POST', token: ctx.hr, body: { reason: 'اختبار' } });
    assert.equal(term.status, 200);
    const stillLogsIn = await ctx.api('/api/auth/login', { method: 'POST', body: { username: 'reception', password: 'Kelany@2026' } });
    assert.equal(stillLogsIn.status, 200, 'termination must NOT deactivate the login');
  } finally {
    await close();
  }
});

test('leave: request -> approve by FD manager -> LEAVE days, no deduction', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const empId = await createWorkedEmployee(ctx);
    // No clock-ins on the leave days (Nov 10–11): the employee is on leave, not at work.
    plantNovember(ctx, empId, [10, 11]);
    const lv = await ctx.api('/api/hr/leaves', { method: 'POST', token: ctx.hr, body: { employeeId: empId, leaveType: 'ANNUAL', startDate: '2026-11-10', endDate: '2026-11-11', reason: 'إجازة سنوية' } });
    assert.equal(lv.status, 201, `Leave request failed: ${JSON.stringify(lv.json)}`);
    const leaveId = Number((lv.json.leave as { id: number }).id);
    // Overlapping request -> 409.
    const overlap = await ctx.api('/api/hr/leaves', { method: 'POST', token: ctx.hr, body: { employeeId: empId, leaveType: 'SICK', startDate: '2026-11-11', endDate: '2026-11-12', reason: 'x' } });
    assert.equal(overlap.status, 409);
    // HR cannot decide (no approvals.decide); FD manager approves.
    const decHr = await ctx.api(`/api/hr/leaves/${leaveId}/decide`, { method: 'POST', token: ctx.hr, body: { decision: 'APPROVED', reason: 'ok' } });
    assert.equal(decHr.status, 403);
    const dec = await ctx.api(`/api/hr/leaves/${leaveId}/decide`, { method: 'POST', token: ctx.fdMgr, body: { decision: 'APPROVED', reason: 'موافق' } });
    assert.equal(dec.status, 200, `Leave decide failed: ${JSON.stringify(dec.json)}`);
    const month = await ctx.api(`/api/hr/attendance/month?employeeId=${empId}&month=2026-11`, { token: ctx.mgr });
    assert.equal(month.status, 200);
    const days = ((month.json as { attendance: { days: Array<{ date: string; status: string }> } }).attendance.days);
    assert.equal(days.find((d) => d.date === '2026-11-10')?.status, 'LEAVE');
    assert.equal(days.find((d) => d.date === '2026-11-11')?.status, 'LEAVE');
    assert.equal((month.json as { attendance: { presentDays: number } }).attendance.presentDays, 28, 'paid leave days count as present');
  } finally {
    await close();
  }
});

test('admin: self-demotion guard, role CRUD, last-roles-manager guard, change log', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    // Self-demotion: manager changes own role to RECEPTIONIST -> 403.
    const roles = await ctx.api('/api/admin/roles', { token: ctx.mgr });
    assert.equal(roles.status, 200);
    const roleList = roles.json.roles as Array<{ id: number; code: string; name_ar: string }>;
    const recRole = roleList.find((r) => r.code === 'RECEPTIONIST')!;
    const mgrUser = (ctx.db.prepare(`SELECT id FROM users WHERE username = 'manager'`).get() as { id: number }).id;
    const selfDemote = await ctx.api(`/api/admin/users/${mgrUser}`, { method: 'PATCH', token: ctx.mgr, body: { roleId: recRole.id } });
    assert.equal(selfDemote.status, 403);
    assert.equal((selfDemote.json as { error: string }).error, 'SELF_LOCKOUT');
    // Create a custom role, delete with members -> 409, delete empty -> 200.
    const created = await ctx.api('/api/admin/roles', { method: 'POST', token: ctx.mgr, body: { code: 'NIGHT_LEAD', nameAr: 'مشرف وردية ليلية', nameEn: 'Night Shift Lead' } });
    assert.equal(created.status, 201, `Create role failed: ${JSON.stringify(created.json)}`);
    const customRoleId = Number((created.json as { id: number }).id);
    const sysRole = roleList.find((r) => r.code === 'RECEPTIONIST')!;
    const delSys = await ctx.api(`/api/admin/roles/${sysRole.id}`, { method: 'DELETE', token: ctx.mgr });
    assert.equal(delSys.status, 403);
    // Assign the custom role to a new user, then delete -> 409 naming the member.
    const u = await ctx.api('/api/admin/users', { method: 'POST', token: ctx.mgr, body: { username: 'night1', password: 'Kelany@2026', fullName: 'ليلي اختبار', roleId: customRoleId, department: 'frontdesk' } });
    assert.equal(u.status, 201);
    const delWithMembers = await ctx.api(`/api/admin/roles/${customRoleId}`, { method: 'DELETE', token: ctx.mgr });
    assert.equal(delWithMembers.status, 409);
    // Remove the member's role back, then delete succeeds.
    const userId = Number((u.json as { id: number }).id);
    const back = await ctx.api(`/api/admin/users/${userId}`, { method: 'PATCH', token: ctx.mgr, body: { roleId: recRole.id } });
    assert.equal(back.status, 200);
    const delOk = await ctx.api(`/api/admin/roles/${customRoleId}`, { method: 'DELETE', token: ctx.mgr });
    assert.equal(delOk.status, 200);
    // Change log has the writes.
    const changes = await ctx.api('/api/admin/roles/changes', { token: ctx.mgr });
    assert.equal(changes.status, 200);
    const rows = changes.json.changes as Array<{ change_kind: string }>;
    assert.ok(rows.some((r) => r.change_kind === 'ROLE_CREATED'), 'ROLE_CREATED must be logged');
    assert.ok(rows.some((r) => r.change_kind === 'USER_CREATED'), 'USER_CREATED must be logged');
    // Last-roles-manager guard: strip roles.manage from SYSTEM_ADMIN first,
    // then stripping it from HOTEL_MANAGER must refuse.
    const allPerms = roles.json.permissions as Array<{ id: number; code: string }>;
    const adminRole = roleList.find((r) => r.code === 'SYSTEM_ADMIN')!;
    const mgrRole = roleList.find((r) => r.code === 'HOTEL_MANAGER')!;
    const adminPermIds = (roles.json.roles as Array<{ id: number; permissionIds: number[] }>).find((r) => r.id === adminRole.id)!.permissionIds;
    const mgrPermIds = (roles.json.roles as Array<{ id: number; permissionIds: number[] }>).find((r) => r.id === mgrRole.id)!.permissionIds;
    const rolesManageId = allPerms.find((p) => p.code === 'roles.manage')!.id;
    const stripAdmin = await ctx.api(`/api/admin/roles/${adminRole.id}/permissions`, { method: 'PUT', token: ctx.mgr, body: { permissionIds: adminPermIds.filter((x) => x !== rolesManageId) } });
    assert.equal(stripAdmin.status, 200);
    const stripMgr = await ctx.api(`/api/admin/roles/${mgrRole.id}/permissions`, { method: 'PUT', token: ctx.mgr, body: { permissionIds: mgrPermIds.filter((x) => x !== rolesManageId) } });
    assert.equal(stripMgr.status, 403);
    assert.equal((stripMgr.json as { error: string }).error, 'LAST_ROLES_MANAGER');
  } finally {
    await close();
  }
});

test('overview keeps legacy shape + new dashboard numbers; run redaction for receptionist', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const ov = await ctx.api('/api/hr/overview', { token: ctx.mgr });
    assert.equal(ov.status, 200);
    for (const k of ['employees', 'attendance', 'leaves', 'payroll', 'today', 'payDay', 'openAdvances', 'pointsTop5']) {
      assert.ok(k in (ov.json as Record<string, unknown>), `overview missing ${k}`);
    }
    const empId = await createWorkedEmployee(ctx);
    plantNovember(ctx, empId);
    const runRes = await ctx.api('/api/hr/payroll/runs', { method: 'POST', token: ctx.hr, body: { periodMonth: '2026-11' } });
    assert.equal(runRes.status, 201);
    const runId = Number((runRes.json.run as { id: number }).id);
    const asRec = await ctx.api(`/api/hr/payroll/runs/${runId}`, { token: ctx.rec });
    assert.equal(asRec.status, 200);
    const lines = ((asRec.json as { lines: Array<Record<string, unknown>> }).lines);
    assert.ok(lines.length > 0);
    assert.ok(lines.every((l) => l.net_salary === undefined && l.gross_salary === undefined), 'run amounts must be redacted for receptionist');
    assert.equal((asRec.json as { run: Record<string, unknown> }).run.net_total, undefined);
  } finally {
    await close();
  }
});

test('points leaderboard sums the append-only ledger', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const emp1 = (ctx.db.prepare(`SELECT id FROM employees WHERE employee_code = 'EMP-002'`).get() as { id: number }).id;
    const emp2 = (ctx.db.prepare(`SELECT id FROM employees WHERE employee_code = 'EMP-001'`).get() as { id: number }).id;
    const ins = ctx.db.prepare(
      `INSERT INTO housekeeping_points_ledger (property_id, employee_id, user_id, event_type, points, period_day) VALUES (?, ?, NULL, 'CLEAN_BASE', ?, ?)`
    );
    ins.run(ctx.pid, emp1, 10, '2026-12-01');
    ins.run(ctx.pid, emp1, 20, '2026-12-02');
    ins.run(ctx.pid, emp2, 15, '2026-12-01');
    const board = await ctx.api('/api/hr/points/leaderboard?period=month', { token: ctx.mgr });
    assert.equal(board.status, 200);
    const rows = board.json.leaderboard as Array<{ employeeId: number; points: number }>;
    // December 2026 is the current month in this test run's clock.
    const top = rows[0];
    assert.ok(top, 'leaderboard must have rows for the current month');
    assert.equal(top.employeeId, emp1);
    assert.equal(top.points, 30);
  } finally {
    await close();
  }
});

test('auto-checkout closes forgotten INs at shift end', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const empRes = await ctx.api('/api/hr/employees', {
      method: 'POST', token: ctx.hr,
      body: { employeeCode: 'EMP-AC1', fullName: 'نسي الخروج', department: 'الصيانة', jobTitle: 'فني', hireDate: '2026-12-01', baseSalary: 5000, shiftName: 'MORNING' }
    });
    assert.equal(empRes.status, 201);
    const empId = Number((empRes.json.employee as { id: number }).id);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    ctx.db
      .prepare(
        `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, device_id)
         VALUES (?, ?, ?, ?, 'IN', 'QR', 'DESK-01')`
      )
      .run(ctx.pid, empId, cairoToUtc(yesterday, '08:00'), yesterday);
    const out = await ctx.api('/api/hr/attendance/auto-checkout', { method: 'POST', token: ctx.hr });
    assert.equal(out.status, 200);
    assert.equal((out.json as { closed: number }).closed, 1);
    const evs = ctx.db
      .prepare(`SELECT event_type, notes FROM attendance_events WHERE employee_id = ? AND event_date = ? ORDER BY id ASC`)
      .all(empId, yesterday) as Array<{ event_type: string; notes: string }>;
    assert.equal(evs.length, 2);
    assert.equal(evs[1].event_type, 'OUT');
    assert.equal(evs[1].notes, 'AUTO_CHECKOUT');
    const summary = ctx.db
      .prepare(`SELECT status, notes FROM attendance_logs WHERE employee_id = ? AND work_date = ?`)
      .get(empId, yesterday) as { status: string; notes: string };
    assert.equal(summary.status, 'PRESENT');
    assert.ok(summary.notes.includes('خروج تلقائي'));
  } finally {
    await close();
  }
});
