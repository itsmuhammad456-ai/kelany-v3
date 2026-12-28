import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { answerQuestion, detectIntent } from '../server/services/assistantService.ts';
import type { AuthUser } from '../server/middleware/auth.ts';
import { resolveBriefingDate } from '../server/services/briefingAssistantService.ts';
import { getDayAvailability } from '../server/services/availabilityAssistantService.ts';
import { computeCollections, todayInPropertyTimezone } from '../server/services/collectionService.ts';
import { getBookingFinancialSummary } from '../server/services/reservationService.ts';
import { addDaysISO } from '../server/utils/crypto.ts';

/**
 * AI Daily Briefing acceptance tests (read-only).
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 *
 * Every briefing number is checked against the DIRECT source that
 * owns it — the frontdesk board's stays query, getDayAvailability
 * (the wizard/calendar availability), computeCollections (the daily
 * collection reminders), the approval centre's own query, and the
 * rooms' hk_status — never against a hard-coded figure, except the
 * fresh-seed inventory the seed itself documents (15 rooms, 302 in
 * MAINTENANCE, 103 + 302 dirty).
 *
 * Scenario dates are in June/July 2027 — far from the seed's sample
 * stays (around "today"), so the scenario inventory is fully known.
 * Guest names in seeds are synthetic (the seed's own guests).
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-brief-${Date.now()}-${bootN}.db`);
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

async function endpointAvailability(api: ReturnType<typeof makeApi>, token: string, checkIn: string, checkOut: string) {
  const res = await api(
    `/api/reservations/availability?checkInDate=${checkIn}&checkOutDate=${checkOut}`,
    { token }
  );
  assert.equal(res.status, 200, `availability endpoint should succeed: ${res.text}`);
  return res.json!;
}

/** Insert a booking+stay directly (deterministic seeding). */
let seedN = 0;
async function seedStay(opts: {
  roomNumber: string;
  checkIn: string;
  checkOut: string;
  status?: string;
  paymentSchedule?: string;
  totalRoomAmount?: number;
  nightlyRate?: number;
}): Promise<number> {
  seedN += 1;
  const db = getDb();
  const room = await db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id = 1 AND room_number = ?').get(opts.roomNumber) as {
    id: number;
    room_type_id: number;
  };
  assert.ok(room, `seed room ${opts.roomNumber} must exist`);
  const guest = await db.prepare('SELECT id FROM guests WHERE property_id = 1 ORDER BY id LIMIT 1').get() as { id: number };
  const total = opts.totalRoomAmount ?? 2000;
  const nightly = opts.nightlyRate ?? 1000;
  const bk = Number(
    (await db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, payment_schedule, collection_mode, created_by)
       VALUES (1, ?, ?, 'CONFIRMED', 'EGP', ?, 'PROPERTY_COLLECTED', 1)`
    ).run(`BK-BR-${seedN}`, guest.id, opts.paymentSchedule ?? 'FULL')).lastInsertRowid
  );
  await db.prepare(
    `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date,
                        adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount,
                        status, collection_mode, half_day_before, half_day_after)
     VALUES (1, ?, ?, ?, ?, ?, ?, 2, ?, ?, 0, 0, ?, ?, 'PROPERTY_COLLECTED', 0, 0)`
  ).run(bk, `ST-BR-${seedN}`, room.id, room.room_type_id, opts.checkIn, opts.checkOut, nightly, total, total, opts.status ?? 'CONFIRMED');
  const stayId = Number((await db.prepare(`SELECT id FROM stays WHERE booking_id = ?`).get(bk) as { id: number }).id);
  // Real booking creation posts the ROOM folio charge at check-in; a
  // CONFIRMED stay's total is the planned (unposted) amount instead.
  // Without the posted charge a CHECKED_IN stay's financial summary is
  // 0 — and the collection reminders (which read guestDue) see nothing.
  if ((opts.status ?? 'CONFIRMED') !== 'CONFIRMED') {
    await db.prepare(
      `INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
                                  description, quantity, unit_price, tax_amount, total_amount, charge_date, created_by)
       VALUES (1, ?, ?, ?, 'ROOM', 'RESERVATIONS', ?, ?, 1, ?, 0, ?, ?, 1)`
    ).run(bk, stayId, guest.id, String(stayId), `إقامة غرفة ${opts.roomNumber}`, total, total, opts.checkIn);
  }
  return bk;
}

/** Insert a PENDING_APPROVAL request directly. */
async function seedApproval(opts: {
  requestedBy: string;
  operationType: string;
  amount: number;
  requestedAt: string;
  bookingId?: number | null;
}): Promise<void> {
  seedN += 1;
  const db = getDb();
  const user = await db.prepare('SELECT id FROM users WHERE property_id = 1 AND username = ?').get(opts.requestedBy) as { id: number };
  assert.ok(user, `seed user ${opts.requestedBy} must exist`);
  await db.prepare(
    `INSERT INTO approval_requests (property_id, request_number, operation_type, entity_type, entity_id, booking_id,
                                    amount, currency, reason, payload_json, status, requested_by, requested_at)
     VALUES (1, ?, ?, 'EXPENSE', '1', ?, ?, 'EGP', 'اختبار تقرير صباحي', '{}', 'PENDING_APPROVAL', ?, ?)`
  ).run(`APR-BR-${seedN}`, opts.operationType, opts.bookingId ?? null, opts.amount, user.id, opts.requestedAt);
}

/** Direct-source helpers (the pages' own queries, in miniature). */
async function countStays(date: string, col: 'check_in_date' | 'check_out_date', status: string): Promise<number> {
  const db = getDb();
  return Number(
    (await db.prepare(`SELECT COUNT(*) AS cnt FROM stays WHERE property_id = 1 AND ${col} = ? AND status = ?`).get(date, status) as { cnt: number }).cnt
  );
}

async function dirtyRooms(): Promise<string[]> {
  const db = getDb();
  return (await db.prepare(`SELECT room_number FROM rooms WHERE property_id = 1 AND is_active = 1 AND hk_status = 'DIRTY' ORDER BY room_number`).all() as Array<{ room_number: string }>).map(
    (r) => String(r.room_number)
  );
}

async function pendingApprovalRows() {
  const db = getDb();
  return await db.prepare(
    `SELECT ar.*, u1.full_name AS requester_name, bk.booking_number
     FROM approval_requests ar JOIN users u1 ON u1.id = ar.requested_by
     LEFT JOIN bookings bk ON bk.id = ar.booking_id
     WHERE ar.property_id = 1 AND ar.status = 'PENDING_APPROVAL'
     ORDER BY ar.requested_at ASC`
  ).all() as Array<Record<string, any>>;
}

/** The 2027-06-20 scenario: arrivals, departures, collections, approvals, dirty rooms. */
async function seedScenario(date: string): Promise<void> {
  const db = getDb();
  // Arrivals: 101 CONFIRMED (to arrive), 102 CHECKED_IN (arrived).
  await seedStay({ roomNumber: '101', checkIn: date, checkOut: '2027-06-22', status: 'CONFIRMED' });
  await seedStay({ roomNumber: '102', checkIn: date, checkOut: '2027-06-22', status: 'CHECKED_IN' });
  // Departures: 201 CHECKED_IN (to leave), 202 CHECKED_OUT (left).
  await seedStay({ roomNumber: '201', checkIn: '2027-06-18', checkOut: date, status: 'CHECKED_IN' });
  await seedStay({ roomNumber: '202', checkIn: '2027-06-18', checkOut: date, status: 'CHECKED_OUT' });
  // Collections: PER_DAY in 103 (06-19 -> 06-21, 2,000): 1,000 overdue
  // (due 06-19) + 1,000 due today. DEPOSIT_BALANCE in 104, checkout
  // today, balance 1,500 due today.
  await seedStay({ roomNumber: '103', checkIn: '2027-06-19', checkOut: '2027-06-21', status: 'CHECKED_IN', paymentSchedule: 'PER_DAY', totalRoomAmount: 2000, nightlyRate: 1000 });
  await seedStay({ roomNumber: '104', checkIn: '2027-06-18', checkOut: date, status: 'CHECKED_IN', paymentSchedule: 'DEPOSIT_BALANCE', totalRoomAmount: 1500, nightlyRate: 750 });
  // Approvals: one by the manager (2 days old), one by reception (1 day old).
  await seedApproval({ requestedBy: 'manager', operationType: 'EXPENSE', amount: 500, requestedAt: '2027-06-18 10:00:00' });
  await seedApproval({ requestedBy: 'reception', operationType: 'PAYMENT_RECEIPT', amount: 300, requestedAt: '2027-06-19 09:00:00' });
  // Dirty rooms: the seed already has 103 + 302 dirty; add 104.
  await db.prepare(`UPDATE rooms SET hk_status = 'DIRTY' WHERE property_id = 1 AND room_number = '104'`).run();
}

/* ------------------------- date resolution (unit) ------------------------- */

test('resolveBriefingDate: today / tomorrow / yesterday / specific date', () => {
  const today = '2026-12-08';
  assert.equal(resolveBriefingDate('إيه أخبار النهاردة؟', today).iso, '2026-12-08');
  assert.equal(resolveBriefingDate('إيه أخبار النهاردة؟', today).kind, 'today');
  assert.equal(resolveBriefingDate('اخبار بكره', today).iso, '2026-12-09');
  assert.equal(resolveBriefingDate('اخبار بكره', today).kind, 'tomorrow');
  assert.equal(resolveBriefingDate('اخبار امبارح', today).iso, '2026-12-07');
  assert.equal(resolveBriefingDate('اخبار امس', today).iso, '2026-12-07');
  assert.equal(resolveBriefingDate('اخبار امبارح', today).kind, 'yesterday');
  assert.equal(resolveBriefingDate('اخبار اول امس', today).iso, '2026-12-06');
  assert.equal(resolveBriefingDate('إيه أخبار 20 يونيو 2027؟', today).iso, '2027-06-20');
  assert.equal(resolveBriefingDate('إيه أخبار 20 يونيو 2027؟', today).kind, 'date');
  // A specific past date is valid for a briefing (the data exists).
  assert.equal(resolveBriefingDate('إيه أخبار 1 ديسمبر 2026؟', today).iso, '2026-12-01');
  // No date -> today.
  assert.equal(resolveBriefingDate('إيه أخبار النهاردة', today).iso, today);
  // «يوم 20» rolls to next month when passed — same parsing as availability.
  const rolled = resolveBriefingDate('اخبار يوم 20', '2026-12-25');
  assert.equal(rolled.iso, '2027-01-20');
  assert.equal(rolled.note, 'next-month');
});

/* ------------------------- intent detection (unit) ------------------------- */

test('detectIntent: briefing vs greeting vs morning_summary vs availability', () => {
  assert.equal(detectIntent('إيه أخبار النهاردة؟').intent, 'briefing');
  assert.equal(detectIntent('تقرير اليوم').intent, 'briefing');
  assert.equal(detectIntent('اخبار بكره').intent, 'briefing');
  assert.equal(detectIntent('اخبار امبارح').intent, 'briefing');
  assert.equal(detectIntent('إيه أخبار 20 يونيو 2027؟').intent, 'briefing');
  // Bare «ايه الاخبار؟» is still a greeting — no date word.
  assert.equal(detectIntent('ايه الاخبار؟').intent, 'greeting');
  // «ملخص» still goes to the old morning summary.
  assert.equal(detectIntent('ملخص الصباح').intent, 'morning_summary');
  assert.equal(detectIntent('صباح الخير').intent, 'morning_summary');
  // Availability questions are not briefings.
  assert.equal(detectIntent('هل متاح يوم 20؟').intent, 'availability');
  assert.equal(detectIntent('جروب 50 فرد يوم 20 متاح؟').intent, 'group_availability');
  // Plain arrivals stay arrivals.
  assert.equal(detectIntent('مين واصل النهاردة؟').intent, 'arrivals');
});

/* ------------------------- seeded scenario: 2027-06-20 ------------------------- */

test('briefing 2027-06-20 as reception: every section matches its source', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const date = '2027-06-20';
    await seedScenario(date);
    const db = getDb();

    const res = await ask(api, rec, 'إيه أخبار 20 يونيو 2027؟');
    assert.equal(res.intent, 'briefing');
    assert.equal(res.refused, false);
    const rich = res.rich;
    assert.ok(rich, 'briefing answer must carry a rich payload');
    assert.equal(rich.kind, 'briefing');
    assert.equal(rich.date, date);
    assert.equal(rich.dateKind, 'date');
    assert.equal(rich.baseCurrency, 'EGP');

    // Arrivals / departures: the board's own stays counts.
    assert.equal(rich.arrivals.count, await countStays(date, 'check_in_date', 'CONFIRMED'));
    assert.equal(rich.arrivals.count, 1, 'one CONFIRMED arrival on 06-20 (room 101)');
    assert.equal(rich.arrivals.done, await countStays(date, 'check_in_date', 'CHECKED_IN'));
    assert.equal(rich.arrivals.done, 1, 'one arrival already done (room 102)');
    assert.equal(rich.arrivals.items[0].roomNumber, '101');
    assert.equal(rich.departures.count, await countStays(date, 'check_out_date', 'CHECKED_IN'));
    assert.equal(rich.departures.count, 2, 'two CHECKED_IN departures on 06-20: 201 and 104 (its DEPOSIT_BALANCE stay checks out today)');
    assert.equal(rich.departures.done, await countStays(date, 'check_out_date', 'CHECKED_OUT'));
    assert.equal(rich.departures.done, 1, 'one departure already done (room 202)');
    assert.deepEqual(
      (rich.departures.items as Array<Record<string, any>>).map((i) => String(i.roomNumber)),
      ['104', '201']
    );
    // Balances come from the booking card's own financial summary.
    for (const item of [...rich.arrivals.items, ...rich.departures.items]) {
      const bk = await db.prepare('SELECT id FROM bookings WHERE booking_number = ?').get(item.bookingNumber) as { id: number };
      const fin = await getBookingFinancialSummary(db, bk.id);
      assert.equal(item.guestDue, Math.max(0, Math.round(fin.guestDue * 100) / 100));
      assert.equal(item.currency, 'EGP');
    }

    // Occupancy: the availability logic itself, cross-checked with the
    // wizard endpoint. Booked that night: 101, 102, 103 (104 and 201
    // check out on the 20th, so the night is free for them).
    const day = await getDayAvailability(db, 1, date, '2027-06-21');
    assert.equal(rich.occupancy.totalRooms, 15);
    assert.equal(rich.occupancy.freeRooms, day.freeCount);
    assert.equal(rich.occupancy.freeRooms, 11);
    assert.equal(rich.occupancy.maintenanceRooms, 1, '302 is MAINTENANCE');
    assert.equal(rich.occupancy.occupiedRooms, 3);
    assert.equal(rich.occupancy.occupancyPct, 20);
    const ep = await endpointAvailability(api, rec, date, '2027-06-21');
    assert.equal(rich.occupancy.freeRooms, (ep.rooms as Array<unknown>).length, 'free rooms must match the endpoint');
    for (const t of rich.occupancy.freeByType as Array<Record<string, any>>) {
      const n = (ep.rooms as Array<Record<string, any>>).filter((r) => String(r.room_type_name_ar) === String(t.typeName)).length;
      assert.equal(Number(t.count), n, `type ${t.typeName} must match the endpoint`);
    }

    // Collections: the daily reminders, for this date.
    const coll = await computeCollections(db, 1, date);
    assert.equal(rich.collections.expectedToday, coll.monitor.expectedToday);
    assert.equal(rich.collections.expectedToday, 2500, '1,000 PER_DAY due today + 1,500 DEPOSIT_BALANCE due on checkout');
    assert.equal(rich.collections.dueTodayCount, 2);
    assert.equal(rich.collections.overdueCount, coll.monitor.overdueCount);
    assert.equal(rich.collections.overdueCount, 1, 'the PER_DAY night due 06-19 is overdue');
    assert.equal(rich.collections.overdueTotal, 1000);
    assert.equal(rich.collections.collectedToday, 0);
    assert.equal(rich.collections.remaining, 3500, 'guest due on both in-scope bookings');
    assert.equal(rich.collections.rowsTotal, 2);
    const byRoom = new Map((rich.collections.rows as Array<Record<string, any>>).map((r) => [String(r.roomNumber), r]));
    assert.equal(Number(byRoom.get('103')!.dueToday), 1000);
    assert.equal(Number(byRoom.get('103')!.overdue), 1000);
    assert.equal(Number(byRoom.get('103')!.totalDue), 2000);
    assert.equal(Number(byRoom.get('104')!.dueToday), 1500);
    assert.equal(Number(byRoom.get('104')!.overdue), 0);
    // Headline and detail can never disagree: the rows add up to the
    // monitor's expected + overdue.
    const rowDueSum = (rich.collections.rows as Array<Record<string, any>>).reduce((s, r) => s + Number(r.dueToday), 0);
    const rowOverSum = (rich.collections.rows as Array<Record<string, any>>).reduce((s, r) => s + Number(r.overdue), 0);
    assert.equal(rowDueSum, rich.collections.expectedToday);
    assert.equal(rowOverSum, rich.collections.overdueTotal);

    // Approvals as reception: own requests only (no approvals.view).
    // The seed already has one pending request of their own
    // (APR-2026-0001, 2,000 EGP for BK-2026-0001) plus the one seeded
    // here (300) — approvals are current, not date-scoped.
    assert.equal(rich.approvals.ownOnly, true);
    const recId = (await db.prepare(`SELECT id FROM users WHERE property_id = 1 AND username = 'reception'`).get() as { id: number }).id;
    const ownRows = (await pendingApprovalRows()).filter((r) => Number(r.requested_by) === recId);
    assert.equal(rich.approvals.count, ownRows.length);
    assert.equal(rich.approvals.count, 2);
    const ownAmounts = (rich.approvals.items as Array<Record<string, any>>).map((i) => Number(i.amount)).sort((a, b) => a - b);
    assert.deepEqual(ownAmounts, [300, 2000]);
    // Oldest first: the seed request (from the seed day) precedes the 300 one.
    assert.equal(rich.approvals.items[0].amount, 2000);
    assert.equal(rich.approvals.items[0].requestNumber, 'APR-2026-0001');
    assert.equal(rich.approvals.items[1].amount, 300);
    assert.equal(rich.approvals.items[1].ageDays, 1, 'requested 2027-06-19, briefing date 2027-06-20');

    // Dirty rooms: the rooms' own hk_status (seed 103 + 302, plus 104 set here).
    assert.deepEqual(rich.housekeeping.dirtyRooms, await dirtyRooms());
    assert.deepEqual(rich.housekeeping.dirtyRooms, ['103', '104', '302']);
    assert.equal(rich.housekeeping.dirtyCount, 3);
    assert.equal(rich.housekeeping.cleaningCount, 1, '204 is CLEANING');

    // The text answer carries every section with its numbers.
    assert.match(String(res.answer), /تقرير يوم/);
    assert.match(String(res.answer), /الوصول \(1 — تم 1\)/);
    assert.match(String(res.answer), /المغادرة \(2 — تم 1\)/);
    assert.match(String(res.answer), /إشغال .*20%/);
    assert.match(String(res.answer), /التحصيلات المتوقعة 2,500\.00 EGP/);
    assert.match(String(res.answer), /الموافقات المعلقة \(2 باسمك فقط\)/);
    assert.match(String(res.answer), /الغرف المتسخة حاليًا \(3\)/);
  } finally {
    await close();
  }
});

test('briefing 2027-06-20 as manager: all pending approvals with details', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const date = '2027-06-20';
    await seedScenario(date);
    const db = getDb();

    const res = await ask(api, mgr, 'إيه أخبار 20 يونيو 2027؟');
    assert.equal(res.intent, 'briefing');
    const rich = res.rich;
    assert.equal(rich.approvals.ownOnly, false);
    const direct = await pendingApprovalRows();
    assert.equal(rich.approvals.count, direct.length);
    assert.equal(rich.approvals.count, 3, 'seed APR-2026-0001 (2,000) + the two seeded here (500, 300)');
    // Oldest first, with ages relative to the briefing date.
    const amounts = (rich.approvals.items as Array<Record<string, any>>).map((i) => Number(i.amount));
    assert.deepEqual(amounts, [2000, 500, 300]);
    for (let i = 0; i < direct.length; i++) {
      assert.equal(rich.approvals.items[i].requestNumber, direct[i].request_number);
      assert.equal(Number(rich.approvals.items[i].amount), Number(direct[i].amount));
      const requestedDay = String(direct[i].requested_at).slice(0, 10);
      const expectedAge = Math.floor((Date.parse('2027-06-20') - Date.parse(requestedDay)) / 86400000);
      assert.equal(rich.approvals.items[i].ageDays, expectedAge, `age of ${direct[i].request_number}`);
    }
    assert.equal(rich.approvals.items[1].ageDays, 2, 'manager request from 2027-06-18');
    assert.equal(rich.approvals.items[2].ageDays, 1, 'reception request from 2027-06-19');
    // Manager sees every section.
    assert.ok(rich.arrivals && rich.departures && rich.occupancy && rich.collections && rich.housekeeping);
  } finally {
    await close();
  }
});

test('briefing as accountant: housekeeping hidden, approvals visible', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const acc = await loginAs(api, 'accountant');
    const date = '2027-06-20';
    await seedScenario(date);

    const res = await ask(api, acc, 'إيه أخبار 20 يونيو 2027؟');
    assert.equal(res.intent, 'briefing');
    assert.equal(res.refused, false);
    const rich = res.rich;
    assert.equal(rich.housekeeping, null, 'accountant has no housekeeping.view');
    assert.equal(rich.approvals.ownOnly, false, 'accountant has approvals.view');
    assert.equal(rich.approvals.count, (await pendingApprovalRows()).length);
    assert.equal(rich.approvals.count, 3, 'seed APR-2026-0001 + the two seeded here');
    // Role-scoped board: guest-name sections are front-desk only;
    // the accountant sees collections (money-side) + approvals.
    assert.equal(rich.arrivals, null);
    assert.equal(rich.departures, null);
    assert.ok(rich.collections);
    assert.ok(!String(res.answer).includes('الغرف المتسخة'), 'no dirty-rooms section for the accountant');
  } finally {
    await close();
  }
});

test('briefing refused for a user with no visible section', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const noPerm: AuthUser = {
      id: 9999,
      propertyId: 1,
      username: 'noperm',
      fullName: 'بلا صلاحيات',
      roleId: 99,
      roleCode: 'NONE',
      roleNameAr: 'بلا',
      roleNameEn: 'None',
      department: 'x',
      preferredLang: 'ar',
      permissions: []
    };
    const res = await answerQuestion(db, noPerm, 'إيه أخبار النهاردة؟');
    assert.equal(res.intent, 'briefing');
    assert.equal(res.refused, true);
  } finally {
    await close();
  }
});

/* ------------------------- relative dates: today / tomorrow / yesterday ------------------------- */

test('briefing today by default: sections match the seed around today', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const db = getDb();
    const today = await todayInPropertyTimezone(db, 1);

    const res = await ask(api, rec, 'إيه أخبار النهاردة؟');
    assert.equal(res.intent, 'briefing');
    assert.equal(res.rich.date, today);
    assert.equal(res.rich.dateKind, 'today');
    // Seed around today: 1 arrival (202 CONFIRMED), 1 departure (201
    // CHECKED_IN) — verified against the stays table, not hard-coded.
    assert.equal(res.rich.arrivals.count, await countStays(today, 'check_in_date', 'CONFIRMED'));
    assert.equal(res.rich.departures.count, await countStays(today, 'check_out_date', 'CHECKED_IN'));
    const coll = await computeCollections(db, 1, today);
    assert.equal(res.rich.collections.expectedToday, coll.monitor.expectedToday);
    assert.equal(res.rich.collections.remaining, coll.monitor.remaining);
    assert.deepEqual(res.rich.housekeeping.dirtyRooms, await dirtyRooms());
    assert.match(String(res.answer), /تقرير النهاردة/);
  } finally {
    await close();
  }
});

test('briefing tomorrow: date resolves, sections match direct queries', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const db = getDb();
    const today = await todayInPropertyTimezone(db, 1);
    const tomorrow = addDaysISO(today, 1);
    // One arrival tomorrow (room 105 does not exist — use 203).
    await seedStay({ roomNumber: '203', checkIn: tomorrow, checkOut: addDaysISO(today, 3), status: 'CONFIRMED' });

    const res = await ask(api, rec, 'اخبار بكره');
    assert.equal(res.intent, 'briefing');
    assert.equal(res.rich.date, tomorrow);
    assert.equal(res.rich.dateKind, 'tomorrow');
    assert.equal(res.rich.arrivals.count, await countStays(tomorrow, 'check_in_date', 'CONFIRMED'));
    assert.equal(res.rich.arrivals.count, 1);
    assert.equal(res.rich.departures.count, await countStays(tomorrow, 'check_out_date', 'CHECKED_IN'));
    const coll = await computeCollections(db, 1, tomorrow);
    assert.equal(res.rich.collections.expectedToday, coll.monitor.expectedToday);
    assert.match(String(res.answer), /تقرير بكرة/);
  } finally {
    await close();
  }
});

test('briefing yesterday: date resolves, arrivals done match the seed', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const db = getDb();
    const today = await todayInPropertyTimezone(db, 1);
    const yesterday = addDaysISO(today, -1);

    const res = await ask(api, rec, 'اخبار امبارح');
    assert.equal(res.intent, 'briefing');
    assert.equal(res.rich.date, yesterday);
    assert.equal(res.rich.dateKind, 'yesterday');
    // Seed: bk1 checked in yesterday (room 101) — verified directly.
    assert.equal(res.rich.arrivals.done, await countStays(yesterday, 'check_in_date', 'CHECKED_IN'));
    assert.equal(res.rich.arrivals.count, await countStays(yesterday, 'check_in_date', 'CONFIRMED'));
    assert.equal(res.rich.departures.count, await countStays(yesterday, 'check_out_date', 'CHECKED_IN'));
    assert.match(String(res.answer), /تقرير امبارح/);
  } finally {
    await close();
  }
});

test('briefing on an empty far date: calm zeros, nothing refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const res = await ask(api, rec, 'إيه أخبار 15 يوليو 2027؟');
    assert.equal(res.intent, 'briefing');
    assert.equal(res.refused, false);
    const rich = res.rich;
    assert.equal(rich.date, '2027-07-15');
    assert.equal(rich.arrivals.count, 0);
    assert.equal(rich.departures.count, 0);
    assert.equal(rich.collections.expectedToday, 0);
    assert.equal(rich.collections.rowsTotal, 0);
    // Approvals are current, not date-scoped: the seed's own pending
    // request (APR-2026-0001, 2,000 EGP) is still waiting.
    assert.equal(rich.approvals.count, 1);
    assert.equal(rich.approvals.items[0].requestNumber, 'APR-2026-0001');
    assert.equal(rich.approvals.items[0].amount, 2000);
    // Housekeeping is current state, not date-scoped: the seed's dirty rooms.
    assert.deepEqual(rich.housekeeping.dirtyRooms, ['103', '302']);
    assert.match(String(res.answer), /لا يوجد وصول/);
    assert.match(String(res.answer), /لا توجد مغادرة/);
    assert.match(String(res.answer), /لا توجد تحصيلات مستحقة/);
    assert.match(String(res.answer), /الموافقات المعلقة \(1 باسمك فقط\)/);
  } finally {
    await close();
  }
});
