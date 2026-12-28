import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { detectIntent } from '../server/services/assistantService.ts';
import { canSeeWhatsApp, getWhatsAppDraftAnswer } from '../server/services/whatsappDraftsAssistantService.ts';
import type { AuthUser } from '../server/middleware/auth.ts';
import { todayInPropertyTimezone } from '../server/services/collectionService.ts';
import { addDaysISO } from '../server/utils/crypto.ts';

/**
 * AI WhatsApp drafts acceptance tests (wave-1 item 9) — DRAFTS ONLY.
 * The assistant never sends a message: every answer is a ready-to-copy
 * draft in Astro's voice plus a wa.me link, and the answer text always
 * says sending is manual.
 *
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 *
 * The seed already carries the three main guests (created by reception):
 * - خالد منصور السيد (GST-1001, VIP, +201009998877, DOB 1990-05-14,
 *   BK-2026-0001 room 101 CHECKED_IN yesterday → +3 days, folio 5,400,
 *   one PENDING_APPROVAL payment of 2,000 → guestDue 3,400, pending 2,000).
 * - إيلينا روستوفا (GST-1002, Russian, PASSPORT, +79165550199,
 *   DOB 1988-09-22, BK-2026-0002 room 202 CONFIRMED today → +3 days,
 *   7,800, no payments, no OCR document → missing docs).
 * - طارق عبد الرحمن (GST-1003, GOLD, +201223334455, DOB 1985-11-02,
 *   BK-2026-0003 room 201 CHECKED_IN −2 days → today, 5,200, no
 *   payments yet → due 5,200; checkout today).
 *
 * The scenario plants (rooms 103/104/301 are free of seed stays):
 * - سليم المحظور — blacklisted «تلف في الغرفة وعدم دفع», CHECKED_IN
 *   room 103 (today → tomorrow, nightly 800, unpaid) → due 800.
 * - كريم المشترك الأول / كريم المشترك الثاني — the ambiguity pair:
 *   both contain «كريم المشترك», neither equals it.
 * - وليد المدير — 1 past stay created by the manager (room 104
 *   CHECKED_OUT −3 days → −2 days, nightly 1,000, unpaid).
 * - ضيف بلا تليفون — no phone, no DOB, CHECKED_IN room 301
 *   (today → tomorrow, nightly 1,000) → due 1,000, waLink null.
 * - نهى عيد ميلاد — DOB = today, no stay at all.
 *
 * The deliberate non-answers under test, in one line each:
 * - «اعمل رسالة ترحيب» drafts (rule 0c0 runs before money_action,
 *   even though «اعمل» is a money-action token).
 * - a payment reminder never demands a pending amount: the draft
 *   says 3,400 (guestDue), the 2,000 pending is a note to the user.
 * - a payment reminder for a guest with nothing due is an honest
 *   non-answer, not a draft demanding 0.
 * - a blacklisted guest gets a warning first, never a quiet welcome.
 * - a receptionist asking about a manager-created guest gets
 *   «not found» — no leak of the guest's code or totals.
 * - a bare «شكرًا» to the assistant and «فكرني أدفع بكرة» are NOT
 *   WhatsApp questions.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-wa-${Date.now()}-${bootN}.db`);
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

async function guestIdByCode(code: string): Promise<number> {
  const db = getDb();
  const row = await db.prepare('SELECT id FROM guests WHERE property_id = 1 AND guest_code = ?').get(code) as { id: number };
  assert.ok(row, `seed guest ${code} must exist`);
  return Number(row.id);
}

async function bookingIdByNumber(number: string): Promise<number> {
  const db = getDb();
  const row = await db.prepare('SELECT id FROM bookings WHERE property_id = 1 AND booking_number = ?').get(number) as { id: number };
  assert.ok(row, `seed booking ${number} must exist`);
  return Number(row.id);
}

let seedN = 0;

/** Insert a synthetic test guest directly. */
async function seedGuest(opts: {
  nameAr: string;
  nameEn: string;
  phone?: string;
  dob?: string | null;
  nationality?: string;
  documentType?: string;
  vipLevel?: string;
  blacklisted?: boolean;
  blacklistReason?: string;
  createdBy?: string;
}): Promise<{ id: number; code: string }> {
  seedN += 1;
  const db = getDb();
  const code = `GST-WA-${seedN}`;
  const id = Number(
    (await db.prepare(
      `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number,
                           nationality, date_of_birth, phone, vip_level, is_blacklisted, blacklist_reason, created_by)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      code,
      opts.nameEn,
      opts.nameAr,
      opts.documentType ?? 'NATIONAL_ID',
      `WA-${seedN}`,
      opts.nationality ?? 'Egyptian',
      opts.dob === undefined ? '' : opts.dob,
      opts.phone ?? '',
      opts.vipLevel ?? 'STANDARD',
      opts.blacklisted ? 1 : 0,
      opts.blacklistReason ?? '',
      await userId(opts.createdBy ?? 'reception')
    )).lastInsertRowid
  );
  return { id, code };
}

/** Insert a booking + stay + stay_guests row directly (with the posted ROOM folio charge for non-CONFIRMED stays). */
async function seedStayForGuest(opts: {
  guestId: number;
  roomNumber: string;
  checkIn: string;
  checkOut: string;
  nightlyRate: number;
  total?: number;
  status?: 'CONFIRMED' | 'CHECKED_IN' | 'CHECKED_OUT';
  createdBy?: string;
}): Promise<{ bookingId: number; stayId: number; bookingNumber: string }> {
  seedN += 1;
  const db = getDb();
  const room = await db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id = 1 AND room_number = ?').get(opts.roomNumber) as {
    id: number;
    room_type_id: number;
  };
  assert.ok(room, `seed room ${opts.roomNumber} must exist`);
  const bookingNumber = `BK-WA-${seedN}`;
  const stayStatus = opts.status ?? 'CONFIRMED';
  const total = opts.total ?? opts.nightlyRate;
  const bk = Number(
    (await db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, payment_schedule,
                             deposit_expected, collection_mode, created_by, created_at)
       VALUES (1, ?, ?, ?, 'EGP', 'FULL', 0, 'PROPERTY_COLLECTED', ?, ?)`
    ).run(
      bookingNumber,
      opts.guestId,
      stayStatus,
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
      `ST-WA-${seedN}`,
      room.id,
      room.room_type_id,
      opts.checkIn,
      opts.checkOut,
      opts.nightlyRate,
      total,
      total,
      stayStatus
    )).lastInsertRowid
  );
  await db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)').run(stayId, opts.guestId);
  if (stayStatus !== 'CONFIRMED') {
    await db.prepare(
      `INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
                                  description, quantity, unit_price, tax_amount, total_amount, charge_date, created_by)
       VALUES (1, ?, ?, ?, 'ROOM', 'RESERVATIONS', ?, ?, 1, ?, 0, ?, ?, 1)`
    ).run(bk, stayId, opts.guestId, String(stayId), `إقامة غرفة ${opts.roomNumber}`, total, total, opts.checkIn);
  }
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
    `PAY-WA-${seedN}`,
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

/** Insert an APPROVED OCR document for a guest. */
async function seedApprovedDoc(guestId: number): Promise<void> {
  const db = getDb();
  await db.prepare(
    `INSERT INTO ocr_documents (property_id, guest_id, document_type, image_path, extracted_json,
                                confidence_json, corrected_json, status, scanned_by)
     VALUES (1, ?, 'NATIONAL_ID', '/tmp/wa-test.jpg', '{}', '{}', '{}', 'APPROVED', ?)`
  ).run(guestId, await userId('reception'));
}

async function seedWaScenario(today: string): Promise<{
  blacklisted: { id: number; code: string };
  ambA: { id: number; code: string };
  ambB: { id: number; code: string };
  mgrGuest: { id: number; code: string };
  noPhone: { id: number; code: string };
  birthdayToday: { id: number; code: string };
}> {
  const blacklisted = await seedGuest({
    nameAr: 'سليم المحظور',
    nameEn: 'Selim El-Mahzour',
    phone: '+201112223344',
    blacklisted: true,
    blacklistReason: 'تلف في الغرفة وعدم دفع',
  });
  await seedStayForGuest({
    guestId: blacklisted.id,
    roomNumber: '103',
    checkIn: today,
    checkOut: addDaysISO(today, 1),
    nightlyRate: 800,
    status: 'CHECKED_IN',
  });

  const ambA = await seedGuest({ nameAr: 'كريم المشترك الأول', nameEn: 'Karim El-Moshtarak El-Awwal', phone: '+201000000001' });
  const ambB = await seedGuest({ nameAr: 'كريم المشترك الثاني', nameEn: 'Karim El-Moshtarak El-Thani', phone: '+201000000002' });

  const mgrGuest = await seedGuest({ nameAr: 'وليد المدير', nameEn: 'Walid El-Mudir', phone: '+201000000003', createdBy: 'manager' });
  await seedStayForGuest({
    guestId: mgrGuest.id,
    roomNumber: '104',
    checkIn: addDaysISO(today, -3),
    checkOut: addDaysISO(today, -2),
    nightlyRate: 1000,
    status: 'CHECKED_OUT',
    createdBy: 'manager',
  });

  const noPhone = await seedGuest({ nameAr: 'ضيف بلا تليفون', nameEn: 'Guest No Phone', phone: '', dob: null });
  await seedStayForGuest({
    guestId: noPhone.id,
    roomNumber: '301',
    checkIn: today,
    checkOut: addDaysISO(today, 1),
    nightlyRate: 1000,
    status: 'CHECKED_IN',
  });

  const birthdayToday = await seedGuest({ nameAr: 'نهى عيد ميلاد', nameEn: 'Noha Eid Milad', phone: '+201000000004', dob: today });

  return { blacklisted, ambA, ambB, mgrGuest, noPhone, birthdayToday };
}

/* ------------------------- gates ------------------------- */

test('WhatsApp drafts: gate is guests.view; manager and reception pass, housekeeping and accountant are refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');

    assert.equal(canSeeWhatsApp({ permissions: ['guests.view'] } as unknown as AuthUser), true);
    assert.equal(canSeeWhatsApp({ permissions: [] } as unknown as AuthUser), false);

    // Service level: a permission-less user gets null from the gate.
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
      permissions: [],
    };
    assert.equal(canSeeWhatsApp(nobody), false);
    assert.equal(
      (await getWhatsAppDraftAnswer(db, nobody, { template: 'welcome', language: 'ar', roomNumber: '101' })).rich,
      null
    );

    // HTTP level: housekeeping + accountant have no guests.view.
    const hk = await loginAs(api, 'housekeeping');
    const hkRes = await ask(api, hk, 'ابعت رسالة ترحيب لخالد منصور السيد');
    assert.equal(hkRes.refused, true);
    assert.equal(hkRes.rich, null);
    assert.match(hkRes.answer, /مش قادر أساعدك في النقطة دي/);

    const acc = await loginAs(api, 'accountant');
    const accRes = await ask(api, acc, 'ابعت رسالة ترحيب لخالد منصور السيد');
    assert.equal(accRes.refused, true);
    assert.equal(accRes.rich, null);

    // Manager + reception pass the gate.
    const mgrRes = await ask(api, mgr, 'ابعت رسالة ترحيب لضيف غرفة 101');
    assert.equal(mgrRes.refused, false);
    assert.equal(mgrRes.rich?.kind, 'whatsapp');
    const recRes = await ask(api, rec, 'ابعت رسالة ترحيب لضيف غرفة 101');
    assert.equal(recRes.refused, false);
    assert.equal(recRes.rich?.kind, 'whatsapp');
  } finally {
    await close();
  }
});

/* ------------------------- welcome ------------------------- */

test('WhatsApp welcome: by room 101 — draft, wa.me link, hotel name, dates', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'ابعت رسالة ترحيب لضيف غرفة 101');
    assert.equal(res.refused, false);
    assert.equal(res.intent, 'wa_welcome');
    assert.equal(res.rich?.kind, 'whatsapp');
    assert.equal(res.rich.template, 'welcome');
    assert.equal(res.rich.language, 'ar');
    assert.equal(res.rich.guestNameAr, 'خالد منصور السيد');
    assert.equal(res.rich.guestCode, 'GST-1001');
    assert.equal(res.rich.roomNumber, '101');
    assert.equal(res.rich.bookingNumber, 'BK-2026-0001');
    assert.equal(res.rich.phone, '+201009998877');
    assert.equal(res.rich.ownOnly, false);
    assert.equal(res.rich.isBlacklisted, false);
    assert.equal(res.rich.vipLabel, 'VIP');
    assert.ok(String(res.rich.waLink).startsWith('https://wa.me/201009998877?text='), 'wa.me link uses the digits');
    assert.match(res.rich.draft, /أهلاً بيك يا خالد منصور السيد في فندق ومنتجع كيلاني/);
    assert.match(res.rich.draft, /غرفة 101/);
    assert.match(res.rich.draft, /إقامة سعيدة/);
    assert.match(res.answer, /مسودة رسالة ترحيب/);
    assert.match(res.answer, /مببعتش رسايل/);
    // The draft is in the answer too (API/text users get it).
    assert.ok(res.answer.includes(res.rich.draft), 'answer carries the draft text');
  } finally {
    await close();
  }
});

test('WhatsApp welcome: by name with the dative لـ — «ابعت رسالة ترحيب لخالد منصور السيد»', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'ابعت رسالة ترحيب لخالد منصور السيد');
    assert.equal(res.intent, 'wa_welcome');
    assert.equal(res.rich?.guestCode, 'GST-1001');
    assert.equal(res.rich?.roomNumber, '101');
  } finally {
    await close();
  }
});

test('WhatsApp welcome: «اعمل رسالة ترحيب» drafts — rule 0c0 runs before money_action', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    // detectIntent level: «اعمل» is a money-action token, but the
    // draft carve-out must win.
    assert.equal(detectIntent('اعمل رسالة ترحيب لخالد منصور السيد').intent, 'wa_welcome');
    assert.equal(detectIntent('اعمل رسالة ترحيب').intent, 'wa_welcome');

    const res = await ask(api, mgr, 'اعمل رسالة ترحيب لخالد منصور السيد');
    assert.equal(res.intent, 'wa_welcome');
    assert.equal(res.refused, false);
    assert.equal(res.rich?.guestCode, 'GST-1001');
  } finally {
    await close();
  }
});

/* ------------------------- payment reminder ------------------------- */

test('WhatsApp payment: named debtor — draft says 3,400 (guestDue), pending 2,000 is a note to the user only', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    // Cross-check against the direct source: folio 5,400 − pending
    // 2,000 = guestDue 3,400 (the same source as the bookings page).
    const db = getDb();
    const folio = (await db.prepare("SELECT COALESCE(SUM(total_amount), 0) AS t FROM folio_charges WHERE booking_id = ? AND status = 'POSTED'").get(await bookingIdByNumber('BK-2026-0001')) as { t: number }).t;
    const pending = (await db.prepare("SELECT COALESCE(SUM(amount), 0) AS t FROM payments WHERE booking_id = ? AND status = 'PENDING_APPROVAL'").get(await bookingIdByNumber('BK-2026-0001')) as { t: number }).t;
    assert.equal(folio, 5400);
    assert.equal(pending, 2000);

    const res = await ask(api, mgr, 'فكّر خالد منصور السيد اللي عليه فلوس');
    assert.equal(res.intent, 'wa_payment');
    assert.equal(res.refused, false);
    assert.equal(res.rich?.kind, 'whatsapp');
    assert.equal(res.rich.template, 'payment');
    assert.equal(res.rich.amountDue, 3400);
    assert.equal(res.rich.pendingAmount, 2000);
    assert.equal(res.rich.currency, 'EGP');
    assert.match(res.rich.draft, /3,400\.00 EGP/);
    assert.match(res.rich.draft, /غرفة 101/);
    // The draft NEVER demands the pending amount as unpaid.
    assert.ok(!res.rich.draft.includes('2,000'), 'draft must not mention the pending 2,000');
    assert.match(res.answer, /بانتظار الاعتماد/);
    assert.match(res.answer, /مش محسوب في المبلغ اللي في الرسالة/);
  } finally {
    await close();
  }
});

test('WhatsApp payment: «فكّر الضيف اللي عليه فلوس» with no guest named — asks «لمين؟» with the debtors list', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'فكّر الضيف اللي عليه فلوس');
    assert.equal(res.intent, 'wa_payment');
    assert.equal(res.refused, false);
    assert.equal(res.rich, null);
    assert.match(res.answer, /لمين أجهز تذكير بالدفع؟/);
    assert.match(res.answer, /اللي عليهم فلوس:/);
    assert.match(res.answer, /خالد منصور السيد — غرفة 101: 3,400\.00 EGP/);
    assert.match(res.answer, /طارق عبد الرحمن — غرفة 201: 5,200\.00 EGP/);
  } finally {
    await close();
  }
});

test('WhatsApp payment: by room — «ابعت تذكير بالدفع لغرفة 101»', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'ابعت تذكير بالدفع لغرفة 101');
    assert.equal(res.intent, 'wa_payment');
    assert.equal(res.rich?.amountDue, 3400);
    assert.equal(res.rich?.pendingAmount, 2000);
  } finally {
    await close();
  }
});

test('WhatsApp payment: guest with nothing due is an honest non-answer, not a draft demanding 0', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    // Pay طارق's 5,200 in full first (approved).
    await seedPayment({ bookingId: await bookingIdByNumber('BK-2026-0003'), amount: 5200, status: 'APPROVED' });

    const res = await ask(api, mgr, 'ابعت تذكير بالدفع لطارق عبد الرحمن');
    assert.equal(res.intent, 'wa_payment');
    assert.equal(res.refused, false);
    assert.equal(res.rich, null);
    assert.match(res.answer, /مفيش عليه مبلغ مستحق/);
  } finally {
    await close();
  }
});

/* ------------------------- pre-arrival ------------------------- */

test('WhatsApp pre-arrival: room 202 (Elena, arriving today) — missing-docs line', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'ابعت رسالة قبل الوصول لضيف غرفة 202');
    assert.equal(res.intent, 'wa_pre_arrival');
    assert.equal(res.refused, false);
    assert.equal(res.rich?.kind, 'whatsapp');
    assert.equal(res.rich.template, 'pre_arrival');
    assert.equal(res.rich.guestNameAr, 'إيلينا روستوفا');
    assert.equal(res.rich.roomNumber, '202');
    assert.equal(res.rich.missingDocs, true);
    assert.equal(res.rich.docsPendingReview, false);
    assert.match(res.rich.draft, /بنستناك في فندق ومنتجع كيلاني/);
    assert.match(res.rich.draft, /بطاقة الهوية أو جواز السفر/);
    assert.match(res.answer, /مفيش مستند معتمد/);
  } finally {
    await close();
  }
});

test('WhatsApp pre-arrival: with an approved document the docs line disappears', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    await seedApprovedDoc(await guestIdByCode('GST-1002'));

    const res = await ask(api, mgr, 'ابعت رسالة قبل الوصول لضيف غرفة 202');
    assert.equal(res.rich?.missingDocs, false);
    assert.ok(!res.rich.draft.includes('بطاقة الهوية'), 'no docs line when the document is approved');
    assert.ok(!res.answer.includes('مفيش مستند معتمد'), 'no missing-docs note when approved');
  } finally {
    await close();
  }
});

/* ------------------------- thank-you ------------------------- */

test('WhatsApp thank-you: room 201 (طارق, checkout today) — review invitation', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'ابعت شكر بعد المغادرة لضيف غرفة 201');
    assert.equal(res.intent, 'wa_thankyou');
    assert.equal(res.refused, false);
    assert.equal(res.rich?.template, 'thankyou');
    assert.equal(res.rich.guestNameAr, 'طارق عبد الرحمن');
    assert.equal(res.rich.roomNumber, '201');
    assert.match(res.rich.draft, /شكرًا يا طارق عبد الرحمن على إقامتك معانا/);
    assert.match(res.rich.draft, /رأيك يهمنا/);
  } finally {
    await close();
  }
});

test('WhatsApp thank-you: checked-out room 104 resolves the departed guest', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'ابعت شكر بعد المغادرة لضيف غرفة 104');
    assert.equal(res.intent, 'wa_thankyou');
    assert.equal(res.rich?.guestNameAr, 'وليد المدير');
    assert.equal(res.rich?.roomNumber, '104');
  } finally {
    await close();
  }
});

/* ------------------------- birthday ------------------------- */

test('WhatsApp birthday: DOB is today — «عيد ميلاده النهاردة»', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'ابعت تهنئة عيد ميلاد لنهى عيد ميلاد');
    assert.equal(res.intent, 'wa_birthday');
    assert.equal(res.refused, false);
    assert.equal(res.rich?.template, 'birthday');
    assert.equal(res.rich.birthdayToday, true);
    assert.match(res.rich.draft, /كل سنة وانت طيب يا نهى عيد ميلاد/);
    assert.match(res.answer, /عيد ميلاده النهاردة/);
  } finally {
    await close();
  }
});

test('WhatsApp birthday: DOB known but not today — honest note, draft still ready', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'ابعت تهنئة عيد ميلاد لإيلينا روستوفا');
    assert.equal(res.intent, 'wa_birthday');
    assert.equal(res.rich?.birthdayToday, false);
    assert.match(res.rich.draft, /Happy birthday|كل سنة وانت طيب/);
    assert.match(res.answer, /22 سبتمبر/);
    assert.match(res.answer, /مش النهاردة/);
  } finally {
    await close();
  }
});

test('WhatsApp birthday: DOB not recorded — warning before sending', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'ابعت تهنئة عيد ميلاد لضيف بلا تليفون');
    assert.equal(res.intent, 'wa_birthday');
    assert.equal(res.rich?.birthdayToday, false);
    assert.equal(res.rich?.birthdayDate, '');
    assert.match(res.answer, /تاريخ ميلاده مش مسجل/);
  } finally {
    await close();
  }
});

/* ------------------------- foreign (English) ------------------------- */

test('WhatsApp foreign: English welcome for Elena by name', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'جهّز رسالة بالإنجليزي لإيلينا روستوفا');
    assert.equal(res.intent, 'wa_foreign');
    assert.equal(res.refused, false);
    assert.equal(res.rich?.kind, 'whatsapp');
    assert.equal(res.rich.template, 'welcome');
    assert.equal(res.rich.language, 'en');
    assert.equal(res.rich.guestName, 'Elena Rostova');
    assert.equal(res.rich.isForeign, true);
    assert.match(res.rich.draft, /Welcome to Kelany Grand Hotel & Resort, Elena Rostova!/);
    assert.match(res.rich.draft, /room 202/);
    assert.ok(!res.rich.draft.includes('أهلاً'), 'English draft has no Arabic');
    assert.match(res.answer, /بالإنجليزي/);
  } finally {
    await close();
  }
});

test('WhatsApp foreign: English payment reminder keeps the live amount', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'ابعت رسالة بالإنجليزي لتذكير خالد منصور السيد بالدفع');
    assert.equal(res.intent, 'wa_foreign');
    assert.equal(res.rich?.template, 'payment');
    assert.equal(res.rich?.language, 'en');
    assert.match(res.rich.draft, /3,400\.00 EGP/);
    assert.match(res.rich.draft, /remaining balance/);
  } finally {
    await close();
  }
});

/* ------------------------- blacklist / no-phone / not-found / ambiguous ------------------------- */

test('WhatsApp blacklist: warning first, draft still generated but flagged', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    const sc = await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'ابعت رسالة ترحيب لسليم المحظور');
    assert.equal(res.intent, 'wa_welcome');
    assert.equal(res.refused, false);
    assert.equal(res.rich?.isBlacklisted, true);
    assert.equal(res.rich?.blacklistReason, 'تلف في الغرفة وعدم دفع');
    assert.equal(res.rich?.guestCode, sc.blacklisted.code);
    assert.match(res.answer, /القائمة السوداء/);
    assert.match(res.answer, /راجع مع المدير قبل ما تبعت/);
    // The warning comes FIRST in the answer.
    assert.ok(res.answer.indexOf('القائمة السوداء') < res.answer.indexOf('مسودة رسالة ترحيب'));
  } finally {
    await close();
  }
});

test('WhatsApp no-phone guest: waLink is null and the answer says so', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'ابعت رسالة ترحيب لضيف بلا تليفون');
    assert.equal(res.intent, 'wa_welcome');
    assert.equal(res.rich?.phone, '');
    assert.equal(res.rich?.waLink, null);
    assert.match(res.answer, /مفيش رقم تليفون مسجل/);
  } finally {
    await close();
  }
});

test('WhatsApp not-found: empty room 999', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'ابعت رسالة ترحيب لضيف غرفة 999');
    assert.equal(res.intent, 'wa_welcome');
    assert.equal(res.refused, false);
    assert.equal(res.rich, null);
    assert.match(res.answer, /لم أجد ضيفًا في غرفة 999/);
  } finally {
    await close();
  }
});

test('WhatsApp not-found: no guest named — asks «لمين؟» with today’s arrivals', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'ابعت رسالة ترحيب');
    assert.equal(res.intent, 'wa_welcome');
    assert.equal(res.rich, null);
    assert.match(res.answer, /لمين أجهز رسالة ترحيب؟/);
    // Today's arrivals include Elena (room 202, arriving today).
    assert.match(res.answer, /إيلينا روستوفا/);
    assert.match(res.answer, /غرفة 202/);
  } finally {
    await close();
  }
});

test('WhatsApp ambiguous: «كريم المشترك» lists both candidates, no draft', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    await seedWaScenario(today);
    const mgr = await loginAs(api, 'manager');

    const res = await ask(api, mgr, 'ابعت رسالة ترحيب لكريم المشترك');
    assert.equal(res.intent, 'wa_welcome');
    assert.equal(res.rich, null);
    assert.match(res.answer, /لقيت أكتر من ضيف/);
    assert.ok(res.answer.includes('كريم المشترك الأول'), 'lists the first candidate');
    assert.ok(res.answer.includes('كريم المشترك الثاني'), 'lists the second candidate');
  } finally {
    await close();
  }
});

/* ------------------------- reception scoping ------------------------- */

test('WhatsApp reception: sees only her own bookings — no leak of the manager guest', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const today = await todayInPropertyTimezone(getDb(), 1);
    const sc = await seedWaScenario(today);
    const rec = await loginAs(api, 'reception');

    // Her own guest: full draft, flagged own-only.
    const own = await ask(api, rec, 'ابعت رسالة ترحيب لخالد منصور السيد');
    assert.equal(own.refused, false);
    assert.equal(own.rich?.kind, 'whatsapp');
    assert.equal(own.rich.ownOnly, true);
    assert.equal(own.rich.guestCode, 'GST-1001');
    assert.match(own.answer, /حجوزاتك فقط/);

    // The manager-created guest is simply «not found» — the answer
    // echoes only the name the receptionist herself typed; it must not
    // leak the guest's code or totals.
    const mgrGuest = await ask(api, rec, 'ابعت رسالة ترحيب لوليد المدير');
    assert.equal(mgrGuest.refused, false);
    assert.equal(mgrGuest.rich, null);
    assert.match(mgrGuest.answer, /لم أجد ضيفًا/);
    assert.ok(!mgrGuest.answer.includes(sc.mgrGuest.code), 'no leak of the hidden guest code');

    // A room whose booking the manager created is «not found» too.
    const mgrRoom = await ask(api, rec, 'ابعت شكر بعد المغادرة لضيف غرفة 104');
    assert.equal(mgrRoom.rich, null);
    assert.match(mgrRoom.answer, /لم أجد ضيفًا في غرفة 104/);
  } finally {
    await close();
  }
});

/* ------------------------- routing regressions ------------------------- */

test('WhatsApp routing: bare «شكرًا» and «فكرني أدفع بكرة» are NOT WhatsApp questions', async () => {
  assert.ok(!detectIntent('شكرا يا استرو').intent.startsWith('wa_'), 'bare thanks is not a draft');
  assert.ok(!detectIntent('فكرني أدفع بكرة').intent.startsWith('wa_'), 'personal reminder is not a draft');
  assert.equal(detectIntent('مين عليه فلوس؟').intent, 'collections');
  assert.equal(detectIntent('الضيف خالد جه كام مرة؟').intent, 'guest_crm');
  assert.equal(detectIntent('بوكينج عليه كام الشهر ده؟').intent, 'channel_monthly');
  assert.equal(detectIntent('فيه ناقص في المخزن؟').intent, 'fb_low_stock');
  assert.equal(detectIntent('ابعت رسالة ترحيب لضيف غرفة 101').intent, 'wa_welcome');
  assert.equal(detectIntent('ابعت رسالة قبل الوصول لضيف غرفة 202').intent, 'wa_pre_arrival');
  assert.equal(detectIntent('ابعت شكر بعد المغادرة لضيف غرفة 201').intent, 'wa_thankyou');
  assert.equal(detectIntent('ابعت تهنئة عيد ميلاد لإيلينا روستوفا').intent, 'wa_birthday');
  assert.equal(detectIntent('جهّز رسالة بالإنجليزي لإيلينا روستوفا').intent, 'wa_foreign');
  assert.equal(detectIntent('ابعت رسالة بالإنجليزي لتذكير خالد منصور السيد بالدفع').intent, 'wa_foreign');
  assert.equal(detectIntent('ابعت رسالة واتساب لخالد').intent, 'wa_welcome');
});
