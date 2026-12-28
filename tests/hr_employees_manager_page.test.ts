import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

// Manager employees page: one summary call (cards + today status +
// leave balance + advance cap), money redacted for non-managers.

test('manager summary: counts, advance cap math, salary redaction', async () => {
  const dbPath = path.resolve(`./data/kelany-emppage-${Date.now()}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const api = async (p: string, o: { method?: string; token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (o.token) headers.Authorization = `Bearer ${o.token}`;
    let body: string | undefined;
    if (o.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(o.body); }
    const res = await fetch(`${base}${p}`, { method: o.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json };
  };
  try {
    const login = async (u: string) => {
      const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      // Shift gate (2026-12-28): receptionist writes need his open shift.
      if (u === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((r.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
      return String(r.json.token);
    };
    const mgr = await login('manager');
    const created = await api('/api/hr/employees', {
      method: 'POST', token: mgr,
      body: { employeeCode: 'EMP-PAGE-1', fullName: 'موظف صفحة', department: 'الاستقبال', jobTitle: 'استقبال', baseSalary: 3000, leavePolicy: 'MONTHLY_DAYS', leaveMonthlyDays: 8 }
    });
    assert.ok([200, 201].includes(created.status), JSON.stringify(created.json));
    const empId = Number((created.json.employee as { id: number })?.id || created.json.id);

    const sum = await api('/api/hr/employees/manager-summary', { token: mgr });
    assert.equal(sum.status, 200, JSON.stringify(sum.json));
    const counts = sum.json.counts as Record<string, number>;
    assert.ok(counts.active >= 1);
    assert.equal(typeof counts.insideNow, 'number');
    assert.equal(typeof counts.missingCheckout, 'number');
    const rows = sum.json.rows as Array<Record<string, unknown>>;
    const row = rows.find((r) => r.employeeId === empId);
    assert.ok(row, 'employee row in summary');
    assert.equal(row!.leaveAllowance, 8);
    // Earned cap = salary/30 x days actually punched in (100/day);
    // presentDays may include scheduled/rest days, so earned <= that.
    assert.ok(Number(row!.advanceEarned) <= 100 * Number(row!.presentDays));
    assert.equal(row!.advanceCapRemaining, Math.max(0, Number(row!.advanceEarned) - Number(row!.advancesThisMonth)));

    const rec = await login('reception');
    const sumRec = await api('/api/hr/employees/manager-summary', { token: rec });
    if (sumRec.status === 200) {
      assert.equal(sumRec.json.advancesThisMonthTotal, null, 'money redacted for reception');
      const recRow = (sumRec.json.rows as Array<Record<string, unknown>>).find((r) => r.employeeId === empId);
      assert.equal(recRow!.advanceCapRemaining, null);
      assert.equal(recRow!.advancesThisMonth, null);
    } else {
      assert.equal(sumRec.status, 403);
    }
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  }
});
