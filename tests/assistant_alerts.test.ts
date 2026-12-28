import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { answerQuestion, detectIntent } from '../server/services/assistantService.ts';
import { canSeeAlerts, getAlertsAnswer } from '../server/services/alertsAssistantService.ts';
import type { AuthUser } from '../server/middleware/auth.ts';
import { todayInPropertyTimezone } from '../server/services/collectionService.ts';
import { addDaysISO } from '../server/utils/crypto.ts';

/**
 * AI Anomaly Alerts acceptance tests (read-only).
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 *
 * Every alert is checked against the DIRECT source that owns it — the
 * stays/payments/tasks/approvals/expenses tables — never against a
 * hard-coded figure alone, except the scenario inventory the seed
 * itself documents (15 rooms; 302 in MAINTENANCE with hk DIRTY and no
 * task; 103 DIRTY with a task created today; seed stays at base rate;
 * one pending approval aged 0; one seed payment of 2,000).
 *
 * The alerts answer is always for today (property timezone), so the
 * scenario is seeded around the REAL today. Guest names in seeds are
 * synthetic (the seed's own guests).
 *
 * The deliberate non-alarms under test, in one line each:
 * - a nightly rate within 25% of base is not odd; a suite-split rate
 *   is not a room price; a rate-plan-adjusted base is the comparison.
 * - a same-amount payment on a different day is not a duplicate.
 * - a DIRTY room with no open task has no "since" date and is not
 *   flagged; a DIRTY room aged < 3 days is not flagged.
 * - a pending request younger than the tier-2 threshold (5 days) is
 *   not flagged.
 * - a FULL-schedule arrival with no deposit is normal business
 *   (check-in is not conditional on payment) and is not flagged; a
 *   channel-collected booking is not flagged; a booking created today
 *   still has today to record its deposit.
 * - an expense category with no history cannot "jump"; a 1.5x move is
 *   not a jump; a 3x move under 1,000 base is noise, not an alert.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-al-${Date.now()}-${bootN}.db`);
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

/**
 * A timestamp unambiguously N days ago in the property (Cairo) timezone:
 * noon Cairo on (today − N). UTC-based "now − N days" can land on the
 * wrong Cairo date when the test runs between 00:00–02:00 UTC, which
 * would shift every age-based assertion by a day.
 */
function cairoTs(today: string, n: number): string {
  return `${addDaysISO(today, -n)} 10:00:00`;
}

function ymShift(ym: string, delta: number): string {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

let seedN = 0;

/** Insert a booking+stay directly (deterministic seeding). */
async function seedStay(opts: {
  roomNumber: string;
  checkIn: string;
  checkOut: string;
  nightlyRate: number;
  createdBy?: string;
  paymentSchedule?: string;
  depositExpected?: number;
  collectionMode?: string;
  ratePlanCode?: string;
  suiteSplit?: boolean;
  createdAt?: string;
}): Promise<{ bookingId: number; stayId: number; bookingNumber: string }> {
  seedN += 1;
  const db = getDb();
  const room = await db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id = 1 AND room_number = ?').get(opts.roomNumber) as {
    id: number;
    room_type_id: number;
  };
  assert.ok(room, `seed room ${opts.roomNumber} must exist`);
  const guest = await db.prepare('SELECT id FROM guests WHERE property_id = 1 ORDER BY id LIMIT 1').get() as { id: number };
  const createdBy = opts.createdBy ? await userId(opts.createdBy) : 1;
  let ratePlanId: number | null = null;
  if (opts.ratePlanCode) {
    const rp = await db.prepare('SELECT id FROM rate_plans WHERE property_id = 1 AND code = ?').get(opts.ratePlanCode) as { id: number } | undefined;
    assert.ok(rp, `rate plan ${opts.ratePlanCode} must exist`);
    ratePlanId = Number(rp.id);
  }
  let suiteId: number | null = null;
  if (opts.suiteSplit) {
    const s = await db.prepare('SELECT id FROM suites WHERE property_id = 1 LIMIT 1').get() as { id: number } | undefined;
    assert.ok(s, 'a suite must exist in the seed');
    suiteId = Number(s.id);
  }
  const bookingNumber = `BK-AL-${seedN}`;
  const bk = Number(
    (await db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, payment_schedule,
                             deposit_expected, collection_mode, created_by, created_at)
       VALUES (1, ?, ?, 'CONFIRMED', 'EGP', ?, ?, ?, ?, ?)`
    ).run(
      bookingNumber,
      guest.id,
      opts.paymentSchedule ?? 'FULL',
      opts.depositExpected ?? 0,
      opts.collectionMode ?? 'PROPERTY_COLLECTED',
      createdBy,
      opts.createdAt ?? new Date().toISOString().slice(0, 19).replace('T', ' ')
    )).lastInsertRowid
  );
  const stayId = Number(
    (await db.prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, suite_id, meal_plan,
                          check_in_date, check_out_date, adults, nightly_rate, subtotal_room, tax_amount,
                          service_charge_amount, total_room_amount, status, collection_mode)
       VALUES (1, ?, ?, ?, ?, ?, ?, 'RO', ?, ?, 2, ?, ?, 0, 0, ?, 'CONFIRMED', ?)`
    ).run(
      bk,
      `ST-AL-${seedN}`,
      room.id,
      room.room_type_id,
      ratePlanId,
      suiteId,
      opts.checkIn,
      opts.checkOut,
      opts.nightlyRate,
      opts.nightlyRate,
      opts.nightlyRate,
      opts.collectionMode ?? 'PROPERTY_COLLECTED'
    )).lastInsertRowid
  );
  return { bookingId: bk, stayId, bookingNumber };
}

/** Insert a payment directly (APPROVED or PENDING_APPROVAL). */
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
    `PAY-AL-${seedN}`,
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

/** Insert a PENDING_APPROVAL approval request directly. */
async function seedApproval(opts: {
  operationType: string;
  amount: number;
  requestedBy: string;
  daysAgo: number;
  today: string;
  bookingId?: number;
  payload?: Record<string, unknown>;
}): Promise<void> {
  seedN += 1;
  const db = getDb();
  await db.prepare(
    `INSERT INTO approval_requests (property_id, request_number, operation_type, entity_type, entity_id, booking_id,
                                    amount, currency, reason, payload_json, status, required_levels, requested_by, requested_at)
     VALUES (1, ?, ?, 'MANUAL', '0', ?, ?, 'EGP', 'test', ?, 'PENDING_APPROVAL', 1, ?, ?)`
  ).run(
    `APR-AL-${seedN}`,
    opts.operationType,
    opts.bookingId ?? null,
    opts.amount,
    JSON.stringify(opts.payload ?? {}),
    await userId(opts.requestedBy),
    cairoTs(opts.today, opts.daysAgo)
  );
}

/** Mark a room DIRTY with an open cleaning task created N days ago (null = no task at all). */
async function seedDirtyRoom(roomNumber: string, taskDaysAgo: number | null, today: string): Promise<void> {
  const db = getDb();
  const room = await db.prepare('SELECT id FROM rooms WHERE property_id = 1 AND room_number = ?').get(roomNumber) as { id: number };
  assert.ok(room, `seed room ${roomNumber} must exist`);
  await db.prepare(`UPDATE rooms SET hk_status = 'DIRTY' WHERE id = ?`).run(room.id);
  if (taskDaysAgo !== null) {
    await db.prepare(
      `INSERT INTO housekeeping_tasks (property_id, room_id, task_type, status, created_at, work_date, priority)
       VALUES (1, ?, 'CHECKOUT_CLEAN', 'PENDING', ?, date('now'), 'MEDIUM')`
    ).run(room.id, cairoTs(today, taskDaysAgo));
  }
}

/** Insert an APPROVED expense directly. */
async function seedExpense(opts: { categoryName: string; amount: number; date: string }): Promise<void> {
  seedN += 1;
  const db = getDb();
  const cat = await db.prepare('SELECT id FROM expense_categories WHERE property_id = 1 AND name_ar = ?').get(opts.categoryName) as {
    id: number;
  };
  assert.ok(cat, `expense category ${opts.categoryName} must exist`);
  await db.prepare(
    `INSERT INTO expenses (property_id, voucher_number, section, category_id, amount, currency, container_id,
                           expense_date, status, recorded_by)
     VALUES (1, ?, 'OPERATIONS', ?, ?, 'EGP', (SELECT id FROM cash_containers WHERE property_id = 1 LIMIT 1), ?, 'APPROVED', 1)`
  ).run(`EXP-AL-${seedN}`, cat.id, opts.amount, opts.date);
}

/**
 * Scenario A — price, duplicate payments, dirty rooms, pending aging.
 * Effective bases (seed): 102 STD 1800, 104 DLX 2600, 201 DLX 2600,
 * 301 DLX 2600, 303 SUITE 4800, 304 SUITE 4800. Stays check in today+5 (future).
 */
async function seedScenarioA(today: string): Promise<{ bk104Number: string }> {
  // Odd price: 102 nightly 1,000 vs base 1,800 (44% below) — HIGH, manager's.
  await seedStay({ roomNumber: '102', checkIn: addDaysISO(today, 5), checkOut: addDaysISO(today, 7), nightlyRate: 1000, createdBy: 'manager' });
  // Control: 104 nightly 2,000 vs base 2,600 (23% below) — below the 25% line, no alert.
  const bk104 = await seedStay({ roomNumber: '104', checkIn: addDaysISO(today, 5), checkOut: addDaysISO(today, 7), nightlyRate: 2000, createdBy: 'reception' });
  // Odd price: 301 nightly 3,800 vs base 2,600 (46% above) — HIGH, manager's.
  await seedStay({ roomNumber: '301', checkIn: addDaysISO(today, 5), checkOut: addDaysISO(today, 7), nightlyRate: 3800, createdBy: 'manager' });
  // Control: 303 nightly 4,800 = SUITE base 4,800 — exact, no alert.
  await seedStay({ roomNumber: '303', checkIn: addDaysISO(today, 5), checkOut: addDaysISO(today, 7), nightlyRate: 4800, createdBy: 'reception' });
  // Odd price via rate plan: 201 HB-SEASON (×1.2 → base 3,120), nightly 2,000 (36% below) — MEDIUM, manager's.
  await seedStay({ roomNumber: '201', checkIn: addDaysISO(today, 5), checkOut: addDaysISO(today, 7), nightlyRate: 2000, createdBy: 'manager', ratePlanCode: 'HB-SEASON' });
  // Control: 304 suite-split stay (suite_id set), nightly 1,000 on a 4,800 room — split, not a price.
  await seedStay({ roomNumber: '304', checkIn: addDaysISO(today, 5), checkOut: addDaysISO(today, 7), nightlyRate: 1000, createdBy: 'manager', suiteSplit: true });

  // Duplicate payments on the 203 booking (guest g1, reception's booking):
  // 1,500 APPROVED twice today → one alert; 1,500 once yesterday → no alert; 2,500 once today → no alert.
  const bk203 = await seedStay({ roomNumber: '203', checkIn: addDaysISO(today, 5), checkOut: addDaysISO(today, 7), nightlyRate: 2600, createdBy: 'reception' });
  await seedPayment({ bookingId: bk203.bookingId, amount: 1500, status: 'APPROVED', createdAt: cairoTs(today, 0) });
  await seedPayment({ bookingId: bk203.bookingId, amount: 1500, status: 'APPROVED', createdAt: cairoTs(today, 0) });
  await seedPayment({ bookingId: bk203.bookingId, amount: 1500, status: 'APPROVED', createdAt: cairoTs(today, 1) });
  await seedPayment({ bookingId: bk203.bookingId, amount: 2500, status: 'APPROVED', createdAt: cairoTs(today, 0) });

  // Dirty rooms: 303 task 8 days ago — HIGH; 302 task 5 days ago — MEDIUM;
  // 304 DIRTY with no task — no date, no alert; 102 task today — age 0, no alert.
  await seedDirtyRoom('303', 8, today);
  await seedDirtyRoom('302', 5, today);
  await seedDirtyRoom('304', null, today);
  await seedDirtyRoom('102', 0, today);

  // Pending aging: manager 6 days (3,000) — HIGH; reception 3 days (500) — below tier 2, no alert;
  // reception 7 days (700) — HIGH; manager 7 days (900) — HIGH.
  await seedApproval({ operationType: 'PAYMENT_RECEIPT', amount: 3000, requestedBy: 'manager', daysAgo: 6, today });
  await seedApproval({ operationType: 'EXPENSE', amount: 500, requestedBy: 'reception', daysAgo: 3, today });
  await seedApproval({ operationType: 'EXPENSE', amount: 700, requestedBy: 'reception', daysAgo: 7, today });
  await seedApproval({ operationType: 'EXPENSE', amount: 900, requestedBy: 'manager', daysAgo: 7, today });

  // Pending RATE_OVERRIDE on the 104 booking: requested 1,000 vs base 1,800 (44%) — MEDIUM, manager's.
  await seedApproval({
    operationType: 'RATE_OVERRIDE',
    amount: 0,
    requestedBy: 'manager',
    daysAgo: 1,
    today,
    bookingId: bk104.bookingId,
    payload: { bookingId: bk104.bookingId, stayId: bk104.stayId, requestedNightlyRate: 1000, baseNightlyRate: 1800, oldNightlyRate: 2000 }
  });
  return { bk104Number: bk104.bookingNumber };
}

/**
 * Scenario B — no-payment arrivals + unusual expenses.
 */
async function seedScenarioB(today: string): Promise<void> {
  const yesterday = addDaysISO(today, -1);
  const createdYesterday = `${yesterday} 10:00:00`;
  // No payment, deposit expected, arrival in 2 days — MEDIUM, reception's.
  // 401's effective base is its override 1,000 (suite room), so nightly 1,000 is exact.
  await seedStay({ roomNumber: '401', checkIn: addDaysISO(today, 2), checkOut: addDaysISO(today, 4), nightlyRate: 1000, createdBy: 'reception', paymentSchedule: 'DEPOSIT_BALANCE', depositExpected: 1000, createdAt: createdYesterday });
  // No payment, deposit expected, arrival tomorrow — HIGH, manager's.
  // 402's effective base is its override 1,200.
  await seedStay({ roomNumber: '402', checkIn: addDaysISO(today, 1), checkOut: addDaysISO(today, 3), nightlyRate: 1200, createdBy: 'manager', paymentSchedule: 'DEPOSIT_BALANCE', depositExpected: 1000, createdAt: createdYesterday });
  // Control: FULL schedule, no deposit expected, arrival tomorrow, no payment — normal, no alert.
  // 403's effective base is its override 1,500.
  await seedStay({ roomNumber: '403', checkIn: addDaysISO(today, 1), checkOut: addDaysISO(today, 3), nightlyRate: 1500, createdBy: 'reception', createdAt: createdYesterday });
  // Control: deposit expected + arrival in 2 days, but a payment exists — no alert.
  // 204 is a SUITE room (base 4,800), so nightly 4,800 is exact.
  const bkPaid = await seedStay({ roomNumber: '204', checkIn: addDaysISO(today, 2), checkOut: addDaysISO(today, 4), nightlyRate: 4800, createdBy: 'manager', paymentSchedule: 'DEPOSIT_BALANCE', depositExpected: 1000, createdAt: createdYesterday });
  await seedPayment({ bookingId: bkPaid.bookingId, amount: 400, status: 'APPROVED' });
  // Control: deposit expected + arrival in 2 days + no payment, but the channel collects — no alert.
  await seedStay({ roomNumber: '203', checkIn: addDaysISO(today, 2), checkOut: addDaysISO(today, 4), nightlyRate: 2600, createdBy: 'reception', paymentSchedule: 'DEPOSIT_BALANCE', depositExpected: 1000, createdAt: createdYesterday, collectionMode: 'CHANNEL_COLLECTED' });

  // Unusual expenses: «صيانة» 1,000 in each of the prior 3 months, 5,000 this month — MEDIUM.
  const thisMonth = today.slice(0, 7);
  for (let d = 1; d <= 3; d += 1) {
    await seedExpense({ categoryName: 'صيانة', amount: 1000, date: `${ymShift(thisMonth, -d)}-15` });
  }
  await seedExpense({ categoryName: 'صيانة', amount: 5000, date: today });
  // Control: «كهرباء ومياه» 1,000 last month, 1,500 this month (1.5x) — no alert.
  await seedExpense({ categoryName: 'كهرباء ومياه', amount: 1000, date: `${ymShift(thisMonth, -1)}-15` });
  await seedExpense({ categoryName: 'كهرباء ومياه', amount: 1500, date: today });
  // Control: «نظافة» no history, 9,000 this month — no baseline, no alert.
  await seedExpense({ categoryName: 'نظافة', amount: 9000, date: today });
  // Control: «أدوات ومستلزمات» 300 last month, 900 this month (3x but under the 1,000 floor) — no alert.
  await seedExpense({ categoryName: 'أدوات ومستلزمات', amount: 300, date: `${ymShift(thisMonth, -1)}-15` });
  await seedExpense({ categoryName: 'أدوات ومستلزمات', amount: 900, date: today });
}

/* ------------------------- intent detection (unit) ------------------------- */

test('detectIntent: alerts questions vs neighbours', () => {
  assert.equal(detectIntent('فيه حاجة غلط؟').intent, 'alerts');
  assert.equal(detectIntent('إيه اللي محتاج انتباه؟').intent, 'alerts');
  assert.equal(detectIntent('نبّهني').intent, 'alerts');
  assert.equal(detectIntent('في مشاكل؟').intent, 'alerts');
  assert.equal(detectIntent('كل حاجة تمام؟').intent, 'alerts');
  assert.equal(detectIntent('فيه تنبيهات؟').intent, 'alerts');
  // Non-regressions: the neighbours keep their intents.
  assert.equal(detectIntent('كام غرفة متسخة؟').intent, 'hk_dirty_count');
  assert.equal(detectIntent('هل متاح يوم 20؟').intent, 'availability');
  assert.equal(detectIntent('مين عليه فلوس؟').intent, 'collections');
  assert.equal(detectIntent('إيه أخبار النهاردة؟').intent, 'briefing');
  assert.equal(detectIntent('حصلنا كام النهاردة؟').intent, 'collected_today');
  assert.equal(detectIntent('كم المعلق اليوم؟').intent, 'pending');
});

/* ------------------------- clean state: fresh seed ------------------------- */

test('alerts on a fresh seed: zero alerts, calm answer', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const db = getDb();
    const date = await todayInPropertyTimezone(db, 1);
    const res = await ask(api, mgr, 'فيه حاجة غلط؟');
    assert.equal(res.intent, 'alerts');
    assert.equal(res.refused, false);
    const rich = res.rich;
    assert.ok(rich, 'alerts answer must carry a rich payload');
    assert.equal(rich.kind, 'alerts');
    assert.equal(rich.date, date);
    assert.equal(rich.baseCurrency, 'EGP');
    assert.equal(rich.total, 0, 'fresh seed must not raise any alert');
    assert.equal(rich.highCount, 0);
    assert.equal(rich.mediumCount, 0);
    assert.equal(rich.lowCount, 0);
    assert.deepEqual(rich.items, []);
    assert.ok(String(res.answer).includes('كل حاجة تمام'), `calm answer expected, got: ${res.answer}`);
  } finally {
    await close();
  }
});

/* ------------------------- scenario A: manager sees all ------------------------- */

test('alerts as manager (scenario A): every alert matches its source, most severe first', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const db = getDb();
    const date = await todayInPropertyTimezone(db, 1);
    const { bk104Number } = await seedScenarioA(date);

    const res = await ask(api, mgr, 'فيه حاجة غلط؟');
    assert.equal(res.intent, 'alerts');
    assert.equal(res.refused, false);
    const rich = res.rich;
    assert.ok(rich, 'alerts answer must carry a rich payload');
    assert.equal(rich.kind, 'alerts');
    assert.equal(rich.ownOnly, false, 'manager sees all');
    // 6 high (odd 102, odd 301, dirty 303, pending 6d, pending 7d ×2)
    // + 4 medium (HB 204, RATE_OVERRIDE, dup 1,500, dirty 302) = 10.
    assert.equal(rich.total, 10);
    assert.equal(rich.highCount, 6);
    assert.equal(rich.mediumCount, 4);
    assert.equal(rich.lowCount, 0);
    assert.equal(rich.items.length, 10, 'cap is 10 and the scenario has exactly 10');

    // Ordering: every high before every medium.
    const severities = (rich.items as Array<Record<string, any>>).map((i) => String(i.severity));
    const firstMedium = severities.indexOf('medium');
    assert.ok(firstMedium > 0, 'high alerts come first');
    assert.ok(severities.slice(0, firstMedium).every((s) => s === 'high'));
    assert.ok(severities.slice(firstMedium).every((s) => s === 'medium'));

    const byRule = new Map<string, Array<Record<string, any>>>();
    for (const it of rich.items as Array<Record<string, any>>) {
      const list = byRule.get(String(it.rule)) || [];
      list.push(it);
      byRule.set(String(it.rule), list);
    }
    // Odd price: 102 (44% below) and 301 (46% above), both high; each
    // carries its booking number, room, deviation and a reservations link.
    const odd = byRule.get('odd_price') || [];
    assert.equal(odd.length, 4, '102 and 301 deviate > 25% (104 is 23%, 303 exact, 304 is a suite split) + HB 201 + the pending override on 104');
    const odd102 = odd.find((i) => String(i.roomNumber) === '102');
    assert.ok(odd102, 'room 102 must flag');
    assert.equal(odd102.severity, 'high');
    assert.equal(Number(odd102.deviationPct), 44);
    assert.equal(odd102.linkRoute, 'reservations');
    const odd301 = odd.find((i) => String(i.roomNumber) === '301');
    assert.ok(odd301, 'room 301 must flag');
    assert.equal(odd301.severity, 'high');
    assert.equal(Number(odd301.deviationPct), 46);
    // The rate-plan stay (201, HB ×1.2 → base 3,120, nightly 2,000) is
    // the third odd-price alert — medium, 36% below the ADJUSTED base.
    const odd204 = odd.find((i) => String(i.roomNumber) === '201');
    assert.ok(odd204, 'room 201 must flag against the rate-plan-adjusted base');
    assert.equal(odd204.severity, 'medium');
    assert.equal(Number(odd204.deviationPct), 36);
    // The pending RATE_OVERRIDE on 104 (requested 1,000 vs base 1,800,
    // 44%) is the fourth odd-price alert — medium. The service does not
    // put a room number on override alerts (no stay join); it links to
    // approvals and carries the booking number.
    const odd104 = odd.find((i) => String(i.linkRoute) === 'approvals');
    assert.ok(odd104, 'the pending rate override on 104 must flag');
    assert.equal(odd104.severity, 'medium');
    assert.equal(Number(odd104.deviationPct), 44);
    assert.equal(odd104.bookingNumber, bk104Number);
    assert.ok(String(odd104.ref).startsWith('APR-AL-'));

    // Duplicate payment: exactly one group (1,500 twice today).
    const dups = byRule.get('duplicate_payment') || [];
    assert.equal(dups.length, 1);
    assert.equal(dups[0].severity, 'medium');
    assert.equal(Number(dups[0].amount), 1500);
    assert.ok(String(dups[0].text).includes('2 مرات'), 'text says twice');

    // Dirty rooms: 303 (8 days, high) and 302 (5 days, medium). 304 has
    // no task, 102 is aged 0 — neither flags.
    const dirty = byRule.get('dirty_room') || [];
    assert.equal(dirty.length, 2);
    const d303 = dirty.find((i) => String(i.roomNumber) === '303');
    assert.ok(d303);
    assert.equal(d303.severity, 'high');
    assert.equal(Number(d303.ageDays), 8);
    assert.equal(d303.linkRoute, 'housekeeping');
    const d302 = dirty.find((i) => String(i.roomNumber) === '302');
    assert.ok(d302);
    assert.equal(d302.severity, 'medium');
    assert.equal(Number(d302.ageDays), 5);

    // Pending aging: 6d + 7d + 7d (all high); the 3-day request is below tier 2.
    const pend = byRule.get('pending_aging') || [];
    assert.equal(pend.length, 3);
    assert.ok(pend.every((i) => i.severity === 'high'));
    assert.deepEqual(
      pend.map((i) => Number(i.ageDays)).sort((a, b) => a - b),
      [6, 7, 7]
    );
    assert.ok(pend.every((i) => i.linkRoute === 'approvals'));

    // Every item has a title, a full sentence, a ref and a page link.
    for (const it of rich.items as Array<Record<string, any>>) {
      assert.ok(String(it.title).length > 0);
      assert.ok(String(it.text).length > 10);
      assert.ok(String(it.ref).length > 0);
      assert.ok(['reservations', 'housekeeping', 'approvals', 'expenses'].includes(String(it.linkRoute)));
      assert.ok(String(it.linkLabel).length > 0);
    }
    // The prose answer lists the alerts.
    assert.ok(String(res.answer).includes('10 تنبيهات'), `answer counts the alerts, got: ${res.answer}`);
  } finally {
    await close();
  }
});

/* ------------------------- scenario B: arrivals + expenses ------------------------- */

test('alerts as manager (scenario B): no-payment arrivals and the expense jump', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const db = getDb();
    const date = await todayInPropertyTimezone(db, 1);
    await seedScenarioB(date);

    const res = await ask(api, mgr, 'إيه اللي محتاج انتباه؟');
    assert.equal(res.intent, 'alerts');
    assert.equal(res.refused, false);
    const rich = res.rich;
    assert.equal(rich.total, 3, 'arrival tomorrow (high) + arrival in 2 days (medium) + expense jump (medium)');
    assert.equal(rich.highCount, 1);
    assert.equal(rich.mediumCount, 2);
    const byRule = new Map<string, Array<Record<string, any>>>();
    for (const it of rich.items as Array<Record<string, any>>) {
      const list = byRule.get(String(it.rule)) || [];
      list.push(it);
      byRule.set(String(it.rule), list);
    }
    const arrivals = byRule.get('no_payment_arrival') || [];
    assert.equal(arrivals.length, 2, 'FULL arrival and channel-collected and paid bookings must not flag');
    const arr402 = arrivals.find((i) => String(i.roomNumber) === '402');
    assert.ok(arr402, 'room 402 (arrival tomorrow) must flag');
    assert.equal(arr402.severity, 'high');
    assert.equal(Number(arr402.amount), 1000, 'the expected deposit');
    const arr401 = arrivals.find((i) => String(i.roomNumber) === '401');
    assert.ok(arr401, 'room 401 (arrival in 2 days) must flag');
    assert.equal(arr401.severity, 'medium');
    const exp = byRule.get('unusual_expense') || [];
    assert.equal(exp.length, 1, 'only «صيانة» jumps 5x over its 1,000 baseline');
    assert.equal(Number(exp[0].amount), 5000);
    assert.equal(exp[0].linkRoute, 'expenses');
    assert.ok(String(exp[0].text).includes('صيانة'));
  } finally {
    await close();
  }
});

/* ------------------------- duplicate pair with a pending leg ------------------------- */

test('duplicate payment: an approved + pending pair on the same day also flags', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const db = getDb();
    const date = await todayInPropertyTimezone(db, 1);
    const bk = await seedStay({ roomNumber: '203', checkIn: addDaysISO(date, 5), checkOut: addDaysISO(date, 7), nightlyRate: 2600, createdBy: 'reception' });
    await seedPayment({ bookingId: bk.bookingId, amount: 1700, status: 'APPROVED', createdAt: cairoTs(date, 0) });
    await seedPayment({ bookingId: bk.bookingId, amount: 1700, status: 'PENDING_APPROVAL', createdAt: cairoTs(date, 0) });
    // Control: a single payment of a different amount the same day.
    await seedPayment({ bookingId: bk.bookingId, amount: 2100, status: 'APPROVED', createdAt: cairoTs(date, 0) });

    const res = await ask(api, mgr, 'نبّهني');
    assert.equal(res.intent, 'alerts');
    const rich = res.rich;
    assert.equal(rich.total, 1, 'only the 1,700 pair flags');
    assert.equal(rich.items[0].rule, 'duplicate_payment');
    assert.equal(Number(rich.items[0].amount), 1700);
  } finally {
    await close();
  }
});

/* ------------------------- reception scope ------------------------- */

test('alerts as reception: own bookings only, dirty rooms yes, expenses no', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const db = getDb();
    const date = await todayInPropertyTimezone(db, 1);
    await seedScenarioA(date);
    await seedScenarioB(date);

    const res = await ask(api, rec, 'فيه حاجة غلط؟');
    assert.equal(res.intent, 'alerts');
    assert.equal(res.refused, false);
    const rich = res.rich;
    assert.equal(rich.ownOnly, true);
    // Reception's own: dup 1,500 (his booking) + pending 7d (his request)
    // + dirty 303/302 (housekeeping.view) + no-payment 401 (his booking).
    assert.equal(rich.total, 5);
    assert.equal(rich.highCount, 2, 'pending 7d + dirty 303');
    assert.equal(rich.mediumCount, 3, 'dup 1,500 + dirty 302 + no-payment 401');
    const byRule = new Map<string, Array<Record<string, any>>>();
    for (const it of rich.items as Array<Record<string, any>>) {
      const list = byRule.get(String(it.rule)) || [];
      list.push(it);
      byRule.set(String(it.rule), list);
    }
    assert.equal((byRule.get('odd_price') || []).length, 0, 'odd-price stays are the manager’s');
    assert.equal((byRule.get('unusual_expense') || []).length, 0, 'expenses are manager-only');
    assert.equal((byRule.get('duplicate_payment') || []).length, 1);
    assert.equal((byRule.get('pending_aging') || []).length, 1, 'only his own 7-day request');
    assert.equal(Number((byRule.get('pending_aging') || [])[0].ageDays), 7);
    assert.equal((byRule.get('dirty_room') || []).length, 2);
    assert.equal((byRule.get('no_payment_arrival') || []).length, 1, 'only his own 401 booking');
    assert.equal(String((byRule.get('no_payment_arrival') || [])[0].roomNumber), '401');
    // No manager-only record leaks: no 102/301 odd price, no 402 arrival,
    // no 900/3,000 pending amounts, no expense.
    const allText = JSON.stringify(rich.items);
    assert.ok(!allText.includes('102'), 'room 102 must not leak');
    assert.ok(!allText.includes('301'), 'room 301 must not leak');
    assert.ok(!allText.includes('402'), 'room 402 must not leak');
    assert.ok(!allText.includes('صيانة'), 'the expense category must not leak');
  } finally {
    await close();
  }
});

/* ------------------------- refusal ------------------------- */

test('alerts refusal: a user who sees no section is refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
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
    assert.equal(canSeeAlerts(nobody), false);
    assert.equal(await getAlertsAnswer(db, nobody), null);
    // A user with ONLY housekeeping.view sees the dirty-room section.
    const cleaner: AuthUser = { ...nobody, id: 998, permissions: ['housekeeping.view'] };
    assert.equal(canSeeAlerts(cleaner), true);
    const ans = await getAlertsAnswer(db, cleaner);
    assert.ok(ans, 'housekeeping-only user gets an answer');
    assert.equal(ans!.ownOnly, true);
    assert.deepEqual(ans!.sections, ['housekeeping']);
    assert.equal(ans!.total, 0, 'fresh seed has no dirty room aged 3+ days');
  } finally {
    await close();
  }
});

