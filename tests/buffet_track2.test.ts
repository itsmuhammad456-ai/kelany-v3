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
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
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

async function checkedInBooking(recToken: string, roomIndex = 0) {
  const base = Date.now();
  const today = new Date(base).toISOString().slice(0, 10);
  const d2 = new Date(base + 2 * 86400000).toISOString().slice(0, 10);
  const avail = await api(`/api/reservations/availability?checkInDate=${today}&checkOutDate=${d2}`, { token: recToken });
  assert.equal(avail.status, 200);
  const rooms = avail.json.rooms as Array<{ id: number }>;
  const bkRes = await api('/api/reservations/bookings', {
    method: 'POST', token: recToken,
    body: { primaryGuestId: 1, stays: [{ roomId: rooms[roomIndex].id, checkInDate: today, checkOutDate: d2, guestIds: [1] }] }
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
  const { bookingId, stayId } = await checkedInBooking(recToken, 0);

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

test('P1-2: posted order edit — reduce qty as cashier, raise total needs manager, payment blocks edit, KOT state moves', async () => {
  const recToken = await loginAs('reception');
  const fbToken = await loginAs('buffet');
  const mgrToken = await loginAs('manager');
  const db = getDb();
  const { bookingId, stayId } = await checkedInBooking(recToken, 1);
  const chicken = () => (db.prepare("SELECT sb.quantity FROM stock_balances sb JOIN inventory_items ii ON ii.id = sb.item_id WHERE ii.sku = 'FOOD-CHICK'").get() as { quantity: number }).quantity;
  const chickenBefore = chicken();
  const o = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-edit-01' },
    body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 2 }] }
  });
  assert.equal(o.status, 201, JSON.stringify(o.json));
  const orderId = Number(o.json.orderId);
  assert.equal(Number(o.json.totalAmount), 580);
  assert.equal(chicken(), chickenBefore - 0.5, 'creation deducts 0.25kg x 2');

  // Cashier reduces qty 2 -> 1: allowed (total goes down), stock comes back.
  const editDown = await api(`/api/fb/orders/${orderId}`, {
    method: 'PATCH', token: fbToken, headers: { 'Idempotency-Key': 't2-edit-down' },
    body: { items: [{ menuItemId: 1, quantity: 1 }] }
  });
  assert.equal(editDown.status, 200, JSON.stringify(editDown.json));
  assert.equal(editDown.json.totalAmount, 290);
  assert.equal(chicken(), chickenBefore - 0.25, 'edit restores 0.25kg then re-deducts 0.25kg');
  const folio = db.prepare("SELECT total_amount FROM folio_charges WHERE source_module = 'FB_POS' AND source_id = ?").get(String(orderId)) as { total_amount: number };
  assert.equal(folio.total_amount, 290, 'folio charge replaced with the new total');

  // Cashier raising the total needs a manager.
  const editUpCashier = await api(`/api/fb/orders/${orderId}`, {
    method: 'PATCH', token: fbToken, headers: { 'Idempotency-Key': 't2-edit-up-cashier' },
    body: { items: [{ menuItemId: 1, quantity: 3 }] }
  });
  assert.equal(editUpCashier.status, 403);
  assert.equal(editUpCashier.json.error, 'ORDER_EDIT_NEEDS_MANAGER');
  const editUpMgr = await api(`/api/fb/orders/${orderId}`, {
    method: 'PATCH', token: mgrToken, headers: { 'Idempotency-Key': 't2-edit-up-mgr' },
    body: { items: [{ menuItemId: 1, quantity: 3 }] }
  });
  assert.equal(editUpMgr.status, 200, JSON.stringify(editUpMgr.json));
  assert.equal(editUpMgr.json.totalAmount, 870);

  // KOT: fetch single order, move ticket state.
  const kot = await api(`/api/fb/orders/${orderId}/kot`, { method: 'PATCH', token: fbToken, body: { status: 'PREPARING' } });
  assert.equal(kot.status, 200);
  assert.equal(kot.json.kotStatus, 'PREPARING');
  const one = await api(`/api/fb/orders/${orderId}`, { token: fbToken });
  assert.equal(one.status, 200);
  assert.equal((one.json.order as { kot_status: string }).kot_status, 'PREPARING');
  assert.equal(((one.json.order as { lines: unknown[] }).lines || []).length, 1);

  // A linked pending payment blocks the edit.
  const cashContainer = containerId('CASH');
  const o2 = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-edit-02' },
    body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
  });
  assert.equal(o2.status, 201);
  const order2Id = Number(o2.json.orderId);
  const pay2 = await api(`/api/fb/orders/${order2Id}/pay`, {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-edit-pay-02' },
    body: { amount: 50, containerId: cashContainer, paymentMethod: 'CASH' }
  });
  assert.equal(pay2.status, 201);
  const editBlocked = await api(`/api/fb/orders/${order2Id}`, {
    method: 'PATCH', token: mgrToken, headers: { 'Idempotency-Key': 't2-edit-blocked' },
    body: { items: [{ menuItemId: 1, quantity: 2 }] }
  });
  assert.equal(editBlocked.status, 409);
  assert.equal(editBlocked.json.error, 'ORDER_HAS_PAYMENTS');
});

test('P1-3 + P2-5: per-order credit/staff pay settles only that order; credit limit refuses over-limit orders', async () => {
  const fbToken = await loginAs('buffet');
  const db = getDb();
  const cashContainer = containerId('CASH');
  // Credit card, two orders of 290 each.
  const cc = await api('/api/fb/credit-customers', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-perorder-cc' },
    body: { name: 'Per-Order Test', phone: '01000000001', notes: '' }
  });
  assert.equal(cc.status, 201);
  const ccId = Number(cc.json.id);
  const mkOrder = async (key: string) => {
    const r = await api('/api/fb/orders', {
      method: 'POST', token: fbToken, headers: { 'Idempotency-Key': key },
      body: { orderType: 'CREDIT', creditCustomerId: ccId, items: [{ menuItemId: 1, quantity: 1 }] }
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    return Number(r.json.orderId);
  };
  const co1 = await mkOrder('t2-perorder-co1');
  const co2 = await mkOrder('t2-perorder-co2');
  const payOne = await api(`/api/fb/credit-customers/${ccId}/pay`, {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-perorder-pay1' },
    body: { amount: 290, containerId: cashContainer, paymentMethod: 'CASH', orderId: co1 }
  });
  assert.equal(payOne.status, 200, JSON.stringify(payOne.json));
  assert.equal(payOne.json.orderSettled, true);
  assert.equal(payOne.json.closed, false, 'card stays open while the second order is unpaid');
  const cardAfter = db.prepare('SELECT status FROM fb_credit_customers WHERE id = ?').get(ccId) as { status: string };
  assert.equal(cardAfter.status, 'OPEN');
  const ord1 = db.prepare('SELECT is_archived, credit_pay_status FROM pos_orders WHERE id = ?').get(co1) as { is_archived: number; credit_pay_status: string };
  assert.equal(ord1.is_archived, 1);
  assert.equal(ord1.credit_pay_status, 'SETTLED');
  const ord2 = db.prepare('SELECT is_archived FROM pos_orders WHERE id = ?').get(co2) as { is_archived: number };
  assert.equal(ord2.is_archived, 0, 'the unpaid order stays open');
  // Overpaying that one order is refused.
  const overpay = await api(`/api/fb/credit-customers/${ccId}/pay`, {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-perorder-over' },
    body: { amount: 10, containerId: cashContainer, paymentMethod: 'CASH', orderId: co1 }
  });
  assert.equal(overpay.status, 409);

  // Staff per-order pay.
  const emp = db.prepare('SELECT id FROM employees WHERE is_active = 1 ORDER BY id LIMIT 1').get() as { id: number };
  const so = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-perorder-staff' },
    body: { orderType: 'STAFF', staffEmployeeId: emp.id, payMode: 'ON_ACCOUNT', items: [{ menuItemId: 1, quantity: 1 }] }
  });
  assert.equal(so.status, 201, JSON.stringify(so.json));
  const staffOrderId = Number(so.json.orderId);
  const staffPay = await api(`/api/fb/staff/${emp.id}/pay`, {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-perorder-staffpay' },
    body: { amount: 290, containerId: cashContainer, paymentMethod: 'CASH', orderId: staffOrderId }
  });
  assert.equal(staffPay.status, 200, JSON.stringify(staffPay.json));
  assert.equal(staffPay.json.orderSettled, true);

  // Credit limit: card capped at 300 takes one 290 order, refuses the next.
  const ccLim = await api('/api/fb/credit-customers', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-limit-cc' },
    body: { name: 'Limited Test', phone: '', notes: '', creditLimit: 300 }
  });
  assert.equal(ccLim.status, 201);
  const limId = Number(ccLim.json.id);
  const limOrder1 = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-limit-o1' },
    body: { orderType: 'CREDIT', creditCustomerId: limId, items: [{ menuItemId: 1, quantity: 1 }] }
  });
  assert.equal(limOrder1.status, 201);
  const limOrder2 = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-limit-o2' },
    body: { orderType: 'CREDIT', creditCustomerId: limId, items: [{ menuItemId: 1, quantity: 1 }] }
  });
  assert.equal(limOrder2.status, 409);
  assert.equal(limOrder2.json.error, 'CREDIT_LIMIT_EXCEEDED');
});

test('P1-6/7: manager range + method flow and exception report', async () => {
  const fbToken = await loginAs('buffet');
  const today = new Date().toISOString().slice(0, 10);
  // QA28 roles: manager/exceptions are fb.manage-gated; operator refused.
  const denied = await api(`/api/fb/manager?from=${today}&to=${today}`, { token: fbToken });
  assert.equal(denied.status, 403, 'buffet operator must not see manager profit view');
  const mgrToken = await loginAs('manager');
  const mgr = await api(`/api/fb/manager?from=${today}&to=${today}`, { token: mgrToken });
  assert.equal(mgr.status, 200, JSON.stringify(mgr.json));
  assert.ok((mgr.json as { methodFlow: unknown }).methodFlow, 'method flow must be present');
  assert.ok((mgr.json as { comparison: unknown }).comparison, 'previous-period comparison must be present');
  assert.equal((mgr.json as { from: string }).from, today);
  const exc = await api(`/api/fb/exceptions?from=${today}&to=${today}`, { token: mgrToken });
  assert.equal(exc.status, 200, JSON.stringify(exc.json));
  const voids = (exc.json as { voidsByUser: Array<{ count: number }> }).voidsByUser;
  assert.ok(voids.reduce((s, v) => s + v.count, 0) >= 1, 'the P0-1 void must appear in the exception report');
});

test('P2-1: card pay honours a chosen allocation (skip the disputed order) and refuses bad allocations', async () => {
  const recToken = await loginAs('reception');
  const fbToken = await loginAs('buffet');
  const cashContainer = containerId('CASH');
  const { bookingId, stayId } = await checkedInBooking(recToken, 2);
  const mk = async (key: string) => {
    const o = await api('/api/fb/orders', {
      method: 'POST', token: fbToken, headers: { 'Idempotency-Key': key },
      body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
    });
    assert.equal(o.status, 201, JSON.stringify(o.json));
    return Number(o.json.orderId);
  };
  const o1 = await mk('t2-alloc-o1');
  const o2 = await mk('t2-alloc-o2');
  // Pay 290 naming ONLY order 2 (order 1 is "disputed" and stays open).
  const pay = await api(`/api/fb/cards/${bookingId}/pay`, {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-alloc-pay' },
    body: { amount: 290, containerId: cashContainer, paymentMethod: 'CASH', allocations: [{ orderId: o2, amount: 290 }] }
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.json));
  assert.equal((pay.json.allocations as Array<{ orderId: number }>)[0].orderId, o2);
  assert.equal(Number(pay.json.remainingAfter), 290);
  // Allocation over an order's remaining -> 409; sum != amount -> 409.
  const over = await api(`/api/fb/cards/${bookingId}/pay`, {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-alloc-over' },
    body: { amount: 100, containerId: cashContainer, paymentMethod: 'CASH', allocations: [{ orderId: o1, amount: 500 }] }
  });
  assert.equal(over.status, 409);
  assert.equal(over.json.error, 'INVALID_ALLOCATIONS');
  const mismatch = await api(`/api/fb/cards/${bookingId}/pay`, {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-alloc-mm' },
    body: { amount: 100, containerId: cashContainer, paymentMethod: 'CASH', allocations: [{ orderId: o1, amount: 50 }] }
  });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.json.error, 'ALLOCATIONS_MISMATCH');
});

test('P2-4: checked-out guests with buffet balance are listed (and a settled one is not)', async () => {
  const recToken = await loginAs('reception');
  const fbToken = await loginAs('buffet');
  const db = getDb();
  const today = new Date().toISOString().slice(0, 10);
  const to = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  const { bookingId, stayId } = await checkedInBooking(recToken, 3);
  const o = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-cod-o1' },
    body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
  });
  assert.equal(o.status, 201, JSON.stringify(o.json));
  // Simulate checkout (the API checkout would also settle folios; the
  // report's job is the buffet balance left behind).
  db.prepare("UPDATE bookings SET status = 'CHECKED_OUT' WHERE id = ?").run(bookingId);
  const rep = await api(`/api/fb/reports/checked-out-due?from=${today}&to=${to}`, { token: fbToken });
  assert.equal(rep.status, 200, JSON.stringify(rep.json));
  const guests = rep.json.guests as Array<{ bookingId: number; remaining: number }>;
  const mine = guests.find((g) => g.bookingId === bookingId);
  assert.ok(mine, 'checked-out guest with an open buffet order must be listed');
  assert.equal(mine.remaining, 290);
  assert.equal(Number(rep.json.totalRemaining) >= 290, true);
});

test('P2-7/8: manager response carries tomorrow\'s demand forecast; quick-picks lists today\'s most-ordered items', async () => {
  const fbToken = await loginAs('buffet');
  const today = new Date().toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const mgrToken = await loginAs('manager');
  const mgr = await api(`/api/fb/manager?from=${today}&to=${today}`, { token: mgrToken });
  assert.equal(mgr.status, 200, JSON.stringify(mgr.json));
  const forecast = mgr.json.forecast as { date: string; covers: number; rooms: number; arrivals: number };
  assert.ok(forecast, 'forecast must be present');
  assert.equal(forecast.date, tomorrow);
  assert.ok(Number(forecast.covers) >= 0 && Number(forecast.rooms) >= 0);
  const pl = mgr.json.purchaseList as Array<{ forecast_qty: number }>;
  assert.ok(Array.isArray(pl) && pl.every((p) => typeof p.forecast_qty === 'number'), 'every purchase-list row carries forecast_qty');
  const picks = await api('/api/fb/quick-picks', { token: fbToken });
  assert.equal(picks.status, 200, JSON.stringify(picks.json));
  const list = picks.json.picks as Array<{ id: number; qtyToday: number }>;
  assert.ok(list.some((p) => p.id === 1 && p.qtyToday >= 1), 'grilled chicken (ordered today) must appear in quick-picks');
});

test('P2-2: >10% discount submits as a manager-approval draft (no order/stock/JE until approved); approval creates it', async () => {
  const recToken = await loginAs('reception');
  const fbToken = await loginAs('buffet');
  const mgrToken = await loginAs('manager');
  const db = getDb();
  const { bookingId, stayId } = await checkedInBooking(recToken, 4);
  const ordersBefore = (db.prepare("SELECT COUNT(*) AS n FROM pos_orders WHERE booking_id = ?").get(bookingId) as { n: number }).n;
  const chickenBefore = (db.prepare("SELECT COALESCE(SUM(sb.quantity), 0) AS q FROM stock_balances sb JOIN inventory_items ii ON ii.id = sb.item_id WHERE ii.sku = 'FOOD-CHICK'").get() as { q: number }).q;
  // 2 x grilled chicken = 580; discount 100 is >10% (58) and the
  // cashier has no fb.manage -> 202 draft, NOT a 403, NOT an order.
  const draft = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-disc-draft' },
    body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 2 }], discountAmount: 100, discountReason: 'ضيف دائم — خصم مناسبة' }
  });
  assert.equal(draft.status, 202, JSON.stringify(draft.json));
  assert.equal(draft.json.pendingApproval, true);
  assert.ok(String(draft.json.requestNumber || '').startsWith('APR'), 'draft must carry an approval request number');
  const ordersAfterDraft = (db.prepare("SELECT COUNT(*) AS n FROM pos_orders WHERE booking_id = ?").get(bookingId) as { n: number }).n;
  assert.equal(ordersAfterDraft, ordersBefore, 'a draft must not create an order');
  const chickenAfterDraft = (db.prepare("SELECT COALESCE(SUM(sb.quantity), 0) AS q FROM stock_balances sb JOIN inventory_items ii ON ii.id = sb.item_id WHERE ii.sku = 'FOOD-CHICK'").get() as { q: number }).q;
  assert.equal(chickenAfterDraft, chickenBefore, 'a draft must not deduct stock');
  // No reason -> 400 even for a draft.
  const noReason = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-disc-noreason' },
    body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }], discountAmount: 50 }
  });
  assert.equal(noReason.status, 400);
  // The manager approves the draft in the Approvals Center: the
  // order is created now, total 480, stock deducted, JE posted.
  const reqRow = db.prepare("SELECT id FROM approval_requests WHERE operation_type = 'FB_ORDER_DISCOUNT' ORDER BY id DESC LIMIT 1").get() as { id: number };
  const approve = await api(`/api/approvals/${reqRow.id}/decide`, {
    method: 'POST', token: mgrToken, body: { decision: 'APPROVED', reason: 'موافق — ضيف دائم' }
  });
  assert.equal(approve.status, 200, JSON.stringify(approve.json));
  const created = db.prepare("SELECT id, total_amount, discount_amount, journal_entry_id FROM pos_orders WHERE booking_id = ? ORDER BY id DESC LIMIT 1").get(bookingId) as { id: number; total_amount: number; discount_amount: number; journal_entry_id: number | null };
  assert.equal(created.total_amount, 480);
  assert.equal(created.discount_amount, 100);
  assert.ok(created.journal_entry_id, 'approved draft must post a journal entry');
  const chickenAfter = (db.prepare("SELECT COALESCE(SUM(sb.quantity), 0) AS q FROM stock_balances sb JOIN inventory_items ii ON ii.id = sb.item_id WHERE ii.sku = 'FOOD-CHICK'").get() as { q: number }).q;
  assert.equal(Number((chickenBefore - chickenAfter).toFixed(2)), 0.5, 'approval must deduct 0.5kg chicken for 2 grills');
  // A manager posting the same discount directly still works (201).
  const direct = await api('/api/fb/orders', {
    method: 'POST', token: mgrToken, headers: { 'Idempotency-Key': 't2-disc-direct' },
    body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }], discountAmount: 100, discountReason: 'مدير مباشرة' }
  });
  assert.equal(direct.status, 201, JSON.stringify(direct.json));
  assert.equal(Number(direct.json.totalAmount), 190);
});

test('P2-10: partial refund is capped at collected, needs a reason, and reduces the order paid only after manager approval', async () => {
  const recToken = await loginAs('reception');
  const fbToken = await loginAs('buffet');
  const mgrToken = await loginAs('manager');
  const db = getDb();
  const cashContainer = containerId('CASH');
  const { bookingId, stayId } = await checkedInBooking(recToken, 5);
  const o = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-ref-o1' },
    body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
  });
  assert.equal(o.status, 201, JSON.stringify(o.json));
  const orderId = Number(o.json.orderId);
  const pay = await api(`/api/fb/orders/${orderId}/pay`, {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-ref-pay' },
    body: { amount: 290, containerId: cashContainer, paymentMethod: 'CASH' }
  });
  assert.equal(pay.status, 201, JSON.stringify(pay.json));
  const payRow = db.prepare('SELECT approval_request_id FROM payments WHERE pos_order_id = ? AND direction = ?').get(orderId, 'INBOUND') as { approval_request_id: number };
  const approvePay = await api(`/api/approvals/${payRow.approval_request_id}/decide`, {
    method: 'POST', token: mgrToken, body: { decision: 'APPROVED', reason: 'test' }
  });
  assert.equal(approvePay.status, 200, JSON.stringify(approvePay.json));
  const paidOf = (id: number) => {
    const cards = api(`/api/fb/cards`, { token: fbToken });
    return cards.then((c) => {
      const all = (c.json as { cards: Array<{ bookingId: number; openOrders: Array<{ id: number; paid_amount: number }>; archivedOrders: Array<{ id: number; paid_amount: number }> }> }).cards;
      const card = all.find((x) => x.bookingId === bookingId);
      const ord = card?.openOrders.find((x) => x.id === id) || card?.archivedOrders.find((x) => x.id === id);
      return Number(ord?.paid_amount ?? -1);
    });
  };
  assert.equal(await paidOf(orderId), 290);
  // No reason -> 400; over the collected amount -> 409.
  const noReason = await api(`/api/fb/orders/${orderId}/refund`, {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-ref-nr' },
    body: { amount: 50, containerId: cashContainer, paymentMethod: 'CASH' }
  });
  assert.equal(noReason.status, 400);
  const over = await api(`/api/fb/orders/${orderId}/refund`, {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-ref-over' },
    body: { amount: 291, reason: 'too much', containerId: cashContainer, paymentMethod: 'CASH' }
  });
  assert.equal(over.status, 409);
  assert.equal(over.json.error, 'REFUND_EXCEEDS_COLLECTED');
  // Refund 100: recorded pending approval; paid stays 290 until approval.
  const ref = await api(`/api/fb/orders/${orderId}/refund`, {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-ref-100' },
    body: { amount: 100, reason: 'طبق خاطئ', containerId: cashContainer, paymentMethod: 'CASH' }
  });
  assert.equal(ref.status, 201, JSON.stringify(ref.json));
  assert.equal(ref.json.pendingApproval, true);
  assert.equal(Number(ref.json.refundableAfter), 190);
  assert.equal(await paidOf(orderId), 290, 'a pending refund must not reduce paid yet');
  // A second refund while the first is pending is capped at 190.
  const second = await api(`/api/fb/orders/${orderId}/refund`, {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 't2-ref-2nd' },
    body: { amount: 200, reason: 'second', containerId: cashContainer, paymentMethod: 'CASH' }
  });
  assert.equal(second.status, 409);
  // Approve the refund: the seed REFUND rule needs TWO levels
  // (front-desk manager, then accounting manager) — money out is
  // deliberately harder than money in. After level 2, paid drops to
  // 190, the folio due rises again, and the trial balance stays
  // balanced (the JE is Dr AR / Cr cash).
  const refRow = db.prepare("SELECT approval_request_id FROM payments WHERE pos_order_id = ? AND direction = 'REFUND'").get(orderId) as { approval_request_id: number };
  const approveRef1 = await api(`/api/approvals/${refRow.approval_request_id}/decide`, {
    method: 'POST', token: mgrToken, body: { decision: 'APPROVED', reason: 'موافق' }
  });
  assert.equal(approveRef1.status, 200, JSON.stringify(approveRef1.json));
  assert.equal(approveRef1.json.executed, false, 'a REFUND needs a second approval level');
  const accToken = await loginAs('acc_manager');
  const approveRef = await api(`/api/approvals/${refRow.approval_request_id}/decide`, {
    method: 'POST', token: accToken, body: { decision: 'APPROVED', reason: 'موافق — محاسبة' }
  });
  assert.equal(approveRef.status, 200, JSON.stringify(approveRef.json));
  assert.equal(approveRef.json.executed, true);
  assert.equal(await paidOf(orderId), 190);
  const je = db.prepare("SELECT id FROM journal_entries WHERE source_module = 'PAYMENTS' AND source_id = (SELECT id FROM payments WHERE pos_order_id = ? AND direction = 'REFUND')").get(orderId) as { id: number } | undefined;
  assert.ok(je, 'approved refund must post a journal entry');
  const jeSum = db.prepare('SELECT COALESCE(SUM(debit), 0) AS d, COALESCE(SUM(credit), 0) AS c FROM journal_lines WHERE journal_entry_id = ?').get(je.id) as { d: number; c: number };
  assert.equal(Number(jeSum.d.toFixed(2)), Number(jeSum.c.toFixed(2)), 'refund journal must balance');
  assert.equal(Number(jeSum.d.toFixed(2)), 100);
});
