import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import * as XLSX from 'xlsx';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { postJournalEntry, closeFiscalPeriod } from '../server/services/accountingService.ts';
import { ensureScheduledMonthlyOwnerReport } from '../server/services/ownerReportService.ts';

/**
 * Owner/partner periodic reports (migration 065) — exact-figure
 * reconciliation against the GL on synthetic data only:
 *   Oct 2026: revenue 90,000 (rooms 80k + buffet 10k), expense 20,000
 *             → net 70,000 (previous period)
 *   Nov 2026: revenue 155,000 (rooms 100k + buffet 30k + tours 20k
 *             + other/laundry 5k), expense 45,000 (rent 25k +
 *             payroll 15k + utilities 5k) → net 110,000, CLOSED
 *             (closing 3102 must equal report net), partners 60/40
 *             → entitlement 66,000 / 44,000.
 *   Sep 2026: loss period (3,000 − 8,000 = −5,000).
 *   Aug 2026: zero period.
 * Then a real distribution (110,000) + withdrawal (10,000) prove
 * distributed/withdrawn/remaining against 2305 = 100,000.
 */

let server: http.Server;
let baseUrl: string;
const testDbPath = path.resolve(`./data/kelany-owner-${Date.now()}.db`);
let partnerA = 0;
let partnerB = 0;

async function api(urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) {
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
  return { status: res.status, json, headers: res.headers };
}

async function loginAs(username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

async function userId(username: string): Promise<number> {
  return (await getDb().prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number }).id;
}
async function accountId(code: string): Promise<number> {
  return (await getDb().prepare('SELECT id FROM chart_of_accounts WHERE code = ?').get(code) as { id: number }).id;
}
async function periodId(name: string): Promise<number> {
  return (await getDb().prepare(`SELECT id FROM fiscal_periods WHERE period_name = ? AND property_id = 1`).get(name) as { id: number }).id;
}

async function plant(entryDate: string, description: string, lines: Array<{ code: string; debit: number; credit: number }>) {
  await postJournalEntry(getDb(), {
    propertyId: 1,
    entryDate,
    sourceModule: 'TEST_PLANT',
    description,
    createdBy: await userId('admin'),
    approvedBy: await userId('admin'),
    status: 'POSTED',
    lines: await Promise.all(lines.map(async (l) => ({ accountId: await accountId(l.code), debit: l.debit, credit: l.credit, description })))
  });
}
const rev = (date: string, code: string, amount: number) =>
  plant(date, `إيراد اختباري ${code}`, [{ code: '1201', debit: amount, credit: 0 }, { code, debit: 0, credit: amount }]);
const exp = (date: string, code: string, amount: number) =>
  plant(date, `مصروف اختباري ${code}`, [{ code, debit: amount, credit: 0 }, { code: '2303', debit: 0, credit: amount }]);

test.before(async () => {
  const app = createApp({ dbPath: testDbPath, seed: true });
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(testDbPath + suffix)) {
      try { fs.unlinkSync(testDbPath + suffix); } catch { /* ignore */ }
    }
  }
});

test('OR1. closed month reconciles to GL + closing 3102, sources, comparison, entitlement', async () => {
  const admin = await loginAs('admin');
  const mgr = await loginAs('manager');
  const accountant = await loginAs('accountant');
  const reception = await loginAs('reception');

  // Owner/manager only: accountant (has profit_distribution.manage)
  // and reception are refused; manager is allowed.
  assert.equal((await api('/api/owner-reports?kind=month&month=2026-11', { token: accountant })).status, 403);
  assert.equal((await api('/api/owner-reports?kind=month&month=2026-11', { token: reception })).status, 403);
  assert.equal((await api('/api/owner-reports?kind=month&month=2026-11', { token: mgr })).status, 200);

  const pa = await api('/api/profit-distributions/partners', { method: 'POST', token: admin, body: { nameAr: 'أ', sharePercent: 60 } });
  assert.equal(pa.status, 201, JSON.stringify(pa.json));
  partnerA = pa.json.partner.id;
  const pb = await api('/api/profit-distributions/partners', { method: 'POST', token: admin, body: { nameAr: 'ب', sharePercent: 40 } });
  assert.equal(pb.status, 201, JSON.stringify(pb.json));
  partnerB = pb.json.partner.id;

  // October (previous) + November activity.
  await rev('2026-10-10', '4101', 80000);
  await rev('2026-10-11', '4201', 10000);
  await exp('2026-10-15', '5203', 20000);
  await rev('2026-11-10', '4101', 100000);
  await rev('2026-11-11', '4201', 30000);
  await rev('2026-11-12', '4401', 20000);
  await rev('2026-11-13', '4301', 5000);
  await exp('2026-11-15', '5203', 25000);
  await exp('2026-11-20', '5301', 15000);
  await exp('2026-11-18', '5202', 5000);
  // September loss + August stays zero.
  await rev('2026-09-10', '4101', 3000);
  await exp('2026-09-15', '5203', 8000);

  const closeNov = await closeFiscalPeriod(getDb(), 1, await periodId('2026-11'), await userId('admin'), 'admin');
  assert.equal(closeNov.netIncome, 110000, 'closing net income 110,000');

  const r = await api('/api/owner-reports?kind=month&month=2026-11', { token: admin });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const rep = r.json;
  assert.equal(rep.totalRevenue, 155000);
  assert.equal(rep.totalExpense, 45000);
  assert.equal(rep.netProfit, 110000, '155,000 − 45,000');
  const src = Object.fromEntries(rep.revenueBySource.map((s: any) => [s.key, s.amount]));
  assert.deepEqual(src, { rooms: 100000, buffet: 30000, tours: 20000, other: 5000 });
  const expByCode = Object.fromEntries(rep.expenseAccounts.map((a: any) => [a.code, a.amount]));
  assert.deepEqual(expByCode, { '5203': 25000, '5301': 15000, '5202': 5000 });
  // Previous period = October, exact deltas.
  assert.equal(rep.previous.period.startDate, '2026-10-01');
  assert.equal(rep.previous.totalRevenue, 90000);
  assert.equal(rep.previous.totalExpense, 20000);
  assert.equal(rep.previous.netProfit, 70000);
  assert.equal(rep.previous.deltas.netProfit.amount, 40000);
  // Entitlement 60/40 of 110,000.
  assert.equal(rep.sharesSum, 100);
  assert.equal(rep.sharesOk, true);
  assert.equal(rep.partners.find((p: any) => p.partnerId === partnerA).entitlementFromPeriod, 66000);
  assert.equal(rep.partners.find((p: any) => p.partnerId === partnerB).entitlementFromPeriod, 44000);
  // Reconciliation: breakdowns, TB, closing 3102, 2305 (still zero).
  assert.equal(rep.reconciliation.closedPeriodNet, 110000);
  assert.equal(rep.reconciliation.netEqualsClosedPeriodNet, true);
  assert.equal(rep.reconciliation.trialBalancePeriodBalanced, true);
  assert.equal(rep.reconciliation.partnerRemainingEquals2305, true);
  assert.equal(rep.reconciliation.entitlementEqualsNet, true);
  assert.equal(rep.allChecksPass, true);
  // KPI formulas hold with one money source (GL room revenue).
  const k = rep.kpis;
  assert.equal(k.roomNightsAvailable, k.totalRooms * 30);
  if (k.roomNightsSold > 0) {
    assert.ok(Math.abs(k.adr * k.roomNightsSold - 100000) < k.roomNightsSold, 'ADR × nights ≈ GL room revenue');
  }
  assert.ok(Math.abs(k.revPar * k.roomNightsAvailable - 100000) < k.roomNightsAvailable, 'RevPAR × available ≈ GL room revenue');

  // Quarter Q4 = Oct + Nov (+ Dec, no rev/exp yet): 245k − 65k = 180k.
  const q = await api('/api/owner-reports?kind=quarter&quarter=2026-Q4', { token: admin });
  assert.equal(q.status, 200, JSON.stringify(q.json));
  assert.equal(q.json.totalRevenue, 245000);
  assert.equal(q.json.totalExpense, 65000);
  assert.equal(q.json.netProfit, 180000);
  assert.equal(q.json.previous.netProfit, -5000, 'Q3 = September loss only');
});

test('OR2. zero period, loss period, shares ≠ 100% blocked with Arabic warning', async () => {
  const admin = await loginAs('admin');

  const zero = await api('/api/owner-reports?kind=month&month=2026-08', { token: admin });
  assert.equal(zero.json.isZero, true);
  assert.equal(zero.json.totalRevenue, 0);
  assert.equal(zero.json.totalExpense, 0);
  assert.equal(zero.json.netProfit, 0);
  assert.equal(zero.json.allChecksPass, true);
  assert.equal(zero.json.partners[0].entitlementFromPeriod, 0);

  const loss = await api('/api/owner-reports?kind=month&month=2026-09', { token: admin });
  assert.equal(loss.json.isLoss, true);
  assert.equal(loss.json.netProfit, -5000, '3,000 − 8,000');
  assert.equal(loss.json.partners.find((p: any) => p.partnerId === partnerA).entitlementFromPeriod, -3000);
  assert.equal(loss.json.partners.find((p: any) => p.partnerId === partnerB).entitlementFromPeriod, -2000);
  assert.equal(loss.json.reconciliation.entitlementEqualsNet, true);
  assert.equal(loss.json.allChecksPass, true);

  // Break shares to 90%: entitlement blocked, warning in Arabic.
  const brk = await api(`/api/profit-distributions/partners/${partnerB}`, { method: 'PUT', token: admin, body: { sharePercent: 30 } });
  assert.equal(brk.status, 200, JSON.stringify(brk.json));
  const bad = await api('/api/owner-reports?kind=month&month=2026-11', { token: admin });
  assert.equal(bad.json.sharesSum, 90);
  assert.equal(bad.json.sharesOk, false);
  assert.match(bad.json.sharesWarning, /100٪/);
  assert.equal(bad.json.partners[0].entitlementFromPeriod, null, 'entitlement blocked, not normalised');
  assert.equal(bad.json.reconciliation.entitlementEqualsNet, null);
  assert.equal(bad.json.netProfit, 110000, 'money itself unaffected');
  const fix = await api(`/api/profit-distributions/partners/${partnerB}`, { method: 'PUT', token: admin, body: { sharePercent: 40 } });
  assert.equal(fix.status, 200);

  // Invalid range: Arabic 400, nothing computed.
  const invalid = await api('/api/owner-reports?kind=custom&start=2026-11-30&end=2026-11-01', { token: admin });
  assert.equal(invalid.status, 400);
  assert.match(String(invalid.json.message), /بداية الفترة/);
});

test('OR3. distribution + withdrawal flow into remaining payable = 2305; Excel; snapshots', async () => {
  const admin = await loginAs('admin');
  const mgr = await loginAs('manager');

  // Real distribution of November's 110,000, approved by manager.
  const created = await api('/api/profit-distributions', { method: 'POST', token: admin, body: { periodId: await periodId('2026-11') } });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const submitted = await api(`/api/profit-distributions/${created.json.distribution.id}/submit`, { method: 'POST', token: admin, body: {} });
  assert.equal(submitted.status, 200, JSON.stringify(submitted.json));
  const approve = await api(`/api/approvals/${submitted.json.approvalRequestId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED' } });
  assert.equal(approve.status, 200, JSON.stringify(approve.json));

  // Partner A withdraws 10,000 cash (approved).
  const cash = await getDb().prepare(`SELECT * FROM cash_containers WHERE code = 'CNT-CB-FB'`).get() as any;
  const w = await api('/api/profit-distributions/withdrawals', { method: 'POST', token: admin, body: { partnerId: partnerA, amount: 10000, containerId: cash.id } });
  assert.equal(w.status, 201, JSON.stringify(w.json));
  const wApprove = await api(`/api/approvals/${w.json.approvalRequestId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED' } });
  assert.equal(wApprove.status, 200, JSON.stringify(wApprove.json));

  // Custom range covering Nov activity + Dec distribution/withdrawal
  // journals (dated at approval): net unchanged, 2305 movement exact.
  const today = new Date().toISOString().slice(0, 10);
  const end = today > '2026-12-31' ? today : '2026-12-31';
  const r = await api(`/api/owner-reports?kind=custom&start=2026-11-01&end=${end}`, { token: admin });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.netProfit, 110000);
  const a = r.json.partners.find((p: any) => p.partnerId === partnerA);
  const b = r.json.partners.find((p: any) => p.partnerId === partnerB);
  assert.equal(a.distributedInPeriod, 66000);
  assert.equal(a.withdrawnInPeriod, 10000);
  assert.equal(a.remainingPayable, 56000, '66,000 − 10,000');
  assert.equal(b.distributedInPeriod, 44000);
  assert.equal(b.withdrawnInPeriod, 0);
  assert.equal(b.remainingPayable, 44000);
  assert.equal(r.json.partnerTotals.remainingPayable, 100000);
  assert.equal(r.json.reconciliation.payable2305AsOfEnd, 100000);
  assert.equal(r.json.reconciliation.partnerRemainingEquals2305, true);
  assert.equal(r.json.allChecksPass, true);

  // Excel: real workbook, Arabic sheets, exact net in summary.
  const xres = await fetch(`${baseUrl}/api/owner-reports/export.xlsx?kind=month&month=2026-11`, {
    headers: { Authorization: `Bearer ${admin}` }
  });
  assert.equal(xres.status, 200);
  assert.match(xres.headers.get('content-type') || '', /spreadsheetml/);
  const buf = Buffer.from(await xres.arrayBuffer());
  assert.equal(buf.subarray(0, 2).toString(), 'PK', 'xlsx zip header');
  const wb = XLSX.read(buf, { type: 'buffer' });
  assert.deepEqual(wb.SheetNames, ['ملخص', 'إيرادات', 'مصروفات', 'شركاء', 'مقارنة']);
  const summary = XLSX.utils.sheet_to_json(wb.Sheets['ملخص'], { header: 1 }) as unknown[][];
  const netRow = summary.find((row) => String(row[0]).includes('صافي الربح'));
  assert.equal(netRow?.[1], 110000, 'Excel net equals report net');
  const partnerSheet = XLSX.utils.sheet_to_json(wb.Sheets['شركاء'], { header: 1 }) as unknown[][];
  assert.ok(partnerSheet.some((row) => row[2] === 66000), 'Excel partner A entitlement 66,000');

  // Manual snapshot stored + reopened with identical figures.
  const save = await api('/api/owner-reports/snapshots', { method: 'POST', token: admin, body: { kind: 'month', month: '2026-11' } });
  assert.equal(save.status, 201, JSON.stringify(save.json));
  assert.equal(save.json.snapshot.net_profit, 110000);
  const opened = await api(`/api/owner-reports/snapshots/${save.json.snapshot.id}`, { token: admin });
  assert.equal(opened.json.report.netProfit, 110000);
  assert.equal(opened.json.report.totalRevenue, 155000);

  // Scheduled monthly: December tick ensures November, idempotent.
  const first = await ensureScheduledMonthlyOwnerReport(getDb(), 1, '2026-12-23');
  assert.deepEqual(first, { month: '2026-11', created: true });
  const second = await ensureScheduledMonthlyOwnerReport(getDb(), 1, '2026-12-24');
  assert.deepEqual(second, { month: '2026-11', created: false });
  const list = await api('/api/owner-reports/snapshots', { token: admin });
  const novSnaps = list.json.snapshots.filter((s: any) => s.period_start === '2026-11-01');
  assert.equal(novSnaps.length, 2, 'one MANUAL + one SCHEDULED');
  assert.ok(novSnaps.some((s: any) => s.source === 'SCHEDULED' && s.net_profit === 110000));
});
