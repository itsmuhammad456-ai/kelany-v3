import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * QA 2026-12-23 track A — concurrency torture (local SQLite, seed only).
 * Muhammad: «عايز اختبارات تعجيزية» — hundreds of concurrent attempts on
 * the same room/booking/shift. Invariants: exactly one winner where the
 * operation is exclusive, no double money, no 500s, GL always balanced.
 * Each scenario logs one QA_A_TORTURE JSON line {requests, ok, conflict,
 * other, ms}.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-qa-a-torture-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  {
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
type Res = { status: number; json: Record<string, any> };

async function loginAs(api: Api, username: string, withShift = true): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}`);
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
const today = () => new Date().toISOString().slice(0, 10);

function roomId(num: string): number {
  const row = getDb().prepare('SELECT id FROM rooms WHERE room_number = ?').get(num) as { id: number };
  return Number(row.id);
}
function roomState(num: string) {
  return getDb().prepare('SELECT status, hk_status FROM rooms WHERE room_number = ?').get(num) as { status: string; hk_status: string };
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
function assertAllJournalsBalanced() {
  const row = getDb().prepare(
    `SELECT COUNT(*) AS n FROM (
       SELECT je.id FROM journal_entries je
       JOIN journal_lines jl ON jl.journal_entry_id = je.id
       WHERE je.status = 'POSTED'
       GROUP BY je.id HAVING ABS(SUM(jl.debit) - SUM(jl.credit)) > 0.01
     )`
  ).get() as { n: number };
  assert.equal(Number(row.n), 0, 'every POSTED journal must balance');
}

async function blast(name: string, jobs: Array<() => Promise<Res>>): Promise<Res[]> {
  const t0 = performance.now();
  const results = await Promise.all(jobs.map((j) => j()));
  const ms = Math.round(performance.now() - t0);
  const ok = results.filter((r) => r.status >= 200 && r.status < 300).length;
  const conflict = results.filter((r) => r.status === 409).length;
  const other = results.length - ok - conflict;
  const codes: Record<string, number> = {};
  for (const r of results) codes[String(r.status)] = (codes[String(r.status)] || 0) + 1;
  console.log(`QA_A_TORTURE ${JSON.stringify({ scenario: name, requests: results.length, ok, conflict, other, codes, ms })}`);
  assert.equal(other, 0, `${name}: no non-409 failures allowed, got ${JSON.stringify(codes)} sample=${JSON.stringify(results.find((r) => r.status >= 400 && r.status !== 409)?.json)}`);
  return results;
}

async function checkedIn102(api: Api, rec: string) {
  const t = today();
  const bk = await api('/api/reservations/bookings', {
    method: 'POST', token: rec,
    body: { primaryGuestId: 1, paymentSchedule: 'PER_DAY', stays: [{ roomId: roomId('102'), checkInDate: t, checkOutDate: addDays(t, 2), adults: 1, guestIds: [1] }] }
  });
  assert.equal(bk.status, 201, JSON.stringify(bk.json));
  const bookingId = Number(bk.json.bookingId);
  const stayId = Number((bk.json.stays as Array<{ id: number }>)[0].id);
  const ci = await api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: rec, body: {} });
  assert.equal(ci.status, 200, JSON.stringify(ci.json));
  return { bookingId, stayId };
}

async function cashIds(api: Api, mgr: string) {
  const contRes = await api('/api/cash/containers', { token: mgr });
  const containerId = Number((contRes.json.containers as Array<{ id: number; code: string }>).find((c) => c.code === 'CNT-CB-FB')?.id);
  const boxRes = await api('/api/cash/boxes', { token: mgr });
  const fdBoxId = Number((boxRes.json.boxes as Array<{ id: number; code: string }>).find((b) => b.code === 'CB-FD')?.id);
  assert.ok(containerId > 0 && fdBoxId > 0);
  return { containerId, fdBoxId };
}

test('T1. 300 concurrent bookings, same room + dates: exactly one wins', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const ci = addDays(today(), 30);
    const co = addDays(today(), 32);
    const rid = roomId('102');
    const results = await blast('T1 300x booking same room/dates',
      Array.from({ length: 300 }, (_, i) => () =>
        api('/api/reservations/bookings', {
          method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa-t1-${i}` },
          body: { primaryGuestId: 1, notes: `torture ${i}`, stays: [{ roomId: rid, checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] }] }
        })));
    assert.equal(results.filter((r) => r.status === 201).length, 1, 'exactly one booking may succeed');
    assert.equal(results.filter((r) => r.status === 409).length, 299);
    assert.ok(results.filter((r) => r.status === 409).every((r) => r.json.error === 'OVERLAPPING_BOOKING'));
    const active = getDb().prepare(
      `SELECT COUNT(*) AS n FROM stays WHERE room_id = ? AND check_in_date = ? AND check_out_date = ?
       AND status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')`
    ).get(rid, ci, co) as { n: number };
    assert.equal(Number(active.n), 1, 'exactly one active stay in DB — no double booking');
    assertAllJournalsBalanced();
  } finally { await close(); }
});

test('T2. 100 concurrent payments overpaying the due + 100 concurrent approvals: money counted once, excess = guest credit', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn102(api, rec); // total 3,600

    const pays = await blast('T2a 100x payment 100 (due 3600)',
      Array.from({ length: 100 }, (_, i) => () =>
        api('/api/payments', {
          method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa-t2-pay-${i}` },
          body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 100, notes: 'QA torture' }
        })));
    assert.equal(pays.filter((r) => r.status === 201).length, 100);
    const approvalIds = pays.map((r) => Number(r.json.approvalRequestId));
    assert.equal(new Set(approvalIds).size, 100, '100 distinct approval requests');

    let fin = (await api(`/api/reservations/bookings/${bookingId}`, { token: rec })).json.financials;
    assert.equal(fin.netCollected, 0, 'all pending: nothing collected');
    assert.equal(fin.balanceDue, 3600);
    assert.equal(fin.guestDue, 0);
    assert.equal(fin.pendingCoveredDue, 3600);
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), 18000, 'pending never moves the drawer');

    const decisions = await blast('T2b 100x approve distinct payments',
      approvalIds.map((id) => () =>
        api(`/api/approvals/${id}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'QA torture' } })));
    assert.equal(decisions.filter((r) => r.status === 200).length, 100);

    fin = (await api(`/api/reservations/bookings/${bookingId}`, { token: rec })).json.financials;
    assert.equal(fin.totalAmount, 3600);
    assert.equal(fin.netCollected, 10000, 'collected = 100 x 100 exactly once');
    assert.equal(fin.balanceDue, 0);
    assert.equal(fin.overpayment, 6400);
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), 28000, 'drawer 18,000 + 10,000');
    const credit = await api('/api/guests/1/credit', { token: mgr });
    assert.equal(Number(credit.json.balance.balance), 6400, 'excess became guest credit exactly once');
    const creditRows = getDb().prepare(
      `SELECT COALESCE(SUM(amount),0) AS t, COUNT(*) AS n FROM guest_credit_transactions
       WHERE guest_id = 1 AND booking_id = ? AND type = 'TOP_UP' AND status = 'APPROVED'`
    ).get(bookingId) as { t: number; n: number };
    assert.equal(Number(creditRows.t), 6400);
    const payRows = getDb().prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(amount),0) AS t FROM payments WHERE booking_id = ? AND status = 'APPROVED'`
    ).get(bookingId) as { n: number; t: number };
    assert.equal(Number(payRows.n), 100);
    assert.equal(Number(payRows.t), 10000);
    assertAllJournalsBalanced();
    console.log(`QA_A_TORTURE_DETAIL ${JSON.stringify({ scenario: 'T2 money', total: 3600, collected: 10000, overpayment: 6400, guestCredit: 6400, fdPortion: 28000 })}`);
  } finally { await close(); }
});

test('T3. Same Idempotency-Key x50 and same approval decide x50: exactly one payment, one approval', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn102(api, rec);

    const pays = await blast('T3a 50x payment SAME idempotency key',
      Array.from({ length: 50 }, () => () =>
        api('/api/payments', {
          method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa-t3-same-key' },
          body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 700, notes: 'QA torture same key' }
        })));
    const paymentIds = new Set(pays.filter((r) => r.status < 300).map((r) => Number(r.json.paymentId)));
    assert.equal(paymentIds.size, 1, `one payment id across all replays, got ${[...paymentIds].join(',')}`);
    const rows = getDb().prepare('SELECT COUNT(*) AS n FROM payments WHERE booking_id = ?').get(bookingId) as { n: number };
    assert.equal(Number(rows.n), 1, 'exactly one payment row in DB');
    const approvalId = Number(pays.find((r) => r.status < 300)?.json.approvalRequestId);
    assert.ok(approvalId > 0);

    const decisions = await blast('T3b 50x approve SAME request',
      Array.from({ length: 50 }, () => () =>
        api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'QA torture' } })));
    assert.equal(decisions.filter((r) => r.status === 200).length, 1, 'exactly one approval executes');
    assert.equal(decisions.filter((r) => r.status === 409).length, 49);
    const fin = (await api(`/api/reservations/bookings/${bookingId}`, { token: rec })).json.financials;
    assert.equal(fin.netCollected, 700, '700 collected once, never 50x');
    assert.equal(fin.balanceDue, 2900);
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), 18700);
    assertAllJournalsBalanced();
  } finally { await close(); }
});

test('T4. Checkout vs room-move vs extend, 30 each concurrently on one stay: one consistent end state', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const { bookingId, stayId } = await checkedIn102(api, rec); // 102, 2 nights, 3,600
    const t = today();
    const jobs: Array<() => Promise<Res>> = [];
    for (let i = 0; i < 30; i++) {
      jobs.push(() => api(`/api/reservations/stays/${stayId}/check-out`, {
        method: 'POST', token: mgr, body: { forceWithBalance: true, overrideReason: 'QA torture checkout' }
      }));
      jobs.push(() => api(`/api/reservations/stays/${stayId}`, {
        method: 'PATCH', token: rec, body: { roomId: roomId('104'), reason: 'QA torture move' }
      }));
      jobs.push(() => api(`/api/reservations/stays/${stayId}`, {
        method: 'PATCH', token: rec, body: { checkOutDate: addDays(t, 3), reason: 'QA torture extend' }
      }));
    }
    // Shuffle deterministically so the three kinds interleave.
    const shuffled = jobs.map((j, i) => ({ j, k: (i * 37) % 91 })).sort((a, b) => a.k - b.k).map((x) => x.j);
    const results = await blast('T4 90x checkout/move/extend same stay', shuffled);
    const okCount = results.filter((r) => r.status < 300).length;
    assert.ok(okCount >= 1);

    const stay = getDb().prepare('SELECT room_id, status, check_out_date, nightly_rate, total_room_amount FROM stays WHERE id = ?').get(stayId) as
      { room_id: number; status: string; check_out_date: string; nightly_rate: number; total_room_amount: number };
    const fin = (await api(`/api/reservations/bookings/${bookingId}`, { token: mgr })).json.financials;
    // Folio must equal the stay's final room total (no buffet here):
    // every extend/move adjustment posted exactly its diff, once.
    assert.equal(fin.totalAmount, Number(stay.total_room_amount), 'folio total = final stay total');
    const folioRoom = getDb().prepare(
      `SELECT COALESCE(SUM(total_amount),0) AS t FROM folio_charges WHERE stay_id = ? AND status = 'POSTED'
       AND (charge_type = 'ROOM' OR (charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل إقامة %'))`
    ).get(stayId) as { t: number };
    assert.equal(Number(folioRoom.t), Number(stay.total_room_amount), 'posted room charges sum to stay total — no double adjustment');
    // Nights x rate consistency.
    const nights = Math.round((Date.parse(stay.check_out_date) - Date.parse(t)) / 86400000);
    assert.equal(Number(stay.total_room_amount), nights * Number(stay.nightly_rate));
    assert.ok([2, 3].includes(nights));
    assert.ok([1800, 2600].includes(Number(stay.nightly_rate)));

    const inRoom = stay.room_id === roomId('102') ? '102' : '104';
    const otherRoom = inRoom === '102' ? '104' : '102';
    if (stay.status === 'CHECKED_OUT') {
      assert.equal(roomState(inRoom).status, 'DIRTY', 'checked-out room is dirty');
    } else {
      assert.equal(stay.status, 'CHECKED_IN');
      assert.equal(roomState(inRoom).status, 'OCCUPIED', 'in-house guest room is occupied');
    }
    // The other room is never OCCUPIED by this stay.
    assert.notEqual(roomState(otherRoom).status, 'OCCUPIED');
    // At most one open HK task per room.
    for (const num of ['102', '104']) {
      const hk = getDb().prepare(
        `SELECT COUNT(*) AS n FROM housekeeping_tasks WHERE room_id = ?
         AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')`
      ).get(roomId(num)) as { n: number };
      assert.ok(Number(hk.n) <= 1, `room ${num} has ${hk.n} open HK tasks`);
    }
    assertAllJournalsBalanced();
    console.log(`QA_A_TORTURE_DETAIL ${JSON.stringify({ scenario: 'T4 end state', stayStatus: stay.status, room: inRoom, nights, nightly: Number(stay.nightly_rate), roomTotal: Number(stay.total_room_amount), folioTotal: fin.totalAmount, due: fin.balanceDue, ok: okCount })}`);
  } finally { await close(); }
});

test('T5. Shift open x50, close x50, receive x50 concurrently: one winner each, envelope transferred once', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception', false);
    const mgr = await loginAs(api, 'manager');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn102(api, mgr) /* reception races shift-open below */;

    const opens = await blast('T5a 50x shift open',
      Array.from({ length: 50 }, () => () =>
        api('/api/shifts/open', { method: 'POST', token: rec, body: { shiftName: 'MORNING', openingCashCounted: 18000 } })));
    assert.equal(opens.filter((r) => r.status === 201).length, 1, 'exactly one shift opens');
    assert.equal(opens.filter((r) => r.status === 409).length, 49);
    const shiftId = Number(opens.find((r) => r.status === 201)?.json.shift.id);
    assert.ok(shiftId > 0);
    const openRows = getDb().prepare(`SELECT COUNT(*) AS n FROM fd_shifts WHERE status = 'OPEN'`).get() as { n: number };
    assert.equal(Number(openRows.n), 1);

    // One approved cash payment inside the shift: drawer 18,000 -> 19,000.
    const pay = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa-t5-pay' },
      body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 1000 }
    });
    assert.equal(pay.status, 201, JSON.stringify(pay.json));
    const approve = await api(`/api/approvals/${pay.json.approvalRequestId}/decide`, {
      method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'QA torture' }
    });
    assert.equal(approve.status, 200);
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), 19000);

    const closes = await blast('T5b 50x shift close same shift',
      Array.from({ length: 50 }, () => () =>
        api(`/api/shifts/${shiftId}/close`, { method: 'POST', token: rec, body: { countedCash: 19000 } })));
    assert.equal(closes.filter((r) => r.status === 200).length, 1, 'exactly one close succeeds');
    assert.equal(closes.filter((r) => r.status === 409).length, 49);
    const winner = closes.find((r) => r.status === 200);
    assert.equal(Number(winner?.json.shift.expected_cash), 19000);
    assert.equal(Number(winner?.json.shift.variance), 0);
    const ops = getDb().prepare('SELECT COUNT(*) AS n FROM fd_shift_operations WHERE shift_id = ?').get(shiftId) as { n: number };
    assert.equal(Number(ops.n), 1, 'envelope snapshot written once — one operation row');

    const receives = await blast('T5c 50x shift receive same envelope',
      Array.from({ length: 50 }, () => () =>
        api(`/api/shifts/${shiftId}/receive`, { method: 'POST', token: mgr, body: {} })));
    assert.equal(receives.filter((r) => r.status === 200).length, 1, 'exactly one receive succeeds');
    assert.equal(receives.filter((r) => r.status === 409).length, 49);
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), 0, 'drawer emptied once');
    assert.equal(portion('CNT-CB-FB', 'CB-MAIN'), 119000, 'treasury 100,000 + 19,000 once, never 50x');
    const shiftRow = getDb().prepare('SELECT status FROM fd_shifts WHERE id = ?').get(shiftId) as { status: string };
    assert.equal(shiftRow.status, 'RECEIVED');
    assertAllJournalsBalanced();
    console.log(`QA_A_TORTURE_DETAIL ${JSON.stringify({ scenario: 'T5 money', fd: 0, main: 119000, expected: 19000, variance: 0 })}`);
  } finally { await close(); }
});

test('T6. Waves: 30 concurrent moves, then 30 concurrent extends, then 30 concurrent checkouts — no duplicate HK/adjustments', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const { bookingId, stayId } = await checkedIn102(api, rec);
    const t = today();

    await blast('T6a 30x move 102->104 concurrent',
      Array.from({ length: 30 }, () => () =>
        api(`/api/reservations/stays/${stayId}`, { method: 'PATCH', token: rec, body: { roomId: roomId('104'), reason: 'QA torture wave move' } })));
    let stay = getDb().prepare('SELECT room_id, status, total_room_amount FROM stays WHERE id = ?').get(stayId) as
      { room_id: number; status: string; total_room_amount: number };
    assert.equal(stay.room_id, roomId('104'));
    assert.equal(Number(stay.total_room_amount), 5200, '2 nights x 2600 after move wave');
    const hk102 = getDb().prepare(
      `SELECT COUNT(*) AS n FROM housekeeping_tasks WHERE room_id = ?
       AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')`
    ).get(roomId('102')) as { n: number };
    assert.equal(Number(hk102.n), 1, 'exactly one open HK task for vacated 102 despite 30 moves');

    await blast('T6b 30x extend +1 night concurrent',
      Array.from({ length: 30 }, () => () =>
        api(`/api/reservations/stays/${stayId}`, { method: 'PATCH', token: rec, body: { checkOutDate: addDays(t, 3), reason: 'QA torture wave extend' } })));
    stay = getDb().prepare('SELECT room_id, status, total_room_amount FROM stays WHERE id = ?').get(stayId) as
      { room_id: number; status: string; total_room_amount: number };
    assert.equal(Number(stay.total_room_amount), 7800, '3 nights x 2600 after extend wave');
    const folioRoom = getDb().prepare(
      `SELECT COALESCE(SUM(total_amount),0) AS t FROM folio_charges WHERE stay_id = ? AND status = 'POSTED'
       AND (charge_type = 'ROOM' OR (charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل إقامة %'))`
    ).get(stayId) as { t: number };
    assert.equal(Number(folioRoom.t), 7800, 'adjustments posted exactly once in total');

    const checkouts = await blast('T6c 30x checkout concurrent',
      Array.from({ length: 30 }, () => () =>
        api(`/api/reservations/stays/${stayId}/check-out`, {
          method: 'POST', token: mgr, body: { forceWithBalance: true, overrideReason: 'QA torture wave checkout' }
        })));
    assert.equal(checkouts.filter((r) => r.status === 200).length, 1, 'exactly one checkout');
    assert.equal(checkouts.filter((r) => r.status === 409).length, 29);
    assert.equal(roomState('104').status, 'DIRTY');
    const hk104 = getDb().prepare(
      `SELECT COUNT(*) AS n FROM housekeeping_tasks WHERE room_id = ?
       AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')`
    ).get(roomId('104')) as { n: number };
    assert.equal(Number(hk104.n), 1);
    const fin = (await api(`/api/reservations/bookings/${bookingId}`, { token: mgr })).json.financials;
    assert.equal(fin.totalAmount, 7800);
    assert.equal(fin.balanceDue, 7800);
    assertAllJournalsBalanced();
    console.log(`QA_A_TORTURE_DETAIL ${JSON.stringify({ scenario: 'T6 waves', roomTotal: 7800, folioTotal: fin.totalAmount, hk102: 1, hk104: 1 })}`);
  } finally { await close(); }
});

test('T7. Approve x25 vs reject x25 concurrently on one payment: exactly one decision, money consistent with it', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn102(api, rec);
    const pay = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa-t7-pay' },
      body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 1000 }
    });
    assert.equal(pay.status, 201);
    const approvalId = Number(pay.json.approvalRequestId);
    const jobs: Array<() => Promise<Res>> = [];
    for (let i = 0; i < 25; i++) {
      jobs.push(() => api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'QA torture approve' } }));
      jobs.push(() => api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token: mgr, body: { decision: 'REJECTED', reason: 'QA torture reject' } }));
    }
    const results = await blast('T7 25x approve vs 25x reject same request', jobs);
    assert.equal(results.filter((r) => r.status === 200).length, 1, 'exactly one decision wins');
    assert.equal(results.filter((r) => r.status === 409).length, 49);
    const winner = results.find((r) => r.status === 200);
    const fin = (await api(`/api/reservations/bookings/${bookingId}`, { token: rec })).json.financials;
    if (winner?.json.status === 'APPROVED') {
      assert.equal(fin.netCollected, 1000);
      assert.equal(fin.balanceDue, 2600);
      assert.equal(portion('CNT-CB-FB', 'CB-FD'), 19000);
    } else {
      assert.equal(winner?.json.status, 'REJECTED');
      assert.equal(fin.netCollected, 0);
      assert.equal(fin.balanceDue, 3600);
      assert.equal(portion('CNT-CB-FB', 'CB-FD'), 18000);
    }
    assertAllJournalsBalanced();
    console.log(`QA_A_TORTURE_DETAIL ${JSON.stringify({ scenario: 'T7 decision race', winner: winner?.json.status, collected: fin.netCollected, due: fin.balanceDue })}`);
  } finally { await close(); }
});

test('T8. 50 concurrent buffet orders on one guest: folio and stock deducted exactly 50x', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const buffet = await loginAs(api, 'buffet');
    const { bookingId, stayId } = await checkedIn102(api, rec); // room 3,600
    const orders = await blast('T8 50x buffet ROOM_CHARGE 290',
      Array.from({ length: 50 }, (_, i) => () =>
        api('/api/fb/orders', {
          method: 'POST', token: buffet, headers: { 'Idempotency-Key': `qa-t8-order-${i}` },
          body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
        })));
    assert.equal(orders.filter((r) => r.status === 201).length, 50);
    assert.equal(new Set(orders.map((r) => Number(r.json.orderId))).size, 50, '50 distinct orders');
    const fin = (await api(`/api/reservations/bookings/${bookingId}`, { token: rec })).json.financials;
    assert.equal(fin.totalAmount, 3600 + 50 * 290, 'folio = room 3600 + buffet 14500');
    assert.equal(fin.balanceDue, 18100);
    const chicken = getDb().prepare(
      `SELECT sb.quantity AS q FROM stock_balances sb JOIN inventory_items ii ON ii.id = sb.item_id WHERE ii.sku = 'FOOD-CHICK'`
    ).get() as { q: number };
    assert.equal(Number(chicken.q), 45 - 50 * 0.25, 'chicken stock 45 - 12.5 = 32.5');
    assertAllJournalsBalanced();
    console.log(`QA_A_TORTURE_DETAIL ${JSON.stringify({ scenario: 'T8 buffet', orders: 50, folioTotal: fin.totalAmount, chickenKg: Number(chicken.q) })}`);
  } finally { await close(); }
});
