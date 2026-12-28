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
 * Guest service portal QR (migration 088) — per-stay token, service
 * cards routed to departments, DND flag, paid buffet order on the
 * room account, SOS, anti-flood, link death at checkout, department
 * scoping. Synthetic seed data only.
 */

let bootN = 0;

async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-guest-portal-${Date.now()}-${bootN}.db`);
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

function tokenFromLink(link: string): string {
  return new URL(link).searchParams.get('token') || '';
}

test('guest portal: issue QR, requests route to departments, status flows back to guest', async () => {
  const { api, login, close, baseUrl } = await bootFresh();
  try {
    const rec = await login('reception');
    const hk = await login('housekeeping');
    const buffet = await login('buffet');
    const mgr = await login('manager');

    const stays = await api('/api/guest-portal/stays', { token: rec });
    assert.equal(stays.status, 200, JSON.stringify(stays.json));
    assert.ok(stays.json.stays.length >= 2, 'seed has checked-in stays');
    const stay = stays.json.stays[0];

    // Buffet staff cannot issue links.
    const forbidden = await api('/api/guest-portal/tokens', {
      method: 'POST', token: buffet, body: { stayId: stay.stayId, origin: baseUrl }
    });
    assert.equal(forbidden.status, 403);

    const issued = await api('/api/guest-portal/tokens', {
      method: 'POST', token: rec, body: { stayId: stay.stayId, origin: baseUrl }
    });
    assert.equal(issued.status, 201, JSON.stringify(issued.json));
    assert.ok(String(issued.json.qrDataUrl).startsWith('data:image/png'));
    const token = tokenFromLink(issued.json.link);
    assert.equal(token.length, 43);

    // Public page: no login, guide empty until manager fills it.
    const pub = await api(`/api/public/guest-portal?token=${token}`);
    assert.equal(pub.status, 200, JSON.stringify(pub.json));
    assert.equal(pub.json.roomNumber, stay.roomNumber);
    assert.equal(pub.json.dndActive, false);
    assert.ok(pub.json.menu.length > 0, 'buffet menu listed');
    assert.equal(pub.json.guide.wifiName, '');

    // Manager fills the guide; guest sees it.
    const guide = await api('/api/guest-portal/guide-settings', {
      method: 'PUT', token: mgr,
      body: { wifiName: 'Kelany-Guest', wifiPassword: 'test-wifi', buffetTimes: 'الإفطار 7–10', frontDeskPhone: '100', infoAr: 'أهلاً بيك', infoEn: 'Welcome' }
    });
    assert.equal(guide.status, 200, JSON.stringify(guide.json));
    const pub2 = await api(`/api/public/guest-portal?token=${token}`);
    assert.equal(pub2.json.guide.wifiName, 'Kelany-Guest');

    // Cleaning request → housekeeping queue + HK task linked.
    const clean = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token, type: 'CLEANING_NOW' }
    });
    assert.equal(clean.status, 201, JSON.stringify(clean.json));
    assert.equal(clean.json.request.department, 'HOUSEKEEPING');
    assert.equal(clean.json.request.status, 'NEW');
    const cleanId = clean.json.request.id;

    // Duplicate open request of same type is refused in Arabic.
    const dup = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token, type: 'CLEANING_NOW' }
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error, 'PORTAL_DUPLICATE_OPEN');

    // DND on/off flag.
    const dnd = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token, type: 'DND_ON' }
    });
    assert.equal(dnd.status, 201);
    const pub3 = await api(`/api/public/guest-portal?token=${token}`);
    assert.equal(pub3.json.dndActive, true);
    const dndOff = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token, type: 'DND_OFF' }
    });
    assert.equal(dndOff.status, 201);
    const pub4 = await api(`/api/public/guest-portal?token=${token}`);
    assert.equal(pub4.json.dndActive, false);

    // Maintenance needs details; with details it opens a ticket.
    const maintBad = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token, type: 'MAINTENANCE' }
    });
    assert.equal(maintBad.status, 400);
    const maint = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token, type: 'MAINTENANCE', details: 'التكييف بيطلع صوت' }
    });
    assert.equal(maint.status, 201, JSON.stringify(maint.json));
    assert.equal(maint.json.request.department, 'MAINTENANCE');
    const db = getDb();
    const ticket = await db.prepare("SELECT ticket_number FROM maintenance_requests WHERE title LIKE '%بوابة النزيل%'").get() as { ticket_number: string } | undefined;
    assert.ok(ticket, 'maintenance ticket created');

    // Late checkout is a request, never automatic.
    const late = await api('/api/public/guest-portal/requests', {
      method: 'POST',
      body: { token, type: 'LATE_CHECKOUT', scheduledAt: new Date(Date.now() + 86400000).toISOString() }
    });
    assert.equal(late.status, 201);
    assert.equal(late.json.request.department, 'FRONT_DESK');

    // Paid buffet order charges the room account via pos_orders.
    const coffee = pub.json.menu.find((m: any) => m.price === 60) || pub.json.menu[0];
    const order = await api('/api/public/guest-portal/requests', {
      method: 'POST',
      body: { token, type: 'BUFFET_ORDER', items: [{ menuItemId: coffee.id, quantity: 2 }] }
    });
    assert.equal(order.status, 201, JSON.stringify(order.json));
    assert.equal(order.json.request.department, 'BUFFET');
    assert.equal(order.json.request.amount, coffee.price * 2);
    const pos = await db.prepare("SELECT payment_status, total_amount FROM pos_orders WHERE order_type = 'ROOM_CHARGE' ORDER BY id DESC LIMIT 1").get() as { payment_status: string; total_amount: number };
    assert.equal(pos.payment_status, 'CHARGED_TO_ROOM');
    assert.equal(Number(pos.total_amount), coffee.price * 2);

    // Buffet order cannot be cancelled by the guest.
    const cancelOrder = await api(`/api/public/guest-portal/requests/${order.json.request.id}/cancel`, {
      method: 'POST', body: { token }
    });
    assert.equal(cancelOrder.status, 409);

    // Manager message is management-only: reception board must not see it.
    const msg = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token, type: 'MANAGER_MESSAGE', details: 'شكوى اختبارية' }
    });
    assert.equal(msg.status, 201);
    const recBoard = await api('/api/guest-portal/requests?status=all', { token: rec });
    assert.equal(recBoard.status, 200);
    assert.ok(!recBoard.json.requests.some((r: any) => r.type === 'MANAGER_MESSAGE'), 'reception cannot read management messages');
    const mgrBoard = await api('/api/guest-portal/requests?status=all', { token: mgr });
    assert.ok(mgrBoard.json.requests.some((r: any) => r.type === 'MANAGER_MESSAGE'));

    // Housekeeping sees only its department and can advance status.
    const hkBoard = await api('/api/guest-portal/requests', { token: hk });
    assert.ok(hkBoard.json.requests.length > 0);
    assert.ok(hkBoard.json.requests.every((r: any) => r.department === 'HOUSEKEEPING'));
    const advance = await api(`/api/guest-portal/requests/${cleanId}/status`, {
      method: 'POST', token: hk, body: { status: 'IN_PROGRESS' }
    });
    assert.equal(advance.status, 200, JSON.stringify(advance.json));
    // Housekeeping cannot touch a front-desk request.
    const cross = await api(`/api/guest-portal/requests/${late.json.request.id}/status`, {
      method: 'POST', token: hk, body: { status: 'DONE' }
    });
    assert.equal(cross.status, 403);

    // Guest sees the new status in «طلباتي».
    const pub5 = await api(`/api/public/guest-portal?token=${token}`);
    const seen = pub5.json.requests.find((r: any) => r.id === cleanId);
    assert.equal(seen.status, 'IN_PROGRESS');

    // SOS reaches the board counts.
    const sos = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token, type: 'SOS', details: 'اختبار طوارئ' }
    });
    assert.equal(sos.status, 201);
    const recBoard2 = await api('/api/guest-portal/requests', { token: rec });
    assert.equal(recBoard2.json.counts.sos, 1);

    // Another stay's token cannot cancel this stay's request.
    const stay2 = stays.json.stays[1];
    const issued2 = await api('/api/guest-portal/tokens', {
      method: 'POST', token: rec, body: { stayId: stay2.stayId, origin: baseUrl }
    });
    const token2 = tokenFromLink(issued2.json.link);
    const crossCancel = await api(`/api/public/guest-portal/requests/${cleanId}/cancel`, {
      method: 'POST', body: { token: token2 }
    });
    assert.equal(crossCancel.status, 404);

    // Re-issuing rotates: old link dies.
    const reissued = await api('/api/guest-portal/tokens', {
      method: 'POST', token: rec, body: { stayId: stay.stayId, origin: baseUrl }
    });
    const token3 = tokenFromLink(reissued.json.link);
    assert.notEqual(token3, token);
    const oldLink = await api(`/api/public/guest-portal?token=${token}`);
    assert.equal(oldLink.status, 404);

    // Checkout kills the link (410 Arabic).
    await db.prepare("UPDATE stays SET status = 'CHECKED_OUT' WHERE id = ?").run(stay.stayId);
    const dead = await api(`/api/public/guest-portal?token=${token3}`);
    assert.equal(dead.status, 410);
    assert.equal(dead.json.error, 'PORTAL_LINK_EXPIRED');
  } finally {
    await close();
  }
});

test('guest portal: anti-flood open cap and invalid token', async () => {
  const { api, login, close, baseUrl } = await bootFresh();
  try {
    const rec = await login('reception');
    const stays = await api('/api/guest-portal/stays', { token: rec });
    const stay = stays.json.stays[0];
    const issued = await api('/api/guest-portal/tokens', {
      method: 'POST', token: rec, body: { stayId: stay.stayId, origin: baseUrl }
    });
    const token = tokenFromLink(issued.json.link);

    const bad = await api('/api/public/guest-portal?token=not-a-token');
    assert.equal(bad.status, 404);

    const types = ['TOWELS', 'WATER', 'TOILETRIES', 'CHARGER', 'PILLOW_BLANKET', 'LUGGAGE', 'CLEANING_NOW', 'DND_ON'];
    for (const type of types) {
      const r = await api('/api/public/guest-portal/requests', { method: 'POST', body: { token, type } });
      assert.equal(r.status, 201, `${type}: ${JSON.stringify(r.json)}`);
    }
    const when = new Date(Date.now() + 3600000).toISOString();
    for (const [type, extra] of [
      ['EXTEND_STAY', { details: 'عايز أمدد ليلة' }],
      ['WAKEUP', { scheduledAt: when }],
      ['TAXI', { scheduledAt: when, details: 'المطار' }],
      ['LATE_CHECKOUT', { scheduledAt: when }]
    ] as const) {
      const r = await api('/api/public/guest-portal/requests', { method: 'POST', body: { token, type, ...extra } });
      assert.equal(r.status, 201, `${type}: ${JSON.stringify(r.json)}`);
    }
    // 12 open now — the next one hits the cap.
    const over = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token, type: 'MANAGER_MESSAGE', details: 'رسالة' }
    });
    assert.equal(over.status, 429);
    assert.equal(over.json.error, 'PORTAL_TOO_MANY_OPEN');
  } finally {
    await close();
  }
});
