import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

/**
 * AI Assistant — Natural-language search (Wave 2, item 4). Read-only:
 * the assistant only FINDS things — it never posts / approves / moves
 * money and never changes a record. Every test boots its own
 * FRESH-SEED app+DB. Base currency EGP.
 *
 * Each answer is checked against the DIRECT source that owns the number:
 * - Guest/booking search: the booking card's own figures via
 *   `getBookingFinancialSummary` (folio: BK-2026-0001 total 5,400 /
 *   pending 2,000 / guest due 3,400).
 * - Room bookings: the room's stays.
 * - Notes: `guest_notes` title/details.
 * - Employees: the employees table — NO salary column is ever read.
 *
 * Seed facts documented here (seed day = UTC today):
 * - Guests: خالد منصور السيد (GST-1001, VIP, room 101 CHECKED_IN,
 *   BK-2026-0001), إيلينا روستوفا (GST-1002, room 202 CONFIRMED,
 *   BK-2026-0002), طارق عبد الرحمن (GST-1003, GOLD, room 201
 *   CHECKED_IN, BK-2026-0003). All three seed bookings were created
 *   by the reception user, so reception sees them (own-only).
 * - Employees: عمر خالد (reception, 9,500), فاطمة السيد
 *   (housekeeping, 7,800), مصطفى بدر (maintenance, 8,500),
 *   منى علي (buffet, 7,500) — salaries must NEVER appear.
 * - Seed users: manager = طارق منصور (HOTEL_MANAGER), reception =
 *   عمر خالد (RECEPTIONIST, guests.view + reservations.view +
 *   invoices.view + hr.view, NO approvals.view), accountant
 *   (accounting.view + approvals.view + invoices.view + hr.view, NO
 *   guests.view / reservations.view / rooms.view), housekeeping
 *   (rooms.view only of the four).
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-assistant-search-${Date.now()}-${bootN}.db`);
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
    let json: Record<string, any> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

async function loginAll(api: ReturnType<typeof makeApi>) {
  return {
    mgr: await loginAs(api, 'manager'),
    rec: await loginAs(api, 'reception'),
    acc: await loginAs(api, 'accountant'),
    hk: await loginAs(api, 'housekeeping')
  };
}

function todayISO(): string {
  return new Date().toISOString().slice(0, 10);
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

type AskResult = {
  ok: boolean;
  intent: string;
  answer: string;
  sources: string[];
  refused: boolean;
  at: string;
  rich: any;
};

async function ask(api: ReturnType<typeof makeApi>, token: string, question: string): Promise<AskResult> {
  const res = await api('/api/assistant/ask', { method: 'POST', token, body: { question } });
  assert.equal(res.status, 200, `Ask failed for "${question}": ${JSON.stringify(res.json)}`);
  return res.json as AskResult;
}

type Db = ReturnType<typeof getDb>;

function userId(db: Db, username: string): number {
  const row = db.prepare(`SELECT id FROM users WHERE username = ?`).get(username) as { id: number };
  assert.ok(row, `User ${username} must exist`);
  return Number(row.id);
}

function roomId(db: Db, num: string): number {
  const row = db.prepare(`SELECT id FROM rooms WHERE property_id = 1 AND room_number = ?`).get(num) as { id: number };
  assert.ok(row, `Room ${num} must exist`);
  return Number(row.id);
}

function roomTypeId(db: Db, num: string): number {
  const row = db.prepare(`SELECT room_type_id FROM rooms WHERE property_id = 1 AND room_number = ?`).get(num) as { room_type_id: number };
  assert.ok(row, `Room ${num} must exist`);
  return Number(row.room_type_id);
}

function sourceId(db: Db, code: string): number {
  const row = db.prepare(`SELECT id FROM booking_sources WHERE property_id = 1 AND code = ?`).get(code) as { id: number };
  assert.ok(row, `Booking source ${code} must exist`);
  return Number(row.id);
}

function guestByCode(db: Db, code: string): number {
  const row = db.prepare(`SELECT id FROM guests WHERE property_id = 1 AND guest_code = ?`).get(code) as { id: number };
  assert.ok(row, `Guest ${code} must exist`);
  return Number(row.id);
}

const SALARIES = ['9,500', '7,800', '8,500', '7,500'];

function assertNoSalaries(r: AskResult): void {
  for (const s of SALARIES) {
    assert.ok(!r.answer.includes(s), `Salary figure ${s} leaked in answer: ${r.answer}`);
    assert.ok(!JSON.stringify(r.rich || {}).includes(s), `Salary figure ${s} leaked in rich payload`);
  }
}

/** Plant a guest + booking + stay. Returns { guestId, bookingId, stayId }. */
function plantBooking(
  db: Db,
  opts: {
    guestName: string;
    guestNameAr: string;
    guestCode: string;
    roomNumber: string;
    bookingNumber: string;
    status: 'CHECKED_IN' | 'CONFIRMED' | 'CHECKED_OUT';
    stayStatus: 'CHECKED_IN' | 'CONFIRMED' | 'CHECKED_OUT';
    checkIn: string;
    checkOut: string;
    nightlyRate: number;
    createdBy: string;
    blacklisted?: boolean;
  }
): { guestId: number; bookingId: number; stayId: number } {
  const guestId = Number(db.prepare(
    `INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, document_type, id_number, nationality, phone, vip_level, is_blacklisted, blacklist_reason, created_by)
     VALUES (1, ?, ?, ?, 'NATIONAL_ID', ?, 'Egyptian', '+201000000000', 'STANDARD', ?, ?, ?)`
  ).run(opts.guestCode, opts.guestName, opts.guestNameAr, `ID-${opts.guestCode}`, opts.blacklisted ? 1 : 0, opts.blacklisted ? 'سبب اختبار' : '', userId(db, 'reception')).lastInsertRowid);
  const bookingId = Number(db.prepare(
    `INSERT INTO bookings (property_id, booking_number, primary_guest_id, booking_source_id, rate_plan_id, status, currency, created_by)
     VALUES (1, ?, ?, ?, (SELECT id FROM rate_plans WHERE property_id = 1 LIMIT 1), ?, 'EGP', ?)`
  ).run(opts.bookingNumber, guestId, sourceId(db, 'DIRECT'), opts.status, userId(db, opts.createdBy)).lastInsertRowid);
  const nights = Math.max(1, Math.round((new Date(`${opts.checkOut}T00:00:00Z`).getTime() - new Date(`${opts.checkIn}T00:00:00Z`).getTime()) / 86400000));
  const roomTotal = opts.nightlyRate * nights;
  const stayId = Number(db.prepare(
    `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan, check_in_date, check_out_date, adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount, status)
     VALUES (1, ?, ?, ?, ?, (SELECT id FROM rate_plans WHERE property_id = 1 LIMIT 1), 'RO', ?, ?, 2, ?, ?, 0, 0, ?, ?)`
  ).run(bookingId, `ST-${opts.bookingNumber}`, roomId(db, opts.roomNumber), roomTypeId(db, opts.roomNumber), opts.checkIn, opts.checkOut, opts.nightlyRate, roomTotal, roomTotal, opts.stayStatus).lastInsertRowid);
  db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)').run(stayId, guestId);
  return { guestId, bookingId, stayId };
}

function plantNote(db: Db, guestId: number, type: string, title: string, details: string): void {
  db.prepare(
    `INSERT INTO guest_notes (property_id, guest_id, note_type, title, details, status, created_by)
     VALUES (1, ?, ?, ?, ?, 'OPEN', ?)`
  ).run(guestId, type, title, details, userId(db, 'reception'));
}

function plantInvoice(db: Db, bookingId: number, guestId: number, invoiceNumber: string, total: number): void {
  db.prepare(
    `INSERT INTO invoices (property_id, invoice_number, invoice_type, booking_id, guest_id, issue_date, subtotal, total_amount, status, created_by)
     VALUES (1, ?, 'GUEST_FOLIO', ?, ?, ?, ?, ?, 'ISSUED', ?)`
  ).run(invoiceNumber, bookingId, guestId, todayISO(), total, total, userId(db, 'manager'));
}

test('guest: manager «دوّر على خالد» finds خالد منصور السيد in room 101', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'دوّر على خالد');
    assert.equal(r.intent, 'search_guest');
    assert.equal(r.refused, false);
    assert.equal(r.rich.kind, 'search');
    assert.equal(r.rich.section, 'guest');
    assert.equal(r.rich.ownOnly, false);
    assert.equal(r.rich.items.length, 1);
    assert.match(r.rich.items[0].title, /خالد منصور السيد/);
    assert.match(r.rich.items[0].subtitle, /GST-1001/);
    assert.match(r.rich.items[0].subtitle, /غرفة 101/);
    assert.equal(r.rich.items[0].route, 'guests');
    assert.match(r.answer, /خالد منصور السيد/);
    assert.match(r.answer, /BK-2026-0001/);
    assertNoSalaries(r);
  } finally {
    await close();
  }
});

test('guest: «دوّر على طارق» finds GOLD guest طارق عبد الرحمن in room 201; unknown name is an honest not-found', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'دوّر على طارق');
    assert.equal(r.intent, 'search_guest');
    assert.equal(r.rich.items.length, 1);
    assert.match(r.rich.items[0].title, /طارق عبد الرحمن/);
    assert.match(r.rich.items[0].subtitle, /غرفة 201/);
    assert.match(r.answer, /BK-2026-0003/);
    assertNoSalaries(r);
    const r2 = await ask(api, mgr, 'دوّر على أحمد');
    assert.equal(r2.intent, 'search_guest');
    assert.equal(r2.refused, false);
    assert.match(r2.answer, /لم أجد ضيفًا باسم/);
    assertNoSalaries(r2);
  } finally {
    await close();
  }
});

test('guest: reception sees her own bookings only — manager-created guest is invisible to her', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec } = await loginAll(api);
    const db = getDb();
    plantBooking(db, {
      guestName: 'Salim Hassan', guestNameAr: 'سليم حسن', guestCode: 'GST-9001',
      roomNumber: '102', bookingNumber: 'BK-2026-0091', status: 'CHECKED_IN', stayStatus: 'CHECKED_IN',
      checkIn: todayISO(), checkOut: addDays(todayISO(), 2), nightlyRate: 1800, createdBy: 'manager'
    });
    // Reception sees the seed guest (her own booking) — ownOnly flagged.
    const rOwn = await ask(api, rec, 'دوّر على خالد');
    assert.equal(rOwn.intent, 'search_guest');
    assert.equal(rOwn.refused, false);
    assert.equal(rOwn.rich.ownOnly, true);
    assert.equal(rOwn.rich.items.length, 1);
    // The manager-created guest is simply «not found» for her — no leak.
    const rHidden = await ask(api, rec, 'دوّر على سليم');
    assert.equal(rHidden.intent, 'search_guest');
    assert.equal(rHidden.refused, false);
    assert.match(rHidden.answer, /لم أجد ضيفًا باسم/);
    assert.ok(!rHidden.answer.includes('سليم حسن'));
    // Manager finds him.
    const rMgr = await ask(api, mgr, 'دوّر على سليم');
    assert.equal(rMgr.intent, 'search_guest');
    assert.equal(rMgr.rich.items.length, 1);
    assert.match(rMgr.rich.items[0].title, /سليم حسن/);
    assertNoSalaries(rMgr);
  } finally {
    await close();
  }
});

test('booking: manager «حجز BK-2026-0001 فين؟» — card figures 5,400 total / 2,000 pending / 3,400 due', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec } = await loginAll(api);
    const r = await ask(api, mgr, 'حجز BK-2026-0001 فين؟');
    assert.equal(r.intent, 'search_booking');
    assert.equal(r.refused, false);
    assert.equal(r.rich.kind, 'search');
    assert.equal(r.rich.section, 'booking');
    assert.equal(r.rich.items.length, 1);
    assert.equal(r.rich.items[0].title, 'BK-2026-0001');
    assert.match(r.rich.items[0].subtitle, /خالد منصور السيد/);
    assert.match(r.rich.items[0].subtitle, /غرفة 101/);
    assert.equal(r.rich.items[0].route, 'reservations');
    assert.match(r.answer, /5,400\.00 EGP/);
    assert.match(r.answer, /3,400\.00 EGP/);
    assert.match(r.answer, /2,000\.00 EGP/);
    assert.match(r.answer, /بانتظار التأكيد/);
    assertNoSalaries(r);
    // Reception sees her own booking too.
    const rRec = await ask(api, rec, 'حجز BK-2026-0001 فين؟');
    assert.equal(rRec.intent, 'search_booking');
    assert.equal(rRec.rich.ownOnly, true);
    assert.match(rRec.answer, /5,400\.00 EGP/);
    // Unknown booking number is an honest not-found.
    const r2 = await ask(api, mgr, 'حجز BK-2026-9999 فين؟');
    assert.equal(r2.intent, 'search_booking');
    assert.match(r2.answer, /لم أجد حجزًا برقم BK-2026-9999/);
  } finally {
    await close();
  }
});

test('booking precedence: «فين فاتورة رقم BK-2026-0001؟» stays folio_explain (0c9), not search', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'فين فاتورة رقم BK-2026-0001؟');
    assert.equal(r.intent, 'folio_explain');
    assert.match(r.answer, /5,400\.00 EGP/);
  } finally {
    await close();
  }
});

test('invoice: manager + accountant find INV-2026-0001 by number; «اشرح فاتورة رقم INV-…» is a search, not folio', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, acc, hk } = await loginAll(api);
    const db = getDb();
    const bk1 = db.prepare(`SELECT id FROM bookings WHERE property_id = 1 AND booking_number = 'BK-2026-0001'`).get() as { id: number };
    plantInvoice(db, Number(bk1.id), guestByCode(db, 'GST-1001'), 'INV-2026-0001', 5400);
    const r = await ask(api, mgr, 'فين فاتورة رقم INV-2026-0001؟');
    assert.equal(r.intent, 'search_booking');
    assert.equal(r.refused, false);
    assert.equal(r.rich.items[0].title, 'INV-2026-0001');
    assert.match(r.answer, /INV-2026-0001/);
    assert.match(r.answer, /5,400\.00 EGP/);
    assert.match(r.answer, /صادرة/);
    assert.match(r.answer, /BK-2026-0001/);
    assertNoSalaries(r);
    // The «اشرح» phrasing with an INV number must NOT be stolen by folio (0c9 INV guard).
    const r2 = await ask(api, mgr, 'اشرح فاتورة رقم INV-2026-0001؟');
    assert.equal(r2.intent, 'search_booking');
    assert.match(r2.answer, /INV-2026-0001/);
    // Accountant (invoices.view) finds it; housekeeping (no invoices.view) is refused.
    const rAcc = await ask(api, acc, 'فين فاتورة رقم INV-2026-0001؟');
    assert.equal(rAcc.intent, 'search_booking');
    assert.equal(rAcc.refused, false);
    const rHk = await ask(api, hk, 'فين فاتورة رقم INV-2026-0001؟');
    assert.equal(rHk.refused, true);
    assert.ok(!rHk.answer.includes('INV-2026-0001'));
  } finally {
    await close();
  }
});

test('routing: BK number + money word stays booking_balance, never search', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    // «حجز BK-2026-0001 كم عليه؟» is a balance question (rule 6) —
    // the search card must never steal it. The balance answer names
    // the guest due 3,400 (pending-as-paid) and the official 5,400.
    const r = await ask(api, mgr, 'حجز BK-2026-0001 كم عليه؟');
    assert.equal(r.intent, 'booking_balance');
    assert.match(r.answer, /3,400\.00 EGP/);
    assert.match(r.answer, /5,400\.00 EGP/);
    const r2 = await ask(api, mgr, 'حجز BK-2026-9999 كم عليه؟');
    assert.equal(r2.intent, 'booking_balance');
    assert.match(r2.answer, /لم أجد حجزًا/);
  } finally {
    await close();
  }
});

test('room: «إيه حجوزات الغرفة 101؟» lists BK-2026-0001; unknown room is not-found; money/availability phrasings stay out', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec } = await loginAll(api);
    const r = await ask(api, mgr, 'إيه حجوزات الغرفة 101؟');
    assert.equal(r.intent, 'search_room');
    assert.equal(r.refused, false);
    assert.equal(r.rich.kind, 'search');
    assert.equal(r.rich.section, 'room');
    assert.equal(r.rich.items.length, 1);
    assert.equal(r.rich.items[0].title, 'BK-2026-0001');
    assert.match(r.rich.items[0].subtitle, /خالد منصور السيد/);
    assert.equal(r.rich.items[0].route, 'reservations');
    assert.match(r.answer, /BK-2026-0001/);
    assertNoSalaries(r);
    // Reception sees her own room's bookings.
    const rRec = await ask(api, rec, 'إيه حجوزات الغرفة 101؟');
    assert.equal(rRec.intent, 'search_room');
    assert.equal(rRec.rich.items.length, 1);
    // A room that does not exist is an honest not-found.
    const r2 = await ask(api, mgr, 'إيه حجوزات الغرفة 999؟');
    assert.equal(r2.intent, 'search_room');
    assert.match(r2.answer, /لم أجد غرفة برقم 999/);
    // Money phrasing stays in rule 6 booking_balance.
    const r3 = await ask(api, mgr, 'حجز غرفة 101 عليه كام؟');
    assert.notEqual(r3.intent, 'search_room');
    assert.equal(r3.intent, 'booking_balance');
    // Availability phrasing stays in 0d availability.
    const r4 = await ask(api, mgr, 'حجز غرفة 101 متاح يوم 20؟');
    assert.notEqual(r4.intent, 'search_room');
    assert.equal(r4.intent, 'availability');
  } finally {
    await close();
  }
});

test('notes: «دوّر على كلمة عسل في ملاحظات الضيوف» finds خالد’s honey note; reception own-only; accountant refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec, acc } = await loginAll(api);
    const db = getDb();
    plantNote(db, guestByCode(db, 'GST-1001'), 'PREFERENCE', 'يفضل العسل في الفطار', 'يحب العسل الطبيعي مع الفطار كل صباح');
    const { guestId: salimId } = plantBooking(db, {
      guestName: 'Salim Hassan', guestNameAr: 'سليم حسن', guestCode: 'GST-9001',
      roomNumber: '102', bookingNumber: 'BK-2026-0091', status: 'CHECKED_IN', stayStatus: 'CHECKED_IN',
      checkIn: todayISO(), checkOut: addDays(todayISO(), 2), nightlyRate: 1800, createdBy: 'manager'
    });
    plantNote(db, salimId, 'PREFERENCE', 'يحب العسل', 'يطلب عسل مع الشاي');
    const r = await ask(api, mgr, 'دوّر على كلمة عسل في ملاحظات الضيوف');
    assert.equal(r.intent, 'search_notes');
    assert.equal(r.refused, false);
    assert.equal(r.rich.kind, 'search');
    assert.equal(r.rich.section, 'notes');
    assert.equal(r.rich.items.length, 2);
    assert.ok(r.rich.items.some((i: any) => i.title.includes('العسل')));
    assert.match(r.answer, /العسل/);
    assertNoSalaries(r);
    // Reception sees only her own guest's note (خالد's booking is hers).
    const rRec = await ask(api, rec, 'دوّر على كلمة عسل في ملاحظات الضيوف');
    assert.equal(rRec.intent, 'search_notes');
    assert.equal(rRec.rich.ownOnly, true);
    assert.equal(rRec.rich.items.length, 1);
    assert.ok(!rRec.answer.includes('سليم'));
    // Accountant (no guests.view) is refused with no note content.
    const rAcc = await ask(api, acc, 'دوّر على كلمة عسل في ملاحظات الضيوف');
    assert.equal(rAcc.refused, true);
    assert.ok(!rAcc.answer.includes('العسل'));
    // No such keyword is an honest not-found.
    const r2 = await ask(api, mgr, 'دوّر على كلمة زبادي في ملاحظات الضيوف');
    assert.equal(r2.intent, 'search_notes');
    assert.match(r2.answer, /لم أجد ملاحظات فيها كلمة/);
  } finally {
    await close();
  }
});

test('employee: «مين الموظف اللي اسمه مصطفى؟» finds مصطفى بدر — never a salary; accountant allowed, reception + housekeeping refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec, acc, hk } = await loginAll(api);
    const r = await ask(api, mgr, 'مين الموظف اللي اسمه مصطفى؟');
    assert.equal(r.intent, 'search_employee');
    assert.equal(r.refused, false);
    assert.equal(r.rich.kind, 'search');
    assert.equal(r.rich.section, 'employee');
    assert.equal(r.rich.items.length, 1);
    assert.equal(r.rich.items[0].title, 'مصطفى بدر');
    assert.match(r.rich.items[0].subtitle, /الصيانة/);
    assert.match(r.rich.items[0].subtitle, /فني صيانة عام/);
    assert.equal(r.rich.items[0].badge, 'EMP-003');
    assert.equal(r.rich.items[0].route, 'hr_employees');
    assert.match(r.answer, /مصطفى بدر/);
    assertNoSalaries(r);
    // Reception lost hr.view (migration 069): employee search is out
    // of scope, refused with no hint. Accountant (hr.view) can search.
    const rRec = await ask(api, rec, 'مين الموظف اللي اسمه مصطفى؟');
    assert.equal(rRec.intent, 'search_employee');
    assert.equal(rRec.refused, true);
    assert.ok(!rRec.answer.includes('مصطفى'));
    const rAcc = await ask(api, acc, 'مين الموظف اللي اسمه مصطفى؟');
    assert.equal(rAcc.intent, 'search_employee');
    assert.equal(rAcc.refused, false);
    // Housekeeping (no hr.view) is refused with no employee data.
    const rHk = await ask(api, hk, 'مين الموظف اللي اسمه مصطفى؟');
    assert.equal(rHk.refused, true);
    assert.ok(!rHk.answer.includes('مصطفى'));
    // Unknown employee is an honest not-found.
    const r2 = await ask(api, mgr, 'مين الموظف اللي اسمه جورج؟');
    assert.equal(r2.intent, 'search_employee');
    assert.match(r2.answer, /لم أجد موظفًا باسم/);
  } finally {
    await close();
  }
});

test('blacklist: warning comes first in guest and booking search answers, rich flag set', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const db = getDb();
    plantBooking(db, {
      guestName: 'Nabil Hamed', guestNameAr: 'نبيل حامد', guestCode: 'GST-9002',
      roomNumber: '103', bookingNumber: 'BK-2026-0092', status: 'CHECKED_IN', stayStatus: 'CHECKED_IN',
      checkIn: todayISO(), checkOut: addDays(todayISO(), 2), nightlyRate: 1800, createdBy: 'reception', blacklisted: true
    });
    const r = await ask(api, mgr, 'دوّر على نبيل');
    assert.equal(r.intent, 'search_guest');
    assert.match(r.answer, /^⚠ تحذير/);
    assert.equal(r.rich.items[0].blacklisted, true);
    const r2 = await ask(api, mgr, 'حجز BK-2026-0092 فين؟');
    assert.equal(r2.intent, 'search_booking');
    assert.match(r2.answer, /^⚠ تحذير/);
    assert.equal(r2.rich.items[0].blacklisted, true);
  } finally {
    await close();
  }
});

test('routing guards: «دور الموظف» is not a search; «موظف الاستقبال مين؟» is not an employee search; «اعرض لي الحجوزات» is not a search', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r1 = await ask(api, mgr, 'دور الموظف');
    assert.notEqual(r1.intent, 'search_guest');
    assert.notEqual(r1.intent, 'search_employee');
    const r2 = await ask(api, mgr, 'موظف الاستقبال مين؟');
    assert.notEqual(r2.intent, 'search_employee');
    const r3 = await ask(api, mgr, 'إيه دور موظف الاستقبال؟');
    assert.notEqual(r3.intent, 'search_guest');
    assert.notEqual(r3.intent, 'search_employee');
    const r4 = await ask(api, mgr, 'اعرض لي الحجوزات');
    assert.ok(!r4.intent.startsWith('search_'), `«اعرض لي الحجوزات» routed to ${r4.intent}`);
  } finally {
    await close();
  }
});

test('permissions: accountant refused for guest/booking/room/notes; housekeeping refused for all five', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { acc, hk } = await loginAll(api);
    for (const q of ['دوّر على خالد', 'حجز BK-2026-0001 فين؟', 'إيه حجوزات الغرفة 101؟', 'دوّر على كلمة عسل في ملاحظات الضيوف']) {
      const r = await ask(api, acc, q);
      assert.equal(r.refused, true, `Accountant should be refused for "${q}", got intent ${r.intent}`);
      assert.ok(!r.answer.includes('خالد'), `Accountant refusal leaked a name for "${q}"`);
    }
    for (const q of ['دوّر على خالد', 'حجز BK-2026-0001 فين؟', 'إيه حجوزات الغرفة 101؟', 'دوّر على كلمة عسل في ملاحظات الضيوف', 'مين الموظف اللي اسمه مصطفى؟']) {
      const r = await ask(api, hk, q);
      assert.equal(r.refused, true, `Housekeeping should be refused for "${q}", got intent ${r.intent}`);
    }
  } finally {
    await close();
  }
});
