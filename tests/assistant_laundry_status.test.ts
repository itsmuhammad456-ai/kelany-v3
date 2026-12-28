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
 * AI laundry status acceptance tests (wave-3 item 11).
 *
 * READ-ONLY. The assistant never changes a laundry order's
 * status and never creates an order: it reads the live laundry
 * orders (`laundry_orders` + `laundry_order_items` + the price
 * list `laundry_services`) and answers where a room's / guest's
 * laundry is in the Kanban pipeline (RECEIVED → PROCESSING →
 * READY → DELIVERED), what is still unfinished, and what the
 * price list is.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `laundry_orders` (migration 004, pipeline timestamps in
 *   migration 010) with the CHECK statuses above, plus
 *   billing_mode ROOM_CHARGE / DIRECT_PAYMENT / GUEST_CREDIT
 *   (migration 041). The money is settled AT CREATION: a
 *   ROOM_CHARGE order posts its folio charge at creation, a
 *   DIRECT_PAYMENT order's cash lands in the laundry box at
 *   creation, and a GUEST_CREDIT order's spend posts only after
 *   the manager approves it — that amount is PENDING, shown on
 *   its own line and never counted as paid/collected.
 * - Seed has NO laundry orders at all — seed-only answers are
 *   empty lists. The price list IS seeded (shirt 65, suit 220,
 *   dress 180).
 *
 * Seed (all test data, property timezone Africa/Cairo):
 * - GST-1001 «خالد منصور السيد» — room 101, CHECKED_IN, BK-2026-0001.
 * - GST-1002 «إيلينا روستوفا» — room 202, CONFIRMED arriving today, BK-2026-0002.
 * - GST-1003 «طارق عبد الرحمن» — room 201, CHECKED_IN departing today, BK-2026-0003.
 *
 * Planted scenario (same boot, before asking):
 * - LND-2026-0001 — خالد, room 101, RECEIVED, received today,
 *   expected tomorrow, 2× shirt + 1× suit = 350.00, ROOM_CHARGE.
 * - LND-2026-0002 — إيلينا, room 202, PROCESSING, received
 *   yesterday, expected today, 1× dress = 180.00, ROOM_CHARGE.
 * - LND-2026-0003 — طارق, room 201, READY, received 2 days ago,
 *   expected today, 3× shirt = 195.00, DIRECT_PAYMENT.
 * - LND-2026-0004 — خالد, room 101, DELIVERED, received 3 days
 *   ago, expected 2 days ago, delivered yesterday 14:30,
 *   1× suit = 220.00, ROOM_CHARGE.
 * - LND-2026-0005 — سلمى, room 203, RECEIVED, received yesterday,
 *   expected YESTERDAY (overdue), 2× dress = 360.00, GUEST_CREDIT
 *   (pending manager approval).
 * - LND-2026-0006 — طارق, room 201, CANCELLED, 1× shirt = 65.00.
 *
 * Counts: open = 4 (RECEIVED 2, PROCESSING 1, READY 1);
 * totalOpenAmount = 350 + 180 + 195 + 360 = 1,085.00;
 * overdue = 1 (0005); pending credit = 360.00. Open order
 * (oldest first): 0003, 0002, 0005, 0001. Room 101: [0001, 0004]
 * (newest first). Delivered and cancelled orders never appear
 * in the open list.
 *
 * Gate: `laundry.view` — manager, front-desk manager,
 * receptionist and LAUNDRY_STAFF hold it. ACCOUNTING_MANAGER,
 * ACCOUNTANT and housekeeping do NOT (verified from the seed
 * roles) — they get the standard refusal with no figures and no
 * guest names. No national ID number and no salary ever appears
 * in an answer or rich payload.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-laundry-${Date.now()}-${bootN}.db`);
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

/** Plant the laundry scenario straight into the DB. */
function plantScenario(): { today: string } {
  const db = getDb();
  const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
  const reception = Number((db.prepare("SELECT id FROM users WHERE username = 'reception'").get() as { id: number }).id);
  const srcDirect = Number((db.prepare("SELECT id FROM booking_sources WHERE code = 'DIRECT'").get() as { id: number }).id);
  const rpBB = Number((db.prepare("SELECT id FROM rate_plans WHERE code = 'BAR-BB'").get() as { id: number }).id);
  const rtStd = Number((db.prepare("SELECT id FROM room_types WHERE code = 'STD'").get() as { id: number }).id);
  const rtDlx = Number((db.prepare("SELECT id FROM room_types WHERE code = 'DLX'").get() as { id: number }).id);
  const roomId = (num: string) =>
    Number((db.prepare('SELECT id FROM rooms WHERE property_id = ? AND room_number = ?').get(pid, num) as { id: number }).id);
  const svcId = (code: string) =>
    Number((db.prepare('SELECT id FROM laundry_services WHERE property_id = ? AND code = ?').get(pid, code) as { id: number }).id);
  const guestIdByName = (nameAr: string) =>
    Number((db.prepare('SELECT id FROM guests WHERE property_id = ? AND full_name_ar = ?').get(pid, nameAr) as { id: number }).id);
  const bookingIdByNumber = (num: string) =>
    Number((db.prepare('SELECT id FROM bookings WHERE property_id = ? AND booking_number = ?').get(pid, num) as { id: number }).id);
  const today = cairoToday();
  const yesterday = addDaysISO(today, -1);
  const tomorrow = addDaysISO(today, 1);
  const minus2 = addDaysISO(today, -2);
  const minus3 = addDaysISO(today, -3);
  const minus4 = addDaysISO(today, -4);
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

  const insertOrder = (
    orderNumber: string, guestAr: string, bkNum: string, roomNum: string,
    status: string, received: string, expected: string,
    billingMode: string, items: Array<[string, number]>,
    extra: { processingAt?: string; readyAt?: string; deliveredAt?: string } = {}
  ) => {
    const svc = (code: string) =>
      db.prepare('SELECT price FROM laundry_services WHERE property_id = ? AND code = ?').get(pid, code) as { price: number };
    let total = 0;
    for (const [code, qty] of items) total += Number(svc(code).price) * qty;
    const oid = Number(db.prepare(
      `INSERT INTO laundry_orders (property_id, order_number, booking_id, room_id, guest_id, received_date, expected_delivery_date, delivered_at, processing_at, ready_at, status, billing_mode, total_amount, total_cost, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
    ).run(
      pid, orderNumber, bookingIdByNumber(bkNum), roomId(roomNum), guestIdByName(guestAr),
      received, expected, extra.deliveredAt ?? null, extra.processingAt ?? null, extra.readyAt ?? null,
      status, billingMode, total, reception
    ).lastInsertRowid);
    for (const [code, qty] of items) {
      const s = db.prepare('SELECT id, name_ar, price FROM laundry_services WHERE property_id = ? AND code = ?').get(pid, code) as { id: number; name_ar: string; price: number };
      db.prepare(
        'INSERT INTO laundry_order_items (laundry_order_id, laundry_service_id, item_description, quantity, unit_price, line_total) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(oid, s.id, s.name_ar, qty, s.price, s.price * qty);
    }
    return oid;
  };

  // 0001 — خالد, RECEIVED today, expected tomorrow, 2× shirt + 1× suit = 350, ROOM_CHARGE.
  insertOrder('LND-2026-0001', 'خالد منصور السيد', 'BK-2026-0001', '101', 'RECEIVED', today, tomorrow, 'ROOM_CHARGE', [['LND-SHIRT', 2], ['LND-SUIT', 1]]);
  // 0002 — إيلينا, PROCESSING, received yesterday, expected today, 1× dress = 180, ROOM_CHARGE.
  insertOrder('LND-2026-0002', 'إيلينا روستوفا', 'BK-2026-0002', '202', 'PROCESSING', yesterday, today, 'ROOM_CHARGE', [['LND-DRESS', 1]], { processingAt: `${yesterday} 10:00:00` });
  // 0003 — طارق, READY, received 2 days ago, expected today, 3× shirt = 195, DIRECT_PAYMENT.
  insertOrder('LND-2026-0003', 'طارق عبد الرحمن', 'BK-2026-0003', '201', 'READY', minus2, today, 'DIRECT_PAYMENT', [['LND-SHIRT', 3]], { processingAt: `${minus2} 11:00:00`, readyAt: `${yesterday} 09:00:00` });
  // 0004 — خالد, DELIVERED yesterday 14:30, received 3 days ago, 1× suit = 220, ROOM_CHARGE.
  insertOrder('LND-2026-0004', 'خالد منصور السيد', 'BK-2026-0001', '101', 'DELIVERED', minus3, minus2, 'ROOM_CHARGE', [['LND-SUIT', 1]], { processingAt: `${minus3} 10:00:00`, readyAt: `${minus2} 09:00:00`, deliveredAt: `${yesterday} 14:30:00` });
  // 0005 — سلمى, RECEIVED yesterday, expected YESTERDAY (overdue), 2× dress = 360, GUEST_CREDIT.
  insertOrder('LND-2026-0005', 'سلمى حسن', 'BK-2026-0004', '203', 'RECEIVED', yesterday, yesterday, 'GUEST_CREDIT', [['LND-DRESS', 2]]);
  // 0006 — طارق, CANCELLED, 1× shirt = 65.
  insertOrder('LND-2026-0006', 'طارق عبد الرحمن', 'BK-2026-0003', '201', 'CANCELLED', minus4, minus3, 'ROOM_CHARGE', [['LND-SHIRT', 1]]);
  return { today };
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

const DETECTION_CASES: Array<{ q: string; intent: string; room?: string; bk?: string; query?: string; order?: string }> = [
  { q: 'إيه الغسيل اللي لسه مخلصش؟', intent: 'laundry_open' },
  { q: 'إيه أخبار الغسيل؟', intent: 'laundry_open' },
  { q: 'الغسيل المتأخر إيه؟', intent: 'laundry_open' },
  { q: 'غسيل الغرفة 305 فين؟', intent: 'laundry_room', room: '305' },
  { q: 'غسيل الغرفة 101 جاهز؟', intent: 'laundry_room', room: '101' },
  { q: 'الغسيل ده اتسلم؟', intent: 'laundry_room' },
  { q: 'غسيل خالد فين؟', intent: 'laundry_room', query: 'خالد' },
  { q: 'غسيل حجز BK-2026-0001 فين؟', intent: 'laundry_room', bk: 'BK-2026-0001' },
  { q: 'طلب الغسيل LND-2026-0001 فين؟', intent: 'laundry_order', order: 'LND-2026-0001' },
  { q: 'أسعار الغسيل إيه؟', intent: 'laundry_prices' },
  { q: 'غسيل القميص بكام؟', intent: 'laundry_prices', query: 'القميص' },
  { q: 'سعر غسيل الفستان كام؟', intent: 'laundry_prices', query: 'الفستان' }
];

for (const c of DETECTION_CASES) {
  test(`detect: ${c.q} -> ${c.intent}`, () => {
    const d = detectIntent(c.q);
    assert.equal(d.intent, c.intent, `expected ${c.intent}, got ${d.intent} for «${c.q}»`);
    if (c.room) assert.equal(d.laundryRoomNumber, c.room);
    if (c.bk) assert.equal(d.laundryBookingNumber, c.bk);
    if (c.query) assert.equal(d.laundryQuery, c.query);
    if (c.order) assert.equal(d.laundryOrderNumber, c.order);
  });
}

test('detect: a money question about laundry stays money, not laundry status', () => {
  // «غسيل غرفة 101 عليه كام؟» asks how much is owed — the
  // folio / booking-balance blocks own it, not the status list.
  const d = detectIntent('غسيل غرفة 101 عليه كام؟');
  assert.notEqual(d.intent, 'laundry_open');
  assert.notEqual(d.intent, 'laundry_room');
  assert.notEqual(d.intent, 'laundry_order');
  assert.notEqual(d.intent, 'laundry_prices');
  // «غسيل أموال» (money laundering) is not hotel laundry.
  const d2 = detectIntent('إيه هو غسيل الأموال؟');
  assert.notEqual(d2.intent, 'laundry_open');
  assert.notEqual(d2.intent, 'laundry_room');
  assert.notEqual(d2.intent, 'laundry_order');
  assert.notEqual(d2.intent, 'laundry_prices');
  // A draft about laundry is a WhatsApp draft, not a lookup.
  const d3 = detectIntent('ابعت رسالة للضيف عن الغسيل');
  assert.ok(String(d3.intent).startsWith('wa_'), `expected a wa_ draft intent, got ${d3.intent}`);
});

const NEGATIVE_CASES: Array<{ q: string; intent: string }> = [
  // Same words, different owners — the guards must hold.
  { q: 'غرفة 101 جاهزة؟', intent: 'hk_room_status' },
  { q: 'إيه اللي ناقص في البوفيه؟', intent: 'fb_low_stock' },
  { q: 'اشرح فاتورة ضيف غرفة 101', intent: 'folio_explain' },
  { q: 'دوّر على خالد', intent: 'search_guest' },
  { q: 'مين عيد ميلاده النهاردة؟', intent: 'birthdays_today' },
  { q: 'مين من الأجانب لسه متسجلش؟', intent: 'police_unregistered' },
  { q: 'إيه الموافقات المعلقة؟', intent: 'appr_list' },
  { q: 'حجز BK-2026-0001 ناقصه مستندات إيه؟', intent: 'docs_guest' },
  { q: 'مين غيّر سعر غرفة 101؟', intent: 'audit_price_change' },
  { q: 'إيه اللي ناقص للتسجيل؟', intent: 'police_missing' },
  { q: 'مين جاي بكره؟', intent: 'arrivals_tomorrow' }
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

test('live: seed only — no laundry orders, price list has the 3 seed services', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const open = await ask(api, manager, 'إيه الغسيل اللي لسه مخلصش؟');
    assert.equal(open.intent, 'laundry_open');
    assert.equal(open.rich.kind, 'laundry');
    assert.equal(open.rich.section, 'open');
    assert.equal(open.rich.totalOpen, 0);
    assert.equal(open.rich.totalOpenAmount, 0);
    assert.equal(open.rich.orders.length, 0);
    assert.match(open.answer, /مفيش غسيل لسه مخلصش/);
    assertNoPiiOrSalary(open.answer);
    assertNoPiiOrSalary(JSON.stringify(open.rich));
    const prices = await ask(api, manager, 'أسعار الغسيل إيه؟');
    assert.equal(prices.intent, 'laundry_prices');
    assert.equal(prices.rich.services.length, 3);
    assert.deepEqual(
      prices.rich.services.map((s: any) => [s.nameAr, s.price]),
      [['غسيل وكوي قميص', 65], ['تنظيف جاف بدلة كاملة', 220], ['غسيل وكوي فستان', 180]]
    );
    assert.match(prices.answer, /65\.00 EGP/);
    assert.match(prices.answer, /220\.00 EGP/);
    assert.match(prices.answer, /180\.00 EGP/);
  } finally {
    await close();
  }
});

test('live: planted open list — 4 open, oldest first, 1,085.00 total, 1 overdue, 360 pending credit', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'إيه الغسيل اللي لسه مخلصش؟');
    assert.equal(r.intent, 'laundry_open');
    assert.equal(r.rich.totalOpen, 4);
    assert.deepEqual(r.rich.byStatus, { RECEIVED: 2, PROCESSING: 1, READY: 1 });
    assert.equal(r.rich.totalOpenAmount, 1085);
    assert.equal(r.rich.totalOverdue, 1);
    assert.equal(r.rich.totalPendingCredit, 360);
    assert.equal(r.rich.orders.length, 4);
    // Oldest first: 0003 (2 days ago), 0002 (yesterday), 0005 (yesterday), 0001 (today).
    assert.deepEqual(
      r.rich.orders.map((o: any) => o.orderNumber),
      ['LND-2026-0003', 'LND-2026-0002', 'LND-2026-0005', 'LND-2026-0001']
    );
    assert.equal(r.rich.orders[0].status, 'READY');
    assert.equal(r.rich.orders[0].totalAmount, 195);
    assert.equal(r.rich.orders[2].overdue, true);
    assert.equal(r.rich.orders[2].billingMode, 'GUEST_CREDIT');
    assert.equal(r.rich.orders[2].orderNumber, 'LND-2026-0005');
    assert.match(r.answer, /1,085\.00 EGP/);
    assert.match(r.answer, /متأخر عن موعده: 1/);
    assert.match(r.answer, /360\.00 EGP معلّق/);
    assert.doesNotMatch(r.answer, /LND-2026-0004/);
    assert.doesNotMatch(r.answer, /LND-2026-0006/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted room 101 — 2 orders, newest first, delivered one shows its time', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'غسيل الغرفة 101 فين؟');
    assert.equal(r.intent, 'laundry_room');
    assert.equal(r.rich.section, 'room');
    assert.equal(r.rich.orders.length, 2);
    assert.deepEqual(
      r.rich.orders.map((o: any) => o.orderNumber),
      ['LND-2026-0001', 'LND-2026-0004']
    );
    assert.equal(r.rich.orders[0].status, 'RECEIVED');
    assert.equal(r.rich.orders[0].totalAmount, 350);
    assert.equal(r.rich.orders[0].itemsSummary, 'غسيل وكوي قميص ×2، تنظيف جاف بدلة كاملة ×1');
    assert.equal(r.rich.orders[1].status, 'DELIVERED');
    assert.equal(r.rich.orders[1].totalAmount, 220);
    assert.match(r.rich.orders[1].deliveredLabel, /14:30/);
    assert.match(r.answer, /اتسلم/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted guest سلمى — overdue GUEST_CREDIT order, pending shown separately', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'غسيل سلمى فين؟');
    assert.equal(r.intent, 'laundry_room');
    assert.equal(r.rich.orders.length, 1);
    assert.equal(r.rich.orders[0].orderNumber, 'LND-2026-0005');
    assert.equal(r.rich.orders[0].status, 'RECEIVED');
    assert.equal(r.rich.orders[0].overdue, true);
    assert.equal(r.rich.orders[0].billingMode, 'GUEST_CREDIT');
    assert.equal(r.rich.orders[0].totalAmount, 360);
    assert.match(r.answer, /متأخر عن موعد التسليم/);
    assert.match(r.answer, /بانتظار اعتماد المدير/);
    // By booking number — طارق has 2 orders (READY + CANCELLED).
    const byBk = await ask(api, manager, 'غسيل حجز BK-2026-0003 فين؟');
    assert.equal(byBk.intent, 'laundry_room');
    assert.deepEqual(
      byBk.rich.orders.map((o: any) => o.orderNumber),
      ['LND-2026-0003', 'LND-2026-0006']
    );
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted order by number — LND-2026-0003 is READY, DIRECT_PAYMENT, 195.00', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'طلب الغسيل LND-2026-0003 فين؟');
    assert.equal(r.intent, 'laundry_order');
    assert.equal(r.rich.section, 'order');
    assert.equal(r.rich.order.orderNumber, 'LND-2026-0003');
    assert.equal(r.rich.order.status, 'READY');
    assert.equal(r.rich.order.guestNameAr, 'طارق عبد الرحمن');
    assert.equal(r.rich.order.roomNumber, '201');
    assert.equal(r.rich.order.totalAmount, 195);
    assert.equal(r.rich.order.billingMode, 'DIRECT_PAYMENT');
    assert.equal(r.rich.order.billingLabel, 'مدفوع مباشرة');
    assert.match(r.answer, /جاهز/);
    assert.match(r.answer, /195\.00 EGP/);
    // Unknown order number.
    const no = await ask(api, manager, 'طلب الغسيل LND-2026-9999 فين؟');
    assert.equal(no.intent, 'laundry_order');
    assert.equal(no.rich.notFound, 'LND-2026-9999');
    assert.match(no.answer, /مفيش طلب غسيل بالرقم LND-2026-9999/);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: planted prices — shirt 65 only for «غسيل القميص بكام؟»', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const r = await ask(api, manager, 'غسيل القميص بكام؟');
    assert.equal(r.intent, 'laundry_prices');
    assert.equal(r.rich.services.length, 1);
    assert.equal(r.rich.services[0].nameAr, 'غسيل وكوي قميص');
    assert.equal(r.rich.services[0].price, 65);
    assert.match(r.answer, /65\.00 EGP/);
    assert.doesNotMatch(r.answer, /220\.00/);
    const all = await ask(api, manager, 'أسعار الغسيل إيه؟');
    assert.equal(all.rich.services.length, 3);
    assertNoPiiOrSalary(r.answer);
    assertNoPiiOrSalary(JSON.stringify(r.rich));
  } finally {
    await close();
  }
});

test('live: laundry_room — unknown room, unknown guest, no target', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    plantScenario();
    const noRoom = await ask(api, manager, 'غسيل الغرفة 999 فين؟');
    assert.equal(noRoom.intent, 'laundry_room');
    assert.equal(noRoom.rich.notFound, '999');
    assert.match(noRoom.answer, /مفيش غرفة برقم 999/);
    const noGuest = await ask(api, manager, 'غسيل فلان الفلاني فين؟');
    assert.equal(noGuest.intent, 'laundry_room');
    assert.match(noGuest.answer, /مفيش ضيف بالاسم/);
    const noTarget = await ask(api, manager, 'الغسيل ده اتسلم؟');
    assert.equal(noTarget.intent, 'laundry_room');
    assert.equal(noTarget.rich.notFound, 'no-name');
    assert.equal(noTarget.rich.orders.length, 4);
    assert.match(noTarget.answer, /أنهي ضيف؟/);
  } finally {
    await close();
  }
});

test('live: permissions — reception and laundry staff see, accountant and housekeeping are refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    const reception = await loginAs(api, 'reception');
    const r = await ask(api, reception, 'إيه الغسيل اللي لسه مخلصش؟');
    assert.equal(r.intent, 'laundry_open');
    assert.equal(r.refused, false);
    assert.equal(r.rich.totalOpen, 4);
    const laundry = await loginAs(api, 'laundry');
    const l = await ask(api, laundry, 'غسيل الغرفة 101 فين؟');
    assert.equal(l.intent, 'laundry_room');
    assert.equal(l.refused, false);
    assert.equal(l.rich.orders.length, 2);
    const accountant = await loginAs(api, 'accountant');
    const a = await ask(api, accountant, 'إيه الغسيل اللي لسه مخلصش؟');
    assert.equal(a.refused, true);
    assert.doesNotMatch(a.answer, /خالد|إيلينا|طارق|سلمى/);
    const housekeeping = await loginAs(api, 'housekeeping');
    const h = await ask(api, housekeeping, 'غسيل الغرفة 101 فين؟');
    assert.equal(h.refused, true);
    assert.doesNotMatch(h.answer, /خالد|إيلينا|طارق|سلمى/);
  } finally {
    await close();
  }
});
