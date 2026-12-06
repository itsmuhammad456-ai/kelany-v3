import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Custody handover acceptance tests (migration 045, program item 4,
 * GAP §4). Every test boots its own FRESH-SEED app+DB. Base currency
 * EGP. Seed baseline: shared cash CNT-CB-FB portions CB-MAIN 100,000
 * / CB-FD 18,000 / CB-FB 5,000.
 *
 * The rule under test: a custody handover is an OPERATIONAL custody
 * record, NOT a money movement — it creates NO journal entry and
 * changes NO container portion and NO cash-box balance. The trial
 * balance and the FD portion are identical before and after create
 * and after accept.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-custody-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  {
    const db = getDb();
    db.prepare(`UPDATE payments SET created_at = datetime('now', '-1 hour')`).run();
    db.prepare(`UPDATE cash_container_transactions SET created_at = datetime('now', '-1 hour')`).run();
    db.prepare(`UPDATE journal_entries SET created_at = datetime('now', '-1 hour')`).run();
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
  acct: string;
  cashContainerId: number;
  fdBoxId: number;
  userId: (username: string) => number;
}

async function setupCtx(baseUrl: string): Promise<Ctx> {
  const api = makeApi(baseUrl);
  const rec = await loginAs(api, 'reception');
  const fdMgr = await loginAs(api, 'fd_manager');
  const mgr = await loginAs(api, 'manager');
  const acct = await loginAs(api, 'accountant');
  const contRes = await api('/api/cash/containers', { token: mgr });
  assert.equal(contRes.status, 200);
  const cash = (contRes.json.containers as Array<{ id: number; code: string }>).find((c) => c.code === 'CNT-CB-FB');
  assert.ok(cash, 'Seed shared cash container CNT-CB-FB missing');
  const boxRes = await api('/api/cash/boxes', { token: mgr });
  assert.equal(boxRes.status, 200);
  const fdBoxId = Number(
    (boxRes.json.boxes as Array<{ id: number; code: string }>).find((b) => b.code === 'CB-FD')?.id
  );
  assert.ok(fdBoxId > 0, 'Seed box CB-FD missing');
  const userId = (username: string): number => {
    const row = getDb().prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number } | undefined;
    assert.ok(row, `Seed user ${username} missing`);
    return Number(row.id);
  };
  return { api, rec, fdMgr, mgr, acct, cashContainerId: Number(cash.id), fdBoxId, userId };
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

function fdPortion(ctx: Ctx): number {
  const row = getDb()
    .prepare('SELECT COALESCE(balance, 0) AS b FROM cash_box_containers WHERE container_id = ? AND cash_box_id = ?')
    .get(ctx.cashContainerId, ctx.fdBoxId) as { b: number };
  return Number(row?.b ?? 0);
}

function journalCount(): number {
  const row = getDb().prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as { n: number };
  return Number(row.n);
}

async function trialBalance(ctx: Ctx): Promise<{ debit: number; credit: number; balanced: boolean }> {
  const tb = await ctx.api('/api/accounting/trial-balance', { token: ctx.mgr });
  assert.equal(tb.status, 200, `Trial balance failed: ${JSON.stringify(tb.json)}`);
  const totals = tb.json.totals as { total_debit: number; total_credit: number; is_balanced: boolean };
  return { debit: Number(totals.total_debit), credit: Number(totals.total_credit), balanced: totals.is_balanced };
}

test('C1. creates a pending custody handover (reception → fd_manager) and lists it', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shiftId = await openShift(ctx, ctx.rec);
    const fdMgrId = ctx.userId('fd_manager');

    const res = await ctx.api(`/api/shifts/${shiftId}/handovers`, {
      method: 'POST',
      token: ctx.rec,
      body: { toUserId: fdMgrId, containerId: ctx.cashContainerId, amount: 5000, note: 'عهدة درج الاستقبال' }
    });
    assert.equal(res.status, 201, `Create handover failed: ${JSON.stringify(res.json)}`);
    const h = res.json.handover as Record<string, unknown>;
    assert.equal(h.status, 'PENDING');
    assert.equal(h.amount, 5000);
    assert.equal(h.currency, 'EGP');
    assert.equal(h.to_user_id, fdMgrId);
    assert.equal(h.from_user_id, ctx.userId('reception'));
    assert.equal(h.container_id, ctx.cashContainerId);
    assert.equal(h.note, 'عهدة درج الاستقبال');

    const list = await ctx.api(`/api/shifts/handovers?shiftId=${shiftId}`, { token: ctx.mgr });
    assert.equal(list.status, 200);
    const rows = list.json.handovers as Array<Record<string, unknown>>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, h.id);
    assert.equal(rows[0].to_user_name, 'سارة حسن (مدير الاستقبال)');

    const pending = await ctx.api('/api/shifts/handovers?status=PENDING', { token: ctx.mgr });
    assert.equal((pending.json.handovers as unknown[]).length, 1);
    const done = await ctx.api('/api/shifts/handovers?status=COMPLETED', { token: ctx.mgr });
    assert.equal((done.json.handovers as unknown[]).length, 0);

    const emp = await ctx.api('/api/shifts/employees', { token: ctx.rec });
    assert.equal(emp.status, 200);
    const names = (emp.json.employees as Array<{ username: string }>).map((e) => e.username);
    assert.ok(names.includes('reception') && names.includes('fd_manager') && names.includes('manager'));
  } finally {
    await close();
  }
});

test('C2. handover moves NO money: trial balance + FD portion + journal count identical after create and after accept', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shiftId = await openShift(ctx, ctx.rec);
    const before = await trialBalance(ctx);
    assert.equal(before.balanced, true);
    const portionBefore = fdPortion(ctx);
    assert.equal(portionBefore, 18000);
    const journalsBefore = journalCount();

    const res = await ctx.api(`/api/shifts/${shiftId}/handovers`, {
      method: 'POST',
      token: ctx.rec,
      body: { toUserId: ctx.userId('fd_manager'), containerId: ctx.cashContainerId, amount: 5000 }
    });
    assert.equal(res.status, 201);
    const handoverId = Number((res.json.handover as { id: number }).id);

    const afterCreate = await trialBalance(ctx);
    assert.deepEqual(afterCreate, before, 'Trial balance changed by handover CREATE');
    assert.equal(fdPortion(ctx), portionBefore, 'FD portion changed by handover CREATE');
    assert.equal(journalCount(), journalsBefore, 'Journal entries created by handover CREATE');

    const acc = await ctx.api(`/api/shifts/handovers/${handoverId}/accept`, { method: 'POST', token: ctx.fdMgr, body: {} });
    assert.equal(acc.status, 200, `Accept failed: ${JSON.stringify(acc.json)}`);
    assert.equal((acc.json.handover as { status: string }).status, 'COMPLETED');

    const afterAccept = await trialBalance(ctx);
    assert.deepEqual(afterAccept, before, 'Trial balance changed by handover ACCEPT');
    assert.equal(fdPortion(ctx), portionBefore, 'FD portion changed by handover ACCEPT');
    assert.equal(journalCount(), journalsBefore, 'Journal entries created by handover ACCEPT');
  } finally {
    await close();
  }
});

test('C3. amount above the FD portion is 409; the exact portion amount is accepted', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shiftId = await openShift(ctx, ctx.rec);
    const fdMgrId = ctx.userId('fd_manager');

    const over = await ctx.api(`/api/shifts/${shiftId}/handovers`, {
      method: 'POST',
      token: ctx.rec,
      body: { toUserId: fdMgrId, containerId: ctx.cashContainerId, amount: 18001 }
    });
    assert.equal(over.status, 409, `Expected 409, got ${over.status}: ${JSON.stringify(over.json)}`);
    assert.equal(over.json.error, 'HANDOVER_EXCEEDS_BALANCE');

    // The guard is a sanity check, not a reservation: the full
    // portion can still be handed over (and the portion is unchanged
    // afterwards, so a second handover of the same amount also passes).
    const exact = await ctx.api(`/api/shifts/${shiftId}/handovers`, {
      method: 'POST',
      token: ctx.rec,
      body: { toUserId: fdMgrId, containerId: ctx.cashContainerId, amount: 18000 }
    });
    assert.equal(exact.status, 201, `Exact-portion handover failed: ${JSON.stringify(exact.json)}`);
    assert.equal(fdPortion(ctx), 18000, 'FD portion moved by a handover');
  } finally {
    await close();
  }
});

test('C4. accept by a third user is 403; named recipient accepts; second accept is 409', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shiftId = await openShift(ctx, ctx.rec);
    const res = await ctx.api(`/api/shifts/${shiftId}/handovers`, {
      method: 'POST',
      token: ctx.rec,
      body: { toUserId: ctx.userId('fd_manager'), containerId: ctx.cashContainerId, amount: 3000 }
    });
    assert.equal(res.status, 201);
    const handoverId = Number((res.json.handover as { id: number }).id);

    const third = await ctx.api(`/api/shifts/handovers/${handoverId}/accept`, { method: 'POST', token: ctx.acct, body: {} });
    assert.equal(third.status, 403, `Expected 403, got ${third.status}: ${JSON.stringify(third.json)}`);
    assert.equal(third.json.error, 'HANDOVER_NOT_RECIPIENT');

    const ok = await ctx.api(`/api/shifts/handovers/${handoverId}/accept`, { method: 'POST', token: ctx.fdMgr, body: {} });
    assert.equal(ok.status, 200);
    assert.equal((ok.json.handover as { status: string }).status, 'COMPLETED');
    assert.equal((ok.json.handover as { accepted_by: number }).accepted_by, ctx.userId('fd_manager'));

    const again = await ctx.api(`/api/shifts/handovers/${handoverId}/accept`, { method: 'POST', token: ctx.fdMgr, body: {} });
    assert.equal(again.status, 409);
    assert.equal(again.json.error, 'HANDOVER_NOT_PENDING');
  } finally {
    await close();
  }
});

test('C5. manager can confirm on behalf of the recipient (shifts.receive)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shiftId = await openShift(ctx, ctx.rec);
    const res = await ctx.api(`/api/shifts/${shiftId}/handovers`, {
      method: 'POST',
      token: ctx.rec,
      body: { toUserId: ctx.userId('fd_manager'), containerId: ctx.cashContainerId, amount: 2500 }
    });
    assert.equal(res.status, 201);
    const handoverId = Number((res.json.handover as { id: number }).id);

    const ok = await ctx.api(`/api/shifts/handovers/${handoverId}/accept`, { method: 'POST', token: ctx.mgr, body: {} });
    assert.equal(ok.status, 200, `Manager confirm failed: ${JSON.stringify(ok.json)}`);
    assert.equal((ok.json.handover as { status: string }).status, 'COMPLETED');
    assert.equal((ok.json.handover as { accepted_by: number }).accepted_by, ctx.userId('manager'));

    const audit = getDb()
      .prepare(`SELECT after_json FROM audit_logs WHERE action = 'CUSTODY_HANDOVER_ACCEPTED' AND entity_id = ?`)
      .get(String(handoverId)) as { after_json: string } | undefined;
    assert.ok(audit, 'No CUSTODY_HANDOVER_ACCEPTED audit row');
    assert.equal((JSON.parse(audit.after_json) as { managerConfirmed: boolean }).managerConfirmed, true);
  } finally {
    await close();
  }
});

test('C6. audit rows exist for create and accept', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shiftId = await openShift(ctx, ctx.rec);
    const res = await ctx.api(`/api/shifts/${shiftId}/handovers`, {
      method: 'POST',
      token: ctx.rec,
      body: { toUserId: ctx.userId('fd_manager'), containerId: ctx.cashContainerId, amount: 1200, note: 'تدقيق' }
    });
    assert.equal(res.status, 201);
    const handoverId = Number((res.json.handover as { id: number }).id);

    const created = getDb()
      .prepare(`SELECT * FROM audit_logs WHERE action = 'CUSTODY_HANDOVER_CREATED' AND entity_id = ?`)
      .get(String(handoverId)) as Record<string, unknown> | undefined;
    assert.ok(created, 'No CUSTODY_HANDOVER_CREATED audit row');
    assert.equal(created.entity_type, 'CUSTODY_HANDOVER');
    assert.match(String(created.message_ar), /1200/);

    await ctx.api(`/api/shifts/handovers/${handoverId}/accept`, { method: 'POST', token: ctx.fdMgr, body: {} });
    const accepted = getDb()
      .prepare(`SELECT * FROM audit_logs WHERE action = 'CUSTODY_HANDOVER_ACCEPTED' AND entity_id = ?`)
      .get(String(handoverId)) as Record<string, unknown> | undefined;
    assert.ok(accepted, 'No CUSTODY_HANDOVER_ACCEPTED audit row');
    assert.equal(accepted.entity_type, 'CUSTODY_HANDOVER');
  } finally {
    await close();
  }
});

test('C7. self-handover, bad currency, zero amount are 400; create on a closed shift is 409', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const shiftId = await openShift(ctx, ctx.rec);
    const recId = ctx.userId('reception');
    const fdMgrId = ctx.userId('fd_manager');

    const self = await ctx.api(`/api/shifts/${shiftId}/handovers`, {
      method: 'POST',
      token: ctx.rec,
      body: { toUserId: recId, containerId: ctx.cashContainerId, amount: 1000 }
    });
    assert.equal(self.status, 400);
    assert.equal(self.json.error, 'HANDOVER_TO_SELF');

    const fx = await ctx.api(`/api/shifts/${shiftId}/handovers`, {
      method: 'POST',
      token: ctx.rec,
      body: { toUserId: fdMgrId, containerId: ctx.cashContainerId, amount: 1000, currency: 'USD' }
    });
    assert.equal(fx.status, 400);
    assert.equal(fx.json.error, 'CURRENCY_MISMATCH');

    const zero = await ctx.api(`/api/shifts/${shiftId}/handovers`, {
      method: 'POST',
      token: ctx.rec,
      body: { toUserId: fdMgrId, containerId: ctx.cashContainerId, amount: 0 }
    });
    assert.equal(zero.status, 400);
    assert.equal(zero.json.error, 'INVALID_AMOUNT');

    const ghost = await ctx.api(`/api/shifts/${shiftId}/handovers`, {
      method: 'POST',
      token: ctx.rec,
      body: { toUserId: 999999, containerId: ctx.cashContainerId, amount: 1000 }
    });
    assert.equal(ghost.status, 404);
    assert.equal(ghost.json.error, 'RECIPIENT_NOT_FOUND');

    // Close the shift (counted == expected == 18,000, no operations)
    // and verify no handover can be created on it afterwards.
    const closed = await ctx.api(`/api/shifts/${shiftId}/close`, {
      method: 'POST',
      token: ctx.rec,
      body: { countedCash: 18000 }
    });
    assert.equal(closed.status, 200, `Close failed: ${JSON.stringify(closed.json)}`);
    const late = await ctx.api(`/api/shifts/${shiftId}/handovers`, {
      method: 'POST',
      token: ctx.rec,
      body: { toUserId: fdMgrId, containerId: ctx.cashContainerId, amount: 1000 }
    });
    assert.equal(late.status, 409);
    assert.equal(late.json.error, 'SHIFT_NOT_OPEN');
  } finally {
    await close();
  }
});
