import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

let server: http.Server;
let baseUrl: string;
const testDbPath = path.resolve(`./data/kelany-gl3-${Date.now()}.db`);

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
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

function accountId(code: string): number {
  return (getDb().prepare(`SELECT id FROM chart_of_accounts WHERE code = ?`).get(code) as { id: number }).id;
}

function accountBalance(code: string): number {
  const row = getDb()
    .prepare(
      `SELECT COALESCE(SUM(jl.debit - jl.credit), 0) AS net FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE coa.code = ? AND je.status IN ('POSTED','REVERSED')`
    )
    .get(code) as { net: number };
  return Math.round(Number(row.net) * 100) / 100;
}

function journalLines(entryId: number): Array<{ code: string; debit: number; credit: number }> {
  return getDb()
    .prepare(
      `SELECT coa.code AS code, jl.debit, jl.credit FROM journal_lines jl
       JOIN chart_of_accounts coa ON coa.id = jl.account_id WHERE jl.journal_entry_id = ? ORDER BY jl.id`
    )
    .all(entryId) as Array<{ code: string; debit: number; credit: number }>;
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
  closeDatabase();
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

test('G1. Exchange spread goes to the FX gain/loss accounts, containers match the GL', async () => {
  const mgr = await loginAs('manager');
  const reception = await loginAs('reception');

  // Quote $100 at a stored rate of 50.00 (manual rate within the
  // 0.2x-5x band of the live ~54.4 rate), then move the stored rate
  // to 54.00 BEFORE approval — the quoted 5,000 EGP is frozen, the GL
  // must value the $100 received at the new stored rate (5,400) and
  // book the 400 spread as FX gain.
  const set50 = await api('/api/fx/rates', { method: 'POST', token: mgr, body: { from: 'USD', to: 'EGP', rate: 50 } });
  assert.equal(set50.status, 200);
  const ex = await api('/api/frontdesk/exchange', {
    method: 'POST',
    token: reception,
    body: { guestName: 'اختبار فرق صرف', direction: 'FOREIGN_TO_BASE', foreignCurrency: 'USD', foreignAmount: 100, approvalMethod: 'SYSTEM' }
  });
  assert.equal(ex.status, 201, JSON.stringify(ex.json));
  assert.equal(ex.json.exchange.baseAmount, 5000, 'quote is frozen at 50.00');
  const set54 = await api('/api/fx/rates', { method: 'POST', token: mgr, body: { from: 'USD', to: 'EGP', rate: 54 } });
  assert.equal(set54.status, 200);

  const approve = await api(`/api/approvals/${ex.json.approvalRequestId}/decide`, {
    method: 'POST',
    token: mgr,
    body: { decision: 'APPROVED' }
  });
  assert.equal(approve.status, 200, JSON.stringify(approve.json));
  const jeId = (approve.json.executionResult as { journalEntryId: number }).journalEntryId;
  assert.ok(jeId, 'approval must execute the exchange journal');
  const lines = journalLines(jeId);
  const byCode = new Map(lines.map((l) => [l.code, l]));
  // Dr USD cash 1121 5,400 (= 100 x 54 stored) / Cr shared cash 1103 5,000 / Cr FX gain 4910 400.
  assert.equal(byCode.get('1121')?.debit, 5400);
  assert.equal(byCode.get('1103')?.credit, 5000);
  assert.equal(byCode.get('4910')?.credit, 400);
  assert.equal(lines.reduce((s, l) => s + l.debit, 0), lines.reduce((s, l) => s + l.credit, 0), 'exchange JE balanced');
  // Container GL == container balance at the stored rate.
  assert.equal(accountBalance('1121'), 5400, 'USD container GL equals 100 USD x 54');
  const usdContainer = getDb().prepare(`SELECT current_balance FROM cash_containers WHERE code = 'CNT-USD-CASH'`).get() as { current_balance: number };
  assert.equal(usdContainer.current_balance, 100);

  // Loss direction: quote $100 BASE_TO_FOREIGN at 50 (guest gives
  // 5,000 EGP, receives $100), then the stored rate moves to 54 —
  // the hotel gives $100 worth 5,400 for 5,000: a 400 FX loss.
  const set50b = await api('/api/fx/rates', { method: 'POST', token: mgr, body: { from: 'USD', to: 'EGP', rate: 50 } });
  assert.equal(set50b.status, 200);
  const ex2 = await api('/api/frontdesk/exchange', {
    method: 'POST',
    token: reception,
    body: { guestName: 'اختبار خسارة صرف', direction: 'BASE_TO_FOREIGN', foreignCurrency: 'USD', foreignAmount: 100, approvalMethod: 'SYSTEM' }
  });
  assert.equal(ex2.status, 201, JSON.stringify(ex2.json));
  assert.equal(ex2.json.exchange.baseAmount, 5000);
  const set54b = await api('/api/fx/rates', { method: 'POST', token: mgr, body: { from: 'USD', to: 'EGP', rate: 54 } });
  assert.equal(set54b.status, 200);
  const approve2 = await api(`/api/approvals/${ex2.json.approvalRequestId}/decide`, {
    method: 'POST',
    token: mgr,
    body: { decision: 'APPROVED' }
  });
  assert.equal(approve2.status, 200, JSON.stringify(approve2.json));
  const jeId2 = (approve2.json.executionResult as { journalEntryId: number }).journalEntryId;
  const lines2 = journalLines(jeId2);
  const byCode2 = new Map(lines2.map((l) => [l.code, l]));
  assert.equal(byCode2.get('1103')?.debit, 5000);
  assert.equal(byCode2.get('5910')?.debit, 400, 'FX loss 400 on 5910');
  assert.equal(byCode2.get('1121')?.credit, 5400);
  assert.equal(accountBalance('1121'), 0, 'USD container back to zero, GL matches');

  const tb = await api('/api/accounting/trial-balance', { token: mgr });
  assert.equal(tb.json.totals.is_balanced, true);
});

test('G3. Reconciliation overage posts to the gain account; G2/P1 reports; commission settle', async () => {
  const mgr = await loginAs('manager');
  const treas = await loginAs('treasurer');

  // Overage on the front-desk box: +50 over system.
  const boxes = await api('/api/cash/boxes', { token: treas });
  const fd = (boxes.json.boxes as Array<{ id: number; code: string; current_balance: number }>).find((b) => b.code === 'CB-FD')!;
  const rec = await api('/api/cash/reconcile', {
    method: 'POST',
    token: treas,
    body: { cashBoxId: fd.id, reconcileType: 'CASH_COUNT', actualBalance: fd.current_balance + 50, statementRef: 'GL3-OVER' }
  });
  assert.equal(rec.status, 201, JSON.stringify(rec.json));
  assert.equal(rec.json.variance, 50);
  assert.ok(rec.json.journalEntryId, 'overage must post a journal entry');
  const lines = journalLines(rec.json.journalEntryId);
  const byCode = new Map(lines.map((l) => [l.code, l]));
  assert.equal(byCode.get('1103')?.debit, 50, 'container account debited');
  assert.equal(byCode.get('4911')?.credit, 50, 'count-overage gain credited');
  const boxesAfter = await api('/api/cash/boxes', { token: treas });
  assert.equal(
    (boxesAfter.json.boxes as Array<{ id: number; code: string; current_balance: number }>).find((b) => b.code === 'CB-FD')!.current_balance,
    fd.current_balance + 50
  );

  // P1-7: commission payable 2110 can now be paid down. Plant a
  // payable via an approved manual journal (Dr 5205 / Cr 2110 1,500),
  // then settle 1,000 from the shared cash container.
  const accMgr = await loginAs('acc_manager');
  const plant = await api('/api/accounting/journals', {
    method: 'POST',
    token: accMgr,
    body: {
      description: 'GL3 plant commission payable',
      lines: [
        { accountId: accountId('5205'), debit: 1500, credit: 0 },
        { accountId: accountId('2110'), debit: 0, credit: 1500 }
      ]
    }
  });
  assert.equal(plant.status, 201);
  const approvePlant = await api(`/api/approvals/${plant.json.approvalRequestId}/decide`, {
    method: 'POST',
    token: mgr,
    body: { decision: 'APPROVED' }
  });
  assert.equal(approvePlant.status, 200);
  assert.equal(accountBalance('2110'), -1500, '2110 credit balance 1,500');

  const sharedCash = getDb().prepare(`SELECT id FROM cash_containers WHERE code = 'CNT-CB-FB'`).get() as { id: number };
  const over = await api('/api/accounting/commission-payable/settle', {
    method: 'POST',
    token: accMgr,
    body: { amount: 1600, containerId: sharedCash.id, reference: 'GL3-OVER' }
  });
  assert.equal(over.status, 409, 'settlement above the payable must refuse');
  const settle = await api('/api/accounting/commission-payable/settle', {
    method: 'POST',
    token: accMgr,
    body: { amount: 1000, containerId: sharedCash.id, reference: 'GL3-STMT-01', notes: 'تسوية اختبار' }
  });
  assert.equal(settle.status, 201, JSON.stringify(settle.json));
  assert.equal(settle.json.remainingPayable, 500);
  assert.equal(accountBalance('2110'), -500);

  // Reports: monthly P&L, AR aging, cash drift, ledger, integrity.
  const pnl = await api('/api/accounting/monthly-pnl?months=3', { token: mgr });
  assert.equal(pnl.status, 200);
  assert.ok(Array.isArray(pnl.json.months) && pnl.json.months.length === 3);
  const aging = await api('/api/accounting/ar-aging', { token: mgr });
  assert.equal(aging.status, 200);
  assert.ok(Array.isArray(aging.json.rows));
  const drift = await api('/api/accounting/cash-drift', { token: mgr });
  assert.equal(drift.status, 200);
  assert.equal(drift.json.isBalanced, true, `cash drift must be zero: ${JSON.stringify(drift.json.rows.filter((r: any) => r.difference !== 0))}`);
  const ledger = await api(`/api/accounting/ledger?accountId=${accountId('1103')}&limit=5`, { token: mgr });
  assert.equal(ledger.status, 200);
  assert.ok(Array.isArray(ledger.json.lines) && ledger.json.lines.length > 0);
  assert.ok(typeof ledger.json.lines[0].running_balance === 'number', 'ledger carries a running balance');
  const integrity = await api('/api/accounting/integrity', { token: mgr });
  assert.equal(integrity.status, 200);
  assert.equal(integrity.json.orphanHeaders.length, 0);

  // Journals pagination + search.
  const jPage = await api('/api/accounting/journals?page=1&limit=2', { token: mgr });
  assert.equal(jPage.status, 200);
  assert.equal(jPage.json.journals.length, 2);
  assert.ok(jPage.json.total >= 2 && jPage.json.pages >= 1);
  const jSearch = await api('/api/accounting/journals?q=GL3%20plant', { token: mgr });
  assert.equal(jSearch.status, 200);
  assert.ok(jSearch.json.journals.some((j: any) => String(j.description).includes('GL3 plant')));
});

test('P1-6. Real month-end close posts to retained earnings and locks the period', async () => {
  const mgr = await loginAs('manager');
  // QA27: close the current MONTHLY period — the FY row is a
  // reporting frame and closing it is refused (it locked every
  // month inside it). This test used to pick FY by id order.
  const period = getDb().prepare(
    `SELECT id FROM fiscal_periods WHERE status = 'OPEN' AND period_name = strftime('%Y-%m', 'now') LIMIT 1`
  ).get() as { id: number };
  const preview = await api(`/api/accounting/close-preview/${period.id}`, { token: mgr });
  assert.equal(preview.status, 200, JSON.stringify(preview.json));
  assert.equal(preview.json.trialBalanceBalanced, true);
  assert.equal(preview.json.draftJournalsInPeriod, 0, 'no drafts may sit in the period at close');
  const expectedNet = preview.json.netIncome as number;
  const reBefore = accountBalance('3102');

  const close = await api(`/api/accounting/periods/${period.id}/close`, { method: 'POST', token: mgr, body: {} });
  assert.equal(close.status, 200, JSON.stringify(close.json));
  assert.equal(close.json.netIncome, expectedNet);
  assert.ok(close.json.journalEntryId, 'close posts a closing journal');
  const closeLines = journalLines(close.json.journalEntryId);
  assert.equal(closeLines.reduce((s, l) => s + l.debit, 0), closeLines.reduce((s, l) => s + l.credit, 0), 'closing JE balanced');
  assert.ok(closeLines.some((l) => l.code === '3102'), 'closing JE touches retained earnings');
  assert.equal(accountBalance('3102'), Math.round((reBefore - expectedNet) * 100) / 100, 'retained earnings moves by net income');

  // A closed period refuses new postings dated inside it.
  const accMgr = await loginAs('acc_manager');
  const late = await api('/api/accounting/journals', {
    method: 'POST',
    token: accMgr,
    body: {
      entryDate: '2026-06-15',
      description: 'GL3 late entry into closed period',
      lines: [
        { accountId: accountId('4101'), debit: 10, credit: 0 },
        { accountId: accountId('1103'), debit: 0, credit: 10 }
      ]
    }
  });
  assert.equal(late.status, 409, 'closed period must refuse postings');

  // Re-open works (audit-logged) and the closing journal stays.
  const reopen = await api(`/api/accounting/periods/${period.id}/reopen`, { method: 'POST', token: mgr, body: { reason: 'إعادة فتح للاختبار QA27' } });
  assert.equal(reopen.status, 200);
  const tb = await api('/api/accounting/trial-balance', { token: mgr });
  assert.equal(tb.json.totals.is_balanced, true);
});
