import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * QA 2027-01-01 — «أول يناير والفلوس» adversarial round.
 * (أ) payment-method correction/reversal for every method, root fix:
 *     transfer+InstaPay are ONE method (BANK_INSTAPAY) on the bank
 *     container — correction TO InstaPay used to die always with
 *     NO_CONTAINER_FOR_METHOD (separate INSTAPAY container merged
 *     away by migration 100). InstaPay EGP-only; USD transfer only
 *     into the accommodation bank account; folio/corporate/cheque
 *     refuse; a currency with no linked container refuses.
 * (ب) year boundary: future/absurd dates on expense/journal/payroll/
 *     essentials, future month close, Dec journal reversed in Jan
 *     (mirror dated in the open period, never backdated), voucher
 *     numbering per document year with no Dec/Jan collision.
 * (ج) concurrency + type/injection attacks on correction/reversal.
 * Every attack must be refused AND every legitimate control succeed;
 * counters are printed per group. Fresh-seed isolated DB per group.
 */

let attacks = 0;
let controls = 0;
function attack(name: string, ok: boolean, detail?: unknown): void {
  attacks += 1;
  assert.ok(ok, `ATTACK NOT REFUSED: ${name} ${JSON.stringify(detail ?? '')}`);
}
function control(name: string, ok: boolean, detail?: unknown): void {
  controls += 1;
  assert.ok(ok, `CONTROL FAILED: ${name} ${JSON.stringify(detail ?? '')}`);
}

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-qa0101-${Date.now()}-${bootN}.db`);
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
        try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup race */ }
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
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json };
  };
}
type Api = ReturnType<typeof makeApi>;

async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username}: ${JSON.stringify(res.json)}`);
  const token = String(res.json.token);
  if (username === 'reception') {
    await api('/api/shifts/open', { method: 'POST', token, body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  }
  return token;
}

const pid = (): number => (getDb().prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id;
const cairoToday = (): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const containerByCode = (code: string): { id: number; kind: string; currency: string } =>
  getDb().prepare('SELECT id, kind, currency FROM cash_containers WHERE code = ?').get(code) as { id: number; kind: string; currency: string };
const containerTotal = (containerId: number): number =>
  Number((getDb().prepare('SELECT COALESCE(SUM(balance),0) t FROM cash_box_containers WHERE property_id = ? AND container_id = ?')
    .get(pid(), containerId) as { t: number }).t);
const paymentRow = (approvalId: number): Record<string, unknown> =>
  getDb().prepare('SELECT * FROM payments WHERE approval_request_id = ?').get(approvalId) as Record<string, unknown>;
function trialBalanced(): boolean {
  const row = getDb().prepare(
    `SELECT COALESCE(SUM(jl.debit),0) d, COALESCE(SUM(jl.credit),0) c
     FROM journal_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id
     WHERE je.property_id = ? AND je.status = 'POSTED'`
  ).get(pid()) as { d: number; c: number };
  return Math.round(Number(row.d) * 100) === Math.round(Number(row.c) * 100);
}

async function recordPayment(api: Api, token: string, amount: number, key: string, extra: Record<string, unknown> = {}): Promise<number> {
  const res = await api('/api/payments', {
    method: 'POST', token, headers: { 'Idempotency-Key': key },
    body: { bookingId: 1, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount, notes: 'QA0101', ...extra }
  });
  assert.equal(res.status, 201, `payment: ${JSON.stringify(res.json)}`);
  return Number(res.json.approvalRequestId);
}
const decide = (api: Api, token: string, id: number) =>
  api(`/api/approvals/${id}/decide`, { method: 'POST', token, body: { decision: 'APPROVED', reason: 'QA0101' } });
const correct = (api: Api, token: string, id: number, body: Record<string, unknown>) =>
  api(`/api/approvals/${id}/correct-method`, { method: 'POST', token, body });
const reverse = (api: Api, token: string, id: number, body: Record<string, unknown>) =>
  api(`/api/approvals/${id}/reverse`, { method: 'POST', token, body });

// ---------------------------------------------------------------- (أ) EGP
test('QA0101-A EGP correction matrix: every method corrects/reverses, folio/corporate/cheque refuse', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const rec = await loginAs(api, 'reception');
    const cash = containerByCode('CNT-CB-FB');
    const bank = containerByCode('CNT-CB-BANK');
    const fawry = containerByCode('CNT-FAWRY');
    const wallet = containerByCode('CNT-CB-VODACASH');

    // Pending: CASH -> INSTAPAY alias lands on the bank container.
    const p1 = await recordPayment(api, rec, 700, 'qa0101-a1');
    let r = await correct(api, admin, p1, { payment_method: 'INSTAPAY', reason: 'الضيف دفع إنستاباي' });
    control('pending CASH->INSTAPAY alias', r.status === 200 && r.json.toMethod === 'BANK_INSTAPAY', r.json);
    control('stored BANK_TRANSFER on bank container',
      paymentRow(p1).payment_method === 'BANK_TRANSFER' && paymentRow(p1).container_id === bank.id, paymentRow(p1));
    // Same method via the other alias is still the same method.
    r = await correct(api, admin, p1, { payment_method: 'BANK_TRANSFER', reason: 'نفس الطريقة' });
    attack('BANK_TRANSFER after BANK_INSTAPAY = same method', r.status === 400 && r.json.error === 'SAME_METHOD', r.json);
    r = await correct(api, admin, p1, { payment_method: 'bank_instapay', reason: 'نفس الطريقة صغير' });
    attack('lowercase same method', r.status === 400 && r.json.error === 'SAME_METHOD', r.json);

    // Executed: walk every container method, money moves exactly once each leg.
    const p2 = await recordPayment(api, rec, 1000, 'qa0101-a2');
    assert.equal((await decide(api, admin, p2)).status, 200);
    const totals0 = [cash, bank, fawry, wallet].map((c) => containerTotal(c.id));
    const legs: Array<[string, { id: number }, string]> = [
      ['BANK_INSTAPAY', bank, 'BANK_TRANSFER'],
      ['FAWRY', fawry, 'WALLET'],
      ['WALLET', wallet, 'WALLET'],
      ['VODAFONE', wallet, 'WALLET'], // alias of WALLET -> same, must refuse
      ['CASH', cash, 'CASH']
    ];
    for (const [method, cont, stored] of legs) {
      const before = containerTotal(cont.id);
      r = await correct(api, admin, p2, { payment_method: method, reason: `QA0101 إلى ${method}` });
      if (method === 'VODAFONE') {
        attack('VODAFONE alias after WALLET = same method', r.status === 400 && r.json.error === 'SAME_METHOD', r.json);
        continue;
      }
      control(`executed correction -> ${method}`, r.status === 200 && r.json.executed === true, r.json);
      control(`${method} container +1000`, Math.abs(containerTotal(cont.id) - before - 1000) < 0.005,
        { before, after: containerTotal(cont.id) });
      control(`${method} stored method`, paymentRow(p2).payment_method === stored && paymentRow(p2).container_id === cont.id, paymentRow(p2));
    }
    const totals1 = [cash, bank, fawry, wallet].map((c) => containerTotal(c.id));
    control('round trip returns every container to start',
      totals0.every((t, i) => Math.abs(t - totals1[i]) < 0.005), { totals0, totals1 });
    control('trial balance balanced after matrix', trialBalanced());

    // Refusals: folio / corporate / cheque / unknown.
    for (const [method, code] of [['FOLIO', 'NO_CONTAINER_FOR_METHOD'], ['CORPORATE_AR', 'NO_CONTAINER_FOR_METHOD'],
      ['CHEQUE', 'PAYMENT_METHOD_DISABLED'], ['BITCOIN', 'INVALID_METHOD']] as const) {
      r = await correct(api, admin, p2, { payment_method: method, reason: 'هجوم QA0101' });
      attack(`correct -> ${method} refused`, r.status === 400 && r.json.error === code, r.json);
    }
    control('refusals moved no money', [cash, bank, fawry, wallet].every((c, i) => Math.abs(containerTotal(c.id) - totals1[i]) < 0.005));

    // Reversal after correction: money leaves the CORRECTED container.
    const p3 = await recordPayment(api, rec, 500, 'qa0101-a3');
    assert.equal((await decide(api, admin, p3)).status, 200);
    r = await correct(api, admin, p3, { payment_method: 'BANK_INSTAPAY', reason: 'تصحيح قبل العكس' });
    control('correct before reversal', r.status === 200, r.json);
    const bankBefore = containerTotal(bank.id);
    const cashBefore = containerTotal(cash.id);
    r = await reverse(api, admin, p3, { reason: 'عكس بعد التصحيح QA0101' });
    control('reverse corrected payment', r.status === 200 && r.json.status === 'REVERSED', r.json);
    control('reversal took money from bank, not cash',
      Math.abs(containerTotal(bank.id) - bankBefore + 500) < 0.005 && Math.abs(containerTotal(cash.id) - cashBefore) < 0.005,
      { bank: containerTotal(bank.id), cash: containerTotal(cash.id) });
    r = await correct(api, admin, p3, { payment_method: 'CASH', reason: 'تصحيح معكوس' });
    attack('correct a reversed payment', r.status === 409 && r.json.error === 'ALREADY_REVERSED', r.json);
    control('trial balance balanced at end of A-EGP', trialBalanced());
    console.log(`QA0101 A-EGP cumulative attacks=${attacks} controls=${controls}`);
  } finally { await close(); }
});

// ---------------------------------------------------------------- (أ) USD
test('QA0101-A USD: transfer to accommodation bank only, InstaPay EGP-only, no-container currencies refuse', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const rec = await loginAs(api, 'reception');
    getDb().prepare(
      `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at)
       VALUES (?, 'USD', 'EGP', 50, 'qa0101', datetime('now'))`
    ).run(pid());
    const usdCash = containerByCode('CNT-USD-CASH');
    const usdBank = containerByCode('CNT-USD-BANK');

    const p = await recordPayment(api, rec, 20, 'qa0101-usd1',
      { currency: 'USD', containerId: usdCash.id, cashBoxId: 2 });
    assert.equal((await decide(api, admin, p)).status, 200);
    // Explicit INSTAPAY on a USD payment is a category error.
    let r = await correct(api, admin, p, { payment_method: 'INSTAPAY', reason: 'إنستاباي دولار؟' });
    attack('INSTAPAY alias on USD payment', r.status === 400 && r.json.error === 'INSTAPAY_EGP_ONLY', r.json);
    // Fawry/wallet have no USD container — must not land in EGP tills.
    for (const method of ['FAWRY', 'WALLET', 'CARD']) {
      r = await correct(api, admin, p, { payment_method: method, reason: `QA0101 ${method} USD` });
      attack(`${method} correction of USD payment (no USD container)`, r.status >= 400, r.json);
    }
    control('USD still in USD cash after refusals', paymentRow(p).container_id === usdCash.id, paymentRow(p));
    // Accommodation USD bank transfer is the legitimate path.
    const usdBankBefore = containerTotal(usdBank.id);
    r = await correct(api, admin, p, { payment_method: 'BANK_INSTAPAY', reason: 'تحويل دولار بوكينج' });
    control('USD CASH->BANK_INSTAPAY (accommodation)', r.status === 200, r.json);
    control('USD bank container +20 USD', Math.abs(containerTotal(usdBank.id) - usdBankBefore - 20) < 0.005,
      { before: usdBankBefore, after: containerTotal(usdBank.id) });
    // Reversal returns the 20 USD from the bank container.
    r = await reverse(api, admin, p, { reason: 'عكس تحويل دولار QA0101' });
    control('reverse USD bank payment', r.status === 200, r.json);
    control('USD bank container restored', Math.abs(containerTotal(usdBank.id) - usdBankBefore) < 0.005,
      { after: containerTotal(usdBank.id) });

    // Buffet USD money can never correct into the accommodation bank:
    // same payment shape, but pos_order_id marks it FB department.
    const p2 = await recordPayment(api, rec, 10, 'qa0101-usd2',
      { currency: 'USD', containerId: usdCash.id, cashBoxId: 2 });
    const orderIns = getDb().prepare(
      "INSERT INTO pos_orders (property_id, order_number, order_type, booking_id, total_amount, payment_status) VALUES (?, 'QA0101-FB-1', 'WALK_IN', 1, 10, 'PAID_DIRECT')"
    ).run(pid());
    getDb().prepare('UPDATE payments SET pos_order_id = ? WHERE approval_request_id = ?')
      .run(Number(orderIns.lastInsertRowid), p2);
    assert.equal((await decide(api, admin, p2)).status, 200);
    r = await correct(api, admin, p2, { payment_method: 'BANK_INSTAPAY', reason: 'بوفيه دولار إلى بنك الإقامة' });
    attack('buffet USD -> accommodation USD bank', r.status >= 400, r.json);
    control('buffet USD stayed in USD cash', paymentRow(p2).container_id === usdCash.id, paymentRow(p2));

    // A currency with no linked container at all (EUR legacy row).
    const p3 = await recordPayment(api, rec, 300, 'qa0101-eur1');
    getDb().prepare("UPDATE payments SET currency = 'EUR' WHERE approval_request_id = ?").run(p3);
    r = await correct(api, admin, p3, { payment_method: 'CASH', reason: 'يورو نقدي' });
    attack('EUR payment correction (no EUR container)', r.status >= 400, r.json);
    control('trial balance balanced at end of A-USD', trialBalanced());
    console.log(`QA0101 A-USD cumulative attacks=${attacks} controls=${controls}`);
  } finally { await close(); }
});

// ---------------------------------------------------------------- (ج)
test('QA0101-C concurrency, type confusion and injection in correction/reversal', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const rec = await loginAs(api, 'reception');
    const cash = containerByCode('CNT-CB-FB');
    const bank = containerByCode('CNT-CB-BANK');
    const fawry = containerByCode('CNT-FAWRY');

    // Two concurrent corrections of one executed payment.
    const p = await recordPayment(api, rec, 800, 'qa0101-c1');
    assert.equal((await decide(api, admin, p)).status, 200);
    const sum0 = containerTotal(cash.id) + containerTotal(bank.id) + containerTotal(fawry.id);
    const [r1, r2] = await Promise.all([
      correct(api, admin, p, { payment_method: 'BANK_INSTAPAY', reason: 'تصحيح متزامن أول' }),
      correct(api, admin, p, { payment_method: 'FAWRY', reason: 'تصحيح متزامن ثانٍ' })
    ]);
    const wins = [r1, r2].filter((x) => x.status === 200).length;
    control('concurrent corrections: at least one wins, none 500s',
      wins >= 1 && [r1, r2].every((x) => x.status === 200 || x.status === 409), [r1.json, r2.json]);
    const sum1 = containerTotal(cash.id) + containerTotal(bank.id) + containerTotal(fawry.id);
    control('concurrent corrections moved money once (total conserved)',
      Math.abs(sum1 - sum0) < 0.005, { sum0, sum1 });
    control('final container holds the 800 exactly once',
      [cash, bank, fawry].filter((c) => Number(paymentRow(p).container_id) === c.id).length === 1, paymentRow(p));
    control('trial balanced after concurrent corrections', trialBalanced());

    // Concurrent reverse + correct: exactly one reversal, money consistent.
    const p2 = await recordPayment(api, rec, 600, 'qa0101-c2');
    assert.equal((await decide(api, admin, p2)).status, 200);
    const cashWith = containerTotal(cash.id);
    const bankWith = containerTotal(bank.id);
    const [rv, co] = await Promise.all([
      reverse(api, admin, p2, { reason: 'عكس متزامن QA0101' }),
      correct(api, admin, p2, { payment_method: 'BANK_INSTAPAY', reason: 'تصحيح متزامن مع عكس' })
    ]);
    control('reverse+correct race: no 500s', [rv, co].every((x) => x.status < 500), [rv.json, co.json]);
    if (String(paymentRow(p2).status) === 'REVERSED') {
      const held = containerTotal(cash.id) + containerTotal(bank.id);
      control('raced reversal removed the 600 exactly once',
        Math.abs(held - (cashWith + bankWith - 600)) < 0.005, { held, cashWith, bankWith });
    } else {
      control('raced correction kept the 600 exactly once',
        Math.abs(containerTotal(cash.id) + containerTotal(bank.id) - (cashWith + bankWith)) < 0.005,
        { cash: containerTotal(cash.id), bank: containerTotal(bank.id) });
    }
    control('trial balanced after reverse+correct race', trialBalanced());

    // Double concurrent reversal: exactly one wins.
    const p3 = await recordPayment(api, rec, 400, 'qa0101-c3');
    assert.equal((await decide(api, admin, p3)).status, 200);
    const cashBefore3 = containerTotal(cash.id);
    const [d1, d2] = await Promise.all([
      reverse(api, admin, p3, { reason: 'عكس مزدوج أول QA0101' }),
      reverse(api, admin, p3, { reason: 'عكس مزدوج ثانٍ QA0101' })
    ]);
    attack('double concurrent reversal: exactly one success',
      [d1, d2].filter((x) => x.status === 200).length === 1, [d1.json, d2.json]);
    control('double reversal removed 400 once',
      Math.abs(containerTotal(cash.id) - cashBefore3 + 400) < 0.005, { after: containerTotal(cash.id) });

    // Type confusion + amount tampering + injection in reason.
    const p4 = await recordPayment(api, rec, 250, 'qa0101-c4');
    for (const [name, body] of [
      ['method object', { payment_method: { code: 'CASH' }, reason: 'x' }],
      ['method array', { payment_method: ['BANK_INSTAPAY'], reason: 'x' }],
      ['method number', { payment_method: 42, reason: 'x' }],
      ['method null', { payment_method: null, reason: 'x' }],
      ['method boolean', { payment_method: true, reason: 'x' }],
      ['reason object', { payment_method: 'FAWRY', reason: { x: 1 } }],
      ['reason array', { payment_method: 'FAWRY', reason: ['x'] }],
      ['reason number', { payment_method: 'FAWRY', reason: 123 }],
      ['reason 1001 chars', { payment_method: 'FAWRY', reason: 'س'.repeat(1001) }],
      ['method padded injection', { payment_method: "FAWRY' OR '1'='1", reason: 'x' }]
    ] as Array<[string, Record<string, unknown>]>) {
      const r = await correct(api, admin, p4, body);
      attack(`correct ${name}`, r.status === 400, r.json);
    }
    control('type attacks left payment untouched',
      paymentRow(p4).payment_method === 'CASH' && Number(paymentRow(p4).amount) === 250, paymentRow(p4));

    const evil = "'; DROP TABLE payments; -- <script>alert(1)</script> \" OR 1=1";
    let r = await correct(api, admin, p4, {
      payment_method: 'FAWRY', reason: evil,
      amount: -999999, amount_booking_currency: 0, containerId: bank.id, currency: 'USD'
    });
    control('injection reason stored as inert text, correction succeeds', r.status === 200, r.json);
    control('amount/container tamper fields ignored',
      Number(paymentRow(p4).amount) === 250 && paymentRow(p4).container_id === fawry.id, paymentRow(p4));
    const tables = getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='payments'").get();
    control('payments table survives injection reason', Boolean(tables));
    const audit = getDb().prepare(
      "SELECT reason FROM audit_logs WHERE action = 'PAYMENT_METHOD_CORRECTED' AND entity_id = ? ORDER BY id DESC LIMIT 1"
    ).get(String(p4)) as { reason: string } | undefined;
    control('evil reason preserved verbatim in audit (parameterised)', audit?.reason === evil, audit);

    // Reversal type attacks.
    const p5 = await recordPayment(api, rec, 100, 'qa0101-c5');
    assert.equal((await decide(api, admin, p5)).status, 200);
    for (const [name, body] of [
      ['reason object', { reason: { x: 1 } }],
      ['reason number', { reason: 12345678901 }],
      ['reason 1001 chars', { reason: 'ع'.repeat(1001) }],
      ['reason NaN-string short', { reason: 'NaN' }]
    ] as Array<[string, Record<string, unknown>]>) {
      const rr = await reverse(api, admin, p5, body);
      attack(`reverse ${name}`, rr.status === 400, rr.json);
    }
    r = await reverse(api, admin, p5, { reason: 'عكس شرعي بعد الهجمات QA0101', amount: 1e12 });
    control('legitimate reversal after attacks', r.status === 200, r.json);
    control('trial balanced at end of C', trialBalanced());
    console.log(`QA0101 C cumulative attacks=${attacks} controls=${controls}`);
  } finally { await close(); }
});

// ---------------------------------------------------------------- (ب)
test('QA0101-B year boundary: absurd/future dates, premature close, Dec reversal in Jan, voucher years', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const mgr = await loginAs(api, 'manager');
    const hr = await loginAs(api, 'hr');
    const treasurer = await loginAs(api, 'treasurer');
    const today = cairoToday();
    const year = Number(today.slice(0, 4));
    const month = today.slice(0, 7);
    const nextMonth = month === `${year}-12` ? `${year + 1}-01` : `${year}-${String(Number(month.slice(5)) + 1).padStart(2, '0')}`;
    const db = getDb();
    const cat = db.prepare("SELECT id FROM expense_categories WHERE section = 'OPERATIONS' LIMIT 1").get() as { id: number };
    const cash = containerByCode('CNT-CB-FB');
    const expense = (date: string, key: string, amount = 50) => api('/api/expenses', {
      method: 'POST', token: treasurer, headers: { 'Idempotency-Key': key },
      body: { section: 'OPERATIONS', categoryId: cat.id, amount, containerId: cash.id, payee: 'QA0101', date, notes: 'QA0101', noReceiptReason: 'اختبار حدود السنة' }
    });

    // Expense dates: future / absurd years / impossible day refuse.
    for (const [name, date] of [
      ['tomorrow+', `${year + 1}-01-01`], ['year 0001', '0001-01-01'], ['year 9999', '9999-12-31'],
      ['Feb 30', `${year}-02-30`], ['month 13', `${year}-13-01`], ['garbage', '01/01/2027']
    ] as Array<[string, string]>) {
      const r = await expense(date, `qa0101-exp-${name}`);
      attack(`expense date ${name} (${date})`, r.status >= 400, r.json);
    }
    // Voucher numbering follows the DOCUMENT year: Jan voucher starts
    // the new year's sequence, a backdated Dec expense keeps Dec's.
    const janExp = await expense(today, 'qa0101-exp-jan');
    control('January expense recorded', janExp.status === 201, janExp.json);
    const janVoucher = String((janExp.json.expense as Record<string, unknown>).voucher_number);
    control(`January voucher in ${year} sequence`, janVoucher.startsWith(`EXP-${year}-`), janVoucher);
    const decDate = `${year - 1}-12-15`;
    const decExp = await expense(decDate, 'qa0101-exp-dec');
    control('backdated December expense recorded', decExp.status === 201, decExp.json);
    const decVoucher = String((decExp.json.expense as Record<string, unknown>).voucher_number);
    control(`December voucher in ${year - 1} sequence, no collision with January`,
      decVoucher.startsWith(`EXP-${year - 1}-`) && decVoucher !== janVoucher, { janVoucher, decVoucher });
    const janExp2 = await expense(today, 'qa0101-exp-jan2', 60);
    const janVoucher2 = String((janExp2.json.expense as Record<string, unknown>).voucher_number);
    control('second January voucher increments January sequence only',
      Number(janVoucher2.slice(-4)) === Number(janVoucher.slice(-4)) + 1, { janVoucher, janVoucher2 });

    // Payroll: future / absurd months refuse; current month is the control.
    for (const [name, periodMonth] of [
      ['next month', nextMonth], ['year 0001', '0001-01'], ['year 9999', '9999-12'],
      ['month 13', `${year}-13`], ['garbage', 'Jan-2027']
    ] as Array<[string, string]>) {
      const r = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth } });
      attack(`payroll period ${name} (${periodMonth})`, r.status >= 400, r.json);
    }
    const run = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: month } });
    control('current-month payroll run (control)', run.status === 201, run.json);

    // HR month close: future/absurd month refuses (premature close).
    for (const [name, periodMonth] of [['next month', nextMonth], ['year 0001', '0001-01'], ['year 9999', '9999-12']] as Array<[string, string]>) {
      const r = await api('/api/hr/payroll/month-close', { method: 'POST', token: mgr, body: { periodMonth } });
      attack(`HR month-close ${name} (${periodMonth})`, r.status >= 400, r.json);
    }

    // Essentials: absurd months refuse without creating entries.
    for (const m of ['0001-01', '9999-12', `${year}-13`]) {
      const r = await api(`/api/monthly-essentials?month=${m}`, { token: mgr });
      attack(`essentials month ${m}`, r.status === 400, r.json);
    }
    const ess = await api(`/api/monthly-essentials?month=${month}`, { token: mgr });
    control('current-month essentials view (control)', ess.status === 200, ess.json);

    // Manual journal: future/absurd entry dates refuse.
    const coa = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND is_postable = true ORDER BY id LIMIT 2')
      .all(pid()) as Array<{ id: number }>;
    const journal = (entryDate: unknown, key: string, amount: unknown = 100) => api('/api/accounting/journals', {
      method: 'POST', token: admin, headers: { 'Idempotency-Key': key },
      body: {
        entryDate, description: 'QA0101 قيد حدود السنة',
        lines: [{ accountId: coa[0].id, debit: amount, credit: 0 }, { accountId: coa[1].id, debit: 0, credit: amount }]
      }
    });
    for (const [name, date] of [
      ['next year', `${year + 1}-06-01`], ['year 0001', '0001-06-01'], ['year 9999', '9999-06-01'],
      ['Feb 30', `${year}-02-30`], ['object date', { y: year }], ['number date', 20270101]
    ] as Array<[string, unknown]>) {
      const r = await journal(date, `qa0101-je-${name}`);
      attack(`manual journal date ${name}`, r.status >= 400, r.json);
    }
    for (const [name, amount] of [['NaN', 'NaN'], ['negative', -100], ['huge', 1e15], ['hex string', '0x10'], ['boolean', true]] as Array<[string, unknown]>) {
      const r = await journal(today, `qa0101-je-amt-${name}`, amount);
      attack(`manual journal amount ${name}`, r.status >= 400, r.json);
    }

    // December journal, close December fiscal period, then:
    //  - a new journal dated in closed December refuses;
    //  - reversing the December journal succeeds with the mirror
    //    dated TODAY (open January), never backdated into December.
    const decJe = await journal(decDate, 'qa0101-je-dec');
    control('December manual journal created', decJe.status === 201, decJe.json);
    const decAppr = Number(decJe.json.approvalRequestId);
    const decDecide = await api(`/api/approvals/${decAppr}/decide`, {
      method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'اعتماد قيد ديسمبر QA0101' }
    });
    control('December journal approved/posted', decDecide.status === 200, decDecide.json);
    const decPeriod = db.prepare('SELECT id, status FROM fiscal_periods WHERE property_id = ? AND period_name = ?')
      .get(pid(), `${year - 1}-12`) as { id: number; status: string } | undefined;
    control('December fiscal period exists', Boolean(decPeriod), decPeriod);
    const closeDec = await api(`/api/accounting/periods/${decPeriod!.id}/close`, { method: 'POST', token: mgr, body: {} });
    control('close December fiscal period', closeDec.status === 200, closeDec.json);
    const lateDec = await journal(`${year - 1}-12-20`, 'qa0101-je-late-dec');
    attack('journal backdated into closed December', lateDec.status >= 400, lateDec.json);
    const revDec = await reverse(api, admin, decAppr, { reason: 'عكس قيد ديسمبر في يناير QA0101' });
    control('reverse December journal after close (mirror in open period)', revDec.status === 200, revDec.json);
    const mirror = db.prepare('SELECT entry_date, entry_number FROM journal_entries WHERE id = ?')
      .get(Number(revDec.json.reversalJournalEntryId)) as { entry_date: string; entry_number: string };
    control('reversal mirror dated today, not December', mirror.entry_date === today, mirror);
    control(`reversal journal number in ${year} sequence`, mirror.entry_number.includes(String(year)), mirror);
    control('trial balanced at end of B', trialBalanced());
    console.log(`QA0101 B cumulative attacks=${attacks} controls=${controls}`);
  } finally { await close(); }
});

test('QA0101 totals', () => {
  console.log(`QA0101 TOTAL attacks refused=${attacks} controls succeeded=${controls}`);
  assert.ok(attacks >= 40 && controls >= 30, `attacks=${attacks} controls=${controls}`);
});
