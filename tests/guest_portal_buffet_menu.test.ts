import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Guest-portal buffet = the real buffet menu (menu_items), one list:
 * a price change / deactivation / new item in the buffet reflects on
 * the guest page immediately, a sold-out (stock-empty) item shows
 * unavailable and cannot be ordered, the price freezes on the order
 * lines at order time, and the order lands on the room account with
 * stock deducted + a buffet-department alert. Synthetic seed only.
 */

let bootN = 0;

async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-portal-buffet-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const api = async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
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
  const login = async (u: string) => {
    const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
    assert.equal(r.status, 200, `login ${u}`);
    // Shift gate (2026-12-28): receptionist writes need his open shift.
    if (u === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((r.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
    return String(r.json.token);
  };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup race */ }
      }
    }
  };
  return { api, login, close, baseUrl };
}

test('portal buffet menu mirrors the real menu: price, off switch, sold out, frozen price', async () => {
  const { api, login, close, baseUrl } = await bootFresh();
  try {
    const rec = await login('reception');
    const buffet = await login('buffet');
    const stays = await api('/api/guest-portal/stays', { token: rec });
    const stay = stays.json.stays[0];
    const issued = await api('/api/guest-portal/tokens', {
      method: 'POST', token: rec, body: { stayId: stay.stayId, origin: baseUrl }
    });
    const token = new URL(issued.json.link).searchParams.get('token') || '';
    const portal = () => api(`/api/public/guest-portal?token=${encodeURIComponent(token)}`);
    const db = getDb();

    const first = await portal();
    assert.ok(first.json.menu.length > 0, 'menu listed');
    const coffee = first.json.menu.find((m: any) => m.nameAr === 'بن');
    assert.ok(coffee, 'seed coffee on guest menu');
    assert.equal(coffee.price, 60);
    assert.equal(coffee.available, true, 'NON_STOCK item available');

    // Price change in the buffet reflects immediately.
    await db.prepare("UPDATE menu_items SET sale_price = 70 WHERE code = 'FB-COFFEE'").run();
    const repriced = await portal();
    assert.equal(repriced.json.menu.find((m: any) => m.id === coffee.id).price, 70);

    // Order at 70 → frozen on the order line even after a later change.
    const buffetService = repriced.json.services.find((s: any) => s.kind === 'BUFFET_MENU');
    const order = await api('/api/public/guest-portal/requests', {
      method: 'POST',
      body: { token, serviceId: buffetService.id, type: buffetService.code, items: [{ menuItemId: coffee.id, quantity: 2 }] }
    });
    assert.equal(order.status, 201, JSON.stringify(order.json));
    assert.equal(order.json.request.amount, 140);
    await db.prepare("UPDATE menu_items SET sale_price = 999 WHERE code = 'FB-COFFEE'").run();
    const line = await db.prepare(
      'SELECT pol.unit_price FROM pos_order_lines pol JOIN pos_orders po ON po.id = pol.pos_order_id WHERE po.booking_id = ? ORDER BY pol.id DESC LIMIT 1'
    ).get(stay.bookingId ?? 0) as { unit_price: number } | undefined;
    // bookingId may not ride on the stays payload; fall back to the
    // newest line overall (this fresh DB has only our order).
    const frozen = line || await db.prepare(
      'SELECT unit_price FROM pos_order_lines ORDER BY id DESC LIMIT 1'
    ).get() as { unit_price: number };
    assert.equal(Number(frozen.unit_price), 70, 'price frozen at order time');

    // Buffet department got the alert.
    const alerts = await api('/api/guest-portal/alerts', { token: buffet });
    assert.ok(alerts.json.alerts.some((a: any) => a.department === 'BUFFET'),
      'buffet staff alerted about the guest order');

    // Deactivation hides it from the guest menu AND blocks ordering
    // it directly (the order core refuses inactive items).
    await db.prepare("UPDATE menu_items SET is_active = ? WHERE code = 'FB-COFFEE'").run(false);
    const afterOff = await portal();
    assert.ok(!afterOff.json.menu.some((m: any) => m.id === coffee.id), 'inactive item hidden');
    const blocked = await api('/api/public/guest-portal/requests', {
      method: 'POST',
      body: { token, serviceId: buffetService.id, type: buffetService.code, items: [{ menuItemId: coffee.id, quantity: 1 }] }
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.error, 'PORTAL_ITEM_UNAVAILABLE');

    // Sold out: a STOCK item with empty balance shows unavailable
    // and ordering it is refused guest-side with a clear message.
    const teaBag = await db.prepare("SELECT id, inventory_item_id FROM menu_items WHERE code = 'FB-TEA-BAG'").get() as
      { id: number; inventory_item_id: number };
    await db.prepare('UPDATE stock_balances SET quantity = 0 WHERE item_id = ?').run(teaBag.inventory_item_id);
    const soldOut = await portal();
    const tea = soldOut.json.menu.find((m: any) => m.id === teaBag.id);
    assert.ok(tea, 'sold-out item still listed (shown as نفد)');
    assert.equal(tea.available, false);
    assert.equal(tea.availableQty, 0);
    const teaOrder = await api('/api/public/guest-portal/requests', {
      method: 'POST',
      body: { token, serviceId: buffetService.id, type: buffetService.code, items: [{ menuItemId: teaBag.id, quantity: 1 }] }
    });
    assert.equal(teaOrder.status, 409);
    assert.equal(teaOrder.json.error, 'PORTAL_ITEM_UNAVAILABLE');

    // Restock 3 → availableQty 3, order of 2 deducts stock.
    await db.prepare(
      `UPDATE stock_balances SET quantity = 3 WHERE item_id = ? AND warehouse_id IN
         (SELECT id FROM warehouses WHERE department = 'FB')`
    ).run(teaBag.inventory_item_id);
    const restocked = await portal();
    assert.equal(restocked.json.menu.find((m: any) => m.id === teaBag.id).availableQty >= 3, true);
    const teaOk = await api('/api/public/guest-portal/requests', {
      method: 'POST',
      body: { token, serviceId: buffetService.id, type: buffetService.code, items: [{ menuItemId: teaBag.id, quantity: 2 }] }
    });
    assert.equal(teaOk.status, 201, JSON.stringify(teaOk.json));
    const bal = await db.prepare(
      `SELECT COALESCE(SUM(sb.quantity),0) AS q FROM stock_balances sb
       JOIN warehouses w ON w.id = sb.warehouse_id
       WHERE sb.item_id = ? AND w.department = 'FB'`
    ).get(teaBag.inventory_item_id) as { q: number };
    assert.ok(Number(bal.q) < 3, 'stock deducted by the guest order');
  } finally {
    await close();
  }
});
