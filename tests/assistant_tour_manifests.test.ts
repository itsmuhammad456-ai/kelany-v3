import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { detectIntent } from '../server/services/assistantService.ts';
import { addDaysISO } from '../server/utils/crypto.ts';

/**
 * AI tour manifests acceptance tests (wave-3 item 12).
 *
 * READ-ONLY. The assistant never books, cancels or changes a
 * tour: it reads the live tour bookings (`tour_bookings` joined
 * to `tours` / `guests` / `bookings` / `stays` / `rooms`) and
 * answers who is going on a tour on a date, what one tour's
 * manifest is, what one tour booking is, and what the tours
 * cost.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `tours` (migration 004): TOUR-PYRAMIDS «رحلة الأهرامات
 *   والمتحف المصري» (capacity 24, guide أ. حسام رشوان,
 *   adult 1450 / child 750) and TOUR-NILE-CRUISE «رحلة عشاء
 *   نيلية فاخرة» (capacity 40, guide أ. نيفين كمال,
 *   adult 1100 / child 600).
 * - `tour_bookings` (migration 004): tour_booking_number
 *   `TUR-YYYY-NNNN`, tour_date, customer_name, adults,
 *   children, total_amount, billing_mode ROOM_CHARGE /
 *   DIRECT_PAYMENT / GUEST_CREDIT, status CONFIRMED /
 *   COMPLETED / CANCELLED, participants_json (the UI never
 *   sends participants — '[]' in practice).
 * - Money is settled AT CREATION, never at the tour date:
 *   ROOM_CHARGE posts its folio charge at creation,
 *   DIRECT_PAYMENT cash lands in the tours box at creation,
 *   GUEST_CREDIT spend posts only after the manager approves
 *   it — that amount is PENDING, shown on its own line and
 *   never counted as paid/collected.
 * - Seed has NO tour bookings at all — seed-only manifests
 *   are empty. The tour catalogue IS seeded (2 tours).
 *
 * Seed (all test data, property timezone Africa/Cairo):
 * - GST-1001 «خالد منصور السيد» — room 101, CHECKED_IN, BK-2026-0001.
 * - GST-1002 «إيلينا روستوفا» — room 202, CONFIRMED arriving today, BK-2026-0002.
 * - GST-1003 «طارق عبد الرحمن» — room 201, CHECKED_IN departing today, BK-2026-0003.
 *
 * Planted scenario (same boot, before asking):
 * - TUR-2026-0001 — Pyramids, tomorrow, خالد, room 101, 2 adults
 *   + 1 child = 3 pax, ROOM_CHARGE, 3650.00, CONFIRMED,
 *   participants ['خالد منصور السيد', 'سارة خالد'].
 * - TUR-2026-0002 — Pyramids, tomorrow, إيلينا, room 202, 2 adults
 *   = 2 pax, DIRECT_PAYMENT, 2900.00, CONFIRMED.
 * - TUR-2026-0003 — Nile, tomorrow, طارق, room 201, 4 adults
 *   = 4 pax, GUEST_CREDIT, 4400.00, CONFIRMED + a PENDING_APPROVAL
 *   guest-credit SPEND row for 4400.00.
 * - TUR-2026-0004 — Pyramids, yesterday, COMPLETED, خالد,
 *   2 adults = 2 pax, ROOM_CHARGE, 2900.00.
 * - TUR-2026-0005 — Pyramids, tomorrow, CANCELLED, سلمى, room 203,
 *   2 adults = 2 pax, ROOM_CHARGE, 2900.00.
 * - TUR-2026-0006 — Nile, in 3 days, سلمى, 2 adults + 2 children
 *   = 4 pax, ROOM_CHARGE, 3400.00, CONFIRMED.
 *
 * Counts tomorrow: Pyramids 5 pax / 2 bookings / 19 seats left;
 * Nile 4 pax / 1 booking / 36 seats left; total 9 pax, 3 bookings,
 * 2 tours. Pending credit 4400.00. Cancelled (0005) and past
 * (0004) never appear in tomorrow's manifest.
 *
 * Gate: `tours.view` — manager, front-desk manager,
 * receptionist and TOURS_STAFF hold it. ACCOUNTING_MANAGER,
 * ACCOUNTANT and housekeeping do NOT (verified from the seed
 * roles) — they get the standard refusal with no figures and no
 * guest names. No national ID number, no birth year and no
 * salary ever appears in an answer or rich payload.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-tours-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  const { setupWebSocket } = await import('../server/ws.ts');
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

/** Today in Africa/Cairo (the seed property timezone). */
function cairoToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

/** No national ID number and no salary word in an answer. */
const FORBIDDEN_NUMBERS = ['29005140102345', '28511020104411'];
function assertNoPiiOrSalary(answer: string) {
  for (const n of FORBIDDEN_NUMBERS) {
    assert.ok(!answer.includes(n), `answer must not contain ${n}: ${answer.slice(0, 300)}`);
  }
  assert.doesNotMatch(answer, /\d{14}/, `answer must not contain a national ID number: ${answer}`);
  assert.doesNotMatch(answer, /مرتب|راتب|أجر شهري/, `answer must not mention salaries: ${answer}`);
}

/** Plant the tour scenario straight into the DB. */
function plantScenario(): { today: string; tomorrow: string } {
  const db = getDb();
  const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
  const reception = Number((db.prepare("SELECT id FROM users WHERE username = 'reception'").get() as { id: number }).id);
  const srcDirect = Number((db.prepare("SELECT id FROM booking_sources WHERE code = 'DIRECT'").get() as { id: number }).id);
  const rpBB = Number((db.prepare("SELECT id FROM rate_plans WHERE code = 'BAR-BB'").get() as { id: number }).id);
  const rtStd = Number((db.prepare("SELECT id FROM room_types WHERE code = 'STD'").get() as { id: number }).id);
  const roomId = (num: string) =>
    Number((db.prepare('SELECT id FROM rooms WHERE property_id = ? AND room_number = ?').get(pid, num) as { id: number }).id);
  const tourId = (code: string) =>
    Number((db.prepare('SELECT id FROM tours WHERE property_id = ? AND code = ?').get(pid, code) as { id: number }).id);
  const guestIdByName = (nameAr: string) =>
    Number((db.prepare('SELECT id FROM guests WHERE property_id = ? AND full_name_ar = ?').get(pid, nameAr) as { id: number }).id);
  const bookingIdByNumber = (num: string) =>
    Number((db.prepare('SELECT id FROM bookings WHERE property_id = ? AND booking_number = ?').get(pid, num) as { id: number }).id);
  const stayIdByBooking = (num: string) =>
    Number((db.prepare('SELECT id FROM stays WHERE booking_id = ? ORDER BY id ASC').get(bookingIdByNumber(num)) as { id: number }).id);
  const today = cairoToday();
  const yesterday = addDaysISO(today, -1);
  const tomorrow = addDaysISO(today, 1);
  const plus3 = addDaysISO(today, 3);

  // سلمى — new guest, room 203 CHECKED_IN, BK-2026-0004.
  const gSalma = Number(db.prepare(
    `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, date_of_birth, phone, vip_level, created_by)
     VALUES (?, 'GST-1004', 'Salma Hassan', 'سلمى حسن', 'NATIONAL_ID', '29501010102233', 'Egyptian', '1995-01-01', '+201000000000', 'STANDARD', ?)`
  ).run(pid, reception).lastInsertRowid);
  const bk4 = Number(db.prepare(
    `INSERT INTO bookings (property_id, booking_number, primary_guest_id, booking_source_id, rate_plan_id, status, currency, deposit_expected, notes, created_by, collection_mode)
     VALUES (?, 'BK-2026-0004', ?, ?, ?, 'CHECKED_IN', 'EGP', 0, '', ?, 'PROPERTY_COLLECTED')`
  ).run(pid, gSalma, srcDirect, rpBB, reception).lastInsertRowid);
  const stay4 = Number(db.prepare(
    `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan, check_in_date, check_out_date, adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount, status, notes, collection_mode)
     VALUES (?, ?, 'BK-2026-0004-1', ?, ?, ?, 'BB', ?, ?, 1, 1500, 4500, 0, 0, 4500, 'CHECKED_IN', '', 'PROPERTY_COLLECTED')`
  ).run(pid, bk4, roomId('203'), rtStd, rpBB, yesterday, plus3).lastInsertRowid);
  db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)').run(stay4, gSalma);

  const insertTourBooking = (
    num: string, tourCode: string, date: string, guestAr: string, bkNum: string, roomNum: string,
    adults: number, children: number, billingMode: string, status: string,
    participants: string[] = []
  ) => {
    const tour = db.prepare('SELECT adult_price, child_price, cost_per_person, commission_percent FROM tours WHERE property_id = ? AND code = ?').get(pid, tourCode) as { adult_price: number; child_price: number; cost_per_person: number; commission_percent: number };
    const total = adults * Number(tour.adult_price) + children * Number(tour.child_price);
    const cost = (adults + children) * Number(tour.cost_per_person);
    const commission = (total * Number(tour.commission_percent)) / 100;
    return Number(db.prepare(
      `INSERT INTO tour_bookings (property_id, tour_booking_number, tour_id, tour_date, booking_id, stay_id, guest_id, customer_name, adults, children, total_amount, total_cost, commission_amount, billing_mode, status, participants_json, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      pid, num, tourId(tourCode), date, bookingIdByNumber(bkNum), stayIdByBooking(bkNum),
      guestIdByName(guestAr), guestAr, adults, children, total, cost, commission,
      billingMode, status, JSON.stringify(participants), reception
    ).lastInsertRowid);
  };

  // 0001 — Pyramids, tomorrow, خالد, 2+1 = 3 pax, ROOM_CHARGE, 3650, CONFIRMED.
  insertTourBooking('TUR-2026-0001', 'TOUR-PYRAMIDS', tomorrow, 'خالد منصور السيد', 'BK-2026-0001', '101', 2, 1, 'ROOM_CHARGE', 'CONFIRMED', ['خالد منصور السيد', 'سارة خالد']);
  // 0002 — Pyramids, tomorrow, إيلينا, 2+0 = 2 pax, DIRECT_PAYMENT, 2900, CONFIRMED.
  insertTourBooking('TUR-2026-0002', 'TOUR-PYRAMIDS', tomorrow, 'إيلينا روستوفا', 'BK-2026-0002', '202', 2, 0, 'DIRECT_PAYMENT', 'CONFIRMED');
  // 0003 — Nile, tomorrow, طارق, 4+0 = 4 pax, GUEST_CREDIT, 4400, CONFIRMED + pending credit spend.
  const tb3 = insertTourBooking('TUR-2026-0003', 'TOUR-NILE-CRUISE', tomorrow, 'طارق عبد الرحمن', 'BK-2026-0003', '201', 4, 0, 'GUEST_CREDIT', 'CONFIRMED');
  db.prepare(
    `INSERT INTO guest_credit_transactions (property_id, guest_id, booking_id, type, status, amount, currency, service_type, service_kind, service_order_id, created_by)
     VALUES (?, ?, ?, 'SPEND', 'PENDING_APPROVAL', 4400, 'EGP', 'TOURS', 'FOLIO', ?, ?)`
  ).run(pid, guestIdByName('طارق عبد الرحمن'), bookingIdByNumber('BK-2026-0003'), tb3, reception);
  // 0004 — Pyramids, yesterday, COMPLETED, خالد, 2 pax, 2900 (past — never in tomorrow's list).
  insertTourBooking('TUR-2026-0004', 'TOUR-PYRAMIDS', yesterday, 'خالد منصور السيد', 'BK-2026-0001', '101', 2, 0, 'ROOM_CHARGE', 'COMPLETED');
  // 0005 — Pyramids, tomorrow, CANCELLED, سلمى, 2 pax, 2900 (cancelled — never counts).
  insertTourBooking('TUR-2026-0005', 'TOUR-PYRAMIDS', tomorrow, 'سلمى حسن', 'BK-2026-0004', '203', 2, 0, 'ROOM_CHARGE', 'CANCELLED');
  // 0006 — Nile, in 3 days, سلمى, 2+2 = 4 pax, ROOM_CHARGE, 3400, CONFIRMED.
  insertTourBooking('TUR-2026-0006', 'TOUR-NILE-CRUISE', plus3, 'سلمى حسن', 'BK-2026-0004', '203', 2, 2, 'ROOM_CHARGE', 'CONFIRMED');
  return { today, tomorrow };
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const DETECTION_CASES: Array<{ q: string; intent: string; query?: string; booking?: string }> = [
  { q: 'جولة بكرة فيها كام فرد؟', intent: 'tour_day' },
  { q: 'مين رايح جولة بكرة؟', intent: 'tour_day' },
  { q: 'جولات النهاردة فيها كام؟', intent: 'tour_day' },
  { q: 'هل جولة بكرة متاحة؟', intent: 'tour_day' },
  { q: 'جولة الأهرامات فيها كام؟', intent: 'tour_named', query: 'الاهرامات' },
  { q: 'جولة الأهرامات بكرة فيها كام فرد؟', intent: 'tour_named', query: 'الاهرامات' },
  { q: 'حجز الجولة TUR-2026-0001', intent: 'tour_booking', booking: 'TUR-2026-0001' },
  { q: 'أسعار الرحلات إيه؟', intent: 'tour_prices' },
  { q: 'رحلة الأهرامات بكام؟', intent: 'tour_prices', query: 'الاهرامات' },
  { q: 'إيه الجولات؟', intent: 'tour_prices' }
];

for (const c of DETECTION_CASES) {
  test(`detect: ${c.q} -> ${c.intent}`, () => {
    const d = detectIntent(c.q);
    assert.equal(d.intent, c.intent, `expected ${c.intent}, got ${d.intent} for «${c.q}»`);
    if (c.query) assert.equal(d.tourQuery, c.query);
    if (c.booking) assert.equal(d.tourBookingNumber, c.booking);
  });
}

test('detect: a money question about a tour stays money, not a manifest', () => {
  // «جولة بكرة عليها كام؟» asks how much is owed — the
  // folio / booking-balance blocks own it, not the manifest.
  const d = detectIntent('جولة بكرة عليها كام؟');
  assert.notEqual(d.intent, 'tour_day');
  assert.notEqual(d.intent, 'tour_named');
  assert.notEqual(d.intent, 'tour_booking');
  assert.notEqual(d.intent, 'tour_prices');
  // A draft about a tour is a WhatsApp draft, not a lookup.
  const d2 = detectIntent('ابعت رسالة لجولة بكرة');
  assert.ok(String(d2.intent).startsWith('wa_'), `expected a wa_ draft intent, got ${d2.intent}`);
  // A complaint about a tour is a complaints question.
  const d3 = detectIntent('فيه شكوى في جولة بكرة؟');
  assert.notEqual(d3.intent, 'tour_day');
  assert.notEqual(d3.intent, 'tour_named');
});

const NEGATIVE_CASES: Array<{ q: string; intent: string }> = [
  // Same words, different owners — the guards must hold.
  { q: 'غرفة 101 جاهزة؟', intent: 'hk_room_status' },
  { q: 'مين جاي بكره؟', intent: 'arrivals_tomorrow' },
  { q: 'إيه اللي ناقص في البوفيه؟', intent: 'fb_low_stock' },
  { q: 'اشرح فاتورة ضيف غرفة 101', intent: 'folio_explain' },
  { q: 'دوّر على خالد', intent: 'search_guest' },
  { q: 'مين عيد ميلاده النهاردة؟', intent: 'birthdays_today' },
  { q: 'مين من الأجانب لسه متسجلش؟', intent: 'police_unregistered' },
  { q: 'إيه الموافقات المعلقة؟', intent: 'appr_list' },
  { q: 'غسيل الغرفة 101 فين؟', intent: 'laundry_room' },
  { q: 'مين غيّر سعر غرفة 101؟', intent: 'audit_price_change' },
  { q: 'إيه اللي ناقص للتسجيل؟', intent: 'police_missing' }
];

for (const c of NEGATIVE_CASES) {
  test(`detect negative: ${c.q} -> ${c.intent}`, () => {
    const d = detectIntent(c.q);
    assert.equal(d.intent, c.intent, `expected ${c.intent}, got ${d.intent} for «${c.q}»`);
  });
}

/* ------------------------------------------------------------------ */
/* live                                                                */
/* ------------------------------------------------------------------ */

test('live: seed only — no tour bookings, catalogue has the 2 seed tours', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const day = await ask(api, manager, 'جولة بكرة فيها كام فرد؟');
    assert.equal(day.intent, 'tour_day');
    assert.equal(day.rich.kind, 'tour');
    assert.equal(day.rich.section, 'day');
    assert.equal(day.rich.totalPax, 0);
    assert.equal(day.rich.totalBookings, 0);
    assert.equal(day.rich.tours.length, 0);
    assert.match(day.answer, /مفيش جولات محجوزة/);
    assertNoPiiOrSalary(day.answer);
    assertNoPiiOrSalary(JSON.stringify(day.rich));
    const prices = await ask(api, manager, 'أسعار الرحلات إيه؟');
    assert.equal(prices.intent, 'tour_prices');
    assert.equal(prices.rich.tours.length, 2);
    assert.deepEqual(
      prices.rich.tours.map((t: any) => [t.nameAr, t.adultPrice, t.childPrice, t.capacity]),
      [
        ['رحلة الأهرامات والمتحف المصري', 1450, 750, 24],
        ['رحلة عشاء نيلية فاخرة', 1100, 600, 40]
      ]
    );
    assert.match(prices.answer, /1,450\.00 EGP/);
    assert.match(prices.answer, /1,100\.00 EGP/);
  } finally {
    await close();
  }
});

test('live: planted tomorrow — 9 pax, 3 bookings, 2 tours, 19/36 seats left, 4400 pending credit', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'جولة بكرة فيها كام فرد؟');
    assert.equal(r.intent, 'tour_day');
    assert.equal(r.rich.section, 'day');
    assert.equal(r.rich.totalPax, 9);
    assert.equal(r.rich.totalBookings, 3);
    assert.equal(r.rich.totalTours, 2);
    assert.equal(r.rich.tours.length, 2);
    const pyramids = r.rich.tours.find((t: any) => t.code === 'TOUR-PYRAMIDS');
    const nile = r.rich.tours.find((t: any) => t.code === 'TOUR-NILE-CRUISE');
    assert.equal(pyramids.pax, 5);
    assert.equal(pyramids.totalBookings, 2);
    assert.equal(pyramids.remainingSeats, 19);
    assert.equal(pyramids.overbooked, false);
    assert.equal(pyramids.guideName, 'أ. حسام رشوان');
    assert.equal(nile.pax, 4);
    assert.equal(nile.totalBookings, 1);
    assert.equal(nile.remainingSeats, 36);
    // The pending-credit booking is flagged, never counted as paid.
    const tb3 = nile.bookings[0];
    assert.equal(tb3.bookingNumber, 'TUR-2026-0003');
    assert.equal(tb3.creditPending, 4400);
    assert.equal(tb3.billingMode, 'GUEST_CREDIT');
    assert.equal(tb3.totalAmount, 4400);
    // The cancelled booking and the past booking never appear.
    assert.doesNotMatch(r.answer, /TUR-2026-0004/);
    assert.doesNotMatch(r.answer, /TUR-2026-0005/);
    assert.match(r.answer, /9 فرد/);
    assert.match(r.answer, /المتبقي 19 مقعد/);
    assert.match(r.answer, /المتبقي 36 مقعد/);
    assert.match(r.answer, /4,400\.00 EGP بانتظار اعتماد المدير/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted named tour — الأهرامات next occurrence is tomorrow, 5 pax', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'جولة الأهرامات فيها كام؟');
    assert.equal(r.intent, 'tour_named');
    assert.equal(r.rich.section, 'named');
    assert.equal(r.rich.tour.nameAr, 'رحلة الأهرامات والمتحف المصري');
    assert.equal(r.rich.totalPax, 5);
    assert.equal(r.rich.totalBookings, 2);
    assert.equal(r.rich.tour.remainingSeats, 19);
    assert.deepEqual(
      r.rich.tour.bookings.map((b: any) => b.bookingNumber),
      ['TUR-2026-0001', 'TUR-2026-0002']
    );
    assert.equal(r.rich.tour.bookings[0].participants.length, 2);
    assert.deepEqual(r.rich.tour.bookings[0].participants, ['خالد منصور السيد', 'سارة خالد']);
    assert.equal(r.rich.tour.bookings[0].roomNumber, '101');
    assert.equal(r.rich.tour.bookings[0].totalAmount, 3650);
    assert.equal(r.rich.upcomingDates.length, 1);
    assert.match(r.answer, /أقرب موعد/);
    assert.match(r.answer, /5 فرد/);
    // The Nile tour has two upcoming dates (tomorrow + in 3 days).
    const nile = await ask(api, manager, 'جولة النيل فيها كام؟');
    assert.equal(nile.intent, 'tour_named');
    assert.equal(nile.rich.totalPax, 4);
    assert.equal(nile.rich.upcomingDates.length, 2);
    assert.equal(nile.rich.upcomingDates[1].pax, 4);
    assert.equal(nile.rich.upcomingDates[1].bookings, 1);
    assert.match(nile.answer, /مواعيد جاية تانية/);
    // Unknown tour name.
    const no = await ask(api, manager, 'جولة باريس فيها كام؟');
    assert.equal(no.intent, 'tour_named');
    assert.equal(no.rich.notFound, 'باريس');
    assert.match(no.answer, /مفيش جولة بالاسم/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted booking by number — TUR-2026-0001 is خالد, 3 pax, room 101, 3650', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'حجز الجولة TUR-2026-0001');
    assert.equal(r.intent, 'tour_booking');
    assert.equal(r.rich.section, 'booking');
    assert.equal(r.rich.booking.bookingNumber, 'TUR-2026-0001');
    assert.equal(r.rich.booking.tourNameAr, 'رحلة الأهرامات والمتحف المصري');
    assert.equal(r.rich.booking.guestNameAr, 'خالد منصور السيد');
    assert.equal(r.rich.booking.roomNumber, '101');
    assert.equal(r.rich.booking.hotelBookingNumber, 'BK-2026-0001');
    assert.equal(r.rich.booking.pax, 3);
    assert.equal(r.rich.booking.totalAmount, 3650);
    assert.equal(r.rich.booking.billingMode, 'ROOM_CHARGE');
    assert.equal(r.rich.booking.status, 'CONFIRMED');
    assert.deepEqual(r.rich.booking.participants, ['خالد منصور السيد', 'سارة خالد']);
    assert.match(r.answer, /3,650\.00 EGP/);
    // Unknown booking number.
    const no = await ask(api, manager, 'حجز الجولة TUR-2026-9999');
    assert.equal(no.intent, 'tour_booking');
    assert.equal(no.rich.notFound, 'TUR-2026-9999');
    assert.match(no.answer, /مفيش حجز جولة بالرقم TUR-2026-9999/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted prices — الأهرامات 1450/750 only for «رحلة الأهرامات بكام؟»', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'رحلة الأهرامات بكام؟');
    assert.equal(r.intent, 'tour_prices');
    assert.equal(r.rich.tours.length, 1);
    assert.equal(r.rich.tours[0].nameAr, 'رحلة الأهرامات والمتحف المصري');
    assert.equal(r.rich.tours[0].adultPrice, 1450);
    assert.equal(r.rich.tours[0].childPrice, 750);
    assert.match(r.answer, /1,450\.00 EGP/);
    assert.doesNotMatch(r.answer, /1,100\.00/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: permissions — reception and tours staff see, accountant and housekeeping are refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    const reception = await loginAs(api, 'reception');
    const r = await ask(api, reception, 'جولة بكرة فيها كام فرد؟');
    assert.equal(r.intent, 'tour_day');
    assert.equal(r.refused, false);
    assert.equal(r.rich.totalPax, 9);
    const tours = await loginAs(api, 'tours');
    const t = await ask(api, tours, 'جولة الأهرامات فيها كام؟');
    assert.equal(t.intent, 'tour_named');
    assert.equal(t.refused, false);
    assert.equal(t.rich.totalPax, 5);
    const accountant = await loginAs(api, 'accountant');
    const a = await ask(api, accountant, 'جولة بكرة فيها كام فرد؟');
    assert.equal(a.refused, true);
    assert.doesNotMatch(a.answer, /خالد|إيلينا|طارق|سلمى/);
    const housekeeping = await loginAs(api, 'housekeeping');
    const h = await ask(api, housekeeping, 'جولة الأهرامات فيها كام؟');
    assert.equal(h.refused, true);
    assert.doesNotMatch(h.answer, /خالد|إيلينا|طارق|سلمى/);
    const accManager = await loginAs(api, 'acc_manager');
    const m = await ask(api, accManager, 'أسعار الرحلات إيه؟');
    assert.equal(m.refused, true);
    assert.doesNotMatch(m.answer, /1,450/);
  } finally {
    await close();
  }
});
