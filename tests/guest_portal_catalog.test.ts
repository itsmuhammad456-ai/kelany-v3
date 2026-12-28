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
 * Guest portal service catalog (migration 089) — manager-editable
 * services: add/edit/deactivate/archive/reorder, paid service with
 * frozen price on the room account, specials deactivatable only.
 * Synthetic seed data only.
 */

let bootN = 0;

async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-guest-catalog-${Date.now()}-${bootN}.db`);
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


test('guest portal catalog: manager adds paid service, guest orders, price frozen, deactivate/archive/reorder', async () => {
  const { api, login, close, baseUrl } = await bootFresh();
  try {
    const rec = await login('reception');
    const mgr = await login('manager');

    // Non-manager cannot manage or even read the catalog admin list.
    const forbidden = await api('/api/guest-portal/services', { token: rec });
    assert.equal(forbidden.status, 403);
    const forbiddenCreate = await api('/api/guest-portal/services', {
      method: 'POST', token: rec, body: { nameAr: 'خدمة ممنوعة' }
    });
    assert.equal(forbiddenCreate.status, 403);

    // Seeded approved services are all there and editable.
    const list = await api('/api/guest-portal/services', { token: mgr });
    assert.equal(list.status, 200, JSON.stringify(list.json));
    assert.ok(list.json.services.length >= 17, 'seed catalog');
    assert.ok(list.json.services.some((s: any) => s.kind === 'SOS'));
    assert.ok(list.json.services.some((s: any) => s.kind === 'BUFFET_MENU'));

    // Manager adds a paid service the hotel actually offers.
    const created = await api('/api/guest-portal/services', {
      method: 'POST', token: mgr,
      body: {
        nameAr: 'غسيل وكي', nameEn: 'Laundry & ironing', descriptionAr: 'يرجع في نفس اليوم',
        icon: 'shirt', color: 'sky', department: 'HOUSEKEEPING',
        isPaid: true, price: 50, maxQuantity: 5, needsNote: false
      }
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const laundry = created.json.service;
    assert.equal(laundry.price, 50);

    // Paid service without a price is refused in Arabic.
    const badPrice = await api('/api/guest-portal/services', {
      method: 'POST', token: mgr, body: { nameAr: 'خدمة بلا سعر', isPaid: true, price: 0 }
    });
    assert.equal(badPrice.status, 400);
    assert.equal(badPrice.json.error, 'PORTAL_SERVICE_PRICE_INVALID');

    // Guest sees it, orders 2 — frozen amount on the room account.
    const stays = await api('/api/guest-portal/stays', { token: rec });
    const stay = stays.json.stays[0];
    const issued = await api('/api/guest-portal/tokens', {
      method: 'POST', token: rec, body: { stayId: stay.stayId, origin: baseUrl }
    });
    const token = tokenFromLink(issued.json.link);
    const pub = await api(`/api/public/guest-portal?token=${encodeURIComponent(token)}`);
    assert.equal(pub.status, 200);
    const seen = pub.json.services.find((s: any) => s.id === laundry.id);
    assert.ok(seen, 'new service visible to guest');
    assert.equal(seen.price, 50);

    const order = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token, serviceId: laundry.id, quantity: 2 }
    });
    assert.equal(order.status, 201, JSON.stringify(order.json));
    assert.equal(order.json.request.amount, 100);
    assert.equal(order.json.request.unitPrice, 50);
    assert.equal(order.json.request.quantity, 2);
    assert.equal(order.json.request.titleAr, 'غسيل وكي');

    // Folio charge + balanced journal exist.
    const db = getDb();
    const folio = await db.prepare(
      "SELECT total_amount, journal_entry_id FROM folio_charges WHERE source_module = 'GUEST_PORTAL' ORDER BY id DESC LIMIT 1"
    ).get() as { total_amount: number; journal_entry_id: number };
    assert.equal(Number(folio.total_amount), 100);
    const lines = await db.prepare(
      'SELECT COALESCE(SUM(debit),0) AS d, COALESCE(SUM(credit),0) AS c FROM journal_lines WHERE journal_entry_id = ?'
    ).get(folio.journal_entry_id) as { d: number; c: number };
    assert.equal(Number(lines.d), 100);
    assert.equal(Number(lines.c), 100);

    // Price edit afterwards does not rewrite the earlier request.
    const edited = await api(`/api/guest-portal/services/${laundry.id}`, {
      method: 'PUT', token: mgr, body: { ...laundry, price: 80 }
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.json));
    const pub2 = await api(`/api/public/guest-portal?token=${encodeURIComponent(token)}`);
    const oldReq = pub2.json.requests.find((r: any) => r.id === order.json.request.id);
    assert.equal(oldReq.amount, 100);
    assert.equal(oldReq.unitPrice, 50);
    assert.equal(pub2.json.services.find((s: any) => s.id === laundry.id).price, 80);

    // Deactivate: disappears for guest, new orders refused in Arabic.
    const off = await api(`/api/guest-portal/services/${laundry.id}`, {
      method: 'PUT', token: mgr, body: { ...edited.json.service, isActive: false }
    });
    assert.equal(off.status, 200);
    const pub3 = await api(`/api/public/guest-portal?token=${encodeURIComponent(token)}`);
    assert.ok(!pub3.json.services.some((s: any) => s.id === laundry.id));
    const refused = await api('/api/public/guest-portal/requests', {
      method: 'POST', body: { token, serviceId: laundry.id, quantity: 1 }
    });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.error, 'PORTAL_SERVICE_INACTIVE');

    // Delete with history archives instead; request keeps snapshot.
    const del = await api(`/api/guest-portal/services/${laundry.id}`, { method: 'DELETE', token: mgr });
    assert.equal(del.status, 200, JSON.stringify(del.json));
    assert.equal(del.json.archived, true);
    const pub4 = await api(`/api/public/guest-portal?token=${encodeURIComponent(token)}`);
    assert.equal(pub4.json.requests.find((r: any) => r.id === order.json.request.id).titleAr, 'غسيل وكي');

    // Special capability cannot be deleted, only deactivated.
    const sosSvc = list.json.services.find((s: any) => s.kind === 'SOS');
    const delSos = await api(`/api/guest-portal/services/${sosSvc.id}`, { method: 'DELETE', token: mgr });
    assert.equal(delSos.status, 409);

    // Reorder: reverse the active order and verify guest order follows.
    const current = await api('/api/guest-portal/services', { token: mgr });
    const ids = current.json.services.map((s: any) => s.id);
    const reversed = [...ids].reverse();
    const reordered = await api('/api/guest-portal/services/order', {
      method: 'PUT', token: mgr, body: { ids: reversed }
    });
    assert.equal(reordered.status, 200, JSON.stringify(reordered.json));
    assert.deepEqual(reordered.json.services.map((s: any) => s.id), reversed);

    // Audit trail for catalog changes.
    const audits = await db.prepare(
      "SELECT COUNT(*) AS c FROM audit_logs WHERE action LIKE 'GUEST_PORTAL_SERVICE%'"
    ).get() as { c: number };
    assert.ok(Number(audits.c) >= 4, 'catalog changes audited');
  } finally {
    await close();
  }
});
