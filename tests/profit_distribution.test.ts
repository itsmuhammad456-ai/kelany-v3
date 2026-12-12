import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { postJournalEntry, closeFiscalPeriod, getTrialBalance } from '../server/services/accountingService.ts';
import { applyContainerDelta, getPortionBalance } from '../server/services/cashContainerService.ts';

/**
 * Profit distribution (migration 043, البند 21) — the design §7
 * scenario, run on NOVEMBER 2026 (today is 2026-12-05, so a
 * distribution journal dated at approval would fall inside a closed
 * December period; November has the same shape and the same numbers).
 *
 * Seed 503,000 → November activity (revenue 140,000, expense 38,000,
 * net income 102,000) → TB 663,000 = 663,000 → close 2026-11 →
 * TB 625,000 = 625,000 → distribution PD (102,000: 61,200 @60% +
 * 40,800 @40%) → TB stays 625,000 → partial withdrawal 25,000 →
 * TB 600,000 = 600,000 → withdrawal 40,000 with 36,200 available →
 * 409 INSUFFICIENT_PARTNER_BALANCE.
 */

let server: http.Server;
let baseUrl: string;
const testDbPath = path.resolve(`./data/kelany-pd-${Date.now()}.db`);

async function api(
  urlPath: string,
  options: { method?: string; token?: string; body?: unknown } = {}
) {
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
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function loginAs(username: string): Promise<string> {
  const res = await api('/api/auth/login', {
    method: 'POST',
    body: { username, password: 'Kelany@2026' }
  });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}

async function userId(username: string): Promise<number> {
  return (await getDb().prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number }).id;
}

async function accountId(code: string): Promise<number> {
  return (await getDb().prepare('SELECT id FROM chart_of_accounts WHERE code = ?').get(code) as { id: number }).id;
}

async function trialTotals(): Promise<{ debit: number; credit: number }> {
  // Net-balance totals (Σ debit_balance / Σ credit_balance) — the
  // figures the GL page shows and design §7 quotes. totals.total_debit
  // / total_credit are GROSS column sums (every balanced journal adds
  // its amount to both), so they grow with activity even when the net
  // balances do not.
  const tb = await getTrialBalance(getDb(), 1);
  const debit = tb.accounts.reduce((s, a) => s + Number((a as any).debit_balance || 0), 0);
  const credit = tb.accounts.reduce((s, a) => s + Number((a as any).credit_balance || 0), 0);
  return { debit: Math.round(debit * 100) / 100, credit: Math.round(credit * 100) / 100 };
}

async function assertBalanced(expected: number, label: string) {
  const t = await trialTotals();
  assert.equal(t.debit, expected, `${label}: trial balance debit ${t.debit} != ${expected}`);
  assert.equal(t.credit, expected, `${label}: trial balance credit ${t.credit} != ${expected}`);
}

async function accountBalance(code: string): Promise<number> {
  const row = await getDb()
    .prepare(
      `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS net FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE coa.code = ? AND je.status IN ('POSTED','REVERSED')`
    )
    .get(code) as { net: number };
  return Math.round(Number(row.net) * 100) / 100;
}

async function journalLines(entryId: number): Promise<Array<{ code: string; debit: number; credit: number }>> {
  return await getDb()
    .prepare(
      `SELECT coa.code AS code, jl.debit, jl.credit FROM journal_lines jl
       JOIN chart_of_accounts coa ON coa.id = jl.account_id WHERE jl.journal_entry_id = ? ORDER BY jl.id`
    )
    .all(entryId) as Array<{ code: string; debit: number; credit: number }>;
}

async function periodId(name: string): Promise<number> {
  return (await getDb().prepare(`SELECT id FROM fiscal_periods WHERE period_name = ? AND property_id = 1`).get(name) as { id: number }).id;
}

async function cashContainer(code: string): Promise<any> {
  return await getDb().prepare('SELECT * FROM cash_containers WHERE code = ?').get(code) as any;
}

/** Plant one §7 activity journal (POSTED) + its container portion move. */
async function plantJournal(
  entryDate: string,
  description: string,
  lines: Array<{ code: string; debit: number; credit: number }>,
  containerDelta?: { amount: number; boxId: number }
) {
  const db = getDb();
  const je = await postJournalEntry(db, {
    propertyId: 1,
    entryDate,
    sourceModule: 'TEST_PLANT',
    description,
    createdBy: await userId('admin'),
    approvedBy: await userId('admin'),
    status: 'POSTED',
    lines: await Promise.all(lines.map(async (l) => ({ accountId: await accountId(l.code), debit: l.debit, credit: l.credit, description })))
  });
  if (containerDelta) {
    // tx_type CHECK constraint allows only the seeded set — planting
    // uses DEPOSIT (cash in) / WITHDRAWAL (cash out).
    await applyContainerDelta(db, 1, await cashContainer('CNT-CB-FB'), containerDelta.amount, {
      txType: containerDelta.amount >= 0 ? 'DEPOSIT' : 'WITHDRAWAL',
      description,
      journalEntryId: je.id,
      boxId: containerDelta.boxId,
      userId: await userId('admin')
    });
  }
  return je.id;
}

test.before(async () => {
  const app = createApp({ dbPath: testDbPath, seed: true });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(testDbPath + suffix)) {
      try {
        fs.unlinkSync(testDbPath + suffix);
      } catch {
        // ignore cleanup race
      }
    }
  }
});

test('PD1. §7 full scenario: 503,000 → 663,000 → close → 625,000 → distribute 102,000 → withdraw 25,000 → 600,000, over-withdrawal 409', async () => {
  const admin = await loginAs('admin');
  const mgr = await loginAs('manager');

  // Seed baseline: TB 503,000 = 503,000, monthly periods exist (043).
  assertBalanced(503000, 'seed');
  assert.equal(await accountBalance('3102'), 0, 'no retained earnings before close');
  const novId = await periodId('2026-11');
  const decId = await periodId('2026-12');
  assert.ok(novId > 0 && decId > 0, 'monthly periods seeded by migration 043');

  // Partners: synthetic test names only — «أ» 60% / «ب» 40%.
  const pa = await api('/api/profit-distributions/partners', {
    method: 'POST', token: admin,
    body: { nameAr: 'أ', nameEn: 'A', sharePercent: 60 }
  });
  assert.equal(pa.status, 201, JSON.stringify(pa.json));
  const partnerA = pa.json.partner.id as number;
  const pb = await api('/api/profit-distributions/partners', {
    method: 'POST', token: admin,
    body: { nameAr: 'ب', nameEn: 'B', sharePercent: 40 }
  });
  assert.equal(pb.status, 201, JSON.stringify(pb.json));
  const partnerB = pb.json.partner.id as number;

  // Rejection: distribution on an OPEN period.
  const openPeriod = await api('/api/profit-distributions', {
    method: 'POST', token: admin, body: { periodId: decId }
  });
  assert.equal(openPeriod.status, 409, JSON.stringify(openPeriod.json));
  assert.equal(openPeriod.json.error, 'PERIOD_NOT_CLOSED');

  // Rejection: no distributable profit — close empty 2026-10 first.
  const octId = await periodId('2026-10');
  const closeOct = await closeFiscalPeriod(getDb(), 1, octId, await userId('admin'), 'admin');
  assert.equal(closeOct.netIncome, 0, 'empty October has zero net income');
  const noProfit = await api('/api/profit-distributions', {
    method: 'POST', token: admin, body: { periodId: octId }
  });
  assert.equal(noProfit.status, 409, JSON.stringify(noProfit.json));
  assert.equal(noProfit.json.error, 'NO_DISTRIBUTABLE_PROFIT');

  // §7.1 — November activity (8 journals, all POSTED, dated 2026-11).
  // Box ids: CB-FD = 2 (revenue cash in), CB-MAIN = 1 (expense cash out).
  await plantJournal('2026-11-10', 'A1 إيراد غرف (ذمم نزلاء)', [
    { code: '1201', debit: 120000, credit: 0 }, { code: '4101', debit: 0, credit: 120000 }
  ]);
  await plantJournal('2026-11-11', 'A2 إيراد بوفيه (ذمم نزلاء)', [
    { code: '1201', debit: 18000, credit: 0 }, { code: '4201', debit: 0, credit: 18000 }
  ]);
  await plantJournal('2026-11-12', 'A3 إيراد لاندري نقدًا', [
    { code: '1103', debit: 2000, credit: 0 }, { code: '4301', debit: 0, credit: 2000 }
  ], { amount: 2000, boxId: 2 });
  await plantJournal('2026-11-15', 'A4 تحصيل نقدي من النزلاء (استقبال)', [
    { code: '1103', debit: 100000, credit: 0 }, { code: '1201', debit: 0, credit: 100000 }
  ], { amount: 100000, boxId: 2 });
  await plantJournal('2026-11-16', 'A5 تكلفة بوفيه (مشتريات)', [
    { code: '5101', debit: 9000, credit: 0 }, { code: '1103', debit: 0, credit: 9000 }
  ], { amount: -9000, boxId: 1 });
  await plantJournal('2026-11-17', 'A6 صيانة', [
    { code: '5201', debit: 5000, credit: 0 }, { code: '1103', debit: 0, credit: 5000 }
  ], { amount: -5000, boxId: 1 });
  await plantJournal('2026-11-18', 'A7 كهرباء ومياه', [
    { code: '5202', debit: 4000, credit: 0 }, { code: '1103', debit: 0, credit: 4000 }
  ], { amount: -4000, boxId: 1 });
  await plantJournal('2026-11-20', 'A8 استحقاق رواتب نوفمبر (لم تُصرف بعد)', [
    { code: '5301', debit: 20000, credit: 0 }, { code: '2302', debit: 0, credit: 20000 }
  ]);

  // §7.2 — TB 663,000 = 663,000; portions: FD 18,000 → 120,000,
  // MAIN 100,000 → 82,000 (§7.5).
  assertBalanced(663000, 'after November activity');
  assert.equal(await accountBalance('1103'), 207000, 'shared cash 207,000');
  assert.equal(await accountBalance('1201'), 38000, 'guest receivables 38,000');
  const cash = await cashContainer('CNT-CB-FB');
  assert.equal(await getPortionBalance(getDb(), 1, cash.id, 2), 120000, 'FD portion 120,000');
  assert.equal(await getPortionBalance(getDb(), 1, cash.id, 1), 82000, 'MAIN portion 82,000');
  assert.equal(await getPortionBalance(getDb(), 1, cash.id, 3), 5000, 'FB portion unchanged 5,000');

  // Rejection: shares must sum to 100 — break partner B to 30% first.
  const breakShares = await api(`/api/profit-distributions/partners/${partnerB}`, {
    method: 'PUT', token: admin, body: { sharePercent: 30 }
  });
  assert.equal(breakShares.status, 200, JSON.stringify(breakShares.json));
  const closeNovPreview = await api('/api/profit-distributions/preview', {
    method: 'POST', token: admin, body: { periodId: novId }
  });
  // Preview on an open period is refused before share validation.
  assert.equal(closeNovPreview.status, 409);
  assert.equal(closeNovPreview.json.error, 'PERIOD_NOT_CLOSED');

  // §7.3 — close 2026-11 (CLS-2026-11, net income 102,000).
  const closeNov = await closeFiscalPeriod(getDb(), 1, novId, await userId('admin'), 'admin');
  assert.equal(closeNov.netIncome, 102000, 'November net income 102,000');
  assert.match(closeNov.journalNumber || '', /^JE-2026-/);
  const closeRef = (await getDb().prepare('SELECT reference_number FROM journal_entries WHERE id = ?').get(closeNov.journalEntryId) as { reference_number: string }).reference_number;
  assert.equal(closeRef, 'CLS-2026-11', 'closing journal reference CLS-2026-11');
  assertBalanced(625000, 'after close');
  assert.equal(await accountBalance('3102'), -102000, '3102 credit balance 102,000 (net is debit-credit)');
  assert.equal(await accountBalance('4101'), 0, 'revenue zeroed by close');
  assert.equal(await accountBalance('5301'), 0, 'expense zeroed by close');

  // Shares ≠ 100 now surfaces at creation on the closed period.
  const badShares = await api('/api/profit-distributions', {
    method: 'POST', token: admin, body: { periodId: novId }
  });
  assert.equal(badShares.status, 409, JSON.stringify(badShares.json));
  assert.equal(badShares.json.error, 'PARTNER_SHARES_NOT_100');
  const fixShares = await api(`/api/profit-distributions/partners/${partnerB}`, {
    method: 'PUT', token: admin, body: { sharePercent: 40 }
  });
  assert.equal(fixShares.status, 200, JSON.stringify(fixShares.json));

  // Preview: 102,000 → 61,200 @60% + 40,800 @40%.
  const preview = await api('/api/profit-distributions/preview', {
    method: 'POST', token: admin, body: { periodId: novId }
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.netIncome, 102000);
  assert.equal(preview.json.total, 102000);
  const lines = preview.json.lines as Array<{ partnerId: number; sharePercent: number; amount: number }>;
  assert.equal(lines.find((l) => l.partnerId === partnerA)?.amount, 61200);
  assert.equal(lines.find((l) => l.partnerId === partnerB)?.amount, 40800);

  // Create draft + submit → approval request.
  const created = await api('/api/profit-distributions', {
    method: 'POST', token: admin, body: { periodId: novId }
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.match(created.json.distribution.distribution_number, /^PD-2026-\d{4}$/);
  const distId = created.json.distribution.id as number;
  const submitted = await api(`/api/profit-distributions/${distId}/submit`, {
    method: 'POST', token: admin, body: {}
  });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.json));
  const approvalId = submitted.json.approvalRequestId as number;
  assert.ok(approvalId > 0, 'approval request created on submit');

  // Rejection: second distribution on the same period while one is active.
  const second = await api('/api/profit-distributions', {
    method: 'POST', token: admin, body: { periodId: novId }
  });
  assert.equal(second.status, 409, JSON.stringify(second.json));
  assert.equal(second.json.error, 'PERIOD_ALREADY_DISTRIBUTED');

  // Approve as manager (HOTEL_MANAGER; recorder was admin — SoD clean).
  const approve = await api(`/api/approvals/${approvalId}/decide`, {
    method: 'POST', token: mgr, body: { decision: 'APPROVED' }
  });
  assert.equal(approve.status, 200, JSON.stringify(approve.json));
  const jeId = (approve.json.executionResult as { journalEntryId: number }).journalEntryId;
  assert.ok(jeId > 0, 'distribution journal posted on approval');
  const distLines = await journalLines(jeId);
  assert.ok(distLines.some((l) => l.code === '3102' && l.debit === 102000), 'Dr 3102 102,000');
  assert.ok(distLines.some((l) => l.code === '2305' && l.credit === 61200), 'Cr 2305 61,200 partner A');
  assert.ok(distLines.some((l) => l.code === '2305' && l.credit === 40800), 'Cr 2305 40,800 partner B');
  assert.equal(distLines.reduce((s, l) => s + l.debit, 0), distLines.reduce((s, l) => s + l.credit, 0), 'distribution journal balanced');
  assertBalanced(625000, 'after distribution (no cash moved)');
  assert.equal(await accountBalance('3102'), 0, '3102 fully distributed');
  assert.equal(await accountBalance('2305'), -102000, '2305 payable 102,000');

  // Report §8.3: sides equal (2305 credits == approved distributions;
  // 2305 payable == partners' remaining sum).
  const report = await api(`/api/profit-distributions/${distId}/report`, { token: admin });
  assert.equal(report.status, 200, JSON.stringify(report.json));
  assert.equal(report.json.checks.distributedEqualsJournalCredits, true, 'report check 2: approved distributions == 2305 credits from distribution journals');
  assert.equal(report.json.checks.payable2305EqualsRemainingSum, true, 'report check: 2305 payable == remaining sum');
  assert.equal(report.json.approvedDistributionsTotal, 102000);

  // Partner balances via API.
  const balA = await api(`/api/profit-distributions/partners/${partnerA}/balance`, { token: admin });
  assert.equal(balA.json.balance.available, 61200);
  const balB = await api(`/api/profit-distributions/partners/${partnerB}/balance`, { token: admin });
  assert.equal(balB.json.balance.available, 40800);

  // Partial withdrawal: partner A 25,000 from the shared cash container.
  const w1 = await api('/api/profit-distributions/withdrawals', {
    method: 'POST', token: admin,
    body: { partnerId: partnerA, amount: 25000, containerId: cash.id, notes: 'سحب جزئي اختباري' }
  });
  assert.equal(w1.status, 201, JSON.stringify(w1.json));
  assert.equal(w1.json.availableAfter, 36200, 'available after reservation 36,200');
  const w1Approval = w1.json.approvalRequestId as number;
  const w1Approve = await api(`/api/approvals/${w1Approval}/decide`, {
    method: 'POST', token: mgr, body: { decision: 'APPROVED' }
  });
  assert.equal(w1Approve.status, 200, JSON.stringify(w1Approve.json));
  const wjeId = (w1Approve.json.executionResult as { journalEntryId: number }).journalEntryId;
  const wLines = await journalLines(wjeId);
  assert.ok(wLines.some((l) => l.code === '2305' && l.debit === 25000), 'Dr 2305 25,000');
  assert.ok(wLines.some((l) => l.code === '1103' && l.credit === 25000), 'Cr 1103 25,000');
  assertBalanced(600000, 'after 25,000 withdrawal');
  assert.equal(await getPortionBalance(getDb(), 1, cash.id, 1), 57000, 'MAIN portion 82,000 → 57,000');
  assert.equal(await getPortionBalance(getDb(), 1, cash.id, 2), 120000, 'FD portion untouched 120,000');
  const balA2 = await api(`/api/profit-distributions/partners/${partnerA}/balance`, { token: admin });
  assert.equal(balA2.json.balance.available, 36200);
  assert.equal(balA2.json.balance.withdrawn, 25000);

  // Over-withdrawal: 40,000 with 36,200 available → 409.
  const over = await api('/api/profit-distributions/withdrawals', {
    method: 'POST', token: admin,
    body: { partnerId: partnerA, amount: 40000, containerId: cash.id }
  });
  assert.equal(over.status, 409, JSON.stringify(over.json));
  assert.equal(over.json.error, 'INSUFFICIENT_PARTNER_BALANCE');
  assertBalanced(600000, 'TB unchanged after refused over-withdrawal');

  // Reversal guard: distribution with withdrawals cannot be reversed.
  const reverseBlocked = await api(`/api/approvals/${approvalId}/reverse`, {
    method: 'POST', token: mgr, body: { reason: 'اختبار حارس العكس' }
  });
  assert.equal(reverseBlocked.status, 409, JSON.stringify(reverseBlocked.json));
  assert.equal(reverseBlocked.json.error, 'DISTRIBUTION_HAS_WITHDRAWALS');
});

test('PD2. SoD: manager cannot approve his own withdrawal; SYSTEM_ADMIN self-approval is allowed and flagged', async () => {
  const admin = await loginAs('admin');
  const mgr = await loginAs('manager');
  const cash = await cashContainer('CNT-CB-FB');
  const partnerB = (await getDb().prepare(`SELECT id FROM partners WHERE name_ar = 'ب'`).get() as { id: number }).id;

  // Manager records a withdrawal for partner B (40,800 available).
  const w = await api('/api/profit-distributions/withdrawals', {
    method: 'POST', token: mgr,
    body: { partnerId: partnerB, amount: 5000, containerId: cash.id }
  });
  assert.equal(w.status, 201, JSON.stringify(w.json));
  const selfApprove = await api(`/api/approvals/${w.json.approvalRequestId}/decide`, {
    method: 'POST', token: mgr, body: { decision: 'APPROVED' }
  });
  assert.equal(selfApprove.status, 403, JSON.stringify(selfApprove.json));
  assert.equal(selfApprove.json.error, 'SOD_VIOLATION');

  // Admin (a different user) rejects the manager's request so the
  // reservation clears — SoD blocks self-REJECTION too, so the
  // manager cannot reject his own request either. Then admin records
  // an identical withdrawal and self-approves (SYSTEM_ADMIN
  // override — allowed, flagged in the audit trail).
  const adminReject = await api(`/api/approvals/${w.json.approvalRequestId}/decide`, {
    method: 'POST', token: admin, body: { decision: 'REJECTED', reason: 'إلغاء اختباري' }
  });
  assert.equal(adminReject.status, 200, JSON.stringify(adminReject.json));
  const w2 = await api('/api/profit-distributions/withdrawals', {
    method: 'POST', token: admin,
    body: { partnerId: partnerB, amount: 5000, containerId: cash.id }
  });
  assert.equal(w2.status, 201, JSON.stringify(w2.json));
  const adminApprove = await api(`/api/approvals/${w2.json.approvalRequestId}/decide`, {
    method: 'POST', token: admin, body: { decision: 'APPROVED' }
  });
  assert.equal(adminApprove.status, 200, JSON.stringify(adminApprove.json));
  const flag = await getDb()
    .prepare(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'SELF_APPROVAL_BY_SYSTEM_ADMIN' AND entity_id = ?`)
    .get(String(w2.json.approvalRequestId)) as { n: number };
  assert.ok(flag.n >= 1, 'SYSTEM_ADMIN self-approval is audit-flagged');
  assertBalanced(595000, 'after admin self-approved 5,000 withdrawal');
});

test('PD3. Executor backstop: cash drained between creation and approval → approval refused INSUFFICIENT_CASH, no journal', async () => {
  const admin = await loginAs('admin');
  const mgr = await loginAs('manager');
  const cash = await cashContainer('CNT-CB-FB');
  const partnerB = (await getDb().prepare(`SELECT id FROM partners WHERE name_ar = 'ب'`).get() as { id: number }).id;
  // Partner B: distributed 40,800, withdrawn 5,000 (PD2) → 35,800 left.
  // MAIN portion: 57,000 − 5,000 (PD2) = 52,000.
  const bal = await api(`/api/profit-distributions/partners/${partnerB}/balance`, { token: admin });
  assert.equal(bal.json.balance.available, 35800);
  assert.equal(await getPortionBalance(getDb(), 1, cash.id, 1), 52000);

  // Create a 35,000 withdrawal (passes creation: balance 35,800 ✓,
  // portion 52,000 ✓) — it now only reserves the balance.
  const w = await api('/api/profit-distributions/withdrawals', {
    method: 'POST', token: admin,
    body: { partnerId: partnerB, amount: 35000, containerId: cash.id }
  });
  assert.equal(w.status, 201, JSON.stringify(w.json));
  assert.equal(w.json.availableAfter, 800);

  // Drain the CB-MAIN portion through the (still open, non-partner)
  // 3201 owner-drawing path: 40,000 out → portion 12,000.
  const drain = await api(`/api/cash/containers/${cash.id}/profit-withdrawal`, {
    method: 'POST', token: admin,
    body: { amount: 40000, recipient: 'مالك آخر', reason: 'سحب مالك يفرغ حصة الخزينة قبل الاعتماد', cashBoxId: 1 }
  });
  assert.equal(drain.status, 200, JSON.stringify(drain.json));
  assert.equal(await getPortionBalance(getDb(), 1, cash.id, 1), 12000);
  // Net TB is UNCHANGED by the drawing (cash 1103 −40,000, drawings
  // 3201 +40,000 — both debit balances): 595,000 stays 595,000.
  assertBalanced(595000, 'after 40,000 owner drawing');

  // Now approve the withdrawal: the executor re-checks the portion
  // and must refuse — no journal, request stays PENDING.
  const approve = await api(`/api/approvals/${w.json.approvalRequestId}/decide`, {
    method: 'POST', token: mgr, body: { decision: 'APPROVED' }
  });
  assert.equal(approve.status, 409, JSON.stringify(approve.json));
  assert.equal(approve.json.error, 'INSUFFICIENT_CASH');
  const row = await getDb().prepare('SELECT status, journal_entry_id FROM partner_withdrawals WHERE id = ?').get(w.json.withdrawal.id) as {
    status: string; journal_entry_id: number | null;
  };
  assert.equal(row.status, 'PENDING_APPROVAL');
  assert.equal(row.journal_entry_id, null);
  assertBalanced(595000, 'TB unchanged after refused approval');

  // Manager rejects the stranded request so the reservation clears.
  const reject = await api(`/api/approvals/${w.json.approvalRequestId}/decide`, {
    method: 'POST', token: mgr, body: { decision: 'REJECTED', reason: 'نفدت حصة الخزينة — أعيد إرساله بعد التغذية' }
  });
  assert.equal(reject.status, 200, JSON.stringify(reject.json));
  const balAfter = await api(`/api/profit-distributions/partners/${partnerB}/balance`, { token: admin });
  assert.equal(balAfter.json.balance.available, 35800, 'reservation released on rejection');
});

test('PD4. 3201 old path: registered partner is refused, non-partner owner still works', async () => {
  const admin = await loginAs('admin');
  const cash = await cashContainer('CNT-CB-FB');
  // Registered partner name «أ» → 409 USE_PARTNER_WITHDRAWAL.
  const blocked = await api(`/api/cash/containers/${cash.id}/profit-withdrawal`, {
    method: 'POST', token: admin,
    body: { amount: 1000, recipient: 'أ', reason: 'سحب شريك عبر المسار القديم' }
  });
  assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
  assert.equal(blocked.json.error, 'USE_PARTNER_WITHDRAWAL');
  // English name match is case-insensitive too.
  const blockedEn = await api(`/api/cash/containers/${cash.id}/profit-withdrawal`, {
    method: 'POST', token: admin,
    body: { amount: 1000, recipient: 'a', reason: 'partner via old path' }
  });
  assert.equal(blockedEn.status, 409, JSON.stringify(blockedEn.json));
  assert.equal(blockedEn.json.error, 'USE_PARTNER_WITHDRAWAL');
  // A non-partner owner still withdraws via 3201 (Dr 3201 / Cr 1103).
  const ok = await api(`/api/cash/containers/${cash.id}/profit-withdrawal`, {
    method: 'POST', token: admin,
    body: { amount: 1000, recipient: 'مالك آخر', reason: 'سحب مالك غير شريك', cashBoxId: 1 }
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  const lines = await journalLines(ok.json.journalEntryId as number);
  assert.ok(lines.some((l) => l.code === '3201' && l.debit === 1000), 'Dr 3201 1,000 for non-partner owner');
  assertBalanced(595000, 'after 1,000 owner drawing (net TB unchanged: 1103 −1,000, 3201 +1,000)');
  assert.equal(await getPortionBalance(getDb(), 1, cash.id, 1), 11000, 'MAIN portion 12,000 (PD3 drain) − 1,000 = 11,000');
});

test('PD5. Withdrawal reversal returns cash to the CB-MAIN portion and restores the partner balance', async () => {
  const admin = await loginAs('admin');
  const mgr = await loginAs('manager');
  const cash = await cashContainer('CNT-CB-FB');
  const partnerB = (await getDb().prepare(`SELECT id FROM partners WHERE name_ar = 'ب'`).get() as { id: number }).id;
  const before = await api(`/api/profit-distributions/partners/${partnerB}/balance`, { token: admin });
  assert.equal(before.json.balance.available, 35800);

  const w = await api('/api/profit-distributions/withdrawals', {
    method: 'POST', token: admin,
    body: { partnerId: partnerB, amount: 3000, containerId: cash.id }
  });
  assert.equal(w.status, 201, JSON.stringify(w.json));
  const approve = await api(`/api/approvals/${w.json.approvalRequestId}/decide`, {
    method: 'POST', token: mgr, body: { decision: 'APPROVED' }
  });
  assert.equal(approve.status, 200, JSON.stringify(approve.json));
  assertBalanced(592000, 'after 3,000 withdrawal (1103 −3,000, 2305 credit −3,000)');
  const mid = await api(`/api/profit-distributions/partners/${partnerB}/balance`, { token: admin });
  assert.equal(mid.json.balance.available, 32800);

  const reverse = await api(`/api/approvals/${w.json.approvalRequestId}/reverse`, {
    method: 'POST', token: mgr, body: { reason: 'عكس اختباري — إعادة المبلغ' }
  });
  assert.equal(reverse.status, 200, JSON.stringify(reverse.json));
  assertBalanced(595000, 'after withdrawal reversal');
  assert.equal(await getPortionBalance(getDb(), 1, cash.id, 1), 11000, 'MAIN portion restored to 11,000');
  const after = await api(`/api/profit-distributions/partners/${partnerB}/balance`, { token: admin });
  assert.equal(after.json.balance.available, 35800, 'partner balance restored');
});
