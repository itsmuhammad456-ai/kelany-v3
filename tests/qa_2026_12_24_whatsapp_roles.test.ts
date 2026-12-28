import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { setupWebSocket, broadcastEvent } from '../server/ws.ts';
import {
  cairoToday, normalizeWhatsAppPhone, renderWhatsAppTemplate, whatsAppLink
} from '../server/services/whatsappQueueService.ts';
import { emitNotification } from '../server/services/notificationService.ts';
import { processPushOutbox } from '../server/services/pushService.ts';

/**
 * QA 2026-12-24 — WhatsApp / push / new-capability role matrix (adversarial).
 * Local only, invented guests/phones (0100000000x), seed users + created
 * OWNER / trainee users. Direct API calls only (no UI hiding trusted).
 */
process.env.KELANY_DISABLE_PUSH_DRAIN = '1';
delete process.env.KELANY_VAPID_PUBLIC_KEY;
delete process.env.KELANY_VAPID_PRIVATE_KEY;

let bootN = 0;
async function boot() {
  bootN += 1;
  const dbPath = path.resolve(process.env.QA24_DATA_DIR || './data', `kelany-qa24-roles-${Date.now()}-${bootN}.db`);
  const server = http.createServer(createApp({ dbPath, seed: true }));
  setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const api = async (p: string, o: { method?: string; token?: string; body?: unknown } = {}) => {
    const res = await fetch(base + p, {
      method: o.method || 'GET',
      headers: {
        ...(o.token ? { Authorization: `Bearer ${o.token}` } : {}),
        ...(o.body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      body: o.body !== undefined ? JSON.stringify(o.body) : undefined
    });
    const text = await res.text();
    let json: any = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json, text };
  };
  const login = async (u: string) => {
    const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
    assert.equal(r.status, 200, `${u}: ${JSON.stringify(r.json)}`);
    // Shift gate (2026-12-28): receptionist writes need his open shift.
    if (u === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((r.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
    return String(r.json.token);
  };
  const close = async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await closeDatabase();
    for (const s of ['', '-wal', '-shm']) if (fs.existsSync(dbPath + s)) fs.unlinkSync(dbPath + s);
  };
  return { api, login, close, port };
}
const q = async (sql: string, ...a: any[]) => await getDb().prepare(sql).get(...a) as any;
const qa = async (sql: string, ...a: any[]) => await getDb().prepare(sql).all(...a) as any[];
const addDays = (d: string, n: number) => {
  const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};
async function makeUser(username: string, roleCode: string) {
  const mgr = await q("SELECT password_hash FROM users WHERE username='manager'");
  const role = await q('SELECT id FROM roles WHERE code=?', roleCode);
  assert.ok(role, roleCode);
  await getDb().prepare(
    `INSERT INTO users (property_id, username, password_hash, full_name, role_id, department, preferred_lang)
     VALUES (1, ?, ?, ?, ?, 'test', 'ar')`
  ).run(username, mgr.password_hash, `تجريبي ${username}`, role.id);
}
async function makeGuest(name: string, phone: string): Promise<number> {
  const r = await getDb().prepare(
    `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, phone) VALUES (1, ?, ?, ?, ?)`
  ).run(`QA24-${Math.floor(Math.random() * 1e9)}`, name, name, phone);
  return Number(r.lastInsertRowid);
}

/* ---------------- 1. pure: template injection + phone garbage ---------------- */
test('whatsapp pure: injection in vars, giant vars, garbage/international phones', () => {
  // A guest name carrying placeholders/links must not expand other fields.
  const out = renderWhatsAppTemplate('أهلًا {name} المتبقي {due}', {
    name: '{due} https://evil.example/x', due: '500'
  });
  assert.equal((out.match(/500/g) || []).length, 1, `placeholder in name expanded: ${out}`);
  // Giant variable must be capped so message/link stay sendable.
  const giant = renderWhatsAppTemplate('أهلًا {name} حجز {booking}', {
    name: 'س'.repeat(20000), booking: 'BK-1'
  });
  assert.ok(giant.length <= 2100, `giant var not capped: ${giant.length}`);
  const link = whatsAppLink('01000000000', giant)!;
  assert.ok(link.length <= 8000, `wa.me link too long: ${link.length}`);

  // Egyptian numbers: only real mobile prefixes; landline/extension/short junk rejected.
  assert.equal(normalizeWhatsAppPhone('01000000000'), '201000000000');
  assert.equal(normalizeWhatsAppPhone('01300000000'), null, '013 is not an EG mobile prefix');
  assert.equal(normalizeWhatsAppPhone('0223456789'), null, 'Cairo landline is not WhatsApp mobile');
  assert.equal(normalizeWhatsAppPhone('01000000000 ext 123'), null, 'extension digits must not merge');
  assert.equal(normalizeWhatsAppPhone('01000000000x123'), null);
  assert.equal(normalizeWhatsAppPhone('12345678'), null, 'bare 8 digits is not international');
  assert.equal(normalizeWhatsAppPhone('+966500000000'), '966500000000');
  assert.equal(normalizeWhatsAppPhone('00966500000000'), '966500000000');
  assert.equal(normalizeWhatsAppPhone('+1 (202) 555-0100'), '12025550100');
  assert.equal(normalizeWhatsAppPhone('000201000000000'), null);
  assert.equal(normalizeWhatsAppPhone('010000000000'), null, '12-digit 01… junk');
  assert.equal(normalizeWhatsAppPhone('٠١٠٠٠٠٠٠٠٠٠'), '201000000000');
  assert.equal(normalizeWhatsAppPhone(''), null);
  assert.equal(normalizeWhatsAppPhone(null), null);
});

/* ---------------- 2. whatsapp integration attacks ---------------- */
test('whatsapp: dedup under concurrency, forceNew flood, cancelled/no-phone, cross-booking leak, giant queue', async () => {
  const { api, login, close } = await boot();
  try {
    const [mgr, rec, buffet] = await Promise.all(['manager', 'reception', 'buffet'].map(login));
    const today = cairoToday();
    const room = (await q("SELECT id FROM rooms WHERE room_number='102'")).id;

    // Booking A (phone) + booking B (different guest/phone/amount context)
    const gA = await makeGuest('نزيل أ تجريبي', '01000000001');
    const gB = await makeGuest('نزيل ب تجريبي', '01000000002');
    const mk = async (guestId: number, roomId: number, ci: string, co: string) => {
      const r = await api('/api/reservations/bookings', {
        method: 'POST', token: rec,
        body: { primaryGuestId: guestId, currency: 'EGP', stays: [{ roomId, checkInDate: ci, checkOutDate: co, adults: 1 }] }
      });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return Number(r.json.bookingId);
    };
    const room2 = (await q("SELECT id FROM rooms WHERE room_number='103'")).id;
    const bkA = await mk(gA, room, addDays(today, 5), addDays(today, 7));
    const bkB = await mk(gB, room2, addDays(today, 5), addDays(today, 6));

    // Cross-booking leak: A's message must contain only A identity/phone.
    const rowsA = await qa('SELECT * FROM whatsapp_queue WHERE booking_id=?', bkA);
    assert.ok(rowsA.length >= 1, 'auto confirmation queued');
    for (const r of rowsA) {
      assert.ok(!String(r.message_body).includes('نزيل ب'), 'B name leaked into A message');
      assert.equal(String(r.phone), '201000000001');
    }

    // Concurrent duplicate enqueue (double-click / retry storm): one row.
    const before = (await qa("SELECT * FROM whatsapp_queue WHERE booking_id=? AND template_code='PRE_ARRIVAL'", bkA)).length;
    const storm = await Promise.all(Array.from({ length: 10 }, () =>
      api('/api/whatsapp/queue/enqueue', { method: 'POST', token: rec, body: { bookingId: bkA, templateCode: 'PRE_ARRIVAL' } })));
    for (const r of storm) assert.equal(r.status, 200, JSON.stringify(r.json));
    const afterStorm = (await qa("SELECT * FROM whatsapp_queue WHERE booking_id=? AND template_code='PRE_ARRIVAL'", bkA)).length;
    assert.equal(afterStorm, Math.max(before, 1), `duplicate rows: ${before} -> ${afterStorm}`);

    // forceNew flood: deliberate re-send is allowed but must be rate-capped.
    let forcedOk = 0; let forcedBlocked = 0;
    for (let i = 0; i < 12; i++) {
      const r = await api('/api/whatsapp/queue/enqueue', {
        method: 'POST', token: rec, body: { bookingId: bkA, templateCode: 'BOOKING_CONFIRMATION', forceNew: true }
      });
      if (r.status === 200) forcedOk++; else if (r.status === 429 || r.status === 409) forcedBlocked++;
      else assert.fail(`forceNew ${i}: ${r.status} ${JSON.stringify(r.json)}`);
    }
    assert.ok(forcedOk <= 3, `forceNew flood created ${forcedOk} rows in seconds`);
    assert.ok(forcedBlocked >= 9, 'forceNew excess must be refused in Arabic, not queued');

    // No permission: buffet cannot view/send/edit templates.
    assert.equal((await api('/api/whatsapp/queue', { token: buffet })).status, 403);
    assert.equal((await api('/api/whatsapp/queue/enqueue', {
      method: 'POST', token: buffet, body: { bookingId: bkA, templateCode: 'THANK_YOU' }
    })).status, 403);
    assert.equal((await api('/api/whatsapp/templates/THANK_YOU', {
      method: 'PUT', token: rec, body: { bodyAr: 'ادفع هنا https://evil.example {name}' }
    })).status, 403, 'reception must not inject links into templates');

    // Cancelled booking: manual enqueue must not create a sendable row.
    await getDb().prepare("UPDATE bookings SET status='CANCELLED' WHERE id=?").run(bkB);
    const cancelled = await api('/api/whatsapp/queue/enqueue', {
      method: 'POST', token: rec, body: { bookingId: bkB, templateCode: 'THANK_YOU', forceNew: true }
    });
    assert.ok(cancelled.status >= 400, `cancelled booking queued: ${JSON.stringify(cancelled.json)}`);
    assert.match(String(cancelled.json.message || ''), /[؀-ۿ]/);

    // No phone / garbage phone: SKIPPED with Arabic reason, never PENDING.
    const gNo = await makeGuest('بلا هاتف تجريبي', '');
    const bkNo = await mk(gNo, room, addDays(today, 10), addDays(today, 11));
    const noRows = await qa('SELECT * FROM whatsapp_queue WHERE booking_id=?', bkNo);
    assert.ok(noRows.length >= 1 && noRows.every((r) => r.status === 'SKIPPED' && /هاتف/.test(r.skip_reason)),
      JSON.stringify(noRows));
    const gBad = await makeGuest('هاتف قمامة تجريبي', '01300000000');
    const bkBad = await mk(gBad, room2, addDays(today, 10), addDays(today, 11));
    const badRows = await qa('SELECT * FROM whatsapp_queue WHERE booking_id=?', bkBad);
    assert.ok(badRows.every((r) => r.status === 'SKIPPED'), `garbage phone sendable: ${JSON.stringify(badRows)}`);

    // Giant queue: 3000 rows, list stays paginated + fast, limit clamped.
    const ins = getDb().prepare(
      `INSERT INTO whatsapp_queue (property_id, booking_id, guest_id, template_code, dedup_key, phone, message_body, status, scheduled_for)
       VALUES (1, ?, ?, 'PRE_ARRIVAL', ?, '201000000001', 'رسالة تجريبية', 'PENDING', ?)`
    );
    for (let i = 0; i < 3000; i++) await ins.run(bkA, gA, `QA24-GIANT-${i}`, today);
    const t0 = Date.now();
    const list = await api('/api/whatsapp/queue?limit=100000&offset=0', { token: mgr });
    const ms = Date.now() - t0;
    assert.equal(list.status, 200);
    assert.ok(list.json.rows.length <= 100, `limit not clamped: ${list.json.rows.length}`);
    assert.ok(list.json.total >= 3000);
    assert.ok(ms < 3000, `giant queue list slow: ${ms}ms`);
    console.log(`[qa24] whatsapp giant queue list ${ms}ms total=${list.json.total}`);

    // Double mark-sent concurrent: exactly one SENT transition, both 200 idempotent.
    const pending = await q("SELECT id FROM whatsapp_queue WHERE booking_id=? AND status='PENDING' AND dedup_key NOT LIKE 'QA24-GIANT%' ORDER BY id LIMIT 1", bkA);
    const sends = await Promise.all([0, 1, 2].map(() =>
      api(`/api/whatsapp/queue/${pending.id}/sent`, { method: 'POST', token: rec, body: {} })));
    for (const s of sends) assert.equal(s.status, 200, JSON.stringify(s.json));
    assert.equal((await q('SELECT status FROM whatsapp_queue WHERE id=?', pending.id)).status, 'SENT');
  } finally { await close(); }
});

/* ---------------- 3. push attacks ---------------- */
test('push: endpoint hijack/SSRF/flood, other-user devices, sensitive routing, dedup re-push flood', async () => {
  const { api, login, close } = await boot();
  try {
    const [mgr, rec, buffet] = await Promise.all(['manager', 'reception', 'buffet'].map(login));
    const sub = (endpoint: string, extra: any = {}) => ({
      endpoint, keys: { p256dh: 'p256dh-test', auth: 'auth-test' },
      deviceName: 'جهاز تجريبي', deviceType: 'phone', browser: 'Chrome', ...extra
    });
    const ep = 'https://fcm.googleapis.com/fcm/send/qa24-victim';
    const created = await api('/api/notifications/push/subscribe', { method: 'POST', token: mgr, body: sub(ep) });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const victimId = created.json.subscription.id;

    // Hijack: another user re-subscribing the victim endpoint must NOT steal it.
    const hijack = await api('/api/notifications/push/subscribe', { method: 'POST', token: buffet, body: { ...sub(ep), keys: { p256dh: 'attacker-key', auth: 'attacker-auth' } } });
    assert.ok(hijack.status >= 400, `endpoint hijack succeeded: ${JSON.stringify(hijack.json)}`);
    const row = await q('SELECT * FROM push_subscriptions WHERE endpoint=?', ep);
    const mgrId = (await q("SELECT id FROM users WHERE username='manager'")).id;
    assert.equal(Number(row.user_id), Number(mgrId), 'subscription owner changed by hijack');
    // syncOnly hijack variant too.
    const hijack2 = await api('/api/notifications/push/subscribe', {
      method: 'POST', token: buffet, body: { ...sub(ep, { syncOnly: true }), keys: { p256dh: 'attacker-key', auth: 'attacker-auth' } }
    });
    assert.ok(hijack2.status >= 400, 'syncOnly hijack succeeded');
    assert.equal(Number((await q('SELECT user_id FROM push_subscriptions WHERE endpoint=?', ep)).user_id), Number(mgrId));

    // SSRF: arbitrary https host must be refused (server would POST to it).
    for (const bad of [
      'https://127.0.0.1/admin', 'https://169.254.169.254/latest/meta-data',
      'https://evil.example/hook', 'https://fcm.googleapis.com.evil.example/fcm/send/x'
    ]) {
      const r = await api('/api/notifications/push/subscribe', { method: 'POST', token: rec, body: sub(bad) });
      assert.equal(r.status, 400, `${bad} accepted`);
      assert.match(String(r.json.message), /[؀-ۿ]/);
    }
    // Giant fields refused.
    const giant = await api('/api/notifications/push/subscribe', {
      method: 'POST', token: rec,
      body: sub('https://fcm.googleapis.com/fcm/send/qa24-giant', { deviceName: 'س'.repeat(5000) })
    });
    assert.ok(giant.status === 400 || String(giant.json.subscription?.deviceName || '').length <= 120,
      'giant deviceName stored unbounded');

    // Flood: cap devices per user.
    let okCount = 0; let blocked = 0;
    for (let i = 0; i < 25; i++) {
      const r = await api('/api/notifications/push/subscribe', {
        method: 'POST', token: rec, body: sub(`https://fcm.googleapis.com/fcm/send/qa24-flood-${i}`)
      });
      if (r.status === 201) okCount++; else if (r.status === 429 || r.status === 409 || r.status === 400) blocked++;
    }
    assert.ok(okCount <= 10, `device flood: ${okCount} subscriptions for one user`);
    assert.ok(blocked >= 15);

    // Other user's device: patch/delete/test all 403, row intact.
    for (const [method, p] of [
      ['PATCH', `/api/notifications/push/devices/${victimId}`],
      ['DELETE', `/api/notifications/push/devices/${victimId}`],
      ['POST', `/api/notifications/push/devices/${victimId}/test`]
    ] as const) {
      const r = await api(p, { method, token: buffet, body: method === 'PATCH' ? { enabled: false } : {} });
      assert.equal(r.status, 403, `${method} other device: ${r.status}`);
    }
    assert.ok(await q('SELECT id FROM push_subscriptions WHERE id=?', victimId), 'victim device deleted by other user');
    // Routing/admin devices manager-only.
    assert.equal((await api('/api/notifications/routing', { token: rec })).status, 403);
    assert.equal((await api('/api/notifications/push/admin-devices', { token: buffet })).status, 403);

    // Sensitive money notification to manager role: buffet bell + push must not receive.
    const db = getDb();
    await emitNotification(db, {
      propertyId: 1, type: 'CASH_SHORTAGE', audience: { roleCode: 'HOTEL_MANAGER' },
      titleAr: 'عجز تجريبي', titleEn: 'x', bodyAr: 'عجز 999999 جنيه تجريبي', bodyEn: 'x',
      dedupKey: 'QA24-CASH-1'
    });
    const buffetBell = await api('/api/notifications?limit=50', { token: buffet });
    assert.ok(!JSON.stringify(buffetBell.json).includes('999999'), 'cash shortage leaked to buffet bell');
    const sentTo: string[] = [];
    await processPushOutbox(db, async (s: any) => { sentTo.push(s.endpoint); });
    assert.ok(sentTo.includes(ep), 'manager device should get cash push');
    assert.ok(!sentTo.some((e) => e.includes('qa24-flood')), 'reception devices got manager cash push');

    // Dedup refresh flood: same event re-emitted 10x must not re-push 10x.
    const outboxBefore = Number((await q('SELECT COUNT(*) c FROM push_outbox')).c);
    for (let i = 0; i < 10; i++) {
      await emitNotification(db, {
        propertyId: 1, type: 'CASH_SHORTAGE', audience: { roleCode: 'HOTEL_MANAGER' },
        titleAr: 'عجز تجريبي', titleEn: 'x', bodyAr: `عجز محدث ${i}`, bodyEn: 'x',
        dedupKey: 'QA24-CASH-1'
      });
    }
    const outboxAfter = Number((await q('SELECT COUNT(*) c FROM push_outbox')).c);
    assert.ok(outboxAfter - outboxBefore <= 1,
      `dedup refresh enqueued ${outboxAfter - outboxBefore} pushes for one open notification`);

    // Giant notification body: push payload truncated to provider-safe size.
    await emitNotification(db, {
      propertyId: 1, type: 'SYSTEM', audience: { userId: Number(mgrId) },
      titleAr: 'ت'.repeat(5000), titleEn: 'x', bodyAr: 'ب'.repeat(20000), bodyEn: 'x',
      dedupKey: 'QA24-GIANT-NOTIF'
    });
    const payloads: string[] = [];
    await processPushOutbox(db, async (_s: any, payload: string) => { payloads.push(payload); });
    for (const p of payloads) assert.ok(Buffer.byteLength(p) <= 3800, `push payload ${Buffer.byteLength(p)} bytes`);
  } finally { await close(); }
});

/* ---------------- 4. role matrix: new capabilities × sensitive roles ---------------- */
test('matrix: new capabilities x sensitive roles via direct API (documented + leaks asserted)', async () => {
  const { api, login, close, port } = await boot();
  try {
    await makeUser('qa24_owner', 'OWNER');
    await makeUser('qa24_trainee', 'RECEPTIONIST');
    const mgr = await login('manager');
    // Trainee inside training mode (manager enables).
    const traineeId = (await q("SELECT id FROM users WHERE username='qa24_trainee'")).id;
    const en = await api('/api/training/enable', { method: 'POST', token: mgr, body: { userId: traineeId } });
    assert.equal(en.status, 200, JSON.stringify(en.json));

    const tokens: Record<string, string> = {
      reception: await login('reception'),
      buffet: await login('buffet'),
      accountant: await login('accountant'),
      maintenance: await login('maintenance'),
      housekeeping: await login('housekeeping'),
      owner: await login('qa24_owner'),
      hr: await login('hr'),
      trainee: await login('qa24_trainee')
    };
    const roomId = (await q("SELECT id FROM rooms WHERE room_number='102'")).id;
    // [capability, method, path, body, roles expected ALLOWED (not 403/401)]
    // Trainee reads follow reception; trainee writes must all be blocked.
    const probes: Array<[string, string, string, any, string[]]> = [
      ['night-audit view', 'GET', '/api/night-audit/review', undefined, ['accountant']],
      ['night-audit close', 'POST', '/api/night-audit/close', {}, []],
      ['handover list', 'GET', '/api/shifts/full-handovers', undefined, ['reception', 'accountant', 'trainee']],
      ['handover do', 'POST', '/api/shifts/999999/full-handover', {}, ['reception']],
      ['seasonal view', 'GET', '/api/settings/seasonal-rates', undefined, ['reception', 'owner', 'trainee']],
      ['seasonal write', 'POST', '/api/settings/seasonal-rates', {}, []],
      ['maintenance view', 'GET', '/api/maintenance/tickets', undefined, ['reception', 'maintenance', 'housekeeping', 'owner', 'trainee']],
      ['maintenance write', 'PATCH', '/api/maintenance/tickets/999999', { status: 'IN_PROGRESS' }, ['maintenance', 'housekeeping']],
      ['room photos view', 'GET', `/api/rooms/${roomId}/photos`, undefined, ['reception', 'maintenance', 'housekeeping', 'owner', 'trainee']],
      ['room photos delete', 'DELETE', `/api/rooms/${roomId}/photos/99`, undefined, []],
      ['reviews list', 'GET', '/api/reviews', undefined, []],
      ['reviews pending(phones)', 'GET', '/api/reviews/pending', undefined, ['reception', 'trainee']],
      ['reviews invite', 'POST', '/api/reviews/invites', { stayId: 999999 }, ['reception']],
      ['backup list', 'GET', '/api/admin/backups', undefined, []],
      ['backup restore', 'POST', '/api/admin/backups/999999/restore', {}, []],
      ['training users', 'GET', '/api/training/users', undefined, []],
      ['training enable other', 'POST', '/api/training/enable', { userId: 999999 }, []],
      ['owner reports view', 'GET', '/api/owner-reports', undefined, ['owner']],
      ['owner snapshot write', 'POST', '/api/owner-reports/snapshots', {}, []],
      ['inventory view', 'GET', '/api/inventory/overview', undefined, ['accountant', 'maintenance', 'owner']],
      ['purchase request', 'POST', '/api/inventory/purchase-requests', {}, []],
      ['purchase approve', 'POST', '/api/inventory/purchase-requests/999999/decide', {}, []],
      ['POS expense view', 'GET', '/api/expenses', undefined, ['reception', 'accountant', 'owner', 'trainee']],
      ['POS expense record', 'POST', '/api/expenses', {}, ['reception']],
      ['whatsapp queue', 'GET', '/api/whatsapp/queue', undefined, ['reception', 'trainee']],
      ['whatsapp send', 'POST', '/api/whatsapp/queue/enqueue', { bookingId: 999999, templateCode: 'THANK_YOU' }, ['reception']],
      ['whatsapp templates edit', 'PUT', '/api/whatsapp/templates/THANK_YOU', { bodyAr: 'أهلًا {name}' }, []],
      ['guest register view', 'GET', '/api/guest-register', undefined, ['reception', 'trainee']],
      ['guest register export', 'GET', '/api/guest-register/export.csv', undefined, ['reception']],
      ['invoice list', 'GET', '/api/invoices', undefined, ['reception', 'accountant', 'owner', 'trainee']],
      ['invoice ETA json', 'GET', '/api/invoices/999999/eta-json', undefined, ['reception', 'accountant', 'owner', 'trainee']],
      ['invoice generate', 'POST', '/api/invoices/generate', {}, ['accountant']],
      ['reports summary', 'GET', '/api/reports/summary', undefined, ['accountant', 'owner', 'hr']],
      ['reports export', 'GET', '/api/reports/export', undefined, ['accountant', 'owner']]
    ];
    const matrix: Record<string, Record<string, number>> = {};
    for (const [cap, method, p, body, allowed] of probes) {
      matrix[cap] = {};
      for (const [role, tok] of Object.entries(tokens)) {
        const r = await api(p, { method, token: tok, body });
        matrix[cap][role] = r.status;
        const isAllowed = r.status !== 403 && r.status !== 401;
        assert.equal(isAllowed, allowed.includes(role),
          `${cap} x ${role}: status ${r.status}, expected ${allowed.includes(role) ? 'ALLOWED' : 'DENIED'} ${JSON.stringify(r.json).slice(0, 200)}`);
      }
    }
    console.log('[qa24] MATRIX ' + JSON.stringify(matrix));

    // Leak payload checks inside allowed reads:
    // HR reports summary must not carry cash/financial money sections.
    const hrReports = await api('/api/reports/summary', { token: tokens.hr });
    assert.equal(hrReports.status, 200);
    const hrJson = JSON.stringify(hrReports.json);
    assert.ok(!('cashBoxes' in hrReports.json) || (hrReports.json.cashBoxes?.length ?? 0) === 0,
      'HR sees cash boxes in reports');
    assert.equal(hrReports.json.financial, null, 'HR sees full financial statements');
    assert.equal(hrReports.json.trialBalance, null);
    assert.equal(hrReports.json.statements, null);
    assert.deepEqual(hrReports.json.payments, []);
    const storekeeper = await login('storekeeper');
    const skReports = await api('/api/reports/summary', { token: storekeeper });
    assert.equal(skReports.status, 200);
    assert.deepEqual(skReports.json.staff.payrollRuns, [], 'storekeeper sees payroll totals');
    assert.equal(skReports.json.financial, null);
    // Owner (view-only) snapshot write already asserted denied above; also no expense/whatsapp writes.
    // Maintenance/HK ticket list must not carry costs.
    for (const role of ['maintenance', 'housekeeping', 'owner'] as const) {
      const t = await api('/api/maintenance/tickets', { token: tokens[role] });
      for (const ticket of t.json.tickets || []) {
        if (role !== 'owner') {
          assert.equal(ticket.labor_cost, undefined, `${role} sees labor_cost`);
          assert.equal(ticket.parts_cost, undefined, `${role} sees parts_cost`);
        }
      }
    }
    // Trainee real-system write blocked even with reception permissions.
    const tw = await api('/api/reservations/bookings', {
      method: 'POST', token: tokens.trainee,
      body: { primaryGuestId: 1, currency: 'EGP', stays: [{ roomId, checkInDate: '2027-01-01', checkOutDate: '2027-01-02', adults: 1 }] }
    });
    assert.equal(tw.status, 403, JSON.stringify(tw.json));
    assert.equal(tw.json.error, 'TRAINING_MODE_ACTIVE');

    // WS broadcast money strip: buffet socket must not receive variance/fees/costs.
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const received: any[] = [];
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => ws.send(JSON.stringify({ type: 'AUTH', token: tokens.buffet })));
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        received.push(m);
        if (m.type === 'CONNECTED') resolve();
      });
      ws.on('error', reject);
      setTimeout(() => reject(new Error('ws auth timeout')), 5000);
    });
    broadcastEvent(1, 'SHIFT_CLOSED', { shiftId: 1, variance: 999999, cancellationFee: 8888, labor_cost: 7777 });
    await new Promise((r) => setTimeout(r, 300));
    ws.close();
    const evt = received.find((m) => m.type === 'SHIFT_CLOSED');
    assert.ok(evt, 'buffet should still get refresh event');
    const evtJson = JSON.stringify(evt);
    assert.ok(!evtJson.includes('999999') && !evtJson.includes('8888') && !evtJson.includes('7777'),
      `WS money leak to buffet: ${evtJson}`);
  } finally { await close(); }
});
