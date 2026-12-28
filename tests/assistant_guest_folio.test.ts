import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

/**
 * AI Assistant — Guest folio (Wave 2, item 2). Read-only folio
 * explanation / why-due / free-upgrade suggestion / preferences from
 * the SAME live sources as the booking card (GET /api/reservations/:id
 * + getBookingFinancialSummary + the wizard's getAvailableRooms).
 *
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 *
 * Seed facts documented here:
 * - BK-2026-0001: خالد منصور السيد (VIP), room 101 STD, CHECKED_IN,
 *   yesterday → +3 days, folio ROOM charge 5,400 POSTED, ONE
 *   PENDING_APPROVAL cash payment of 2,000 (PAY-2026-0001, APR-2026-0001).
 *   → total 5,400, approved 0, pending 2,000, official due 5,400,
 *   guest due 3,400.
 * - BK-2026-0002: إيلينا روستوفا, room 202 DLX, CONFIRMED, today →
 *   +3 days, planned 7,800 — BUT the seed stay has no explicit
 *   collection_mode and the stays column defaults to CHANNEL_COLLECTED
 *   (migration 028), so the card's own summary reports total 0 for
 *   the guest (the 7,800 is the channel's). The folio must match the
 *   card: total 0 + channel note. A planted PROPERTY_COLLECTED
 *   CONFIRMED stay is used to test the planned-total path.
 * - BK-2026-0003: طارق عبد الرحمن (GOLD), room 201 DLX, CHECKED_IN,
 *   -2 days → today, folio ROOM charge 5,200 POSTED, no payments →
 *   total 5,200, guest due 5,200.
 * - Rooms: 101 STD 1800, 102 STD, 103 STD (DIRTY), 104 DLX 2600,
 *   201/202/203 DLX, 204 SUITE 4800 (CLEANING), 301 DLX, 302 DLX
 *   (MAINTENANCE), 303/304 SUITE 4800, 401/402/403 suite components
 *   (1000/1200/1500).
 * - Seed users: manager = طارق منصور (HOTEL_MANAGER, all perms),
 *   reception = عمر خالد (RECEPTIONIST, guests.view, NO approvals.view),
 *   accountant = يوسف نبيل (ACCOUNTANT, NO guests.view),
 *   housekeeping = فاطمة السيد (NO guests.view).
 * - Seed salaries (9500/7800/8500/7500) must NEVER appear in any
 *   answer — the folio has no salaries at all.
 * - Seed bookings are all created by reception (userIds.reception).
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-assistant-folio-${Date.now()}-${bootN}.db`);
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

function boxId(db: Db, code: string): number {
  const row = db.prepare(`SELECT id FROM cash_boxes WHERE property_id = 1 AND code = ?`).get(code) as { id: number };
  assert.ok(row, `Box ${code} must exist`);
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

function guestByCode(db: Db, code: string): number {
  const row = db.prepare(`SELECT id FROM guests WHERE property_id = 1 AND guest_code = ?`).get(code) as { id: number };
  assert.ok(row, `Guest ${code} must exist`);
  return Number(row.id);
}

function bookingByNumber(db: Db, num: string): number {
  const row = db.prepare(`SELECT id FROM bookings WHERE property_id = 1 AND booking_number = ?`).get(num) as { id: number };
  assert.ok(row, `Booking ${num} must exist`);
  return Number(row.id);
}

function stayOfBooking(db: Db, bookingId: number): number {
  const row = db.prepare(`SELECT id FROM stays WHERE booking_id = ? ORDER BY id ASC LIMIT 1`).get(bookingId) as { id: number };
  assert.ok(row, `Stay for booking ${bookingId} must exist`);
  return Number(row.id);
}

function sourceId(db: Db, code: string): number {
  const row = db.prepare(`SELECT id FROM booking_sources WHERE property_id = 1 AND code = ?`).get(code) as { id: number };
  assert.ok(row, `Source ${code} must exist`);
  return Number(row.id);
}

let payN = 0;

/** Plant a POSTED folio charge on a booking. */
function plantCharge(db: Db, bookingId: number, stayId: number, guestId: number, type: string, description: string, amount: number): void {
  db.prepare(
    `INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id, description, quantity, unit_price, tax_amount, total_amount, charge_date, created_by)
     VALUES (1, ?, ?, ?, ?, 'TEST', ?, ?, 1, ?, 0, ?, ?, ?)`
  ).run(bookingId, stayId, guestId, type, `TEST-${type}`, description, amount, amount, todayISO(), userId(db, 'manager'));
}

/** Plant a payment on a booking (booking currency EGP). */
function plantPayment(
  db: Db,
  bookingId: number,
  stayId: number,
  guestId: number,
  opts: { amount: number; status: 'APPROVED' | 'PENDING_APPROVAL' | 'REJECTED'; method?: string; direction?: 'INBOUND' | 'REFUND' }
): void {
  payN += 1;
  const method = opts.method || 'CASH';
  const direction = opts.direction || 'INBOUND';
  db.prepare(
    `INSERT INTO payments (property_id, payment_number, direction, booking_id, stay_id, guest_id, cash_box_id,
                           payment_method, amount, original_amount, amount_booking_currency, currency, status, gateway_status, notes, recorded_by)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'EGP', ?, 'NOT_APPLICABLE', ?, ?)`
  ).run(
    `PAY-FOLIO-${payN}`, direction, bookingId, stayId, guestId, boxId(db, 'CB-FD'),
    method, opts.amount, opts.amount, opts.amount, opts.status, `دفعة اختبار ${payN}`, userId(db, 'reception')
  );
}

/** Plant a guest-credit transaction (base currency EGP). */
function plantCredit(
  db: Db,
  guestId: number,
  bookingId: number | null,
  opts: { type: 'TOP_UP' | 'SPEND' | 'REFUND'; amount: number; status: 'APPROVED' | 'PENDING_APPROVAL'; serviceKind?: 'FOLIO' | 'DIRECT' }
): void {
  db.prepare(
    `INSERT INTO guest_credit_transactions (property_id, guest_id, booking_id, type, status, amount, currency, service_kind, created_by)
     VALUES (1, ?, ?, ?, ?, ?, 'EGP', ?, ?)`
  ).run(guestId, bookingId, opts.type, opts.status, opts.amount, opts.serviceKind || 'DIRECT', userId(db, 'manager'));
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
    collectionMode?: string;
    sourceCode?: string;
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
  ).run(opts.bookingNumber, guestId, sourceId(db, opts.sourceCode || 'DIRECT'), opts.status, userId(db, opts.createdBy)).lastInsertRowid);
  const nights = Math.max(1, Math.round((new Date(`${opts.checkOut}T00:00:00Z`).getTime() - new Date(`${opts.checkIn}T00:00:00Z`).getTime()) / 86400000));
  const roomTotal = opts.nightlyRate * nights;
  const stayId = Number(db.prepare(
    `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan, check_in_date, check_out_date, adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount, status, collection_mode)
     VALUES (1, ?, ?, ?, ?, (SELECT id FROM rate_plans WHERE property_id = 1 LIMIT 1), 'RO', ?, ?, 2, ?, ?, 0, 0, ?, ?, ?)`
  ).run(bookingId, `ST-${opts.bookingNumber}`, roomId(db, opts.roomNumber), roomTypeId(db, opts.roomNumber), opts.checkIn, opts.checkOut, opts.nightlyRate, roomTotal, roomTotal, opts.stayStatus, opts.collectionMode || 'PROPERTY_COLLECTED').lastInsertRowid);
  db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)').run(stayId, guestId);
  return { guestId, bookingId, stayId };
}

test('explain: seed room 101 folio — 5,400 total, 2,000 pending, guest due 3,400, official due 5,400', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'اشرح فاتورة ضيف غرفة 101');
    assert.equal(r.intent, 'folio_explain');
    assert.equal(r.refused, false);
    assert.equal(r.rich.kind, 'folio');
    assert.equal(r.rich.section, 'explain');
    assert.equal(r.rich.bookingNumber, 'BK-2026-0001');
    assert.equal(r.rich.roomNumber, '101');
    assert.equal(r.rich.totalAmount, 5400);
    assert.equal(r.rich.approvedPaid, 0);
    assert.equal(r.rich.pendingAmount, 2000);
    assert.equal(r.rich.officialDue, 5400);
    assert.equal(r.rich.guestDue, 3400);
    assert.equal(r.rich.pendingCoveredDue, 2000);
    assert.equal(r.rich.roomTotal, 5400);
    assert.match(r.answer, /5,400\.00 EGP/);
    assert.match(r.answer, /3,400\.00 EGP/);
    assert.match(r.answer, /2,000\.00 EGP/);
    assert.match(r.answer, /بانتظار الاعتماد/);
    // The charge line + the pending payment row come from the card's own rows.
    assert.equal(r.rich.chargeRows.length, 1);
    assert.match(r.rich.chargeRows[0].label, /إقامة غرفة 101/);
    assert.equal(r.rich.chargeRows[0].amount, 5400);
    assert.equal(r.rich.payments.length, 1);
    assert.equal(r.rich.payments[0].methodLabel, 'نقدي');
    assert.equal(r.rich.payments[0].status, 'PENDING_APPROVAL');
    assert.equal(r.rich.payments[0].amount, 2000);
    assert.equal(r.rich.ownOnly, false);
  } finally {
    await close();
  }
});

test('explain: room 201 (5,200, no payments); room 202 seed stay defaults to CHANNEL_COLLECTED so its planned 7,800 is the channel\'s, not the guest\'s', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r201 = await ask(api, mgr, 'اشرح فاتورة ضيف غرفة 201');
    assert.equal(r201.intent, 'folio_explain');
    assert.equal(r201.rich.totalAmount, 5200);
    assert.equal(r201.rich.guestDue, 5200);
    assert.equal(r201.rich.payments.length, 0);
    assert.match(r201.answer, /لا توجد دفعات مسجلة/);
    // Seed stay2 (BK-2026-0002) has no explicit collection_mode, and
    // the stays column defaults to CHANNEL_COLLECTED (migration 028) —
    // so the card's own summary reports total 0 for the guest and the
    // folio must match the card exactly, not the 7,800 plan.
    const r202 = await ask(api, mgr, 'فاتورة ضيف غرفة 202');
    assert.equal(r202.intent, 'folio_explain');
    assert.equal(r202.rich.isChannelCollected, true);
    assert.equal(r202.rich.totalAmount, 0);
    assert.equal(r202.rich.guestDue, 0);
    assert.match(r202.answer, /القناة/);

    // A PROPERTY_COLLECTED CONFIRMED stay DOES show its planned total:
    // room 203 DLX 2,600 × 3 nights = 7,800, no charges posted yet.
    const db = getDb();
    const today = todayISO();
    const planned = plantBooking(db, {
      guestName: 'Planned Guest', guestNameAr: 'ضيف مخطط', guestCode: 'GST-PLN',
      roomNumber: '203', bookingNumber: 'BK-2026-0095', status: 'CONFIRMED', stayStatus: 'CONFIRMED',
      checkIn: today, checkOut: addDays(today, 3), nightlyRate: 2600, createdBy: 'reception',
      collectionMode: 'PROPERTY_COLLECTED'
    });
    void planned;
    const r203 = await ask(api, mgr, 'فاتورة ضيف غرفة 203');
    assert.equal(r203.intent, 'folio_explain');
    assert.equal(r203.rich.isChannelCollected, false);
    assert.equal(r203.rich.totalAmount, 7800);
    assert.equal(r203.rich.guestDue, 7800);
    assert.equal(r203.rich.chargeRows.length, 0);
    assert.match(r203.answer, /7,800\.00 EGP/);
  } finally {
    await close();
  }
});

test('explain: by guest name and by BK number resolve the same folio', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const byName = await ask(api, mgr, 'اشرح فاتورة خالد منصور السيد');
    assert.equal(byName.intent, 'folio_explain');
    assert.equal(byName.rich.bookingNumber, 'BK-2026-0001');
    assert.equal(byName.rich.guestDue, 3400);
    const byBk = await ask(api, mgr, 'اشرح فاتورة BK-2026-0001');
    assert.equal(byBk.intent, 'folio_explain');
    assert.equal(byBk.rich.bookingNumber, 'BK-2026-0001');
    assert.equal(byBk.rich.guestDue, 3400);
  } finally {
    await close();
  }
});

test('explain: planted buffet charge + approved payment change the totals exactly', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const db = getDb();
    const bk = bookingByNumber(db, 'BK-2026-0001');
    const stay = stayOfBooking(db, bk);
    const guest = guestByCode(db, 'GST-1001');
    plantCharge(db, bk, stay, guest, 'BUFFET', 'بوفيه — طلب إفطار', 600);
    plantPayment(db, bk, stay, guest, { amount: 1000, status: 'APPROVED' });
    const r = await ask(api, mgr, 'اشرح فاتورة ضيف غرفة 101');
    assert.equal(r.intent, 'folio_explain');
    // Total 5,400 + 600 = 6,000; approved 1,000; pending 2,000;
    // official 6,000 − 1,000 = 5,000; guest due 6,000 − 1,000 − 2,000 = 3,000.
    assert.equal(r.rich.totalAmount, 6000);
    assert.equal(r.rich.servicesTotal, 600);
    assert.equal(r.rich.approvedPaid, 1000);
    assert.equal(r.rich.pendingAmount, 2000);
    assert.equal(r.rich.officialDue, 5000);
    assert.equal(r.rich.guestDue, 3000);
    assert.equal(r.rich.chargeRows.length, 2);
    assert.match(r.answer, /6,000\.00 EGP/);
    assert.match(r.answer, /3,000\.00 EGP/);
    assert.match(r.answer, /بوفيه/);
  } finally {
    await close();
  }
});

test('explain: guest credit top-up shows separately, never as revenue; pending top-up cannot be spent', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const db = getDb();
    const guest = guestByCode(db, 'GST-1001');
    plantCredit(db, guest, null, { type: 'TOP_UP', amount: 500, status: 'APPROVED' });
    plantCredit(db, guest, null, { type: 'TOP_UP', amount: 300, status: 'PENDING_APPROVAL' });
    const r = await ask(api, mgr, 'اشرح فاتورة ضيف غرفة 101');
    assert.equal(r.intent, 'folio_explain');
    assert.equal(r.rich.creditBalance, 500);
    assert.equal(r.rich.pendingTopUp, 300);
    // The credit does NOT shrink the folio due.
    assert.equal(r.rich.guestDue, 3400);
    assert.match(r.answer, /رصيد دائن له/);
    assert.match(r.answer, /500\.00 EGP/);
    assert.match(r.answer, /معلّق بانتظار الاعتماد 300\.00 EGP/);
  } finally {
    await close();
  }
});

test('why-due: room 101 explains 3,400 line by line; paid-in-full room says so', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'ليه ضيف غرفة 101 عليه كذا؟');
    assert.equal(r.intent, 'folio_why_due');
    assert.equal(r.rich.section, 'why_due');
    assert.equal(r.rich.guestDue, 3400);
    assert.match(r.answer, /عليه 3,400\.00 EGP/);
    assert.match(r.answer, /5,400\.00 EGP/);
    assert.match(r.answer, /2,000\.00 EGP/);
    assert.match(r.answer, /بانتظار الاعتماد/);

    // Pay room 201 in full, then the why-due answer says «مدفوع بالكامل».
    const db = getDb();
    const bk = bookingByNumber(db, 'BK-2026-0003');
    const stay = stayOfBooking(db, bk);
    const guest = guestByCode(db, 'GST-1003');
    plantPayment(db, bk, stay, guest, { amount: 5200, status: 'APPROVED' });
    const r2 = await ask(api, mgr, 'ليه ضيف غرفة 201 عليه كذا؟');
    assert.equal(r2.intent, 'folio_why_due');
    assert.equal(r2.rich.guestDue, 0);
    assert.match(r2.answer, /مدفوع بالكامل/);
  } finally {
    await close();
  }
});

test('upgrade: room 101 gets one better room per type (DLX 2,600 + SUITE 4,800), free for the guest', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r = await ask(api, mgr, 'اقترح ترقية مجانية لضيف غرفة 101');
    assert.equal(r.intent, 'folio_upgrade');
    assert.equal(r.refused, false);
    assert.equal(r.rich.section, 'upgrade');
    assert.equal(r.rich.currentRoom.roomNumber, '101');
    assert.equal(r.rich.currentRoom.nightlyRate, 1800);
    // Stay is yesterday → +3 days = 4 nights.
    assert.equal(r.rich.nights, 4);
    // One candidate per better type: DLX 2,600 (diff 800/night → 3,200)
    // and SUITE 4,800 (diff 3,000/night → 12,000). No suite components,
    // no cleaning room (204), no maintenance room (302).
    assert.equal(r.rich.candidates.length, 2);
    const dlx = r.rich.candidates.find((c: any) => c.typeNameAr.includes('ديلوكس'));
    const suite = r.rich.candidates.find((c: any) => c.typeNameAr.includes('جناح') || c.typeNameAr.includes('سويت'));
    assert.ok(dlx, 'a DLX candidate must exist');
    assert.ok(suite, 'a SUITE candidate must exist');
    assert.equal(dlx.nightlyRate, 2600);
    assert.equal(dlx.diffPerNight, 800);
    assert.equal(dlx.diffTotal, 3200);
    assert.equal(suite.nightlyRate, 4800);
    assert.equal(suite.diffPerNight, 3000);
    assert.equal(suite.diffTotal, 12000);
    assert.equal(r.rich.candidates.some((c: any) => ['204', '302', '401', '402', '403'].includes(c.roomNumber)), false);
    assert.match(r.answer, /مجانية للضيف/);
    assert.match(r.answer, /3,200\.00 EGP/);
    assert.match(r.answer, /12,000\.00 EGP/);
  } finally {
    await close();
  }
});

test('upgrade: top-type room has nothing better; checked-out guest has no current stay', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const db = getDb();
    const today = todayISO();
    // Guest in SUITE room 303 — already the top type.
    const top = plantBooking(db, {
      guestName: 'Suite Guest', guestNameAr: 'ضيف الجناح', guestCode: 'GST-SUITE',
      roomNumber: '303', bookingNumber: 'BK-2026-0090', status: 'CHECKED_IN', stayStatus: 'CHECKED_IN',
      checkIn: today, checkOut: addDays(today, 2), nightlyRate: 4800, createdBy: 'reception'
    });
    plantCharge(db, top.bookingId, top.stayId, top.guestId, 'ROOM', 'إقامة غرفة 303 (ليلتان)', 9600);
    const rTop = await ask(api, mgr, 'اقترح ترقية مجانية لضيف غرفة 303');
    assert.equal(rTop.intent, 'folio_upgrade');
    assert.equal(rTop.rich.candidates.length, 0);
    assert.match(rTop.answer, /من أعلى الأنواع/);

    // Guest whose only booking is already checked out.
    const old = plantBooking(db, {
      guestName: 'Old Guest', guestNameAr: 'ضيف قديم', guestCode: 'GST-OLD',
      roomNumber: '102', bookingNumber: 'BK-2026-0091', status: 'CHECKED_OUT', stayStatus: 'CHECKED_OUT',
      checkIn: addDays(today, -5), checkOut: addDays(today, -3), nightlyRate: 1800, createdBy: 'reception'
    });
    plantCharge(db, old.bookingId, old.stayId, old.guestId, 'ROOM', 'إقامة غرفة 102 (ليلتان)', 3600);
    const rOld = await ask(api, mgr, 'اقترح ترقية مجانية لضيف قديم');
    assert.equal(rOld.intent, 'folio_upgrade');
    assert.equal(rOld.rich.candidates.length, 0);
    assert.match(rOld.answer, /لا توجد إقامة حالية/);
  } finally {
    await close();
  }
});

test('preferences: planted preferences + notes all appear; empty guest answers honestly', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const db = getDb();
    const guest = guestByCode(db, 'GST-1001');
    db.prepare(`UPDATE guests SET preferences_json = ? WHERE id = ?`).run(
      JSON.stringify({ 'الطابق': 'أرضي', 'الوسائد': 'ريش' }), guest
    );
    db.prepare(
      `INSERT INTO guest_notes (property_id, guest_id, note_type, title, details, status, created_by)
       VALUES (1, ?, 'PREFERENCE', 'غرفة هادئة', 'بعيد عن المصعد', 'OPEN', ?)`
    ).run(guest, userId(db, 'reception'));
    db.prepare(
      `INSERT INTO guest_notes (property_id, guest_id, note_type, title, details, status, created_by)
       VALUES (1, ?, 'REQUEST', 'توصيل فطار للغرفة', 'الساعة 8 صباحًا', 'OPEN', ?)`
    ).run(guest, userId(db, 'reception'));
    const r = await ask(api, mgr, 'إيه تفضيلات خالد منصور السيد؟');
    assert.equal(r.intent, 'folio_preferences');
    assert.equal(r.rich.section, 'preferences');
    const labels = r.rich.preferences.map((p: any) => `${p.label}:${p.value}`);
    assert.ok(labels.some((s: string) => s.includes('الطابق') && s.includes('أرضي')));
    assert.ok(labels.some((s: string) => s.includes('الوسائد') && s.includes('ريش')));
    assert.ok(labels.some((s: string) => s.includes('غرفة هادئة')));
    assert.ok(labels.some((s: string) => s.includes('توصيل فطار للغرفة')));
    assert.match(r.answer, /غرفة هادئة/);
    assert.match(r.answer, /توصيل فطار للغرفة/);

    const r2 = await ask(api, mgr, 'إيه تفضيلات إيلينا روستوفا؟');
    assert.equal(r2.intent, 'folio_preferences');
    assert.equal(r2.rich.preferences.length, 0);
    assert.match(r2.answer, /لا تفضيلات مسجلة/);
  } finally {
    await close();
  }
});

test('blacklist: warning comes first in the folio answer, rich flag set', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const db = getDb();
    const today = todayISO();
    const bad = plantBooking(db, {
      guestName: 'Bad Guest', guestNameAr: 'ضيف محظور', guestCode: 'GST-BAD',
      roomNumber: '102', bookingNumber: 'BK-2026-0092', status: 'CHECKED_IN', stayStatus: 'CHECKED_IN',
      checkIn: today, checkOut: addDays(today, 2), nightlyRate: 1800, createdBy: 'reception', blacklisted: true
    });
    plantCharge(db, bad.bookingId, bad.stayId, bad.guestId, 'ROOM', 'إقامة غرفة 102 (ليلتان)', 3600);
    const r = await ask(api, mgr, 'اشرح فاتورة ضيف غرفة 102');
    assert.equal(r.intent, 'folio_explain');
    assert.equal(r.rich.isBlacklisted, true);
    assert.ok(r.answer.startsWith('⚠ تحذير: هذا الضيف في القائمة السوداء'));
    assert.equal(r.rich.totalAmount, 3600);
  } finally {
    await close();
  }
});

test('permissions: reception sees her own bookings only; housekeeping and accountant refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr, rec, acc, hk } = await loginAll(api);
    // Reception created the seed bookings — room 101 is hers.
    const rOwn = await ask(api, rec, 'اشرح فاتورة ضيف غرفة 101');
    assert.equal(rOwn.intent, 'folio_explain');
    assert.equal(rOwn.refused, false);
    assert.equal(rOwn.rich.ownOnly, true);
    assert.equal(rOwn.rich.guestDue, 3400);
    assert.match(rOwn.answer, /حجوزاتك فقط/);

    // A manager-created booking is «not found» for reception — no name, no figures.
    const db = getDb();
    const today = todayISO();
    const other = plantBooking(db, {
      guestName: 'Manager Guest', guestNameAr: 'ضيف المدير', guestCode: 'GST-MGR',
      roomNumber: '102', bookingNumber: 'BK-2026-0093', status: 'CHECKED_IN', stayStatus: 'CHECKED_IN',
      checkIn: today, checkOut: addDays(today, 2), nightlyRate: 1800, createdBy: 'manager'
    });
    plantCharge(db, other.bookingId, other.stayId, other.guestId, 'ROOM', 'إقامة غرفة 102 (ليلتان)', 3600);
    const rOther = await ask(api, rec, 'اشرح فاتورة ضيف غرفة 102');
    assert.equal(rOther.intent, 'folio_explain');
    assert.equal(rOther.refused, false);
    assert.equal(rOther.answer.includes('ضيف المدير'), false);
    assert.equal(rOther.answer.includes('3,600'), false);
    assert.match(rOther.answer, /لم أجد/);
    const rMgr = await ask(api, mgr, 'اشرح فاتورة ضيف غرفة 102');
    assert.equal(rMgr.rich.guestDue, 3600);

    // Housekeeping and accountant have no guests.view — refused, no numbers.
    const rHk = await ask(api, hk, 'اشرح فاتورة ضيف غرفة 101');
    assert.equal(rHk.refused, true);
    assert.equal(rHk.answer.includes('5,400'), false);
    assert.equal(rHk.answer.includes('خالد'), false);
    const rAcc = await ask(api, acc, 'اشرح فاتورة ضيف غرفة 101');
    assert.equal(rAcc.refused, true);
    assert.equal(rAcc.answer.includes('5,400'), false);
  } finally {
    await close();
  }
});

test('channel-collected: the guest owes no room money — the channel does', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const db = getDb();
    const today = todayISO();
    const ch = plantBooking(db, {
      guestName: 'Channel Guest', guestNameAr: 'ضيف بوكينج', guestCode: 'GST-CH',
      roomNumber: '102', bookingNumber: 'BK-2026-0094', status: 'CONFIRMED', stayStatus: 'CONFIRMED',
      checkIn: addDays(today, 1), checkOut: addDays(today, 3), nightlyRate: 1800,
      createdBy: 'reception', collectionMode: 'CHANNEL_COLLECTED', sourceCode: 'BOOKING_COM'
    });
    void ch;
    const r = await ask(api, mgr, 'اشرح فاتورة ضيف غرفة 102');
    assert.equal(r.intent, 'folio_explain');
    assert.equal(r.rich.isChannelCollected, true);
    // Planned room money is the channel's, never the guest's.
    assert.equal(r.rich.totalAmount, 0);
    assert.equal(r.rich.guestDue, 0);
    assert.match(r.answer, /القناة/);
    assert.match(r.answer, /لا يدفع الإقامة/);
  } finally {
    await close();
  }
});

test('routing guards: old intents keep their answers; folio questions do not swallow them', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    assert.equal((await ask(api, mgr, 'حجز أحمد عليه كام')).intent, 'booking_balance');
    assert.equal((await ask(api, mgr, 'الضيف ده جه كام مرة؟')).intent, 'guest_crm');
    assert.equal((await ask(api, mgr, 'إيه السعر المناسب لغرفة 101 الليلة؟')).intent, 'price_suggest');
    assert.equal((await ask(api, mgr, 'مين عليه فلوس؟')).intent, 'collections');
    assert.equal((await ask(api, mgr, 'كم إيراد اليوم ومصروف اليوم؟')).intent, 'revenue_today');
    assert.equal((await ask(api, mgr, 'إيرادات الشهر ده كام؟ ومصروفاته؟')).intent, 'money_pnl_detail');
    assert.equal((await ask(api, mgr, 'ليه ضيف غرفة 101 عليه كذا؟')).intent, 'folio_why_due');
    assert.equal((await ask(api, mgr, 'اقترح ترقية مجانية لضيف غرفة 101')).intent, 'folio_upgrade');
    assert.equal((await ask(api, mgr, 'إيه تفضيلات خالد منصور السيد؟')).intent, 'folio_preferences');
  } finally {
    await close();
  }
});

test('not-found: unknown room and unknown guest answer honestly; no salary figures ever appear', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const { mgr } = await loginAll(api);
    const r1 = await ask(api, mgr, 'اشرح فاتورة ضيف غرفة 999');
    assert.equal(r1.intent, 'folio_explain');
    assert.match(r1.answer, /لم أجد/);
    const r2 = await ask(api, mgr, 'اشرح فاتورة ضيف لا أحد');
    assert.equal(r2.intent, 'folio_explain');
    assert.match(r2.answer, /لم أجد/);
    const r3 = await ask(api, mgr, 'اشرح فاتورة ضيف غرفة 101');
    for (const s of ['9,500', '7,800', '8,500', '7,500']) {
      assert.equal(r3.answer.includes(s), false, `salary figure ${s} must never appear`);
    }
    assert.equal(JSON.stringify(r3.rich).includes('9500'), false);
  } finally {
    await close();
  }
});
