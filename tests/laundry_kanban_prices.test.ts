import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Laundry item 3 (GAP-ANALYSIS §3 — V1 parity, adapted):
 * - Kanban board per pipeline stage + priority filters/sorting are
 *   front-end views over the existing GET /api/laundry/orders list and
 *   the existing forward-only PATCH status endpoint (tested here).
 * - Prices tab: POST / PATCH / DELETE /api/laundry/services.
 *   A price change only affects NEW orders — old orders keep the
 *   unit_price snapshotted in laundry_order_items. Delete is refused
 *   while any order references the service.
 *
 * Every test boots its own FRESH-SEED app+DB. All values below are
 * synthetic test values (never a real person's data). No migration.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-laundry-item3-${Date.now()}-${bootN}.db`);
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
  return String(res.json.token);
}

function seededBookingId(): number {
  const row = getDb().prepare(`SELECT id FROM bookings WHERE booking_number = 'BK-2026-0001'`).get() as { id: number };
  return row.id;
}

test('laundry prices: seeded services listed with usage counts', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'admin');
    const res = await api('/api/laundry/services', { token });
    assert.equal(res.status, 200);
    const services = res.json.services as Array<{ code: string; price: number; orders_count: number }>;
    assert.ok(services.length >= 2, `expected seeded services, got ${services.length}`);
    assert.ok(services.some((s) => s.code === 'LND-SHIRT' && s.price === 65));
    assert.ok(services.every((s) => typeof s.orders_count === 'number'));
  } finally {
    await close();
  }
});

test('laundry prices: create validates, auto-codes, rejects duplicates; view-only role gets 403', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const laundryToken = await loginAs(api, 'manager');
    const staffToken = await loginAs(api, 'laundry');
    const viewOnlyToken = await loginAs(api, 'fd_manager');

    const bad1 = await api('/api/laundry/services', {
      method: 'POST',
      token: laundryToken,
      body: { nameAr: '', price: 10 }
    });
    assert.equal(bad1.status, 400, 'empty Arabic name must be refused');

    const bad2 = await api('/api/laundry/services', {
      method: 'POST',
      token: laundryToken,
      body: { nameAr: 'غسيل بطانية', price: -5 }
    });
    assert.equal(bad2.status, 400, 'negative price must be refused');

    const forbidden = await api('/api/laundry/services', {
      method: 'POST',
      token: viewOnlyToken,
      body: { nameAr: 'غسيل بطانية', price: 120 }
    });
    assert.equal(forbidden.status, 403, 'laundry.view without laundry.manage must not manage prices');
    assert.equal((await api('/api/laundry/services', { method: 'POST', token: staffToken, body: { nameAr: 'x', price: 1 } })).status, 403, 'laundry staff operate-only must not manage prices');

    const created = await api('/api/laundry/services', {
      method: 'POST',
      token: laundryToken,
      body: { nameAr: 'غسيل بطانية', nameEn: 'Blanket Wash', price: 120, costEstimate: 30 }
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.code, 'LND-CUSTOM-1');

    const dup = await api('/api/laundry/services', {
      method: 'POST',
      token: laundryToken,
      body: { code: 'LND-CUSTOM-1', nameAr: 'مكرر', price: 1 }
    });
    assert.equal(dup.status, 409, 'duplicate code must be refused');
    assert.equal(dup.json.error, 'DUPLICATE_CODE');
  } finally {
    await close();
  }
});

test('laundry prices: price change applies to new orders only; old order keeps its snapshot', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const bookingId = seededBookingId();

    const created = await api('/api/laundry/services', {
      method: 'POST',
      token: admin,
      body: { nameAr: 'غسيل سترة اختبار', nameEn: 'Test Jacket Wash', price: 100 }
    });
    assert.equal(created.status, 201);
    const svcId = Number(created.json.serviceId);

    const order1 = await api('/api/laundry/orders', {
      method: 'POST',
      token: admin,
      body: { bookingId, billingMode: 'ROOM_CHARGE', expectedDeliveryDate: '2026-12-06', items: [{ serviceId: svcId, quantity: 2 }] }
    });
    assert.equal(order1.status, 201, JSON.stringify(order1.json));
    assert.equal(order1.json.totalAmount, 200);

    const patched = await api(`/api/laundry/services/${svcId}`, {
      method: 'PATCH',
      token: admin,
      body: { price: 150 }
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.json));

    const order2 = await api('/api/laundry/orders', {
      method: 'POST',
      token: admin,
      body: { bookingId, billingMode: 'ROOM_CHARGE', expectedDeliveryDate: '2026-12-06', items: [{ serviceId: svcId, quantity: 2 }] }
    });
    assert.equal(order2.status, 201);
    assert.equal(order2.json.totalAmount, 300, 'new order must use the new price');

    const list = await api('/api/laundry/orders', { token: admin });
    const orders = list.json.orders as Array<{ order_number: string; items: Array<{ unit_price: number }> }>;
    const oldOrder = orders.find((o) => o.order_number === order1.json.orderNumber);
    const newOrder = orders.find((o) => o.order_number === order2.json.orderNumber);
    assert.equal(oldOrder?.items[0]?.unit_price, 100, 'old order keeps its snapshotted price');
    assert.equal(newOrder?.items[0]?.unit_price, 150);

    // Trial balance stays balanced after both ROOM_CHARGE postings.
    const tb = await api('/api/accounting/trial-balance', { token: admin });
    assert.equal(tb.status, 200);
    assert.equal((tb.json.totals as { is_balanced: boolean }).is_balanced, true, JSON.stringify(tb.json.totals));
  } finally {
    await close();
  }
});

test('laundry prices: delete unused service; used service refused with 409', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const bookingId = seededBookingId();

    const created = await api('/api/laundry/services', {
      method: 'POST',
      token: admin,
      body: { nameAr: 'خدمة للحذف', price: 50 }
    });
    const svcId = Number(created.json.serviceId);
    const gone = await api(`/api/laundry/services/${svcId}`, { method: 'DELETE', token: admin });
    assert.equal(gone.status, 200, 'unused service must delete');
    const list1 = await api('/api/laundry/services', { token: admin });
    assert.ok(!(list1.json.services as Array<{ id: number }>).some((s) => s.id === svcId));

    const used = await api('/api/laundry/services', {
      method: 'POST',
      token: admin,
      body: { nameAr: 'خدمة مستخدمة', price: 70 }
    });
    const usedId = Number(used.json.serviceId);
    const order = await api('/api/laundry/orders', {
      method: 'POST',
      token: admin,
      body: { bookingId, billingMode: 'ROOM_CHARGE', expectedDeliveryDate: '2026-12-06', items: [{ serviceId: usedId, quantity: 1 }] }
    });
    assert.equal(order.status, 201);
    const blocked = await api(`/api/laundry/services/${usedId}`, { method: 'DELETE', token: admin });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.json.error, 'LAUNDRY_SERVICE_IN_USE');

    const missing = await api('/api/laundry/services/999999', { method: 'DELETE', token: admin });
    assert.equal(missing.status, 404);
  } finally {
    await close();
  }
});

test('laundry pipeline: forward-only transitions with per-step timestamps (Kanban data)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const bookingId = seededBookingId();

    const services = await api('/api/laundry/services', { token: admin });
    const svcId = (services.json.services as Array<{ id: number }>)[0].id;
    const order = await api('/api/laundry/orders', {
      method: 'POST',
      token: admin,
      body: { bookingId, billingMode: 'ROOM_CHARGE', expectedDeliveryDate: '2026-12-06', items: [{ serviceId: svcId, quantity: 1 }] }
    });
    assert.equal(order.status, 201);
    const orderId = Number(order.json.orderId);

    const skip = await api(`/api/laundry/orders/${orderId}/status`, {
      method: 'PATCH',
      token: admin,
      body: { status: 'READY' }
    });
    assert.equal(skip.status, 400, 'RECEIVED must not jump to READY');

    const toProcessing = await api(`/api/laundry/orders/${orderId}/status`, {
      method: 'PATCH',
      token: admin,
      body: { status: 'PROCESSING' }
    });
    assert.equal(toProcessing.status, 200);

    const toReady = await api(`/api/laundry/orders/${orderId}/status`, {
      method: 'PATCH',
      token: admin,
      body: { status: 'READY' }
    });
    assert.equal(toReady.status, 200);

    const back = await api(`/api/laundry/orders/${orderId}/status`, {
      method: 'PATCH',
      token: admin,
      body: { status: 'PROCESSING' }
    });
    assert.equal(back.status, 400, 'pipeline never moves backwards');

    const delivered = await api(`/api/laundry/orders/${orderId}/status`, {
      method: 'PATCH',
      token: admin,
      body: { status: 'DELIVERED' }
    });
    assert.equal(delivered.status, 200);

    const list = await api('/api/laundry/orders', { token: admin });
    const found = (list.json.orders as Array<{ id: number; status: string; processing_at: string | null; ready_at: string | null; delivered_at: string | null }>).find(
      (o) => o.id === orderId
    );
    assert.equal(found?.status, 'DELIVERED');
    assert.ok(found?.processing_at, 'processing step must be stamped');
    assert.ok(found?.ready_at, 'ready step must be stamped');
    assert.ok(found?.delivered_at, 'delivery step must be stamped');

    const afterDelivered = await api(`/api/laundry/orders/${orderId}/status`, {
      method: 'PATCH',
      token: admin,
      body: { status: 'PROCESSING' }
    });
    assert.equal(afterDelivered.status, 400, 'delivered order can never go back');
  } finally {
    await close();
  }
});
