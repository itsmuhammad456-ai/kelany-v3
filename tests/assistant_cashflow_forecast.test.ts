import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { getDb as getAsyncDb } from '../server/db/database.ts';
import { detectIntent } from '../server/services/assistantService.ts';
import { todayInPropertyTimezone } from '../server/services/collectionService.ts';
import { addDaysISO } from '../server/utils/crypto.ts';

/**
 * AI cash-flow forecast acceptance tests (wave-3 item 19).
 *
 * READ-ONLY. The assistant never posts, approves or moves money; never
 * changes a price, a booking or a schedule. It reads the LIVE data —
 * the same sources as the cash / collections pages: payment schedules
 * and upcoming dues, scheduled expense templates, supplier payables
 * (GL 2101) + channel commission payable (2110), and the current
 * cash-box balances — and answers the expected collections / outflows
 * per day, the projected cash position, shortage days, and what is due
 * from a named channel / guest.
 *
 * Gate: accounting.view — the same gate as the deeper-money answers
 * and the month comparison. Seed holders: SYSTEM_ADMIN, HOTEL_MANAGER,
 * ACCOUNTING_MANAGER, ACCOUNTANT. Receptionists / storekeepers are
 * refused with no figures.
 *
 * Payroll: unpaid runs appear by period month + status ONLY, never
 * with amounts, and their amounts are EXCLUDED from the projected
 * position. The privacy assertion below therefore checks FIGURES, not
 * the word «مرتبات» — the payroll note must SAY payroll is not
 * included. Planted run totals 12,345 / 11,111 must never appear.
 *
 * Seed baseline (verified from server/db/seed.ts — today 2026-12-09):
 * - 15 active rooms. The 3 seed stays (room 101 Dec 8→12, 5,400;
 *   room 202 Dec 9→12, 7,800; room 201 Dec 7→9, 5,200) are all
 *   schedule FULL + collection_mode CHANNEL_COLLECTED, so they never
 *   enter the forecast — planted figures are exact.
 * - Opening cash grand total 503,000 EGP (CB-MAIN 480,000 + CB-FD
 *   18,000 + CB-FB 5,000 + CB-TOURS 0).
 * - The one seed payment (PAY-2026-0001, 2,000 EGP) is
 *   PENDING_APPROVAL — never counts as collected. No seed
 *   expense_templates, payroll_runs or purchase_invoices. Two seed
 *   suppliers (الدلتا / حورس), channels BOOKING_COM / AIRBNB.
 * - Seed salaries 9500/7800/8500/7500 asserted absent everywhere.
 * - Seed guest g3 is طارق عبد الرحمن (Tarek Abdelrahman, GOLD VIP).
 *
 * "Today" is the REAL property date (todayInPropertyTimezone), so the
 * planters and the service can never disagree about it — no 00:00–
 * 02:00 EET caveat.
 *
 * Planted scenario A — the main 7-day forecast (hand-computed):
 * - bk1 PER_DAY room 103 CHECKED_IN T-1→T+2, 3,000 (3×1,000): T-1
 *   1,000 overdue → day 0, T 1,000, T+1 1,000.
 * - bk2 PER_DAY room 104 CHECKED_IN T→T+2, 2,000 + APPROVED 500:
 *   FIFO covers T partially → T 500, T+1 1,000 (guestDue 1,500).
 * - bk3 DEPOSIT_BALANCE room 203 CHECKED_IN T-2→T+3, 1,500: due T+3.
 * - bk4 FULL room 204 CONFIRMED T+2→T+4, 4,000: due on arrival T+2.
 * - bk5 PER_DAY room 301 CONFIRMED T+1→T+3, 2,000: T+1 1,000, T+2 1,000.
 * - bk6 pay-later DEPOSIT_BALANCE room 303 CHECKED_IN T-1→T+1, 1,200:
 *   note only (payLaterTotal 1,200), never a day.
 * - Templates: «إيجار شهري» 5,000 on day-of-month(T); «كهرباء»
 *   2,000 on day-of-month(T+3) — month-boundary instances are
 *   computed by templateFireDates (plain calendar math).
 * - Payables: supplier الدلتا 3,000 (2101, POSTED) + Booking.com
 *   commission 600 (2110, POSTED), both due now (day 0). A DRAFT
 *   2101 journal 9,999 is planted and must be EXCLUDED.
 * - Payroll: one DRAFT run for the current month (gross 12,345 /
 *   net 11,111 — must never appear).
 * - Pending ad-hoc expense 7,777 (not from a template): note only.
 * - Expected: totalIn 12,000; totalOut = 5,000 + 2,000 + 3,000 + 600
 *   (+ 2,000 when T+3 crosses a month boundary); opening 503,000;
 *   no shortage day; payLaterTotal 1,200; pendingExpensesTotal 7,777.
 *
 * Planted scenario B — projected shortage (fresh boot, no bookings):
 * - One template «قسط قرض» 600,000 on day-of-month(T+1).
 * - Projected = 503,000 − 600,000×(instances on/before the day):
 *   shortage gap 97,000 on the first fire day (97,000 again on later
 *   fire days only when the boundary double-fires — computed by
 *   templateFireDates, never assumed).
 *
 * Planted scenario C — empty data (fresh boot, seed only): no
 * collections, no outflows, hasData false, opening 503,000.
 *
 * Planted scenario D — named channel / guest (fresh boot):
 * - Booking.com: one CHECKED_OUT stay receivable 6,000 (due now) +
 *   one CHECKED_IN stay receivable 4,000 (due later), no settlement
 *   lines → total 10,000.
 * - Guest طارق: a FULL CONFIRMED booking T+1→T+3, 3,000 → due T+1.
 *
 * Privacy: no national ID number, no seed salary figure, no planted
 * payroll total, no pending-expense figure inside any day total.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-cashflow-${Date.now()}-${bootN}.db`);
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

/** No national ID, no salary FIGURE, no planted payroll total. The
 * word «مرتبات» in the payroll note is intentional (see header). */
function assertNoPiiOrSalary(answer: string) {
  assert.doesNotMatch(answer, /\d{14}/, `answer must not contain a national ID number: ${answer}`);
  assert.doesNotMatch(answer, /9,?500|7,?800|8,?500|7,?500/, `answer must not contain a seed salary figure: ${answer}`);
  assert.doesNotMatch(answer, /12,?345|11,?111/, `answer must not contain a planted payroll total: ${answer}`);
}

/** Seed lookups for the planters. */
function seedIds() {
  const db = getDb();
  const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
  const accountId = (code: string) =>
    Number((db.prepare('SELECT id FROM chart_of_accounts WHERE code = ? AND property_id = ?').get(code, pid) as { id: number }).id);
  const userId = (username: string) =>
    Number((db.prepare('SELECT id FROM users WHERE username = ? AND property_id = ?').get(username, pid) as { id: number }).id);
  const supplierId = (code: string) =>
    Number((db.prepare('SELECT id FROM suppliers WHERE code = ? AND property_id = ?').get(code, pid) as { id: number }).id);
  const channelId = (code: string) =>
    Number((db.prepare('SELECT id FROM channels WHERE code = ? AND property_id = ?').get(code, pid) as { id: number }).id);
  const categoryId = () =>
    Number((db.prepare('SELECT id FROM expense_categories WHERE property_id = ? ORDER BY id LIMIT 1').get(pid) as { id: number }).id);
  const containerId = () =>
    Number(
      (db.prepare("SELECT id FROM cash_containers WHERE property_id = ? AND currency = 'EGP' ORDER BY id LIMIT 1").get(pid) as { id: number }).id
    );
  const guestIdByName = (nameAr: string) =>
    Number((db.prepare('SELECT id FROM guests WHERE full_name_ar = ? AND property_id = ?').get(nameAr, pid) as { id: number }).id);
  const roomInfo = (roomNumber: string) =>
    db.prepare('SELECT id, room_type_id FROM rooms WHERE room_number = ? AND property_id = ?').get(roomNumber, pid) as {
      id: number;
      room_type_id: number;
    };
  return { db, pid, accountId, userId, supplierId, channelId, categoryId, containerId, guestIdByName, roomInfo };
}

type Ids = ReturnType<typeof seedIds>;

let seedN = 0;

/** Booking + stay (+ ROOM folio charge for non-CONFIRMED stays, so the
 * financial summary sees the amount — the collections-test pattern). */
function seedStay(
  ids: Ids,
  opts: {
    roomNumber: string;
    checkIn: string;
    checkOut: string;
    status?: string;
    paymentSchedule?: string;
    totalRoomAmount?: number;
    nightlyRate?: number;
    payLater?: boolean;
    guestId?: number;
    collectionMode?: string;
    channelId?: number | null;
    channelNetReceivable?: number;
  }
): number {
  seedN += 1;
  const { db, pid } = ids;
  const room = ids.roomInfo(opts.roomNumber);
  assert.ok(room, `seed room ${opts.roomNumber} must exist`);
  const guestId = opts.guestId ?? Number((db.prepare('SELECT id FROM guests WHERE property_id = ? ORDER BY id LIMIT 1').get(pid) as { id: number }).id);
  const total = opts.totalRoomAmount ?? 2000;
  const nightly = opts.nightlyRate ?? total;
  const bk = Number(
    db
      .prepare(
        `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, payment_schedule, collection_mode,
                               channel_id, created_by, pay_later, pay_later_note)
         VALUES (?, ?, ?, 'CONFIRMED', 'EGP', ?, ?, ?, 1, ?, '')`
      )
      .run(
        pid,
        `BK-CF-${seedN}`,
        guestId,
        opts.paymentSchedule ?? 'FULL',
        opts.collectionMode ?? 'PROPERTY_COLLECTED',
        opts.channelId ?? null,
        opts.payLater ? 1 : 0
      ).lastInsertRowid
  );
  db.prepare(
    `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date,
                        adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount,
                        status, collection_mode, channel_net_receivable, half_day_before, half_day_after)
     VALUES (?, ?, ?, ?, ?, ?, ?, 2, ?, ?, 0, 0, ?, ?, ?, ?, 0, 0)`
  ).run(
    pid,
    bk,
    `ST-CF-${seedN}`,
    room.id,
    room.room_type_id,
    opts.checkIn,
    opts.checkOut,
    nightly,
    total,
    total,
    opts.status ?? 'CONFIRMED',
    opts.collectionMode ?? 'PROPERTY_COLLECTED',
    opts.channelNetReceivable ?? 0
  );
  const stayId = Number((db.prepare('SELECT id FROM stays WHERE booking_id = ?').get(bk) as { id: number }).id);
  if ((opts.status ?? 'CONFIRMED') !== 'CONFIRMED' && (opts.collectionMode ?? 'PROPERTY_COLLECTED') !== 'CHANNEL_COLLECTED') {
    db.prepare(
      `INSERT INTO folio_charges (property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
                                  description, quantity, unit_price, tax_amount, total_amount, charge_date, created_by)
       VALUES (?, ?, ?, ?, 'ROOM', 'RESERVATIONS', ?, ?, 1, ?, 0, ?, ?, 1)`
    ).run(pid, bk, stayId, guestId, String(stayId), `إقامة غرفة ${opts.roomNumber}`, total, total, opts.checkIn);
  }
  return bk;
}

/** Insert a payment directly (PENDING_APPROVAL or APPROVED). */
function seedPayment(ids: Ids, opts: { bookingId: number; amount: number; status: 'PENDING_APPROVAL' | 'APPROVED' }): void {
  seedN += 1;
  const { db, pid } = ids;
  const bk = db.prepare('SELECT primary_guest_id FROM bookings WHERE id = ?').get(opts.bookingId) as { primary_guest_id: number };
  db.prepare(
    `INSERT INTO payments (property_id, payment_number, direction, booking_id, guest_id, cash_box_id, payment_method,
                           amount, currency, status, gateway_status, original_amount, amount_booking_currency,
                           recorded_by, created_at)
     VALUES (?, ?, 'INBOUND', ?, ?, (SELECT id FROM cash_boxes WHERE code = 'CB-FD' AND property_id = ?), 'CASH',
             ?, 'EGP', ?, 'NOT_APPLICABLE', ?, ?, 1, ?)`
  ).run(
    pid,
    `PAY-CF-${seedN}`,
    opts.bookingId,
    bk.primary_guest_id,
    pid,
    opts.amount,
    opts.status,
    opts.amount,
    opts.amount,
    new Date().toISOString().slice(0, 19).replace('T', ' ')
  );
}

function plantTemplate(ids: Ids, opts: { name: string; amount: number; day: number }): void {
  seedN += 1;
  ids.db
    .prepare(
      `INSERT INTO expense_templates (property_id, name_ar, category_id, amount, day_of_month, container_id, active)
       VALUES (?, ?, ?, ?, ?, ?, 1)`
    )
    .run(ids.pid, opts.name, ids.categoryId(), opts.amount, opts.day, ids.containerId());
}

let jeSeq = 0;
/** Balanced POSTED (or DRAFT) journal: debit expense 5201 / credit the
 * payable account with the party — the deeper-money payables source. */
function plantPayable(
  ids: Ids,
  opts: { accountCode: '2101' | '2110'; partyType: 'SUPPLIER' | 'CHANNEL'; partyId: number; amount: number; status?: 'POSTED' | 'DRAFT' }
): void {
  jeSeq += 1;
  const { db, pid, accountId, userId } = ids;
  const status = opts.status || 'POSTED';
  const je = db
    .prepare(
      `INSERT INTO journal_entries (property_id, entry_number, entry_date, source_module, reference_number, description, status, total_debit, total_credit, created_by, approved_by)
       VALUES (?, ?, ?, 'ACCOUNTING', 'TEST', 'قيد اختبار توقع تدفق نقدي', ?, ?, ?, ?, ?)`
    )
    .run(pid, `JE-CF-${jeSeq}`, '2026-12-01', status, opts.amount, opts.amount, userId('admin'), userId('acc_manager'));
  const jeId = Number(je.lastInsertRowid);
  db.prepare('INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description) VALUES (?, ?, ?, 0, ?)').run(
    jeId,
    accountId('5201'),
    opts.amount,
    'مصروف اختبار'
  );
  db.prepare(
    'INSERT INTO journal_lines (journal_entry_id, account_id, debit, credit, description, party_type, party_id) VALUES (?, ?, 0, ?, ?, ?, ?)'
  ).run(jeId, accountId(opts.accountCode), opts.amount, 'مستحق اختبار', opts.partyType, opts.partyId);
}

function plantPayrollRun(ids: Ids, opts: { periodMonth: string; status: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' }): void {
  seedN += 1;
  ids.db
    .prepare(
      `INSERT INTO payroll_runs (property_id, period_month, voucher_number, status, employee_count, gross_total, net_total, prepared_by, settings_snapshot)
       VALUES (?, ?, ?, ?, 3, 12345, 11111, 1, '{}')`
    )
    .run(ids.pid, opts.periodMonth, `PAYRUN-CF-${seedN}`, opts.status);
}

function plantPendingExpense(ids: Ids, amount: number): void {
  seedN += 1;
  ids.db
    .prepare(
      `INSERT INTO expenses (property_id, voucher_number, section, category_id, amount, currency, container_id, payee, expense_date, status, recorded_by)
       VALUES (?, ?, 'FIXED', ?, ?, 'EGP', ?, 'مورد اختبار', ?, 'PENDING_APPROVAL', 1)`
    )
    .run(ids.pid, `EXP-CF-${seedN}`, ids.categoryId(), amount, ids.containerId(), '2026-12-09');
}

/** Plain calendar math ONLY: the fire dates of a monthly template
 * (day-of-month, clamped) for the months overlapping [fromISO, toISO].
 * This is the calendar rule, not the engine — the test uses it to stay
 * exact across month boundaries. */
function templateFireDates(dayOfMonth: number, fromISO: string, toISO: string): string[] {
  const out: string[] = [];
  let m = fromISO.slice(0, 7);
  const endM = toISO.slice(0, 7);
  while (m <= endM) {
    const [y, mo] = m.split('-').map(Number);
    const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    const d = `${m}-${String(Math.min(dayOfMonth, dim)).padStart(2, '0')}`;
    if (d <= toISO) out.push(d);
    const nd = new Date(Date.UTC(y, mo, 1));
    m = `${nd.getUTCFullYear()}-${String(nd.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  return out;
}

function dayOfMonth(iso: string): number {
  return Number(iso.slice(8, 10));
}

/* ------------------------- intent detection (unit) ------------------------- */

test('detectIntent: cash-flow forecast questions vs neighbours', () => {
  assert.equal(detectIntent('الفلوس هتكفي الأسبوع الجاي؟').intent, 'cashflow_forecast');
  assert.equal(detectIntent('التحصيلات المتوقعة الأسبوع الجاي؟').intent, 'cashflow_collections');
  assert.equal(detectIntent('المصروفات المتوقعة الأسبوع الجاي؟').intent, 'cashflow_outflows');
  assert.equal(detectIntent('فيه عجز متوقع الأسبوع الجاي؟').intent, 'cashflow_shortage');
  assert.equal(detectIntent('بوكينج هيدفع امتى؟').intent, 'cashflow_channel');
  assert.equal(detectIntent('الضيف طارق هيدفع امتى؟').intent, 'cashflow_guest');
  assert.equal(detectIntent('الفلوس الداخلة والخارجة الأسبوع الجاي؟').intent, 'cashflow_forecast');
  assert.equal(detectIntent('التدفق النقدي الأسبوع الجاي عامل إزاي؟').intent, 'cashflow_forecast');
  assert.equal(detectIntent('هنحتاج فلوس امتى؟').intent, 'cashflow_forecast');
  const twoWeeks = detectIntent('التحصيلات المتوقعة أسبوعين؟');
  assert.equal(twoWeeks.intent, 'cashflow_collections');
  assert.equal((twoWeeks as { cashFlowDays?: number }).cashFlowDays, 14);
  // Non-regressions: the neighbours keep their intents.
  assert.equal(detectIntent('الفلوس الداخلة والخارجة النهاردة؟').intent, 'money_cash_flow');
  assert.equal(detectIntent('مين عليه فلوس؟').intent, 'collections');
  assert.equal(detectIntent('حصلنا كام النهاردة؟').intent, 'collected_today');
  assert.equal(detectIntent('علينا كام للموردين؟').intent, 'money_payables');
  assert.equal(detectIntent('إيه الإشغال المتوقع الأسبوع الجاي؟').intent, 'forecast_occupancy');
  assert.equal(detectIntent('الشهر ده مقابل الشهر اللي فات؟').intent, 'month_compare');
  assert.equal(detectIntent('بوكينج عليه كام الشهر ده؟').intent, 'channel_monthly');
  assert.equal(detectIntent('فيه عجز في الوردية؟').intent.startsWith('cashflow'), false);
  assert.equal(detectIntent('فيه نقص في البوفيه؟').intent.startsWith('cashflow'), false);
});

/* ------------------------- scenario A: the 7-day forecast ------------------------- */

test('cash-flow forecast as manager: every figure matches the hand-computed scenario', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const ids = seedIds();
    const today = await todayInPropertyTimezone(getAsyncDb(), ids.pid);
    const end = addDaysISO(today, 6);

    const bk1 = seedStay(ids, { roomNumber: '103', checkIn: addDaysISO(today, -1), checkOut: addDaysISO(today, 2), status: 'CHECKED_IN', paymentSchedule: 'PER_DAY', totalRoomAmount: 3000, nightlyRate: 1000 });
    const bk2 = seedStay(ids, { roomNumber: '104', checkIn: today, checkOut: addDaysISO(today, 2), status: 'CHECKED_IN', paymentSchedule: 'PER_DAY', totalRoomAmount: 2000, nightlyRate: 1000 });
    seedPayment(ids, { bookingId: bk2, amount: 500, status: 'APPROVED' });
    seedStay(ids, { roomNumber: '203', checkIn: addDaysISO(today, -2), checkOut: addDaysISO(today, 3), status: 'CHECKED_IN', paymentSchedule: 'DEPOSIT_BALANCE', totalRoomAmount: 1500, nightlyRate: 750 });
    seedStay(ids, { roomNumber: '204', checkIn: addDaysISO(today, 2), checkOut: addDaysISO(today, 4), status: 'CONFIRMED', paymentSchedule: 'FULL', totalRoomAmount: 4000, nightlyRate: 2000 });
    seedStay(ids, { roomNumber: '301', checkIn: addDaysISO(today, 1), checkOut: addDaysISO(today, 3), status: 'CONFIRMED', paymentSchedule: 'PER_DAY', totalRoomAmount: 2000, nightlyRate: 1000 });
    seedStay(ids, { roomNumber: '303', checkIn: addDaysISO(today, -1), checkOut: addDaysISO(today, 1), status: 'CHECKED_IN', paymentSchedule: 'DEPOSIT_BALANCE', totalRoomAmount: 1200, nightlyRate: 1200, payLater: true });

    const rentDay = dayOfMonth(today);
    const elecDay = dayOfMonth(addDaysISO(today, 3));
    plantTemplate(ids, { name: 'إيجار شهري', amount: 5000, day: rentDay });
    plantTemplate(ids, { name: 'كهرباء', amount: 2000, day: elecDay });
    plantPayable(ids, { accountCode: '2101', partyType: 'SUPPLIER', partyId: ids.supplierId('SUP-DELTA'), amount: 3000 });
    plantPayable(ids, { accountCode: '2110', partyType: 'CHANNEL', partyId: ids.channelId('BOOKING_COM'), amount: 600 });
    plantPayable(ids, { accountCode: '2101', partyType: 'SUPPLIER', partyId: ids.supplierId('SUP-HORUS'), amount: 9999, status: 'DRAFT' });
    plantPayrollRun(ids, { periodMonth: today.slice(0, 7), status: 'DRAFT' });
    plantPendingExpense(ids, 7777);

    // Hand-computed expected inflows per day (absolute dates — no
    // month math): T: 2,000 (bk1 overdue 1,000 + today 1,000) + 500
    // (bk2) = 2,500; T+1: 1,000 (bk1) + 1,000 (bk2) + 1,000 (bk5) =
    // 3,000; T+2: 4,000 (bk4) + 1,000 (bk5) = 5,000; T+3: 1,500 (bk3).
    const expectedIn: Record<string, number> = {
      [today]: 2500,
      [addDaysISO(today, 1)]: 3000,
      [addDaysISO(today, 2)]: 5000,
      [addDaysISO(today, 3)]: 1500
    };
    // Expected outflows per day: payables on day 0 (3,000 + 600) plus
    // the template fire dates (calendar rule — see templateFireDates).
    const expectedOut: Record<string, number> = { [today]: 3600 };
    for (const f of templateFireDates(rentDay, today, end)) {
      const d = f < today ? today : f;
      expectedOut[d] = (expectedOut[d] || 0) + 5000;
    }
    for (const f of templateFireDates(elecDay, today, end)) {
      const d = f < today ? today : f;
      expectedOut[d] = (expectedOut[d] || 0) + 2000;
    }
    const totalIn = 12000;
    const totalOut = Object.values(expectedOut).reduce((s, v) => s + v, 0);
    void bk1;

    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'الفلوس هتكفي الأسبوع الجاي؟');
    assert.equal(res.intent, 'cashflow_forecast');
    assert.equal(res.refused, false);
    const rich = res.rich as Record<string, any>;
    assert.equal(rich.kind, 'cashflow_forecast');
    assert.equal(rich.openingBalance, 503000);
    assert.equal(rich.totalIn, totalIn);
    assert.equal(rich.totalOut, totalOut);
    assert.deepEqual(rich.shortageDays, []);
    assert.equal(rich.payLaterTotal, 1200);
    assert.equal(rich.pendingExpensesTotal, 7777);
    assert.equal(rich.beyondWindowTotal, 0);
    assert.equal(rich.payrollRuns.length, 1);
    assert.equal(rich.payrollRuns[0].periodMonth, today.slice(0, 7));
    assert.equal(rich.payrollRuns[0].status, 'DRAFT');
    assert.match(String(rich.payrollNote || ''), /مش شامل الرواتب/);
    // Day-by-day: every projected position is opening + cumulative
    // in − cumulative out.
    let cumIn = 0;
    let cumOut = 0;
    for (const d of rich.days as Array<Record<string, any>>) {
      const ei = expectedIn[d.date] || 0;
      const eo = expectedOut[d.date] || 0;
      assert.equal(d.expectedIn, ei, `expectedIn ${d.date}`);
      assert.equal(d.expectedOut, eo, `expectedOut ${d.date}`);
      cumIn += ei;
      cumOut += eo;
      assert.equal(d.projected, 503000 + cumIn - cumOut, `projected ${d.date}`);
      assert.equal(d.shortage, 0, `no shortage ${d.date}`);
    }
    // Overdue catch-up is labelled on day 0.
    assert.equal(rich.days[0].overdueIn, 1000);
    // The answer text carries the totals and the forecast label, and
    // no salary figure, no national ID, no DRAFT payable, no payroll
    // total.
    const answer = String(res.answer || '');
    assert.match(answer, /توقع|تقدير/);
    assert.match(answer, /12,000\.00/);
    assert.match(answer, /503,000\.00/);
    assert.match(answer, /مش شامل الرواتب/);
    assertNoPiiOrSalary(answer);
    assertNoPiiOrSalary(JSON.stringify(res.rich));
    assert.doesNotMatch(answer, /9,999/);
    assert.doesNotMatch(JSON.stringify(res.rich), /9,?999/);

    // Collections-only and outflows-only questions on the same data.
    const col = await ask(api, token, 'التحصيلات المتوقعة الأسبوع الجاي؟');
    assert.equal(col.intent, 'cashflow_collections');
    assert.equal((col.rich as Record<string, any>).totalIn, totalIn);
    assert.match(String(col.answer || ''), /12,000\.00/);
    const out = await ask(api, token, 'المصروفات المتوقعة الأسبوع الجاي؟');
    assert.equal(out.intent, 'cashflow_outflows');
    assert.equal((out.rich as Record<string, any>).totalOut, totalOut);
    const sh = await ask(api, token, 'فيه عجز متوقع الأسبوع الجاي؟');
    assert.equal(sh.intent, 'cashflow_shortage');
    assert.match(String(sh.answer || ''), /مفيش يوم متوقع فيه عجز/);
    assertNoPiiOrSalary(String(col.answer || ''));
    assertNoPiiOrSalary(String(out.answer || ''));
    assertNoPiiOrSalary(String(sh.answer || ''));

    // Gate: a receptionist is refused with no figures.
    const recToken = await loginAs(api, 'reception');
    const refused = await ask(api, recToken, 'الفلوس هتكفي الأسبوع الجاي؟');
    assert.equal(refused.refused, true);
    assert.doesNotMatch(String(refused.answer || ''), /503,000|12,000/);
    assert.equal(refused.rich, null);
  } finally {
    await close();
  }
});

/* ------------------------- scenario B: projected shortage ------------------------- */

test('cash-flow forecast: a projected-shortage day is flagged plainly with the gap size', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const ids = seedIds();
    const today = await todayInPropertyTimezone(getAsyncDb(), ids.pid);
    const end = addDaysISO(today, 6);
    const loanDay = dayOfMonth(addDaysISO(today, 1));
    plantTemplate(ids, { name: 'قسط قرض', amount: 600000, day: loanDay });

    // Expected shortage: projected = 503,000 − 600,000 × (fire
    // instances on/before the day), gap = −projected when negative.
    const fires = templateFireDates(loanDay, today, end).map((f) => (f < today ? today : f));
    const expectedShortage: Record<string, number> = {};
    let cumOut = 0;
    for (let i = 0; i <= 6; i++) {
      const d = addDaysISO(today, i);
      cumOut += 600000 * fires.filter((f) => f === d).length;
      const projected = 503000 - cumOut;
      if (projected < 0) expectedShortage[d] = -projected;
    }
    assert.ok(Object.keys(expectedShortage).length >= 1, 'at least one shortage day');

    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'فيه عجز متوقع الأسبوع الجاي؟');
    assert.equal(res.intent, 'cashflow_shortage');
    const rich = res.rich as Record<string, any>;
    assert.equal(rich.openingBalance, 503000);
    assert.equal(rich.totalIn, 0);
    const gotShortage: Record<string, number> = {};
    for (const s of rich.shortageDays as Array<Record<string, any>>) gotShortage[s.date] = s.gap;
    assert.deepEqual(gotShortage, expectedShortage);
    const answer = String(res.answer || '');
    assert.match(answer, /عجز متوقع/);
    assert.match(answer, /97,000\.00|697,000\.00/);
    assertNoPiiOrSalary(answer);

    const fc = await ask(api, token, 'الفلوس هتكفي الأسبوع الجاي؟');
    assert.equal(fc.intent, 'cashflow_forecast');
    assert.match(String(fc.answer || ''), /عجز متوقع/);
  } finally {
    await close();
  }
});

/* ------------------------- scenario C: empty data ------------------------- */

test('cash-flow forecast: empty data answers honestly with no invented figure', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'الفلوس هتكفي الأسبوع الجاي؟');
    assert.equal(res.intent, 'cashflow_forecast');
    const rich = res.rich as Record<string, any>;
    assert.equal(rich.hasData, false);
    assert.equal(rich.totalIn, 0);
    assert.equal(rich.totalOut, 0);
    assert.equal(rich.openingBalance, 503000);
    assert.deepEqual(rich.shortageDays, []);
    for (const d of rich.days as Array<Record<string, any>>) {
      assert.equal(d.expectedIn, 0);
      assert.equal(d.expectedOut, 0);
      assert.equal(d.projected, 503000);
    }
    assert.match(String(res.answer || ''), /مفيش تحصيلات ولا مصروفات متوقعة/);
    assertNoPiiOrSalary(String(res.answer || ''));
  } finally {
    await close();
  }
});

/* ------------------------- scenario D: named channel / guest ------------------------- */

test('cash-flow forecast: what is due from a named channel and a named guest', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const ids = seedIds();
    const today = await todayInPropertyTimezone(getAsyncDb(), ids.pid);
    const bkCom = ids.channelId('BOOKING_COM');
    seedStay(ids, {
      roomNumber: '102', checkIn: addDaysISO(today, -3), checkOut: today, status: 'CHECKED_OUT',
      paymentSchedule: 'FULL', totalRoomAmount: 6000, nightlyRate: 2000,
      collectionMode: 'CHANNEL_COLLECTED', channelId: bkCom, channelNetReceivable: 6000
    });
    seedStay(ids, {
      roomNumber: '103', checkIn: today, checkOut: addDaysISO(today, 2), status: 'CHECKED_IN',
      paymentSchedule: 'FULL', totalRoomAmount: 4000, nightlyRate: 2000,
      collectionMode: 'CHANNEL_COLLECTED', channelId: bkCom, channelNetReceivable: 4000
    });
    const tarekId = ids.guestIdByName('طارق عبد الرحمن');
    seedStay(ids, {
      roomNumber: '104', checkIn: addDaysISO(today, 1), checkOut: addDaysISO(today, 3), status: 'CONFIRMED',
      paymentSchedule: 'FULL', totalRoomAmount: 3000, nightlyRate: 1500, guestId: tarekId
    });

    const token = await loginAs(api, 'manager');
    const ch = await ask(api, token, 'بوكينج هيدفع امتى؟');
    assert.equal(ch.intent, 'cashflow_channel');
    const chRich = ch.rich as Record<string, any>;
    assert.equal(chRich.channelDueNow, 6000);
    assert.equal(chRich.channelDueLater, 4000);
    assert.match(String(ch.answer || ''), /10,000\.00/);
    assert.match(String(ch.answer || ''), /6,000\.00/);
    assert.match(String(ch.answer || ''), /4,000\.00/);
    assertNoPiiOrSalary(String(ch.answer || ''));

    const gu = await ask(api, token, 'الضيف طارق هيدفع امتى؟');
    assert.equal(gu.intent, 'cashflow_guest');
    const guRich = gu.rich as Record<string, any>;
    assert.match(String(guRich.guestName || ''), /طارق/);
    assert.equal(guRich.guestSchedule.length, 1);
    assert.equal(guRich.guestSchedule[0].date, addDaysISO(today, 1));
    assert.equal(guRich.guestSchedule[0].amount, 3000);
    assert.match(String(gu.answer || ''), /3,000\.00/);
    assertNoPiiOrSalary(String(gu.answer || ''));
    assert.doesNotMatch(String(gu.answer || ''), /\d{14}/);

    // The channel stays must NOT leak into the forecast's collections.
    const fc = await ask(api, token, 'التحصيلات المتوقعة الأسبوع الجاي؟');
    assert.equal(fc.intent, 'cashflow_collections');
    assert.equal((fc.rich as Record<string, any>).totalIn, 3000);
  } finally {
    await close();
  }
});
