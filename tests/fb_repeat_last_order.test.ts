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
const testDbPath = path.resolve(`./data/kelany-fb-repeat-${Date.now()}.db`);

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
  // Same date window for every test, a different room each time (the
  // availability list shrinks as rooms are booked). Check-in needs the
  // room free RIGHT NOW (not just free for the window) and clean:
  // filter the API's window-free rooms to status AVAILABLE + hk CLEAN
  // in the DB and take the first — this file tests the buffet, not
  // housekeeping. A future date window does NOT work: the room must be
  // free right now for check-in (ROOM_NOT_READY otherwise).
  const base = Date.now();
  const today = new Date(base).toISOString().slice(0, 10);
  const d2 = new Date(base + 2 * 86400000).toISOString().slice(0, 10);
  const avail = await api(`/api/reservations/availability?checkInDate=${today}&checkOutDate=${d2}`, { token: recToken });
  assert.equal(avail.status, 200);
  const rooms = avail.json.rooms as Array<{ id: number }>;
  const db = getDb();
  const ready = rooms.find((r) => {
    const row = db.prepare('SELECT status, hk_status FROM rooms WHERE id = ?').get(r.id) as { status: string; hk_status: string } | undefined;
    return row?.status === 'AVAILABLE' && row?.hk_status === 'CLEAN';
  });
  const roomId = (ready || rooms[0]).id;
  const bkRes = await api('/api/reservations/bookings', {
    method: 'POST', token: recToken,
    body: { primaryGuestId: 1, stays: [{ roomId, checkInDate: today, checkOutDate: d2, guestIds: [1] }] }
  });
  assert.equal(bkRes.status, 201);
  const bookingId = Number(bkRes.json.bookingId);
  const stays = bkRes.json.stays as Array<{ id: number }>;
  const ci = await api(`/api/reservations/stays/${stays[0].id}/check-in`, { method: 'POST', token: recToken, body: {} });
  assert.equal(ci.status, 200, `Check-in failed: ${JSON.stringify(ci.json)}`);
  return { bookingId, stayId: stays[0].id };
}

function menuIdByCode(code: string): number {
  const db = getDb();
  const row = db.prepare('SELECT id FROM menu_items WHERE code = ?').get(code) as { id: number } | undefined;
  assert.ok(row, `no menu item ${code} in seed`);
  return row.id;
}

function stockTotal(sku: string): number {
  const db = getDb();
  const row = db.prepare(
    `SELECT COALESCE(SUM(sb.quantity), 0) AS q FROM stock_balances sb
     JOIN inventory_items ii ON ii.id = sb.item_id WHERE ii.sku = ?`
  ).get(sku) as { q: number };
  return Number(row.q || 0);
}

// Money/stock math is REAL arithmetic: 0.30 deducted twice reads back
// as 0.5999999999999943 — compare rounded to 2dp, like the server does.
const round2 = (n: number) => Math.round(n * 100) / 100;

test('repeat copies the last order exactly; cards carry lastOrder; recipe stock deducted exactly; trial balance stays balanced', async () => {
  const recToken = await loginAs('reception');
  const fbToken = await loginAs('buffet');
  const mgrToken = await loginAs('manager');
  const db = getDb();
  const grillId = 1; // FB-GRILL: RECIPE chicken 0.25kg + rice 0.30kg, sale 290
  const teaMilkId = menuIdByCode('FB-TEA-MILK'); // RECIPE tea 5g + milk 15g + sugar 10g, sale 25
  const { bookingId, stayId } = await checkedInBooking(recToken);

  const before = { chicken: stockTotal('FOOD-CHICK'), rice: stockTotal('FOOD-RICE'), tea: stockTotal('TEA-BLACK'), milk: stockTotal('MILK-POWDER'), sugar: stockTotal('SUGAR') };

  const first = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 'repeat-t1-first' },
    body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: grillId, quantity: 1 }, { menuItemId: teaMilkId, quantity: 2 }] }
  });
  assert.equal(first.status, 201, JSON.stringify(first.json));
  const firstOrderId = Number(first.json.orderId);
  const firstTotal = Number(first.json.totalAmount);
  assert.equal(firstTotal, 290 + 2 * 25, 'grill 290 + 2x tea-milk 25');

  // The guest card now carries the last order (the repeat button's source).
  const cards = await api('/api/fb/cards', { token: fbToken });
  assert.equal(cards.status, 200);
  const card = (cards.json.cards as Array<{ bookingId: number; lastOrder: { orderNumber: string; lines: Array<{ menuItemId: number; quantity: number }> } | null }>).find((c) => c.bookingId === bookingId);
  assert.ok(card?.lastOrder, 'card carries lastOrder');
  assert.equal(card!.lastOrder!.orderNumber, first.json.orderNumber);
  assert.deepEqual(
    card!.lastOrder!.lines.map((l) => [l.menuItemId, l.quantity]),
    [[grillId, 1], [teaMilkId, 2]]
  );

  const repeated = await api('/api/fb/orders/repeat', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 'repeat-t1-repeat' },
    body: { bookingId }
  });
  assert.equal(repeated.status, 201, JSON.stringify(repeated.json));
  assert.notEqual(repeated.json.orderNumber, first.json.orderNumber, 'a new order number');
  assert.equal(repeated.json.repeatedFromOrderNumber, first.json.orderNumber);
  assert.equal(Number(repeated.json.totalAmount), firstTotal, 'same prices, no discount carried over');
  const repLines = await api(`/api/fb/orders/${Number(repeated.json.orderId)}`, { token: fbToken });
  assert.equal(repLines.status, 200);
  assert.deepEqual(
    ((repLines.json.order as { lines: Array<{ menu_item_id: number; quantity: number }> }).lines || []).map((l) => [l.menu_item_id, l.quantity]),
    [[grillId, 1], [teaMilkId, 2]]
  );

  // Recipe stock: original + repeat = 2x one order's deduction, exactly.
  const after = { chicken: stockTotal('FOOD-CHICK'), rice: stockTotal('FOOD-RICE'), tea: stockTotal('TEA-BLACK'), milk: stockTotal('MILK-POWDER'), sugar: stockTotal('SUGAR') };
  assert.equal(round2(before.chicken - after.chicken), 0.5, 'chicken 0.25 x 2 orders');
  assert.equal(round2(before.rice - after.rice), 0.6, 'rice 0.30 x 2 orders');
  assert.equal(round2(before.tea - after.tea), 20, 'tea 5g x 2 cups x 2 orders');
  assert.equal(round2(before.milk - after.milk), 60, 'milk 15g x 2 cups x 2 orders');
  assert.equal(round2(before.sugar - after.sugar), 40, 'sugar 10g x 2 cups x 2 orders');

  // Money: two folio charges, repeated JE balanced, trial balance balanced.
  const folioCount = db.prepare(
    `SELECT COUNT(*) AS c FROM folio_charges WHERE property_id = 1 AND booking_id = ? AND source_module = 'FB_POS'`
  ).get(bookingId) as { c: number };
  assert.equal(Number(folioCount.c), 2, 'one folio charge per order');
  const jeSum = db.prepare('SELECT COALESCE(SUM(debit), 0) AS d, COALESCE(SUM(credit), 0) AS c FROM journal_lines WHERE journal_entry_id = ?').get(Number(repeated.json.journalEntryId)) as { d: number; c: number };
  assert.equal(Number(jeSum.d), Number(jeSum.c), 'repeated order journal balanced');
  assert.ok(Number(jeSum.d) > 0, 'repeated order posted a journal');
  const tb = await api('/api/accounting/trial-balance', { token: mgrToken });
  assert.equal((tb.json.totals as { is_balanced: boolean }).is_balanced, true, 'trial balance balanced after repeat');
  void firstOrderId;
});

test('repeat with no previous order → 404 NO_PREVIOUS_ORDER', async () => {
  const recToken = await loginAs('reception');
  const fbToken = await loginAs('buffet');
  const { bookingId } = await checkedInBooking(recToken);
  const r = await api('/api/fb/orders/repeat', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 'repeat-t2-none' },
    body: { bookingId }
  });
  assert.equal(r.status, 404, JSON.stringify(r.json));
  assert.equal(r.json.error, 'NO_PREVIOUS_ORDER');
});

test('repeat after checkout → 409 GUEST_NOT_CHECKED_IN (same guard as a fresh order)', async () => {
  const recToken = await loginAs('reception');
  const fbToken = await loginAs('buffet');
  const db = getDb();
  const { bookingId, stayId } = await checkedInBooking(recToken);
  const o = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 'repeat-t3-first' },
    body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
  });
  assert.equal(o.status, 201, JSON.stringify(o.json));
  db.prepare("UPDATE stays SET status = 'CHECKED_OUT' WHERE booking_id = ?").run(bookingId);
  const r = await api('/api/fb/orders/repeat', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 'repeat-t3-repeat' },
    body: { bookingId }
  });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(r.json.error, 'GUEST_NOT_CHECKED_IN');
});

test('repeat refuses when the last-order item was deactivated → 409, nothing created', async () => {
  const recToken = await loginAs('reception');
  const fbToken = await loginAs('buffet');
  const mgrToken = await loginAs('manager');
  const db = getDb();
  const { bookingId, stayId } = await checkedInBooking(recToken);
  const o = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 'repeat-t4-first' },
    body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
  });
  assert.equal(o.status, 201, JSON.stringify(o.json));
  const ordersBefore = (db.prepare('SELECT COUNT(*) AS c FROM pos_orders WHERE booking_id = ?').get(bookingId) as { c: number }).c;
  const off = await api('/api/fb/menu/1', { method: 'PATCH', token: mgrToken, body: { isActive: false } });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  const r = await api('/api/fb/orders/repeat', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 'repeat-t4-repeat' },
    body: { bookingId }
  });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(r.json.error, 'REPEAT_ITEM_UNAVAILABLE');
  const ordersAfter = (db.prepare('SELECT COUNT(*) AS c FROM pos_orders WHERE booking_id = ?').get(bookingId) as { c: number }).c;
  assert.equal(ordersAfter, ordersBefore, 'no order created on refused repeat');
  const on = await api('/api/fb/menu/1', { method: 'PATCH', token: mgrToken, body: { isActive: true } });
  assert.equal(on.status, 200, JSON.stringify(on.json));
});

test('RECIPE item with no recipe → 409 RECIPE_MISSING, nothing sold, nothing deducted', async () => {
  const recToken = await loginAs('reception');
  const fbToken = await loginAs('buffet');
  const db = getDb();
  const { bookingId, stayId } = await checkedInBooking(recToken);
  const chickenBefore = stockTotal('FOOD-CHICK');
  const cat = db.prepare('SELECT id FROM menu_categories WHERE property_id = 1 LIMIT 1').get() as { id: number };
  const wh = db.prepare("SELECT id FROM warehouses WHERE property_id = 1 AND department = 'FB' LIMIT 1").get() as { id: number };
  const orphanId = Number(
    db.prepare(
      `INSERT INTO menu_items (property_id, category_id, code, name_ar, name_en, meal_period, sale_price, cost_price, warehouse_id, item_type)
       VALUES (1, ?, 'FB-ORPHAN-RECIPE', 'صنف وصفة بلا وصفة', 'Recipe item without recipe', 'ALL', 50, 10, ?, 'RECIPE')`
    ).run(cat.id, wh.id).lastInsertRowid
  );
  const ordersBefore = (db.prepare('SELECT COUNT(*) AS c FROM pos_orders').get() as { c: number }).c;
  const o = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 'repeat-t5-orphan' },
    body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: orphanId, quantity: 1 }] }
  });
  assert.equal(o.status, 409, JSON.stringify(o.json));
  assert.equal(o.json.error, 'RECIPE_MISSING');
  const ordersAfter = (db.prepare('SELECT COUNT(*) AS c FROM pos_orders').get() as { c: number }).c;
  assert.equal(ordersAfter, ordersBefore, 'no order created for a recipe-less item');
  assert.equal(stockTotal('FOOD-CHICK'), chickenBefore, 'no stock moved');
});

test('shortage → 409 NEGATIVE_STOCK_BLOCKED and NO partial deduction (tea/milk untouched)', async () => {
  const recToken = await loginAs('reception');
  const fbToken = await loginAs('buffet');
  const db = getDb();
  const teaMilkId = menuIdByCode('FB-TEA-MILK');
  const { bookingId, stayId } = await checkedInBooking(recToken);
  // Empty every sugar balance: 2 cups need 20g sugar; 0g on hand.
  const sugar = db.prepare("SELECT id FROM inventory_items WHERE sku = 'SUGAR'").get() as { id: number };
  db.prepare('UPDATE stock_balances SET quantity = 0 WHERE item_id = ?').run(sugar.id);
  const teaBefore = stockTotal('TEA-BLACK');
  const milkBefore = stockTotal('MILK-POWDER');
  const ordersBefore = (db.prepare('SELECT COUNT(*) AS c FROM pos_orders WHERE booking_id = ?').get(bookingId) as { c: number }).c;
  const o = await api('/api/fb/orders', {
    method: 'POST', token: fbToken, headers: { 'Idempotency-Key': 'repeat-t6-short' },
    body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: teaMilkId, quantity: 2 }] }
  });
  assert.equal(o.status, 409, JSON.stringify(o.json));
  assert.equal(o.json.error, 'NEGATIVE_STOCK_BLOCKED');
  assert.match(String(o.json.message || ''), /سكر|الرصيد غير كاف/);
  assert.equal(stockTotal('TEA-BLACK'), teaBefore, 'tea NOT partially deducted');
  assert.equal(stockTotal('MILK-POWDER'), milkBefore, 'milk NOT partially deducted');
  const ordersAfter = (db.prepare('SELECT COUNT(*) AS c FROM pos_orders WHERE booking_id = ?').get(bookingId) as { c: number }).c;
  assert.equal(ordersAfter, ordersBefore, 'no order created on blocked sale');
});
