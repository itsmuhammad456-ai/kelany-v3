import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Approvals Center — detail endpoint (§3), list filters (§7.3) and
 * employee filter + visibility (§7.5). Every test boots its own
 * FRESH-SEED app+DB. Base currency EGP.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-appr-detail-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  // Legacy advance scenarios predate the earned-days cap (migration
  // 060, covered in advance_earned_cap.test.ts) — cap off here.
  {
    const db0 = getDb();
    const pid0 = (db0.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id;
    db0.prepare(`INSERT INTO hotel_settings (property_id, setting_key, setting_value) VALUES (?, 'hr_advance_earned_cap_enabled', '0')
      ON CONFLICT(property_id, setting_key) DO UPDATE SET setting_value = '0'`).run(pid0);
  }
  const server = http.createServer(app);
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
    let json: Record<string, unknown> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };
}

type Api = ReturnType<typeof makeApi>;

async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

function pid(): number {
  return (getDb().prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id;
}

function seedFxRate(from: string, to: string, rate: number): void {
  getDb()
    .prepare(
      `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at)
       VALUES (?, ?, ?, ?, 'test-seed', datetime('now'))`
    )
    .run(pid(), from, to, rate);
}

async function recordPayment(
  api: Api,
  token: string,
  amount: number,
  key: string,
  extra: Record<string, unknown> = {}
): Promise<number> {
  const res = await api('/api/payments', {
    method: 'POST',
    token,
    headers: { 'Idempotency-Key': key },
    body: { bookingId: 1, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount, notes: 'detail test payment', ...extra }
  });
  assert.equal(res.status, 201, `Payment record failed: ${JSON.stringify(res.json)}`);
  return Number(res.json.approvalRequestId);
}

async function decide(api: Api, token: string, approvalId: number, decision = 'APPROVED', reason = 'test decision') {
  return api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token, body: { decision, reason } });
}

async function detail(api: Api, token: string, approvalId: number) {
  return api(`/api/approvals/${approvalId}/detail`, { token });
}

function bookingDue(api: Api, token: string, bookingId = 1) {
  return api(`/api/reservations/bookings/${bookingId}`, { token }).then(
    (r) => Number((r.json.financials as { balanceDue: number }).balanceDue)
  );
}

async function checkedInBooking(api: Api, recToken: string, roomIndex = 0, nights = 2) {
  const base = Date.now();
  const today = new Date(base).toISOString().slice(0, 10);
  const d2 = new Date(base + nights * 86400000).toISOString().slice(0, 10);
  const avail = await api(`/api/reservations/availability?checkInDate=${today}&checkOutDate=${d2}`, { token: recToken });
  assert.equal(avail.status, 200);
  const rooms = avail.json.rooms as Array<{ id: number }>;
  const bkRes = await api('/api/reservations/bookings', {
    method: 'POST',
    token: recToken,
    body: { primaryGuestId: 1, stays: [{ roomId: rooms[roomIndex].id, checkInDate: today, checkOutDate: d2, guestIds: [1] }] }
  });
  assert.equal(bkRes.status, 201, JSON.stringify(bkRes.json));
  const bookingId = Number(bkRes.json.bookingId);
  const stays = bkRes.json.stays as Array<{ id: number }>;
  const ci = await api(`/api/reservations/stays/${stays[0].id}/check-in`, { method: 'POST', token: recToken, body: {} });
  assert.equal(ci.status, 200, JSON.stringify(ci.json));
  return { bookingId, stayId: stays[0].id };
}

function cashContainerId(kind: string): number {
  const row = getDb()
    .prepare(`SELECT id FROM cash_containers WHERE kind = ? AND currency = 'EGP' ORDER BY id LIMIT 1`)
    .get(kind) as { id: number } | undefined;
  assert.ok(row, `no ${kind} EGP container in seed`);
  return row.id;
}

async function createEmployee(api: Api, hrToken: string): Promise<number> {
  const res = await api('/api/hr/employees', {
    method: 'POST',
    token: hrToken,
    body: {
      employeeCode: 'EMP-D1',
      fullName: 'اختبار التفاصيل',
      department: 'الاستقبال',
      jobTitle: 'موظف استقبال',
      hireDate: '2026-11-01',
      baseSalary: 6000,
      shiftName: 'MORNING',
      allowances: [{ key: 'transport', label_ar: 'بدل انتقال', amount: 500 }],
      salaryEffectiveFrom: '2026-11-01'
    }
  });
  assert.equal(res.status, 201, `Create employee failed: ${JSON.stringify(res.json)}`);
  return Number((res.json.employee as { id: number }).id);
}

test('migration 040: REVERSED in status CHECKs + reversal columns on approval_requests', async () => {
  const { close } = await bootFresh();
  try {
    const db = getDb();
    for (const t of ['approval_requests', 'payments', 'expenses', 'employee_advances']) {
      const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(t) as { sql: string };
      assert.ok(row.sql.includes("'REVERSED'"), `${t} CHECK must accept REVERSED`);
    }
    const cols = db.prepare('PRAGMA table_info(approval_requests)').all() as Array<{ name: string }>;
    for (const c of ['reversed_at', 'reversed_by', 'reversal_reason', 'reversal_journal_entry_id']) {
      assert.ok(cols.some((x) => x.name === c), `approval_requests missing ${c}`);
    }
  } finally {
    await close();
  }
});

test('BOOKING_PAYMENT with FX: USD 100 @ 50 → 5000 EGP, due drops by the booking amount', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const rec = await loginAs(api, 'reception');
    seedFxRate('USD', 'EGP', 50);
    // Fixture updated QA 2026-12-25: seed booking 1 is CHANNEL_COLLECTED
    // and the double-collect guard (Batch A, 2026-12-22) rightly caps a
    // guest payment there at guestDue (3400: direct extension + services)
    // — a 5000 guest payment on it is now refused 409
    // CHANNEL_COLLECTED_DOUBLE_COLLECT, by design. The FX detail flow
    // therefore runs on a fresh DIRECT booking (4 nights, due > 5000);
    // the guard itself is covered in critical_guards_batch_a.test.ts.
    const { bookingId } = await checkedInBooking(api, rec, 0, 4);
    const dueBefore = await bookingDue(api, admin, bookingId);
    assert.ok(dueBefore > 5000, `direct booking due ${dueBefore} must exceed the 5000 payment`);
    // A manual FX rate needs the fx-override permission (manager/admin) —
    // reception cannot pass exchangeRate explicitly.
    const mgr = await loginAs(api, 'manager');
    // QA29 (098): USD collects into the USD container, never converted
    // into the EGP till — the fixture picks the linked USD pot.
    const usdContainer = getDb().prepare("SELECT id FROM cash_containers WHERE code = 'CNT-USD-CASH'").get() as { id: number };
    const approvalId = await recordPayment(api, mgr, 5000, 'det-fx-1', {
      bookingId,
      currency: 'USD',
      originalAmount: 100,
      exchangeRate: 50,
      containerId: usdContainer.id
    });
    const res = await detail(api, admin, approvalId);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const d = res.json.detail as Record<string, Record<string, unknown>>;
    assert.equal(d.kind, 'BOOKING_PAYMENT');
    assert.equal((d.payment as Record<string, unknown>).currency, 'USD');
    assert.equal((d.payment as Record<string, unknown>).fx_rate, 50);
    assert.equal((d.payment as Record<string, unknown>).amount, 5000);
    assert.match(String((d.booking as Record<string, unknown>).number), /^BK-/);
    assert.ok(Number((d.booking as Record<string, unknown>).due) > 0);
    const dec = await decide(api, admin, approvalId, 'APPROVED', 'FX verified');
    assert.equal(dec.status, 200, JSON.stringify(dec.json));
    assert.equal(await bookingDue(api, admin, bookingId), dueBefore - 5000, 'due must drop by the frozen booking amount 5000');
  } finally {
    await close();
  }
});

test('BOOKING_PAYMENT plain EGP: booking block + payment block', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const rec = await loginAs(api, 'reception');
    const approvalId = await recordPayment(api, rec, 1000, 'det-egp-1');
    const res = await detail(api, admin, approvalId);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const req = res.json.request as Record<string, unknown>;
    const d = res.json.detail as Record<string, Record<string, unknown>>;
    assert.equal(d.kind, 'BOOKING_PAYMENT');
    assert.equal(req.request_number, (res.json.request as Record<string, unknown>).request_number);
    assert.equal(req.status, 'PENDING_APPROVAL');
    assert.equal((d.payment as Record<string, unknown>).method, 'CASH');
    assert.equal((d.payment as Record<string, unknown>).amount, 1000);
    assert.equal((d.booking as Record<string, unknown>).number, 'BK-2026-0001');
    assert.ok(((d.booking as Record<string, unknown>).guest_name as string).length > 0);
    assert.ok(Number((d.booking as Record<string, unknown>).total) > 0);
  } finally {
    await close();
  }
});

test('BUFFET_COLLECTION: two per-order payments, each detail lists its order + lines, orders_total = allocation', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const fb = await loginAs(api, 'buffet');
    const admin = await loginAs(api, 'admin');
    const { bookingId, stayId } = await checkedInBooking(api, rec);
    const containerId = cashContainerId('CASH');
    const approvals: number[] = [];
    for (let i = 0; i < 2; i++) {
      const o = await api('/api/fb/orders', {
        method: 'POST',
        token: fb,
        headers: { 'Idempotency-Key': `det-fb-ord-${i}` },
        body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
      });
      assert.equal(o.status, 201, JSON.stringify(o.json));
      const orderId = Number(o.json.orderId);
      assert.equal(Number(o.json.totalAmount), 290);
      const pay = await api(`/api/fb/orders/${orderId}/pay`, {
        method: 'POST',
        token: fb,
        headers: { 'Idempotency-Key': `det-fb-pay-${i}` },
        body: { amount: 200, containerId, paymentMethod: 'CASH' }
      });
      assert.equal(pay.status, 201, JSON.stringify(pay.json));
      const row = getDb().prepare('SELECT approval_request_id FROM payments WHERE pos_order_id = ?').get(orderId) as {
        approval_request_id: number;
      };
      approvals.push(Number(row.approval_request_id));
    }
    let sum = 0;
    for (const approvalId of approvals) {
      const res = await detail(api, admin, approvalId);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      const d = res.json.detail as Record<string, Record<string, unknown>>;
      assert.equal(d.kind, 'BUFFET_COLLECTION');
      const buffet = d.buffet as unknown as {
        orders: Array<{ order_number: string; items: Array<{ name: string; qty: number; unit_price: number; total: number }>; order_total: number }>;
        orders_total: number;
        orders_count: number;
      };
      assert.equal(buffet.orders_count, 1);
      assert.equal(buffet.orders[0].order_total, 290);
      assert.equal(buffet.orders[0].items.length, 1);
      assert.equal(buffet.orders[0].items[0].total, 290);
      assert.equal(buffet.orders_total, 200, 'orders_total must equal the collection (allocation), not the order total');
      sum += buffet.orders_total;
    }
    assert.equal(sum, 400, 'both allocations together = 400 collected');
  } finally {
    await close();
  }
});

test('BUFFET_COLLECTION via card pay: one collective payment splits per order, allocations sum to the card amount', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const fb = await loginAs(api, 'buffet');
    const admin = await loginAs(api, 'admin');
    const { bookingId, stayId } = await checkedInBooking(api, rec);
    for (let i = 0; i < 2; i++) {
      const o = await api('/api/fb/orders', {
        method: 'POST',
        token: fb,
        headers: { 'Idempotency-Key': `det-card-ord-${i}` },
        body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
      });
      assert.equal(o.status, 201, JSON.stringify(o.json));
    }
    const pay = await api(`/api/fb/cards/${bookingId}/pay`, {
      method: 'POST',
      token: fb,
      headers: { 'Idempotency-Key': 'det-card-pay-1' },
      body: { amount: 580, containerId: cashContainerId('CASH'), paymentMethod: 'CASH' }
    });
    assert.equal(pay.status, 201, JSON.stringify(pay.json));
    assert.equal((pay.json.allocations as Array<unknown>).length, 2);
    const rows = getDb()
      .prepare('SELECT approval_request_id FROM payments WHERE booking_id = ? AND pos_order_id IS NOT NULL ORDER BY id')
      .all(bookingId) as Array<{ approval_request_id: number }>;
    assert.equal(rows.length, 2);
    let sum = 0;
    for (const r of rows) {
      const res = await detail(api, admin, Number(r.approval_request_id));
      assert.equal((res.json.detail as Record<string, unknown>).kind, 'BUFFET_COLLECTION');
      sum += Number(((res.json.detail as Record<string, unknown>).buffet as Record<string, number>).orders_total);
    }
    assert.equal(sum, 580, 'per-order allocations must sum to the collective card amount');
  } finally {
    await close();
  }
});

test('EXPENSE: with receipt vs no-receipt reason', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const treasurer = await loginAs(api, 'treasurer');
    const db = getDb();
    const cat = db.prepare("SELECT id FROM expense_categories WHERE section = 'OPERATIONS' LIMIT 1").get() as { id: number };
    assert.ok(cat, 'no OPERATIONS expense category in seed');
    const today = new Date().toISOString().slice(0, 10);
    const withReceipt = await api('/api/expenses', {
      method: 'POST',
      token: treasurer,
      headers: { 'Idempotency-Key': 'det-exp-rec-1' },
      body: { section: 'OPERATIONS', categoryId: cat.id, amount: 200, containerId: cashContainerId('CASH'), payee: 'مورد اختبار', date: today, notes: 'exp test', receiptPath: 'uploads/test-receipt.jpg' }
    });
    assert.equal(withReceipt.status, 201, JSON.stringify(withReceipt.json));
    const exp1 = (withReceipt.json.expense as Record<string, unknown>);
    const res1 = await detail(api, admin, Number(exp1.approval_request_id));
    assert.equal((res1.json.detail as Record<string, unknown>).kind, 'EXPENSE');
    const e1 = (res1.json.detail as Record<string, Record<string, unknown>>).expense as Record<string, unknown>;
    assert.equal(e1.receipt_url, 'uploads/test-receipt.jpg');
    assert.ok((e1.category as string).length > 0);

    const noReceipt = await api('/api/expenses', {
      method: 'POST',
      token: treasurer,
      headers: { 'Idempotency-Key': 'det-exp-norec-1' },
      body: { section: 'OPERATIONS', categoryId: cat.id, amount: 150, containerId: cashContainerId('CASH'), payee: 'بائع متجول', date: today, notes: 'exp test 2', noReceiptReason: 'لا يوجد إيصال ورقي من البائع' }
    });
    assert.equal(noReceipt.status, 201, JSON.stringify(noReceipt.json));
    const exp2 = (noReceipt.json.expense as Record<string, unknown>);
    const res2 = await detail(api, admin, Number(exp2.approval_request_id));
    const e2 = (res2.json.detail as Record<string, Record<string, unknown>>).expense as Record<string, unknown>;
    assert.equal(e2.receipt_url, null);
    assert.equal(e2.no_receipt_reason, 'لا يوجد إيصال ورقي من البائع');
  } finally {
    await close();
  }
});

test('EXCHANGE: FOREIGN_TO_BASE USD 100 @ 50 → 5000 EGP', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const rec = await loginAs(api, 'reception');
    seedFxRate('USD', 'EGP', 50);
    const res = await api('/api/frontdesk/exchange', {
      method: 'POST',
      token: rec,
      headers: { 'Idempotency-Key': 'det-exch-1' },
      body: { guestName: 'ضيف اختبار', direction: 'FOREIGN_TO_BASE', foreignCurrency: 'USD', foreignAmount: 100, approvalMethod: 'SYSTEM' }
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const approvalId = Number(res.json.approvalRequestId);
    const det = await detail(api, admin, approvalId);
    assert.equal(det.status, 200, JSON.stringify(det.json));
    const d = det.json.detail as Record<string, Record<string, unknown>>;
    assert.equal(d.kind, 'EXCHANGE');
    const ex = d.exchange as Record<string, unknown>;
    assert.equal(ex.from_amount, 100);
    assert.equal(ex.from_currency, 'USD');
    assert.equal(ex.to_amount, 5000);
    assert.equal(ex.to_currency, 'EGP');
    assert.equal(ex.rate, 50);
    assert.ok((ex.voucher_number as string).length > 0);
  } finally {
    await close();
  }
});

test('ADVANCE: employee, amount, installments, voucher', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const hr = await loginAs(api, 'hr');
    const empId = await createEmployee(api, hr);
    const res = await api('/api/hr/advances', {
      method: 'POST',
      token: hr,
      body: { employeeId: empId, amount: 1000, installments: 2, reason: 'سلفة اختبار' }
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const det = await detail(api, admin, Number(res.json.approvalRequestId));
    assert.equal(det.status, 200, JSON.stringify(det.json));
    const d = det.json.detail as Record<string, Record<string, unknown>>;
    assert.equal(d.kind, 'ADVANCE');
    const adv = d.advance as Record<string, unknown>;
    assert.equal(adv.employee_name, 'اختبار التفاصيل');
    assert.equal(adv.amount, 1000);
    assert.equal(adv.installments, 2);
    assert.ok((adv.voucher_number as string).startsWith('ADV-'));
  } finally {
    await close();
  }
});

test('PAYROLL_RUN: employees breakdown + total_net', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const hr = await loginAs(api, 'hr');
    const empId = await createEmployee(api, hr);
    const runRes = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, body: { periodMonth: '2026-11' } });
    assert.equal(runRes.status, 201, JSON.stringify(runRes.json));
    const run = runRes.json.run as { id: number };
    const recomp = await api(`/api/hr/payroll/runs/${run.id}/recompute`, { method: 'POST', token: hr });
    assert.equal(recomp.status, 200, JSON.stringify(recomp.json));
    const sub = await api(`/api/hr/payroll/runs/${run.id}/submit`, { method: 'POST', token: hr });
    assert.equal(sub.status, 200, JSON.stringify(sub.json));
    const det = await detail(api, admin, Number(sub.json.approvalRequestId));
    assert.equal(det.status, 200, JSON.stringify(det.json));
    const d = det.json.detail as Record<string, Record<string, unknown>>;
    assert.equal(d.kind, 'PAYROLL_RUN');
    const payroll = d.payroll as unknown as { employees: Array<{ name: string; net: number }>; total_net: number; period: string };
    assert.equal(payroll.period, '2026-11');
    // Expected values come from the run's own lines (the source of truth),
    // not from a hard-coded salary — attendance math may adjust the net.
    const dbLines = getDb()
      .prepare(`SELECT e.full_name, pe.net_salary FROM payroll_entries pe JOIN employees e ON e.id = pe.employee_id WHERE pe.run_id = ? AND (pe.excluded IS NULL OR pe.excluded = 0) ORDER BY e.id`)
      .all(run.id) as Array<{ full_name: string; net_salary: number }>;
    assert.ok(dbLines.length >= 1, 'run must have at least one line');
    assert.equal(payroll.employees.length, dbLines.length);
    assert.equal(payroll.employees[0].name, dbLines[0].full_name);
    assert.equal(payroll.employees[0].net, dbLines[0].net_salary);
    assert.equal(payroll.total_net, dbLines.reduce((s, l) => s + Number(l.net_salary), 0));
  } finally {
    await close();
  }
});

test('SHIFT_RECEIVE: shift totals from the envelope snapshot', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const db = getDb();
    const shiftId = Number(
      db
        .prepare(
          `INSERT INTO fd_shifts (property_id, shift_number, shift_name, shift_date, cash_box_id, status, opened_by, expected_cash, counted_cash, variance, method_breakdown_json)
           VALUES (?, 'SH-TEST-1', 'MORNING', date('now'), 2, 'CLOSED', 1, 1000, 990, -10, ?)`
        )
        .run(pid(), JSON.stringify({ buckets: [{ labelAr: 'نقدي', net: 1000 }], baseCurrency: 'EGP' })).lastInsertRowid
    );
    const apprId = Number(
      db
        .prepare(
          `INSERT INTO approval_requests (property_id, request_number, operation_type, entity_type, entity_id, amount, currency, reason, payload_json, attachments_json, status, requested_by)
           VALUES (?, 'APR-TEST-SHIFT', 'SHIFT_RECEIVE', 'FD_SHIFT', ?, 1000, 'EGP', 'استلام وردية اختبار', ?, '[]', 'PENDING_APPROVAL', 1)`
        )
        .run(pid(), String(shiftId), JSON.stringify({ shiftId })).lastInsertRowid
    );
    const res = await detail(api, admin, apprId);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    const d = res.json.detail as Record<string, Record<string, unknown>>;
    assert.equal(d.kind, 'SHIFT_RECEIVE');
    const shift = d.shift as Record<string, unknown>;
    assert.equal(shift.total_expected, 1000);
    assert.equal(shift.total_counted, 990);
    assert.equal(shift.total_difference, -10);
    assert.equal((shift.lines as Array<unknown>).length, 1);
  } finally {
    await close();
  }
});

test('DISCOUNT / REFUND / CANCEL_FEE / MANUAL_JOURNAL / GENERIC kinds', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const accountant = await loginAs(api, 'accountant');

    // Discount via the generic request endpoint (no decide — detail only).
    const disc = await api('/api/approvals/request', {
      method: 'POST',
      token: mgr,
      body: { operationType: 'EXCEPTIONAL_DISCOUNT', entityType: 'BOOKING', entityId: 1, bookingId: 1, guestId: 1, amount: 500, reason: 'خصم اختبار', payload: { bookingId: 1 } }
    });
    assert.equal(disc.status, 201, JSON.stringify(disc.json));
    const discDet = await detail(api, admin, Number(disc.json.id));
    assert.equal((discDet.json.detail as Record<string, unknown>).kind, 'DISCOUNT');
    assert.equal(((discDet.json.detail as Record<string, Record<string, unknown>>).discount as Record<string, unknown>).discount, 500);

    // Refund payment. QA29: a refund may not exceed collected, so the
    // booking first collects (and the manager approves) the 300.
    const collectId = await recordPayment(api, rec, 300, 'det-refund-collect-1', {});
    const collectDec = await decide(api, admin, collectId, 'APPROVED', 'collected before refund');
    assert.equal(collectDec.status, 200, JSON.stringify(collectDec.json));
    const refundId = await recordPayment(api, rec, 300, 'det-refund-1', { direction: 'REFUND' });
    const refDet = await detail(api, admin, refundId);
    assert.equal((refDet.json.detail as Record<string, unknown>).kind, 'REFUND');
    assert.equal(((refDet.json.detail as Record<string, Record<string, unknown>>).refund as Record<string, unknown>).amount, 300);

    // QA 2026-12-27: cancel-fee requests are built by the cancel
    // route only — forging one via the generic endpoint is refused.
    const forged = await api('/api/approvals/request', {
      method: 'POST',
      token: rec,
      body: { operationType: 'BOOKING_CANCEL_FEE', entityType: 'STAY', entityId: 1, bookingId: 1, guestId: 1, amount: 300, reason: 'رسوم إلغاء اختبار', payload: { bookingId: 1, requestedFee: 300, policyFee: 500 } }
    });
    assert.equal(forged.status, 403, JSON.stringify(forged.json));
    // Detail rendering still covered with a directly-seeded request
    // (the shape the cancel route creates).
    const adminId = (getDb().prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number }).id;
    const seeded = getDb().prepare(
      `INSERT INTO approval_requests (property_id, request_number, operation_type, entity_type, entity_id, booking_id, guest_id, amount, currency, reason, payload_json, status, requested_by)
       VALUES (?, 'QA27-DET-CANCEL', 'BOOKING_CANCEL_FEE', 'STAY', '1', 1, 1, 300, 'EGP', 'رسوم إلغاء اختبار', ?, 'PENDING_APPROVAL', ?)`
    ).run(pid(), JSON.stringify({ bookingId: 1, requestedFee: 300, policyFee: 500 }), adminId);
    const cancelDet = await detail(api, admin, Number(seeded.lastInsertRowid));
    assert.equal((cancelDet.json.detail as Record<string, unknown>).kind, 'CANCEL_FEE');
    assert.equal(((cancelDet.json.detail as Record<string, Record<string, unknown>>).cancelFee as Record<string, unknown>).fee, 300);

    // Manual journal: accountant drafts, detail shows its lines.
    const coa = getDb().prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND is_postable = 1 ORDER BY id LIMIT 2').all(pid()) as Array<{ id: number }>;
    assert.equal(coa.length, 2);
    const je = await api('/api/accounting/journals', {
      method: 'POST',
      token: accountant,
      headers: { 'Idempotency-Key': 'det-je-1' },
      body: { description: 'قيد يدوي اختبار', lines: [{ accountId: coa[0].id, debit: 100, credit: 0 }, { accountId: coa[1].id, debit: 0, credit: 100 }] }
    });
    assert.equal(je.status, 201, JSON.stringify(je.json));
    const jeDet = await detail(api, admin, Number(je.json.approvalRequestId));
    assert.equal((jeDet.json.detail as Record<string, unknown>).kind, 'MANUAL_JOURNAL');
    assert.equal((((jeDet.json.detail as Record<string, Record<string, unknown>>).journal as Record<string, Array<unknown>>).lines as Array<unknown>).length, 2);

    // GENERIC fallback for an unknown type.
    const generic = await api('/api/approvals/request', {
      method: 'POST',
      token: mgr,
      body: { operationType: 'CUSTOM_OP', entityType: 'GENERAL', entityId: '0', amount: 10, reason: 'نوع غير معروف', payload: {} }
    });
    assert.equal(generic.status, 201, JSON.stringify(generic.json));
    const genDet = await detail(api, admin, Number(generic.json.id));
    assert.equal((genDet.json.detail as Record<string, unknown>).kind, 'GENERIC');
    assert.ok(((genDet.json.detail as Record<string, unknown>).unresolved_note as string).length > 0);
  } finally {
    await close();
  }
});

test('403 without approvals.view; 404 for unknown id; §7.5 non-manager cannot open another requester detail', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const rec = await loginAs(api, 'reception');
    const accountant = await loginAs(api, 'accountant');
    const approvalId = await recordPayment(api, rec, 100, 'det-403-1');
    const noPerm = await detail(api, rec, approvalId);
    assert.equal(noPerm.status, 403, 'receptionist has no approvals.view');
    const missing = await detail(api, admin, 999999);
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error, 'NOT_FOUND');
    const other = await detail(api, accountant, approvalId);
    assert.equal(other.status, 403, 'accountant may not open a receptionist request detail');
    const own = await detail(api, admin, approvalId);
    assert.equal(own.status, 200);
  } finally {
    await close();
  }
});

test('filters §7.3 + §7.5: status/direction/method/source/date/employee, combos, requesters, forced self-view', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const fb = await loginAs(api, 'buffet');
    const accountant = await loginAs(api, 'accountant');
    const recUser = getDb().prepare("SELECT id FROM users WHERE username = 'reception'").get() as { id: number };
    const mgrUser = getDb().prepare("SELECT id FROM users WHERE username = 'manager'").get() as { id: number };

    // Two booking payments (rec + mgr) + one buffet payment (fb via per-order pay).
    await recordPayment(api, rec, 100, 'det-f-rec-1');
    await recordPayment(api, mgr, 200, 'det-f-mgr-1');
    const { bookingId, stayId } = await checkedInBooking(api, rec);
    const o = await api('/api/fb/orders', {
      method: 'POST',
      token: fb,
      headers: { 'Idempotency-Key': 'det-f-fb-ord' },
      body: { orderType: 'ROOM_CHARGE', bookingId, stayId, items: [{ menuItemId: 1, quantity: 1 }] }
    });
    assert.equal(o.status, 201, JSON.stringify(o.json));
    const pay = await api(`/api/fb/orders/${Number(o.json.orderId)}/pay`, {
      method: 'POST',
      token: fb,
      headers: { 'Idempotency-Key': 'det-f-fb-pay' },
      body: { amount: 100, containerId: cashContainerId('CASH'), paymentMethod: 'CASH' }
    });
    assert.equal(pay.status, 201, JSON.stringify(pay.json));

    const list = async (token: string, q: string) => {
      const r = await api(`/api/approvals${q}`, { token });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      return r.json.approvals as Array<Record<string, unknown>>;
    };
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);

    // The seeded DB already carries ONE pending approval (APR-2026-0001:
    // CASH 2000 EGP deposit for BK-2026-0001, requested by reception).
    // Our three new approvals make four in total.
    const all = await list(admin, '');
    assert.equal(all.length, 4);
    assert.ok(all.every((r) => typeof r.source === 'string' && ['bookings', 'buffet', 'manual'].includes(String(r.source))));
    assert.equal(all.filter((r) => r.source === 'buffet').length, 1);
    assert.equal(all.filter((r) => r.source === 'bookings').length, 3);

    assert.equal((await list(admin, '?status=PENDING_APPROVAL')).length, 4);
    assert.equal((await list(admin, '?status=APPROVED')).length, 0);
    assert.equal((await list(admin, '?direction=INBOUND')).length, 4);
    assert.equal((await list(admin, '?direction=OUTBOUND')).length, 0);
    assert.equal((await list(admin, '?method=CASH')).length, 4);
    assert.equal((await list(admin, '?method=WALLET')).length, 0);
    assert.equal((await list(admin, '?source=buffet')).length, 1);
    assert.equal((await list(admin, '?source=bookings')).length, 3);
    assert.equal((await list(admin, `?from=${today}&to=${today}`)).length, 4);
    assert.equal((await list(admin, `?from=${tomorrow}`)).length, 0);
    // Two filters compose (AND).
    assert.equal((await list(admin, `?source=bookings&method=CASH`)).length, 3);
    assert.equal((await list(admin, `?source=buffet&method=CASH`)).length, 1);
    assert.equal((await list(admin, `?source=buffet&method=WALLET`)).length, 0);

    // Employee filter (manager): receptionist's rows only (seed + his payment).
    const byRec = await list(mgr, `?employee_ids=${recUser.id}`);
    assert.equal(byRec.length, 2);
    assert.ok(byRec.every((r) => r.requested_by === recUser.id));
    const byBoth = await list(mgr, `?employee_ids=${recUser.id},${mgrUser.id}`);
    assert.equal(byBoth.length, 3);
    // Employee + status compose.
    assert.equal((await list(mgr, `?employee_ids=${recUser.id}&status=PENDING_APPROVAL`)).length, 2);

    // Non-manager: list is forced to self; a foreign employee_ids is ignored silently.
    const accAll = await list(accountant, '');
    assert.equal(accAll.length, 0, 'accountant requested nothing, sees nothing');
    const accForced = await list(accountant, `?employee_ids=${recUser.id}`);
    assert.equal(accForced.length, 0, 'foreign employee_ids must be ignored for non-managers');

    // Requesters endpoint: object wrapper + shape.
    const reqs = await api('/api/approvals/requesters', { token: admin });
    assert.equal(reqs.status, 200, JSON.stringify(reqs.json));
    const requesters = reqs.json.requesters as Array<Record<string, unknown>>;
    assert.ok(requesters.length > 5);
    const adminRow = requesters.find((r) => r.username === 'admin');
    assert.ok(adminRow);
    assert.equal(adminRow.role_code, 'SYSTEM_ADMIN');
    assert.ok(typeof adminRow.name === 'string' && (adminRow.name as string).length > 0);
    const reqsNoPerm = await api('/api/approvals/requesters', { token: rec });
    assert.equal(reqsNoPerm.status, 403);
  } finally {
    await close();
  }
});
