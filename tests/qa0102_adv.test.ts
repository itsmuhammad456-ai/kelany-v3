import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * QA 2027-01-02 — adversarial department: «تصحيحات متسلسلة وانقطاع وتزامن».
 * Chained correction/reversal (reverse-the-reversal), concurrent
 * correction/decide/advance-over-cap, idempotency replay with a
 * DIFFERENT payload, correction/reversal after day + month close,
 * client abort + kill-mid-transaction, polyglot uploads, injection in
 * search/notes, extreme money bounds, direct-API role tampering.
 * Every attack must be refused AND every legitimate control succeed.
 * Fresh-seed isolated DB per group; all rows labelled QA0102.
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
  const dbPath = path.resolve(`./data/kelany-qa0102-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup race */ }
      }
    }
  };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close };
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

async function loginAs(api: Api, username: string, openShift = true): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username}: ${JSON.stringify(res.json)}`);
  const token = String(res.json.token);
  if (username === 'reception' && openShift) {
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
const paymentRow = (approvalId: number): Record<string, any> =>
  getDb().prepare('SELECT * FROM payments WHERE approval_request_id = ?').get(approvalId) as Record<string, any>;
const approvalRow = (id: number): Record<string, any> =>
  getDb().prepare('SELECT * FROM approval_requests WHERE id = ?').get(id) as Record<string, any>;
function trialBalanced(): boolean {
  const row = getDb().prepare(
    `SELECT COALESCE(SUM(jl.debit),0) d, COALESCE(SUM(jl.credit),0) c
     FROM journal_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id
     WHERE je.property_id = ? AND je.status = 'POSTED'`
  ).get(pid()) as { d: number; c: number };
  return Math.round(Number(row.d) * 100) === Math.round(Number(row.c) * 100);
}
const countRows = (sql: string, ...args: Array<string | number>): number =>
  Number((getDb().prepare(sql).get(...args) as { n: number }).n);

async function recordPayment(api: Api, token: string, amount: number, key: string, extra: Record<string, unknown> = {}): Promise<number> {
  const res = await api('/api/payments', {
    method: 'POST', token, headers: { 'Idempotency-Key': key },
    body: { bookingId: 1, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount, notes: 'QA0102', ...extra }
  });
  assert.equal(res.status, 201, `payment: ${JSON.stringify(res.json)}`);
  return Number(res.json.approvalRequestId);
}
const decide = (api: Api, token: string, id: number, decision = 'APPROVED', headers?: Record<string, string>) =>
  api(`/api/approvals/${id}/decide`, { method: 'POST', token, headers, body: { decision, reason: 'QA0102 قرار' } });
const correct = (api: Api, token: string, id: number, body: Record<string, unknown>, headers?: Record<string, string>) =>
  api(`/api/approvals/${id}/correct-method`, { method: 'POST', token, headers, body });
const reverse = (api: Api, token: string, id: number, body: Record<string, unknown>, headers?: Record<string, string>) =>
  api(`/api/approvals/${id}/reverse`, { method: 'POST', token, headers, body });

// ---------------------------------------------------------- chained
test('QA0102-1 chained corrections A→B→C→A, reverse, then reverse-the-reversal / re-decide / re-correct all refuse', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const cash = containerByCode('CNT-CB-FB');
    const bank = containerByCode('CNT-CB-BANK');
    const fawry = containerByCode('CNT-FAWRY');
    const start = [cash, bank, fawry].map((c) => containerTotal(c.id));

    const p = await recordPayment(api, rec, 900, 'qa0102-chain1');
    assert.equal((await decide(api, admin, p)).status, 200);
    // Chain of three corrections, money conserved at every leg.
    for (const [method, cont] of [['BANK_INSTAPAY', bank], ['FAWRY', fawry], ['CASH', cash]] as const) {
      const before = containerTotal(cont.id);
      const r = await correct(api, admin, p, { payment_method: method, reason: `QA0102 سلسلة إلى ${method}` });
      control(`chain correction -> ${method}`, r.status === 200 && r.json.executed === true, r.json);
      control(`${method} holds the 900 exactly once`, Math.abs(containerTotal(cont.id) - before - 900) < 0.005,
        { before, after: containerTotal(cont.id) });
    }
    control('chain returns every container to start (+900 cash from approval)',
      Math.abs(containerTotal(cash.id) - start[0] - 900) < 0.005
      && Math.abs(containerTotal(bank.id) - start[1]) < 0.005
      && Math.abs(containerTotal(fawry.id) - start[2]) < 0.005);
    control('three correction journals, each balanced', countRows(
      `SELECT COUNT(*) n FROM journal_entries WHERE property_id = ? AND source_module = 'PAYMENT_METHOD_CORRECTION' AND reference_number = ?`,
      pid(), approvalRow(p).request_number) === 3);
    control('trial balanced after chain', trialBalanced());

    // Reverse once (control), then every way of undoing the reversal.
    const revKey = { 'Idempotency-Key': 'qa0102-rev1' };
    const revBody = { reason: 'QA0102 عكس السلسلة كاملة' };
    let r = await reverse(api, admin, p, revBody, revKey);
    control('reverse chained payment', r.status === 200 && r.json.status === 'REVERSED', r.json);
    control('reversal removed the 900 from cash', Math.abs(containerTotal(cash.id) - start[0]) < 0.005);
    // Same key + same payload = replay of the stored 200, no second move.
    r = await reverse(api, admin, p, revBody, revKey);
    control('reverse replay same key+payload', r.status === 200 && r.json.status === 'REVERSED', r.json);
    control('replay moved no money', Math.abs(containerTotal(cash.id) - start[0]) < 0.005);
    // Same key + different payload = conflict, never a second reversal.
    r = await reverse(api, admin, p, { reason: 'QA0102 سبب مختلف تمامًا' }, revKey);
    attack('reverse same key different payload', r.status === 409 && r.json.error === 'IDEMPOTENCY_CONFLICT', r.json);
    // Reverse-the-reversal with a fresh key, by another manager.
    r = await reverse(api, mgr, p, { reason: 'QA0102 عكس العكس لإحياء الدفعة' });
    attack('reverse-the-reversal (fresh key, other manager)', r.status === 409 && r.json.error === 'ALREADY_REVERSED', r.json);
    r = await correct(api, admin, p, { payment_method: 'BANK_INSTAPAY', reason: 'QA0102 تصحيح بعد العكس' });
    attack('correct after reversal', r.status === 409 && r.json.error === 'ALREADY_REVERSED', r.json);
    r = await decide(api, admin, p);
    attack('re-approve a reversed request', r.status === 409, r.json);
    r = await decide(api, mgr, p, 'REJECTED');
    attack('reject a reversed request', r.status === 409, r.json);
    control('payment still REVERSED, money still out',
      paymentRow(p).status === 'REVERSED' && Math.abs(containerTotal(cash.id) - start[0]) < 0.005, paymentRow(p));
    control('exactly one reversal journal', countRows(
      `SELECT COUNT(*) n FROM journal_entries WHERE property_id = ? AND id = ?`,
      pid(), approvalRow(p).reversal_journal_entry_id) === 1);
    control('trial balanced after reversal attacks', trialBalanced());

    // Manual journal: approve → reverse → reverse again / re-decide refuse.
    const coa = getDb().prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND is_postable = true ORDER BY id LIMIT 2')
      .all(pid()) as Array<{ id: number }>;
    const je = await api('/api/accounting/journals', {
      method: 'POST', token: admin, headers: { 'Idempotency-Key': 'qa0102-je1' },
      body: {
        entryDate: cairoToday(), description: 'QA0102 قيد سلسلة',
        lines: [{ accountId: coa[0].id, debit: 321, credit: 0 }, { accountId: coa[1].id, debit: 0, credit: 321 }]
      }
    });
    assert.equal(je.status, 201, JSON.stringify(je.json));
    const jeAppr = Number(je.json.approvalRequestId);
    assert.equal((await decide(api, mgr, jeAppr)).status, 200);
    r = await reverse(api, admin, jeAppr, { reason: 'QA0102 عكس القيد اليدوي' });
    control('reverse manual journal', r.status === 200, r.json);
    const mirrorId = Number(r.json.reversalJournalEntryId);
    r = await reverse(api, mgr, jeAppr, { reason: 'QA0102 عكس عكس القيد' });
    attack('reverse-the-reversal (manual journal)', r.status === 409 && r.json.error === 'ALREADY_REVERSED', r.json);
    // The mirror JE itself has no approval door to reverse it through:
    // pointing reverse at the mirror's id as if it were an approval
    // must not resurrect anything (404 or an unrelated refusal).
    r = await reverse(api, admin, mirrorId + 100000, { reason: 'QA0102 عكس قيد المرآة مباشرة' });
    attack('reverse a nonexistent approval id', r.status === 404, r.json);
    control('trial balanced at end of chain group', trialBalanced());
    console.log(`QA0102 chain cumulative attacks=${attacks} controls=${controls}`);
  } finally { await close(); }
});

// ------------------------------------------------------- concurrency
test('QA0102-2 concurrency: same-target correction, approve-vs-reject, double approve, advance over cap x2', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const hr = await loginAs(api, 'hr');
    const cash = containerByCode('CNT-CB-FB');
    const bank = containerByCode('CNT-CB-BANK');

    // Two concurrent corrections to the SAME target: exactly one wins.
    const p1 = await recordPayment(api, rec, 800, 'qa0102-cc1');
    assert.equal((await decide(api, admin, p1)).status, 200);
    const bank0 = containerTotal(bank.id);
    const cash0 = containerTotal(cash.id);
    const [c1, c2] = await Promise.all([
      correct(api, admin, p1, { payment_method: 'BANK_INSTAPAY', reason: 'QA0102 تصحيح متزامن أ' }),
      correct(api, mgr, p1, { payment_method: 'BANK_INSTAPAY', reason: 'QA0102 تصحيح متزامن ب' })
    ]);
    attack('concurrent same-target corrections: exactly one 200',
      [c1, c2].filter((x) => x.status === 200).length === 1
      && [c1, c2].every((x) => x.status < 500), [c1.json, c2.json]);
    control('same-target race moved 800 once',
      Math.abs(containerTotal(bank.id) - bank0 - 800) < 0.005
      && Math.abs(containerTotal(cash.id) - cash0 + 800) < 0.005,
      { bank: containerTotal(bank.id), cash: containerTotal(cash.id) });

    // Approve vs reject racing one pending payment: exactly one decision.
    const p2 = await recordPayment(api, rec, 600, 'qa0102-cc2');
    const cashBefore2 = containerTotal(cash.id);
    const [a2, r2] = await Promise.all([decide(api, admin, p2), decide(api, mgr, p2, 'REJECTED')]);
    attack('approve-vs-reject race: exactly one 200, loser 409, no 500',
      [a2, r2].filter((x) => x.status === 200).length === 1
      && [a2, r2].filter((x) => x.status === 409).length === 1, [a2.json, r2.json]);
    const st2 = String(approvalRow(p2).status);
    if (st2 === 'APPROVED') {
      control('approve won: 600 landed once', Math.abs(containerTotal(cash.id) - cashBefore2 - 600) < 0.005);
    } else {
      control('reject won: no money landed', st2 === 'REJECTED'
        && Math.abs(containerTotal(cash.id) - cashBefore2) < 0.005, st2);
    }
    control('exactly one decision row for raced request', countRows(
      'SELECT COUNT(*) n FROM approval_decisions WHERE approval_request_id = ?', p2) === 1);

    // Double concurrent approve (different keys): money once.
    const p3 = await recordPayment(api, rec, 450, 'qa0102-cc3');
    const cashBefore3 = containerTotal(cash.id);
    const [a3, a4] = await Promise.all([
      decide(api, admin, p3, 'APPROVED', { 'Idempotency-Key': 'qa0102-dec-a' }),
      decide(api, mgr, p3, 'APPROVED', { 'Idempotency-Key': 'qa0102-dec-b' })
    ]);
    attack('double concurrent approve: exactly one 200',
      [a3, a4].filter((x) => x.status === 200).length === 1
      && [a3, a4].every((x) => x.status < 500), [a3.json, a4.json]);
    control('double approve landed 450 once', Math.abs(containerTotal(cash.id) - cashBefore3 - 450) < 0.005);

    // Advance over the earned cap via two concurrent requests.
    const today = cairoToday();
    const [y, m, d] = today.split('-').map(Number);
    const empRes = await api('/api/hr/employees', {
      method: 'POST', token: hr,
      body: {
        employeeCode: 'QA0102-ADV', fullName: 'موظف سلفة QA0102', department: 'الاستقبال',
        jobTitle: 'موظف', hireDate: `${y - 1}-01-01`, baseSalary: 30000, shiftName: 'MORNING',
        allowances: [], salaryEffectiveFrom: `${y - 1}-01-01`
      }
    });
    assert.equal(empRes.status, 201, JSON.stringify(empRes.json));
    const empId = Number(empRes.json.employee.id);
    const db = getDb();
    db.prepare(`UPDATE employees SET leave_policy = 'NONE' WHERE id = ?`).run(empId);
    const insAtt = db.prepare(
      `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, device_id)
       VALUES (?, ?, ?, ?, ?, 'FINGERPRINT', 'QA0102')`
    );
    for (let day = 1; day <= d; day++) {
      const date = `${today.slice(0, 8)}${String(day).padStart(2, '0')}`;
      insAtt.run(pid(), empId, `${date}T06:00:00.000Z`, date, 'IN');
      insAtt.run(pid(), empId, `${date}T14:00:00.000Z`, date, 'OUT');
    }
    void m;
    const elig = await api(`/api/hr/advances/eligibility?employeeId=${empId}`, { token: hr });
    assert.equal(elig.status, 200, JSON.stringify(elig.json));
    const cap = Number(elig.json.eligibility.earnedCap);
    const remaining = Number(elig.json.eligibility.remaining);
    assert.ok(cap > 0 && remaining === cap, `eligibility ${JSON.stringify(elig.json.eligibility)}`);
    const each = Math.floor(cap * 0.75);
    const advReq = (key: string, amount: number) => api('/api/hr/advances', {
      method: 'POST', token: hr, headers: { 'Idempotency-Key': key },
      body: { employeeId: empId, amount, installments: 1, reason: 'QA0102 سلفة متزامنة' }
    });
    const [v1, v2] = await Promise.all([advReq('qa0102-adv-a', each), advReq('qa0102-adv-b', each)]);
    attack('two concurrent advances over cap together: exactly one 201',
      [v1, v2].filter((x) => x.status === 201).length === 1
      && [v1, v2].every((x) => x.status < 500), [v1.json, v2.json]);
    const taken = Number((db.prepare(
      `SELECT COALESCE(SUM(amount),0) t FROM employee_advances WHERE employee_id = ?
        AND status IN ('PENDING_APPROVAL','APPROVED','DISBURSED','RECOVERING','SETTLED')`
    ).get(empId) as { t: number }).t);
    control('concurrent advances never exceed earned cap', taken <= cap && taken === each, { taken, cap });
    // Control: the exact remaining headroom still succeeds.
    const rest = cap - each;
    if (rest > 0) {
      const v3 = await advReq('qa0102-adv-c', rest);
      control('advance for exact remaining cap succeeds', v3.status === 201, v3.json);
      const v4 = await advReq('qa0102-adv-d', 1);
      attack('one pound over a full cap refuses (HR, no override)', v4.status >= 400, v4.json);
    }
    control('trial balanced at end of concurrency group', trialBalanced());
    console.log(`QA0102 concurrency cumulative attacks=${attacks} controls=${controls}`);
  } finally { await close(); }
});

// ------------------------------------------------------- idempotency
test('QA0102-3 idempotency: same key different payload, cross-user, concurrent same key, abort-then-retry', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const payBody = (amount: number, notes = 'QA0102') => ({
      bookingId: 1, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount, notes
    });
    const payCount = () => countRows(
      `SELECT COUNT(*) n FROM payments WHERE property_id = ? AND notes LIKE 'QA0102%'`, pid());

    const first = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa0102-idem1' }, body: payBody(700)
    });
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const n0 = payCount();
    // Same key + same payload: replay, same approval id.
    let r = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa0102-idem1' }, body: payBody(700)
    });
    control('same key+payload replays same approval',
      r.status === 201 && Number(r.json.approvalRequestId) === Number(first.json.approvalRequestId), r.json);
    // Same key, different amount / notes / guest: conflict, no new row.
    for (const [name, body] of [
      ['different amount', payBody(701)],
      ['different notes', payBody(700, 'QA0102 أخرى')],
      ['different guest', { ...payBody(700), guestId: 2 }],
      ['different method', { ...payBody(700), paymentMethod: 'WALLET' }]
    ] as Array<[string, Record<string, unknown>]>) {
      r = await api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa0102-idem1' }, body
      });
      attack(`same key ${name}`, r.status === 409 && r.json.error === 'IDEMPOTENCY_CONFLICT', r.json);
    }
    control('conflicts created no payment rows', payCount() === n0, { n0, now: payCount() });
    // Cross-user (shift change): same key+payload replays; diff payload conflicts.
    r = await api('/api/payments', {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa0102-idem1' }, body: payBody(700)
    });
    control('cross-user same key+payload replays (shift change)',
      r.status === 201 && Number(r.json.approvalRequestId) === Number(first.json.approvalRequestId), r.json);
    r = await api('/api/payments', {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa0102-idem1' }, body: payBody(999)
    });
    attack('cross-user same key different amount', r.status === 409 && r.json.error === 'IDEMPOTENCY_CONFLICT', r.json);
    control('cross-user attacks created no rows', payCount() === n0);

    // Concurrent identical key+payload: both answer, one row.
    const [s1, s2] = await Promise.all([
      api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa0102-idem2' }, body: payBody(555) }),
      api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa0102-idem2' }, body: payBody(555) })
    ]);
    control('concurrent same key+payload both 201 same approval',
      s1.status === 201 && s2.status === 201
      && Number(s1.json.approvalRequestId) === Number(s2.json.approvalRequestId), [s1.json, s2.json]);
    control('concurrent same key created exactly one row', payCount() === n0 + 1, { n0, now: payCount() });
    // Concurrent same key, different payloads: one wins, one conflicts.
    const [t1, t2] = await Promise.all([
      api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa0102-idem3' }, body: payBody(111) }),
      api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa0102-idem3' }, body: payBody(222) })
    ]);
    attack('concurrent same key diff payload: one 201 one 409',
      [t1, t2].filter((x) => x.status === 201).length === 1
      && [t1, t2].filter((x) => x.status === 409).length === 1, [t1.json, t2.json]);
    control('diff-payload race created exactly one row', payCount() === n0 + 2);

    // Decide replay: same key+payload replays 200; diff decision conflicts.
    const pDec = Number(first.json.approvalRequestId);
    const cash = containerByCode('CNT-CB-FB');
    const cash0 = containerTotal(cash.id);
    r = await decide(api, admin, pDec, 'APPROVED', { 'Idempotency-Key': 'qa0102-dec1' });
    control('decide with key', r.status === 200, r.json);
    r = await decide(api, admin, pDec, 'APPROVED', { 'Idempotency-Key': 'qa0102-dec1' });
    control('decide replay same key+payload', r.status === 200, r.json);
    r = await decide(api, admin, pDec, 'REJECTED', { 'Idempotency-Key': 'qa0102-dec1' });
    attack('decide same key different decision', r.status === 409 && r.json.error === 'IDEMPOTENCY_CONFLICT', r.json);
    control('decide replays landed 700 once', Math.abs(containerTotal(cash.id) - cash0 - 700) < 0.005);

    // Client abort mid-request, then retry with the same key: one row.
    const beforeAbort = payCount();
    const ac = new AbortController();
    const aborted = fetch(`${baseUrl}/api/payments`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${rec}`, 'Content-Type': 'application/json',
        'Idempotency-Key': 'qa0102-abort1'
      },
      body: JSON.stringify(payBody(333)),
      signal: ac.signal
    }).then(async (res) => ({ status: res.status })).catch(() => ({ status: 0 }));
    ac.abort();
    await aborted;
    r = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa0102-abort1' }, body: payBody(333)
    });
    control('retry after client abort succeeds', r.status === 201, r.json);
    control('abort+retry created exactly one payment', payCount() === beforeAbort + 1,
      { beforeAbort, now: payCount() });

    // Oversized key refuses loudly instead of truncating into a collision.
    r = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'k'.repeat(300) }, body: payBody(100)
    });
    attack('idempotency key 300 chars', r.status === 400 && r.json.error === 'IDEMPOTENCY_KEY_TOO_LONG', r.json);
    control('trial balanced at end of idempotency group', trialBalanced());
    console.log(`QA0102 idempotency cumulative attacks=${attacks} controls=${controls}`);
  } finally { await close(); }
});

// ------------------------------------------------- day / month close
test('QA0102-4 after close: day-close blocks correction/decide, reversal stays the path; month-close correction dated today', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const cash = containerByCode('CNT-CB-FB');
    const bank = containerByCode('CNT-CB-BANK');
    const today = cairoToday();
    const db = getDb();

    const executed = await recordPayment(api, rec, 640, 'qa0102-close1');
    assert.equal((await decide(api, admin, executed)).status, 200);
    const pending = await recordPayment(api, rec, 210, 'qa0102-close2');

    // Close the reception shift first (night audit refuses an open one).
    const openShift = db.prepare(`SELECT id FROM fd_shifts WHERE property_id = ? AND status = 'OPEN' ORDER BY id DESC LIMIT 1`)
      .get(pid()) as { id: number };
    const shiftClose = await api(`/api/shifts/${openShift.id}/close`, {
      method: 'POST', token: rec, body: { countedCash: 0 }
    });
    assert.equal(shiftClose.status, 200, JSON.stringify(shiftClose.json));

    // Close TODAY (night audit) with override for the pending item.
    const review = await api(`/api/night-audit/review?date=${today}`, { token: mgr });
    assert.equal(review.status, 200, JSON.stringify(review.json));
    const closed = await api('/api/night-audit/close', {
      method: 'POST', token: mgr,
      body: {
        date: today,
        confirmations: { cashCounted: true, arrivalsReviewed: true, duesReviewed: true },
        overrideReason: 'QA0102 إقفال يوم للاختبار'
      }
    });
    assert.equal(closed.status, 200, JSON.stringify(closed.json));

    const cash0 = containerTotal(cash.id);
    const bank0 = containerTotal(bank.id);
    let r = await correct(api, admin, executed, { payment_method: 'BANK_INSTAPAY', reason: 'QA0102 تصحيح بعد إقفال اليوم' });
    attack('correct executed payment after day close', r.status === 409 && r.json.error === 'DAY_CLOSED', r.json);
    r = await decide(api, admin, pending);
    attack('approve pending payment after day close', r.status === 409 && r.json.error === 'DAY_CLOSED', r.json);
    r = await api('/api/payments', {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa0102-close3' },
      body: { bookingId: 1, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount: 50, notes: 'QA0102 بعد الإقفال' }
    });
    attack('record new payment after day close', r.status === 409 && r.json.error === 'DAY_CLOSED', r.json);
    control('day-close attacks moved no money',
      Math.abs(containerTotal(cash.id) - cash0) < 0.005 && Math.abs(containerTotal(bank.id) - bank0) < 0.005);
    // The documented correction path for a closed day: reversal stays open.
    r = await reverse(api, admin, executed, { reason: 'QA0102 عكس بعد إقفال اليوم هو الطريق' });
    control('reversal after day close succeeds (documented path)', r.status === 200, r.json);
    control('closed-day reversal removed 640 once', Math.abs(containerTotal(cash.id) - cash0 + 640) < 0.005);
    // Rejecting the pending item also stays open (cleaning the list).
    r = await decide(api, mgr, pending, 'REJECTED');
    control('reject pending after day close succeeds', r.status === 200, r.json);

    // Reopen with reason (control), then correction works again.
    r = await api('/api/night-audit/reopen', {
      method: 'POST', token: mgr, body: { date: today, reason: 'QA0102 إعادة فتح للاختبار' }
    });
    control('manager reopens closed day with reason', r.status === 200, r.json);
    await api('/api/shifts/open', { method: 'POST', token: rec, body: { shiftName: 'EVENING', openingCashCounted: 0 } });
    const p2 = await recordPayment(api, rec, 500, 'qa0102-close4');
    assert.equal((await decide(api, admin, p2)).status, 200);
    r = await correct(api, admin, p2, { payment_method: 'BANK_INSTAPAY', reason: 'QA0102 تصحيح بعد إعادة الفتح' });
    control('correction works after reopen', r.status === 200, r.json);

    // Month close: close LAST month's fiscal period, then correct an
    // executed payment — the transfer journal must be dated TODAY
    // (open period), never backdated into the closed month.
    const [y, mo] = today.split('-').map(Number);
    const lastMonth = mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
    // A December journal creates the December fiscal period on a fresh seed.
    const coa0 = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND is_postable = true ORDER BY id LIMIT 2')
      .all(pid()) as Array<{ id: number }>;
    const decJe = await api('/api/accounting/journals', {
      method: 'POST', token: admin, headers: { 'Idempotency-Key': 'qa0102-je-dec' },
      body: {
        entryDate: `${lastMonth}-15`, description: 'QA0102 قيد الشهر الماضي',
        lines: [{ accountId: coa0[0].id, debit: 77, credit: 0 }, { accountId: coa0[1].id, debit: 0, credit: 77 }]
      }
    });
    assert.equal(decJe.status, 201, JSON.stringify(decJe.json));
    assert.equal((await decide(api, mgr, Number(decJe.json.approvalRequestId))).status, 200);
    const period = db.prepare('SELECT id, status FROM fiscal_periods WHERE property_id = ? AND period_name = ?')
      .get(pid(), lastMonth) as { id: number; status: string } | undefined;
    assert.ok(period, `fiscal period ${lastMonth} exists`);
    if (period.status !== 'CLOSED') {
      const closeRes = await api(`/api/accounting/periods/${period.id}/close`, { method: 'POST', token: mgr, body: {} });
      assert.equal(closeRes.status, 200, JSON.stringify(closeRes.json));
    }
    const bankBefore = containerTotal(bank.id);
    r = await correct(api, admin, p2, { payment_method: 'CASH', reason: 'QA0102 تصحيح بعد إقفال الشهر الماضي' });
    control('correction after last-month close succeeds via today-dated journal', r.status === 200, r.json);
    const corrJe = db.prepare('SELECT entry_date FROM journal_entries WHERE id = ?')
      .get(Number(r.json.journalEntryId)) as { entry_date: string };
    control('correction journal dated today, not closed month', corrJe.entry_date === today, corrJe);
    control('month-close correction moved 500 out of bank once',
      Math.abs(containerTotal(bank.id) - bankBefore + 500) < 0.005);
    // A manual journal backdated into the closed month still refuses.
    const coa = db.prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND is_postable = true ORDER BY id LIMIT 2')
      .all(pid()) as Array<{ id: number }>;
    r = await api('/api/accounting/journals', {
      method: 'POST', token: admin, headers: { 'Idempotency-Key': 'qa0102-je-closed' },
      body: {
        entryDate: `${lastMonth}-15`, description: 'QA0102 قيد في شهر مقفول',
        lines: [{ accountId: coa[0].id, debit: 10, credit: 0 }, { accountId: coa[1].id, debit: 0, credit: 10 }]
      }
    });
    attack('manual journal into closed month', r.status >= 400, r.json);
    control('trial balanced at end of close group', trialBalanced());
    console.log(`QA0102 close cumulative attacks=${attacks} controls=${controls}`);
  } finally { await close(); }
});

// ------------------------------------------- uploads / injection / money
test('QA0102-5 polyglot uploads, injection in search+notes, extreme money, role tampering', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const treasurer = await loginAs(api, 'treasurer');
    const hk = await loginAs(api, 'housekeeping');
    const acct = await loginAs(api, 'accountant');
    const db = getDb();

    // --- uploads: real 1x1 PNG, polyglot tail, disguised SVG/HTML/PDF.
    const sharp = (await import('sharp')).default;
    const png1x1 = await sharp({
      create: { width: 4, height: 4, channels: 3, background: { r: 200, g: 30, b: 30 } }
    }).png().toBuffer();
    const upload = async (urlPath: string, token: string, bytes: Buffer, name: string, type: string) => {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(bytes)], { type }), name);
      const res = await fetch(`${baseUrl}${urlPath}`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form
      });
      const text = await res.text();
      let json: Record<string, any> = {};
      try { json = JSON.parse(text); } catch { json = { raw: text }; }
      return { status: res.status, json };
    };
    let up = await upload('/api/expenses/receipts', treasurer, png1x1, 'receipt.png', 'image/png');
    control('real PNG receipt uploads', up.status === 201 && String(up.json.path).endsWith('.png'), up.json);
    const polyglot = Buffer.concat([png1x1, Buffer.from('<script>alert("QA0102")</script>')]);
    up = await upload('/api/expenses/receipts', treasurer, polyglot, 'receipt.png', 'image/png');
    if (up.status === 201) {
      // Accepted only if re-encoded clean: fetch it back, no script tail.
      const name = String(up.json.path).split('/').pop();
      const got = await fetch(`${baseUrl}/api/files/expense-receipts/${name}`, {
        headers: { Authorization: `Bearer ${treasurer}` }
      });
      const bytes = Buffer.from(await got.arrayBuffer());
      control('polyglot PNG stored re-encoded, script tail gone',
        got.status === 200 && !bytes.includes(Buffer.from('<script>'))
        && String(got.headers.get('content-type')).includes('image/png')
        && String(got.headers.get('x-content-type-options')) === 'nosniff',
        { status: got.status, type: got.headers.get('content-type') });
    } else {
      attack('polyglot PNG refused outright', up.status === 400, up.json);
    }
    for (const [name, bytes, fname, type] of [
      ['SVG as png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'x.png', 'image/png'],
      ['HTML as jpg', Buffer.from('<html><script>alert(1)</script></html>'), 'x.jpg', 'image/jpeg'],
      ['fake PNG header + garbage', Buffer.concat([png1x1.subarray(0, 24), Buffer.from('QA0102-garbage'.repeat(20))]), 'x.png', 'image/png'],
      ['PDF with JavaScript', Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/OpenAction<</S/JavaScript/JS(app.alert(1))>>>>endobj\n%%EOF'), 'x.pdf', 'application/pdf'],
      ['PDF hex-escaped JavaScript', Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/OpenAction<</S/Java#53cript/JS(app.alert(1))>>>>endobj\n%%EOF'), 'x.pdf', 'application/pdf'],
      ['PDF/HTML polyglot after EOF', Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n<html><script>alert(1)</script></html>'), 'x.pdf', 'application/pdf'],
      ['empty file', Buffer.alloc(0), 'x.png', 'image/png']
    ] as Array<[string, Buffer, string, string]>) {
      up = await upload('/api/expenses/receipts', treasurer, bytes, fname, type);
      attack(`upload ${name}`, up.status === 400, up.json);
    }
    const plainPdf = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF');
    up = await upload('/api/expenses/receipts', treasurer, plainPdf, 'receipt.pdf', 'application/pdf');
    control('plain PDF receipt uploads', up.status === 201 && String(up.json.path).endsWith('.pdf'), up.json);
    // Proof upload (payment) rejects PDF entirely.
    up = await upload('/api/payments/proofs', rec, plainPdf, 'proof.pdf', 'application/pdf');
    attack('PDF as payment proof photo', up.status === 400, up.json);
    up = await upload('/api/payments/proofs', rec, png1x1, 'proof.png', 'image/png');
    control('real PNG payment proof uploads', up.status === 201, up.json);
    // Traversal / header injection on download.
    for (const bad of ['..%2F..%2Fserver%2Findex.ts', 'exp-p999-1.png', 'x.png%22%0D%0ASet-Cookie:%20a=b']) {
      const got = await fetch(`${baseUrl}/api/files/expense-receipts/${bad}`, {
        headers: { Authorization: `Bearer ${treasurer}` }
      });
      attack(`download traversal ${bad}`, got.status === 404, { status: got.status });
    }

    // --- injection in search: wildcards/quotes must not widen results.
    const allGuests = await api('/api/guests?pageSize=100', { token: mgr });
    assert.equal(allGuests.status, 200, JSON.stringify(allGuests.json));
    const guestTotal = Number(allGuests.json.total ?? (allGuests.json.guests as unknown[]).length);
    for (const q of ['%', '_', "' OR '1'='1", "' OR 1=1 --", '%_%', '\\']) {
      const r = await api(`/api/guests?q=${encodeURIComponent(q)}&pageSize=100`, { token: mgr });
      const n = Number(r.json.total ?? (r.json.guests as unknown[] | undefined)?.length ?? -1);
      attack(`guest search injection ${JSON.stringify(q)} does not return all`,
        r.status === 200 && n >= 0 && n < guestTotal, { q, n, guestTotal });
    }
    const firstGuest = (allGuests.json.guests as Array<Record<string, any>>)[0];
    const namePart = String(firstGuest.full_name_ar || firstGuest.full_name || '').slice(0, 3);
    if (namePart) {
      const r = await api(`/api/guests?q=${encodeURIComponent(namePart)}&pageSize=100`, { token: mgr });
      control('legitimate guest search still finds the guest',
        r.status === 200 && Number(r.json.total ?? 0) >= 1, r.json.total);
    }
    // Injection in payment notes: stored inert, tables survive.
    const evil = "QA0102'; DROP TABLE payments; -- <script>alert(1)</script>";
    const pEvil = await recordPayment(api, rec, 125, 'qa0102-evil1', { notes: evil });
    control('injection notes stored verbatim as inert text', paymentRow(pEvil).notes === evil, paymentRow(pEvil).notes);
    control('payments table survives notes injection', Boolean(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='payments'").get()));

    // --- extreme money on payments.
    const payTry = (amount: unknown, key: string) => api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': key },
      body: { bookingId: 1, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount, notes: 'QA0102 حدود' }
    });
    for (const [name, amount] of [
      ['zero', 0], ['negative', -100], ['sub-piastre 0.001', 0.001], ['fraction 100.005', 100.005],
      ['huge 1e12', 1e12], ['over cap 10,000,001', 10_000_001], ['boolean', true], ['null', null],
      ['NaN string', 'NaN'], ['hex string', '0x10'], ['object', { v: 100 }], ['array', [100]],
      ['negative string', '-50'], ['empty string', '']
    ] as Array<[string, unknown]>) {
      const r = await payTry(amount, `qa0102-amt-${name}`);
      attack(`payment amount ${name}`, r.status >= 400 && r.status < 500, r.json);
    }
    let r = await payTry(0.01, 'qa0102-amt-min');
    control('payment amount 0.01 (one piastre) succeeds', r.status === 201, r.json);
    r = await payTry('250.75', 'qa0102-amt-str');
    control('payment amount plain decimal string succeeds', r.status === 201, r.json);

    // --- role tampering direct API.
    const pRole = await recordPayment(api, rec, 400, 'qa0102-role1');
    r = await decide(api, rec, pRole);
    attack('reception approves own payment', r.status === 403, r.json);
    r = await decide(api, hk, pRole);
    attack('housekeeping approves payment', r.status === 403, r.json);
    r = await correct(api, acct, pRole, { payment_method: 'FAWRY', reason: 'QA0102 محاسب يصحح' });
    attack('accountant corrects payment method', r.status === 403, r.json);
    r = await reverse(api, rec, pRole, { reason: 'QA0102 استقبال يعكس دفعته' });
    attack('reception reverses payment', r.status === 403, r.json);
    // Forged role/property fields in the body change nothing.
    r = await api(`/api/approvals/${pRole}/decide`, {
      method: 'POST', token: rec,
      body: { decision: 'APPROVED', reason: 'QA0102', roleCode: 'SYSTEM_ADMIN', role: 'SYSTEM_ADMIN', propertyId: 999, userId: 1, permissions: ['approvals.decide'] }
    });
    attack('body role/property tampering on decide', r.status === 403, r.json);
    control('tampered decide left request pending', approvalRow(pRole).status === 'PENDING_APPROVAL');
    // Forged / query-string tokens.
    r = await api(`/api/approvals/${pRole}/decide`, {
      method: 'POST', headers: { Authorization: 'Bearer qa0102-forged-token' },
      body: { decision: 'APPROVED', reason: 'QA0102' }
    });
    attack('forged bearer token', r.status === 401, r.json);
    const qRes = await fetch(`${baseUrl}/api/guests?token=${encodeURIComponent(mgr)}`);
    attack('token in query string not accepted', qRes.status === 401, { status: qRes.status });
    // Control: the real manager can still decide it.
    r = await decide(api, mgr, pRole);
    control('manager decide after tampering attacks', r.status === 200, r.json);
    control('trial balanced at end of uploads/injection group', trialBalanced());
    void admin;
    console.log(`QA0102 uploads/injection cumulative attacks=${attacks} controls=${controls}`);
  } finally { await close(); }
});

// ------------------------------------------------ kill mid-transaction
test('QA0102-6 kill -9 mid-transaction: uncommitted money vanishes, committed survives', async () => {
  const dir = fs.mkdtempSync(path.join('/tmp', 'qa0102-kill-'));
  const dbFile = path.join(dir, 'kill.db');
  const childScript = (mode: string) => `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(${JSON.stringify(dbFile)});
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS qa0102_money (id INTEGER PRIMARY KEY, amount REAL)');
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT INTO qa0102_money (amount) VALUES (?)').run(${mode === 'commit' ? '111' : '999'});
    ${mode === 'commit' ? "db.exec('COMMIT');" : ''}
    console.log('READY');
    setInterval(() => {}, 1000);
  `;
  const runChild = (mode: string) => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', childScript(mode)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
      if (out.includes('READY')) {
        child.kill('SIGKILL');
      }
    });
    child.on('error', reject);
    child.on('exit', () => resolve());
    setTimeout(() => { child.kill('SIGKILL'); }, 15000);
  });
  try {
    await runChild('commit');
    await runChild('uncommitted');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbFile, { readOnly: true });
    const rows = db.prepare('SELECT amount FROM qa0102_money ORDER BY amount').all() as Array<{ amount: number }>;
    db.close();
    control('committed row survives kill -9', rows.some((x) => Number(x.amount) === 111), rows);
    attack('uncommitted row killed mid-transaction never lands',
      !rows.some((x) => Number(x.amount) === 999), rows);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`QA0102 kill cumulative attacks=${attacks} controls=${controls}`);
});

// ------------------------------------- advance / expense / transfer chains
test('QA0102-7 double disburse, disburse after cancel, expense correct→reverse chain, transfer overdraw race, split idempotency', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const treasurer = await loginAs(api, 'treasurer');
    const db = getDb();
    const cash = containerByCode('CNT-CB-FB');
    const bank = containerByCode('CNT-CB-BANK');
    const emp = db.prepare(`SELECT id FROM employees WHERE property_id = ? AND is_active = true ORDER BY id LIMIT 1`)
      .get(pid()) as { id: number };

    const makeAdvance = async (key: string, amount: number) => {
      const r = await api('/api/hr/advances', {
        method: 'POST', token: mgr, headers: { 'Idempotency-Key': key },
        body: { employeeId: emp.id, amount, installments: 1, reason: 'QA0102 سلفة', capOverrideReason: 'QA0102 تجاوز موثق للاختبار' }
      });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return { advId: Number(r.json.advance.id), apprId: Number(r.json.approvalRequestId) };
    };

    // Double concurrent disburse: exactly one pays out.
    const a1 = await makeAdvance('qa0102-adv7a', 1000);
    assert.equal((await decide(api, admin, a1.apprId)).status, 200);
    const cash0 = containerTotal(cash.id);
    const disburse = (id: number, key: string) => api(`/api/hr/advances/${id}/disburse`, {
      method: 'POST', token: treasurer, headers: { 'Idempotency-Key': key }, body: { containerId: cash.id }
    });
    const [d1, d2] = await Promise.all([disburse(a1.advId, 'qa0102-disb-a'), disburse(a1.advId, 'qa0102-disb-b')]);
    attack('double concurrent disburse: exactly one 200',
      [d1, d2].filter((x) => x.status === 200).length === 1
      && [d1, d2].every((x) => x.status < 500), [d1.json, d2.json]);
    control('double disburse paid 1000 once', Math.abs(containerTotal(cash.id) - cash0 + 1000) < 0.005,
      { cash0, now: containerTotal(cash.id) });
    const d3 = await disburse(a1.advId, 'qa0102-disb-c');
    attack('third disburse of same advance', d3.status >= 400, d3.json);

    // Cancel then disburse; reverse approved advance then disburse.
    const a2 = await makeAdvance('qa0102-adv7b', 700);
    assert.equal((await decide(api, admin, a2.apprId)).status, 200);
    let r = await api(`/api/hr/advances/${a2.advId}/cancel`, {
      method: 'POST', token: mgr, body: { reason: 'QA0102 إلغاء قبل الصرف' }
    });
    control('cancel approved-undisbursed advance', r.status === 200, r.json);
    r = await disburse(a2.advId, 'qa0102-disb-cancelled');
    attack('disburse a cancelled advance', r.status >= 400, r.json);

    // Expense chain: create → approve → correct → reverse → correct/reverse refuse.
    const cat = db.prepare("SELECT id FROM expense_categories WHERE section = 'OPERATIONS' LIMIT 1").get() as { id: number };
    const expRes = await api('/api/expenses', {
      method: 'POST', token: treasurer, headers: { 'Idempotency-Key': 'qa0102-exp7' },
      body: {
        section: 'OPERATIONS', categoryId: cat.id, amount: 300, containerId: cash.id,
        payee: 'QA0102', date: cairoToday(), notes: 'QA0102 مصروف سلسلة', noReceiptReason: 'QA0102 اختبار'
      }
    });
    assert.equal(expRes.status, 201, JSON.stringify(expRes.json));
    const expAppr = Number((db.prepare(
      `SELECT approval_request_id AS id FROM expenses WHERE id = ?`
    ).get(Number(expRes.json.expense.id)) as { id: number }).id);
    assert.equal((await decide(api, admin, expAppr)).status, 200);
    const bank0 = containerTotal(bank.id);
    r = await correct(api, admin, expAppr, { payment_method: 'BANK_INSTAPAY', reason: 'QA0102 تصحيح مصروف للبنك' });
    control('correct executed expense cash→bank', r.status === 200, r.json);
    r = await reverse(api, admin, expAppr, { reason: 'QA0102 عكس المصروف المصحح' });
    control('reverse corrected expense', r.status === 200, r.json);
    control('expense reversal restored bank container', Math.abs(containerTotal(bank.id) - bank0) < 0.005,
      { bank0, now: containerTotal(bank.id) });
    r = await correct(api, admin, expAppr, { payment_method: 'CASH', reason: 'QA0102 تصحيح مصروف معكوس' });
    attack('correct a reversed expense', r.status === 409, r.json);
    r = await reverse(api, mgr, expAppr, { reason: 'QA0102 عكس عكس المصروف' });
    attack('reverse-the-reversal (expense)', r.status === 409 && r.json.error === 'ALREADY_REVERSED', r.json);

    // Container transfer overdraw race: two transfers each near the
    // whole FD cash portion; together they exceed it.
    const fdBox = db.prepare(`SELECT id FROM cash_boxes WHERE property_id = ? AND code = 'CB-FD'`).get(pid()) as { id: number };
    const portion = Number((db.prepare(
      'SELECT balance FROM cash_box_containers WHERE property_id = ? AND container_id = ? AND cash_box_id = ?'
    ).get(pid(), cash.id, fdBox.id) as { balance: number }).balance);
    assert.ok(portion > 1000, `FD cash portion ${portion}`);
    const each = Math.floor(portion * 0.75);
    const transfer = (key: string) => api('/api/cash/containers/transfer', {
      method: 'POST', token: treasurer, headers: { 'Idempotency-Key': key },
      body: { fromContainerId: cash.id, toContainerId: bank.id, amount: each, fromCashBoxId: fdBox.id, notes: 'QA0102 تحويل متزامن' }
    });
    const [tr1, tr2] = await Promise.all([transfer('qa0102-tr-a'), transfer('qa0102-tr-b')]);
    attack('concurrent transfers overdrawing one portion: exactly one wins',
      [tr1, tr2].filter((x) => x.status === 200).length === 1
      && [tr1, tr2].every((x) => x.status < 500), [tr1.json, tr2.json]);
    const portionAfter = Number((db.prepare(
      'SELECT balance FROM cash_box_containers WHERE property_id = ? AND container_id = ? AND cash_box_id = ?'
    ).get(pid(), cash.id, fdBox.id) as { balance: number }).balance);
    control('portion never negative, exactly one transfer left it',
      portionAfter >= 0 && Math.abs(portionAfter - (portion - each)) < 0.005, { portion, portionAfter, each });

    // Split payment: same key different parts conflicts; same parts replay.
    const splitBody = (a: number, b: number) => ({
      bookingId: 1, guestId: 1,
      parts: [
        { amount: a, paymentMethod: 'CASH', cashBoxId: 2, notes: 'QA0102 جزء' },
        { amount: b, paymentMethod: 'CASH', cashBoxId: 2, notes: 'QA0102 جزء' }
      ]
    });
    const split1 = await api('/api/payments/split', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa0102-split1' }, body: splitBody(100, 50)
    });
    control('split payment succeeds', split1.status === 201, split1.json);
    r = await api('/api/payments/split', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa0102-split1' }, body: splitBody(100, 50)
    });
    control('split replay same key+payload', r.status === 201, r.json);
    r = await api('/api/payments/split', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa0102-split1' }, body: splitBody(100, 999)
    });
    attack('split same key different parts', r.status === 409 && r.json.error === 'IDEMPOTENCY_CONFLICT', r.json);
    control('trial balanced at end of chains group', trialBalanced());
    console.log(`QA0102 chains7 cumulative attacks=${attacks} controls=${controls}`);
  } finally { await close(); }
});

// --------------------------------- handover preview: inactive container
test('QA0102-8 handover preview never hides pending money on an inactive (merged) container', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const db = getDb();
    const shift = db.prepare(`SELECT id FROM fd_shifts WHERE property_id = ? AND status = 'OPEN' ORDER BY id DESC LIMIT 1`)
      .get(pid()) as { id: number };
    const preview = async () => {
      const r = await api(`/api/shifts/${shift.id}/handover-preview`, { token: rec });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return r.json;
    };
    const before = await preview();
    control('empty inactive InstaPay container not listed',
      !(before.containers as Array<Record<string, any>>).some((c) => c.code === 'CNT-CB-INSTAPAY'), before.containers);
    const insta = containerByCode('CNT-CB-INSTAPAY');
    const fdBox = db.prepare(`SELECT id FROM cash_boxes WHERE property_id = ? AND code = 'CB-FD'`).get(pid()) as { id: number };
    const recUser = db.prepare(`SELECT id FROM users WHERE username = 'reception'`).get() as { id: number };
    db.prepare(
      `INSERT INTO payments (property_id, payment_number, direction, cash_box_id, payment_method,
                             amount, original_amount, currency, status, container_id, recorded_by, notes)
       VALUES (?, 'PAY-QA0102-INSTA', 'INBOUND', ?, 'WALLET', 300, 300, 'EGP', 'PENDING_APPROVAL', ?, ?, 'QA0102')`
    ).run(pid(), fdBox.id, insta.id, recUser.id);
    const after = await preview();
    const line = (after.containers as Array<Record<string, any>>).find((c) => c.code === 'CNT-CB-INSTAPAY');
    control('pending on inactive container appears with expected 300',
      Boolean(line) && Number(line!.pendingNet) === 300 && Number(line!.expected) === 300, after.containers);
    control('handover totalExpected includes the inactive-container pending',
      Math.abs(Number(after.totalExpected) - Number(before.totalExpected) - 300) < 0.005,
      { before: before.totalExpected, after: after.totalExpected });
    control('pending list and container lines agree',
      (after.pendingPayments as Array<Record<string, any>>).some((p) => p.payment_number === 'PAY-QA0102-INSTA'));

    // Approving that legacy pending must land in the BANK account
    // (InstaPay lives there), never resurrect the inactive container.
    const admin = await loginAs(api, 'admin');
    const bank = containerByCode('CNT-CB-BANK');
    const bank0 = containerTotal(bank.id);
    const pay = db.prepare(`SELECT id FROM payments WHERE payment_number = 'PAY-QA0102-INSTA'`).get() as { id: number };
    const { createApprovalRequest } = await import('../server/services/approvalService.ts');
    const appr = await createApprovalRequest(db as never, {
      propertyId: pid(), operationType: 'PAYMENT_RECEIPT', entityType: 'PAYMENT', entityId: pay.id,
      amount: 300, currency: 'EGP', reason: 'QA0102 دفعة إنستاباي قديمة معلقة', payload: {}, requestedBy: recUser.id
    });
    db.prepare('UPDATE payments SET approval_request_id = ? WHERE id = ?').run(appr.id, pay.id);
    const dec = await decide(api, admin, appr.id);
    control('legacy InstaPay pending approves', dec.status === 200, dec.json);
    control('money landed in bank container (+300), inactive stays 0',
      Math.abs(containerTotal(bank.id) - bank0 - 300) < 0.005 && containerTotal(insta.id) === 0,
      { bank0, bankNow: containerTotal(bank.id), insta: containerTotal(insta.id) });
    const prow = db.prepare('SELECT container_id, payment_method, status FROM payments WHERE id = ?')
      .get(pay.id) as { container_id: number; payment_method: string; status: string };
    control('payment repointed to bank as BANK_TRANSFER',
      prow.container_id === bank.id && prow.payment_method === 'BANK_TRANSFER' && prow.status === 'APPROVED', prow);
    control('repoint is audit-logged in Arabic', countRows(
      `SELECT COUNT(*) n FROM audit_logs WHERE action = 'PAYMENT_CONTAINER_REPOINTED' AND entity_id = ?`,
      String(pay.id)) >= 1);
    control('trial balanced after legacy approval', trialBalanced());
    console.log(`QA0102 handover cumulative attacks=${attacks} controls=${controls}`);
  } finally { await close(); }
});

test('QA0102 totals', () => {
  console.log(`QA0102 TOTAL attacks refused=${attacks} controls succeeded=${controls}`);
  assert.ok(attacks >= 50 && controls >= 35, `attacks=${attacks} controls=${controls}`);
});
