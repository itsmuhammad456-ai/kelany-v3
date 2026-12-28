import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { detectIntent } from '../server/services/assistantService.ts';

/**
 * AI pending-approvals triage acceptance tests (wave-3 item 2).
 *
 * READ-ONLY. The assistant never approves, rejects, corrects or
 * reverses anything: it reads the same live sources as the Approvals
 * Center (approval_requests + getApprovalDetail) and helps triage.
 *
 * Seed (fresh seed, base currency EGP):
 * - Exactly ONE pending approval: APR-2026-0001, PAYMENT_RECEIPT,
 *   2,000 EGP, CASH, cash box CB-FD, requested by reception
 *   (عمر خالد), booking BK-2026-0001 (CHECKED_IN, guest خالد منصور
 *   السيد, room 101, checkout in 3 days), linked payment
 *   PAY-2026-0001. So the seed row is NOT old (age 0), does NOT
 *   block checkout (checkout in 3 days), and IS the largest (only row).
 * - BK-2026-0003 is CHECKED_IN with checkout TODAY (room 201) — a
 *   planted approval on it blocks checkout.
 *
 * Planted rows (per test, via getDb() — the live DB handle):
 * - Old: requested 7 days ago (age 7 >= tier-2 5) → 'old' flag.
 * - Blocks-checkout: PAYMENT_RECEIPT on BK-2026-0003.
 * - Large: 50,000 EGP → 'largest' flag moves to it.
 * - Buffet: a real pos_order (2× grilled chicken 290 + 1× espresso
 *   75 = 655) + payment + approval → BUFFET_COLLECTION detail with
 *   the full order list.
 * - Payroll: a real payroll run (2 employees, nets 9,500 + 7,800 =
 *   17,300) + PAYROLL_RUN approval → the detail shows run number /
 *   period / employee COUNT / run total only — never per-employee
 *   salary lines (no employee names, no individual nets).
 *
 * Gate: `approvals.view` (SYSTEM_ADMIN, HOTEL_MANAGER,
 * FRONT_DESK_MANAGER, ACCOUNTING_MANAGER, ACCOUNTANT, TREASURER and
 * RESTAURANT_MANAGER hold it). RECEPTIONIST does NOT (verified from
 * the seed roles) — she gets the standard refusal with no numbers,
 * exactly as the Approvals Center refuses her. Scoping mirrors the
 * Approvals Center (§7.5): a manager sees all; anyone else with the
 * permission (e.g. FRONT_DESK_MANAGER) sees only their own.
 * No salaries ever appear in any answer.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-appr-${Date.now()}-${bootN}.db`);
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

/** UTC «YYYY-MM-DD HH:MM:SS» N days/hours ago (approval_requests stores UTC). */
function utcTs(daysAgo = 0, hoursAgo = 0): string {
  const d = new Date(Date.now() - daysAgo * 86400000 - hoursAgo * 3600000);
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

function userId(username: string): number {
  const db = getDb();
  const row = db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number };
  return Number(row.id);
}

function bookingRow(bookingNumber: string): { id: number; guestId: number; stayId: number } {
  const db = getDb();
  const bk = db.prepare('SELECT id, primary_guest_id FROM bookings WHERE booking_number = ?').get(bookingNumber) as {
    id: number;
    primary_guest_id: number;
  };
  const stay = db.prepare('SELECT id FROM stays WHERE booking_id = ? ORDER BY id DESC LIMIT 1').get(bk.id) as { id: number };
  return { id: Number(bk.id), guestId: Number(bk.primary_guest_id), stayId: Number(stay.id) };
}

function cashBoxId(code: string): number {
  const db = getDb();
  const row = db.prepare('SELECT id FROM cash_boxes WHERE code = ? AND property_id = 1').get(code) as { id: number };
  return Number(row.id);
}

/** Plant a pending approval row (defaults: EXPENSE_PAYMENT, EGP, CB-FD, now). */
function plantApproval(opts: {
  number: string;
  op?: string;
  entityType?: string;
  entityId?: string;
  bookingNumber?: string | null;
  amount: number;
  currency?: string;
  method?: string;
  reason?: string;
  requestedBy: string;
  requestedAt?: string;
}): number {
  const db = getDb();
  const bk = opts.bookingNumber ? bookingRow(opts.bookingNumber) : null;
  const res = db.prepare(`
    INSERT INTO approval_requests (
      property_id, request_number, operation_type, entity_type, entity_id,
      booking_id, guest_id, cash_box_id, payment_method, amount, currency,
      reason, payload_json, status, required_levels, requested_by, requested_at
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', 1, ?, ?)
  `).run(
    opts.number,
    opts.op || 'EXPENSE_PAYMENT',
    opts.entityType || 'EXPENSE',
    opts.entityId || '0',
    bk ? bk.id : null,
    bk ? bk.guestId : null,
    cashBoxId('CB-FD'),
    opts.method || 'CASH',
    opts.amount,
    opts.currency || 'EGP',
    opts.reason || `طلب اختبار ${opts.number}`,
    '{}',
    userId(opts.requestedBy),
    opts.requestedAt || utcTs()
  );
  return Number(res.lastInsertRowid);
}

/** Plant a buffet order + its payment + a PAYMENT_RECEIPT approval for it. */
function plantBuffetApproval(): string {
  const db = getDb();
  const bk = bookingRow('BK-2026-0001');
  const reception = userId('reception');
  const grill = db.prepare(`SELECT id FROM menu_items WHERE code = 'FB-GRILL'`).get() as { id: number };
  const esp = db.prepare(`SELECT id FROM menu_items WHERE code = 'FB-ESP'`).get() as { id: number };
  const orderRes = db.prepare(`
    INSERT INTO pos_orders (property_id, order_number, order_type, booking_id, stay_id, guest_id,
      meal_period, subtotal, total_amount, payment_status, created_by)
    VALUES (1, 'FB-TEST-0001', 'ROOM_CHARGE', ?, ?, ?, 'LUNCH', 655, 655, 'PENDING_APPROVAL', ?)
  `).run(bk.id, bk.stayId, bk.guestId, reception);
  const orderId = Number(orderRes.lastInsertRowid);
  const line = db.prepare(
    'INSERT INTO pos_order_lines (pos_order_id, menu_item_id, quantity, unit_price, unit_cost, line_total) VALUES (?, ?, ?, ?, ?, ?)'
  );
  line.run(orderId, grill.id, 2, 290, 62.5, 580);
  line.run(orderId, esp.id, 1, 75, 10.4, 75);
  const payRes = db.prepare(`
    INSERT INTO payments (property_id, payment_number, direction, booking_id, stay_id, guest_id,
      cash_box_id, payment_method, amount, currency, status, gateway_status, pos_order_id, recorded_by)
    VALUES (1, 'PAY-TEST-BUF-1', 'INBOUND', ?, ?, ?, ?, 'CASH', 655, 'EGP', 'PENDING_APPROVAL', 'NOT_APPLICABLE', ?, ?)
  `).run(bk.id, bk.stayId, bk.guestId, cashBoxId('CB-FD'), orderId, reception);
  const payId = Number(payRes.lastInsertRowid);
  db.prepare(`
    INSERT INTO approval_requests (
      property_id, request_number, operation_type, entity_type, entity_id,
      booking_id, guest_id, cash_box_id, payment_method, amount, currency,
      reason, payload_json, status, required_levels, requested_by
    ) VALUES (1, 'APR-2026-0002', 'PAYMENT_RECEIPT', 'PAYMENT', ?, ?, ?, ?, 'CASH', 655, 'EGP',
      'تحصيل بوفيه غرفة 101', ?, 'PENDING_APPROVAL', 1, ?)
  `).run(String(payId), bk.id, bk.guestId, cashBoxId('CB-FD'), JSON.stringify({ payment_id: payId }), reception);
  return 'APR-2026-0002';
}

/** Plant a payroll run (2 employees, nets 9,500 + 7,800 = 17,300) + a PAYROLL_RUN approval. */
function plantPayrollApproval(): string {
  const db = getDb();
  const manager = userId('manager');
  const emp1 = db.prepare(`SELECT id FROM employees WHERE employee_code = 'EMP-001'`).get() as { id: number };
  const emp2 = db.prepare(`SELECT id FROM employees WHERE employee_code = 'EMP-002'`).get() as { id: number };
  const runRes = db.prepare(`
    INSERT INTO payroll_runs (property_id, period_month, voucher_number, status,
      employee_count, gross_total, net_total, prepared_by)
    VALUES (1, '2026-12', 'PAY-2026-0001', 'PENDING_APPROVAL', 2, 17300, 17300, ?)
  `).run(manager);
  const runId = Number(runRes.lastInsertRowid);
  const entry = db.prepare(`
    INSERT INTO payroll_entries (property_id, employee_id, period_month, base_salary, bonuses,
      advances, deductions, net_salary, run_id, excluded)
    VALUES (1, ?, '2026-12', ?, 0, 0, 0, ?, ?, 0)
  `);
  entry.run(emp1.id, 9500, 9500, runId);
  entry.run(emp2.id, 7800, 7800, runId);
  db.prepare(`
    INSERT INTO approval_requests (
      property_id, request_number, operation_type, entity_type, entity_id,
      booking_id, guest_id, cash_box_id, payment_method, amount, currency,
      reason, payload_json, status, required_levels, requested_by
    ) VALUES (1, 'APR-2026-0007', 'PAYROLL_RUN', 'PAYROLL_RUN', ?, NULL, NULL, NULL, 'BANK_TRANSFER', 17300, 'EGP',
      'اعتماد مسير رواتب ديسمبر 2026', '{}', 'PENDING_APPROVAL', 1, ?)
  `).run(String(runId), manager);
  return 'APR-2026-0007';
}

/* ------------------------------------------------------------------ */
/* detection (pure — no server)                                        */
/* ------------------------------------------------------------------ */

test('detection: «إيه الموافقات المعلقة؟» → appr_list', () => {
  assert.equal(detectIntent('إيه الموافقات المعلقة؟').intent, 'appr_list');
});

test('detection: «عندنا موافقات معلقة؟» → appr_list', () => {
  assert.equal(detectIntent('عندنا موافقات معلقة؟').intent, 'appr_list');
});

test('detection: «كم موافقة معلقة؟» → appr_list', () => {
  assert.equal(detectIntent('كم موافقة معلقة؟').intent, 'appr_list');
});

test('detection: «إيه أهم موافقة معلقة؟» → appr_urgent', () => {
  assert.equal(detectIntent('إيه أهم موافقة معلقة؟').intent, 'appr_urgent');
});

test('detection: «أول موافقة لازم تخلص؟» → appr_urgent', () => {
  assert.equal(detectIntent('أول موافقة لازم تخلص؟').intent, 'appr_urgent');
});

test('detection: «أخطر موافقة معلقة؟» → appr_urgent', () => {
  assert.equal(detectIntent('أخطر موافقة معلقة؟').intent, 'appr_urgent');
});

test('detection: «الموافقات المعلقة من مين؟» → appr_by_requester', () => {
  assert.equal(detectIntent('الموافقات المعلقة من مين؟').intent, 'appr_by_requester');
});

test('detection: «مين اللي سجل الموافقات؟» → appr_by_requester', () => {
  assert.equal(detectIntent('مين اللي سجل الموافقات؟').intent, 'appr_by_requester');
});

test('detection: «الموافقة APR-2026-0001 دي بتاعت إيه؟» → appr_detail with the number', () => {
  const d = detectIntent('الموافقة APR-2026-0001 دي بتاعت إيه؟');
  assert.equal(d.intent, 'appr_detail');
  assert.equal(d.approvalNumber, 'APR-2026-0001');
});

test('detection: bare «APR-2026-0001» → appr_detail', () => {
  const d = detectIntent('APR-2026-0001');
  assert.equal(d.intent, 'appr_detail');
  assert.equal(d.approvalNumber, 'APR-2026-0001');
});

test('detection regression: generic «إيه الموافقات؟» stays approvals_pending (rule 9)', () => {
  assert.equal(detectIntent('إيه الموافقات؟').intent, 'approvals_pending');
});

test('detection regression: «اعتمد الموافقة دي» → money_action (the assistant never approves)', () => {
  assert.equal(detectIntent('اعتمد الموافقة دي').intent, 'money_action');
});

test('detection regression: «ارفض الموافقة APR-2026-0001» → money_action', () => {
  assert.equal(detectIntent('ارفض الموافقة APR-2026-0001').intent, 'money_action');
});

test('detection regression: «سعر الدولار كام؟» still fx_rate, NOT triage', () => {
  assert.equal(detectIntent('سعر الدولار كام؟').intent, 'fx_rate');
});

test('detection regression: «مين عليه فلوس؟» still collections, NOT triage', () => {
  assert.equal(detectIntent('مين عليه فلوس؟').intent, 'collections');
});

/* ------------------------------------------------------------------ */
/* live — seed only (one pending approval)                             */
/* ------------------------------------------------------------------ */

test('live: manager list — the one seeded pending approval, exact figures', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'إيه الموافقات المعلقة؟');
    assert.equal(res.intent, 'appr_list');
    assert.equal(res.refused, false);
    const rich = res.rich;
    assert.equal(rich.kind, 'appr');
    assert.equal(rich.section, 'list');
    assert.equal(rich.scope, 'all');
    assert.equal(rich.totalCount, 1);
    assert.equal(rich.totalBase, 2000);
    assert.equal(rich.rows.length, 1);
    const row = rich.rows[0];
    assert.equal(row.requestNumber, 'APR-2026-0001');
    assert.equal(row.operationType, 'PAYMENT_RECEIPT');
    assert.equal(row.typeLabel, 'دفعة');
    assert.equal(row.amount, 2000);
    assert.equal(row.currency, 'EGP');
    assert.equal(row.amountBase, 2000);
    assert.match(row.requesterName, /عمر خالد/);
    assert.equal(row.ageDays, 0);
    assert.equal(row.bookingNumber, 'BK-2026-0001');
    assert.match(row.guestName || '', /خالد منصور/);
    assert.equal(row.methodDisplay, 'CASH');
    assert.deepEqual(row.flags, ['largest']);
    assert.equal(row.blocksCheckout, false);
    assert.match(String(res.answer), /2,000\.00 EGP/);
    assert.match(String(res.answer), /BK-2026-0001/);
    assert.match(String(res.answer), /مش مال مؤكد/);
    assert.match(String(res.sources[0]), /مركز الموافقات/);
  } finally {
    await close();
  }
});

test('live: manager urgent — seed only: the single row is the most urgent (largest)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'إيه أهم موافقة معلقة؟');
    assert.equal(res.intent, 'appr_urgent');
    assert.equal(res.rich.urgent.requestNumber, 'APR-2026-0001');
    assert.match(String(res.rich.urgentReason), /أكبر مبلغ/);
    assert.match(String(res.answer), /2,000\.00 EGP/);
    assert.match(String(res.answer), /أكبر مبلغ/);
  } finally {
    await close();
  }
});

test('live: manager by-requester — seed only: one group, one request', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'الموافقات المعلقة من مين؟');
    assert.equal(res.intent, 'appr_by_requester');
    assert.equal(res.rich.groups.length, 1);
    assert.match(res.rich.groups[0].requesterName, /عمر خالد/);
    assert.equal(res.rich.groups[0].count, 1);
    assert.equal(res.rich.groups[0].totalBase, 2000);
    assert.equal(res.rich.groups[0].oldestRequestNumber, 'APR-2026-0001');
    assert.match(String(res.answer), /عمر خالد/);
  } finally {
    await close();
  }
});

test('live: manager detail APR-2026-0001 — full detail before decision', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'الموافقة APR-2026-0001 دي بتاعت إيه؟');
    assert.equal(res.intent, 'appr_detail');
    assert.equal(res.refused, false);
    const d = res.rich.detail;
    assert.equal(d.requestNumber, 'APR-2026-0001');
    assert.equal(d.operationType, 'PAYMENT_RECEIPT');
    assert.equal(d.typeLabel, 'دفعة');
    assert.equal(d.kind, 'BOOKING_PAYMENT');
    assert.equal(d.amount, 2000);
    assert.equal(d.currency, 'EGP');
    assert.equal(d.methodDisplay, 'CASH');
    assert.equal(d.cashBoxName, 'خزينة الاستقبال');
    assert.equal(d.status, 'PENDING_APPROVAL');
    assert.match(d.requesterName, /عمر خالد/);
    assert.equal(d.booking.number, 'BK-2026-0001');
    assert.match(d.booking.guestName, /خالد منصور السيد/);
    assert.equal(d.booking.roomNumber, '101');
    assert.equal(d.booking.total, 5400);
    assert.equal(d.booking.pending, 2000);
    assert.equal(d.payment.number, 'PAY-2026-0001');
    assert.equal(d.payment.methodDisplay, 'CASH');
    assert.equal(d.payment.amount, 2000);
    assert.match(String(res.answer), /2,000\.00 EGP/);
    assert.match(String(res.answer), /خالد منصور السيد/);
    assert.match(String(res.answer), /PAY-2026-0001/);
    assert.match(String(res.answer), /مركز الموافقات فقط/);
    assert.match(String(res.answer), /مش مال مؤكد/);
  } finally {
    await close();
  }
});

test('live: detail of an unknown number — not found, no crash', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'الموافقة APR-2026-9999 دي بتاعت إيه؟');
    assert.equal(res.intent, 'appr_detail');
    assert.equal(res.rich.detail, null);
    assert.equal(res.rich.notFoundNumber, 'APR-2026-9999');
    assert.match(String(res.answer), /لم أجد موافقة برقم APR-2026-9999/);
  } finally {
    await close();
  }
});

test('live: housekeeping (no approvals.view) — refused, no numbers at all', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'housekeeping');
    const res = await ask(api, token, 'إيه الموافقات المعلقة؟');
    assert.equal(res.intent, 'appr_list');
    assert.equal(res.refused, true);
    assert.equal(res.rich, null);
    assert.match(String(res.answer), /مش قادر أساعدك في النقطة دي/);
    assert.doesNotMatch(String(res.answer), /2,000/);
    assert.doesNotMatch(String(res.answer), /APR-2026-0001/);
  } finally {
    await close();
  }
});

test('live: reception (no approvals.view) — refused, no numbers at all', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'reception');
    const res = await ask(api, token, 'إيه الموافقات المعلقة؟');
    assert.equal(res.intent, 'appr_list');
    assert.equal(res.refused, true);
    assert.equal(res.rich, null);
    assert.match(String(res.answer), /مش قادر أساعدك في النقطة دي/);
    assert.doesNotMatch(String(res.answer), /2,000/);
    assert.doesNotMatch(String(res.answer), /APR-2026-0001/);
    const detail = await ask(api, token, 'الموافقة APR-2026-0001 دي بتاعت إيه؟');
    assert.equal(detail.refused, true);
    assert.equal(detail.rich, null);
    assert.doesNotMatch(String(detail.answer), /2,000/);
  } finally {
    await close();
  }
});

test('live: front-desk manager sees only her own; manager sees all; she cannot open a reception request', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantApproval({
      number: 'APR-2026-0003', op: 'EXPENSE_PAYMENT', amount: 5000,
      reason: 'شراء مستلزمات نظافة', requestedBy: 'fd_manager'
    });
    const mgrTok = await loginAs(api, 'manager');
    const fdmTok = await loginAs(api, 'fd_manager');

    const mgrList = await ask(api, mgrTok, 'إيه الموافقات المعلقة؟');
    assert.equal(mgrList.rich.totalCount, 2);
    assert.equal(mgrList.rich.totalBase, 7000);

    const fdmList = await ask(api, fdmTok, 'إيه الموافقات المعلقة؟');
    assert.equal(fdmList.rich.scope, 'own');
    assert.equal(fdmList.rich.totalCount, 1);
    assert.equal(fdmList.rich.rows[0].requestNumber, 'APR-2026-0003');
    assert.match(String(fdmList.answer), /معلقاتك أنت بس/);

    // The seed APR-2026-0001 belongs to reception — the front-desk
    // manager may not open it (§7.5), with no numbers in the refusal.
    const fdmDetail = await ask(api, fdmTok, 'الموافقة APR-2026-0001 دي بتاعت إيه؟');
    assert.equal(fdmDetail.refused, true);
    assert.equal(fdmDetail.rich, null);
    assert.doesNotMatch(String(fdmDetail.answer), /2,000/);
    assert.doesNotMatch(String(fdmDetail.answer), /APR-2026-0001/);

    const mgrDetail = await ask(api, mgrTok, 'الموافقة APR-2026-0003 دي بتاعت إيه؟');
    assert.equal(mgrDetail.refused, false);
    assert.equal(mgrDetail.rich.detail.requestNumber, 'APR-2026-0003');
    assert.equal(mgrDetail.rich.detail.amount, 5000);
  } finally {
    await close();
  }
});

test('live: flags + urgency — old (7d), blocks-checkout (BK-2026-0003), largest (50,000)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    // Oldest first in the list needs distinct timestamps: old 7d ago,
    // blocks-checkout 2h ago, large 1h ago (seed APR-2026-0001 is now).
    plantApproval({
      number: 'APR-2026-0004', op: 'EXPENSE_PAYMENT', amount: 3000,
      reason: 'صيانة طارئة', requestedBy: 'manager', requestedAt: utcTs(7)
    });
    plantApproval({
      number: 'APR-2026-0005', op: 'PAYMENT_RECEIPT', amount: 1500,
      bookingNumber: 'BK-2026-0003', reason: 'تحصيل باقي إقامة غرفة 201',
      requestedBy: 'reception', requestedAt: utcTs(0, 2)
    });
    plantApproval({
      number: 'APR-2026-0006', op: 'EXPENSE_PAYMENT', amount: 50000,
      reason: 'شراء أجهزة', requestedBy: 'manager', requestedAt: utcTs(0, 1)
    });
    const token = await loginAs(api, 'manager');

    const list = await ask(api, token, 'إيه الموافقات المعلقة؟');
    assert.equal(list.rich.totalCount, 4);
    assert.equal(list.rich.totalBase, 56500);
    assert.deepEqual(
      list.rich.rows.map((r: any) => r.requestNumber),
      ['APR-2026-0004', 'APR-2026-0005', 'APR-2026-0006', 'APR-2026-0001']
    );
    const byNumber = Object.fromEntries(list.rich.rows.map((r: any) => [r.requestNumber, r]));
    assert.equal(byNumber['APR-2026-0004'].ageDays, 7);
    assert.ok(byNumber['APR-2026-0004'].flags.includes('old'));
    assert.ok(!byNumber['APR-2026-0004'].flags.includes('largest'));
    assert.equal(byNumber['APR-2026-0005'].blocksCheckout, true);
    assert.ok(byNumber['APR-2026-0005'].flags.includes('blocks_checkout'));
    // Checkout date comes from the live stay row (never assume the
    // UTC/Cairo date — the known 00:00–02:00 EET flake window).
    const bk3 = bookingRow('BK-2026-0003');
    const stay3 = getDb().prepare('SELECT check_out_date FROM stays WHERE id = ?').get(bk3.stayId) as { check_out_date: string };
    assert.equal(byNumber['APR-2026-0005'].checkoutDate, stay3.check_out_date);
    assert.ok(byNumber['APR-2026-0006'].flags.includes('largest'));
    assert.ok(!byNumber['APR-2026-0001'].flags.includes('largest'));
    assert.match(String(list.answer), /تحجب مغادرة/);
    assert.match(String(list.answer), /56,500\.00 EGP/);

    const urgent = await ask(api, token, 'إيه أهم موافقة معلقة؟');
    assert.equal(urgent.rich.urgent.requestNumber, 'APR-2026-0005');
    assert.match(String(urgent.rich.urgentReason), /تحجب مغادرة/);
    assert.match(String(urgent.answer), /مغادر النهاردة/);
  } finally {
    await close();
  }
});

test('live: by-requester with two requesters — counts and totals per requester', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantApproval({
      number: 'APR-2026-0004', op: 'EXPENSE_PAYMENT', amount: 3000,
      reason: 'صيانة طارئة', requestedBy: 'manager', requestedAt: utcTs(7)
    });
    plantApproval({
      number: 'APR-2026-0005', op: 'PAYMENT_RECEIPT', amount: 1500,
      bookingNumber: 'BK-2026-0003', reason: 'تحصيل باقي إقامة غرفة 201',
      requestedBy: 'reception', requestedAt: utcTs(0, 2)
    });
    plantApproval({
      number: 'APR-2026-0006', op: 'EXPENSE_PAYMENT', amount: 50000,
      reason: 'شراء أجهزة', requestedBy: 'manager', requestedAt: utcTs(0, 1)
    });
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'الموافقات المعلقة من مين؟');
    assert.equal(res.rich.groups.length, 2);
    const byName = Object.fromEntries(res.rich.groups.map((g: any) => [g.requesterName, g]));
    const mgrGroup = Object.values(byName).find((g: any) => /طارق منصور/.test(g.requesterName)) as any;
    const recGroup = Object.values(byName).find((g: any) => /عمر خالد/.test(g.requesterName)) as any;
    assert.equal(mgrGroup.count, 2);
    assert.equal(mgrGroup.totalBase, 53000);
    assert.equal(mgrGroup.oldestRequestNumber, 'APR-2026-0004');
    assert.equal(mgrGroup.oldestAgeDays, 7);
    assert.equal(recGroup.count, 2);
    assert.equal(recGroup.totalBase, 3500);
  } finally {
    await close();
  }
});

test('live: buffet detail — the full order list, item by item', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const number = plantBuffetApproval();
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, `الموافقة ${number} دي بتاعت إيه؟`);
    assert.equal(res.intent, 'appr_detail');
    const d = res.rich.detail;
    assert.equal(d.kind, 'BUFFET_COLLECTION');
    assert.equal(d.amount, 655);
    assert.equal(d.buffet.collectionNumber, 'PAY-TEST-BUF-1');
    assert.equal(d.buffet.ordersCount, 1);
    assert.equal(d.buffet.ordersTotal, 655);
    const order = d.buffet.orders[0];
    assert.equal(order.orderNumber, 'FB-TEST-0001');
    assert.match(order.guestName, /خالد منصور/);
    assert.equal(order.roomNumber, '101');
    assert.equal(order.orderTotal, 655);
    assert.equal(order.items.length, 2);
    assert.deepEqual(order.items[0], { name: 'وجبة دجاج مشوي مع أرز بسمتي', qty: 2, unitPrice: 290, total: 580 });
    assert.deepEqual(order.items[1], { name: 'إسبريسو دبل', qty: 1, unitPrice: 75, total: 75 });
    assert.match(String(res.answer), /وجبة دجاج مشوي مع أرز بسمتي × 2/);
    assert.match(String(res.answer), /580\.00 EGP/);
    assert.match(String(res.answer), /إسبريسو دبل/);
    assert.match(String(res.answer), /655\.00 EGP/);
  } finally {
    await close();
  }
});

test('live: payroll detail is salary-safe — count + total only, no employee lines', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const number = plantPayrollApproval();
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, `الموافقة ${number} دي بتاعت إيه؟`);
    assert.equal(res.intent, 'appr_detail');
    const d = res.rich.detail;
    assert.equal(d.kind, 'PAYROLL_RUN');
    assert.deepEqual(d.payroll, { runNumber: 'PAY-2026-0001', period: '2026-12', employeeCount: 2, totalNet: 17300 });
    // No per-employee salary lines anywhere in the structured payload.
    assert.equal((d as any).employees, undefined);
    assert.doesNotMatch(JSON.stringify(res.rich), /فاطمة السيد/);
    assert.doesNotMatch(JSON.stringify(res.rich), /9,500/);
    assert.doesNotMatch(String(res.answer), /فاطمة السيد/);
    assert.doesNotMatch(String(res.answer), /9,500/);
    assert.match(String(res.answer), /17,300\.00 EGP/);
  } finally {
    await close();
  }
});

test('live: greeting is role-scoped (manager examples only)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const res = await ask(api, token, 'أهلًا');
    assert.equal(res.intent, 'greeting');
    assert.match(String(res.answer), /إيه أخبار النهاردة؟/);
    assert.match(String(res.answer), /حسب ما علمتني|علّمتني|تعليم المدير/);
  } finally {
    await close();
  }
});
