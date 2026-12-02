import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

let server: http.Server;
let baseUrl: string;
const testDbPath = path.resolve(`./data/kelany-track2-${Date.now()}.db`);

async function api(urlPath: string, options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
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
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  return { status: res.status, json };
}

async function loginAs(username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

test.before(async () => {
  const app = createApp({ dbPath: testDbPath, seed: true });
  server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(testDbPath + suffix)) {
      try { fs.unlinkSync(testDbPath + suffix); } catch { /* ignore */ }
    }
  }
});

async function checkedInBooking(recToken: string) {
  const today = new Date().toISOString().slice(0, 10);
  const d2 = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const avail = await api(`/api/reservations/availability?checkInDate=${today}&checkOutDate=${d2}`, { token: recToken });
  assert.equal(avail.status, 200);
  const rooms = avail.json.rooms as Array<{ id: number }>;
  const bkRes = await api('/api/reservations/bookings', {
    method: 'POST', token: recToken,
    body: { primaryGuestId: 1, stays: [{ roomId: rooms[0].id, checkInDate: today, checkOutDate: d2, guestIds: [1] }] }
  });
  assert.equal(bkRes.status, 201);
  const bookingId = Number(bkRes.json.bookingId);
  const stays = bkRes.json.stays as Array<{ id: number }>;
  const ci = await api(`/api/reservations/stays/${stays[0].id}/check-in`, { method: 'POST', token: recToken, body: {} });
  assert.equal(ci.status, 200);
  return { bookingId, stayId: stays[0].id };
}

function containerId(kind: string): number {
  const db = getDb();
  const row = db.prepare("SELECT id FROM cash_containers WHERE kind = ? AND currency = 'EGP' ORDER BY id LIMIT 1").get(kind) as { id: number } | undefined;
  assert.ok(row, `no ${kind} EGP container in seed`);
  return row.id;
}

test('P0-1: void refuses an order with an APPROVED payment; void with a PENDING payment cancels it and approval is then blocked', async () => {
  const recToken = await loginAs('reception');
  const fbToken = await loginAs('buffet');
  const mgrToken = await loginAs('manager');
  const db = getDb();
  const cashContainer = containerId('CASH');
  const { bookingId, stayId } = await checkedInBooking(recToken);

  // Order 1: pay 100, approve it, then void must refuse 409.
  const o1 = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-void-01' },
    body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
  });
  assert.equal(o1.status, 201, JSON.stringify(o1.json));
  const order1Id = Number(o1.json.orderId);
  const total1 = Number(o1.json.totalAmount);
  assert.equal(total1, 290);
  const pay1 = await api(`/api/fb/orders/${order1Id}/pay`, {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-void-pay-01' },
    body: { amount: 100, containerId: cashContainer, paymentMethod: 'CASH' }
  });
  assert.equal(pay1.status, 201, JSON.stringify(pay1.json));
  const payRow1 = db.prepare('SELECT id, approval_request_id FROM payments WHERE pos_order_id = ?').get(order1Id) as { id: number; approval_request_id: number };
  const approve1 = await api(`/api/approvals/${payRow1.approval_request_id}/decide`, {
    method: 'POST', token: mgrToken, body: { decision: 'APPROVED', reason: 'Track2 test approval' }
  });
  assert.equal(approve1.status, 200, JSON.stringify(approve1.json));
  const voidPaid = await api(`/api/fb/orders/${order1Id}/void`, {
    method: 'POST', token: mgrToken, headers: { 'Idempotency-Key': 't2-void-try-01' },
    body: { reason: 'test void of paid order' }
  });
  assert.equal(voidPaid.status, 409, JSON.stringify(voidPaid.json));
  assert.equal(voidPaid.json.error, 'ORDER_HAS_PAYMENTS');
  const stillThere = db.prepare('SELECT payment_status FROM pos_orders WHERE id = ?').get(order1Id) as { payment_status: string };
  assert.notEqual(stillThere.payment_status, 'VOIDED', 'paid order must NOT be voided');
  const folioCharge = db.prepare("SELECT COUNT(*) AS n FROM folio_charges WHERE source_module = 'FB_POS' AND source_id = ?").get(String(order1Id)) as { n: number };
  assert.equal(folioCharge.n, 1, 'folio charge must survive the refused void');

  // Order 2: pay 50 (pending only), void must succeed and cancel the payment.
  const o2 = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-void-02' },
    body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
  });
  assert.equal(o2.status, 201);
  const order2Id = Number(o2.json.orderId);
  const pay2 = await api(`/api/fb/orders/${order2Id}/pay`, {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-void-pay-02' },
    body: { amount: 50, containerId: cashContainer, paymentMethod: 'CASH' }
  });
  assert.equal(pay2.status, 201);
  const payRow2 = db.prepare('SELECT id, approval_request_id, status FROM payments WHERE pos_order_id = ?').get(order2Id) as { id: number; approval_request_id: number; status: string };
  assert.equal(payRow2.status, 'PENDING_APPROVAL');
  const voidPending = await api(`/api/fb/orders/${order2Id}/void`, {
    method: 'POST', token: mgrToken, headers: { 'Idempotency-Key': 't2-void-try-02' },
    body: { reason: 'test void with pending payment' }
  });
  assert.equal(voidPending.status, 200, JSON.stringify(voidPending.json));
  assert.equal(voidPending.json.cancelledPendingPayments, 1);
  const payAfter = db.prepare('SELECT status FROM payments WHERE id = ?').get(payRow2.id) as { status: string };
  assert.equal(payAfter.status, 'CANCELLED', 'pending payment on a voided order must be cancelled');
  const reqAfter = db.prepare('SELECT status FROM approval_requests WHERE id = ?').get(payRow2.approval_request_id) as { status: string };
  assert.equal(reqAfter.status, 'CANCELLED', 'its approval request must be cancelled too');
  // Approving the cancelled request afterwards must fail.
  const lateApprove = await api(`/api/approvals/${payRow2.approval_request_id}/decide`, {
    method: 'POST', token: mgrToken, body: { decision: 'APPROVED', reason: 'late approval must fail' }
  });
  assert.equal(lateApprove.status, 409);
});

test('P0-2: shift close counts CASH only — card collection does not inflate expected drawer; a real shortage still flags', async () => {
  const fbToken = await loginAs('buffet');
  const mgrToken = await loginAs('manager');
  const db = getDb();
  const cashContainer = containerId('CASH');
  const bankContainer = containerId('BANK');

  // Shift 1: opening 100 + walk-in CASH 290 + credit CARD 290.
  // Old code expected 100+290+290=680 (phantom shortage of 290 when
  // counted 390). Correct expected is 100+290=390, difference 0.
  const open1 = await api('/api/fb/shift/open', { method: 'POST', token: fbToken, body: { openingCash: 100 } });
  assert.equal(open1.status, 201, JSON.stringify(open1.json));
  await sleep(1100);
  const walkIn = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-shift-walkin' },
    body: { orderType: 'WALK_IN', customerName: 'Shift test walk-in', containerId: cashContainer, items: [{ menuItemId: 1, quantity: 1 }] }
  });
  assert.equal(walkIn.status, 201, JSON.stringify(walkIn.json));
  assert.equal(Number(walkIn.json.totalAmount), 290);
  const cc = await api('/api/fb/credit-customers', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-shift-cc' },
    body: { name: 'Shift Card Test', phone: '01000000000', notes: '' }
  });
  assert.equal(cc.status, 201, JSON.stringify(cc.json));
  const ccId = Number(cc.json.id);
  const creditOrder = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-shift-credit-order' },
    body: { orderType: 'CREDIT', creditCustomerId: ccId, items: [{ menuItemId: 1, quantity: 1 }] }
  });
  assert.equal(creditOrder.status, 201, JSON.stringify(creditOrder.json));
  const creditPay = await api(`/api/fb/credit-customers/${ccId}/pay`, {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-shift-credit-pay' },
    body: { amount: 290, containerId: bankContainer, paymentMethod: 'CARD' }
  });
  assert.equal(creditPay.status, 200, JSON.stringify(creditPay.json));

  const close1 = await api('/api/fb/shift/close', { method: 'POST', token: fbToken, body: { countedCash: 390 } });
  assert.equal(close1.status, 200, JSON.stringify(close1.json));
  assert.equal(close1.json.expectedCash, 390, 'expected drawer = opening 100 + cash 290 only');
  assert.equal(close1.json.difference, 0, 'no phantom shortage from the 290 card collection');
  const mb1 = (close1.json as { methodBreakdown: { card: { in: number }; cash: { in: number } } }).methodBreakdown;
  assert.equal(mb1.card.in, 290, 'card 290 must appear in its own per-method figure');
  assert.equal(mb1.cash.in, 290);
  const shift1Id = Number(close1.json.shiftId);
  const notif1 = db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE entity_type = 'FB_SHIFT' AND entity_id = ? AND category = 'CASH_SHORTAGE'").get(String(shift1Id)) as { n: number };
  assert.equal(notif1.n, 0, 'no false CASH_SHORTAGE alert on a balanced shift');

  // Shift 2: opening 0 + walk-in CASH 290, counted 280 → real shortage -10 flags.
  // (Sleep past the second boundary: shift windows compare
  // datetime('now') at second precision, so a shift opened in the
  // same second as the previous shift's last sale would include it.)
  await sleep(1200);
  const open2 = await api('/api/fb/shift/open', { method: 'POST', token: fbToken, body: { openingCash: 0 } });
  assert.equal(open2.status, 201, JSON.stringify(open2.json));
  await sleep(1100);
  const walkIn2 = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-shift-walkin2' },
    body: { orderType: 'WALK_IN', customerName: 'Shift test 2', containerId: cashContainer, items: [{ menuItemId: 1, quantity: 1 }] }
  });
  assert.equal(walkIn2.status, 201);
  const close2 = await api('/api/fb/shift/close', { method: 'POST', token: fbToken, body: { countedCash: 280 } });
  assert.equal(close2.status, 200, JSON.stringify(close2.json));
  assert.equal(close2.json.expectedCash, 290);
  assert.equal(close2.json.difference, -10, 'real shortage of 10 must still flag exactly');
  const shift2Id = Number(close2.json.shiftId);
  const notif2 = db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE entity_type = 'FB_SHIFT' AND entity_id = ? AND category = 'CASH_SHORTAGE'").get(String(shift2Id)) as { n: number };
  assert.equal(notif2.n, 3, 'real shortage must fire one CASH_SHORTAGE alert per audience role (manager/treasurer/accounting)');

  // Trial balance stays balanced after all of the above.
  const accToken = await loginAs('acc_manager');
  const tb = await api('/api/accounting/trial-balance', { token: accToken });
  assert.equal(tb.status, 200, JSON.stringify(tb.json));
  const balanced = (tb.json as { balanced?: boolean }).balanced;
  if (balanced !== undefined) assert.equal(balanced, true);
  void mgrToken;
});
