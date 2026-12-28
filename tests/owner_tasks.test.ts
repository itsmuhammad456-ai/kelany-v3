import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Owner view — liquidity distribution + financial tasks (program item 10,
 * GAP §10). Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 * Test data only — no real names or numbers.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-owner-tasks-${Date.now()}-${bootN}.db`);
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

type Api = ReturnType<typeof makeApi>;

async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

function pid(): number {
  return (getDb().prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id;
}

function userId(username: string): number {
  return (getDb().prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number }).id;
}

function containerIdByKind(kind: string): number {
  const row = getDb()
    .prepare(`SELECT id FROM cash_containers WHERE kind = ? AND currency = 'EGP' ORDER BY id LIMIT 1`)
    .get(kind) as { id: number };
  return row.id;
}

function boxId(code: string): number {
  return (getDb().prepare('SELECT id FROM cash_boxes WHERE code = ?').get(code) as { id: number }).id;
}

type OwnerTasksJson = {
  liquidity: {
    currency: string;
    grandTotalBase: number;
    groups: Array<{ key: string; labelAr: string; totalBase: number }>;
    boxes: Array<{ code: string; nameAr: string; totalBase: number }>;
    fxUnconvertedCurrencies: string[];
  };
  tasks: {
    counts: { approvals: number; shifts: number; settlements: number; total: number };
    items: Array<{
      kind: string;
      id: number;
      ref: string;
      titleAr: string;
      detailAr: string;
      amount: number;
      currency: string;
      ageDays: number;
      route: string;
    }>;
  };
};

async function ownerTasks(api: Api, token: string): Promise<OwnerTasksJson> {
  const res = await api('/api/accounting/owner-tasks', { token });
  assert.equal(res.status, 200, `owner-tasks failed: ${JSON.stringify(res.json)}`);
  return res.json as unknown as OwnerTasksJson;
}

/** Plant the three task kinds; returns their ids for the resolve step. */
async function plantThreeTasks(api: Api): Promise<{ approvalId: number; shiftId: number; settlementId: number }> {
  const treasurer = await loginAs(api, 'treasurer');
  const db = getDb();
  const today = new Date().toISOString().slice(0, 10);

  // (1) Pending approval — a real expense flow (treasurer records,
  // approval stays PENDING until a manager decides).
  const cat = db.prepare("SELECT id FROM expense_categories WHERE section = 'OPERATIONS' LIMIT 1").get() as { id: number };
  const exp = await api('/api/expenses', {
    method: 'POST',
    token: treasurer,
    headers: { 'Idempotency-Key': `owner-tasks-exp-${Date.now()}` },
    body: {
      section: 'OPERATIONS',
      categoryId: cat.id,
      amount: 200,
      containerId: containerIdByKind('CASH'),
      payee: 'مورد اختبار',
      date: today,
      notes: 'owner tasks test expense',
      noReceiptReason: 'لا يوجد إيصال ورقي من البائع'
    }
  });
  assert.equal(exp.status, 201, `Expense create failed: ${JSON.stringify(exp.json)}`);
  const approvalId = Number((exp.json.expense as Record<string, unknown>).approval_request_id);
  assert.ok(approvalId > 0, 'expense must carry a pending approval request');

  // (2) Closed shift with an unsettled variance (-500, closed 2 days ago).
  const shiftId = Number(
    db
      .prepare(
        `INSERT INTO fd_shifts (property_id, shift_number, shift_name, shift_date, cash_box_id, status,
           opened_by, opened_at, opening_cash_counted, opening_cash_system,
           closed_by, closed_at, counted_cash, expected_cash, variance, variance_reason)
         VALUES (?, 'SH-TEST-001', 'MORNING', ?, ?, 'CLOSED', ?, datetime('now', '-2 days'), 0, 0,
           ?, datetime('now', '-2 days'), 17500, 18000, -500, 'اختبار فرق وردية')`
      )
      .run(pid(), today, boxId('CB-FD'), userId('admin'), userId('admin')).lastInsertRowid
  );

  // (3) Channel settlement still owed to us (10,000, issued 5 days ago)
  // with one real line, so a payout allocates against it for real.
  const channel = db.prepare("SELECT id FROM channels WHERE code = 'BOOKING_COM'").get() as { id: number };
  const stay = db.prepare('SELECT id, booking_id FROM stays LIMIT 1').get() as { id: number; booking_id: number };
  const settlementId = Number(
    db
      .prepare(
        `INSERT INTO channel_settlements (property_id, channel_id, period_month, status,
           gross_total, commission_total, net_expected, received_total, variance, issued_at)
         VALUES (?, ?, '2026-11', 'ISSUED', 12000, 2000, 10000, 0, 10000, datetime('now', '-5 days'))`
      )
      .run(pid(), channel.id).lastInsertRowid
  );
  db.prepare(
    `INSERT INTO channel_settlement_lines (property_id, settlement_id, stay_id, booking_id,
       gross, commission_rate, commission, net_expected, received, variance, status)
     VALUES (?, ?, ?, ?, 12000, 15, 2000, 10000, 0, 10000, 'EXPECTED')`
  ).run(pid(), settlementId, stay.id, stay.booking_id);
  return { approvalId, shiftId, settlementId };
}

test('seed liquidity: groups and boxes both sum to the drift grand total (503,000)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const data = await ownerTasks(api, admin);
    // Seed catalog (migration 024): shared cash 123,000 + bank 350,000
    // + InstaPay 20,000 + Vodafone Cash 10,000 = 503,000.
    assert.equal(data.liquidity.currency, 'EGP');
    assert.equal(data.liquidity.grandTotalBase, 503000);
    const group = (key: string) => data.liquidity.groups.find((g) => g.key === key)!;
    assert.equal(group('cash').totalBase, 123000, 'cash = shared cash pot');
    assert.equal(group('wallets').totalBase, 30000, 'wallets = InstaPay 20,000 + Vodafone 10,000');
    assert.equal(group('banks').totalBase, 350000, 'banks = main bank account');
    assert.equal(group('other').totalBase, 0, 'card clearing starts at 0');
    const groupSum = data.liquidity.groups.reduce((s, g) => s + g.totalBase, 0);
    assert.equal(groupSum, data.liquidity.grandTotalBase, 'groups must partition the grand total');
    const box = (code: string) => data.liquidity.boxes.find((b) => b.code === code)!;
    assert.equal(box('CB-MAIN').totalBase, 480000);
    assert.equal(box('CB-FD').totalBase, 18000);
    assert.equal(box('CB-FB').totalBase, 5000);
    assert.equal(box('CB-TOURS').totalBase, 0);
    const boxSum = data.liquidity.boxes.reduce((s, b) => s + b.totalBase, 0);
    assert.equal(boxSum, data.liquidity.grandTotalBase, 'boxes must partition the same total');
    // Same source as the Cash page: the drift grand total must agree.
    const drift = await api('/api/accounting/cash-drift', { token: admin });
    assert.equal(drift.status, 200);
    assert.equal((drift.json as { grandContainerTotalBase: number }).grandContainerTotalBase, data.liquidity.grandTotalBase);
    // Fresh seed: exactly ONE financial task — the seed's sample
    // pending payment approval APR-2026-0001 (2,000 EGP deposit on
    // BK-2026-0001, requested by reception). No shifts, no settlements.
    assert.deepEqual(data.tasks.counts, { approvals: 1, shifts: 0, settlements: 0, total: 1 });
    assert.equal(data.tasks.items.length, 1);
    assert.equal(data.tasks.items[0].kind, 'APPROVAL');
    assert.equal(data.tasks.items[0].ref, 'APR-2026-0001');
    assert.equal(data.tasks.items[0].route, 'approvals');
    assert.equal(data.tasks.items[0].amount, 2000);
  } finally {
    await close();
  }
});

test('tasks: all three kinds appear oldest-first, each linking to its own page', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    await plantThreeTasks(api);
    const data = await ownerTasks(api, admin);
    // Seed approval (APR-2026-0001) + the planted expense approval.
    assert.deepEqual(data.tasks.counts, { approvals: 2, shifts: 1, settlements: 1, total: 4 });
    assert.equal(data.tasks.items.length, 4);
    const [first, second, third, fourth] = data.tasks.items;
    // Oldest first: settlement (5 days) → shift (2 days) → approvals (today).
    assert.equal(first.kind, 'CHANNEL_SETTLEMENT');
    assert.equal(first.route, 'channels');
    assert.equal(first.ageDays, 5);
    assert.equal(first.amount, 10000);
    assert.ok(first.ref.includes('2026-11'), `settlement ref names its period: ${first.ref}`);
    assert.equal(second.kind, 'SHIFT_VARIANCE');
    assert.equal(second.route, 'shifts');
    assert.equal(second.ref, 'SH-TEST-001');
    assert.equal(second.ageDays, 2);
    assert.equal(second.amount, -500, 'shortage keeps its sign');
    assert.equal(third.kind, 'APPROVAL');
    assert.equal(third.route, 'approvals');
    assert.equal(third.ageDays, 0);
    assert.equal(fourth.kind, 'APPROVAL');
    assert.equal(fourth.route, 'approvals');
    assert.equal(fourth.ageDays, 0);
    const approvalRefs = [third.ref, fourth.ref].sort();
    assert.ok(approvalRefs.includes('APR-2026-0001'), 'seed approval listed');
    assert.ok(approvalRefs.some((r) => r !== 'APR-2026-0001'), 'planted expense approval listed');
    const planted = data.tasks.items.find((t) => t.kind === 'APPROVAL' && t.ref !== 'APR-2026-0001')!;
    assert.equal(planted.amount, 200);
  } finally {
    await close();
  }
});

test('tasks auto-close when their origin resolves — no manual close exists', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const { approvalId, shiftId, settlementId } = await plantThreeTasks(api);
    const today = new Date().toISOString().slice(0, 10);

    // Approval: decided through the real approvals flow.
    const dec = await api(`/api/approvals/${approvalId}/decide`, {
      method: 'POST',
      token: admin,
      body: { decision: 'APPROVED', reason: 'اختبار — اعتماد مصروف' }
    });
    assert.equal(dec.status, 200, `decide failed: ${JSON.stringify(dec.json)}`);

    // Shift: received through the real receive flow (variance reason
    // is mandatory when the variance is non-zero).
    const recv = await api(`/api/shifts/${shiftId}/receive`, {
      method: 'POST',
      token: admin,
      body: { varianceReason: 'فرق جرد موثق — اختبار المهام المالية' }
    });
    assert.equal(recv.status, 200, `receive failed: ${JSON.stringify(recv.json)}`);

    // Settlement: paid in full through the real payout flow.
    const pay = await api(`/api/channels/settlements/${settlementId}/payouts`, {
      method: 'POST',
      token: admin,
      body: {
        amount: 10000,
        currency: 'EGP',
        reference: 'TEST-PAYOUT-1',
        receivedDate: today,
        containerId: containerIdByKind('BANK')
      }
    });
    assert.equal(pay.status, 201, `payout failed: ${JSON.stringify(pay.json)}`);
    assert.equal((pay.json as { settlementStatus: string }).settlementStatus, 'SETTLED');

    const data = await ownerTasks(api, admin);
    // The seed approval APR-2026-0001 is still pending — it was never
    // resolved, so it must still be listed. Everything planted here
    // closed when its origin resolved.
    assert.deepEqual(data.tasks.counts, { approvals: 1, shifts: 0, settlements: 0, total: 1 });
    assert.equal(data.tasks.items.length, 1);
    assert.equal(data.tasks.items[0].ref, 'APR-2026-0001');

    // Resolving the seed approval too empties the list completely.
    const seedApproval = getDb()
      .prepare("SELECT id FROM approval_requests WHERE request_number = 'APR-2026-0001'")
      .get() as { id: number };
    const decSeed = await api(`/api/approvals/${seedApproval.id}/decide`, {
      method: 'POST',
      token: admin,
      body: { decision: 'APPROVED', reason: 'اختبار — اعتماد العربون' }
    });
    assert.equal(decSeed.status, 200, `seed decide failed: ${JSON.stringify(decSeed.json)}`);
    const empty = await ownerTasks(api, admin);
    assert.deepEqual(empty.tasks.counts, { approvals: 0, shifts: 0, settlements: 0, total: 0 });
    assert.deepEqual(empty.tasks.items, []);
  } finally {
    await close();
  }
});

test('FX: foreign cash converts at the stored rate; groups and boxes still sum to the grand total', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const before = await ownerTasks(api, admin);
    const cashBefore = before.liquidity.groups.find((g) => g.key === 'cash')!.totalBase;
    const mainBefore = before.liquidity.boxes.find((b) => b.code === 'CB-MAIN')!.totalBase;
    const db = getDb();
    db.prepare(
      `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at)
       VALUES (?, 'USD', 'EGP', 48, 'test-seed', datetime('now'))`
    ).run(pid());
    // 100 USD cash physically in the main box.
    db.prepare(
      `UPDATE cash_box_containers SET balance = 100
       WHERE container_id = (SELECT id FROM cash_containers WHERE code = 'CNT-USD-CASH')
         AND cash_box_id = (SELECT id FROM cash_boxes WHERE code = 'CB-MAIN')`
    ).run();
    db.prepare(`UPDATE cash_containers SET current_balance = 100 WHERE code = 'CNT-USD-CASH'`).run();

    const after = await ownerTasks(api, admin);
    const cashAfter = after.liquidity.groups.find((g) => g.key === 'cash')!.totalBase;
    assert.equal(cashAfter, cashBefore + 4800, 'USD 100 × 48 joins the cash group');
    assert.equal(after.liquidity.grandTotalBase, before.liquidity.grandTotalBase + 4800);
    const groupSum = after.liquidity.groups.reduce((s, g) => s + g.totalBase, 0);
    assert.equal(groupSum, after.liquidity.grandTotalBase);
    const boxSum = after.liquidity.boxes.reduce((s, b) => s + b.totalBase, 0);
    assert.equal(boxSum, after.liquidity.grandTotalBase);
    assert.equal(after.liquidity.boxes.find((b) => b.code === 'CB-MAIN')!.totalBase, mainBefore + 4800);
    // EUR stays unconverted (seed EUR cash, balance 0, no EUR rate);
    // USD is converted now, so it must NOT appear here.
    assert.deepEqual(after.liquidity.fxUnconvertedCurrencies, ['EUR']);
  } finally {
    await close();
  }
});
