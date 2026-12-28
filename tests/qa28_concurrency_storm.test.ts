import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * QA 2026-12-28 — «عاصفة التزامن» (local SQLite, seed/test data only,
 * fresh DB per scenario, deleted after). Bounded blasts (<=40 in
 * flight) so parallel QA teams do not sink the box; ~270 storm
 * requests in total. Invariants after every storm: exactly one
 * winner where the operation is exclusive, no double-sold room /
 * stock, no duplicated money, no negative portion/stock, GL
 * balanced, refusals are specific Arabic 409s — never a silent 500.
 * NOTE: SQLite serializes writers, so this proves the invariants and
 * the CAS/unique guards; Postgres-only interleavings (read-committed
 * check-then-write) are closed by row locks / CAS / constraint-error
 * mapping in the same batch and need a live-PG run to prove timing.
 */

let bootN = 0;
let stormRequests = 0;
const stormStart = performance.now();
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-qa28-storm-${Date.now()}-${bootN}.db`);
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
function assertInvariants() {
  const db = getDb();
  const unbalanced = db.prepare(
    `SELECT COUNT(*) AS n FROM (
       SELECT je.id FROM journal_entries je JOIN journal_lines jl ON jl.journal_entry_id = je.id
       WHERE je.status = 'POSTED' GROUP BY je.id HAVING ABS(SUM(jl.debit) - SUM(jl.credit)) > 0.01)`).get() as { n: number };
  assert.equal(Number(unbalanced.n), 0, 'every POSTED journal balances');
  const negPortion = db.prepare('SELECT COUNT(*) AS n FROM cash_box_containers WHERE balance < -0.001').get() as { n: number };
  assert.equal(Number(negPortion.n), 0, 'no negative container portion');
  const negStock = db.prepare('SELECT COUNT(*) AS n FROM stock_balances WHERE quantity < -0.0001').get() as { n: number };
  assert.equal(Number(negStock.n), 0, 'no negative stock');
  const doubleRoom = db.prepare(
    `SELECT COUNT(*) AS n FROM stays a JOIN stays b
       ON a.room_id = b.room_id AND a.id < b.id
      AND a.status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
      AND b.status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
      AND a.check_in_date < b.check_out_date AND b.check_in_date < a.check_out_date`).get() as { n: number };
  assert.equal(Number(doubleRoom.n), 0, 'no room double-sold');
}
async function blast(name: string, jobs: Array<() => Promise<Res>>): Promise<Res[]> {
  stormRequests += jobs.length;
  const t0 = performance.now();
  const results = await Promise.all(jobs.map((j) => j()));
  const codes: Record<string, number> = {};
  for (const r of results) codes[String(r.status)] = (codes[String(r.status)] || 0) + 1;
  console.log(`QA28_STORM ${JSON.stringify({ scenario: name, requests: results.length, codes, ms: Math.round(performance.now() - t0) })}`);
  assert.equal(results.filter((r) => r.status >= 500).length, 0,
    `${name}: no 500s, sample=${JSON.stringify(results.find((r) => r.status >= 500)?.json)}`);
  for (const r of results.filter((x) => x.status >= 400)) {
    assert.match(String(r.json.message || r.json.error?.message || ''), ARABIC, `${name}: refusal must be Arabic: ${JSON.stringify(r.json)}`);
  }
  return results;
}
async function book(api: Api, rec: string, room: string, ci: string, co: string, key: string) {
  const bk = await api('/api/reservations/bookings', {
    method: 'POST', token: rec, headers: { 'Idempotency-Key': key },
    body: { primaryGuestId: 1, notes: 'QA28 storm test', stays: [{ roomId: roomId(room), checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] }] }
  });
  assert.equal(bk.status, 201, JSON.stringify(bk.json));
  return { bookingId: Number(bk.json.bookingId), stayId: Number((bk.json.stays as Array<{ id: number }>)[0].id) };
}
async function checkedIn(api: Api, rec: string, room = '102') {
  const t = today();
  const { bookingId, stayId } = await book(api, rec, room, t, addDays(t, 2), `qa28-bk-${room}-${Math.random()}`);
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
    fdBoxId: Number(boxes.find((b) => b.code === 'CB-FD')?.id)
  };
}

test('S1. Last room x40 distinct keys + group(2 rooms) vs individual x10+x10: no double-sell, group atomic', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const ci = addDays(today(), 30), co = addDays(today(), 32);
    const r1 = await blast('S1a 40x booking 102 distinct keys', Array.from({ length: 40 }, (_, i) => () =>
      api('/api/reservations/bookings', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa28-s1-${i}` },
        body: { primaryGuestId: 1, notes: 'QA28 storm', stays: [{ roomId: roomId('102'), checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] }] }
      })));
    assert.equal(r1.filter((r) => r.status === 201).length, 1, 'one booking wins the last room');
    assert.equal(r1.filter((r) => r.status === 409).length, 39);

    // Group/suite-style multi-room booking (103+104) races individual
    // bookings for each of those rooms, same dates.
    const jobs: Array<() => Promise<Res>> = [];
    const kinds: string[] = [];
    for (let i = 0; i < 10; i++) {
      kinds.push('group');
      jobs.push(() => api('/api/reservations/bookings', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa28-s1-grp-${i}` },
        body: {
          primaryGuestId: 1, notes: 'QA28 storm group',
          stays: [
            { roomId: roomId('103'), checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] },
            { roomId: roomId('104'), checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] }
          ]
        }
      }));
      kinds.push('single103');
      jobs.push(() => api('/api/reservations/bookings', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa28-s1-s103-${i}` },
        body: { primaryGuestId: 1, notes: 'QA28 storm single', stays: [{ roomId: roomId('103'), checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] }] }
      }));
      kinds.push('single104');
      jobs.push(() => api('/api/reservations/bookings', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa28-s1-s104-${i}` },
        body: { primaryGuestId: 1, notes: 'QA28 storm single', stays: [{ roomId: roomId('104'), checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] }] }
      }));
    }
    const r2 = await blast('S1b 10x group(103+104) vs 10x single103 vs 10x single104', jobs);
    const wins = r2.map((r, i) => ({ kind: kinds[i], status: r.status })).filter((x) => x.status === 201);
    const groupWins = wins.filter((w) => w.kind === 'group').length;
    assert.ok(groupWins <= 1, 'at most one group booking');
    if (groupWins === 1) {
      assert.equal(wins.length, 1, 'group win excludes both singles (atomic)');
    } else {
      assert.equal(wins.filter((w) => w.kind === 'single103').length, 1);
      assert.equal(wins.filter((w) => w.kind === 'single104').length, 1);
    }
    for (const room of ['102', '103', '104']) {
      const n = getDb().prepare(
        `SELECT COUNT(*) AS n FROM stays WHERE room_id = ? AND check_in_date = ?
         AND status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')`).get(roomId(room), ci) as { n: number };
      assert.equal(Number(n.n), 1, `room ${room} sold exactly once`);
    }
    assertInvariants();
  } finally { await close(); }
});

test('S2. Same due collected x10 distinct keys + approve storm; identical no-key x20 records once', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const admin = await loginAs(api, 'admin');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn(api, rec); // 2 nights x 1800 = 3600 due
    const fdBefore = portion('CNT-CB-FB', 'CB-FD');

    const pays = await blast('S2a 10x full-due 3600 distinct keys', Array.from({ length: 10 }, (_, i) => () =>
      api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa28-s2-pay-${i}` },
        body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 3600, notes: `QA28 storm receipt ${i}` }
      })));
    assert.equal(pays.filter((r) => r.status === 201).length, 10, 'distinct keys = distinct real receipts');
    let fin = (await api(`/api/reservations/bookings/${bookingId}`, { token: rec })).json.financials;
    assert.equal(fin.netCollected, 0, 'pending never collected');
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdBefore, 'pending never moves the drawer');

    const approvals = pays.map((r) => Number(r.json.approvalRequestId));
    const dec = await blast('S2b approve all 10 concurrently', approvals.map((id, i) => () =>
      api(`/api/approvals/${id}/decide`, { method: 'POST', token: i % 2 ? admin : mgr, body: { decision: 'APPROVED', reason: 'QA28' } })));
    assert.equal(dec.filter((r) => r.status === 200).length, 10);
    fin = (await api(`/api/reservations/bookings/${bookingId}`, { token: rec })).json.financials;
    assert.equal(fin.netCollected, 36000, 'every receipt counted exactly once');
    assert.equal(fin.balanceDue, 0, 'due never negative');
    assert.equal(fin.overpayment, 32400, 'excess is explicit overpayment');
    const credit = await api('/api/guests/1/credit', { token: mgr });
    assert.equal(Number(credit.json.balance.balance), 32400, 'excess became guest credit exactly once per receipt');
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdBefore + 36000, 'drawer moved exactly the approved sum');

    const body = { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 123, notes: 'QA28 no-key identical' };
    const resends = await blast('S2c 20x identical NO-key payment', Array.from({ length: 20 }, () => () =>
      api('/api/payments', { method: 'POST', token: rec, body })));
    assert.equal(resends.filter((r) => r.status === 201).length, 1, 'identical no-key resend records exactly once');
    assert.equal(resends.filter((r) => r.status === 409).length, 19);
    const rows = getDb().prepare('SELECT COUNT(*) AS n FROM payments WHERE booking_id = ? AND amount = 123').get(bookingId) as { n: number };
    assert.equal(Number(rows.n), 1);
    assertInvariants();
  } finally { await close(); }
});

test('S3. Cancel x10 vs collect-full x10 same moment; then cancel storm x20 on a second stay', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const ci = addDays(today(), 30), co = addDays(today(), 32);
    const { bookingId, stayId } = await book(api, rec, '102', ci, co, 'qa28-s3-bk');

    const jobs: Array<() => Promise<Res>> = [];
    const kinds: string[] = [];
    for (let i = 0; i < 10; i++) {
      kinds.push('cancel');
      jobs.push(() => api(`/api/reservations/stays/${stayId}/cancel`, {
        method: 'POST', token: mgr, headers: { 'Idempotency-Key': `qa28-s3-cancel-${i}` },
        body: { reason: 'QA28 storm cancel' }
      }));
      kinds.push('pay');
      jobs.push(() => api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa28-s3-pay-${i}` },
        body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 3600, notes: `QA28 storm pre-cancel pay ${i}` }
      }));
    }
    const r = await blast('S3a 10x cancel vs 10x collect 3600', jobs);
    const cancels = r.filter((_, i) => kinds[i] === 'cancel');
    const pays = r.filter((_, i) => kinds[i] === 'pay');
    assert.equal(cancels.filter((x) => x.status === 200).length, 1, 'exactly one cancellation executes');
    const stay = getDb().prepare('SELECT status FROM stays WHERE id = ?').get(stayId) as { status: string };
    assert.equal(stay.status, 'CANCELLED');
    const feeRows = getDb().prepare(
      "SELECT COUNT(*) AS n FROM folio_charges WHERE stay_id = ? AND charge_type = 'CANCELLATION_FEE'").get(stayId) as { n: number };
    assert.ok(Number(feeRows.n) <= 1, 'cancellation fee charged at most once');
    const recorded = pays.filter((x) => x.status === 201);
    const refused = pays.filter((x) => x.status === 409);
    assert.equal(recorded.length + refused.length, 10, 'every collection either recorded pre-cancel or refused post-cancel');
    // Money recorded before the cancel is real cash: approving it must
    // land as guest credit (minus any fee), never vanish or double.
    if (recorded.length > 0) {
      const dec = await blast('S3b approve pre-cancel receipts', recorded.map((p) => () =>
        api(`/api/approvals/${Number(p.json.approvalRequestId)}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'QA28' } })));
      assert.equal(dec.filter((x) => x.status === 200).length, recorded.length);
      const fin = (await api(`/api/reservations/bookings/${bookingId}`, { token: rec })).json.financials;
      assert.equal(fin.netCollected, recorded.length * 3600, 'recorded cash counted exactly once');
      assert.equal(fin.balanceDue, 0);
    }

    const second = await book(api, rec, '104', ci, co, 'qa28-s3-bk2');
    const r2 = await blast('S3c 20x cancel same stay', Array.from({ length: 20 }, (_, i) => () =>
      api(`/api/reservations/stays/${second.stayId}/cancel`, {
        method: 'POST', token: mgr, headers: { 'Idempotency-Key': `qa28-s3-cancel2-${i}` },
        body: { reason: 'QA28 storm cancel 2' }
      })));
    assert.equal(r2.filter((x) => x.status === 200).length, 1, 'one cancel wins');
    assertInvariants();
  } finally { await close(); }
});

test('S4. Checkout x10 vs extend-one-night x10: exactly one side wins, folio matches final state', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId, stayId } = await checkedIn(api, rec); // due 3600
    const pay = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa28-s4-pay' },
      body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 3600, notes: 'QA28 settle' }
    });
    assert.equal(pay.status, 201, JSON.stringify(pay.json));
    const dec = await api(`/api/approvals/${Number(pay.json.approvalRequestId)}/decide`,
      { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'QA28' } });
    assert.equal(dec.status, 200, JSON.stringify(dec.json));

    const newOut = addDays(today(), 3);
    const jobs: Array<() => Promise<Res>> = [];
    const kinds: string[] = [];
    for (let i = 0; i < 10; i++) {
      kinds.push('checkout');
      jobs.push(() => api(`/api/reservations/stays/${stayId}/check-out`, {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa28-s4-co-${i}` }, body: {}
      }));
      kinds.push('extend');
      jobs.push(() => api(`/api/reservations/stays/${stayId}`, {
        method: 'PATCH', token: rec, body: { checkOutDate: newOut, reason: 'QA28 storm extend' }
      }));
    }
    const r = await blast('S4 10x checkout vs 10x extend +1 night', jobs);
    const checkouts = r.filter((_, i) => kinds[i] === 'checkout');
    const extends_ = r.filter((_, i) => kinds[i] === 'extend');
    const stay = getDb().prepare('SELECT status, check_out_date, total_room_amount FROM stays WHERE id = ?')
      .get(stayId) as { status: string; check_out_date: string; total_room_amount: number };
    const adj = getDb().prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(total_amount),0) AS t FROM folio_charges
       WHERE stay_id = ? AND charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل إقامة %'`).get(stayId) as { n: number; t: number };
    if (checkouts.some((x) => x.status === 200)) {
      assert.equal(checkouts.filter((x) => x.status === 200).length, 1, 'one checkout');
      assert.equal(stay.status, 'CHECKED_OUT');
      assert.equal(String(stay.check_out_date).slice(0, 10), addDays(today(), 2), 'checkout win: dates unchanged');
      assert.equal(extends_.filter((x) => x.status === 200).length, 0, 'no extend lands after checkout');
      assert.equal(Number(adj.n), 0, 'no folio adjustment after checkout');
    } else {
      assert.ok(extends_.some((x) => x.status === 200), 'extend side won');
      assert.equal(stay.status, 'CHECKED_IN', 'extend win: guest still in house (checkout blocked by new due)');
      assert.equal(String(stay.check_out_date).slice(0, 10), newOut);
      assert.equal(Number(adj.n), 1, 'extension charged exactly once despite 10 extends');
      assert.equal(Number(adj.t), 1800, 'one extra night charged');
    }
    assertInvariants();
  } finally { await close(); }
});

test('S5. Last buffet piece x20 + advance storm x30 against the earned cap', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const fb = await loginAs(api, 'buffet');
    const hr = await loginAs(api, 'hr');
    const { bookingId, stayId } = await checkedIn(api, rec);
    const db = getDb();
    const chick = db.prepare(
      `SELECT sb.id FROM stock_balances sb JOIN inventory_items ii ON ii.id = sb.item_id
       JOIN warehouses w ON w.id = sb.warehouse_id
       WHERE ii.sku = 'FOOD-CHICK' AND w.department = 'FB' ORDER BY sb.id`).all() as Array<{ id: number }>;
    assert.ok(chick.length >= 1);
    chick.forEach((row, i) => db.prepare('UPDATE stock_balances SET quantity = ? WHERE id = ?').run(i === 0 ? 0.25 : 0, row.id));
    const orders = await blast('S5a 20x order for last chicken piece', Array.from({ length: 20 }, (_, i) => () =>
      api('/api/fb/orders', {
        method: 'POST', token: fb, headers: { 'Idempotency-Key': `qa28-s5-last-${i}` },
        body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
      })));
    assert.equal(orders.filter((x) => x.status === 201).length, 1, 'only one order gets the last piece');
    const stock = db.prepare(
      `SELECT COALESCE(SUM(sb.quantity),0) AS q FROM stock_balances sb
       JOIN inventory_items ii ON ii.id = sb.item_id WHERE ii.sku = 'FOOD-CHICK'`).get() as { q: number };
    assert.equal(Number(stock.q), 0, 'stock exactly consumed, never negative');

    // Advance cap: salary 3000 => 100/day. Plant attendance for the
    // first N days of this month (N = min(15, today)); cap = 100*N.
    const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
    const empRes = await api('/api/hr/employees', {
      method: 'POST', token: hr,
      body: {
        employeeCode: 'QA28-ADV', fullName: 'موظف اختبار عاصفة السلفة', department: 'الاستقبال',
        jobTitle: 'موظف', hireDate: addDays(today(), -60), baseSalary: 3000, shiftName: 'MORNING',
        allowances: [], salaryEffectiveFrom: addDays(today(), -60)
      }
    });
    assert.equal(empRes.status, 201, JSON.stringify(empRes.json));
    const empId = Number(empRes.json.employee.id);
    db.prepare(`UPDATE employees SET leave_policy = 'NONE' WHERE id = ?`).run(empId);
    const days = Math.min(15, Number(today().slice(8, 10)));
    const cap = 100 * days;
    const ins = db.prepare(
      `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, device_id)
       VALUES (?, ?, ?, ?, ?, 'FINGERPRINT', 'QA28-TEST')`);
    for (let d = 1; d <= days; d++) {
      const date = `${today().slice(0, 7)}-${String(d).padStart(2, '0')}`;
      ins.run(pid, empId, `${date}T08:00:00.000Z`, date, 'IN');
      ins.run(pid, empId, `${date}T13:00:00.000Z`, date, 'OUT');
    }
    const elig = await api(`/api/hr/advances/eligibility?employeeId=${empId}`, { token: hr });
    assert.equal(elig.status, 200, JSON.stringify(elig.json));
    assert.equal(Number(elig.json.eligibility.earnedCap), cap, `earned cap = 100 x ${days} days`);
    const advs = await blast('S5b 30x advance 100 against earned cap', Array.from({ length: 30 }, (_, i) => () =>
      api('/api/hr/advances', {
        method: 'POST', token: hr, headers: { 'Idempotency-Key': `qa28-s5-adv-${i}` },
        body: { employeeId: empId, amount: 100, installments: 1, reason: `QA28 storm advance ${i}` }
      })));
    const expectedWins = Math.min(30, Math.floor(cap / 100));
    assert.equal(advs.filter((x) => x.status === 201).length, expectedWins,
      `advances stop exactly at the cap (${cap})`);
    const taken = db.prepare(
      `SELECT COALESCE(SUM(amount),0) AS t FROM employee_advances
       WHERE employee_id = ? AND status IN ('PENDING_APPROVAL','APPROVED','DISBURSED','RECOVERING','SETTLED')`)
      .get(empId) as { t: number };
    assert.ok(Number(taken.t) <= cap, 'combined advances never exceed the earned cap');
    assertInvariants();
  } finally { await close(); }
});

test('S6. Approve x20 vs reject x20 same request: one decision, money follows it', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const admin = await loginAs(api, 'admin');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn(api, rec);
    const fdBefore = portion('CNT-CB-FB', 'CB-FD');
    const pay = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa28-s6-pay' },
      body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 1000, notes: 'QA28 approval race' }
    });
    assert.equal(pay.status, 201, JSON.stringify(pay.json));
    const approvalId = Number(pay.json.approvalRequestId);
    const jobs: Array<() => Promise<Res>> = [];
    for (let i = 0; i < 20; i++) {
      jobs.push(() => api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'QA28' } }));
      jobs.push(() => api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token: admin, body: { decision: 'REJECTED', reason: 'QA28 reject' } }));
    }
    const r = await blast('S6 20x approve vs 20x reject', jobs);
    assert.equal(r.filter((x) => x.status === 200).length, 1, 'exactly one decision wins');
    const req = getDb().prepare('SELECT status FROM approval_requests WHERE id = ?').get(approvalId) as { status: string };
    const fin = (await api(`/api/reservations/bookings/${bookingId}`, { token: rec })).json.financials;
    assert.equal(fin.netCollected, req.status === 'APPROVED' ? 1000 : 0, 'money consistent with winning decision');
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdBefore + (req.status === 'APPROVED' ? 1000 : 0));
    const decisions = getDb().prepare(
      'SELECT COUNT(*) AS n FROM approval_decisions WHERE approval_request_id = ?').get(approvalId) as { n: number };
    assert.equal(Number(decisions.n), 1, 'one decision row');
    assertInvariants();
  } finally { await close(); }
});

test('S7. Shift handover x8 vs collect x8, then night close x8 vs collect x8', async () => {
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

    const jobs: Array<() => Promise<Res>> = [];
    const kinds: string[] = [];
    for (let i = 0; i < 8; i++) {
      kinds.push('handover');
      jobs.push(() => api(`/api/shifts/${shiftId}/full-handover`, {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa28-s7-ho-${i}` },
        body: { counts, outgoingPassword: 'Kelany@2026', incomingUserId: fdUser.id, incomingPassword: 'Kelany@2026', notes: 'QA28 handover race' }
      }));
      kinds.push('pay');
      jobs.push(() => api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa28-s7-pay-${i}` },
        body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 10 + i, notes: `QA28 handover race pay ${i}` }
      }));
    }
    const mixed = await blast('S7a 8x handover vs 8x collect', jobs);
    assert.equal(mixed.filter((x, i) => kinds[i] === 'handover' && x.status === 201).length, 1, 'exactly one handover snapshot');
    const hoRows = getDb().prepare('SELECT COUNT(*) AS n FROM shift_handover_snapshots WHERE shift_id = ?').get(shiftId) as { n: number };
    assert.equal(Number(hoRows.n), 1);
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdBefore, 'handover + pending payments move no money');

    const shiftClose = await api(`/api/shifts/${shiftId}/close`, { method: 'POST', token: rec, body: { countedCash: fdBefore } });
    assert.equal(shiftClose.status, 200, JSON.stringify(shiftClose.json));
    const review = await api('/api/night-audit/review', { token: mgr });
    assert.equal(review.status, 200, JSON.stringify(review.json));
    const date = String(review.json.review.date);
    const jobs2: Array<() => Promise<Res>> = [];
    const kinds2: string[] = [];
    for (let i = 0; i < 8; i++) {
      kinds2.push('close');
      jobs2.push(() => api('/api/night-audit/close', {
        method: 'POST', token: mgr, headers: { 'Idempotency-Key': `qa28-s7-close-${i}` },
        body: { date, confirmations: { cashCounted: true, arrivalsReviewed: true, duesReviewed: true }, overrideReason: 'QA28 close race override' }
      }));
      kinds2.push('pay');
      jobs2.push(() => api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa28-s7-nightpay-${i}` },
        body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 20 + i, notes: `QA28 night race pay ${i}` }
      }));
    }
    const storm = await blast('S7b 8x night close vs 8x collect', jobs2);
    assert.equal(storm.filter((x, i) => kinds2[i] === 'close' && x.status === 200).length, 1, 'exactly one night close wins');
    const auditRows = getDb().prepare(
      "SELECT COUNT(*) AS n FROM night_audits WHERE audit_date = ? AND status = 'CLOSED'").get(date) as { n: number };
    assert.equal(Number(auditRows.n), 1);
    const afterClose = await api('/api/payments', {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa28-s7-after-close' }, // manager: DAY_CLOSED, not the shift gate
      body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 10, notes: 'QA28 after close' }
    });
    assert.equal(afterClose.status, 409, 'payment into a closed day refuses');
    assert.match(String(afterClose.json.message || ''), ARABIC);
    assertInvariants();
    console.log(`QA28_STORM_TOTAL ${JSON.stringify({ stormRequests, ms: Math.round(performance.now() - stormStart) })}`);
  } finally { await close(); }
});
