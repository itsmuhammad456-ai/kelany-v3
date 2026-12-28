import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';

let server: http.Server;
let baseUrl: string;
const testDbPath = path.resolve(`./data/kelany-reports1-${Date.now()}.db`);

const TABS = [
  'overview',
  'financial',
  'cashflow',
  'expenses',
  'payments',
  'staff',
  'transfers',
  'rooms',
  'occupancy',
  'room-performance'
];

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

async function raw(
  urlPath: string,
  options: { token?: string } = {}
) {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  const res = await fetch(`${baseUrl}${urlPath}`, { headers });
  // Read raw bytes: fetch .text() runs TextDecoder, which STRIPS a leading
  // UTF-8 BOM — so the BOM must be checked at byte level (EF BB BF).
  const buf = Buffer.from(await res.arrayBuffer());
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const text = buf.toString('utf-8').replace(/^\uFEFF/, '');
  return { status: res.status, text, hasBom, contentType: res.headers.get('content-type') || '', disposition: res.headers.get('content-disposition') || '' };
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

function round2(n: number): number {
  return Math.round(Number(n || 0) * 100) / 100;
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

test('R1. Summary returns every section with a 30-day default period', async () => {
  const mgr = await loginAs('manager');
  const res = await api('/api/reports/summary', { token: mgr });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const j = res.json;
  assert.equal(j.period.preset, '30d');
  assert.equal(j.period.days, 30);
  for (const key of [
    'today', 'hotelKpis', 'revenueByRoom', 'roomPerformance', 'occupancyDaily',
    'financial', 'expenses', 'payments', 'transfers', 'cashBoxes', 'roomStatus',
    'staff', 'fbSummary', 'laundrySummary', 'toursSummary', 'fbRange',
    'laundryRange', 'toursRange', 'bookingsBySource', 'approvalStats',
    'rejections', 'trialBalance', 'statements'
  ]) {
    assert.ok(key in j, `summary must include ${key}`);
  }
  assert.equal(j.occupancyDaily.length, 30, 'one occupancy row per day in range');
});

test('R2. Internal invariants: balanced trial balance, room revenue ties out', async () => {
  const mgr = await loginAs('manager');
  const res = await api('/api/reports/summary', { token: mgr });
  assert.equal(res.status, 200);
  const j = res.json;
  assert.equal(j.trialBalance.totals.period_is_balanced, true, 'period trial balance must balance');
  assert.equal(j.financial.totalRevenue, j.statements.incomeStatement.totalRevenue);
  assert.equal(j.financial.totalExpense, j.statements.incomeStatement.totalExpense);
  assert.equal(j.financial.netIncome, j.statements.incomeStatement.netIncome);
  assert.equal(j.financial.cashFlow.netCashFlow, j.statements.cashFlow.netCashFlow);
  const byRoomSum = round2(j.revenueByRoom.reduce((s: number, r: any) => s + Number(r.revenue || 0), 0));
  assert.equal(byRoomSum, j.hotelKpis.totalRoomRevenue, 'per-room revenue must sum to total room revenue');
  const byTypeSum = round2(j.roomPerformance.reduce((s: number, r: any) => s + Number(r.revenue || 0), 0));
  assert.equal(byTypeSum, j.hotelKpis.totalRoomRevenue, 'per-type revenue must sum to total room revenue');
  for (const d of j.occupancyDaily) {
    assert.ok(d.occupancyPct >= 0 && d.occupancyPct <= 100, `occupancy ${d.occupancyPct} out of range on ${d.date}`);
    assert.ok(d.occupied <= d.totalRooms, 'occupied rooms cannot exceed total rooms');
  }
  assert.ok(j.hotelKpis.occupancyPct >= 0 && j.hotelKpis.occupancyPct <= 100);
});

test('R3. Report money matches the GL page exactly (same range, same functions)', async () => {
  const mgr = await loginAs('manager');
  const range = 'preset=30d';
  const rep = await api(`/api/reports/summary?${range}`, { token: mgr });
  assert.equal(rep.status, 200);
  const { startDate, endDate } = rep.json.period;
  const tb = await api(`/api/accounting/trial-balance?startDate=${startDate}&endDate=${endDate}`, { token: mgr });
  assert.equal(tb.status, 200, JSON.stringify(tb.json));
  assert.deepEqual(tb.json.totals, rep.json.trialBalance.totals, 'trial balance totals must match the GL page');
  const st = await api(`/api/accounting/statements?startDate=${startDate}&endDate=${endDate}`, { token: mgr });
  assert.equal(st.status, 200, JSON.stringify(st.json));
  assert.equal(st.json.incomeStatement.totalRevenue, rep.json.financial.totalRevenue);
  assert.equal(st.json.incomeStatement.totalExpense, rep.json.financial.totalExpense);
  assert.equal(st.json.incomeStatement.netIncome, rep.json.financial.netIncome);
  assert.equal(st.json.cashFlow.netCashFlow, rep.json.financial.cashFlow.netCashFlow);
});

test('R4. Presets resolve to the right spans; custom range echoes back', async () => {
  const mgr = await loginAs('manager');
  const seven = await api('/api/reports/summary?preset=7d', { token: mgr });
  assert.equal(seven.status, 200);
  assert.equal(seven.json.period.days, 7);
  assert.equal(seven.json.period.preset, '7d');
  assert.equal(seven.json.occupancyDaily.length, 7);
  const year = await api('/api/reports/summary?preset=365d', { token: mgr });
  assert.equal(year.status, 200);
  assert.equal(year.json.period.days, 365);
  const custom = await api('/api/reports/summary?startDate=2026-01-01&endDate=2026-01-10', { token: mgr });
  assert.equal(custom.status, 200);
  assert.equal(custom.json.period.preset, 'custom');
  assert.equal(custom.json.period.days, 10);
  assert.equal(custom.json.occupancyDaily.length, 10);
});

test('R5. Invalid ranges are rejected with 400', async () => {
  const mgr = await loginAs('manager');
  const reversed = await api('/api/reports/summary?startDate=2026-02-01&endDate=2026-01-01', { token: mgr });
  assert.equal(reversed.status, 400, JSON.stringify(reversed.json));
  const badPreset = await api('/api/reports/summary?preset=13d', { token: mgr });
  assert.equal(badPreset.status, 400, JSON.stringify(badPreset.json));
  const tooLong = await api('/api/reports/summary?startDate=2025-01-01&endDate=2026-06-01', { token: mgr });
  assert.equal(tooLong.status, 400, JSON.stringify(tooLong.json));
  const badCsvTab = await api('/api/reports/electricity/csv?preset=7d', { token: mgr });
  assert.equal(badCsvTab.status, 400, 'no electricity tab must exist');
});

test('R6. CSV export works for every tab (BOM, headers, filename)', async () => {
  const mgr = await loginAs('manager');
  const summary = await api('/api/reports/summary?preset=30d', { token: mgr });
  assert.equal(summary.status, 200);
  for (const tab of TABS) {
    const res = await raw(`/api/reports/${tab}/csv?preset=30d`, { token: mgr });
    assert.equal(res.status, 200, `CSV failed for tab ${tab}`);
    assert.ok(res.contentType.includes('text/csv'), `tab ${tab}: content-type ${res.contentType}`);
    assert.ok(res.hasBom, `tab ${tab}: CSV must start with a UTF-8 BOM (EF BB BF)`);
    assert.ok(res.disposition.includes(`kelany-report-${tab}-`), `tab ${tab}: filename ${res.disposition}`);
    assert.ok(res.text.split('\r\n')[0].length > 0, `tab ${tab}: header row must exist`);
  }
  const fin = await raw('/api/reports/financial/csv?preset=30d', { token: mgr });
  assert.ok(
    fin.text.includes(String(summary.json.financial.netIncome)),
    'financial CSV must contain the same net income as the summary JSON'
  );
});

test('R7. RBAC: reception has neither reports view nor export (069); unauthenticated is 401', async () => {
  const reception = await loginAs('reception');
  const view = await api('/api/reports/summary?preset=7d', { token: reception });
  assert.equal(view.status, 403, 'receptionist must NOT have reports.view');
  const csv = await raw('/api/reports/overview/csv?preset=7d', { token: reception });
  assert.equal(csv.status, 403, 'receptionist must NOT have reports.export');
  const anon = await api('/api/reports/summary?preset=7d');
  assert.equal(anon.status, 401);
  const anonCsv = await raw('/api/reports/overview/csv?preset=7d');
  assert.equal(anonCsv.status, 401);
});

test('R8. Legacy Excel export still works (backward compat)', async () => {
  const mgr = await loginAs('manager');
  const res = await raw('/api/reports/export', { token: mgr });
  assert.equal(res.status, 200);
  assert.ok(res.contentType.includes('spreadsheetml.sheet'), res.contentType);
});
