import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import {
  cairoToday,
  normalizeWhatsAppPhone,
  renderWhatsAppTemplate,
  unknownPlaceholders,
  whatsAppLink
} from '../server/services/whatsappQueueService.ts';

/**
 * Migration 072 — guest WhatsApp queue (رسائل واتساب آلية للنزيل).
 * Test data only: invented guests/phones, seed rooms.
 *
 * Covered: placeholder rendering (all tokens, Arabic aliases, unknown
 * stripped, missing values collapse), phone normalization extremes,
 * template CRUD + permissions, auto-generation on confirmed booking /
 * tentative conversion / pre-arrival window / full checkout, missing
 * + invalid phone logging SKIPPED with reason, duplicate generation
 * (events, generate-due, manual enqueue) never duplicating a row,
 * one-tap mark-sent idempotency, skip rules, cancelled-booking guard.
 */

process.env.KELANY_DISABLE_PUSH_DRAIN = '1';

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-whatsapp-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ }
      }
    }
  };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close };
}

type Api = ReturnType<typeof makeApi>;
function makeApi(baseUrl: string) {
  return async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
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
}

async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function makeGuest(name: string, phone: string): Promise<number> {
  const db = getDb();
  const code = `WA-TEST-${Math.floor(Math.random() * 1e9)}`;
  const res = await db
    .prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, phone)
       VALUES (1, ?, ?, ?, ?)`
    )
    .run(code, name, name, phone);
  return Number(res.lastInsertRowid);
}

async function roomId(roomNumber: string): Promise<number> {
  const row = await getDb().prepare('SELECT id FROM rooms WHERE room_number = ?').get(roomNumber);
  assert.ok(row, `seed room ${roomNumber}`);
  return Number(row.id);
}

async function queueRows(bookingId: number, templateCode?: string): Promise<any[]> {
  const db = getDb();
  return templateCode
    ? db.prepare('SELECT * FROM whatsapp_queue WHERE booking_id = ? AND template_code = ? ORDER BY id').all(bookingId, templateCode)
    : db.prepare('SELECT * FROM whatsapp_queue WHERE booking_id = ? ORDER BY id').all(bookingId);
}

/* ---------------- pure helpers ---------------- */

test('render: every placeholder, Arabic aliases, unknown stripped, missing collapses', () => {
  const out = renderWhatsAppTemplate(
    'أهلًا {name} في {hotel} حجز {booking} غرفة {room} من {checkin} إلى {checkout} ({nights}) الإجمالي {amount} {currency} المتبقي {due}',
    {
      name: 'نزيل تجريبي', hotel: 'فندق تجريبي', booking: 'BK-1', room: '101',
      checkin: '2027-01-10', checkout: '2027-01-12', nights: 2,
      amount: '2,000', due: '500', currency: 'EGP'
    }
  );
  assert.equal(out, 'أهلًا نزيل تجريبي في فندق تجريبي حجز BK-1 غرفة 101 من 2027-01-10 إلى 2027-01-12 (2) الإجمالي 2,000 EGP المتبقي 500');
  assert.ok(!out.includes('{'));

  const ar = renderWhatsAppTemplate('أهلًا {الاسم} غرفة {الغرفة} وصول {الوصول}', {
    name: 'س', room: '102', checkin: '2027-02-01'
  });
  assert.equal(ar, 'أهلًا س غرفة 102 وصول 2027-02-01');

  // Unknown token never reaches a guest; missing value leaves no hole.
  const holes = renderWhatsAppTemplate('أهلًا {name} {bogus}\nالغرفة: {room}\nالمتبقي: {due}', { name: 'س' });
  assert.ok(!holes.includes('{') && !holes.includes('bogus'));
  assert.ok(!holes.includes('  '), 'no double-space holes');

  assert.deepEqual(unknownPlaceholders('أهلًا {name} {bogus} {الاسم} {x}'), ['{bogus}', '{x}']);
  assert.deepEqual(unknownPlaceholders('{name} {room} {due}'), []);
});

test('phone normalization extremes', () => {
  assert.equal(normalizeWhatsAppPhone('01000000000'), '201000000000');
  assert.equal(normalizeWhatsAppPhone('+20 100 000 0000'), '201000000000');
  assert.equal(normalizeWhatsAppPhone('00201000000000'), '201000000000');
  assert.equal(normalizeWhatsAppPhone('1000000000'), '201000000000');
  assert.equal(normalizeWhatsAppPhone('٠١٠٠٠٠٠٠٠٠٠'), '201000000000');
  assert.equal(normalizeWhatsAppPhone('+966500000000'), '966500000000');
  assert.equal(normalizeWhatsAppPhone(''), null);
  assert.equal(normalizeWhatsAppPhone(null), null);
  assert.equal(normalizeWhatsAppPhone('123'), null);
  assert.equal(normalizeWhatsAppPhone('abcdefghij'), null);
  assert.equal(normalizeWhatsAppPhone('0100'), null);
  assert.equal(whatsAppLink('01000000000', 'أهلًا'), `https://wa.me/201000000000?text=${encodeURIComponent('أهلًا')}`);
  assert.equal(whatsAppLink('', 'x'), null);
});

/* ---------------- integration ---------------- */

test('queue: generation events, dedup, missing/invalid phone, permissions, send/skip log', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const reception = await loginAs(api, 'reception');
    const housekeeping = await loginAs(api, 'housekeeping');
    const today = cairoToday();
    const tomorrow = addDays(today, 1);
    const dayAfter = addDays(today, 2);

    // Templates: three Arabic defaults; reception cannot edit; HK cannot view queue.
    const templates = await api('/api/whatsapp/templates', { token: manager });
    assert.equal(templates.status, 200, JSON.stringify(templates.json));
    assert.equal(templates.json.templates.length, 3);
    assert.deepEqual(
      templates.json.templates.map((t: any) => t.nameAr),
      ['تأكيد حجز', 'تذكير قبل الوصول', 'شكر بعد المغادرة']
    );
    assert.ok(templates.json.placeholders.length >= 8);
    const recEdit = await api('/api/whatsapp/templates/BOOKING_CONFIRMATION', {
      method: 'PUT', token: reception, body: { bodyAr: 'أهلًا {name}' }
    });
    assert.equal(recEdit.status, 403);
    const hkQueue = await api('/api/whatsapp/queue', { token: housekeeping });
    assert.equal(hkQueue.status, 403);
    const anon = await api('/api/whatsapp/queue');
    assert.equal(anon.status, 401);

    // Template validation: unknown placeholder + empty refused in Arabic.
    const badTpl = await api('/api/whatsapp/templates/BOOKING_CONFIRMATION', {
      method: 'PUT', token: manager, body: { bodyAr: 'أهلًا {name} {unknown_token}' }
    });
    assert.equal(badTpl.status, 400);
    assert.match(String(badTpl.json.message), /متغيرات غير معروفة/);
    const emptyTpl = await api('/api/whatsapp/templates/BOOKING_CONFIRMATION', {
      method: 'PUT', token: manager, body: { bodyAr: '   ' }
    });
    assert.equal(emptyTpl.status, 400);

    // Confirmed booking arriving tomorrow, guest WITH a phone.
    const guestOk = await makeGuest('نزيل واتساب تجريبي', '01000000000');
    const created = await api('/api/reservations/bookings', {
      method: 'POST', token: reception,
      body: {
        primaryGuestId: guestOk, currency: 'EGP',
        stays: [{ roomId: await roomId('102'), checkInDate: tomorrow, checkOutDate: dayAfter, adults: 1 }]
      }
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const bookingId = Number(created.json.bookingId);

    let rows = await queueRows(bookingId, 'BOOKING_CONFIRMATION');
    assert.equal(rows.length, 1, 'confirmation auto-queued on confirmed booking');
    assert.equal(rows[0].status, 'PENDING');
    assert.match(String(rows[0].message_body), /نزيل واتساب تجريبي/);
    assert.match(String(rows[0].message_body), /102/);
    assert.ok(String(rows[0].message_body).includes(tomorrow));
    assert.ok(!String(rows[0].message_body).includes('{'), 'no raw placeholder reaches the guest');

    // Duplicate generation paths never duplicate the row.
    const dup = await api('/api/whatsapp/queue/enqueue', {
      method: 'POST', token: reception, body: { bookingId, templateCode: 'BOOKING_CONFIRMATION' }
    });
    assert.equal(dup.status, 200, JSON.stringify(dup.json));
    assert.equal(Number(dup.json.row.id), Number(rows[0].id));
    assert.match(String(dup.json.row.waLink), /^https:\/\/wa\.me\/201000000000\?text=/);
    await api('/api/whatsapp/queue/generate-due', { method: 'POST', token: reception, body: {} });
    await api('/api/whatsapp/queue/generate-due', { method: 'POST', token: reception, body: {} });
    rows = await queueRows(bookingId, 'BOOKING_CONFIRMATION');
    assert.equal(rows.length, 1);
    const preArrival = await queueRows(bookingId, 'PRE_ARRIVAL');
    assert.equal(preArrival.length, 1, 'pre-arrival generated once for tomorrow arrival');
    assert.equal(preArrival[0].status, 'PENDING');

    // One-tap mark-sent is idempotent; sent rows cannot be skipped.
    const confId = Number(rows[0].id);
    const sent1 = await api(`/api/whatsapp/queue/${confId}/sent`, { method: 'POST', token: reception, body: {} });
    assert.equal(sent1.status, 200, JSON.stringify(sent1.json));
    assert.equal(sent1.json.row.status, 'SENT');
    assert.ok(sent1.json.row.sentByName);
    const sent2 = await api(`/api/whatsapp/queue/${confId}/sent`, { method: 'POST', token: reception, body: {} });
    assert.equal(sent2.status, 200);
    assert.equal(sent2.json.row.status, 'SENT');
    const skipSent = await api(`/api/whatsapp/queue/${confId}/skip`, { method: 'POST', token: reception, body: {} });
    assert.equal(skipSent.status, 409);

    // Skip a pending row (pre-arrival), then sending it is refused.
    const preId = Number(preArrival[0].id);
    const skipped = await api(`/api/whatsapp/queue/${preId}/skip`, {
      method: 'POST', token: reception, body: { reason: 'النزيل أكد بالهاتف' }
    });
    assert.equal(skipped.status, 200);
    assert.equal(skipped.json.row.status, 'SKIPPED');
    assert.equal(skipped.json.row.skipReason, 'النزيل أكد بالهاتف');
    const sendSkipped = await api(`/api/whatsapp/queue/${preId}/sent`, { method: 'POST', token: reception, body: {} });
    assert.equal(sendSkipped.status, 409);

    // Missing phone: booking still succeeds, row logged SKIPPED with reason.
    const guestNoPhone = await makeGuest('نزيل بلا هاتف تجريبي', '');
    const created2 = await api('/api/reservations/bookings', {
      method: 'POST', token: reception,
      body: {
        primaryGuestId: guestNoPhone, currency: 'EGP',
        stays: [{ roomId: await roomId('103'), checkInDate: addDays(today, 5), checkOutDate: addDays(today, 6), adults: 1 }]
      }
    });
    assert.equal(created2.status, 201, JSON.stringify(created2.json));
    const noPhoneRows = await queueRows(Number(created2.json.bookingId), 'BOOKING_CONFIRMATION');
    assert.equal(noPhoneRows.length, 1);
    assert.equal(noPhoneRows[0].status, 'SKIPPED');
    assert.match(String(noPhoneRows[0].skip_reason), /لا يوجد رقم هاتف/);

    // Invalid phone: SKIPPED with the invalid-number reason.
    const guestBadPhone = await makeGuest('نزيل هاتف خاطئ تجريبي', '123');
    const created3 = await api('/api/reservations/bookings', {
      method: 'POST', token: reception,
      body: {
        primaryGuestId: guestBadPhone, currency: 'EGP',
        stays: [{ roomId: await roomId('104'), checkInDate: addDays(today, 5), checkOutDate: addDays(today, 6), adults: 1 }]
      }
    });
    assert.equal(created3.status, 201, JSON.stringify(created3.json));
    const badRows = await queueRows(Number(created3.json.bookingId), 'BOOKING_CONFIRMATION');
    assert.equal(badRows[0].status, 'SKIPPED');
    assert.match(String(badRows[0].skip_reason), /غير صالح/);

    // Tentative: nothing queued until conversion to CONFIRMED.
    const created4 = await api('/api/reservations/bookings', {
      method: 'POST', token: reception,
      body: {
        primaryGuestId: guestOk, currency: 'EGP', status: 'TENTATIVE',
        stays: [{ roomId: await roomId('203'), checkInDate: addDays(today, 7), checkOutDate: addDays(today, 8), adults: 1 }]
      }
    });
    assert.equal(created4.status, 201, JSON.stringify(created4.json));
    const tentativeId = Number(created4.json.bookingId);
    assert.equal((await queueRows(tentativeId)).length, 0, 'tentative queues nothing');
    const converted = await api(`/api/reservations/bookings/${tentativeId}/status`, {
      method: 'POST', token: manager, body: { status: 'CONFIRMED' }
    });
    assert.equal(converted.status, 200, JSON.stringify(converted.json));
    const convertedRows = await queueRows(tentativeId, 'BOOKING_CONFIRMATION');
    assert.equal(convertedRows.length, 1, 'confirmation queues on conversion');
    assert.equal(convertedRows[0].status, 'PENDING');

    // Disabled template: new bookings log SKIPPED (template off), not silence.
    const disable = await api('/api/whatsapp/templates/THANK_YOU', {
      method: 'PUT', token: manager,
      body: { bodyAr: templates.json.templates[2].bodyAr, isEnabled: false }
    });
    assert.equal(disable.status, 200, JSON.stringify(disable.json));
    const manualThanks = await api('/api/whatsapp/queue/enqueue', {
      method: 'POST', token: reception, body: { bookingId, templateCode: 'THANK_YOU' }
    });
    assert.equal(manualThanks.status, 200);
    assert.equal(manualThanks.json.row.status, 'SKIPPED');
    assert.match(String(manualThanks.json.row.skipReason), /موقوف/);
    // Re-enable for the checkout test below (forceNew bypasses dedup).
    await api('/api/whatsapp/templates/THANK_YOU', {
      method: 'PUT', token: manager,
      body: { bodyAr: templates.json.templates[2].bodyAr, isEnabled: true }
    });

    // Full checkout queues the thank-you (forceNew row proves template
    // back on; the event row itself is deduped against the manual one).
    const db = getDb();
    const stay = await db.prepare('SELECT id FROM stays WHERE booking_id = ?').get(bookingId);
    await db.prepare("UPDATE stays SET status = 'CHECKED_IN' WHERE id = ?").run(stay.id);
    await db.prepare("UPDATE bookings SET status = 'CHECKED_IN' WHERE id = ?").run(bookingId);
    const checkout = await api(`/api/reservations/stays/${stay.id}/check-out`, {
      method: 'POST', token: manager,
      body: { forceWithBalance: true, overrideReason: 'اختبار واتساب تجريبي' }
    });
    assert.equal(checkout.status, 200, JSON.stringify(checkout.json));
    const thanks = await queueRows(bookingId, 'THANK_YOU');
    assert.equal(thanks.length, 1, 'checkout thank-you deduped with the manual row');

    // Cancelled booking: a pending row is refused at send time + logged skipped.
    const cancelRowId = Number(convertedRows[0].id);
    await db.prepare("UPDATE bookings SET status = 'CANCELLED' WHERE id = ?").run(tentativeId);
    const sendCancelled = await api(`/api/whatsapp/queue/${cancelRowId}/sent`, {
      method: 'POST', token: reception, body: {}
    });
    assert.equal(sendCancelled.status, 409);
    const afterCancel = await queueRows(tentativeId, 'BOOKING_CONFIRMATION');
    assert.equal(afterCancel[0].status, 'SKIPPED');
    assert.match(String(afterCancel[0].skip_reason), /أُلغي الحجز/);

    // Clean checkout event: thank-you queues PENDING on its own.
    const created5 = await api('/api/reservations/bookings', {
      method: 'POST', token: reception,
      body: {
        primaryGuestId: guestOk, currency: 'EGP',
        stays: [{ roomId: await roomId('104'), checkInDate: addDays(today, 10), checkOutDate: addDays(today, 11), adults: 1 }]
      }
    });
    assert.equal(created5.status, 201, JSON.stringify(created5.json));
    const booking5 = Number(created5.json.bookingId);
    const stay5 = await db.prepare('SELECT id FROM stays WHERE booking_id = ?').get(booking5);
    await db.prepare("UPDATE stays SET status = 'CHECKED_IN' WHERE id = ?").run(stay5.id);
    await db.prepare("UPDATE bookings SET status = 'CHECKED_IN' WHERE id = ?").run(booking5);
    const checkout5 = await api(`/api/reservations/stays/${stay5.id}/check-out`, {
      method: 'POST', token: manager,
      body: { forceWithBalance: true, overrideReason: 'اختبار واتساب تجريبي' }
    });
    assert.equal(checkout5.status, 200, JSON.stringify(checkout5.json));
    const thanks5 = await queueRows(booking5, 'THANK_YOU');
    assert.equal(thanks5.length, 1);
    assert.equal(thanks5[0].status, 'PENDING');
    assert.match(String(thanks5[0].message_body), /شكرًا لإقامتك/);

    // Queue list filters + pending count.
    const pending = await api('/api/whatsapp/queue?status=PENDING&dueOnly=1', { token: reception });
    assert.equal(pending.status, 200);
    assert.ok(pending.json.rows.every((r: any) => r.status === 'PENDING'));
    const sentList = await api('/api/whatsapp/queue?status=SENT', { token: reception });
    assert.ok(sentList.json.rows.some((r: any) => Number(r.id) === confId));
  } finally {
    await close();
  }
});
