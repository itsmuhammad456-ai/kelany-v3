import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * QA 2026-12-23 track A — one full sequential hotel day across the
 * three front-desk shifts, local SQLite + seed (test data only).
 *
 * MORNING (reception): open shift -> booking room 102 (STD 1,800 x2)
 *   -> check-in -> buffet on guest (290) -> partial cash 1,000 pending
 *   -> manager approval -> custody handover -> close + envelope receive.
 * EVENING (fd_manager): open -> extend 1 night -> move 102 -> 104
 *   (DLX 2,600, all 3 nights repriced by current rule) -> checkout with
 *   remaining due refused for reception, manager override -> close/receive.
 * NIGHT (reception): open -> verify rooms/HK/folio/cash/GL -> close/receive.
 *
 * Every step is timed; timings are printed as QA_A_TIMING JSON lines.
 */

let bootN = 0;
const timings: Array<{ step: string; ms: number }> = [];

async function timed<T>(step: string, fn: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  const out = await fn();
  const ms = Math.round((performance.now() - t0) * 10) / 10;
  timings.push({ step, ms });
  console.log(`QA_A_TIMING ${JSON.stringify({ step, ms })}`);
  return out;
}

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-qa-a-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  {
    // Keep seed sample money out of today's shift envelopes.
    const db = getDb();
    db.prepare(`UPDATE payments SET created_at = datetime('now', '-2 hours')`).run();
    db.prepare(`UPDATE cash_container_transactions SET created_at = datetime('now', '-2 hours')`).run();
    db.prepare(`UPDATE journal_entries SET created_at = datetime('now', '-2 hours')`).run();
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
        try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ }
      }
    }
  };
  return { baseUrl, close };
}

function makeApi(baseUrl: string) {
  return async (urlPath: string, options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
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

async function loginAs(api: Api, username: string, withShift = true): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open
  // shift; withShift=false for tests that open/race shifts themselves.
  if (username === 'reception' && withShift) await api('/api/shifts/open', { method: 'POST', token: String(res.json.token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function roomByNumber(num: string) {
  const row = getDb().prepare('SELECT id, room_number, status, hk_status FROM rooms WHERE room_number = ?').get(num) as
    { id: number; room_number: string; status: string; hk_status: string } | undefined;
  assert.ok(row, `seed room ${num} missing`);
  return row;
}

function portion(containerCode: string, boxCode: string): number {
  const row = getDb().prepare(
    `SELECT cbc.balance AS b FROM cash_box_containers cbc
     JOIN cash_containers cc ON cc.id = cbc.container_id
     JOIN cash_boxes cb ON cb.id = cbc.cash_box_id
     WHERE cc.code = ? AND cb.code = ?`
  ).get(containerCode, boxCode) as { b: number } | undefined;
  return Number(row?.b ?? 0);
}

async function financials(api: Api, token: string, bookingId: number) {
  const res = await api(`/api/reservations/bookings/${bookingId}`, { token });
  assert.equal(res.status, 200, `booking fetch failed: ${JSON.stringify(res.json)}`);
  return res.json.financials as {
    totalAmount: number; netCollected: number; balanceDue: number;
    guestDue: number; pendingApprovalAmount: number; pendingCoveredDue: number;
  };
}

async function trialBalance(api: Api, token: string) {
  const res = await api('/api/accounting/trial-balance', { token });
  assert.equal(res.status, 200, `trial balance failed: ${JSON.stringify(res.json)}`);
  const t = res.json.totals as { total_debit: number; total_credit: number; is_balanced: boolean };
  return { debit: Number(t.total_debit), credit: Number(t.total_credit), balanced: Boolean(t.is_balanced) };
}

function assertAllJournalsBalanced() {
  const row = getDb().prepare(
    `SELECT COUNT(*) AS n FROM (
       SELECT je.id FROM journal_entries je
       JOIN journal_lines jl ON jl.journal_entry_id = je.id
       WHERE je.status = 'POSTED'
       GROUP BY je.id
       HAVING ABS(SUM(jl.debit) - SUM(jl.credit)) > 0.01
     )`
  ).get() as { n: number };
  assert.equal(Number(row.n), 0, 'every POSTED journal entry must balance (debit = credit)');
}

test('A1. Full sequential day: morning booking/check-in/buffet/pending->approved, evening extend/move/checkout-with-due, night verify; 3 shift envelopes', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await timed('login reception', () => loginAs(api, 'reception', false));
    const fdMgr = await loginAs(api, 'fd_manager');
    const mgr = await loginAs(api, 'manager');
    const buffet = await loginAs(api, 'buffet');
    const today = new Date().toISOString().slice(0, 10);
    const d2 = addDays(today, 2);
    const d3 = addDays(today, 3);

    const contRes = await api('/api/cash/containers', { token: mgr });
    const cashContainer = (contRes.json.containers as Array<{ id: number; code: string }>).find((c) => c.code === 'CNT-CB-FB');
    assert.ok(cashContainer, 'seed cash container CNT-CB-FB missing');
    const boxRes = await api('/api/cash/boxes', { token: mgr });
    const fdBoxId = Number((boxRes.json.boxes as Array<{ id: number; code: string }>).find((b) => b.code === 'CB-FD')?.id);
    assert.ok(fdBoxId > 0);

    // Baseline (seed): FD 18,000 / MAIN 100,000 / FB 5,000, GL balanced.
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), 18000);
    assert.equal(portion('CNT-CB-FB', 'CB-MAIN'), 100000);
    assert.equal(portion('CNT-CB-FB', 'CB-FB'), 5000);
    const tb0 = await trialBalance(api, mgr);
    assert.equal(tb0.balanced, true);
    assert.equal(tb0.debit, tb0.credit);
    console.log(`QA_A_STEP baseline ${JSON.stringify({ fd: 18000, main: 100000, fb: 5000, tbDebit: tb0.debit, tbCredit: tb0.credit })}`);

    // ---------- MORNING ----------
    const morning = await timed('morning shift open', async () => {
      const r = await api('/api/shifts/open', { method: 'POST', token: rec, body: { shiftName: 'MORNING', openingCashCounted: 18000 } });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return r.json.shift as { id: number; opening_cash_system: number };
    });
    assert.equal(morning.opening_cash_system, 18000);

    const avail = await timed('availability today..+3', async () => {
      const r = await api(`/api/reservations/availability?checkInDate=${today}&checkOutDate=${d3}`, { token: rec });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return r.json.rooms as Array<{ id: number; room_number: string; base_rate?: number }>;
    });
    const r102 = avail.find((r) => r.room_number === '102');
    const r104 = avail.find((r) => r.room_number === '104');
    assert.ok(r102 && r104, `rooms 102/104 must be available, got ${avail.map((r) => r.room_number).join(',')}`);
    assert.equal(Number(r102.base_rate), 1800);
    assert.equal(Number(r104.base_rate), 2600);

    const bk = await timed('booking create 102 x2 nights', async () => {
      const r = await api('/api/reservations/bookings', {
        method: 'POST', token: rec,
        body: { primaryGuestId: 1, paymentSchedule: 'PER_DAY', stays: [{ roomId: r102.id, checkInDate: today, checkOutDate: d2, adults: 1, guestIds: [1] }] }
      });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return r.json as { bookingId: number; stays: Array<{ id: number }> };
    });
    const bookingId = Number(bk.bookingId);
    const stayId = Number(bk.stays[0].id);
    let fin = await financials(api, rec, bookingId);
    assert.deepEqual(
      { total: fin.totalAmount, collected: fin.netCollected, due: fin.balanceDue, guestDue: fin.guestDue },
      { total: 3600, collected: 0, due: 3600, guestDue: 3600 }
    );
    console.log(`QA_A_STEP booking ${JSON.stringify({ bookingId, stayId, room: '102', nights: 2, rate: 1800, total: fin.totalAmount, due: fin.balanceDue })}`);

    await timed('check-in', async () => {
      const r = await api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: rec, body: {} });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.status, 'CHECKED_IN');
    });
    assert.equal(roomByNumber('102').status, 'OCCUPIED');
    fin = await financials(api, rec, bookingId);
    assert.equal(fin.totalAmount, 3600);
    assert.equal(fin.balanceDue, 3600);

    const fbOrder = await timed('buffet ROOM_CHARGE 290', async () => {
      const r = await api('/api/fb/orders', {
        method: 'POST', token: buffet, headers: { 'Idempotency-Key': 'qa-a-buffet-1' },
        body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
      });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return r.json as { orderId: number; totalAmount: number };
    });
    assert.equal(Number(fbOrder.totalAmount), 290);
    fin = await financials(api, rec, bookingId);
    assert.equal(fin.totalAmount, 3890, 'folio = room 3600 + buffet 290');
    assert.equal(fin.balanceDue, 3890);
    console.log(`QA_A_STEP buffet ${JSON.stringify({ orderId: fbOrder.orderId, buffet: 290, folioTotal: fin.totalAmount, due: fin.balanceDue })}`);

    const pay = await timed('partial cash payment 1000 (pending)', async () => {
      const r = await api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa-a-pay-1000' },
        body: { bookingId, guestId: 1, containerId: cashContainer.id, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 1000, notes: 'QA-A partial' }
      });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      assert.equal(r.json.status, 'PENDING_APPROVAL');
      return r.json as { paymentId: number; approvalRequestId: number };
    });
    fin = await financials(api, rec, bookingId);
    // Pending is NOT collected: official due unchanged, collected 0,
    // drawer unchanged; only the guest-facing due drops.
    assert.equal(fin.netCollected, 0);
    assert.equal(fin.balanceDue, 3890);
    assert.equal(fin.guestDue, 2890);
    assert.equal(fin.pendingApprovalAmount, 1000);
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), 18000, 'pending must not move the drawer');
    const monPending = await api('/api/collections/monitor', { token: mgr });
    assert.equal(Number(monPending.json.monitor.collectedToday), 0, 'pending must not count as collected today');
    console.log(`QA_A_STEP pending ${JSON.stringify({ amount: 1000, collected: fin.netCollected, officialDue: fin.balanceDue, guestDue: fin.guestDue, fdPortion: portion('CNT-CB-FB', 'CB-FD') })}`);

    await timed('manager approves payment', async () => {
      const r = await api(`/api/approvals/${pay.approvalRequestId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'QA-A verified cash' } });
      assert.equal(r.status, 200, JSON.stringify(r.json));
    });
    fin = await financials(api, rec, bookingId);
    assert.equal(fin.netCollected, 1000);
    assert.equal(fin.balanceDue, 2890);
    assert.equal(fin.guestDue, 2890);
    assert.equal(fin.pendingApprovalAmount, 0);
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), 19000, 'approved cash lands in FD portion');
    assert.equal(portion('CNT-CB-FB', 'CB-MAIN'), 100000);
    const monApproved = await api('/api/collections/monitor', { token: mgr });
    assert.equal(Number(monApproved.json.monitor.collectedToday), 1000);
    assertAllJournalsBalanced();
    console.log(`QA_A_STEP approved ${JSON.stringify({ collected: fin.netCollected, due: fin.balanceDue, fdPortion: 19000, mainPortion: 100000 })}`);

    // Custody handover of the drawer amount to the evening manager:
    // operational record only — no money moves.
    const fdMgrId = Number((getDb().prepare(`SELECT id FROM users WHERE username = 'fd_manager'`).get() as { id: number }).id);
    const journalsBeforeHandover = Number((getDb().prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as { n: number }).n);
    const handover = await timed('custody handover create+accept 19000', async () => {
      const r = await api(`/api/shifts/${morning.id}/handovers`, {
        method: 'POST', token: rec,
        body: { toUserId: fdMgrId, containerId: cashContainer.id, amount: 19000, note: 'QA-A تسليم درج الصباحية' }
      });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      const h = r.json.handover as { id: number; status: string; amount: number };
      const acc = await api(`/api/shifts/handovers/${h.id}/accept`, { method: 'POST', token: fdMgr, body: {} });
      assert.equal(acc.status, 200, JSON.stringify(acc.json));
      return acc.json.handover as { id: number; status: string; amount: number };
    });
    assert.equal(handover.status, 'COMPLETED');
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), 19000, 'custody handover moves no money');
    assert.equal(Number((getDb().prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as { n: number }).n), journalsBeforeHandover);

    const morningClose = await timed('morning shift close counted 19000', async () => {
      const r = await api(`/api/shifts/${morning.id}/close`, { method: 'POST', token: rec, body: { countedCash: 19000, ledgerNotes: 'QA-A morning' } });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return r.json as { shift: Record<string, any>; envelope: Record<string, any> };
    });
    assert.equal(Number(morningClose.shift.expected_cash), 19000);
    assert.equal(Number(morningClose.shift.variance), 0);
    const morningEnv = await api(`/api/shifts/${morning.id}`, { token: mgr });
    assert.equal((morningEnv.json.operations as unknown[]).length, 1, 'morning envelope holds the one payment');
    const cashBucket = (morningEnv.json.breakdown.buckets as Array<Record<string, any>>).find((b) => b.key === 'CASH');
    assert.equal(Number(cashBucket?.in), 1000);
    assert.equal(Number(cashBucket?.approved), 1000);
    assert.equal(Number(cashBucket?.pending), 0);

    await timed('manager receives morning envelope', async () => {
      const r = await api(`/api/shifts/${morning.id}/receive`, { method: 'POST', token: mgr, body: {} });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal((r.json.shift as { status: string }).status, 'RECEIVED');
    });
    // Drawer emptied into treasury (float 0): FD 0, MAIN 100,000+19,000.
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), 0);
    assert.equal(portion('CNT-CB-FB', 'CB-MAIN'), 119000);
    assert.equal(portion('CNT-CB-FB', 'CB-FB'), 5000);
    assert.equal((await trialBalance(api, mgr)).balanced, true);
    console.log(`QA_A_STEP morning-close ${JSON.stringify({ expected: 19000, counted: 19000, variance: 0, fdAfterReceive: 0, mainAfterReceive: 119000 })}`);

    // ---------- EVENING ----------
    const evening = await timed('evening shift open', async () => {
      const r = await api('/api/shifts/open', { method: 'POST', token: fdMgr, body: { shiftName: 'EVENING', openingCashCounted: 0 } });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return r.json.shift as { id: number; opening_cash_system: number };
    });
    assert.equal(evening.opening_cash_system, 0);

    await timed('extend 1 night (checkout +3)', async () => {
      const r = await api(`/api/reservations/stays/${stayId}`, {
        method: 'PATCH', token: fdMgr, body: { checkOutDate: d3, reason: 'QA-A guest extends one night' }
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
    });
    fin = await financials(api, fdMgr, bookingId);
    assert.equal(fin.totalAmount, 5690, 'folio = room 1800x3=5400 + buffet 290');
    assert.equal(fin.netCollected, 1000);
    assert.equal(fin.balanceDue, 4690);
    console.log(`QA_A_STEP extend ${JSON.stringify({ roomTotal: 5400, folioTotal: fin.totalAmount, collected: fin.netCollected, due: fin.balanceDue })}`);

    await timed('room move 102 -> 104', async () => {
      const r = await api(`/api/reservations/stays/${stayId}`, {
        method: 'PATCH', token: fdMgr, body: { roomId: r104.id, reason: 'QA-A guest moves to deluxe' }
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
    });
    fin = await financials(api, fdMgr, bookingId);
    // Current rule: a room change reprices ALL nights at the new rate.
    assert.equal(fin.totalAmount, 8090, 'folio = room 2600x3=7800 + buffet 290');
    assert.equal(fin.balanceDue, 7090);
    const stayRow = getDb().prepare('SELECT room_id, nightly_rate, total_room_amount, status FROM stays WHERE id = ?').get(stayId) as
      { room_id: number; nightly_rate: number; total_room_amount: number; status: string };
    assert.equal(stayRow.room_id, r104.id);
    assert.equal(Number(stayRow.nightly_rate), 2600);
    assert.equal(Number(stayRow.total_room_amount), 7800);
    assert.equal(roomByNumber('102').status, 'DIRTY');
    assert.equal(roomByNumber('102').hk_status, 'DIRTY');
    assert.equal(roomByNumber('104').status, 'OCCUPIED');
    // The vacated room needs housekeeping work, not just a DIRTY flag.
    const hk102 = getDb().prepare(
      `SELECT id, task_type, status FROM housekeeping_tasks
       WHERE room_id = ? AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')`
    ).get(r102.id) as { id: number; task_type: string; status: string } | undefined;
    assert.ok(hk102, 'room move must create an open housekeeping task for vacated room 102');
    assertAllJournalsBalanced();
    console.log(`QA_A_STEP move ${JSON.stringify({ from: '102', to: '104', nightly: 2600, roomTotal: 7800, folioTotal: fin.totalAmount, due: fin.balanceDue, hkTask102: hk102.task_type })}`);

    // Evening checkout with a real remaining due: reception refused,
    // manager override with reason succeeds, due stays on the folio.
    await timed('checkout refused (reception, due 7090)', async () => {
      const r = await api(`/api/reservations/stays/${stayId}/check-out`, { method: 'POST', token: fdMgr, body: {} });
      assert.equal(r.status, 409, JSON.stringify(r.json));
      assert.equal(r.json.error, 'CHECKOUT_BALANCE_DUE');
    });
    assert.equal(roomByNumber('104').status, 'OCCUPIED', 'refused checkout must not dirty the room');

    const co = await timed('manager override checkout with due', async () => {
      const r = await api(`/api/reservations/stays/${stayId}/check-out`, {
        method: 'POST', token: mgr,
        body: { forceWithBalance: true, overrideReason: 'QA-A guest leaves, balance to collections' }
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return r.json as { status: string; roomStatus: string };
    });
    assert.equal(co.status, 'CHECKED_OUT');
    assert.equal(co.roomStatus, 'DIRTY');
    assert.equal(roomByNumber('104').status, 'DIRTY');
    assert.equal(roomByNumber('104').hk_status, 'DIRTY');
    const hk104 = getDb().prepare(
      `SELECT id, task_type, status FROM housekeeping_tasks
       WHERE room_id = ? AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')`
    ).get(r104.id) as { id: number; task_type: string; status: string } | undefined;
    assert.ok(hk104, 'checkout must create an open housekeeping task for room 104');
    fin = await financials(api, mgr, bookingId);
    assert.equal(fin.totalAmount, 8090);
    assert.equal(fin.netCollected, 1000);
    assert.equal(fin.balanceDue, 7090, 'remaining due survives checkout');
    console.log(`QA_A_STEP checkout ${JSON.stringify({ room: '104', roomStatus: 'DIRTY', hkTask: hk104.task_type, folioTotal: fin.totalAmount, collected: fin.netCollected, remainingDue: fin.balanceDue })}`);

    const eveningClose = await timed('evening shift close counted 0', async () => {
      const r = await api(`/api/shifts/${evening.id}/close`, { method: 'POST', token: fdMgr, body: { countedCash: 0, ledgerNotes: 'QA-A evening' } });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return r.json as { shift: Record<string, any> };
    });
    assert.equal(Number(eveningClose.shift.expected_cash), 0);
    assert.equal(Number(eveningClose.shift.variance), 0);
    const eveningEnv = await api(`/api/shifts/${evening.id}`, { token: mgr });
    assert.equal((eveningEnv.json.operations as unknown[]).length, 0, 'no cash ops in the evening envelope');
    await timed('manager receives evening envelope', async () => {
      const r = await api(`/api/shifts/${evening.id}/receive`, { method: 'POST', token: mgr, body: {} });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal((r.json.shift as { status: string }).status, 'RECEIVED');
    });
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), 0);
    assert.equal(portion('CNT-CB-FB', 'CB-MAIN'), 119000);

    // ---------- NIGHT ----------
    const night = await timed('night shift open', async () => {
      const r = await api('/api/shifts/open', { method: 'POST', token: rec, body: { shiftName: 'NIGHT', openingCashCounted: 0 } });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return r.json.shift as { id: number; opening_cash_system: number };
    });
    assert.equal(night.opening_cash_system, 0);

    await timed('night verification reads', async () => {
      const finN = await financials(api, rec, bookingId);
      assert.equal(finN.balanceDue, 7090);
      assert.equal(roomByNumber('102').status, 'DIRTY');
      assert.equal(roomByNumber('104').status, 'DIRTY');
      const tb = await trialBalance(api, mgr);
      assert.equal(tb.balanced, true);
      assert.equal(tb.debit, tb.credit);
      assertAllJournalsBalanced();
      console.log(`QA_A_STEP night-verify ${JSON.stringify({ due: finN.balanceDue, room102: 'DIRTY', room104: 'DIRTY', tbDebit: tb.debit, tbCredit: tb.credit })}`);
    });

    const nightClose = await timed('night shift close counted 0', async () => {
      const r = await api(`/api/shifts/${night.id}/close`, { method: 'POST', token: rec, body: { countedCash: 0, ledgerNotes: 'QA-A night' } });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return r.json as { shift: Record<string, any> };
    });
    assert.equal(Number(nightClose.shift.expected_cash), 0);
    assert.equal(Number(nightClose.shift.variance), 0);
    await timed('manager receives night envelope', async () => {
      const r = await api(`/api/shifts/${night.id}/receive`, { method: 'POST', token: mgr, body: {} });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal((r.json.shift as { status: string }).status, 'RECEIVED');
    });

    const shifts = getDb().prepare('SELECT shift_name, status, expected_cash, counted_cash, variance FROM fd_shifts ORDER BY id').all() as
      Array<{ shift_name: string; status: string; expected_cash: number; counted_cash: number; variance: number }>;
    assert.deepEqual(shifts.map((s) => [s.shift_name, s.status]), [
      ['MORNING', 'RECEIVED'], ['EVENING', 'RECEIVED'], ['NIGHT', 'RECEIVED']
    ]);
    console.log(`QA_A_SUMMARY ${JSON.stringify({ shifts, fd: portion('CNT-CB-FB', 'CB-FD'), main: portion('CNT-CB-FB', 'CB-MAIN'), fb: portion('CNT-CB-FB', 'CB-FB'), folioTotal: 8090, collected: 1000, remainingDue: 7090 })}`);
  } finally {
    await close();
  }
});

test('A2. Room move guard: a checked-in guest cannot be moved into a DIRTY or MAINTENANCE room', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const today = new Date().toISOString().slice(0, 10);
    const d2 = addDays(today, 2);
    const r102 = roomByNumber('102');
    const r103 = roomByNumber('103'); // seed DIRTY
    const r302 = roomByNumber('302'); // seed MAINTENANCE
    assert.equal(r103.status, 'DIRTY');
    assert.equal(r302.status, 'MAINTENANCE');

    const bk = await timed('A2 booking+check-in 102', async () => {
      const r = await api('/api/reservations/bookings', {
        method: 'POST', token: rec,
        body: { primaryGuestId: 1, stays: [{ roomId: r102.id, checkInDate: today, checkOutDate: d2, adults: 1, guestIds: [1] }] }
      });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      const stayId = Number((r.json.stays as Array<{ id: number }>)[0].id);
      const ci = await api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: rec, body: {} });
      assert.equal(ci.status, 200, JSON.stringify(ci.json));
      return { bookingId: Number(r.json.bookingId), stayId };
    });

    const moveDirty = await timed('A2 move to DIRTY 103 (must refuse)', () =>
      api(`/api/reservations/stays/${bk.stayId}`, { method: 'PATCH', token: rec, body: { roomId: r103.id, reason: 'QA-A dirty move probe' } })
    );
    assert.equal(moveDirty.status, 409, `move into DIRTY room must be refused: ${JSON.stringify(moveDirty.json)}`);
    assert.equal(moveDirty.json.error, 'ROOM_NOT_CLEAN');

    const moveMaint = await timed('A2 move to MAINTENANCE 302 (must refuse)', () =>
      api(`/api/reservations/stays/${bk.stayId}`, { method: 'PATCH', token: rec, body: { roomId: r302.id, reason: 'QA-A maintenance move probe' } })
    );
    assert.equal(moveMaint.status, 409, `move into MAINTENANCE room must be refused: ${JSON.stringify(moveMaint.json)}`);
    assert.equal(moveMaint.json.error, 'ROOM_UNAVAILABLE'); // pre-existing overlap-check guard

    // Nothing moved, nothing repriced, room states untouched.
    const stayRow = getDb().prepare('SELECT room_id, nightly_rate, total_room_amount, status FROM stays WHERE id = ?').get(bk.stayId) as
      { room_id: number; nightly_rate: number; total_room_amount: number; status: string };
    assert.equal(stayRow.room_id, r102.id);
    assert.equal(Number(stayRow.total_room_amount), 3600);
    assert.equal(stayRow.status, 'CHECKED_IN');
    assert.equal(roomByNumber('102').status, 'OCCUPIED');
    assert.equal(roomByNumber('103').status, 'DIRTY');
    assert.equal(roomByNumber('302').status, 'MAINTENANCE');
    const fin = await financials(api, rec, bk.bookingId);
    assert.equal(fin.totalAmount, 3600);
    assert.equal(fin.balanceDue, 3600);
  } finally {
    await close();
  }
});
