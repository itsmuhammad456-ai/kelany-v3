import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Handover counter in the arrivals/departures view (program item 18,
 * GAP §18). V2's arrivals/departures page has a third summary number,
 * "تسليم" — v3 had none. The fix takes ONLY the counter: a "تسليم
 * العهدة" block in the front-desk KPI strip (next to arrivals /
 * departures), fed by GET /api/frontdesk/board from the SAME single
 * source as the custody ledger (custody_handovers, migration 045) —
 * no new table, no new endpoint, no new permission.
 *
 * Rules under test:
 *  - the counter counts handovers created TODAY only (a handover
 *    created yesterday is excluded);
 *  - completed vs pending are distinguished (never conflated);
 *  - the board list shows today's handovers only, with from → to,
 *    container, amount and status;
 *  - the board counts match the custody ledger's own counts (one
 *    source, not two);
 *  - a day with no handovers shows 0 / 0 / 0 with an empty list.
 *
 * Synthetic test data only — no real names, IDs or amounts.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-handover-counter-${Date.now()}-${bootN}.db`);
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
  rec: string;
  fdMgr: string;
  mgr: string;
  cashContainerId: number;
  userId: (username: string) => number;
}

async function setupCtx(baseUrl: string): Promise<Ctx> {
  const api = makeApi(baseUrl);
  const rec = await loginAs(api, 'reception');
  const fdMgr = await loginAs(api, 'fd_manager');
  const mgr = await loginAs(api, 'manager');
  const contRes = await api('/api/cash/containers', { token: mgr });
  assert.equal(contRes.status, 200);
  const cash = (contRes.json.containers as Array<{ id: number; code: string }>).find((c) => c.code === 'CNT-CB-FB');
  assert.ok(cash, 'Seed shared cash container CNT-CB-FB missing');
  const userId = (username: string): number => {
    const row = getDb().prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number } | undefined;
    assert.ok(row, `Seed user ${username} missing`);
    return Number(row.id);
  };
  return { api, rec, fdMgr, mgr, cashContainerId: Number(cash.id), userId };
}

async function openShift(ctx: Ctx, token: string): Promise<number> {
  const res = await ctx.api('/api/shifts/open', {
    method: 'POST',
    token,
    body: { shiftName: 'MORNING', openingCashCounted: 18000 }
  });
  assert.equal(res.status, 201, `Open shift failed: ${JSON.stringify(res.json)}`);
  return Number((res.json.shift as { id: number }).id);
}

async function createHandover(ctx: Ctx, shiftId: number, toUserId: number, amount: number): Promise<number> {
  const res = await ctx.api(`/api/shifts/${shiftId}/handovers`, {
    method: 'POST',
    token: ctx.rec,
    body: { toUserId, containerId: ctx.cashContainerId, amount, note: 'عهدة اختبار' }
  });
  assert.equal(res.status, 201, `Create handover failed: ${JSON.stringify(res.json)}`);
  return Number((res.json.handover as { id: number }).id);
}

async function boardHandovers(ctx: Ctx): Promise<Record<string, unknown>> {
  const board = await ctx.api('/api/frontdesk/board', { token: ctx.mgr });
  assert.equal(board.status, 200, `Board failed: ${JSON.stringify(board.json)}`);
  const summary = board.json.handoversToday as Record<string, unknown> | undefined;
  assert.ok(summary, 'Board is missing handoversToday — the counter has no source');
  return summary;
}

test('H1. board counter counts today only: 1 completed + 1 pending, yesterday excluded', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shiftId = await openShift(ctx, ctx.rec);
    const fdMgrId = ctx.userId('fd_manager');
    const mgrId = ctx.userId('manager');

    // Two handovers today: one accepted (COMPLETED), one still PENDING.
    const first = await createHandover(ctx, shiftId, fdMgrId, 5000);
    const accept = await ctx.api(`/api/shifts/handovers/${first}/accept`, { method: 'POST', token: ctx.fdMgr, body: {} });
    assert.equal(accept.status, 200, `Accept failed: ${JSON.stringify(accept.json)}`);
    await createHandover(ctx, shiftId, mgrId, 3000);

    // One handover created YESTERDAY (direct row — the API only ever
    // creates "now" rows): it must NOT appear in today's counter.
    const db = getDb();
    const shift = db.prepare('SELECT property_id FROM fd_shifts WHERE id = ?').get(shiftId) as { property_id: number };
    db.prepare(
      `INSERT INTO custody_handovers
         (property_id, shift_id, from_user_id, to_user_id, container_id, amount, currency, note, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 1000, 'EGP', '', 'COMPLETED', ?, datetime('now', '-1 day'))`
    ).run(shift.property_id, shiftId, ctx.userId('reception'), fdMgrId, ctx.cashContainerId, ctx.userId('reception'));

    const summary = await boardHandovers(ctx);
    assert.equal(summary.total, 2, `total must count today only: ${JSON.stringify(summary)}`);
    assert.equal(summary.completed, 1, 'completed must be 1');
    assert.equal(summary.pending, 1, 'pending must be 1 — pending is never counted as completed');
    const rows = summary.handovers as Array<Record<string, unknown>>;
    assert.equal(rows.length, 2, 'the list shows today only');
    assert.ok(!rows.some((r) => Number(r.amount) === 1000), 'yesterday\'s handover leaked into today\'s list');
    const done = rows.find((r) => r.status === 'COMPLETED')!;
    const waiting = rows.find((r) => r.status === 'PENDING')!;
    assert.equal(done.amount, 5000);
    assert.equal(waiting.amount, 3000);
    // Row shape the modal renders: from → to, container, amount, status.
    for (const r of rows) {
      assert.ok(typeof r.from_user_name === 'string' && r.from_user_name.length > 0, 'from_user_name missing');
      assert.ok(typeof r.to_user_name === 'string' && r.to_user_name.length > 0, 'to_user_name missing');
      assert.ok(typeof r.container_name_ar === 'string' && r.container_name_ar.length > 0, 'container_name_ar missing');
      assert.ok(typeof r.shift_number === 'string' && r.shift_number.length > 0, 'shift_number missing');
      assert.ok(typeof r.created_at === 'string' && r.created_at.length > 0, 'created_at missing');
    }
    assert.equal(done.to_user_name, 'سارة حسن (مدير الاستقبال)');
  } finally {
    await close();
  }
});

test('H2. board counter matches the custody ledger counts — one source, not two', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shiftId = await openShift(ctx, ctx.rec);
    const fdMgrId = ctx.userId('fd_manager');
    const first = await createHandover(ctx, shiftId, fdMgrId, 4000);
    await ctx.api(`/api/shifts/handovers/${first}/accept`, { method: 'POST', token: ctx.fdMgr, body: {} });
    await createHandover(ctx, shiftId, ctx.userId('manager'), 2000);

    const summary = await boardHandovers(ctx);
    const ledger = await ctx.api('/api/shifts/handovers', { token: ctx.mgr });
    assert.equal(ledger.status, 200);
    const ledgerRows = ledger.json.handovers as Array<Record<string, unknown>>;
    assert.equal(Number(summary.total), ledgerRows.length, 'board total ≠ ledger total');
    assert.equal(
      Number(summary.completed),
      ledgerRows.filter((r) => r.status === 'COMPLETED').length,
      'board completed ≠ ledger completed'
    );
    assert.equal(
      Number(summary.pending),
      ledgerRows.filter((r) => r.status === 'PENDING').length,
      'board pending ≠ ledger pending'
    );
    const boardIds = (summary.handovers as Array<{ id: number }>).map((r) => r.id).sort();
    const ledgerIds = ledgerRows.map((r) => Number(r.id)).sort();
    assert.deepEqual(boardIds, ledgerIds, 'board list and ledger list disagree on which handovers are today\'s');
  } finally {
    await close();
  }
});

test('H3. a day with no handovers shows 0 / 0 / 0 with an empty list', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const summary = await boardHandovers(ctx);
    assert.equal(summary.total, 0);
    assert.equal(summary.completed, 0);
    assert.equal(summary.pending, 0);
    assert.deepEqual(summary.handovers, []);
  } finally {
    await close();
  }
});
