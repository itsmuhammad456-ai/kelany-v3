import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import {
  cairoWallTimeUtc,
  computeTentativeDeadline,
  parseSqlTs,
  processTentativeDeadlines,
  sqlTsOf
} from '../server/services/reservationService.ts';
import { runCronTick } from '../server/services/cronService.ts';
import {
  checkInNowState,
  confirmationMessageAr,
  normalizeWhatsAppPhone,
  whatsAppConfirmationLink
} from '../src/lib/bookingConfirmation.ts';
import { stayStateOnDay } from '../src/lib/weeklyCalendar.ts';

/**
 * Batch C (migration 054): tentative confirmation deadline +
 * success-screen helpers. Test data only — seed rooms, guest 1.
 * Deadline default: 24h from creation, capped at arrival-day
 * 18:00 Africa/Cairo, warning 4h before, auto-release past it
 * unless money was collected.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-tentative-deadline-${Date.now()}-${bootN}.db`);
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
        try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup race */ }
      }
    }
  };
  return { baseUrl, close };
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
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}

async function roomIdByNumber(roomNumber: string): Promise<number> {
  const row = await getDb().prepare('SELECT id FROM rooms WHERE room_number = ?').get(roomNumber);
  return Number(row.id);
}

async function createTentative(api: Api, token: string, roomId: number, checkIn: string, checkOut: string) {
  const res = await api('/api/reservations/bookings', {
    method: 'POST',
    token,
    body: {
      primaryGuestId: 1,
      currency: 'EGP',
      status: 'TENTATIVE',
      stays: [{ roomId, checkInDate: checkIn, checkOutDate: checkOut, adults: 2 }]
    }
  });
  assert.equal(res.status, 201, JSON.stringify(res.json));
  return res.json;
}

test('pure deadline rule: 24h hold, arrival-day 18:00 Cairo cap, 1h floor, evening grace', () => {
  // Far arrival: plain hold.
  const now = new Date('2026-12-19T08:00:00Z'); // 10:00 Cairo (winter, UTC+2)
  const far = computeTentativeDeadline({ now, arrivalDate: '2026-12-25', holdHours: 24 });
  assert.equal(far.toISOString(), '2026-12-20T08:00:00.000Z');

  // Arrival tomorrow: cap is tomorrow 18:00 Cairo = 16:00Z, before +24h? No:
  // +24h = Dec 20 08:00Z < cap Dec 20 16:00Z, so hold wins.
  const tomorrow = computeTentativeDeadline({ now, arrivalDate: '2026-12-20', holdHours: 24 });
  assert.equal(tomorrow.toISOString(), '2026-12-20T08:00:00.000Z');

  // Arrival today: cap today 18:00 Cairo = 16:00Z wins over +24h.
  const today = computeTentativeDeadline({ now, arrivalDate: '2026-12-19', holdHours: 24 });
  assert.equal(today.toISOString(), '2026-12-19T16:00:00.000Z');
  assert.equal(cairoWallTimeUtc('2026-12-19', 18).toISOString(), '2026-12-19T16:00:00.000Z');

  // Created 17:50 Cairo for today: 1h floor, not 10 minutes.
  const late = new Date('2026-12-19T15:50:00Z');
  const floored = computeTentativeDeadline({ now: late, arrivalDate: '2026-12-19', holdHours: 24 });
  assert.equal(floored.toISOString(), '2026-12-19T16:50:00.000Z');

  // Created 20:00 Cairo for today (cap past): grace = min(hold, 2h).
  const evening = new Date('2026-12-19T18:00:00Z');
  const grace = computeTentativeDeadline({ now: evening, arrivalDate: '2026-12-19', holdHours: 24 });
  assert.equal(grace.toISOString(), '2026-12-19T20:00:00.000Z');

  // Summer DST (Egypt UTC+3): 18:00 Cairo = 15:00Z.
  assert.equal(cairoWallTimeUtc('2026-07-01', 18).toISOString(), '2026-07-01T15:00:00.000Z');
});

test('deadline set on create, warning fires once, extend resets warning, convert clears, back-to-tentative fresh deadline', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const room102 = await roomIdByNumber('102');

    const before = Date.now();
    const created = await createTentative(api, admin, room102, '2027-03-10', '2027-03-12');
    const bookingId = Number(created.bookingId);
    assert.ok(created.tentativeDeadlineAt, 'create response carries the deadline');
    const deadlineMs = parseSqlTs(created.tentativeDeadlineAt);
    // Default 24h hold (arrival far away, cap does not bind).
    assert.ok(Math.abs(deadlineMs - (before + 24 * 3600_000)) < 120_000, `deadline ≈ +24h, got ${created.tentativeDeadlineAt}`);

    const detail = await api(`/api/reservations/bookings/${bookingId}`, { token: admin });
    assert.equal(detail.json.booking.tentative_deadline_at, created.tentativeDeadlineAt);
    assert.equal(detail.json.booking.tentative_warned_at, null);

    // Warning: move deadline into the warning window (30 min ahead,
    // warning default 4h) and run the shared processor.
    const soon = new Date(Date.now() + 30 * 60_000);
    await getDb().prepare('UPDATE bookings SET tentative_deadline_at = ? WHERE id = ?').run(sqlTsOf(soon), bookingId);
    const warn1 = await processTentativeDeadlines(getDb(), 1, new Date());
    assert.deepEqual(warn1.warned, [bookingId]);
    const warn2 = await processTentativeDeadlines(getDb(), 1, new Date());
    assert.deepEqual(warn2.warned, [], 'warning fires once per deadline');
    const warnRows = await getDb()
      .prepare("SELECT title_ar, body_ar FROM notifications WHERE category = 'TENTATIVE_DEADLINE_WARNING'")
      .all();
    assert.ok(warnRows.length >= 1, 'warning notification rows exist');
    assert.match(String(warnRows[0].body_ar), /قيد الانتظار/);
    assert.match(String(warnRows[0].body_ar), /سيُحرَّر تلقائيًا/);

    // Extend +6h from the (still future) deadline; warned flag resets.
    const ext = await api(`/api/reservations/bookings/${bookingId}/tentative-extend`, {
      method: 'POST', token: admin, body: { hours: 6 }
    });
    assert.equal(ext.status, 200, JSON.stringify(ext.json));
    assert.ok(Math.abs(parseSqlTs(ext.json.tentativeDeadlineAt) - (soon.getTime() + 6 * 3600_000)) < 2000);
    const afterExt = await getDb()
      .prepare('SELECT tentative_warned_at FROM bookings WHERE id = ?').get(bookingId);
    assert.equal(afterExt.tentative_warned_at, null, 'extend resets the warned flag');
    const extAudit = await getDb()
      .prepare("SELECT message_ar FROM audit_logs WHERE action = 'BOOKING_TENTATIVE_EXTENDED' AND entity_id = ?")
      .get(String(bookingId));
    assert.ok(extAudit, 'extend is audited');

    // Invalid extend hours refused in Arabic.
    const badExt = await api(`/api/reservations/bookings/${bookingId}/tentative-extend`, {
      method: 'POST', token: admin, body: { hours: 0 }
    });
    assert.equal(badExt.status, 400);
    assert.match(String(badExt.json.message), /ساعات التمديد/);

    // Convert to CONFIRMED clears the deadline — can never expire.
    const conv = await api(`/api/reservations/bookings/${bookingId}/status`, {
      method: 'POST', token: admin, body: { status: 'CONFIRMED' }
    });
    assert.equal(conv.status, 200, JSON.stringify(conv.json));
    assert.equal(conv.json.tentativeDeadlineAt, null);
    const cleared = await getDb()
      .prepare('SELECT tentative_deadline_at, tentative_warned_at FROM bookings WHERE id = ?').get(bookingId);
    assert.equal(cleared.tentative_deadline_at, null);
    assert.equal(cleared.tentative_warned_at, null);

    // Extend on a confirmed booking is refused.
    const extConfirmed = await api(`/api/reservations/bookings/${bookingId}/tentative-extend`, {
      method: 'POST', token: admin, body: { hours: 6 }
    });
    assert.equal(extConfirmed.status, 409);
    assert.match(String(extConfirmed.json.message), /ليس قيد الانتظار/);

    // Back to TENTATIVE sets a fresh deadline.
    const back = await api(`/api/reservations/bookings/${bookingId}/status`, {
      method: 'POST', token: admin, body: { status: 'TENTATIVE' }
    });
    assert.equal(back.status, 200, JSON.stringify(back.json));
    assert.ok(back.json.tentativeDeadlineAt, 'fresh deadline on back-to-tentative');
    assert.ok(parseSqlTs(back.json.tentativeDeadlineAt) > Date.now());
  } finally {
    await close();
  }
});

test('expiry cancels + frees room + audits; payment blocks expiry; cron tick runs the same processor', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const room102 = await roomIdByNumber('102');
    const room103 = await roomIdByNumber('103');
    const today = new Date().toISOString().slice(0, 10);
    const out = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);

    // --- Expiry without payment ---
    const a = await createTentative(api, admin, room102, today, out);
    const aId = Number(a.bookingId);
    const aStay = Number(a.stays[0].id);
    const roomBefore = await getDb().prepare('SELECT status FROM rooms WHERE id = ?').get(room102);
    assert.equal(roomBefore.status, 'RESERVED', 'tentative arrival today holds the room as RESERVED');

    await getDb().prepare('UPDATE bookings SET tentative_deadline_at = ? WHERE id = ?')
      .run(sqlTsOf(new Date(Date.now() - 60_000)), aId);
    const run1 = await processTentativeDeadlines(getDb(), 1, new Date());
    assert.deepEqual(run1.released, [aId]);
    const aAfter = await getDb().prepare('SELECT status FROM bookings WHERE id = ?').get(aId);
    assert.equal(aAfter.status, 'CANCELLED');
    const aStayAfter = await getDb().prepare('SELECT status FROM stays WHERE id = ?').get(aStay);
    assert.equal(aStayAfter.status, 'CANCELLED');
    const roomAfter = await getDb().prepare('SELECT status FROM rooms WHERE id = ?').get(room102);
    assert.equal(roomAfter.status, 'AVAILABLE', 'room freed');
    const audit = await getDb()
      .prepare("SELECT message_ar, reason, username FROM audit_logs WHERE action = 'BOOKING_TENTATIVE_EXPIRED' AND entity_id = ?")
      .get(String(aId));
    assert.ok(audit, 'expiry audited');
    assert.equal(audit.reason, 'انتهت مهلة التأكيد');
    assert.equal(audit.username, 'system');
    const hist = await getDb()
      .prepare("SELECT details FROM stay_history WHERE booking_id = ? AND action = 'CANCELLED'").get(aId);
    assert.match(String(hist.details), /انتهت مهلة التأكيد/);
    const notif = await getDb()
      .prepare("SELECT COUNT(*) AS cnt FROM notifications WHERE category = 'TENTATIVE_EXPIRED'").get();
    assert.ok(Number(notif.cnt) >= 1, 'expiry notification sent');

    // Idempotent: second run releases nothing again.
    const run2 = await processTentativeDeadlines(getDb(), 1, new Date());
    assert.deepEqual(run2.released, []);

    // --- Payment blocks expiry ---
    const b = await createTentative(api, admin, room103, today, out);
    const bId = Number(b.bookingId);
    const pay = await api('/api/payments', {
      method: 'POST',
      token: admin,
      body: { bookingId: bId, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount: 500, notes: 'test deposit — tentative deadline' }
    });
    assert.equal(pay.status, 201, JSON.stringify(pay.json));
    await getDb().prepare('UPDATE bookings SET tentative_deadline_at = ? WHERE id = ?')
      .run(sqlTsOf(new Date(Date.now() - 60_000)), bId);
    const blocked = await processTentativeDeadlines(getDb(), 1, new Date());
    assert.deepEqual(blocked.blockedByPayment, [bId]);
    assert.deepEqual(blocked.released, []);
    const bAfter = await getDb().prepare('SELECT status FROM bookings WHERE id = ?').get(bId);
    assert.equal(bAfter.status, 'TENTATIVE', 'money safety: not auto-cancelled');
    const blockedNotifs1 = await getDb()
      .prepare("SELECT COUNT(*) AS cnt FROM notifications WHERE category = 'TENTATIVE_EXPIRED' AND dedup_key LIKE 'TENTATIVE_EXPIRED_PAID:%'")
      .get();
    assert.ok(Number(blockedNotifs1.cnt) >= 1, 'manager notified about payment-blocked expiry');
    // Once per deadline: rerun does not re-notify.
    await processTentativeDeadlines(getDb(), 1, new Date());
    const blockedNotifs2 = await getDb()
      .prepare("SELECT COUNT(*) AS cnt FROM notifications WHERE category = 'TENTATIVE_EXPIRED' AND dedup_key LIKE 'TENTATIVE_EXPIRED_PAID:%'")
      .get();
    assert.equal(Number(blockedNotifs2.cnt), Number(blockedNotifs1.cnt));

    // --- Cron tick path (serverless) runs the same processor ---
    const room104 = await roomIdByNumber('104');
    const c = await createTentative(api, admin, room104, today, out);
    const cId = Number(c.bookingId);
    await getDb().prepare('UPDATE bookings SET tentative_deadline_at = ? WHERE id = ?')
      .run(sqlTsOf(new Date(Date.now() - 60_000)), cId);
    const tick = await runCronTick(getDb(), { now: new Date() });
    const prop = tick.properties.find((x) => x.propertyId === 1);
    assert.ok(prop, 'cron tick property result');
    assert.ok(prop!.tentativeReleased.includes(cId), `cron tick released ${cId}: ${JSON.stringify(prop)}`);
    const cAfter = await getDb().prepare('SELECT status FROM bookings WHERE id = ?').get(cId);
    assert.equal(cAfter.status, 'CANCELLED');
  } finally {
    await close();
  }
});

test('settings: hold/warning validated (>=1, warning < hold), defaults 24/4 in booking policy', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');

    const get1 = await api('/api/settings', { token: admin });
    assert.equal(get1.json.bookingPolicy.tentativeHoldHours, 24);
    assert.equal(get1.json.bookingPolicy.tentativeWarningHoursBefore, 4);
    assert.equal(get1.json.settings.tentative_hold_hours, '24');
    assert.equal(get1.json.settings.tentative_warning_hours_before, '4');

    const ok = await api('/api/settings', {
      method: 'PUT', token: admin,
      body: { settings: { tentative_hold_hours: '48', tentative_warning_hours_before: '6' } }
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.bookingPolicy.tentativeHoldHours, 48);
    assert.equal(ok.json.bookingPolicy.tentativeWarningHoursBefore, 6);

    const zero = await api('/api/settings', {
      method: 'PUT', token: admin, body: { settings: { tentative_hold_hours: '0' } }
    });
    assert.equal(zero.status, 400, 'no 0/disabled hold');

    const warnTooBig = await api('/api/settings', {
      method: 'PUT', token: admin, body: { settings: { tentative_warning_hours_before: '48' } }
    });
    assert.equal(warnTooBig.status, 400, 'warning must be < hold (effective pair)');
  } finally {
    await close();
  }
});

test('success-screen helpers: WhatsApp normalization, message, check-in-now states, weekly tentative', () => {
  assert.equal(normalizeWhatsAppPhone('01012345678'), '201012345678');
  assert.equal(normalizeWhatsAppPhone('+20 101 234 5678'), '201012345678');
  assert.equal(normalizeWhatsAppPhone('00201012345678'), '201012345678');
  assert.equal(normalizeWhatsAppPhone('1012345678'), '201012345678');
  assert.equal(normalizeWhatsAppPhone('٠١٠١٢٣٤٥٦٧٨'), '201012345678');
  assert.equal(normalizeWhatsAppPhone('+966501234567'), '966501234567');
  assert.equal(normalizeWhatsAppPhone(''), null);
  assert.equal(normalizeWhatsAppPhone(null), null);
  assert.equal(normalizeWhatsAppPhone('123'), null);

  const data = {
    bookingNumber: 'BK-2026-0001', guestName: 'ضيف اختبار', roomNumbers: ['#102'],
    checkInDate: '2026-12-20', checkOutDate: '2026-12-22', nights: 2,
    total: 3600, paid: 1000, due: 2600, currency: 'EGP', status: 'CONFIRMED'
  };
  const link = whatsAppConfirmationLink('01012345678', data);
  assert.ok(link && link.startsWith('https://wa.me/201012345678?text='));
  assert.match(decodeURIComponent(link!), /تم تأكيد حجزك/);
  assert.match(decodeURIComponent(link!), /BK-2026-0001/);
  assert.equal(whatsAppConfirmationLink('', data), null, 'no phone = no button');

  const tentativeMsg = confirmationMessageAr({
    ...data, status: 'TENTATIVE', tentativeDeadlineAt: '2026-12-20 16:00:00'
  });
  assert.match(tentativeMsg, /قيد الانتظار/);
  assert.doesNotMatch(tentativeMsg, /تم تأكيد حجزك/);

  assert.equal(checkInNowState({ status: 'CONFIRMED', arrivalDate: '2026-12-19', today: '2026-12-19' }).kind, 'ready');
  assert.equal(checkInNowState({ status: 'TENTATIVE', arrivalDate: '2026-12-19', today: '2026-12-19' }).kind, 'tentative');
  assert.equal(checkInNowState({ status: 'CONFIRMED', arrivalDate: '2026-12-20', today: '2026-12-19' }).kind, 'not-today');
  assert.equal(checkInNowState({ status: 'CONFIRMED', arrivalDate: '2026-12-19', today: '2026-12-19', checkedIn: true }).kind, 'already-in');

  const stay = {
    id: 1, booking_id: 1, booking_number: 'BK-1', room_id: 1,
    check_in_date: '2026-12-20', check_out_date: '2026-12-22', status: 'TENTATIVE',
    full_name: 'Test', full_name_ar: 'اختبار'
  };
  assert.equal(stayStateOnDay(stay, '2026-12-21'), 'tentative');
  assert.equal(stayStateOnDay({ ...stay, status: 'CONFIRMED' }, '2026-12-21'), 'booked');
});
