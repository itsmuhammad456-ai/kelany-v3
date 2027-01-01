import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Approvals Center — correct-method (§7.1) + reversal (§7.2).
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-appr-corr-${Date.now()}-${bootN}.db`);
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

type Api = ReturnType<typeof makeApi>;

async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

function pid(): number {
  return (getDb().prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id;
}

function seedFxRate(from: string, to: string, rate: number): void {
  getDb()
    .prepare(
      `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at)
       VALUES (?, ?, ?, ?, 'test-seed', datetime('now'))`
    )
    .run(pid(), from, to, rate);
}

async function recordPayment(api: Api, token: string, amount: number, key: string, extra: Record<string, unknown> = {}): Promise<number> {
  const res = await api('/api/payments', {
    method: 'POST',
    token,
    headers: { 'Idempotency-Key': key },
    body: { bookingId: 1, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount, notes: 'correction test payment', ...extra }
  });
  assert.equal(res.status, 201, `Payment record failed: ${JSON.stringify(res.json)}`);
  return Number(res.json.approvalRequestId);
}

async function decide(api: Api, token: string, approvalId: number, decision = 'APPROVED', reason = 'test decision') {
  return api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token, body: { decision, reason } });
}

async function correctMethod(api: Api, token: string, approvalId: number, paymentMethod: string, reason = '') {
  return api(`/api/approvals/${approvalId}/correct-method`, { method: 'POST', token, body: { payment_method: paymentMethod, reason } });
}

async function reverse(api: Api, token: string, approvalId: number, reason: string) {
  return api(`/api/approvals/${approvalId}/reverse`, { method: 'POST', token, body: { reason } });
}

function bookingDue(api: Api, token: string) {
  return api('/api/reservations/bookings/1', { token }).then(
    (r) => Number((r.json.financials as { balanceDue: number }).balanceDue)
  );
}

function portionBalance(containerId: number, boxId: number): number {
  const row = getDb()
    .prepare('SELECT balance FROM cash_box_containers WHERE property_id = ? AND container_id = ? AND cash_box_id = ?')
    .get(pid(), containerId, boxId) as { balance: number } | undefined;
  return Number(row?.balance ?? 0);
}

// Total of a container's portions across ALL boxes. The shared cash
// container's primary box is CB-FD, not CB-MAIN, so a single-box read
// would miss expense/advance moves; the total is box-agnostic.
function containerTotalBalance(containerId: number): number {
  const row = getDb()
    .prepare('SELECT COALESCE(SUM(balance), 0) AS t FROM cash_box_containers WHERE property_id = ? AND container_id = ?')
    .get(pid(), containerId) as { t: number };
  return Number(row.t);
}

function containerIdByKind(kind: string): number {
  const row = getDb().prepare(`SELECT id FROM cash_containers WHERE kind = ? AND currency = 'EGP' ORDER BY id LIMIT 1`).get(kind) as {
    id: number;
  };
  return row.id;
}

function trialBalanceBalanced(): boolean {
  const row = getDb()
    .prepare(
      `SELECT COALESCE(SUM(jl.debit), 0) AS d, COALESCE(SUM(jl.credit), 0) AS c
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id
       WHERE je.property_id = ? AND je.status = 'POSTED'`
    )
    .get(pid()) as { d: number; c: number };
  return Math.round(Number(row.d || 0) * 100) === Math.round(Number(row.c || 0) * 100);
}

function paymentRow(approvalId: number) {
  return getDb().prepare('SELECT * FROM payments WHERE approval_request_id = ?').get(approvalId) as Record<string, unknown>;
}

function approvalRow(approvalId: number) {
  return getDb().prepare('SELECT * FROM approval_requests WHERE id = ?').get(approvalId) as Record<string, unknown>;
}

async function createEmployee(api: Api, hrToken: string): Promise<number> {
  const res = await api('/api/hr/employees', {
    method: 'POST',
    token: hrToken,
    body: {
      employeeCode: 'EMP-C1',
      fullName: 'اختبار العكس',
      department: 'الاستقبال',
      jobTitle: 'موظف استقبال',
      hireDate: '2026-11-01',
      baseSalary: 6000,
      shiftName: 'MORNING',
      allowances: [{ key: 'transport', label_ar: 'بدل انتقال', amount: 500 }],
      salaryEffectiveFrom: '2026-11-01'
    }
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return Number((res.json.employee as { id: number }).id);
}

test('correct-method pending: CASH → INSTAPAY (one transfer/InstaPay method on the bank container) updates payment + approval, audit + §8 last_correction fields', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const approvalId = await recordPayment(api, rec, 1000, 'corr-pend-1');
    const res = await correctMethod(api, mgr, approvalId, 'INSTAPAY', 'الضيف دفع إنستا باي لا نقدي');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.executed, false);
    assert.equal(res.json.fromMethod, 'CASH');
    // QA 2027-01-01: INSTAPAY alias canonicalises to BANK_INSTAPAY.
    assert.equal(res.json.toMethod, 'BANK_INSTAPAY');
    assert.equal(res.json.journalEntryId, null, 'pending correction posts no journal');
    // Stored method is BANK_TRANSFER and the money lands in the bank
    // account carrying InstaPay (kind BANK) — migration 100 merged
    // the separate INSTAPAY container away.
    const pay = paymentRow(approvalId);
    assert.equal(pay.payment_method, 'BANK_TRANSFER');
    assert.equal(pay.container_id, containerIdByKind('BANK'));
    assert.equal(approvalRow(approvalId).payment_method, 'BANK_TRANSFER');
    // §8 last_correction exact field names in the detail response.
    const det = await api(`/api/approvals/${approvalId}/detail`, { token: mgr });
    assert.equal(det.status, 200, JSON.stringify(det.json));
    const lc = (det.json.request as Record<string, unknown>).last_correction as Record<string, unknown>;
    assert.equal(lc.from_method, 'CASH');
    assert.equal(lc.to_method, 'BANK_INSTAPAY');
    assert.equal(lc.corrected_by_name, 'طارق منصور (مدير الفندق)');
    assert.ok(typeof lc.corrected_at === 'string' && (lc.corrected_at as string).length > 0);
    assert.equal(lc.reason, 'الضيف دفع إنستا باي لا نقدي');
    // The detail payment block shows the display method too.
    assert.equal(((det.json.detail as Record<string, Record<string, unknown>>).payment as Record<string, unknown>).method_display, 'BANK_INSTAPAY');
    // List: method filter BANK_INSTAPAY (and legacy INSTAPAY alias)
    // finds it; WALLET no longer matches a bank transfer.
    const list = await api('/api/approvals?method=BANK_INSTAPAY', { token: mgr });
    const rows = list.json.approvals as Array<Record<string, unknown>>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].method_display, 'BANK_INSTAPAY');
    const listAlias = await api('/api/approvals?method=INSTAPAY', { token: mgr });
    assert.equal((listAlias.json.approvals as Array<unknown>).length, 1);
    const listWallet = await api('/api/approvals?method=WALLET', { token: mgr });
    assert.equal((listWallet.json.approvals as Array<unknown>).length, 0);
    const listCash = await api('/api/approvals?method=CASH', { token: mgr });
    assert.equal((listCash.json.approvals as Array<unknown>).length, 1, 'only the seeded CASH deposit remains under CASH');
  } finally {
    await close();
  }
});

test('correct-method executed: CASH → BANK_INSTAPAY moves the balance cash→bank, trial balance stays balanced', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const rec = await loginAs(api, 'reception');
    const cashId = containerIdByKind('CASH');
    const instaId = containerIdByKind('BANK');
    const approvalId = await recordPayment(api, rec, 1000, 'corr-exec-1');
    const dec = await decide(api, admin, approvalId, 'APPROVED', 'verified');
    assert.equal(dec.status, 200, JSON.stringify(dec.json));
    const cashBefore = portionBalance(cashId, 2);
    const instaBefore = portionBalance(instaId, 2);
    const res = await correctMethod(api, admin, approvalId, 'INSTAPAY', 'تصحيح طريقة بعد التنفيذ');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.executed, true);
    assert.ok(res.json.journalEntryId, 'executed correction must post a transfer journal');
    assert.equal(portionBalance(cashId, 2), cashBefore - 1000, 'old container portion must drop by 1000');
    assert.equal(portionBalance(instaId, 2), instaBefore + 1000, 'bank (InstaPay) portion must rise by 1000');
    assert.ok(trialBalanceBalanced(), 'trial balance must stay balanced after correction');
    const pay = paymentRow(approvalId);
    assert.equal(pay.payment_method, 'BANK_TRANSFER');
    assert.equal(pay.container_id, instaId);
    // Correcting back works the same way.
    const back = await correctMethod(api, admin, approvalId, 'CASH', 'رجوع للنقدي');
    assert.equal(back.status, 200, JSON.stringify(back.json));
    assert.equal(portionBalance(cashId, 2), cashBefore);
    assert.equal(portionBalance(instaId, 2), instaBefore);
    assert.ok(trialBalanceBalanced());
  } finally {
    await close();
  }
});

test('correct-method guards: 403 non-manager, 400 same method, 400 entity without a method', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const fdMgr = await loginAs(api, 'fd_manager');
    const rec = await loginAs(api, 'reception');
    const approvalId = await recordPayment(api, rec, 500, 'corr-guard-1');
    // FRONT_DESK_MANAGER holds approvals.decide but is not a manager role for correction.
    const forbidden = await correctMethod(api, fdMgr, approvalId, 'INSTAPAY');
    assert.equal(forbidden.status, 403);
    const same = await correctMethod(api, mgr, approvalId, 'CASH');
    assert.equal(same.status, 400);
    assert.equal(same.json.error, 'SAME_METHOD');
    // A type with no payment method at all (manual-journal-style generic request).
    const generic = await api('/api/approvals/request', {
      method: 'POST',
      token: mgr,
      body: { operationType: 'CUSTOM_OP', entityType: 'GENERAL', entityId: '0', amount: 10, reason: 'x', payload: {} }
    });
    assert.equal(generic.status, 201, JSON.stringify(generic.json));
    const noMethod = await correctMethod(api, mgr, Number(generic.json.id), 'INSTAPAY');
    assert.equal(noMethod.status, 400);
    assert.equal(noMethod.json.error, 'NO_PAYMENT_METHOD');
    // Invalid display key.
    const invalid = await correctMethod(api, mgr, approvalId, 'BITCOIN');
    assert.equal(invalid.status, 400);
    assert.equal(invalid.json.error, 'INVALID_METHOD');
  } finally {
    await close();
  }
});

test('reverse payment: due + container return, JE reversed, trial balance balanced, §8 reversed_* fields', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const rec = await loginAs(api, 'reception');
    const cashId = containerIdByKind('CASH');
    const dueBefore = await bookingDue(api, admin);
    const cashBefore = portionBalance(cashId, 2);
    const approvalId = await recordPayment(api, rec, 1000, 'rev-pay-1');
    const dec = await decide(api, admin, approvalId, 'APPROVED', 'verified');
    assert.equal(dec.status, 200, JSON.stringify(dec.json));
    assert.equal(await bookingDue(api, admin), dueBefore - 1000);
    assert.equal(portionBalance(cashId, 2), cashBefore + 1000);
    const jeId = Number(paymentRow(approvalId).journal_entry_id);

    const res = await reverse(api, admin, approvalId, 'تم الاستلام بالخطأ — إلغاء التحصيل');
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.status, 'REVERSED');
    assert.ok(res.json.reversalJournalEntryId);
    assert.equal(await bookingDue(api, admin), dueBefore, 'due must return to before the payment');
    assert.equal(portionBalance(cashId, 2), cashBefore, 'container portion must return');
    assert.ok(trialBalanceBalanced(), 'trial balance must stay balanced after reversal');
    const je = getDb().prepare('SELECT status FROM journal_entries WHERE id = ?').get(jeId) as { status: string };
    assert.equal(je.status, 'REVERSED', 'original journal must be marked REVERSED');
    assert.equal(paymentRow(approvalId).status, 'REVERSED');
    assert.equal(approvalRow(approvalId).status, 'REVERSED');
    assert.ok(approvalRow(approvalId).reversal_reason as string);
    // §8 reversed_* fields in detail + list.
    const det = await api(`/api/approvals/${approvalId}/detail`, { token: admin });
    const req = det.json.request as Record<string, unknown>;
    assert.equal(req.status, 'REVERSED');
    assert.equal(req.reversed_amount, 1000);
    assert.equal(req.reversed_by_name, 'أحمد الكيلاني (مدير النظام)');
    assert.ok(typeof req.reversed_by === 'number');
    assert.equal(req.reversal_reason, 'تم الاستلام بالخطأ — إلغاء التحصيل');
    assert.equal(req.reversal_journal_entry_id, res.json.reversalJournalEntryId);
    const list = await api('/api/approvals?status=REVERSED', { token: admin });
    const rows = list.json.approvals as Array<Record<string, unknown>>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reversed_amount, 1000);
    assert.equal(rows[0].reversed_by_name, 'أحمد الكيلاني (مدير النظام)');
  } finally {
    await close();
  }
});

test('reverse guards: double 409 ALREADY_REVERSED, pending 409, short reason 400, non-manager 403', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const fdMgr = await loginAs(api, 'fd_manager');
    const rec = await loginAs(api, 'reception');
    const approvalId = await recordPayment(api, rec, 500, 'rev-guard-1');
    const dec = await decide(api, admin, approvalId, 'APPROVED', 'ok');
    assert.equal(dec.status, 200, JSON.stringify(dec.json));

    const short = await reverse(api, admin, approvalId, 'خطأ');
    assert.equal(short.status, 400, 'reason shorter than 10 chars must fail');
    const noManager = await reverse(api, fdMgr, approvalId, 'سبب طويل كافٍ للعكس هنا');
    assert.equal(noManager.status, 403, 'fd_manager is not a manager role for reversal');

    const ok = await reverse(api, admin, approvalId, 'سبب طويل كافٍ للعكس هنا');
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const twice = await reverse(api, admin, approvalId, 'سبب طويل كافٍ للعكس هنا');
    assert.equal(twice.status, 409);
    assert.equal(twice.json.error, 'ALREADY_REVERSED');

    const pendingId = await recordPayment(api, rec, 500, 'rev-guard-2');
    const pending = await reverse(api, admin, pendingId, 'سبب طويل كافٍ للعكس هنا');
    assert.equal(pending.status, 409);
    assert.equal(pending.json.error, 'REVERSE_PENDING');
  } finally {
    await close();
  }
});

test('reverse expense: container restored, expense REVERSED, trial balance balanced', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const treasurer = await loginAs(api, 'treasurer');
    const db = getDb();
    const cat = db.prepare("SELECT id FROM expense_categories WHERE section = 'OPERATIONS' LIMIT 1").get() as { id: number };
    const cashId = containerIdByKind('CASH');
    const cashBefore = containerTotalBalance(cashId);
    const today = new Date().toISOString().slice(0, 10);
    const res = await api('/api/expenses', {
      method: 'POST',
      token: treasurer,
      headers: { 'Idempotency-Key': 'rev-exp-1' },
      body: { section: 'OPERATIONS', categoryId: cat.id, amount: 200, containerId: cashId, payee: 'مورد اختبار', date: today, notes: 'rev exp', noReceiptReason: 'لا يوجد إيصال ورقي من البائع' }
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const approvalId = Number((res.json.expense as Record<string, unknown>).approval_request_id);
    const dec = await decide(api, admin, approvalId, 'APPROVED', 'ok');
    assert.equal(dec.status, 200, JSON.stringify(dec.json));
    assert.equal(containerTotalBalance(cashId), cashBefore - 200);
    const rev = await reverse(api, admin, approvalId, 'مصروف سُجل بالخطأ — عكس');
    assert.equal(rev.status, 200, JSON.stringify(rev.json));
    assert.equal(containerTotalBalance(cashId), cashBefore);
    const exp = db.prepare('SELECT status FROM expenses WHERE approval_request_id = ?').get(approvalId) as { status: string };
    assert.equal(exp.status, 'REVERSED');
    assert.ok(trialBalanceBalanced());
  } finally {
    await close();
  }
});

test('reverse advance: approved-but-undisbursed (no money) and disbursed (JE + container restored)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const hr = await loginAs(api, 'hr');
    const treasurer = await loginAs(api, 'treasurer');
    const empId = await createEmployee(api, hr);

    // (a) Approved only — reversal moves no money.
    const a1 = await api('/api/hr/advances', { method: 'POST', token: hr, body: { employeeId: empId, amount: 1000, installments: 1, reason: 'سلفة اختبار' } });
    assert.equal(a1.status, 201, JSON.stringify(a1.json));
    const appr1 = Number(a1.json.approvalRequestId);
    assert.equal((await decide(api, admin, appr1, 'APPROVED', 'ok')).status, 200);
    const rev1 = await reverse(api, admin, appr1, 'سلفة أُلغيت قبل الصرف');
    assert.equal(rev1.status, 200, JSON.stringify(rev1.json));
    assert.equal(rev1.json.reversalJournalEntryId, null, 'no money moved at approval, so no reversal journal');
    const adv1 = getDb().prepare('SELECT status FROM employee_advances WHERE id = ?').get(Number((a1.json.advance as { id: number }).id)) as { status: string };
    assert.equal(adv1.status, 'REVERSED');
    assert.ok(trialBalanceBalanced());

    // (b) Disbursed — reversal returns the cash and reverses the JE.
    const a2 = await api('/api/hr/advances', { method: 'POST', token: hr, body: { employeeId: empId, amount: 800, installments: 1, reason: 'سلفة اختبار ثانية' } });
    assert.equal(a2.status, 201, JSON.stringify(a2.json));
    const appr2 = Number(a2.json.approvalRequestId);
    assert.equal((await decide(api, admin, appr2, 'APPROVED', 'ok')).status, 200);
    const cashId = containerIdByKind('CASH');
    const cashBefore = containerTotalBalance(cashId);
    const disb = await api(`/api/hr/advances/${Number((a2.json.advance as { id: number }).id)}/disburse`, {
      method: 'POST',
      token: treasurer,
      body: { containerId: cashId }
    });
    assert.equal(disb.status, 200, JSON.stringify(disb.json));
    assert.equal(containerTotalBalance(cashId), cashBefore - 800);
    const rev2 = await reverse(api, admin, appr2, 'سلفة صُرفت بالخطأ — عكس');
    assert.equal(rev2.status, 200, JSON.stringify(rev2.json));
    assert.ok(rev2.json.reversalJournalEntryId);
    assert.equal(containerTotalBalance(cashId), cashBefore);
    assert.ok(trialBalanceBalanced());
  } finally {
    await close();
  }
});

test('reverse payroll run + exchange + manual journal', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const mgr = await loginAs(api, 'manager');
    const hr = await loginAs(api, 'hr');
    const rec = await loginAs(api, 'reception');
    const accountant = await loginAs(api, 'accountant');

    // Payroll run: create → submit → approve → reverse via approval.
    const empId = await createEmployee(api, hr);
    const runRes = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: '2026-11' } });
    assert.equal(runRes.status, 201, JSON.stringify(runRes.json));
    const run = runRes.json.run as { id: number; voucher_number: string };
    const sub = await api(`/api/hr/payroll/runs/${run.id}/submit`, { method: 'POST', token: hr });
    assert.equal(sub.status, 200, JSON.stringify(sub.json));
    const runAppr = Number(sub.json.approvalRequestId);
    assert.equal((await decide(api, mgr, runAppr, 'APPROVED', 'ok')).status, 200);
    const runBefore = getDb().prepare('SELECT journal_entry_id FROM payroll_runs WHERE id = ?').get(run.id) as { journal_entry_id: number | null };
    const revRun = await reverse(api, admin, runAppr, 'مسير رواتب أُرسل بالخطأ — عكس');
    assert.equal(revRun.status, 200, JSON.stringify(revRun.json));
    const runAfter = getDb().prepare('SELECT status FROM payroll_runs WHERE id = ?').get(run.id) as { status: string };
    assert.equal(runAfter.status, 'REVERSED');
    if (runBefore.journal_entry_id) {
      // reverseRun mirrors the accrual JE (a balancing mirror entry) —
      // it does NOT mark the original REVERSED; the mirror is the proof.
      assert.ok(revRun.json.reversalJournalEntryId, 'accrual JE must be mirrored');
      const mirror = getDb()
        .prepare('SELECT status, source_module FROM journal_entries WHERE id = ?')
        .get(Number(revRun.json.reversalJournalEntryId)) as { status: string; source_module: string };
      assert.equal(mirror.status, 'POSTED');
      assert.equal(mirror.source_module, 'HR_PAYROLL_REVERSAL');
    }
    assert.ok(trialBalanceBalanced());

    // Exchange: record → approve → reverse; containers return.
    seedFxRate('USD', 'EGP', 50);
    const ex = await api('/api/frontdesk/exchange', {
      method: 'POST',
      token: rec,
      headers: { 'Idempotency-Key': 'rev-exch-1' },
      body: { guestName: 'ضيف اختبار', direction: 'FOREIGN_TO_BASE', foreignCurrency: 'USD', foreignAmount: 100, approvalMethod: 'SYSTEM' }
    });
    assert.equal(ex.status, 201, JSON.stringify(ex.json));
    const exAppr = Number(ex.json.approvalRequestId);
    assert.equal((await decide(api, mgr, exAppr, 'APPROVED', 'ok')).status, 200);
    const revEx = await reverse(api, admin, exAppr, 'صرافة سُجلت بالخطأ — عكس');
    assert.equal(revEx.status, 200, JSON.stringify(revEx.json));
    const exRow = getDb().prepare('SELECT status FROM currency_exchanges WHERE approval_request_id = ?').get(exAppr) as { status: string };
    assert.equal(exRow.status, 'REVERSED');
    assert.ok(trialBalanceBalanced());

    // Manual journal: draft → approve → reverse.
    const coa = getDb().prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND is_postable = 1 ORDER BY id LIMIT 2').all(pid()) as Array<{ id: number }>;
    const je = await api('/api/accounting/journals', {
      method: 'POST',
      token: accountant,
      headers: { 'Idempotency-Key': 'rev-je-1' },
      body: { description: 'قيد يدوي للعكس', lines: [{ accountId: coa[0].id, debit: 100, credit: 0 }, { accountId: coa[1].id, debit: 0, credit: 100 }] }
    });
    assert.equal(je.status, 201, JSON.stringify(je.json));
    const jeAppr = Number(je.json.approvalRequestId);
    assert.equal((await decide(api, mgr, jeAppr, 'APPROVED', 'ok')).status, 200);
    const revJe = await reverse(api, admin, jeAppr, 'قيد يدوي أُرحل بالخطأ — عكس');
    assert.equal(revJe.status, 200, JSON.stringify(revJe.json));
    const jeRow = getDb().prepare('SELECT status FROM journal_entries WHERE id = ?').get(Number(je.json.id)) as { status: string };
    assert.equal(jeRow.status, 'REVERSED');
    assert.ok(trialBalanceBalanced());
    void empId;
  } finally {
    await close();
  }
});

test('reverse not-reversible types → 400 with a clear Arabic message (cancel fee, discount, shift)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const db = getDb();
    const mkApproved = (op: string, entity: string, entityId: string): number =>
      Number(
        db
          .prepare(
            `INSERT INTO approval_requests (property_id, request_number, operation_type, entity_type, entity_id, amount, currency, reason, payload_json, attachments_json, status, requested_by)
             VALUES (?, ?, ?, ?, ?, 100, 'EGP', 'طلب اختبار معتمَد', '{}', '[]', 'APPROVED', 1)`
          )
          .run(pid(), `APR-TEST-${op}-${Date.now()}-${Math.floor(Math.random() * 10000)}`, op, entity, entityId).lastInsertRowid
      );
    for (const [op, entity] of [
      ['BOOKING_CANCEL_FEE', 'STAY'],
      ['EXCEPTIONAL_DISCOUNT', 'BOOKING'],
      ['SHIFT_RECEIVE', 'FD_SHIFT']
    ] as const) {
      const id = mkApproved(op, entity, '1');
      const res = await reverse(api, admin, id, 'سبب طويل كافٍ للعكس هنا');
      assert.equal(res.status, 400, `${op} must refuse reversal: ${JSON.stringify(res.json)}`);
      assert.ok((res.json.message as string).length > 10, 'reversal refusal must explain why in Arabic');
      assert.equal(approvalRow(id).status, 'APPROVED', 'refused reversal must not change the status');
    }
  } finally {
    await close();
  }
});
