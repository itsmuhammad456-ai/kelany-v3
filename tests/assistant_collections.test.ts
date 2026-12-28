import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { answerQuestion, detectIntent } from '../server/services/assistantService.ts';
import type { AuthUser } from '../server/middleware/auth.ts';
import { computeCollections, todayInPropertyTimezone } from '../server/services/collectionService.ts';
import { getBookingFinancialSummary } from '../server/services/reservationService.ts';
import { addDaysISO } from '../server/utils/crypto.ts';

/**
 * AI Collections / Debts acceptance tests (read-only).
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 *
 * Every collections number is checked against the DIRECT source that
 * owns it — computeCollections (the daily collection reminders) — never
 * against a hard-coded figure alone, except the scenario inventory the
 * seed itself documents (15 rooms, 302 in MAINTENANCE).
 *
 * Scenario dates are in June 2027 — far from the seed's sample stays
 * (around "today"), so the scenario inventory is fully known. Guest
 * names in seeds are synthetic (the seed's own guests).
 *
 * The pending rule under test, in one line: pending-approval money is
 * NEVER collected money (collectedToday stays approved-only) — but it
 * DOES reduce what the guest still owes, and a row fully covered by
 * pending leaves the call list (it is shown separately, never chased).
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-coll-${Date.now()}-${bootN}.db`);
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
  createdBy?: string;
  payLater?: boolean;
  payLaterNote?: string;
  lastReminderAt?: string | null;
  reminderIntervalDays?: number;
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
  const createdBy = opts.createdBy ? await userId(opts.createdBy) : 1;
  const bk = Number(
    (await db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, payment_schedule, collection_mode,
                             created_by, pay_later, pay_later_note, reminder_interval_days, last_reminder_at)
       VALUES (1, ?, ?, 'CONFIRMED', 'EGP', ?, 'PROPERTY_COLLECTED', ?, ?, ?, ?, ?)`
    ).run(
      `BK-CL-${seedN}`,
      guest.id,
      opts.paymentSchedule ?? 'FULL',
      createdBy,
      opts.payLater ? 1 : 0,
      opts.payLaterNote ?? '',
      opts.reminderIntervalDays ?? 0,
      opts.lastReminderAt ?? null
    )).lastInsertRowid
  );
  await db.prepare(
    `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date,
                        adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount,
                        status, collection_mode, half_day_before, half_day_after)
     VALUES (1, ?, ?, ?, ?, ?, ?, 2, ?, ?, 0, 0, ?, ?, 'PROPERTY_COLLECTED', 0, 0)`
  ).run(bk, `ST-CL-${seedN}`, room.id, room.room_type_id, opts.checkIn, opts.checkOut, nightly, total, total, opts.status ?? 'CONFIRMED');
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

/** Insert a payment directly (PENDING_APPROVAL or APPROVED). */
async function seedPayment(opts: {
  bookingId: number;
  amount: number;
  status: 'PENDING_APPROVAL' | 'APPROVED';
  recordedBy?: string;
  createdAt?: string;
}): Promise<void> {
  seedN += 1;
  const db = getDb();
  const recordedBy = opts.recordedBy ? await userId(opts.recordedBy) : 1;
  const bk = await db.prepare('SELECT primary_guest_id FROM bookings WHERE id = ?').get(opts.bookingId) as { primary_guest_id: number };
  await db.prepare(
    `INSERT INTO payments (property_id, payment_number, direction, booking_id, guest_id, cash_box_id, payment_method,
                           amount, currency, status, gateway_status, original_amount, amount_booking_currency,
                           recorded_by, created_at)
     VALUES (1, ?, 'INBOUND', ?, ?, (SELECT id FROM cash_boxes WHERE code = 'CB-FD' AND property_id = 1), 'CASH',
             ?, 'EGP', ?, 'NOT_APPLICABLE', ?, ?, ?, ?)`
  ).run(
    `PAY-CL-${seedN}`,
    opts.bookingId,
    bk.primary_guest_id,
    opts.amount,
    opts.status,
    opts.amount,
    opts.amount,
    recordedBy,
    opts.createdAt ?? new Date().toISOString().slice(0, 19).replace('T', ' ')
  );
}

/**
 * The collections scenario, seeded around the REAL property today
 * (the collections answer is always for today — it takes no date):
 * - 103 PER_DAY (today-1) -> (today+1), 2,000, CHECKED_IN, created by
 *   manager: 1,000 overdue (due yesterday) + 1,000 due today; a 500
 *   PENDING payment covers half the overdue (FIFO) -> overdue 500,
 *   pending 500.
 * - 104 DEPOSIT_BALANCE (today-2) -> today, 1,500, CHECKED_IN,
 *   created by reception: 1,500 due today.
 * - 204 DEPOSIT_BALANCE (today-2) -> today, 800, CHECKED_IN, created
 *   by manager + an 800 PENDING payment: fully covered -> pendingRows
 *   only.
 * - 301 DEPOSIT_BALANCE (today-1) -> (today+1), 1,200, CHECKED_IN,
 *   created by reception, pay-later «ضيف موثوق — يدفع عند المغادرة»:
 *   follow-up only.
 * - 303 PER_DAY today -> (today+1), 1,000, CHECKED_IN, created by
 *   manager, reminded yesterday with a 3-day interval: due today but
 *   NOT remindable -> shown in the list with a «سبق تذكيرها» marker.
 *
 * The seed's own bookings are schedule FULL, so they never enter the
 * collection cycle — the numbers below are exact, not just relative.
 */
async function seedScenario(today: string): Promise<void> {
  const bk103 = await seedStay({ roomNumber: '103', checkIn: addDaysISO(today, -1), checkOut: addDaysISO(today, 1), status: 'CHECKED_IN', paymentSchedule: 'PER_DAY', totalRoomAmount: 2000, nightlyRate: 1000, createdBy: 'manager' });
  await seedPayment({ bookingId: bk103, amount: 500, status: 'PENDING_APPROVAL', recordedBy: 'reception' });
  await seedStay({ roomNumber: '104', checkIn: addDaysISO(today, -2), checkOut: today, status: 'CHECKED_IN', paymentSchedule: 'DEPOSIT_BALANCE', totalRoomAmount: 1500, nightlyRate: 750, createdBy: 'reception' });
  const bk105 = await seedStay({ roomNumber: '204', checkIn: addDaysISO(today, -2), checkOut: today, status: 'CHECKED_IN', paymentSchedule: 'DEPOSIT_BALANCE', totalRoomAmount: 800, nightlyRate: 400, createdBy: 'manager' });
  await seedPayment({ bookingId: bk105, amount: 800, status: 'PENDING_APPROVAL', recordedBy: 'reception' });
  await seedStay({ roomNumber: '301', checkIn: addDaysISO(today, -1), checkOut: addDaysISO(today, 1), status: 'CHECKED_IN', paymentSchedule: 'DEPOSIT_BALANCE', totalRoomAmount: 1200, nightlyRate: 600, createdBy: 'reception', payLater: true, payLaterNote: 'ضيف موثوق — يدفع عند المغادرة' });
  await seedStay({ roomNumber: '303', checkIn: today, checkOut: addDaysISO(today, 1), status: 'CHECKED_IN', paymentSchedule: 'PER_DAY', totalRoomAmount: 1000, nightlyRate: 1000, createdBy: 'manager', lastReminderAt: addDaysISO(today, -1), reminderIntervalDays: 3 });
}

/* ------------------------- intent detection (unit) ------------------------- */

test('detectIntent: collections questions vs neighbours', () => {
  assert.equal(detectIntent('مين عليه فلوس؟').intent, 'collections');
  assert.equal(detectIntent('مين اللي عليه فلوس؟').intent, 'collections');
  assert.equal(detectIntent('مين عليه؟').intent, 'collections');
  assert.equal(detectIntent('إيه المتأخر؟').intent, 'collections');
  assert.equal(detectIntent('إيه المتأخرات؟').intent, 'collections');
  assert.equal(detectIntent('مين أكلم النهاردة؟').intent, 'collections');
  assert.equal(detectIntent('أكلم مين النهاردة؟').intent, 'collections');
  assert.equal(detectIntent('غرف عليها تحصيل؟').intent, 'collections');
  assert.equal(detectIntent('مين مديون؟').intent, 'collections');
  assert.equal(detectIntent('إيه الديون المتأخرة؟').intent, 'collections');
  // Non-regressions: the neighbours keep their intents.
  assert.equal(detectIntent('حصلنا كام النهاردة؟').intent, 'collected_today');
  assert.equal(detectIntent('مين متأخر النهاردة؟').intent, 'late_today');
  assert.equal(detectIntent('مين غادر وعليه فلوس؟').intent, 'checked_out_with_balance');
  assert.equal(detectIntent('حجز أحمد عليه كام؟').intent, 'booking_balance');
  assert.equal(detectIntent('كم المعلق اليوم؟').intent, 'pending');
  assert.equal(detectIntent('هل متاح يوم 20؟').intent, 'availability');
  assert.equal(detectIntent('إيه أخبار النهاردة؟').intent, 'briefing');
});

/* ------------------------- seeded scenario: 2027-06-20 ------------------------- */

test('collections as manager: every figure matches computeCollections', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const db = getDb();
    const date = await todayInPropertyTimezone(db, 1);
    seedScenario(date);

    const res = await ask(api, mgr, 'مين عليه فلوس؟');
    assert.equal(res.intent, 'collections');
    assert.equal(res.refused, false);
    const rich = res.rich;
    assert.ok(rich, 'collections answer must carry a rich payload');
    assert.equal(rich.kind, 'collections');
    assert.equal(rich.date, date);
    assert.equal(rich.baseCurrency, 'EGP');
    assert.equal(rich.ownOnly, false, 'manager sees all');

    // Direct source: the same computeCollections the briefing uses.
    const coll = await computeCollections(db, 1, date);
    assert.equal(rich.expectedToday, coll.monitor.expectedToday);
    assert.equal(rich.expectedToday, 3500, '1,000 PER_DAY due today (103) + 1,500 DEPOSIT_BALANCE due on checkout (104) + 1,000 PER_DAY due today (303)');
    assert.equal(rich.overdueTotal, coll.monitor.overdueTotal);
    assert.equal(rich.overdueTotal, 500, '1,000 overdue minus the 500 pending covering it');
    assert.equal(rich.overdueCount, coll.monitor.overdueCount);
    assert.equal(rich.overdueCount, 1);
    assert.equal(rich.dueTodayCount, coll.monitor.dueTodayCount);
    assert.equal(rich.dueTodayCount, 3);
    assert.equal(rich.collectedToday, coll.monitor.collectedToday);
    assert.equal(rich.collectedToday, 0, 'pending never counts as collected; no approved payments in this window');
    assert.equal(rich.remaining, coll.monitor.remaining);
    assert.equal(rich.remaining, 5200, 'guest due: 103 -> 1,500, 104 -> 1,500, 204 -> 0, 301 -> 1,200, 303 -> 1,000');
    assert.equal(rich.pendingAwaitingConfirmation, coll.monitor.pendingAwaitingConfirmation);
    assert.equal(rich.pendingAwaitingConfirmation, 1300, '500 on 103 + 800 on 204');
    assert.equal(rich.pendingCount, coll.monitor.pendingCount);
    assert.equal(rich.pendingCount, 2);
    assert.equal(rich.followUpCount, coll.monitor.followUpCount);
    assert.equal(rich.followUpCount, 1, 'the pay-later booking 301');
    // The list is allRows (the briefing's list, the set the monitor
    // headline is computed over): 103 + 104 + 303 (already reminded,
    // shown with a marker, not hidden); 204 fully covered by pending.
    assert.equal(rich.rowsTotal, coll.allRows.length);
    assert.equal(rich.rowsTotal, 3);

    // Call-today list: oldest / most-late first (103 overdue 1 day, then 104, then 303).
    const byRoom = new Map((rich.rows as Array<Record<string, any>>).map((r) => [String(r.roomNumber), r]));
    assert.deepEqual(
      (rich.rows as Array<Record<string, any>>).map((r) => String(r.roomNumber)),
      ['103', '104', '303']
    );
    assert.equal(Number(byRoom.get('103')!.dueToday), 1000);
    assert.equal(Number(byRoom.get('103')!.overdue), 500);
    assert.equal(Number(byRoom.get('103')!.totalDue), 1500);
    assert.equal(Number(byRoom.get('103')!.pendingAmount), 500);
    assert.equal(Number(byRoom.get('103')!.daysLate), 1);
    assert.equal(Number(byRoom.get('104')!.dueToday), 1500);
    assert.equal(Number(byRoom.get('104')!.overdue), 0);
    assert.equal(Number(byRoom.get('104')!.totalDue), 1500);
    assert.equal(Number(byRoom.get('104')!.daysLate), 0);
    assert.equal(Number(byRoom.get('303')!.dueToday), 1000);
    assert.equal(Number(byRoom.get('303')!.overdue), 0);
    assert.equal(Number(byRoom.get('303')!.totalDue), 1000);
    assert.equal(byRoom.get('303')!.remindable, false, '303 was reminded yesterday with a 3-day interval');
    // Headline and detail can never disagree.
    const rowDueSum = (rich.rows as Array<Record<string, any>>).reduce((s, r) => s + Number(r.dueToday), 0);
    const rowOverSum = (rich.rows as Array<Record<string, any>>).reduce((s, r) => s + Number(r.overdue), 0);
    assert.equal(rowDueSum, rich.expectedToday);
    assert.equal(rowOverSum, rich.overdueTotal);

    // Pending section: fully covered rows only, never in the call list.
    assert.equal(rich.pendingRows.length, coll.pendingRows.length);
    assert.equal(rich.pendingRows.length, 1);
    assert.equal(String(rich.pendingRows[0].roomNumber), '204');
    assert.equal(Number(rich.pendingRows[0].totalDue), 800);
    assert.equal(Number(rich.pendingRows[0].pendingAmount), 800);
    assert.ok(!byRoom.has('204'), '204 must not be chased again');

    // Pay-later follow-up: visible, with its note and its balance.
    assert.equal(rich.followUps.length, coll.followUpRows.length);
    assert.equal(rich.followUps.length, 1);
    assert.equal(String(rich.followUps[0].roomNumber), '301');
    assert.equal(Number(rich.followUps[0].balanceDue), 1200);
    assert.equal(String(rich.followUps[0].payLaterNote), 'ضيف موثوق — يدفع عند المغادرة');
    const fin106 = await getBookingFinancialSummary(db, Number((await db.prepare(`SELECT id FROM bookings WHERE booking_number = ?`).get(rich.followUps[0].bookingNumber) as { id: number }).id));
    assert.equal(Number(rich.followUps[0].balanceDue), Math.max(0, Math.round(fin106.balanceDue * 100) / 100));

    // The text answer carries the numbers and the sections.
    assert.match(String(res.answer), /المستحق اليوم 3,500\.00 EGP على 3 حجوزات/);
    assert.match(String(res.answer), /تم تحصيل 0\.00 EGP/);
    assert.match(String(res.answer), /المتبقي الإجمالي 5,200\.00 EGP/);
    assert.match(String(res.answer), /المتأخر 500\.00 EGP على 1 حجوزات/);
    assert.match(String(res.answer), /بانتظار التأكيد \(لا تُحسب محصَّلة\)/);
    assert.match(String(res.answer), /اتصل بهم اليوم \(مرتبًا بالأقدم\): غرفة 103/);
    assert.match(String(res.answer), /منذ 1 يوم/);
    assert.match(String(res.answer), /معلّق 500\.00 EGP بانتظار التأكيد/);
    assert.match(String(res.answer), /بانتظار التأكيد — مدفوعة على حساب النزيل ولا تُحصَّل مرة أخرى: غرفة 204/);
    assert.match(String(res.answer), /ادفع لاحقًا — متابعة مدير/);
    assert.match(String(res.answer), /ضيف موثوق — يدفع عند المغادرة/);
    assert.match(String(res.answer), /سبق تذكيرها/);
  } finally {
    await close();
  }
});

test('collections as reception: own bookings only', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const db = getDb();
    const date = await todayInPropertyTimezone(db, 1);
    seedScenario(date);
    const recId = await userId('reception');

    const res = await ask(api, rec, 'مين عليه فلوس؟');
    assert.equal(res.intent, 'collections');
    assert.equal(res.refused, false);
    const rich = res.rich;
    assert.equal(rich.ownOnly, true, 'reception has no approvals.view: own bookings only');

    // Direct source: the same computeCollections, scoped to his bookings.
    const coll = await computeCollections(db, 1, date, { createdBy: recId });
    assert.equal(rich.expectedToday, coll.monitor.expectedToday);
    assert.equal(rich.expectedToday, 1500, 'only 104 is his due today');
    assert.equal(rich.overdueTotal, coll.monitor.overdueTotal);
    assert.equal(rich.overdueTotal, 0);
    assert.equal(rich.overdueCount, 0);
    assert.equal(rich.dueTodayCount, 1);
    assert.equal(rich.collectedToday, coll.monitor.collectedToday);
    assert.equal(rich.collectedToday, 0);
    assert.equal(rich.remaining, coll.monitor.remaining);
    assert.equal(rich.remaining, 2700, '104 -> 1,500 + 301 -> 1,200');
    assert.equal(rich.pendingAwaitingConfirmation, coll.monitor.pendingAwaitingConfirmation);
    assert.equal(rich.pendingAwaitingConfirmation, 0, 'no pending on his bookings');
    assert.equal(rich.pendingCount, 0);
    assert.equal(rich.followUpCount, 1);
    assert.equal(rich.rowsTotal, 1);
    assert.deepEqual(
      (rich.rows as Array<Record<string, any>>).map((r) => String(r.roomNumber)),
      ['104']
    );
    assert.equal(rich.pendingRows.length, 0, "204 (manager's) is not his");
    assert.equal(rich.followUps.length, 1, 'his own pay-later booking stays visible with its note');
    assert.equal(String(rich.followUps[0].roomNumber), '301');
    assert.equal(String(rich.followUps[0].payLaterNote), 'ضيف موثوق — يدفع عند المغادرة');
    // The manager's rooms never leak into his answer.
    assert.ok(!String(res.answer).includes('غرفة 103'), '103 is the manager’s booking');
    assert.ok(!String(res.answer).includes('غرفة 204'), '204 is the manager’s booking');
    assert.ok(!String(res.answer).includes('غرفة 303'), '303 is the manager’s booking');
    assert.match(String(res.answer), /حجوزاتك فقط/);
    assert.match(String(res.answer), /غرفة 104/);
  } finally {
    await close();
  }
});

test('collections as accountant: sees all (approvals.view), ownOnly false', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const acc = await loginAs(api, 'accountant');
    const db = getDb();
    const date = await todayInPropertyTimezone(db, 1);
    seedScenario(date);

    const res = await ask(api, acc, 'إيه المتأخر؟');
    assert.equal(res.intent, 'collections');
    assert.equal(res.refused, false);
    const rich = res.rich;
    assert.equal(rich.ownOnly, false, 'accountant has approvals.view');
    const coll = await computeCollections(db, 1, date);
    assert.equal(rich.expectedToday, coll.monitor.expectedToday);
    assert.equal(rich.expectedToday, 3500);
    assert.equal(rich.rowsTotal, 3);
    assert.equal(rich.pendingAwaitingConfirmation, 1300);
  } finally {
    await close();
  }
});

test('collections refused for a user with no visible section', async () => {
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
    const res = await answerQuestion(db, noPerm, 'مين عليه فلوس؟');
    assert.equal(res.intent, 'collections');
    assert.equal(res.refused, true);
  } finally {
    await close();
  }
});

test('collections for a user with board access but no own bookings: calm empty, not refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const fresh: AuthUser = {
      id: 9998,
      propertyId: 1,
      username: 'newrec',
      fullName: 'موظف جديد',
      roleId: 98,
      roleCode: 'RECEPTIONIST',
      roleNameAr: 'موظف استقبال',
      roleNameEn: 'Receptionist',
      department: 'frontdesk',
      preferredLang: 'ar',
      permissions: ['frontdesk.operate', 'reservations.view']
    };
    const res = await answerQuestion(db, fresh, 'مين عليه فلوس؟');
    assert.equal(res.intent, 'collections');
    assert.equal(res.refused, false, 'board access without own bookings is a calm empty, not a refusal');
    const rich = res.rich;
    assert.ok(rich, 'collections answer must carry a rich payload');
    assert.equal(rich.kind, 'collections');
    assert.equal(rich.ownOnly, true);
    assert.equal(rich.rowsTotal, 0);
    assert.equal(rich.expectedToday, 0);
    assert.equal(rich.remaining, 0);
    assert.match(String(res.answer), /لا توجد ديون مستحقة اليوم/);
  } finally {
    await close();
  }
});

/* ------------------------- today: approved payment counts, pending never does ------------------------- */

test('collections today: an approved payment counts as collected, pending does not', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const db = getDb();
    const today = await todayInPropertyTimezone(db, 1);

    // DEPOSIT_BALANCE checkout today, 1,000 — due today.
    const bk = await seedStay({ roomNumber: '304', checkIn: addDaysISO(today, -2), checkOut: today, status: 'CHECKED_IN', paymentSchedule: 'DEPOSIT_BALANCE', totalRoomAmount: 1000, nightlyRate: 500, createdBy: 'manager' });
    // 400 approved right now (counts as collected today) + 100 pending (never does).
    await seedPayment({ bookingId: bk, amount: 400, status: 'APPROVED', recordedBy: 'reception', createdAt: new Date().toISOString().slice(0, 19).replace('T', ' ') });
    await seedPayment({ bookingId: bk, amount: 100, status: 'PENDING_APPROVAL', recordedBy: 'reception', createdAt: new Date().toISOString().slice(0, 19).replace('T', ' ') });

    const res = await ask(api, mgr, 'مين أكلم النهاردة؟');
    assert.equal(res.intent, 'collections');
    const rich = res.rich;
    const coll = await computeCollections(db, 1, today);
    assert.equal(rich.collectedToday, coll.monitor.collectedToday);
    assert.equal(rich.collectedToday, 400, 'approved only — the 100 pending is not collected');
    assert.equal(rich.pendingAwaitingConfirmation, coll.monitor.pendingAwaitingConfirmation);
    assert.equal(rich.pendingAwaitingConfirmation, 100);
    assert.equal(rich.expectedToday, coll.monitor.expectedToday);
    // The row shows the uncovered remainder (600 due) + 100 pending inline.
    const row304 = (rich.rows as Array<Record<string, any>>).find((r) => String(r.roomNumber) === '304');
    assert.ok(row304, '304 must be in the call list');
    // Official due is 600 (1,000 minus the 400 approved); the 100
    // pending covers part of it on the guest's account, so the row
    // shows the collectable remainder: 500 due + 100 pending inline.
    assert.equal(Number(row304.dueToday), 500);
    assert.equal(Number(row304.totalDue), 500);
    assert.equal(Number(row304.pendingAmount), 100);
    assert.match(String(res.answer), /تم تحصيل 400\.00 EGP/);
    assert.match(String(res.answer), /بانتظار التأكيد \(لا تُحسب محصَّلة\)/);
  } finally {
    await close();
  }
});
