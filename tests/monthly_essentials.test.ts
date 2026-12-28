import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { dueDateFor, entryStatus } from '../server/services/monthlyEssentialsService.ts';

/**
 * Monthly essentials (المصروفات الأساسية الشهرية, migration 095).
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 * Seed bank container CNT-CB-BANK holds 350,000 in the MAIN portion.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-me-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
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
        try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ }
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
    let json: Record<string, any> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json };
  };
}
type Api = ReturnType<typeof makeApi>;

async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}

function pid(): number {
  return (getDb().prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id;
}
function bankContainerId(): number {
  return (getDb().prepare("SELECT id FROM cash_containers WHERE property_id = ? AND code = 'CNT-CB-BANK'").get(pid()) as { id: number }).id;
}
function bankMainPortion(): number {
  const row = getDb().prepare(
    `SELECT cbc.balance AS b FROM cash_box_containers cbc
     JOIN cash_boxes cb ON cb.id = cbc.cash_box_id
     WHERE cbc.property_id = ? AND cbc.container_id = ? AND cb.code = 'CB-MAIN'`
  ).get(pid(), bankContainerId()) as { b: number };
  return Number(row.b);
}
function currentMonth(): string {
  return new Date().toISOString().slice(0, 7);
}
function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return d.toISOString().slice(0, 7);
}

test('pure: due date clamps to month end; status ladder', () => {
  assert.equal(dueDateFor('2027-02', 31), '2027-02-28');
  assert.equal(dueDateFor('2027-01', 5), '2027-01-05');
  assert.equal(entryStatus(100, 100, '2027-01-01', '2027-01-10'), 'PAID');
  assert.equal(entryStatus(100, 40, '2027-01-01', '2027-01-10'), 'PARTIAL');
  assert.equal(entryStatus(100, 0, '2027-01-01', '2027-01-10'), 'OVERDUE');
  assert.equal(entryStatus(100, 0, '2027-01-10', '2027-01-10'), 'DUE');
  assert.equal(entryStatus(100, 0, '2027-01-20', '2027-01-10'), 'UPCOMING');
});

test('seed items carry no amounts; rollover copies expected; editing an item never rewrites a past month', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const month = currentMonth();
    const prev = shiftMonth(month, -1);
    const next = shiftMonth(month, 1);

    const itemsRes = await api('/api/monthly-essentials/items', { token: mgr });
    assert.equal(itemsRes.status, 200, JSON.stringify(itemsRes.json));
    const names = itemsRes.json.items.map((i: any) => i.name_ar);
    for (const n of ['إيجار', 'كهرباء', 'مياه', 'مرتبات', 'تأمينات', 'إنترنت']) {
      assert.ok(names.includes(n), `seed item ${n}`);
    }
    for (const i of itemsRes.json.items) assert.equal(Number(i.expected_amount), 0, 'no invented amounts');
    const rent = itemsRes.json.items.find((i: any) => i.name_ar === 'إيجار');
    const elec = itemsRes.json.items.find((i: any) => i.name_ar === 'كهرباء');
    assert.equal(elec.kind, 'ELECTRICITY');
    assert.ok(rent.category_id, 'rent linked to its expense category');

    // Manager fills his numbers, then opens last month + this month.
    let r = await api(`/api/monthly-essentials/items/${rent.id}`, {
      method: 'PUT', token: mgr, body: { expectedAmount: 80000, dueDay: 1 }
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    r = await api(`/api/monthly-essentials?month=${prev}`, { token: mgr });
    assert.equal(r.status, 200);
    const prevRent = r.json.entries.find((e: any) => e.nameAr === 'إيجار');
    assert.equal(prevRent.expectedAmount, 80000);
    assert.equal(prevRent.dueAmount, 80000);
    assert.equal(prevRent.status, 'OVERDUE', 'unpaid past-month rent is overdue');
    assert.ok(r.json.alerts.overdue.some((a: any) => a.nameAr === 'إيجار'), 'overdue alert listed');
    assert.equal(r.json.totals.totalRemaining, 80000);

    // Rent rises: the past month must NOT change; the next month does.
    r = await api(`/api/monthly-essentials/items/${rent.id}`, {
      method: 'PUT', token: mgr, body: { expectedAmount: 90000 }
    });
    assert.equal(r.status, 200);
    r = await api(`/api/monthly-essentials?month=${prev}`, { token: mgr });
    assert.equal(r.json.entries.find((e: any) => e.nameAr === 'إيجار').expectedAmount, 80000, 'past month frozen');
    r = await api(`/api/monthly-essentials?month=${next}`, { token: mgr });
    assert.equal(r.json.entries.find((e: any) => e.nameAr === 'إيجار').expectedAmount, 90000, 'new month uses new amount');

    // Re-opening a month creates nothing twice.
    const count = (getDb().prepare('SELECT COUNT(*) AS n FROM monthly_essential_entries WHERE property_id = ? AND month = ?').get(pid(), prev) as { n: number }).n;
    await api(`/api/monthly-essentials?month=${prev}`, { token: mgr });
    const count2 = (getDb().prepare('SELECT COUNT(*) AS n FROM monthly_essential_entries WHERE property_id = ? AND month = ?').get(pid(), prev) as { n: number }).n;
    assert.equal(count2, count, 'rollover idempotent');
  } finally {
    await close();
  }
});

test('electricity: estimate first, real bill replaces it and the difference shows', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const month = currentMonth();
    const items = (await api('/api/monthly-essentials/items', { token: mgr })).json.items;
    const elec = items.find((i: any) => i.name_ar === 'كهرباء');
    await api(`/api/monthly-essentials/items/${elec.id}`, { method: 'PUT', token: mgr, body: { expectedAmount: 5000 } });

    let view = (await api(`/api/monthly-essentials?month=${month}`, { token: mgr })).json;
    let line = view.entries.find((e: any) => e.nameAr === 'كهرباء');
    assert.equal(line.expectedAmount, 5000);
    assert.equal(line.actualAmount, null);
    assert.equal(line.dueAmount, 5000, 'estimate is what is owed until the bill arrives');
    assert.equal(line.difference, null);

    const r = await api(`/api/monthly-essentials/entries/${line.entryId}/actual`, {
      method: 'PUT', token: mgr, body: { actualAmount: 6200 }
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    line = r.json.view.entries.find((e: any) => e.nameAr === 'كهرباء');
    assert.equal(line.actualAmount, 6200);
    assert.equal(line.difference, 1200, 'bill − estimate shown');
    assert.equal(line.dueAmount, 6200);
    assert.equal(line.remainingAmount, 6200);
    assert.equal(r.json.view.totals.totalRemaining, 6200);
  } finally {
    await close();
  }
});

test('partial then full payment: one balanced expense each, container moves once, overpay and replay refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const month = currentMonth();
    const items = (await api('/api/monthly-essentials/items', { token: mgr })).json.items;
    const rent = items.find((i: any) => i.name_ar === 'إيجار');
    await api(`/api/monthly-essentials/items/${rent.id}`, { method: 'PUT', token: mgr, body: { expectedAmount: 10000, dueDay: 28 } });
    const view = (await api(`/api/monthly-essentials?month=${month}`, { token: mgr })).json;
    const line = view.entries.find((e: any) => e.nameAr === 'إيجار');
    const bank = bankContainerId();
    const portionBefore = bankMainPortion();

    // Partial 4,000 with an idempotency key; replaying it must not double-pay.
    const pay1 = await api(`/api/monthly-essentials/entries/${line.entryId}/pay`, {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'me-test-pay-1' },
      body: { amount: 4000, containerId: bank }
    });
    assert.equal(pay1.status, 201, JSON.stringify(pay1.json));
    assert.ok(pay1.json.payment.journalNumber, 'manager payment posts directly');
    const replay = await api(`/api/monthly-essentials/entries/${line.entryId}/pay`, {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'me-test-pay-1' },
      body: { amount: 4000, containerId: bank }
    });
    assert.equal(replay.json.payment.id, pay1.json.payment.id, 'replay returns the same payment');
    let expenseCount = (getDb().prepare('SELECT COUNT(*) AS n FROM expenses WHERE property_id = ?').get(pid()) as { n: number }).n;
    assert.equal(expenseCount, 1, 'exactly one expense after replay');

    let after = pay1.json.view.entries.find((e: any) => e.nameAr === 'إيجار');
    assert.equal(after.paidAmount, 4000);
    assert.equal(after.remainingAmount, 6000);
    assert.equal(after.status, 'PARTIAL');
    assert.equal(bankMainPortion(), portionBefore - 4000, 'container portion moved exactly once');

    // Balanced journal for the partial payment.
    const exp = getDb().prepare('SELECT * FROM expenses WHERE id = ?').get(pay1.json.payment.expenseId) as any;
    assert.equal(exp.status, 'APPROVED');
    const sums = getDb().prepare(
      'SELECT COALESCE(SUM(debit),0) AS d, COALESCE(SUM(credit),0) AS c FROM journal_lines WHERE journal_entry_id = ?'
    ).get(exp.journal_entry_id) as { d: number; c: number };
    assert.equal(Number(sums.d), 4000);
    assert.equal(Number(sums.c), 4000, 'journal balanced');

    // Overpaying the remaining 6,000 is refused, nothing recorded.
    const over = await api(`/api/monthly-essentials/entries/${line.entryId}/pay`, {
      method: 'POST', token: mgr, body: { amount: 6000.01, containerId: bank }
    });
    assert.equal(over.status, 409, JSON.stringify(over.json));

    // Pay the rest → PAID, remaining 0.
    const pay2 = await api(`/api/monthly-essentials/entries/${line.entryId}/pay`, {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'me-test-pay-2' },
      body: { amount: 6000, containerId: bank }
    });
    assert.equal(pay2.status, 201, JSON.stringify(pay2.json));
    after = pay2.json.view.entries.find((e: any) => e.nameAr === 'إيجار');
    assert.equal(after.paidAmount, 10000);
    assert.equal(after.remainingAmount, 0);
    assert.equal(after.status, 'PAID');
    assert.equal(bankMainPortion(), portionBefore - 10000);
    expenseCount = (getDb().prepare('SELECT COUNT(*) AS n FROM expenses WHERE property_id = ?').get(pid()) as { n: number }).n;
    assert.equal(expenseCount, 2, 'two payments = two expenses, never a duplicate');
    assert.equal(pay2.json.view.totals.totalRemaining, 0);
    assert.ok(pay2.json.view.liquidity.confirmedLiquidity > 0, 'liquidity comparison present for manager');
  } finally {
    await close();
  }
});

test('salaries come from the approved payroll run — no duplicate salary expense', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const month = currentMonth();
    const view0 = (await api(`/api/monthly-essentials?month=${month}`, { token: mgr })).json;
    const sal0 = view0.entries.find((e: any) => e.nameAr === 'مرتبات');
    assert.equal(sal0.payroll, null, 'no run yet');
    assert.equal(sal0.dueAmount, 0);

    const mgrId = (getDb().prepare("SELECT id FROM users WHERE username = 'manager'").get() as { id: number }).id;
    getDb().prepare(
      `INSERT INTO payroll_runs (property_id, period_month, voucher_number, status, gross_total, net_total, prepared_by)
       VALUES (?, ?, 'PAY-TEST-1', 'APPROVED', 32000, 30000, ?)`
    ).run(pid(), month, mgrId);

    const view1 = (await api(`/api/monthly-essentials?month=${month}`, { token: mgr })).json;
    const sal1 = view1.entries.find((e: any) => e.nameAr === 'مرتبات');
    assert.equal(sal1.dueAmount, 30000, 'due = approved run net total');
    assert.equal(sal1.paidAmount, 0);
    assert.equal(sal1.remainingAmount, 30000);
    assert.equal(sal1.payroll.voucherNumber, 'PAY-TEST-1');

    // Paying salaries from here is refused — the run owns the money.
    const pay = await api(`/api/monthly-essentials/entries/${sal1.entryId}/pay`, {
      method: 'POST', token: mgr, body: { amount: 30000, containerId: bankContainerId() }
    });
    assert.equal(pay.status, 409, JSON.stringify(pay.json));
    const expenseCount = (getDb().prepare('SELECT COUNT(*) AS n FROM expenses WHERE property_id = ?').get(pid()) as { n: number }).n;
    assert.equal(expenseCount, 0, 'no duplicate salary expense created');

    getDb().prepare("UPDATE payroll_runs SET status = 'PAID' WHERE property_id = ? AND period_month = ?").run(pid(), month);
    const view2 = (await api(`/api/monthly-essentials?month=${month}`, { token: mgr })).json;
    const sal2 = view2.entries.find((e: any) => e.nameAr === 'مرتبات');
    assert.equal(sal2.paidAmount, 30000);
    assert.equal(sal2.remainingAmount, 0);
    assert.equal(sal2.status, 'PAID');
  } finally {
    await close();
  }
});

test('permissions: reception 403 everywhere; accounting manager pays via approval; reversal is manager-only with reason', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const acc = await loginAs(api, 'acc_manager');
    const rec = await loginAs(api, 'reception');
    const month = currentMonth();

    for (const [method, url] of [
      ['GET', `/api/monthly-essentials?month=${month}`],
      ['GET', '/api/monthly-essentials/items'],
      ['POST', '/api/monthly-essentials/items'],
      ['GET', '/api/monthly-essentials/report']
    ] as const) {
      const r = await api(url, { method, token: rec, body: method === 'POST' ? { nameAr: 'x' } : undefined });
      assert.equal(r.status, 403, `reception ${method} ${url} must be 403, got ${r.status}`);
    }

    const items = (await api('/api/monthly-essentials/items', { token: mgr })).json.items;
    const net = items.find((i: any) => i.name_ar === 'إنترنت');
    await api(`/api/monthly-essentials/items/${net.id}`, { method: 'PUT', token: mgr, body: { expectedAmount: 1500 } });
    const view = (await api(`/api/monthly-essentials?month=${month}`, { token: acc })).json;
    const line = view.entries.find((e: any) => e.nameAr === 'إنترنت');
    const portionBefore = bankMainPortion();

    // Accounting manager records → pending approval, NOT counted paid.
    const pay = await api(`/api/monthly-essentials/entries/${line.entryId}/pay`, {
      method: 'POST', token: acc, headers: { 'Idempotency-Key': 'me-test-acc-1' },
      body: { amount: 1500, containerId: bankContainerId() }
    });
    assert.equal(pay.status, 201, JSON.stringify(pay.json));
    assert.ok(pay.json.payment.approvalRequestId, 'goes to Approvals Center');
    let after = pay.json.view.entries.find((e: any) => e.nameAr === 'إنترنت');
    assert.equal(after.paidAmount, 0, 'pending never counts as paid');
    assert.equal(after.pendingAmount, 1500);
    assert.equal(bankMainPortion(), portionBefore, 'no money moved before approval');

    const decide = await api(`/api/approvals/${pay.json.payment.approvalRequestId}/decide`, {
      method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'اعتماد إنترنت الشهر' }
    });
    assert.equal(decide.status, 200, JSON.stringify(decide.json));
    const view2 = (await api(`/api/monthly-essentials?month=${month}`, { token: mgr })).json;
    after = view2.entries.find((e: any) => e.nameAr === 'إنترنت');
    assert.equal(after.paidAmount, 1500, 'counts once approved');
    assert.equal(after.status, 'PAID');
    assert.equal(bankMainPortion(), portionBefore - 1500);

    // Reversal: accounting manager refused; manager needs a reason.
    const paymentId = after.payments[0].id;
    let r = await api(`/api/monthly-essentials/payments/${paymentId}/reverse`, {
      method: 'POST', token: acc, body: { reason: 'سبب عكس طويل بما يكفي' }
    });
    assert.equal(r.status, 403, 'reversal is manager/admin only');
    r = await api(`/api/monthly-essentials/payments/${paymentId}/reverse`, {
      method: 'POST', token: mgr, body: { reason: 'قصير' }
    });
    assert.equal(r.status, 400, 'reason required');
    r = await api(`/api/monthly-essentials/payments/${paymentId}/reverse`, {
      method: 'POST', token: mgr, body: { reason: 'اتدفع مرتين بالغلط من المحفظة' }
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    after = r.json.view.entries.find((e: any) => e.nameAr === 'إنترنت');
    assert.equal(after.paidAmount, 0, 'reversal un-counts the payment');
    assert.equal(after.remainingAmount, 1500);
    assert.equal(bankMainPortion(), portionBefore, 'money back in the same container portion');
    const exp = getDb().prepare('SELECT status FROM expenses WHERE id = ?').get(pay.json.payment.expenseId) as { status: string };
    assert.equal(exp.status, 'REVERSED');
  } finally {
    await close();
  }
});
