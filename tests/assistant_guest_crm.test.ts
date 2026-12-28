import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { detectIntent } from '../server/services/assistantService.ts';
import { canSeeGuestCrm, getGuestCrmAnswer } from '../server/services/guestCrmAssistantService.ts';
import type { AuthUser } from '../server/middleware/auth.ts';
import { todayInPropertyTimezone } from '../server/services/collectionService.ts';
import { addDaysISO } from '../server/utils/crypto.ts';

/**
 * AI Guest CRM acceptance tests (read-only answers; the flags endpoint
 * is the only write, and it is manager-only).
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 *
 * Every answer is checked against the DIRECT source that owns it — the
 * stays/payments/guest_notes/guests tables — never against a hard-coded
 * figure alone, except the scenario inventory the seed itself
 * documents (rooms 103/104/301–304/401 are free of seed stays; seed
 * guests are خالد/إيلينا/طارق, so the synthetic CRM names cannot
 * collide with them).
 *
 * Scenario (all synthetic test guests, created by the named user):
 * - سليم المتكرر — 5 past 1-night stays (nightly 1,000), created by
 *   reception: stay1 APPROVED 1,000; stay2 APPROVED 1,000; stay3
 *   PENDING 500; stay4/5 unpaid. → visits 5, paid 2,000, open 2,500,
 *   pending 500, last visit = today − 2.
 * - نبيل الذهبي — GOLD «ضيف دائم منذ سنوات», CHECKED_IN in room 103
 *   (today → tomorrow, nightly 2,000, paid 2,000 approved), one open
 *   PREFERENCE note + one open COMPLAINT note.
 * - فادي المحظور — blacklisted «تلف في الغرفة وعدم دفع», 1 past stay
 *   (nightly 800, unpaid) → visits 1, open 800.
 * - تامر الجديد — no stays at all → visits 0, paid 0.
 * - كريم المشترك الأول / كريم المشترك الثاني — the ambiguity pair:
 *   both contain «كريم المشترك», neither equals it.
 * - وليد المدير — 1 past stay created by the manager (not reception).
 *
 * The deliberate non-answers under test, in one line each:
 * - a bare «فيه مشكلة؟» (no guest) stays an alerts question; a
 *   guest + problem («الضيف ده فيه مشكلة؟») is a guest question.
 * - «حجز أحمد عليه كام» stays booking_balance (no guest word).
 * - a receptionist asking about a manager-created guest's file gets
 *   «not found» — no leak of the manager's bookings or totals.
 * - a guest with no bookings at all is invisible to a receptionist
 *   (own-only scope), visible to the manager.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-crm-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  const { setupWebSocket } = await import('../server/ws.ts');
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDatabase();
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
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, text, json: json as Record<string, any> | null };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username} should succeed: ${res.text}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json!.token);
}

async function ask(api: ReturnType<typeof makeApi>, token: string, question: string) {
  const res = await api('/api/assistant/ask', { method: 'POST', token, body: { question } });
  assert.equal(res.status, 200, `ask should succeed: ${res.text}`);
  return res.json!;
}

async function userId(username: string): Promise<number> {
  const db = getDb();
  const row = await db.prepare('SELECT id FROM users WHERE property_id = 1 AND username = ?').get(username) as { id: number };
  assert.ok(row, `seed user ${username} must exist`);
  return Number(row.id);
}

let seedN = 0;

/** Insert a synthetic test guest directly. */
async function seedGuest(opts: {
  nameAr: string;
  nameEn: string;
  vipLevel?: string;
  vipReason?: string;
  blacklisted?: boolean;
  blacklistReason?: string;
}): Promise<{ id: number; code: string }> {
  seedN += 1;
  const db = getDb();
  const code = `GST-CRM-${seedN}`;
  const id = Number(
    (await db.prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number,
                           nationality, phone, vip_level, vip_reason, is_blacklisted, blacklist_reason, created_by)
       VALUES (1, ?, ?, ?, 'NATIONAL_ID', ?, 'Egyptian', '', ?, ?, ?, ?, ?)`
    ).run(
      code,
      opts.nameEn,
      opts.nameAr,
      `CRM-${seedN}`,
      opts.vipLevel ?? 'STANDARD',
      opts.vipReason ?? '',
      opts.blacklisted ? 1 : 0,
      opts.blacklistReason ?? '',
      await userId('reception')
    )).lastInsertRowid
  );
  return { id, code };
}

/** Insert a booking + 1-night stay + stay_guests row directly. */
async function seedStayForGuest(opts: {
  guestId: number;
  roomNumber: string;
  checkIn: string;
  checkOut: string;
  nightlyRate: number;
  status?: 'CONFIRMED' | 'CHECKED_IN';
  createdBy?: string;
}): Promise<{ bookingId: number; stayId: number; bookingNumber: string }> {
  seedN += 1;
  const db = getDb();
  const room = await db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id = 1 AND room_number = ?').get(opts.roomNumber) as {
    id: number;
    room_type_id: number;
  };
  assert.ok(room, `seed room ${opts.roomNumber} must exist`);
  const bookingNumber = `BK-CRM-${seedN}`;
  const stayStatus = opts.status ?? 'CONFIRMED';
  const bookingStatus = stayStatus === 'CHECKED_IN' ? 'CHECKED_IN' : 'CONFIRMED';
  const bk = Number(
    (await db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, payment_schedule,
                             deposit_expected, collection_mode, created_by, created_at)
       VALUES (1, ?, ?, ?, 'EGP', 'FULL', 0, 'PROPERTY_COLLECTED', ?, ?)`
    ).run(
      bookingNumber,
      opts.guestId,
      bookingStatus,
      opts.createdBy ? await userId(opts.createdBy) : await userId('reception'),
      new Date().toISOString().slice(0, 19).replace('T', ' ')
    )).lastInsertRowid
  );
  const stayId = Number(
    (await db.prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, meal_plan,
                          check_in_date, check_out_date, adults, nightly_rate, subtotal_room, tax_amount,
                          service_charge_amount, total_room_amount, status, collection_mode)
       VALUES (1, ?, ?, ?, ?, 'RO', ?, ?, 2, ?, ?, 0, 0, ?, ?, 'PROPERTY_COLLECTED')`
    ).run(
      bk,
      `ST-CRM-${seedN}`,
      room.id,
      room.room_type_id,
      opts.checkIn,
      opts.checkOut,
      opts.nightlyRate,
      opts.nightlyRate,
      opts.nightlyRate,
      stayStatus
    )).lastInsertRowid
  );
  await db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)').run(stayId, opts.guestId);
  return { bookingId: bk, stayId, bookingNumber };
}

/** Insert a payment directly (APPROVED or PENDING_APPROVAL). */
async function seedPayment(opts: {
  bookingId: number;
  amount: number;
  status: 'PENDING_APPROVAL' | 'APPROVED';
}): Promise<void> {
  seedN += 1;
  const db = getDb();
  const bk = await db.prepare('SELECT primary_guest_id FROM bookings WHERE id = ?').get(opts.bookingId) as { primary_guest_id: number };
  await db.prepare(
    `INSERT INTO payments (property_id, payment_number, direction, booking_id, guest_id, cash_box_id, payment_method,
                           amount, currency, status, gateway_status, original_amount, amount_booking_currency,
                           recorded_by, created_at)
     VALUES (1, ?, 'INBOUND', ?, ?, (SELECT id FROM cash_boxes WHERE code = 'CB-FD' AND property_id = 1), 'CASH',
             ?, 'EGP', ?, 'NOT_APPLICABLE', ?, ?, ?, ?)`
  ).run(
    `PAY-CRM-${seedN}`,
    opts.bookingId,
    bk.primary_guest_id,
    opts.amount,
    opts.status,
    opts.amount,
    opts.amount,
    await userId('reception'),
    new Date().toISOString().slice(0, 19).replace('T', ' ')
  );
}

async function seedNote(opts: { guestId: number; type: 'PREFERENCE' | 'COMPLAINT'; title: string }): Promise<void> {
  const db = getDb();
  await db.prepare(
    `INSERT INTO guest_notes (property_id, guest_id, note_type, title, details, status, created_by)
     VALUES (1, ?, ?, ?, '', 'OPEN', ?)`
  ).run(opts.guestId, opts.type, opts.title, await userId('reception'));
}

interface CrmScenario {
  today: string;
  repeat: { id: number; code: string };
  vip: { id: number; code: string };
  blacklisted: { id: number; code: string };
  fresh: { id: number; code: string };
  ambA: { id: number; code: string };
  ambB: { id: number; code: string };
  mgrGuest: { id: number; code: string };
  repeatBooking1: number;
}

async function seedCrmScenario(today: string): Promise<CrmScenario> {
  const repeat = await seedGuest({ nameAr: 'سليم المتكرر', nameEn: 'Salim Repeat' });
  const repeatRooms = ['103', '104', '301', '302', '303'];
  const repeatDaysAgo = [60, 45, 30, 15, 2];
  let repeatBooking1 = 0;
  for (let i = 0; i < repeatRooms.length; i++) {
    const roomNumber = repeatRooms[i];
    const s = await seedStayForGuest({
      guestId: repeat.id,
      roomNumber,
      checkIn: addDaysISO(today, -repeatDaysAgo[i]),
      checkOut: addDaysISO(today, -repeatDaysAgo[i] + 1),
      nightlyRate: 1000
    });
    if (i === 0) repeatBooking1 = s.bookingId;
    if (i === 0) await seedPayment({ bookingId: s.bookingId, amount: 1000, status: 'APPROVED' });
    if (i === 1) await seedPayment({ bookingId: s.bookingId, amount: 1000, status: 'APPROVED' });
    if (i === 2) await seedPayment({ bookingId: s.bookingId, amount: 500, status: 'PENDING_APPROVAL' });
  }

  const vip = await seedGuest({ nameAr: 'نبيل الذهبي', nameEn: 'Nabil Golden', vipLevel: 'GOLD', vipReason: 'ضيف دائم منذ سنوات' });
  const vipStay = await seedStayForGuest({
    guestId: vip.id,
    roomNumber: '103',
    checkIn: today,
    checkOut: addDaysISO(today, 1),
    nightlyRate: 2000,
    status: 'CHECKED_IN'
  });
  await seedPayment({ bookingId: vipStay.bookingId, amount: 2000, status: 'APPROVED' });
  await seedNote({ guestId: vip.id, type: 'PREFERENCE', title: 'يفضل غرفة هادئة بعيدة عن المصعد' });
  await seedNote({ guestId: vip.id, type: 'COMPLAINT', title: 'تأخر تنظيف الغرفة' });

  const blacklisted = await seedGuest({
    nameAr: 'فادي المحظور',
    nameEn: 'Fadi Blocked',
    blacklisted: true,
    blacklistReason: 'تلف في الغرفة وعدم دفع'
  });
  await seedStayForGuest({
    guestId: blacklisted.id,
    roomNumber: '304',
    checkIn: addDaysISO(today, -10),
    checkOut: addDaysISO(today, -9),
    nightlyRate: 800
  });

  const fresh = await seedGuest({ nameAr: 'تامر الجديد', nameEn: 'Tamer New' });
  const ambA = await seedGuest({ nameAr: 'كريم المشترك الأول', nameEn: 'Karim Shared First' });
  const ambB = await seedGuest({ nameAr: 'كريم المشترك الثاني', nameEn: 'Karim Shared Second' });

  const mgrGuest = await seedGuest({ nameAr: 'وليد المدير', nameEn: 'Walid Manager' });
  await seedStayForGuest({
    guestId: mgrGuest.id,
    roomNumber: '401',
    checkIn: addDaysISO(today, -5),
    checkOut: addDaysISO(today, -4),
    nightlyRate: 1200,
    createdBy: 'manager'
  });

  return { today, repeat, vip, blacklisted, fresh, ambA, ambB, mgrGuest, repeatBooking1 };
}

/* ------------------------- intent ------------------------- */

test('guest CRM intent: guest questions route to guest_crm, neighbours keep theirs', () => {
  assert.equal(detectIntent('الضيف سليم المتكرر جه كام مرة؟').intent, 'guest_crm');
  assert.equal(detectIntent('نبيل الذهبي VIP؟').intent, 'guest_crm');
  assert.equal(detectIntent('الضيف ده فيه مشكلة؟').intent, 'guest_crm');
  assert.equal(detectIntent('ضيف الغرفة 103').intent, 'guest_crm');
  assert.equal(detectIntent('ضيف الغرفة 103').roomNumber, '103');
  assert.equal(detectIntent('الضيف فادي المحظور في القائمة السوداء؟').intent, 'guest_crm');
  // Neighbours pinned — these must NOT become guest_crm.
  assert.equal(detectIntent('فيه مشكلة؟').intent, 'alerts');
  assert.equal(detectIntent('فيه حاجة غلط؟').intent, 'alerts');
  assert.equal(detectIntent('حجز أحمد عليه كام').intent, 'booking_balance');
  assert.equal(detectIntent('هل متاح يوم 20؟').intent, 'availability');
  assert.equal(detectIntent('مين عليه فلوس؟').intent, 'collections');
});

/* ------------------------- repeat guest ------------------------- */

test('guest CRM: repeat guest — 5 visits, last visit, paid/open/pending match the source tables', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    const sc = await seedCrmScenario(today);
    const mgr = await loginAs(api, 'manager');

    // Direct-source expectations (not hard-coded): visits + last visit
    // from stay_guests; paid/pending from payments.
    const db = getDb();
    const src = await db.prepare(
      `SELECT COUNT(*) AS visits, MAX(s.check_in_date) AS last_visit
       FROM stays s JOIN stay_guests sg ON sg.stay_id = s.id WHERE sg.guest_id = ?`
    ).get(sc.repeat.id) as { visits: number; last_visit: string };
    const paid = await db.prepare(
      `SELECT COALESCE(SUM(amount), 0) AS n FROM payments WHERE guest_id = ? AND status = 'APPROVED'`
    ).get(sc.repeat.id) as { n: number };
    const pending = await db.prepare(
      `SELECT COALESCE(SUM(amount), 0) AS n FROM payments WHERE guest_id = ? AND status = 'PENDING_APPROVAL'`
    ).get(sc.repeat.id) as { n: number };

    const res = await ask(api, mgr, 'الضيف سليم المتكرر جه كام مرة؟');
    assert.equal(res.refused, false);
    assert.equal(res.rich?.kind, 'guest_crm');
    assert.equal(res.rich.visits, src.visits, 'visits must match stay_guests');
    assert.equal(res.rich.visits, 5);
    assert.equal(res.rich.lastVisit, src.last_visit, 'last visit must match MAX(check_in_date)');
    assert.equal(res.rich.lastVisit, addDaysISO(today, -2));
    assert.equal(res.rich.totalPaidBase, paid.n, 'paid must match approved payments');
    assert.equal(res.rich.totalPaidBase, 2000);
    assert.equal(res.rich.pendingAmountBase, pending.n, 'pending must match pending payments');
    assert.equal(res.rich.pendingAmountBase, 500);
    // Open balance: stay3 guestDue 500 (1,000 − 500 pending) + stay4/5
    // 1,000 each unpaid = 2,500.
    assert.equal(res.rich.openBalanceBase, 2500);
    assert.equal(res.rich.isBlacklisted, false);
    assert.equal(res.rich.ownOnly, false);
    assert.match(res.answer, /الزيارات: 5/);
    assert.match(res.answer, /المتبقي عليه: 2,500/);
  } finally {
    await close();
  }
});

/* ------------------------- VIP guest ------------------------- */

test('guest CRM: VIP guest — level + reason + preferences + complaint + current stay', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    const sc = await seedCrmScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'نبيل الذهبي VIP؟');
    assert.equal(res.refused, false);
    assert.equal(res.rich?.kind, 'guest_crm');
    assert.equal(res.rich.vipLevel, 'GOLD');
    assert.equal(res.rich.vipLabel, 'ذهبي');
    assert.equal(res.rich.vipReason, 'ضيف دائم منذ سنوات');
    assert.equal(res.rich.visits, 1);
    assert.equal(res.rich.totalPaidBase, 2000);
    assert.equal(res.rich.openBalanceBase, 0);
    assert.equal(res.rich.currentStay?.roomNumber, '103');
    assert.ok(
      res.rich.preferences.some((p: string) => p.includes('يفضل غرفة هادئة بعيدة عن المصعد')),
      'the PREFERENCE note must surface as a preference'
    );
    assert.equal(res.rich.openComplaintsCount, 1);
    assert.ok(
      res.rich.openComplaints.some((c: { title: string }) => c.title.includes('تأخر تنظيف الغرفة')),
      'the open COMPLAINT must surface'
    );
    assert.match(res.answer, /ذهبي/);
    assert.match(res.answer, /شكاوى مفتوحة \(1\)/);
    assert.match(res.answer, /مقيم الآن: غرفة 103/);
    // Same guest by room: the CHECKED_IN stay in 103 wins.
    const byRoom = await ask(api, mgr, 'ضيف الغرفة 103');
    assert.equal(byRoom.rich?.kind, 'guest_crm');
    assert.equal(byRoom.rich.guestCode, sc.vip.code);
    assert.equal(byRoom.rich.currentStay?.roomNumber, '103');
  } finally {
    await close();
  }
});

/* ------------------------- blacklisted guest ------------------------- */

test('guest CRM: blacklisted guest — warning is prominent and never hidden', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    const sc = await seedCrmScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'الضيف فادي المحظور فيه مشكلة؟');
    assert.equal(res.refused, false);
    assert.equal(res.rich?.kind, 'guest_crm');
    assert.equal(res.rich.isBlacklisted, true);
    assert.equal(res.rich.blacklistReason, 'تلف في الغرفة وعدم دفع');
    assert.equal(res.rich.visits, 1);
    assert.equal(res.rich.openBalanceBase, 800);
    // The warning is the FIRST line of the answer, with the reason.
    assert.match(res.answer, /^ملف الضيف[^\n]*\n⚠ تحذير: هذا الضيف في القائمة السوداء/);
    assert.ok(res.answer.includes('تلف في الغرفة وعدم دفع'), 'the reason must be in the answer');
    assert.match(res.answer, /المتبقي عليه: 800/);
  } finally {
    await close();
  }
});

/* ------------------------- new / unknown / ambiguous ------------------------- */

test('guest CRM: new guest, unknown name, and ambiguous name', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    const sc = await seedCrmScenario(today);
    const mgr = await loginAs(api, 'manager');

    const fresh = await ask(api, mgr, 'الضيف تامر الجديد جه كام مرة؟');
    assert.equal(fresh.refused, false);
    assert.equal(fresh.rich?.kind, 'guest_crm');
    assert.equal(fresh.rich.visits, 0);
    assert.equal(fresh.rich.totalPaidBase, 0);
    assert.equal(fresh.rich.lastVisit, null);
    assert.match(fresh.answer, /بلا زيارات سابقة/);

    const unknown = await ask(api, mgr, 'الضيف زائر وهمي جه كام مرة؟');
    assert.equal(unknown.refused, false);
    assert.equal(unknown.rich, null);
    assert.match(unknown.answer, /لم أجد ضيفًا/);

    const amb = await ask(api, mgr, 'الضيف كريم المشترك جه كام مرة؟');
    assert.equal(amb.refused, false);
    assert.equal(amb.rich, null);
    assert.ok(amb.answer.includes(sc.ambA.code), 'disambiguation must list the first candidate');
    assert.ok(amb.answer.includes(sc.ambB.code), 'disambiguation must list the second candidate');
  } finally {
    await close();
  }
});

/* ------------------------- reception own-only ------------------------- */

test('guest CRM: reception sees only his own bookings — no leak of the manager guest', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    const sc = await seedCrmScenario(today);
    const rec = await loginAs(api, 'reception');

    // His own guest: full answer, flagged own-only.
    const own = await ask(api, rec, 'الضيف سليم المتكرر جه كام مرة؟');
    assert.equal(own.refused, false);
    assert.equal(own.rich?.kind, 'guest_crm');
    assert.equal(own.rich.ownOnly, true);
    assert.equal(own.rich.visits, 5);
    assert.equal(own.rich.totalPaidBase, 2000);
    assert.match(own.answer, /حجوزاتك فقط/);

    // The manager-created guest is simply «not found» — the answer
    // echoes only the name the receptionist himself typed; it must not
    // leak the guest's code, visits, or totals.
    const mgrGuest = await ask(api, rec, 'الضيف وليد المدير جه كام مرة؟');
    assert.equal(mgrGuest.refused, false);
    assert.equal(mgrGuest.rich, null);
    assert.match(mgrGuest.answer, /لم أجد ضيفًا/);
    assert.ok(!mgrGuest.answer.includes(sc.mgrGuest.code), 'no leak of the hidden guest code');
    assert.ok(!mgrGuest.answer.includes('1,200'), 'no leak of the hidden guest totals');

    // A guest with no bookings at all is invisible to reception.
    const fresh = await ask(api, rec, 'الضيف تامر الجديد جه كام مرة؟');
    assert.equal(fresh.rich, null);
    assert.match(fresh.answer, /لم أجد ضيفًا/);
  } finally {
    await close();
  }
});

/* ------------------------- refusal ------------------------- */

test('guest CRM refusal: a user without guests.view is refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedCrmScenario(today);

    // HTTP level: housekeeping has no guests.view.
    const hk = await loginAs(api, 'housekeeping');
    const res = await ask(api, hk, 'الضيف سليم المتكرر جه كام مرة؟');
    assert.equal(res.refused, true);
    assert.equal(res.rich, null);
    assert.match(res.answer, /مش قادر أساعدك في النقطة دي/);

    // Service level: a permission-less user gets null.
    const db = getDb();
    const nobody: AuthUser = {
      id: 999,
      propertyId: 1,
      username: 'nobody',
      fullName: 'Nobody',
      roleId: 0,
      roleCode: 'NONE',
      roleNameAr: '',
      roleNameEn: '',
      department: '',
      preferredLang: 'ar',
      permissions: []
    };
    assert.equal(canSeeGuestCrm(nobody), false);
    assert.equal(await getGuestCrmAnswer(db, nobody, 'سليم المتكرر'), null);
  } finally {
    await close();
  }
});

/* ------------------------- flags endpoint (manager-only) ------------------------- */

test('guest flags: manager sets VIP/blacklist, reception is 403, blacklist needs a reason', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    const sc = await seedCrmScenario(today);
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');

    // Reception cannot set flags at all.
    const recPatch = await api(`/api/guests/${sc.fresh.id}/flags`, {
      method: 'PATCH',
      token: rec,
      body: { vipLevel: 'VIP', vipReason: 'x' }
    });
    assert.equal(recPatch.status, 403, `reception PATCH flags must be 403: ${recPatch.text}`);

    // Reception cannot create a VIP guest either.
    const recCreate = await api('/api/guests', {
      method: 'POST',
      token: rec,
      body: { fullNameAr: 'اختبار ممنوع', fullName: 'Forbidden Test', vipLevel: 'VIP' }
    });
    assert.equal(recCreate.status, 403, `reception create-VIP must be 403: ${recCreate.text}`);

    // Reception cannot smuggle a VIP level through a booking edit.
    const recEdit = await api(`/api/reservations/bookings/${sc.repeatBooking1}`, {
      method: 'PATCH',
      token: rec,
      body: { guest: { vipLevel: 'VIP' } }
    });
    assert.equal(recEdit.status, 403, `reception booking-edit VIP must be 403: ${recEdit.text}`);

    // Manager: blacklist without a reason is refused.
    const noReason = await api(`/api/guests/${sc.fresh.id}/flags`, {
      method: 'PATCH',
      token: mgr,
      body: { isBlacklisted: true, blacklistReason: '' }
    });
    assert.equal(noReason.status, 400, `blacklist without reason must be 400: ${noReason.text}`);

    // Manager: set VIP + reason, then blacklist with a reason.
    const vip = await api(`/api/guests/${sc.fresh.id}/flags`, {
      method: 'PATCH',
      token: mgr,
      body: { vipLevel: 'GOLD', vipReason: 'ضيف دائم' }
    });
    assert.equal(vip.status, 200, `manager PATCH flags must succeed: ${vip.text}`);
    assert.equal(vip.json!.flags.vip_level, 'GOLD');
    assert.equal(vip.json!.flags.vip_reason, 'ضيف دائم');

    const bl = await api(`/api/guests/${sc.fresh.id}/flags`, {
      method: 'PATCH',
      token: mgr,
      body: { isBlacklisted: true, blacklistReason: 'سلوك سيئ' }
    });
    assert.equal(bl.status, 200, `manager blacklist must succeed: ${bl.text}`);
    assert.equal(bl.json!.flags.is_blacklisted, 1);
    assert.equal(bl.json!.flags.blacklist_reason, 'سلوك سيئ');

    // The flags are visible on the guest record — and the assistant
    // now warns about the newly blacklisted guest.
    const detail = await api(`/api/guests/${sc.fresh.id}`, { token: mgr });
    assert.equal(detail.status, 200);
    assert.equal(detail.json!.guest.is_blacklisted, 1);
    assert.equal(detail.json!.guest.blacklist_reason, 'سلوك سيئ');
    assert.equal(detail.json!.guest.vip_level, 'GOLD');

    const warned = await ask(api, mgr, 'الضيف تامر الجديد فيه مشكلة؟');
    assert.equal(warned.rich?.isBlacklisted, true);
    assert.ok(warned.answer.includes('سلوك سيئ'), 'the new blacklist reason must appear in the answer');
    assert.match(warned.answer, /⚠ تحذير: هذا الضيف في القائمة السوداء/);

    // Manager: un-blacklisting clears the reason.
    const unbl = await api(`/api/guests/${sc.fresh.id}/flags`, {
      method: 'PATCH',
      token: mgr,
      body: { isBlacklisted: false }
    });
    assert.equal(unbl.status, 200, `manager un-blacklist must succeed: ${unbl.text}`);
    assert.equal(unbl.json!.flags.is_blacklisted, 0);
    assert.equal(unbl.json!.flags.blacklist_reason, '');
  } finally {
    await close();
  }
});
