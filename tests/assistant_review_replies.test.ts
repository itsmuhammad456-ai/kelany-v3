import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { detectIntent } from '../server/services/assistantService.ts';
import type { AuthUser } from '../server/middleware/auth.ts';
import { todayInPropertyTimezone } from '../server/services/collectionService.ts';

/**
 * AI foreign-guest + review reply drafts acceptance tests (wave-2 item 6)
 * — DRAFTS ONLY. The assistant never sends or publishes a reply: every
 * answer is a ready-to-copy draft in Astro's voice, and the answer text
 * always says sending/publishing is manual.
 *
 * There are NO review records in the system (no `reviews` table) — the
 * review text and rating come FROM the question itself, and the answer
 * quotes them back. A review question with no sentiment word is a
 * follow-up ask, not a guessed draft.
 *
 * Every live test boots its own FRESH-SEED app+DB. Base currency EGP.
 *
 * The seed already carries the three main guests (created by reception):
 * - خالد منصور السيد (GST-1001, VIP, BK-2026-0001 room 101 CHECKED_IN,
 *   folio 5,400, one PENDING_APPROVAL payment of 2,000 → guestDue 3,400).
 * - إيلينا روستوفا (GST-1002, Russian, PASSPORT, BK-2026-0002 room 202
 *   CONFIRMED today → +3 days, 7,800, no payments).
 * - طارق عبد الرحمن (GST-1003, GOLD, BK-2026-0003 room 201 CHECKED_IN
 *   −2 days → today, 5,200; checkout today).
 *
 * The scenario plants (rooms 103/104 are free of seed stays):
 * - سليم المحظور — blacklisted «تلف في الغرفة وعدم دفع», CHECKED_IN
 *   room 103 (today → tomorrow, nightly 800, unpaid).
 * - وليد المدير — 1 past stay created by the manager (room 104
 *   CHECKED_OUT −3 days → −2 days, nightly 1,000, unpaid).
 *
 * The deliberate non-answers under test, in one line each:
 * - a quoted review text containing «رسالة»/«سعر»/«فاتورة» is NOT
 *   stolen by WhatsApp / price / folio / search (reviewReplyWord guard).
 * - «جروب 50 فرد» is not a reply question («فرد» contains «رد»).
 * - a review with no sentiment word asks for it instead of guessing.
 * - a receptionist asking about a manager-created guest gets
 *   «not found» — no leak of the guest's code or totals.
 * - a receptionist asking for a review reply is refused (manager-only,
 *   the hotel's public face) with no draft.
 * - a blacklisted guest gets a warning first, never a quiet draft.
 * - no draft ever carries a money figure or a salary word.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-rr-${Date.now()}-${bootN}.db`);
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
  phone?: string;
  nationality?: string;
  documentType?: string;
  vipLevel?: string;
  blacklisted?: boolean;
  blacklistReason?: string;
  createdBy?: string;
}): Promise<{ id: number; code: string }> {
  seedN += 1;
  const db = getDb();
  const code = `GST-RR-${seedN}`;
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
      `RR-${seedN}`,
      opts.nationality ?? 'Egyptian',
      '',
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
  const bookingNumber = `BK-RR-${seedN}`;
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
      `ST-RR-${seedN}`,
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

/** Plant the two scenario guests (blacklisted + manager-created) on a fresh DB. */
async function plantScenarioGuests(): Promise<void> {
  const today = await todayInPropertyTimezone(getDb(), 1);
  const tomorrow = new Date(Date.parse(`${today}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
  const minus3 = new Date(Date.parse(`${today}T12:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  const minus2 = new Date(Date.parse(`${today}T12:00:00Z`) - 2 * 86400000).toISOString().slice(0, 10);
  const banned = await seedGuest({
    nameAr: 'سليم المحظور',
    nameEn: 'Salim El Mahzour',
    phone: '+201555000111',
    blacklisted: true,
    blacklistReason: 'تلف في الغرفة وعدم دفع',
  });
  await seedStayForGuest({ guestId: banned.id, roomNumber: '103', checkIn: today, checkOut: tomorrow, nightlyRate: 800, status: 'CHECKED_IN' });
  const mgrGuest = await seedGuest({
    nameAr: 'وليد المدير',
    nameEn: 'Walid El Mudir',
    phone: '+201555000222',
    createdBy: 'manager',
  });
  await seedStayForGuest({
    guestId: mgrGuest.id,
    roomNumber: '104',
    checkIn: minus3,
    checkOut: minus2,
    nightlyRate: 1000,
    status: 'CHECKED_OUT',
    createdBy: 'manager',
  });
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

test('detectIntent: foreign reply in English for a named guest', () => {
  const d = detectIntent('جهّز رد بالإنجليزي على رسالة إيلينا');
  assert.equal(d.intent, 'rr_foreign_reply');
  assert.equal(d.rrLanguage, 'en');
  assert.ok((d.guestQuery || '').includes('ايلينا'), `name must be ايلينا, got ${d.guestQuery}`);
});

test('detectIntent: farewell in English by room', () => {
  const d = detectIntent('جهّز رسالة وداع بالإنجليزي لضيف غرفة 202');
  assert.equal(d.intent, 'rr_farewell');
  assert.equal(d.rrLanguage, 'en');
  assert.equal(d.roomNumber, '202');
});

test('detectIntent: negative review with quoted text', () => {
  const d = detectIntent('رد على تقييم سلبي: الغرفة كانت وسخة');
  assert.equal(d.intent, 'rr_review_negative');
  assert.equal(d.reviewText, 'الغرفة كانت وسخة');
});

test('detectIntent: positive review with a 5-star rating', () => {
  const d = detectIntent('رد على تقييم إيجابي 5 نجوم: المكان رائع');
  assert.equal(d.intent, 'rr_review_positive');
  assert.equal(d.reviewRating, 5);
  assert.equal(d.reviewText, 'المكان رائع');
});

test('detectIntent: review with no sentiment word asks instead of guessing', () => {
  const d = detectIntent('رد على تقييم: الخدمة كانت بطيئة');
  assert.equal(d.intent, 'rr_review');
  assert.equal(d.reviewText, 'الخدمة كانت بطيئة');
});

test('detectIntent: quoted review text is not stolen by WhatsApp / price / folio / search', () => {
  // «رسالة» + «سعر» would normally fire 0c0 WhatsApp or 0c7 price.
  assert.equal(detectIntent('رد على رسالة إيلينا عن سعر الغرفة').intent, 'rr_foreign_reply');
  assert.equal(detectIntent('رد على رسالة خالد عن سعر الغرفة').intent, 'rr_foreign_reply');
  // «فاتورة» + INV would normally fire 0c11 search.
  assert.equal(detectIntent('رد على تقييم: الفاتورة غلط').intent, 'rr_review');
  assert.equal(detectIntent('رد على تقييم سلبي عن فاتورة رقم INV-2026-0001').intent, 'rr_review_negative');
});

test('detectIntent: regressions — «فرد» is not a reply, other intents untouched', () => {
  assert.ok(!detectIntent('جروب 50 فرد في يونيو').intent.startsWith('rr_'), '«فرد» must not match the reply word');
  assert.equal(detectIntent('دوّر على خالد').intent, 'search_guest');
  assert.equal(detectIntent('مين عليه فلوس؟').intent, 'collections');
  assert.equal(detectIntent('التدقيق الليلي جاهز يتقفل؟').intent, 'ops_night_audit');
  assert.equal(detectIntent('إيه حجوزات الغرفة 101؟').intent, 'search_room');
  assert.equal(detectIntent('رد على تقييم سلبي').intent, 'rr_review_negative');
  // «نجوم» (ن-ج-و-م) must parse as a rating — plain «نجم» never
  // matches the plural form.
  assert.equal(detectIntent('رد على تقييم 3 نجوم: الخدمة عادية').reviewRating, 3);
  assert.equal(detectIntent('رد على تقييم 1 نجمة: سيء').reviewRating, 1);
});

/* ------------------------------------------------------------------ */
/* live: foreign reply + farewell                                      */
/* ------------------------------------------------------------------ */

test('live: manager gets an English reply draft for Elena, no money figure', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const r = await ask(api, mgr, 'جهّز رد بالإنجليزي على رسالة إيلينا');
    assert.equal(r.intent, 'rr_foreign_reply');
    assert.equal(r.rich.kind, 'review_reply');
    assert.equal(r.rich.section, 'foreign_reply');
    assert.equal(r.rich.language, 'en');
    assert.match(r.rich.draft, /Elena/);
    assert.match(r.answer, /مسودة جاهزة للنسخ/);
    assert.match(r.answer, /مبنشرش حاجة/);
    // Elena's booking total is 7,800 — a draft must never carry money.
    assert.ok(!r.answer.includes('7,800') && !r.answer.includes('7800'), 'no money figure in the answer');
    assert.ok(!r.rich.draft.includes('7,800') && !r.rich.draft.includes('7800'), 'no money figure in the draft');
    assert.ok(!/مرتب|راتب/.test(r.answer), 'no salary word');
    assert.equal(r.rich.guestCode, 'GST-1002');
    assert.equal(r.rich.roomNumber, '202');
  } finally {
    await close();
  }
});

test('live: reception sees her own-booking guest (Elena) but not a manager-created guest', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    await plantScenarioGuests();
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    // Elena's booking was created by reception — her own booking.
    const own = await ask(api, rec, 'جهّز رد بالإنجليزي على رسالة إيلينا');
    assert.equal(own.intent, 'rr_foreign_reply');
    assert.ok(own.rich, 'reception gets a draft for her own booking');
    assert.equal(own.rich.guestCode, 'GST-1002');
    // وليد المدير was created by the manager — reception must not see him.
    const hidden = await ask(api, rec, 'جهّز رد بالإنجليزي على رسالة وليد المدير');
    assert.match(hidden.answer, /لم أجد/);
    assert.ok(!hidden.answer.includes('GST-RR'), 'no guest code leaks to reception');
    assert.equal(hidden.rich, null);
    // The manager sees him fine.
    const mgrView = await ask(api, mgr, 'جهّز رد بالإنجليزي على رسالة وليد المدير');
    assert.equal(mgrView.intent, 'rr_foreign_reply');
    assert.match(mgrView.rich.draft, /Walid/);
  } finally {
    await close();
  }
});

test('live: farewell in French by room, draft in French', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const r = await ask(api, mgr, 'جهّز رسالة وداع بالفرنسي لضيف غرفة 202');
    assert.equal(r.intent, 'rr_farewell');
    assert.equal(r.rich.section, 'farewell');
    assert.equal(r.rich.language, 'fr');
    assert.match(r.rich.draft, /Bon voyage/);
    assert.match(r.rich.draft, /merci/i);
    assert.match(r.rich.draft, /Elena/);
    assert.ok(!r.rich.draft.includes('7,800'), 'no money figure in the draft');
  } finally {
    await close();
  }
});

test('live: no guest named — the assistant asks who, with suggestions', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const r = await ask(api, mgr, 'جهّز رد بالإنجليزي على رسالة ضيف');
    assert.equal(r.intent, 'rr_foreign_reply');
    assert.match(r.answer, /لمين/);
    assert.match(r.answer, /إيلينا/);
    assert.equal(r.rich, null);
  } finally {
    await close();
  }
});

test('live: blacklisted guest — warning first, draft still shown, flagged in rich', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    await plantScenarioGuests();
    const mgr = await loginAs(api, 'manager');
    const r = await ask(api, mgr, 'جهّز رسالة وداع لضيف غرفة 103');
    assert.equal(r.intent, 'rr_farewell');
    assert.match(r.answer, /القائمة السوداء/);
    assert.ok(r.answer.indexOf('القائمة السوداء') < r.answer.indexOf('مسودة'), 'blacklist warning comes first');
    assert.equal(r.rich.isBlacklisted, true);
    assert.match(r.rich.blacklistReason, /تلف في الغرفة/);
    assert.ok(r.rich.draft.length > 20, 'draft still produced for the manager to judge');
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* live: review replies (manager-only)                                 */
/* ------------------------------------------------------------------ */

test('live: manager gets a negative-review reply quoting the review text + rating', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const r = await ask(api, mgr, 'رد على تقييم سلبي 1 نجمة: الغرفة كانت وسخة');
    assert.equal(r.intent, 'rr_review_negative');
    assert.equal(r.rich.section, 'review_negative');
    assert.equal(r.rich.reviewText, 'الغرفة كانت وسخة');
    assert.equal(r.rich.reviewRating, 1);
    assert.match(r.rich.draft, /نعتذر/);
    assert.match(r.rich.draft, /الغرفة كانت وسخة/);
    assert.match(r.answer, /مسودة جاهزة للنسخ/);
    assert.ok(!/[\d,]+\s*(EGP|جنيه)/.test(r.answer), 'no money figure in the answer');
    assert.ok(!/مرتب|راتب/.test(r.answer), 'no salary word');
  } finally {
    await close();
  }
});

test('live: manager gets a positive-review reply with thanks', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const r = await ask(api, mgr, 'رد على تقييم إيجابي 5 نجوم: المكان رائع');
    assert.equal(r.intent, 'rr_review_positive');
    assert.equal(r.rich.section, 'review_positive');
    assert.equal(r.rich.reviewRating, 5);
    assert.match(r.rich.draft, /شكرًا/);
    assert.match(r.rich.draft, /المكان رائع/);
  } finally {
    await close();
  }
});

test('live: review with no sentiment asks for it — no guessed draft', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const r = await ask(api, mgr, 'رد على تقييم: الخدمة كانت بطيئة');
    assert.equal(r.intent, 'rr_review');
    assert.match(r.answer, /إيجابي ولا سلبي/);
    assert.match(r.answer, /الخدمة كانت بطيئة/);
    assert.equal(r.rich, null);
  } finally {
    await close();
  }
});

test('live: reception is refused a review reply — manager-only, no draft', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const r = await ask(api, rec, 'رد على تقييم سلبي: الغرفة كانت وسخة');
    assert.equal(r.intent, 'rr_review_negative');
    assert.equal(r.refused, true);
    assert.equal(r.rich, null);
    assert.ok(!r.answer.includes('نعتذر'), 'no draft leaks through a refusal');
  } finally {
    await close();
  }
});

test('live: greeting mentions the review-reply questions', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const r = await ask(api, mgr, 'أهلاً');
    assert.equal(r.intent, 'greeting');
    assert.match(r.answer, /تقييم/);
    assert.match(r.answer, /وداع/);
  } finally {
    await close();
  }
});
