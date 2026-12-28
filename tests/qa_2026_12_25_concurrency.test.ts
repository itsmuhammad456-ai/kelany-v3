import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * QA 2026-12-25 — «الاختبار التعجيزي: تزامن قلب المال» (local SQLite,
 * seed/test data only, fresh DB per scenario, deleted after).
 * Real parallel HTTP against the test server. Invariants: exactly one
 * winner where the operation is exclusive, money counted once, no
 * negative portion/stock, pending never collected, GL balanced, and
 * every refusal is a specific Arabic 409 — never a silent 500.
 */

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-qa25-conc-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as { port: number };
  const close = async () => {
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + s)) { try { fs.unlinkSync(dbPath + s); } catch { /* ignore */ } }
    }
  };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close };
}

function makeApi(baseUrl: string) {
  return async (urlPath: string, options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { ...(options.headers || {}) };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(options.body); }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, any> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json };
  };
}
type Api = ReturnType<typeof makeApi>;
type Res = { status: number; json: Record<string, any> };
const ARABIC = /[\u0600-\u06FF]/;

async function loginAs(api: Api, username: string, withShift = true): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open
  // shift; withShift=false for tests that open/race shifts themselves.
  if (username === 'reception' && withShift) await api('/api/shifts/open', { method: 'POST', token: String(res.json.token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}
const today = () => new Date().toISOString().slice(0, 10);
function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function roomId(num: string): number {
  return Number((getDb().prepare('SELECT id FROM rooms WHERE room_number = ?').get(num) as { id: number }).id);
}
function portion(containerCode: string, boxCode: string): number {
  const row = getDb().prepare(
    `SELECT cbc.balance AS b FROM cash_box_containers cbc
     JOIN cash_containers cc ON cc.id = cbc.container_id
     JOIN cash_boxes cb ON cb.id = cbc.cash_box_id
     WHERE cc.code = ? AND cb.code = ?`).get(containerCode, boxCode) as { b: number } | undefined;
  return Number(row?.b ?? 0);
}
function assertGlBalanced() {
  const row = getDb().prepare(
    `SELECT COUNT(*) AS n FROM (
       SELECT je.id FROM journal_entries je JOIN journal_lines jl ON jl.journal_entry_id = je.id
       WHERE je.status = 'POSTED' GROUP BY je.id HAVING ABS(SUM(jl.debit) - SUM(jl.credit)) > 0.01)`).get() as { n: number };
  assert.equal(Number(row.n), 0, 'every POSTED journal balances');
  const neg = getDb().prepare('SELECT COUNT(*) AS n FROM cash_box_containers WHERE balance < -0.001').get() as { n: number };
  assert.equal(Number(neg.n), 0, 'no negative container portion');
}
async function blast(name: string, jobs: Array<() => Promise<Res>>): Promise<Res[]> {
  const t0 = performance.now();
  const results = await Promise.all(jobs.map((j) => j()));
  const codes: Record<string, number> = {};
  for (const r of results) codes[String(r.status)] = (codes[String(r.status)] || 0) + 1;
  console.log(`QA25_CONC ${JSON.stringify({ scenario: name, requests: results.length, codes, ms: Math.round(performance.now() - t0) })}`);
  assert.equal(results.filter((r) => r.status >= 500).length, 0,
    `${name}: no 500s, sample=${JSON.stringify(results.find((r) => r.status >= 500)?.json)}`);
  for (const r of results.filter((x) => x.status >= 400)) {
    assert.match(String(r.json.message || r.json.error?.message || ''), ARABIC, `${name}: refusal must be Arabic: ${JSON.stringify(r.json)}`);
  }
  return results;
}
async function checkedIn(api: Api, rec: string, room = '102') {
  const t = today();
  const bk = await api('/api/reservations/bookings', {
    method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa25-bk-${room}-${Math.random()}` },
    body: { primaryGuestId: 1, stays: [{ roomId: roomId(room), checkInDate: t, checkOutDate: addDays(t, 2), adults: 1, guestIds: [1] }] }
  });
  assert.equal(bk.status, 201, JSON.stringify(bk.json));
  const bookingId = Number(bk.json.bookingId);
  const stayId = Number((bk.json.stays as Array<{ id: number }>)[0].id);
  const ci = await api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: rec, body: {} });
  assert.equal(ci.status, 200, JSON.stringify(ci.json));
  return { bookingId, stayId };
}
async function cashIds(api: Api, mgr: string) {
  const cont = await api('/api/cash/containers', { token: mgr });
  const containers = cont.json.containers as Array<{ id: number; code: string; currency: string }>;
  const boxes = (await api('/api/cash/boxes', { token: mgr })).json.boxes as Array<{ id: number; code: string }>;
  return {
    containerId: Number(containers.find((c) => c.code === 'CNT-CB-FB')?.id),
    fdBoxId: Number(boxes.find((b) => b.code === 'CB-FD')?.id),
    mainBoxId: Number(boxes.find((b) => b.code === 'CB-MAIN')?.id),
    containers
  };
}

test('C1. 120 concurrent bookings same room/dates (distinct keys) + 60 no-key: exactly one winner each', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const ci = addDays(today(), 30), co = addDays(today(), 32);
    const r1 = await blast('C1a 120x booking 102 distinct keys', Array.from({ length: 120 }, (_, i) => () =>
      api('/api/reservations/bookings', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa25-c1-${i}` },
        body: { primaryGuestId: 1, notes: 'QA25 test', stays: [{ roomId: roomId('102'), checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] }] }
      })));
    assert.equal(r1.filter((r) => r.status === 201).length, 1, 'one booking wins');
    assert.equal(r1.filter((r) => r.status === 409).length, 119);
    const r2 = await blast('C1b 60x booking 104 NO key', Array.from({ length: 60 }, () => () =>
      api('/api/reservations/bookings', {
        method: 'POST', token: rec,
        body: { primaryGuestId: 1, notes: 'QA25 test no-key', stays: [{ roomId: roomId('104'), checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] }] }
      })));
    assert.equal(r2.filter((r) => r.status === 201).length, 1, 'overlap guard holds without a key too');
    const active = getDb().prepare(
      `SELECT COUNT(*) AS n FROM stays WHERE check_in_date = ? AND status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')`).get(ci) as { n: number };
    assert.equal(Number(active.n), 2, 'exactly two active stays (one per room)');
    assertGlBalanced();
  } finally { await close(); }
});

test('C2. Full due collected twice concurrently + container transfer storm over the portion', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const admin = await loginAs(api, 'admin');
    const { containerId, fdBoxId, mainBoxId, containers } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn(api, rec); // 2 nights x 1800 = 3600 due
    const fdBefore = portion('CNT-CB-FB', 'CB-FD');

    // Two receptionists collect the FULL due at the same moment
    // (distinct keys = two real cash receipts). System design: the
    // excess over the folio becomes guest credit exactly once — the
    // money is never lost, never counted twice, due never negative.
    const pays = await blast('C2a 2x full-due payment 3600 concurrent', [0, 1].map((i) => () =>
      api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa25-c2-pay-${i}` },
        body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 3600, notes: 'QA25 full due' }
      })));
    assert.equal(pays.filter((r) => r.status === 201).length, 2);
    let fin = (await api(`/api/reservations/bookings/${bookingId}`, { token: rec })).json.financials;
    assert.equal(fin.netCollected, 0, 'pending is never collected');
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdBefore, 'pending never moves the drawer');
    const approvals = pays.map((r) => Number(r.json.approvalRequestId));
    const dec = await blast('C2b approve both concurrently (mgr+admin)', [
      () => api(`/api/approvals/${approvals[0]}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'QA25' } }),
      () => api(`/api/approvals/${approvals[1]}/decide`, { method: 'POST', token: admin, body: { decision: 'APPROVED', reason: 'QA25' } })
    ]);
    assert.equal(dec.filter((r) => r.status === 200).length, 2);
    fin = (await api(`/api/reservations/bookings/${bookingId}`, { token: rec })).json.financials;
    assert.equal(fin.netCollected, 7200, 'both receipts counted exactly once');
    assert.equal(fin.balanceDue, 0, 'due never negative');
    assert.equal(fin.overpayment, 3600, 'excess is explicit overpayment');
    const credit = await api('/api/guests/1/credit', { token: mgr });
    assert.equal(Number(credit.json.balance.balance), 3600, 'excess became guest credit once');
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdBefore + 7200);

    // Transfer storm: portion in FD is fdBefore+7200; 5 x 10000
    // concurrent container transfers out of that portion — only as
    // many as the portion covers may succeed, never negative.
    const dest = containers.find((c) => c.currency === 'EGP' && c.id !== containerId);
    assert.ok(dest, 'second EGP container in seed');
    const portionNow = portion('CNT-CB-FB', 'CB-FD');
    const amt = 10000;
    const expectedWins = Math.floor(portionNow / amt);
    const destBefore = Number((getDb().prepare(
      'SELECT COALESCE(balance,0) AS b FROM cash_box_containers WHERE container_id = ? AND cash_box_id = ?')
      .get(dest.id, mainBoxId) as { b: number } | undefined)?.b ?? 0);
    const trs = await blast('C2c 5x container transfer 10000 concurrent', Array.from({ length: 5 }, (_, i) => () =>
      api('/api/cash/containers/transfer', {
        method: 'POST', token: mgr, headers: { 'Idempotency-Key': `qa25-c2-tr-${i}` },
        body: { fromContainerId: containerId, toContainerId: dest.id, amount: amt, fromCashBoxId: fdBoxId, toCashBoxId: mainBoxId, notes: 'QA25 transfer' }
      })));
    assert.equal(trs.filter((r) => r.status === 200).length, expectedWins, `portion ${portionNow} covers ${expectedWins} transfers`);
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), portionNow - expectedWins * amt);
    const destAfter = Number((getDb().prepare(
      'SELECT COALESCE(balance,0) AS b FROM cash_box_containers WHERE container_id = ? AND cash_box_id = ?')
      .get(dest.id, mainBoxId) as { b: number }).b);
    assert.equal(destAfter, destBefore + expectedWins * amt, 'destination credited exactly the wins');
    assertGlBalanced();
  } finally { await close(); }
});

test('C3. Double approval by two managers, approve-vs-reject, two-level refund race: one decision, one journal', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const admin = await loginAs(api, 'admin');
    const acc = await loginAs(api, 'acc_manager');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn(api, rec);
    const fdBefore = portion('CNT-CB-FB', 'CB-FD');
    const mkPay = async (key: string, amount: number, direction?: string) => {
      const r = await api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': key },
        body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount, direction, notes: 'QA25 approval race' }
      });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return Number(r.json.approvalRequestId);
    };

    // 40 concurrent approvals of ONE request, split over two managers.
    const a1 = await mkPay('qa25-c3-p1', 1000);
    const jobs: Array<() => Promise<Res>> = [];
    for (let i = 0; i < 20; i++) {
      jobs.push(() => api(`/api/approvals/${a1}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'QA25' } }));
      jobs.push(() => api(`/api/approvals/${a1}/decide`, { method: 'POST', token: admin, body: { decision: 'APPROVED', reason: 'QA25' } }));
    }
    const d1 = await blast('C3a 40x approve same request (2 managers)', jobs);
    assert.equal(d1.filter((r) => r.status === 200).length, 1, 'exactly one approval executes');
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdBefore + 1000, 'money moved once');
    const je1 = getDb().prepare(
      `SELECT COUNT(*) AS n FROM journal_entries WHERE source_module = 'PAYMENTS'
       AND source_id = (SELECT entity_id FROM approval_requests WHERE id = ?)`).get(a1) as { n: number };
    assert.equal(Number(je1.n), 1, 'one journal for the payment');

    // Approve vs reject, 25 each.
    const a2 = await mkPay('qa25-c3-p2', 500);
    const jobs2: Array<() => Promise<Res>> = [];
    for (let i = 0; i < 25; i++) {
      jobs2.push(() => api(`/api/approvals/${a2}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'QA25' } }));
      jobs2.push(() => api(`/api/approvals/${a2}/decide`, { method: 'POST', token: admin, body: { decision: 'REJECTED', reason: 'QA25 reject' } }));
    }
    const d2 = await blast('C3b 25x approve vs 25x reject', jobs2);
    assert.equal(d2.filter((r) => r.status === 200).length, 1, 'exactly one decision wins');
    const req2 = getDb().prepare('SELECT status FROM approval_requests WHERE id = ?').get(a2) as { status: string };
    const fin = (await api(`/api/reservations/bookings/${bookingId}`, { token: rec })).json.financials;
    assert.equal(fin.netCollected, req2.status === 'APPROVED' ? 1500 : 1000, 'money consistent with the winning decision');

    // Two-level REFUND: level-1 storm, then level-2 storm.
    const a3 = await mkPay('qa25-c3-ref', 300, 'REFUND');
    const l1 = await blast('C3c 20x level-1 approve refund', Array.from({ length: 20 }, () => () =>
      api(`/api/approvals/${a3}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'QA25 L1' } })));
    assert.equal(l1.filter((r) => r.status === 200).length, 1, 'level 1 advances exactly once');
    const mgrL2 = await api(`/api/approvals/${a3}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'QA25 mgr tries L2' } });
    assert.equal(mgrL2.status, 403, `hotel manager must not also sign level 2: ${JSON.stringify(mgrL2.json)}`);
    const midReq = getDb().prepare('SELECT status, current_level FROM approval_requests WHERE id = ?').get(a3) as { status: string; current_level: number };
    assert.equal(midReq.status, 'PENDING_APPROVAL');
    assert.equal(Number(midReq.current_level), 2);
    const fdMid = portion('CNT-CB-FB', 'CB-FD');
    const l2 = await blast('C3d 20x level-2 approve refund', Array.from({ length: 20 }, () => () =>
      api(`/api/approvals/${a3}/decide`, { method: 'POST', token: acc, body: { decision: 'APPROVED', reason: 'QA25 L2' } })));
    assert.equal(l2.filter((r) => r.status === 200).length, 1, 'level 2 executes exactly once');
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdMid - 300, 'refund cash left once');
    const decisions = getDb().prepare(
      `SELECT COUNT(*) AS n FROM approval_decisions WHERE approval_request_id = ? AND decision = 'APPROVED'`).get(a3) as { n: number };
    assert.equal(Number(decisions.n), 2, 'exactly two approval decisions recorded (L1+L2)');
    assertGlBalanced();
  } finally { await close(); }
});

test('C4. Buffet: pay same order x20, refund x20, card pay x20, last stock piece x20', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const fb = await loginAs(api, 'buffet');
    const mgr = await loginAs(api, 'manager');
    const { containerId } = await cashIds(api, mgr);
    const { bookingId, stayId } = await checkedIn(api, rec);
    const mkOrder = async (key: string) => {
      const o = await api('/api/fb/orders', {
        method: 'POST', token: fb, headers: { 'Idempotency-Key': key },
        body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
      });
      assert.equal(o.status, 201, JSON.stringify(o.json));
      return Number(o.json.orderId); // 290
    };

    // Pay the same 290 order in full, 20 concurrent distinct keys.
    const order1 = await mkOrder('qa25-c4-o1');
    const pays = await blast('C4a 20x pay same fb order 290', Array.from({ length: 20 }, (_, i) => () =>
      api(`/api/fb/orders/${order1}/pay`, {
        method: 'POST', token: fb, headers: { 'Idempotency-Key': `qa25-c4-pay-${i}` },
        body: { amount: 290, containerId, paymentMethod: 'CASH' }
      })));
    assert.equal(pays.filter((r) => r.status === 201).length, 1, 'exactly one payment for the order');
    assert.equal(pays.filter((r) => r.status === 409).length, 19);
    const payRows = getDb().prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS t FROM payments WHERE pos_order_id = ? AND direction = 'INBOUND'`).get(order1) as { n: number; t: number };
    assert.equal(Number(payRows.n), 1); assert.equal(Number(payRows.t), 290);
    const appr = getDb().prepare('SELECT approval_request_id FROM payments WHERE pos_order_id = ?').get(order1) as { approval_request_id: number };
    const dec = await api(`/api/approvals/${appr.approval_request_id}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'QA25' } });
    assert.equal(dec.status, 200, JSON.stringify(dec.json));

    // Refund the full collected 290, 20 concurrent distinct keys.
    const refs = await blast('C4b 20x refund same fb order 290', Array.from({ length: 20 }, (_, i) => () =>
      api(`/api/fb/orders/${order1}/refund`, {
        method: 'POST', token: fb, headers: { 'Idempotency-Key': `qa25-c4-ref-${i}` },
        body: { amount: 290, reason: 'QA25 refund race', containerId, paymentMethod: 'CASH' }
      })));
    assert.equal(refs.filter((r) => r.status === 201).length, 1, 'exactly one refund recorded');
    const refRows = getDb().prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS t FROM payments WHERE pos_order_id = ? AND direction = 'REFUND'`).get(order1) as { n: number; t: number };
    assert.equal(Number(refRows.n), 1); assert.equal(Number(refRows.t), 290);

    // Card pay: second order, pay whole card 290 x20 concurrent.
    const order2 = await mkOrder('qa25-c4-o2');
    const cardPays = await blast('C4c 20x card pay 290', Array.from({ length: 20 }, (_, i) => () =>
      api(`/api/fb/cards/${bookingId}/pay`, {
        method: 'POST', token: fb, headers: { 'Idempotency-Key': `qa25-c4-card-${i}` },
        body: { amount: 290, containerId, paymentMethod: 'CASH' }
      })));
    assert.equal(cardPays.filter((r) => r.status === 201).length, 1, 'card collected exactly once');
    const cardRows = getDb().prepare(
      `SELECT COALESCE(SUM(amount),0) AS t FROM payments WHERE pos_order_id = ? AND direction = 'INBOUND'`).get(order2) as { t: number };
    assert.equal(Number(cardRows.t), 290);

    // Last piece: chicken left = exactly one dish (0.25kg) across FB
    // warehouses (marked test data), 20 concurrent orders.
    const db = getDb();
    const chick = db.prepare(
      `SELECT sb.id FROM stock_balances sb JOIN inventory_items ii ON ii.id = sb.item_id
       JOIN warehouses w ON w.id = sb.warehouse_id
       WHERE ii.sku = 'FOOD-CHICK' AND w.department = 'FB' ORDER BY sb.id`).all() as Array<{ id: number }>;
    assert.ok(chick.length >= 1);
    chick.forEach((r, i) => db.prepare('UPDATE stock_balances SET quantity = ? WHERE id = ?').run(i === 0 ? 0.25 : 0, r.id));
    const orders = await blast('C4d 20x order for last chicken piece', Array.from({ length: 20 }, (_, i) => () =>
      api('/api/fb/orders', {
        method: 'POST', token: fb, headers: { 'Idempotency-Key': `qa25-c4-last-${i}` },
        body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
      })));
    assert.equal(orders.filter((r) => r.status === 201).length, 1, 'only one order gets the last piece');
    assert.equal(orders.filter((r) => r.status === 409).length, 19);
    const stock = db.prepare(
      `SELECT COALESCE(SUM(sb.quantity),0) AS q, MIN(sb.quantity) AS mn FROM stock_balances sb
       JOIN inventory_items ii ON ii.id = sb.item_id WHERE ii.sku = 'FOOD-CHICK'`).get() as { q: number; mn: number };
    assert.equal(Number(stock.q), 0, 'stock exactly consumed');
    assert.ok(Number(stock.mn) >= 0, 'stock never negative');
    assertGlBalanced();
  } finally { await close(); }
});

test('C5. Resend/idempotency: same key x30, booking same key x30, identical NO-key payment resend', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn(api, rec);

    const pays = await blast('C5a 30x payment SAME key', Array.from({ length: 30 }, () => () =>
      api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa25-c5-same' },
        body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 700, notes: 'QA25 resend' }
      })));
    assert.equal(new Set(pays.map((r) => Number(r.json.paymentId))).size, 1, 'one payment id across replays');
    assert.equal(Number((getDb().prepare('SELECT COUNT(*) AS n FROM payments WHERE booking_id = ?').get(bookingId) as { n: number }).n), 1);

    const ci = addDays(today(), 40), co = addDays(today(), 42);
    const bks = await blast('C5b 30x booking SAME key', Array.from({ length: 30 }, () => () =>
      api('/api/reservations/bookings', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa25-c5-bk' },
        body: { primaryGuestId: 1, notes: 'QA25 resend booking', stays: [{ roomId: roomId('103'), checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] }] }
      })));
    assert.equal(new Set(bks.map((r) => Number(r.json.bookingId))).size, 1, 'one booking across replays');

    // NO key: identical payment re-sent (drop mid-transaction, client
    // never learned the result). The duplicate guard must refuse the
    // identical resend inside the window with a specific Arabic 409 —
    // money must not duplicate. A genuinely different payment works.
    const body = { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 400, notes: 'QA25 no-key resend' };
    const first = await api('/api/payments', { method: 'POST', token: rec, body });
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const resends = await blast('C5c 10x identical NO-key resend', Array.from({ length: 10 }, () => () =>
      api('/api/payments', { method: 'POST', token: rec, body })));
    assert.equal(resends.filter((r) => r.status === 201).length, 0, 'identical no-key resend never duplicates money');
    assert.ok(resends.every((r) => r.status === 409 && r.json.error === 'DUPLICATE_SUSPECTED'),
      `resend refusal is the duplicate guard: ${JSON.stringify(resends[0].json)}`);
    const rows400 = getDb().prepare(
      'SELECT COUNT(*) AS n FROM payments WHERE booking_id = ? AND amount = 400').get(bookingId) as { n: number };
    assert.equal(Number(rows400.n), 1, 'exactly one 400 payment exists');
    const different = await api('/api/payments', {
      method: 'POST', token: rec, body: { ...body, notes: 'QA25 second real installment' }
    });
    assert.equal(different.status, 201, 'a genuinely different payment is not blocked');
    assertGlBalanced();
  } finally { await close(); }
});

test('C6. Shift handover storm + payments, and night close storm + payments', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception', false);
    const mgr = await loginAs(api, 'manager');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn(api, mgr) /* reception opens his shift below */;
    const fdBefore = portion('CNT-CB-FB', 'CB-FD');

    const open = await api('/api/shifts/open', { method: 'POST', token: rec, body: { shiftName: 'MORNING', openingCashCounted: fdBefore } });
    assert.equal(open.status, 201, JSON.stringify(open.json));
    const shiftId = Number(open.json.shift.id);
    const preview = await api(`/api/shifts/${shiftId}/handover-preview`, { token: rec });
    assert.equal(preview.status, 200, JSON.stringify(preview.json));
    const counts = (preview.json.containers as Array<{ containerId: number; expected: number }>)
      .map((c) => ({ containerId: c.containerId, counted: c.expected }));
    const fdUser = getDb().prepare("SELECT id FROM users WHERE username = 'fd_manager'").get() as { id: number };

    // 10 handovers race 20 pending payments (pending moves no money,
    // so the frozen counts stay honest either way).
    const jobs: Array<() => Promise<Res>> = [];
    for (let i = 0; i < 10; i++) {
      jobs.push(() => api(`/api/shifts/${shiftId}/full-handover`, {
        method: 'POST', token: rec,
        body: { counts, outgoingPassword: 'Kelany@2026', incomingUserId: fdUser.id, incomingPassword: 'Kelany@2026', notes: 'QA25 handover race' }
      }));
      jobs.push(() => api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa25-c6-pay-${i}` },
        body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 100, notes: 'QA25 handover race pay' }
      }));
      jobs.push(() => api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa25-c6-payb-${i}` },
        body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 50, notes: 'QA25 handover race pay b' }
      }));
    }
    const mixed = await blast('C6a 10x handover vs 20x payment', jobs);
    const handovers = mixed.filter((_, i) => i % 3 === 0);
    assert.equal(handovers.filter((r) => r.status === 201).length, 1, 'exactly one handover snapshot');
    const hoRows = getDb().prepare('SELECT COUNT(*) AS n FROM shift_handover_snapshots WHERE shift_id = ?').get(shiftId) as { n: number };
    assert.equal(Number(hoRows.n), 1);
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdBefore, 'handover + pending payments move no money');

    const shiftClose = await api(`/api/shifts/${shiftId}/close`, { method: 'POST', token: rec, body: { countedCash: fdBefore } });
    assert.equal(shiftClose.status, 200, JSON.stringify(shiftClose.json));
    // Night close storm vs payment creation: exactly one close; a
    // payment either lands before the close (pending, frozen in the
    // snapshot) or is refused Arabic — never silently after.
    const review = await api('/api/night-audit/review', { token: mgr });
    assert.equal(review.status, 200, JSON.stringify(review.json));
    const date = String(review.json.review.date);
    const jobs2: Array<() => Promise<Res>> = [];
    for (let i = 0; i < 10; i++) {
      jobs2.push(() => api('/api/night-audit/close', {
        method: 'POST', token: mgr, headers: { 'Idempotency-Key': `qa25-c6-close-${i}` },
        body: { date, confirmations: { cashCounted: true, arrivalsReviewed: true, duesReviewed: true }, overrideReason: 'QA25 close race override' }
      }));
      jobs2.push(() => api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa25-c6-nightpay-${i}` },
        body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 10, notes: 'QA25 night race pay' }
      }));
    }
    // Open shift is a hard block for night close: close the shift first
    // would change the scenario; instead assert the storm outcome is
    // consistent: either all closes blocked by the open shift (409
    // Arabic) and payments land, or one close wins. Close shift now
    // via receive path is complex — use the documented hard block.
    const storm = await blast('C6b 10x night close vs 10x payment', jobs2);
    const closes = storm.filter((_, i) => i % 2 === 0);
    const nightPays = storm.filter((_, i) => i % 2 === 1);
    const closeWins = closes.filter((r) => r.status === 200).length;
    assert.equal(closeWins, 1, 'exactly one night close wins');
    const auditRows = getDb().prepare(
      "SELECT COUNT(*) AS n FROM night_audits WHERE audit_date = ? AND status = 'CLOSED'").get(date) as { n: number };
    assert.equal(Number(auditRows.n), closeWins, 'closed rows match winning closes');
    if (closeWins === 1) {
      // Any payment that succeeded must predate the close snapshot:
      // the snapshot pending count covers every pending payment.
      const snap = getDb().prepare('SELECT snapshot_json FROM night_audits WHERE audit_date = ?').get(date) as { snapshot_json: string };
      const pendingInSnap = Number(JSON.parse(snap.snapshot_json).pending?.approvalsCount ?? -1);
      const pendingNow = Number((getDb().prepare(
        "SELECT COUNT(*) AS n FROM approval_requests WHERE status = 'PENDING_APPROVAL'").get() as { n: number }).n);
      assert.ok(pendingInSnap >= 0 && pendingNow <= pendingInSnap + nightPays.filter((r) => r.status !== 201).length,
        'no payment slipped in after the close snapshot');
    }
    const afterClose = await api('/api/payments', {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa25-c6-after-close' },
      body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 10, notes: 'QA25 after close' }
    });
    assert.equal(afterClose.status, 409, `payment into a closed day must refuse: ${JSON.stringify(afterClose.json)}`);
    assert.match(String(afterClose.json.message || ''), ARABIC);
    assertGlBalanced();
    console.log(`QA25_CONC_DETAIL ${JSON.stringify({ scenario: 'C6 night', closeWins, nightPaysOk: nightPays.filter((r) => r.status === 201).length })}`);
  } finally { await close(); }
});
