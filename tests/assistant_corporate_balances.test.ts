import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { detectIntent } from '../server/services/assistantService.ts';

/**
 * AI corporate balances acceptance tests (wave-3 item 4).
 *
 * READ-ONLY. The assistant never posts, approves or moves money and
 * never changes a balance: it reads the folio totals
 * (`getBookingFinancialSummary`, the booking card's own source) plus
 * the `payments` rows of the company's linked bookings.
 *
 * Balance definition (all in the hotel BASE currency, EGP in seed):
 * - Linked bookings = `bookings.corporate_account_id` set directly,
 *   OR members of a group whose `corporate_account_id` is set.
 * - folioTotal = folio total of the linked bookings; charged =
 *   APPROVED CORPORATE_AR inbound − CORPORATE_AR refunds (money
 *   formally charged to the company); paid = APPROVED real-money
 *   inbound − real-money refunds; pending = PENDING_APPROVAL
 *   inbound, shown separately, NEVER counted as paid.
 * - balanceDue (official) = folio − charged − paid; guestDue =
 *   balanceDue − pending (pending-as-paid, same as the folio).
 * - FX via STORED rate only, never 1:1: a booking in a currency
 *   with no stored rate is excluded from the base totals, listed
 *   with its own-currency figures, and named — the due is
 *   overstated rather than understated.
 *
 * Seed (fresh seed, base currency EGP, property timezone Africa/Cairo):
 * - ONE corporate account: CORP-NILE «شركة النيل للسياحة والأعمال»,
 *   credit_limit 150,000, discount 10%.
 * - BK-2026-0003: corporate (CORP-NILE), room 201, CHECKED_IN,
 *   folio 5,200 EGP, NO payments → due 5,200, credit usage 3.5%.
 * - BK-2026-0001 / BK-2026-0002 are direct (no corporate link).
 * - The seed stores NO exchange rates.
 * - Gate: `accounting.view` (manager, accounting manager,
 *   accountant hold it). Reception / front-desk manager do NOT.
 * - No salaries ever appear in any answer.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-corp-${Date.now()}-${bootN}.db`);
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

/** UTC «YYYY-MM-DD HH:MM:SS» N days/hours ago. */
function utcTs(daysAgo = 0, hoursAgo = 0): string {
  const d = new Date(Date.now() - daysAgo * 86400000 - hoursAgo * 3600000);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** Today in Africa/Cairo (the seed property timezone). */
function cairoToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date());
}

function addDaysISODate(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The 15th of last month (property date), as a UTC noon timestamp —
 * always inside last month whatever the day of the run. */
function lastMonth15Utc(): string {
  const [y, m] = cairoToday().split('-').map(Number);
  const prev = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
  return `${prev.y}-${String(prev.m).padStart(2, '0')}-15 12:00:00`;
}

function userId(username: string): number {
  const db = getDb();
  const row = db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number };
  return Number(row.id);
}

function lookupIds(): { srcDirect: number; rpBB: number; cashBoxFd: number } {
  const db = getDb();
  const src = db.prepare(`SELECT id FROM booking_sources WHERE property_id = 1 AND code = 'DIRECT'`).get() as { id: number };
  const rp = db.prepare(`SELECT id FROM rate_plans WHERE property_id = 1 AND code = 'BAR-BB'`).get() as { id: number };
  const box = db.prepare(`SELECT id FROM cash_boxes WHERE property_id = 1 AND code = 'CB-FD'`).get() as { id: number };
  return { srcDirect: Number(src.id), rpBB: Number(rp.id), cashBoxFd: Number(box.id) };
}

function plantCompany(code: string, name: string, creditLimit: number): number {
  const db = getDb();
  const res = db.prepare(`
    INSERT INTO corporate_accounts (
      property_id, code, name, contact_person, phone, email, tax_number,
      credit_limit, discount_percent, payment_terms_days, account_id, is_active
    ) VALUES (1, ?, ?, '', '', '', '', ?, 0, 30, NULL, 1)
  `).run(code, name, creditLimit);
  return Number(res.lastInsertRowid);
}

function plantGuest(code: string, fullName: string, companyId?: number): number {
  const db = getDb();
  const res = db.prepare(`
    INSERT INTO guests (property_id, guest_code, full_name, company_id, created_by)
    VALUES (1, ?, ?, ?, ?)
  `).run(code, fullName, companyId ?? null, userId('manager'));
  return Number(res.lastInsertRowid);
}

function plantGroup(code: string, name: string, corpId: number): number {
  const db = getDb();
  const res = db.prepare(`
    INSERT INTO booking_groups (property_id, group_code, group_name, corporate_account_id, status, created_by)
    VALUES (1, ?, ?, ?, 'ACTIVE', ?)
  `).run(code, name, corpId, userId('manager'));
  return Number(res.lastInsertRowid);
}

/** A CHECKED_IN booking with one POSTED ROOM folio charge equal to
 * the stay total, mirroring the seed's BK-2026-0003 exactly. */
function plantBooking(opts: {
  bookingNumber: string;
  guestId: number;
  roomNumber: string;
  corpId?: number | null;
  groupId?: number | null;
  currency?: string;
  nightlyRate: number;
  nights?: number;
}): { bookingId: number; stayId: number } {
  const db = getDb();
  const ids = lookupIds();
  const today = cairoToday();
  const nights = opts.nights ?? 2;
  const total = opts.nightlyRate * nights;
  const room = db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id = 1 AND room_number = ?').get(opts.roomNumber) as {
    id: number;
    room_type_id: number;
  };
  const bookingId = Number(db.prepare(`
    INSERT INTO bookings (
      property_id, booking_number, primary_guest_id, booking_source_id,
      corporate_account_id, booking_group_id, rate_plan_id, status, currency, created_by
    ) VALUES (1, ?, ?, ?, ?, ?, ?, 'CHECKED_IN', ?, ?)
  `).run(
    opts.bookingNumber, opts.guestId, ids.srcDirect,
    opts.corpId ?? null, opts.groupId ?? null, ids.rpBB,
    opts.currency || 'EGP', userId('reception')
  ).lastInsertRowid);
  const stayId = Number(db.prepare(`
    INSERT INTO stays (
      property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan,
      check_in_date, check_out_date, adults, nightly_rate, subtotal_room, tax_amount,
      service_charge_amount, total_room_amount, status
    ) VALUES (1, ?, ?, ?, ?, ?, 'BB', ?, ?, 1, ?, ?, 0, 0, ?, 'CHECKED_IN')
  `).run(
    bookingId, `ST-T-${bookingId}`, Number(room.id), Number(room.room_type_id), ids.rpBB,
    addDaysISODate(today, -2), today, opts.nightlyRate, total, total
  ).lastInsertRowid);
  db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)').run(stayId, opts.guestId);
  db.prepare(`
    INSERT INTO folio_charges (
      property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
      description, quantity, unit_price, tax_amount, total_amount, charge_date, created_by
    ) VALUES (1, ?, ?, ?, 'ROOM', 'RESERVATIONS', ?, ?, ?, ?, 0, ?, ?, ?)
  `).run(
    bookingId, stayId, opts.guestId, String(stayId),
    `إقامة غرفة ${opts.roomNumber} (${nights} ليال)`, nights, opts.nightlyRate, total,
    addDaysISODate(today, -2), userId('reception')
  );
  return { bookingId, stayId };
}

function plantPayment(opts: {
  paymentNumber: string;
  bookingId: number;
  method: 'CASH' | 'CORPORATE_AR' | 'CARD' | 'BANK_TRANSFER';
  direction?: 'INBOUND' | 'REFUND';
  amount: number;
  currency?: string;
  status?: 'APPROVED' | 'PENDING_APPROVAL';
  approvedAt?: string | null;
  createdAt?: string | null;
}): number {
  const db = getDb();
  const ids = lookupIds();
  const currency = opts.currency || 'EGP';
  const status = opts.status || 'APPROVED';
  const res = db.prepare(`
    INSERT INTO payments (
      property_id, payment_number, direction, booking_id, cash_box_id, payment_method,
      amount, currency, original_amount, amount_booking_currency, status, gateway_status,
      recorded_by, approved_by, approved_at, created_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NOT_APPLICABLE', ?, ?, ?, ?)
  `).run(
    opts.paymentNumber, opts.direction || 'INBOUND', opts.bookingId, ids.cashBoxFd, opts.method,
    opts.amount, currency, opts.amount, opts.amount, status,
    userId('reception'), status === 'APPROVED' ? userId('manager') : null,
    opts.approvedAt ?? (status === 'APPROVED' ? utcTs() : null),
    opts.createdAt ?? utcTs()
  );
  return Number(res.lastInsertRowid);
}

function plantRate(from: string, to: string, rate: number): void {
  const db = getDb();
  db.prepare(`
    INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual)
    VALUES (1, ?, ?, ?, 'TEST', ?, 0)
  `).run(from.toUpperCase(), to.toUpperCase(), rate, utcTs());
}

/* ------------------------------------------------------------------ */
/* detection (pure — no DB)                                            */
/* ------------------------------------------------------------------ */

test('detection: «شركة النيل عليها كام؟» is corp_balance with the name', () => {
  const d = detectIntent('شركة النيل عليها كام؟');
  assert.equal(d.intent, 'corp_balance');
  assert.equal(d.corpQuery, 'النيل');
});

test('detection: «إيه رصيد شركة النيل؟» is corp_balance', () => {
  assert.equal(detectIntent('إيه رصيد شركة النيل؟').intent, 'corp_balance');
});

test('detection: «إيه أرصدة الشركات؟» is corp_all', () => {
  assert.equal(detectIntent('إيه أرصدة الشركات؟').intent, 'corp_all');
});

test('detection: «الشركات عليها كام؟» is corp_all', () => {
  assert.equal(detectIntent('الشركات عليها كام؟').intent, 'corp_all');
});

test('detection: «شركة النيل دفعت كام الشهر ده؟» is corp_paid (this month)', () => {
  const d = detectIntent('شركة النيل دفعت كام الشهر ده؟');
  assert.equal(d.intent, 'corp_paid');
  assert.equal(d.corpPeriod, 'month');
  assert.equal(d.corpQuery, 'النيل');
});

test('detection: «الشركة دي دفعت كام الشهر اللي فات؟» is corp_paid (last month)', () => {
  const d = detectIntent('الشركة دي دفعت كام الشهر اللي فات؟');
  assert.equal(d.intent, 'corp_paid');
  assert.equal(d.corpPeriod, 'last_month');
});

test('detection: «شركة النيل دفعت كام النهاردة؟» is corp_paid (today)', () => {
  const d = detectIntent('شركة النيل دفعت كام النهاردة؟');
  assert.equal(d.intent, 'corp_paid');
  assert.equal(d.corpPeriod, 'today');
});

test('detection: «الشركة دي دفعت كام؟» is corp_paid, default this month', () => {
  const d = detectIntent('الشركة دي دفعت كام؟');
  assert.equal(d.intent, 'corp_paid');
  assert.equal(d.corpPeriod, 'month');
});

test('detection: «دوّر على شركة النيل» is corp_balance, not a guest search', () => {
  assert.equal(detectIntent('دوّر على شركة النيل').intent, 'corp_balance');
});

test('detection: «اشرح فاتورة شركة النيل» is corp_balance, not a folio explanation', () => {
  assert.equal(detectIntent('اشرح فاتورة شركة النيل').intent, 'corp_balance');
});

test('detection: «شركة النيل في البوفيه عليها كام؟» is corp_balance, not buffet sales', () => {
  assert.equal(detectIntent('شركة النيل في البوفيه عليها كام؟').intent, 'corp_balance');
});

test('detection: «اشرح فاتورة ضيف غرفة 101» stays a folio explanation', () => {
  assert.equal(detectIntent('اشرح فاتورة ضيف غرفة 101').intent, 'folio_explain');
});

test('detection: «دوّر على أحمد» stays a guest search', () => {
  assert.equal(detectIntent('دوّر على أحمد').intent, 'search_guest');
});

test('detection: «مبيعات البوفيه النهاردة كام؟» stays buffet sales', () => {
  assert.equal(detectIntent('مبيعات البوفيه النهاردة كام؟').intent, 'fb_sales_today');
});

test('detection: «علينا كام للموردين؟» stays supplier payables', () => {
  assert.equal(detectIntent('علينا كام للموردين؟').intent, 'money_payables');
});

test('detection: «حجز خالد عليه كام؟» stays booking balance', () => {
  assert.equal(detectIntent('حجز خالد عليه كام؟').intent, 'booking_balance');
});

test('detection: «دفعنا كام لشركة الكهرباء الشهر ده؟» is a corporate question (name-agnostic)', () => {
  assert.equal(detectIntent('دفعنا كام لشركة الكهرباء الشهر ده؟').intent, 'corp_balance');
});

/* ------------------------------------------------------------------ */
/* live: seed balance                                                  */
/* ------------------------------------------------------------------ */

test('live: seed balance — النيل owes 5,200 on BK-2026-0003, nothing paid', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const r = await ask(api, token, 'شركة النيل عليها كام؟');
    assert.equal(r.intent, 'corp_balance');
    assert.equal(r.rich.kind, 'corp');
    assert.equal(r.rich.section, 'balance');
    assert.equal(r.rich.company.name, 'شركة النيل للسياحة والأعمال');
    assert.equal(r.rich.company.code, 'CORP-NILE');
    assert.equal(r.rich.company.folioTotalBase, 5200);
    assert.equal(r.rich.company.paidBase, 0);
    assert.equal(r.rich.company.chargedBase, 0);
    assert.equal(r.rich.company.pendingBase, 0);
    assert.equal(r.rich.company.balanceDueBase, 5200);
    assert.equal(r.rich.company.guestDueBase, 5200);
    assert.equal(r.rich.company.creditLimit, 150000);
    assert.equal(r.rich.company.creditUsagePct, 3.5);
    assert.equal(r.rich.company.overLimit, false);
    assert.equal(r.rich.company.bookingCount, 1);
    assert.equal(r.rich.company.bookings[0].bookingNumber, 'BK-2026-0003');
    assert.deepEqual(r.rich.company.bookings[0].rooms, ['201']);
    assert.equal(r.rich.company.bookings[0].folioTotalBase, 5200);
    assert.match(r.answer, /5,200\.00 EGP/);
    assert.match(r.answer, /150,000\.00 EGP/);
    assert.match(r.answer, /BK-2026-0003/);
    assert.match(r.answer, /1202/);
    assert.match(r.sources.join(' '), /أرصدة الشركات/);
  } finally {
    await close();
  }
});

test('live: seed all-companies — one company, totals 5,200', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const r = await ask(api, token, 'إيه أرصدة الشركات؟');
    assert.equal(r.intent, 'corp_all');
    assert.equal(r.rich.companies.length, 1);
    assert.equal(r.rich.totalBalanceDueBase, 5200);
    assert.equal(r.rich.totalFolioBase, 5200);
    assert.equal(r.rich.totalPaidBase, 0);
    assert.equal(r.rich.totalPendingBase, 0);
    assert.match(r.answer, /المتبقي الإجمالي 5,200\.00 EGP/);
  } finally {
    await close();
  }
});

test('live: seed paid this month — النيل paid nothing', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const r = await ask(api, token, 'شركة النيل دفعت كام الشهر ده؟');
    assert.equal(r.intent, 'corp_paid');
    assert.equal(r.rich.paidTotalBase, 0);
    assert.equal(r.rich.chargedTotalBase, 0);
    assert.equal(r.rich.pendingTotalBase, 0);
    assert.equal(r.rich.paidRows.length, 0);
    assert.match(r.answer, /دفعت في الشهر ده/);
    assert.match(r.answer, /0\.00 EGP/);
    assert.match(r.answer, /رصيدها المستحق دلوقتي: 5,200\.00 EGP/);
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* live: planted splits (CORPORATE_AR / cash / refund / pending)      */
/* ------------------------------------------------------------------ */

test('live: planted splits — charged 6,000, paid net 1,500, pending 1,000, due 5,500', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const deltaId = plantCompany('CORP-DELTA', 'شركة الدلتا للسياحة', 20000);
    const guestId = plantGuest('GST-T-001', 'ضيف اختبار الدلتا');
    const bk4 = plantBooking({
      bookingNumber: 'BK-2026-0004', guestId, roomNumber: '102',
      corpId: deltaId, nightlyRate: 5000, nights: 2
    });
    plantPayment({ paymentNumber: 'PAY-T-0001', bookingId: bk4.bookingId, method: 'CORPORATE_AR', amount: 6000 });
    plantPayment({ paymentNumber: 'PAY-T-0002', bookingId: bk4.bookingId, method: 'CASH', amount: 2000 });
    plantPayment({ paymentNumber: 'PAY-T-0003', bookingId: bk4.bookingId, method: 'CASH', direction: 'REFUND', amount: 500 });
    plantPayment({ paymentNumber: 'PAY-T-0004', bookingId: bk4.bookingId, method: 'CASH', amount: 1000, status: 'PENDING_APPROVAL' });
    plantBooking({
      bookingNumber: 'BK-2026-0005', guestId, roomNumber: '103',
      corpId: deltaId, nightlyRate: 3000, nights: 1
    });

    const bal = await ask(api, token, 'شركة الدلتا عليها كام؟');
    assert.equal(bal.intent, 'corp_balance');
    assert.equal(bal.rich.company.folioTotalBase, 13000);
    assert.equal(bal.rich.company.chargedBase, 6000);
    assert.equal(bal.rich.company.paidBase, 1500);
    assert.equal(bal.rich.company.pendingBase, 1000);
    assert.equal(bal.rich.company.balanceDueBase, 5500);
    assert.equal(bal.rich.company.guestDueBase, 4500);
    assert.equal(bal.rich.company.bookingCount, 2);
    assert.equal(bal.rich.company.creditUsagePct, 27.5);
    assert.match(bal.answer, /5,500\.00 EGP/);
    assert.match(bal.answer, /4,500\.00 EGP/);
    assert.match(bal.answer, /BK-2026-0004/);
    assert.match(bal.answer, /BK-2026-0005/);

    const paid = await ask(api, token, 'شركة الدلتا دفعت كام الشهر ده؟');
    assert.equal(paid.intent, 'corp_paid');
    assert.equal(paid.rich.paidTotalBase, 1500);
    assert.equal(paid.rich.chargedTotalBase, 6000);
    assert.equal(paid.rich.refundTotalBase, 500);
    assert.equal(paid.rich.pendingTotalBase, 1000);
    assert.equal(paid.rich.paidRows.length, 4);
    assert.deepEqual(
      paid.rich.paidRows.map((r: any) => r.kind).sort(),
      ['charged', 'paid', 'pending', 'refund']
    );
    assert.match(paid.answer, /دفعت في الشهر ده.*1,500\.00 EGP/);
    assert.match(paid.answer, /6,000\.00 EGP/);

    const all = await ask(api, token, 'إيه أرصدة الشركات؟');
    assert.equal(all.rich.companies.length, 2);
    // Largest balance first: الدلتا 5,500 before النيل 5,200.
    assert.equal(all.rich.companies[0].code, 'CORP-DELTA');
    assert.equal(all.rich.companies[1].code, 'CORP-NILE');
    assert.equal(all.rich.totalBalanceDueBase, 10700);
    assert.equal(all.rich.totalFolioBase, 18200);
    assert.match(all.answer, /المتبقي الإجمالي 10,700\.00 EGP/);
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* live: group-linked booking + unknown / ambiguous / no-name          */
/* ------------------------------------------------------------------ */

test('live: group-linked booking counts — member without direct corporate link', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const grpId = plantCompany('CORP-GRP', 'شركة المجموعة للسياحة', 50000);
    const groupId = plantGroup('GRP-T1', 'مجموعة اختبار', grpId);
    const guestId = plantGuest('GST-T-002', 'ضيف اختبار المجموعة');
    plantBooking({
      bookingNumber: 'BK-2026-0006', guestId, roomNumber: '104',
      corpId: null, groupId, nightlyRate: 1000, nights: 1
    });
    const r = await ask(api, token, 'شركة المجموعة عليها كام؟');
    assert.equal(r.intent, 'corp_balance');
    assert.equal(r.rich.company.bookingCount, 1);
    assert.equal(r.rich.company.folioTotalBase, 1000);
    assert.equal(r.rich.company.balanceDueBase, 1000);
    assert.equal(r.rich.company.bookings[0].bookingNumber, 'BK-2026-0006');
  } finally {
    await close();
  }
});

test('live: unknown company says so and lists the known companies', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const r = await ask(api, token, 'شركة الوهم عليها كام؟');
    assert.equal(r.intent, 'corp_balance');
    assert.equal(r.rich.company, null);
    assert.equal(r.rich.notFound, 'الوهم');
    assert.match(r.answer, /مفيش شركة بالاسم «الوهم»/);
    assert.match(r.answer, /شركة النيل للسياحة والأعمال/);
  } finally {
    await close();
  }
});

test('live: ambiguous name asks which company', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    plantCompany('CORP-NILE2', 'شركة النيل للسياحة', 10000);
    const r = await ask(api, token, 'شركة النيل عليها كام؟');
    assert.equal(r.intent, 'corp_balance');
    assert.equal(r.rich.company, null);
    assert.equal(r.rich.candidates.length, 2);
    assert.match(r.answer, /أكتر من شركة/);
  } finally {
    await close();
  }
});

test('live: no name asks which company', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const r = await ask(api, token, 'الشركة عليها كام؟');
    assert.equal(r.intent, 'corp_balance');
    assert.match(r.answer, /أنهي شركة؟/);
    assert.match(r.answer, /شركة النيل للسياحة والأعمال/);
  } finally {
    await close();
  }
});

test('live: a guest linked by company_id only does NOT create debt', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const db = getDb();
    const nile = db.prepare(`SELECT id FROM corporate_accounts WHERE code = 'CORP-NILE'`).get() as { id: number };
    // A guest whose company_id is النيل, but whose booking is direct.
    const guestId = plantGuest('GST-T-003', 'ضيف موظف النيل', Number(nile.id));
    plantBooking({
      bookingNumber: 'BK-2026-0008', guestId, roomNumber: '102',
      corpId: null, nightlyRate: 4000, nights: 1
    });
    const r = await ask(api, token, 'شركة النيل عليها كام؟');
    // Still only BK-2026-0003 counts: due stays 5,200.
    assert.equal(r.rich.company.balanceDueBase, 5200);
    assert.equal(r.rich.company.bookingCount, 1);
    assert.equal(r.rich.company.guestLinkedCount, 2);
    assert.match(r.answer, /مش مربوطة بحسابها/);
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* live: FX — unknown rate excluded, stored rate converts             */
/* ------------------------------------------------------------------ */

test('live: USD booking with no stored rate is excluded and named, then converts', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const db = getDb();
    const nile = db.prepare(`SELECT id FROM corporate_accounts WHERE code = 'CORP-NILE'`).get() as { id: number };
    const guestId = plantGuest('GST-T-004', 'ضيف دولار النيل');
    plantBooking({
      bookingNumber: 'BK-2026-0007', guestId, roomNumber: '102',
      corpId: Number(nile.id), currency: 'USD', nightlyRate: 100, nights: 1
    });

    const noRate = await ask(api, token, 'شركة النيل عليها كام؟');
    // The USD folio (100) is NOT in the base totals: still 5,200.
    assert.equal(noRate.rich.company.folioTotalBase, 5200);
    assert.equal(noRate.rich.company.balanceDueBase, 5200);
    assert.deepEqual(noRate.rich.fxUnknownCurrencies, ['USD']);
    const usdRow = noRate.rich.company.bookings.find((b: any) => b.bookingNumber === 'BK-2026-0007');
    assert.equal(usdRow.folioTotal, 100);
    assert.equal(usdRow.folioTotalBase, null);
    assert.equal(usdRow.fxUnknown, true);
    assert.match(noRate.answer, /USD/);
    assert.match(noRate.answer, /مفيش سعر صرف/);

    // Stored EGP→USD 0.0185 (1 EGP = 0.0185 USD) → 100 USD = 5,405.41 EGP.
    plantRate('EGP', 'USD', 0.0185);
    const withRate = await ask(api, token, 'شركة النيل عليها كام؟');
    assert.equal(withRate.rich.company.folioTotalBase, 10605.41);
    assert.equal(withRate.rich.company.balanceDueBase, 10605.41);
    assert.deepEqual(withRate.rich.fxUnknownCurrencies, []);
    assert.match(withRate.answer, /10,605\.41 EGP/);
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* live: paid in a period — last month vs this month                   */
/* ------------------------------------------------------------------ */

test('live: paid last month counts only last-month approvals', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const db = getDb();
    const bk3 = db.prepare(`SELECT id FROM bookings WHERE booking_number = 'BK-2026-0003'`).get() as { id: number };
    plantPayment({
      paymentNumber: 'PAY-T-0010', bookingId: Number(bk3.id), method: 'CASH', amount: 3000,
      approvedAt: lastMonth15Utc(), createdAt: lastMonth15Utc()
    });
    const last = await ask(api, token, 'شركة النيل دفعت كام الشهر اللي فات؟');
    assert.equal(last.intent, 'corp_paid');
    assert.equal(last.rich.paidTotalBase, 3000);
    assert.equal(last.rich.paidRows.length, 1);
    assert.equal(last.rich.paidRows[0].paymentNumber, 'PAY-T-0010');
    assert.match(last.answer, /3,000\.00 EGP/);

    const thisMonth = await ask(api, token, 'شركة النيل دفعت كام الشهر ده؟');
    assert.equal(thisMonth.rich.paidTotalBase, 0);
    assert.equal(thisMonth.rich.paidRows.length, 0);
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* live: permissions                                                   */
/* ------------------------------------------------------------------ */

test('live: reception is refused all three questions with no figures', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'reception');
    for (const q of ['شركة النيل عليها كام؟', 'إيه أرصدة الشركات؟', 'شركة النيل دفعت كام الشهر ده؟']) {
      const r = await ask(api, token, q);
      assert.equal(r.refused, true, `${q} should be refused`);
      assert.match(r.answer, /مش قادر أساعدك في النقطة دي/);
      assert.doesNotMatch(r.answer, /5,200|النيل|CORP-NILE/);
      assert.equal(r.rich, null);
    }
  } finally {
    await close();
  }
});

test('live: accountant holds accounting.view and sees the balances', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'accountant');
    const r = await ask(api, token, 'شركة النيل عليها كام؟');
    assert.equal(r.refused, false);
    assert.equal(r.rich.company.balanceDueBase, 5200);
  } finally {
    await close();
  }
});
