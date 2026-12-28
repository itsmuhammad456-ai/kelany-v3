import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * QA torture round 2026-12-24 — إدارة «إقفال اليوم + تسليم الورديات».
 * Adversarial: every money path into a CLOSED business day, reopen
 * abuse, concurrent double close/reopen/handover/receive, count
 * type-confusion (null/string/bool/array/duplicates), sign-off
 * forgery attempts, preview→submit manipulation, custody accept
 * forgery. Fresh-seed app+DB per test, local only, marked test data.
 */

const SEED_PW = 'Kelany@2026';
let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-qa24-night-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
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
        try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup race */ }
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
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json };
  };
}
type Api = ReturnType<typeof makeApi>;

async function loginAs(api: Api, username: string, withShift = true): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: SEED_PW } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open
  // shift; withShift=false for tests that open/race shifts themselves.
  if (username === 'reception' && withShift) await api('/api/shifts/open', { method: 'POST', token: String(res.json.token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

const CONFIRM = { cashCounted: true, arrivalsReviewed: true, duesReviewed: true };
const OVERRIDE = 'سبب تجاوز واضح وموثّق لاختبار الإقفال التعجيزي';

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function userId(username: string): number {
  const row = getDb().prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: number };
  return Number(row.id);
}

function cashContainerId(): number {
  const row = getDb()
    .prepare(`SELECT id FROM cash_containers WHERE kind = 'CASH' AND currency = 'EGP' ORDER BY id LIMIT 1`)
    .get() as { id: number };
  return row.id;
}

async function review(api: Api, token: string, date?: string) {
  const res = await api(`/api/night-audit/review${date ? `?date=${date}` : ''}`, { token });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.review;
}

async function closeOwnShift(api: Api, token: string) {
  // Shift gate: receptionist opened his shift at login; night audit
  // rightly refuses to close a day over an open shift.
  const cur = await api('/api/shifts/current', { token });
  const id = cur.json.shift?.id;
  if (id) await api(`/api/shifts/${id}/close`, { method: 'POST', token, body: { countedCash: 0 } });
}

async function closeDay(api: Api, mgr: string, date: string) {
  const res = await api('/api/night-audit/close', {
    method: 'POST', token: mgr,
    body: { date, confirmations: CONFIRM, overrideReason: OVERRIDE }
  });
  assert.equal(res.status, 200, `close ${date}: ${JSON.stringify(res.json)}`);
  return res;
}

/** Second receptionist (same role/password hash as seed reception). */
function cloneReceptionist(username: string): number {
  const db = getDb();
  const src = db.prepare("SELECT * FROM users WHERE username = 'reception'").get() as Record<string, unknown>;
  const cols = Object.keys(src).filter((c) => c !== 'id');
  const vals = cols.map((c) => (c === 'username' ? username : c === 'full_name' ? `موظف اختبار ${username}` : src[c]));
  const res = db
    .prepare(`INSERT INTO users (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...(vals as never[]));
  return Number(res.lastInsertRowid);
}

// ------------------------------------------------------------------ T1
test('T1 close guards: fake calendar dates, future, confirmation type-confusion, giant notes, history limit garbage, 50x concurrent close + 20x concurrent reopen = exactly one winner', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const r = await review(api, mgr);
    const today = r.today as string;

    for (const bad of ['2026-02-31', '2026-04-31', '2026-13-01', '2026-00-10', '2026-01-00', 'garbage', '2026/01/01', '']) {
      const rev = await api(`/api/night-audit/review?date=${encodeURIComponent(bad)}`, { token: mgr });
      if (bad === '') continue; // empty = today by design
      assert.equal(rev.status, 400, `review date=${bad} must be 400, got ${rev.status}`);
      const cls = await api('/api/night-audit/close', {
        method: 'POST', token: mgr, body: { date: bad, confirmations: CONFIRM, overrideReason: OVERRIDE }
      });
      assert.equal(cls.status, 400, `close date=${bad} must be 400, got ${cls.status} ${JSON.stringify(cls.json)}`);
    }

    const future = await api('/api/night-audit/close', {
      method: 'POST', token: mgr,
      body: { date: addDays(today, 1), confirmations: CONFIRM, overrideReason: OVERRIDE }
    });
    assert.equal(future.status, 409, 'future day cannot close');

    for (const conf of [
      { cashCounted: 'true', arrivalsReviewed: true, duesReviewed: true },
      { cashCounted: 1, arrivalsReviewed: 1, duesReviewed: 1 },
      { cashCounted: true, arrivalsReviewed: true },
      null, 'yes', []
    ]) {
      const res = await api('/api/night-audit/close', {
        method: 'POST', token: mgr, body: { date: today, confirmations: conf, overrideReason: OVERRIDE }
      });
      assert.equal(res.status, 400, `confirmations=${JSON.stringify(conf)} must be 400, got ${res.status}`);
    }

    const giantNotes = await api('/api/night-audit/close', {
      method: 'POST', token: mgr,
      body: { date: today, confirmations: CONFIRM, overrideReason: OVERRIDE, notes: 'x'.repeat(100_000) }
    });
    assert.equal(giantNotes.status, 400, `giant notes must be refused, got ${giantNotes.status}`);

    const giantOverride = await api('/api/night-audit/close', {
      method: 'POST', token: mgr,
      body: { date: today, confirmations: CONFIRM, overrideReason: 'x'.repeat(100_000) }
    });
    assert.equal(giantOverride.status, 400, `giant override reason must be refused, got ${giantOverride.status}`);

    const histBad = await api('/api/night-audit/history?limit=abc', { token: mgr });
    assert.equal(histBad.status, 200, `history limit=abc must not 500, got ${histBad.status}`);
    const histNeg = await api('/api/night-audit/history?limit=-50', { token: mgr });
    assert.equal(histNeg.status, 200);

    // 50 concurrent closes of the same day: exactly one wins.
    const closes = await Promise.all(
      Array.from({ length: 50 }, () =>
        api('/api/night-audit/close', {
          method: 'POST', token: mgr,
          body: { date: today, confirmations: CONFIRM, overrideReason: OVERRIDE }
        })
      )
    );
    const wins = closes.filter((c) => c.status === 200).length;
    const conflicts = closes.filter((c) => c.status === 409).length;
    assert.equal(wins, 1, `exactly 1 of 50 concurrent closes may win, got ${wins} (statuses: ${closes.map((c) => c.status).join(',')})`);
    assert.equal(conflicts, 49, `49 losers must be 409, got ${conflicts}`);
    const auditClosed = getDb()
      .prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'NIGHT_AUDIT_CLOSED'")
      .get() as { c: number };
    assert.equal(auditClosed.c, 1, 'exactly one close audit row');

    // 20 concurrent reopens: exactly one wins.
    const reopens = await Promise.all(
      Array.from({ length: 20 }, () =>
        api('/api/night-audit/reopen', {
          method: 'POST', token: mgr,
          body: { date: today, reason: 'إعادة فتح متزامنة لاختبار التعجيز' }
        })
      )
    );
    assert.equal(reopens.filter((x) => x.status === 200).length, 1, 'exactly 1 of 20 concurrent reopens may win');
    assert.equal(reopens.filter((x) => x.status === 409).length, 19);
    const auditReopened = getDb()
      .prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'NIGHT_AUDIT_REOPENED'")
      .get() as { c: number };
    assert.equal(auditReopened.c, 1, 'exactly one reopen audit row');
  } finally { await close(); }
});

// ------------------------------------------------------------------ T2
test('T2 reopen abuse: non-manager, garbage/giant reason, reopening a day covered by a later close', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const fdMgr = await loginAs(api, 'fd_manager');
    const acct = await loginAs(api, 'accountant');
    const rec = await loginAs(api, 'reception');
    const r = await review(api, mgr);
    const today = r.today as string;
    const yesterday = addDays(today, -1);

    await closeOwnShift(api, rec);
    await closeDay(api, mgr, yesterday);
    await closeDay(api, mgr, today);

    // Covered by the later close: reopening yesterday first is a lie
    // (still locked) and silently unlocks it when today reopens.
    const covered = await api('/api/night-audit/reopen', {
      method: 'POST', token: mgr, body: { date: yesterday, reason: 'محاولة إعادة فتح يوم مغطى بإقفال لاحق' }
    });
    assert.equal(covered.status, 409, `reopen covered day must be 409, got ${covered.status} ${JSON.stringify(covered.json)}`);

    for (const [name, token] of [['fd_manager', fdMgr], ['accountant', acct], ['reception', rec]] as const) {
      const res = await api('/api/night-audit/reopen', {
        method: 'POST', token, body: { date: today, reason: 'سبب إعادة فتح من غير المدير للاختبار' }
      });
      assert.equal(res.status, 403, `${name} reopen must be 403, got ${res.status}`);
    }
    for (const reason of ['', '   ', 'قصير', '          x', 'x'.repeat(100_000)]) {
      const res = await api('/api/night-audit/reopen', {
        method: 'POST', token: mgr, body: { date: today, reason }
      });
      assert.equal(res.status, 400, `reopen reason len=${reason.length} must be 400, got ${res.status}`);
    }

    const okToday = await api('/api/night-audit/reopen', {
      method: 'POST', token: mgr, body: { date: today, reason: 'إعادة فتح اليوم أولًا بالترتيب الصحيح' }
    });
    assert.equal(okToday.status, 200, JSON.stringify(okToday.json));
    const okYesterday = await api('/api/night-audit/reopen', {
      method: 'POST', token: mgr, body: { date: yesterday, reason: 'ثم إعادة فتح أمس بعد فتح اليوم' }
    });
    assert.equal(okYesterday.status, 200, JSON.stringify(okYesterday.json));
  } finally { await close(); }
});

// ------------------------------------------------------------------ T3
test('T3 closed-day money barrage: payment/expense/buffet/cash/journal/credit/exchange/correct-method/booking-edit all refused; reversal still works; no delete/edit endpoints', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const admin = await loginAs(api, 'admin');
    const rec = await loginAs(api, 'reception');
    const treasurer = await loginAs(api, 'treasurer');
    const buffet = await loginAs(api, 'buffet');
    const acct = await loginAs(api, 'accountant');
    const db = getDb();
    const r = await review(api, mgr);
    const today = r.today as string;
    const containerId = cashContainerId();
    const boxes = db.prepare('SELECT id, code FROM cash_boxes ORDER BY id').all() as Array<{ id: number; code: string }>;
    const fdBox = boxes.find((b) => b.code === 'CB-FD') || boxes[0];
    const mainBox = boxes.find((b) => b.code !== fdBox.code) || boxes[1];

    // --- setup BEFORE close: pending payment, fb order, manual journal draft
    const pay = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa24-t3-pay' },
      body: { bookingId: 1, guestId: 1, cashBoxId: fdBox.id, paymentMethod: 'CASH', amount: 100, notes: 'qa24 pending' }
    });
    assert.equal(pay.status, 201, JSON.stringify(pay.json));
    const pendingApprovalId = Number(pay.json.approvalRequestId);

    const seedStay = db.prepare('SELECT id, booking_id FROM stays WHERE status = ? ORDER BY id LIMIT 1').get('CHECKED_IN') as { id: number; booking_id: number };
    const fbOrder = await api('/api/fb/orders', {
      method: 'POST', token: buffet, headers: { 'Idempotency-Key': 'qa24-t3-fb' },
      body: { orderType: 'ROOM_CHARGE', bookingId: seedStay.booking_id, stayId: seedStay.id, items: [{ menuItemId: 1, quantity: 1 }] }
    });
    assert.equal(fbOrder.status, 201, JSON.stringify(fbOrder.json));
    const fbOrderId = Number(fbOrder.json.orderId);

    const accounts = db
      .prepare('SELECT id FROM chart_of_accounts WHERE is_postable = 1 AND is_active = 1 ORDER BY id LIMIT 2')
      .all() as Array<{ id: number }>;
    const journal = await api('/api/accounting/journals', {
      method: 'POST', token: acct, headers: { 'Idempotency-Key': 'qa24-t3-je' },
      body: {
        entryDate: today, description: 'قيد يدوي اختبار الإقفال',
        lines: [
          { accountId: accounts[0].id, debit: 50, credit: 0 },
          { accountId: accounts[1].id, debit: 0, credit: 50 }
        ]
      }
    });
    assert.equal(journal.status, 201, JSON.stringify(journal.json));
    const journalApprovalId = Number(journal.json.approvalRequestId);

    const stay = db
      .prepare('SELECT id, booking_id, check_in_date, check_out_date, nightly_rate FROM stays ORDER BY id LIMIT 1')
      .get() as { id: number; booking_id: number; check_in_date: string; check_out_date: string; nightly_rate: number };

    // Fixed-expense template dated today: generate-month after close
    // must not create it into the closed day.
    const expCat = db.prepare("SELECT id FROM expense_categories WHERE section = 'OPERATIONS' LIMIT 1").get() as { id: number };
    db.prepare(
      'INSERT INTO expense_templates (property_id, name_ar, category_id, amount, day_of_month, container_id, active) VALUES (1, ?, ?, 100, ?, ?, 1)'
    ).run('قالب اختبار الإقفال', expCat.id, Number(today.slice(8, 10)), containerId);

    await closeOwnShift(api, rec);
    await closeDay(api, mgr, today);

    const attempts: Array<[string, () => Promise<{ status: number; json: any }>]> = [
      ['payment today', () => api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa24-t3-pay2' },
        body: { bookingId: 1, guestId: 1, cashBoxId: fdBox.id, paymentMethod: 'CASH', amount: 100 }
      })],
      ['split payment today', () => api('/api/payments/split', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa24-t3-split' },
        body: { bookingId: 1, guestId: 1, parts: [{ containerId, paymentMethod: 'CASH', amount: 100 }] }
      })],
      ['approve pending payment from closed day', () => api(`/api/approvals/${pendingApprovalId}/decide`, {
        method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'اعتماد بعد الإقفال' }
      })],
      ['approve manual journal dated closed day', () => api(`/api/approvals/${journalApprovalId}/decide`, {
        method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'اعتماد قيد بعد الإقفال' }
      })],
      ['manual journal create dated today (closed)', () => api('/api/accounting/journals', {
        method: 'POST', token: acct, headers: { 'Idempotency-Key': 'qa24-t3-je2' },
        body: {
          entryDate: today, description: 'قيد بتاريخ يوم مقفول',
          lines: [
            { accountId: accounts[0].id, debit: 10, credit: 0 },
            { accountId: accounts[1].id, debit: 0, credit: 10 }
          ]
        }
      })],
      ['manual journal create backdated yesterday', () => api('/api/accounting/journals', {
        method: 'POST', token: acct, headers: { 'Idempotency-Key': 'qa24-t3-je3' },
        body: {
          entryDate: addDays(today, -1), description: 'قيد مؤرخ بأثر رجعي',
          lines: [
            { accountId: accounts[0].id, debit: 10, credit: 0 },
            { accountId: accounts[1].id, debit: 0, credit: 10 }
          ]
        }
      })],
      ['fb order create', () => api('/api/fb/orders', {
        method: 'POST', token: buffet, headers: { 'Idempotency-Key': 'qa24-t3-fb2' },
        body: { orderType: 'WALK_IN', items: [{ menuItemId: 1, quantity: 1 }] }
      })],
      ['fb order pay', () => api(`/api/fb/orders/${fbOrderId}/pay`, {
        method: 'POST', token: buffet, headers: { 'Idempotency-Key': 'qa24-t3-fbpay' },
        body: { amount: 50, containerId, paymentMethod: 'CASH' }
      })],
      ['fb order void', () => api(`/api/fb/orders/${fbOrderId}/void`, {
        method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa24-t3-fbvoid' },
        body: { reason: 'إلغاء طلب بوفيه بعد الإقفال' }
      })],
      ['fb order edit', () => api(`/api/fb/orders/${fbOrderId}`, {
        method: 'PATCH', token: mgr, body: { items: [{ menuItemId: 1, quantity: 2 }] }
      })],
      ['cash container deposit', () => api(`/api/cash/containers/${containerId}/deposit`, {
        method: 'POST', token: treasurer, headers: { 'Idempotency-Key': 'qa24-t3-dep' },
        body: { amount: 100, notes: 'إيداع بعد الإقفال' }
      })],
      ['cash container withdraw', () => api(`/api/cash/containers/${containerId}/withdraw`, {
        method: 'POST', token: treasurer, headers: { 'Idempotency-Key': 'qa24-t3-wd' },
        body: { amount: 100, counterAccountId: accounts[0].id, notes: 'سحب بعد الإقفال' }
      })],
      ['profit withdrawal', () => api(`/api/cash/containers/${containerId}/profit-withdrawal`, {
        method: 'POST', token: treasurer, headers: { 'Idempotency-Key': 'qa24-t3-pw' },
        body: { amount: 100, recipient: 'مالك اختبار', reason: 'سحب أرباح بعد الإقفال' }
      })],
      ['container transfer', () => api('/api/cash/containers/transfer', {
        method: 'POST', token: treasurer, headers: { 'Idempotency-Key': 'qa24-t3-ct' },
        body: { fromContainerId: containerId, toContainerId: containerId, fromCashBoxId: fdBox.id, toCashBoxId: mainBox.id, amount: 10 }
      })],
      ['cash box transfer', () => api('/api/cash/transfer', {
        method: 'POST', token: treasurer, headers: { 'Idempotency-Key': 'qa24-t3-bt' },
        body: { fromBoxId: fdBox.id, toBoxId: mainBox.id, amount: 10 }
      })],
      ['guest credit top-up', () => api('/api/guests/1/credit/top-up', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa24-t3-gc' },
        body: { amount: 100, containerId, paymentMethod: 'CASH' }
      })],
      ['correct-method on pending payment', () => api(`/api/approvals/${pendingApprovalId}/correct-method`, {
        method: 'POST', token: mgr, body: { containerId, reason: 'تصحيح طريقة بعد الإقفال' }
      })],
      ['booking edit: move stay into closed day / change rate', () => api(`/api/reservations/bookings/${stay.booking_id}`, {
        method: 'PATCH', token: admin,
        body: { stays: [{ id: stay.id, checkInDate: addDays(today, -2), checkOutDate: addDays(today, 2), nightlyRateOverride: 1 }] }
      })],
      ['stay edit: move dates into closed day', () => api(`/api/reservations/stays/${stay.id}`, {
        method: 'PATCH', token: mgr,
        body: { checkInDate: addDays(today, -2), checkOutDate: addDays(today, 2), reason: 'نقل إقامة ليوم مقفول' }
      })],
      ['open shift on closed day', () => api('/api/shifts/open', {
        method: 'POST', token: rec, body: { shiftName: 'NIGHT', openingCashCounted: 0 }
      })],
      ['currency exchange (PHONE immediate)', () => api('/api/frontdesk/exchange', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa24-t3-fx' },
        body: { guestName: 'ضيف اختبار', direction: 'FOREIGN_TO_BASE', foreignCurrency: 'USD', foreignAmount: 10, approvalMethod: 'PHONE', approverName: 'مدير اختبار' }
      })],
      ['fb external purchase', () => api('/api/fb/external-purchase', {
        method: 'POST', token: buffet, headers: { 'Idempotency-Key': 'qa24-t3-ext' },
        body: { items: [{ menuItemId: 1, quantity: 1 }], containerId, total: 50 }
      })],
      ['fb settlement', () => api('/api/fb/settlement', {
        method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa24-t3-settle' },
        body: { amount: 50, containerId }
      })],
      ['laundry order', () => api('/api/laundry/orders', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa24-t3-laundry' },
        body: { bookingId: 1, items: [{ serviceId: 1, quantity: 1 }] }
      })],
      ['expense generate-month (closed month)', () => api('/api/expenses/generate-month', {
        method: 'POST', token: mgr, body: { month: today.slice(0, 7) }
      })]
    ];

    const results: string[] = [];
    for (const [name, fn] of attempts) {
      const res = await fn();
      results.push(`${name}=${res.status}${res.json?.error ? `(${res.json.error})` : ''}`);
      assert.ok(
        res.status === 409 || res.status === 400 || (res.status === 403 && res.json?.error === 'SHIFT_REQUIRED'),
        `${name} on closed day must be refused (409/400, or shift-gate 403 for the receptionist whose shift closed with the day), got ${res.status} ${JSON.stringify(res.json).slice(0, 200)}`
      );
    }
    console.log('T3 barrage:', results.join(' | '));

    // No edit/delete endpoints for money rows.
    for (const [method, url] of [
      ['DELETE', '/api/expenses/1'], ['PATCH', '/api/expenses/1'],
      ['DELETE', '/api/payments/1'], ['PATCH', '/api/payments/1'],
      ['DELETE', `/api/fb/orders/${fbOrderId}`]
    ] as const) {
      const res = await api(url, { method, token: admin, body: {} });
      assert.ok(res.status === 404 || res.status === 405, `${method} ${url} must not exist, got ${res.status}`);
    }

    // Reversal remains the correction path (journal reverse by manager).
    const je = db
      .prepare("SELECT id FROM journal_entries WHERE status = 'POSTED' ORDER BY id DESC LIMIT 1")
      .get() as { id: number };
    const rev = await api(`/api/accounting/journals/${je.id}/reverse`, {
      method: 'POST', token: mgr, body: { reason: 'تصحيح بعد الإقفال بعكس القيد' }
    });
    assert.equal(rev.status, 200, `journal reversal after close must work: ${JSON.stringify(rev.json)}`);
  } finally { await close(); }
});

// ------------------------------------------------------------------ T4
test('T4 close with pending + unreceived variance shift: override freezes evidence; receive after close refused, no variance journal', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception', false);
    const db = getDb();
    const r = await review(api, mgr);
    const today = r.today as string;

    const open = await api('/api/shifts/open', {
      method: 'POST', token: rec, body: { shiftName: 'MORNING', openingCashCounted: 18000 }
    });
    assert.equal(open.status, 201, JSON.stringify(open.json));
    const shiftId = Number(open.json.shift.id);
    const closedShift = await api(`/api/shifts/${shiftId}/close`, {
      method: 'POST', token: rec, body: { countedCash: 17500 }
    });
    assert.equal(closedShift.status, 200, JSON.stringify(closedShift.json));
    assert.equal(Number(closedShift.json.shift.variance), -500, 'variance -500 frozen at shift close');

    const r2 = await review(api, mgr, today);
    const unreceived = r2.checks.find((c: any) => c.code === 'UNRECEIVED_SHIFTS');
    assert.equal(unreceived.ok, false, 'unreceived shift flagged');
    assert.equal(r2.requiresOverride, true, 'seed pending forces override');

    const noOverride = await api('/api/night-audit/close', {
      method: 'POST', token: mgr, body: { date: today, confirmations: CONFIRM }
    });
    assert.equal(noOverride.status, 409);

    const closed = await closeDay(api, mgr, today);
    const snapshot = JSON.parse(closed.json.close.snapshot_json);
    assert.ok(snapshot.pending.approvalsCount >= 1, 'pending frozen in snapshot');
    assert.ok(
      snapshot.checks.some((c: any) => c.code === 'UNRECEIVED_SHIFTS' && !c.ok),
      'unreceived-shift warning frozen in snapshot'
    );

    const jeBefore = (db.prepare("SELECT COUNT(*) AS c FROM journal_entries WHERE source_module = 'SHIFT_RECEIVE'").get() as { c: number }).c;
    const receive = await api(`/api/shifts/${shiftId}/receive`, {
      method: 'POST', token: mgr, body: { varianceReason: 'استلام بعد إقفال اليوم للاختبار' }
    });
    assert.equal(receive.status, 409, `receive after day close must be 409, got ${receive.status} ${JSON.stringify(receive.json).slice(0, 200)}`);
    assert.equal(receive.json.error, 'DAY_CLOSED');
    const jeAfter = (db.prepare("SELECT COUNT(*) AS c FROM journal_entries WHERE source_module = 'SHIFT_RECEIVE'").get() as { c: number }).c;
    assert.equal(jeAfter, jeBefore, 'no variance/transfer journal posted into closed day');
    const shiftRow = db.prepare('SELECT status FROM fd_shifts WHERE id = ?').get(shiftId) as { status: string };
    assert.equal(shiftRow.status, 'CLOSED', 'shift stays unreceived');
  } finally { await close(); }
});

// ------------------------------------------------------------------ T5
test('T5 handover attacks: count type-confusion, duplicates, sign-off forgery, outsider preview/create, preview→submit manipulation, 20x concurrent = 1 winner, immutable after', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception', false);
    const fdMgr = await loginAs(api, 'fd_manager');
    const acct = await loginAs(api, 'accountant');
    const db = getDb();
    cloneReceptionist('reception2');
    const rec2 = await loginAs(api, 'reception2');
    const recId = userId('reception');
    const rec2Id = userId('reception2');
    const mgrId = userId('manager');
    const acctId = userId('accountant');

    const open = await api('/api/shifts/open', {
      method: 'POST', token: rec, body: { shiftName: 'EVENING', openingCashCounted: 18000 }
    });
    assert.equal(open.status, 201, JSON.stringify(open.json));
    const shiftId = Number(open.json.shift.id);

    // Outsider receptionist: preview leaks dues/phones; create forges outgoing.
    const outsiderPreview = await api(`/api/shifts/${shiftId}/handover-preview`, { token: rec2 });
    assert.equal(outsiderPreview.status, 403, `outsider preview must be 403, got ${outsiderPreview.status}`);

    const preview = await api(`/api/shifts/${shiftId}/handover-preview`, { token: rec });
    assert.equal(preview.status, 200, JSON.stringify(preview.json));
    const containers = preview.json.containers as Array<{ containerId: number; expected: number }>;
    assert.ok(containers.length >= 1);
    const goodCounts = containers.map((c) => ({ containerId: c.containerId, counted: c.expected }));
    const first = containers[0];

    const base = {
      counts: goodCounts,
      outgoingPassword: SEED_PW,
      incomingUserId: rec2Id,
      incomingPassword: SEED_PW
    };
    const handover = (body: Record<string, unknown>, token = rec) =>
      api(`/api/shifts/${shiftId}/full-handover`, { method: 'POST', token, body });

    const outsiderCreate = await handover({ ...base, outgoingPassword: SEED_PW }, rec2);
    assert.equal(outsiderCreate.status, 403, `outsider create must be 403, got ${outsiderCreate.status} ${JSON.stringify(outsiderCreate.json).slice(0, 160)}`);

    const badCounts: Array<[string, unknown]> = [
      ['null counted', [{ containerId: first.containerId, counted: null }, ...goodCounts.slice(1)]],
      ['string counted', [{ containerId: first.containerId, counted: String(first.expected) }, ...goodCounts.slice(1)]],
      ['bool counted', [{ containerId: first.containerId, counted: true }, ...goodCounts.slice(1)]],
      ['array counted', [{ containerId: first.containerId, counted: [first.expected] }, ...goodCounts.slice(1)]],
      ['empty-string counted', [{ containerId: first.containerId, counted: '' }, ...goodCounts.slice(1)]],
      ['negative counted', [{ containerId: first.containerId, counted: -1 }, ...goodCounts.slice(1)]],
      ['giant counted', [{ containerId: first.containerId, counted: 100_000_001 }, ...goodCounts.slice(1)]],
      ['missing count', goodCounts.slice(1)],
      ['unknown container', [...goodCounts, { containerId: 999999, counted: 0 }]],
      ['duplicate container', [...goodCounts, { containerId: first.containerId, counted: first.expected }]],
      ['counts not array', 'all'],
      ['empty counts', []]
    ];
    for (const [name, counts] of badCounts) {
      const res = await handover({ ...base, counts });
      assert.equal(res.status, 400, `${name} must be 400, got ${res.status} ${JSON.stringify(res.json).slice(0, 160)}`);
    }

    // Discrepancy without a real reason.
    const shortCounts = goodCounts.map((c, i) => (i === 0 ? { ...c, counted: c.counted - 100 } : c));
    for (const reason of [undefined, '', '  ', 'ab', ' x ']) {
      const res = await handover({ ...base, counts: shortCounts, discrepancyReason: reason });
      assert.equal(res.status, 400, `discrepancy reason=${JSON.stringify(reason)} must be 400, got ${res.status}`);
    }

    // Sign-off forgery matrix.
    const signoffAttacks: Array<[string, Record<string, unknown>, number]> = [
      ['no signoff', { counts: goodCounts, outgoingPassword: SEED_PW }, 400],
      ['outgoing wrong pw', { ...base, outgoingPassword: 'wrong-password' }, 403],
      ['outgoing no pw', { ...base, outgoingPassword: '' }, 403],
      ['incoming wrong pw', { ...base, incomingPassword: 'wrong-password' }, 403],
      ['incoming = outgoing pw of another user', { ...base, incomingUserId: mgrId, incomingPassword: SEED_PW }, 201], // same seed pw: cannot distinguish; documented
      ['incoming self', { ...base, incomingUserId: recId }, 400],
      ['manager self-approve', { counts: goodCounts, outgoingPassword: SEED_PW, managerUserId: recId, managerPassword: SEED_PW }, 400],
      ['manager without shifts.receive (accountant)', { counts: goodCounts, outgoingPassword: SEED_PW, managerUserId: acctId, managerPassword: SEED_PW }, 403],
      ['manager wrong pw', { counts: goodCounts, outgoingPassword: SEED_PW, managerUserId: mgrId, managerPassword: 'wrong-password' }, 403],
      ['both incoming and manager', { ...base, managerUserId: mgrId, managerPassword: SEED_PW }, 400],
      ['incoming nonexistent', { ...base, incomingUserId: 999999 }, 404]
    ];
    for (const [name, body, expected] of signoffAttacks) {
      if (expected === 201) continue; // would consume the one handover; covered by note
      const res = await handover(body);
      assert.equal(res.status, expected, `${name} must be ${expected}, got ${res.status} ${JSON.stringify(res.json).slice(0, 160)}`);
    }

    // Failed password attempts must be audited (brute-force visibility).
    const failedAudits = db
      .prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'SHIFT_HANDOVER_PASSWORD_FAILED'")
      .get() as { c: number };
    assert.ok(failedAudits.c >= 3, `failed sign-off attempts audited, got ${failedAudits.c}`);

    // Preview→submit manipulation: pending payment lands after preview;
    // submitting stale counts must surface a discrepancy, not silently pass.
    const pay = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa24-t5-pay' },
      body: { bookingId: 1, guestId: 1, cashBoxId: Number((db.prepare("SELECT id FROM cash_boxes WHERE code='CB-FD'").get() as { id: number }).id), paymentMethod: 'CASH', amount: 500, notes: 'qa24 manipulation' }
    });
    assert.equal(pay.status, 201, JSON.stringify(pay.json));
    const stale = await handover({ ...base });
    assert.equal(stale.status, 400, `stale counts after manipulation must demand discrepancy reason, got ${stale.status}`);
    assert.equal(stale.json.error, 'DISCREPANCY_REASON_REQUIRED');

    // 20 concurrent handovers with fresh counts: exactly one wins.
    const preview2 = await api(`/api/shifts/${shiftId}/handover-preview`, { token: rec });
    const freshCounts = (preview2.json.containers as Array<{ containerId: number; expected: number }>)
      .map((c) => ({ containerId: c.containerId, counted: c.expected }));
    const results = await Promise.all(
      Array.from({ length: 20 }, () => handover({ ...base, counts: freshCounts }))
    );
    assert.equal(results.filter((x) => x.status === 201).length, 1,
      `exactly 1 of 20 concurrent handovers may win, got ${results.map((x) => x.status).join(',')}`);
    assert.equal(results.filter((x) => x.status === 409).length, 19);
    const rows = db.prepare('SELECT COUNT(*) AS c FROM shift_handover_snapshots WHERE shift_id = ?').get(shiftId) as { c: number };
    assert.equal(rows.c, 1, 'exactly one handover row');
    const winner = results.find((x) => x.status === 201)!;
    const handoverId = Number(winner.json.id);

    // Immutable: no edit/delete/cancel endpoints; second handover 409.
    for (const method of ['PATCH', 'PUT', 'DELETE']) {
      const res = await api(`/api/shifts/full-handovers/${handoverId}`, { method, token: mgr, body: { notes: 'tamper' } });
      assert.ok(res.status === 404 || res.status === 405, `${method} handover must not exist, got ${res.status}`);
    }
    const again = await handover({ ...base, counts: freshCounts });
    assert.equal(again.status, 409, 'second handover of same shift refused');
    void fdMgr;
  } finally { await close(); }
});

// ------------------------------------------------------------------ T6
test('T6 shift open/close/receive + custody attacks: count type-confusion/giant, double open/close/receive, receive-before-close, custody self-accept forgery, close-old duplicates', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception', false);
    const fdMgr = await loginAs(api, 'fd_manager');
    const db = getDb();
    cloneReceptionist('reception2');
    const rec2 = await loginAs(api, 'reception2');
    const recId = userId('reception');
    const rec2Id = userId('reception2');
    const containerId = cashContainerId();

    for (const bad of [null, '18000', true, [18000], -5, 100_000_001, 'abc']) {
      const res = await api('/api/shifts/open', {
        method: 'POST', token: rec, body: { shiftName: 'MORNING', openingCashCounted: bad }
      });
      assert.equal(res.status, 400, `openingCashCounted=${JSON.stringify(bad)} must be 400, got ${res.status} ${JSON.stringify(res.json).slice(0, 140)}`);
    }

    const opens = await Promise.all(
      Array.from({ length: 10 }, () =>
        api('/api/shifts/open', { method: 'POST', token: rec, body: { shiftName: 'MORNING', openingCashCounted: 18000 } })
      )
    );
    assert.equal(opens.filter((x) => x.status === 201).length, 1,
      `exactly 1 of 10 concurrent opens may win, got ${opens.map((x) => x.status).join(',')}`);
    const shiftId = Number(opens.find((x) => x.status === 201)!.json.shift.id);

    // Receive before close.
    const earlyReceive = await api(`/api/shifts/${shiftId}/receive`, { method: 'POST', token: mgr, body: {} });
    assert.equal(earlyReceive.status, 409, 'receive before close refused');

    // Custody: self, giant, outsider accept, sender-manager self-accept.
    const custodySelf = await api(`/api/shifts/${shiftId}/handovers`, {
      method: 'POST', token: rec, body: { toUserId: recId, containerId, amount: 100 }
    });
    assert.equal(custodySelf.status, 400, 'custody to self refused');
    const custodyGiant = await api(`/api/shifts/${shiftId}/handovers`, {
      method: 'POST', token: rec, body: { toUserId: rec2Id, containerId, amount: 999_999_999 }
    });
    assert.equal(custodyGiant.status, 409, 'custody above portion refused');
    const custody = await api(`/api/shifts/${shiftId}/handovers`, {
      method: 'POST', token: fdMgr, body: { toUserId: rec2Id, containerId, amount: 100, note: 'qa24 custody' }
    });
    assert.equal(custody.status, 201, JSON.stringify(custody.json));
    const custodyId = Number(custody.json.handover.id);
    const senderAccept = await api(`/api/shifts/handovers/${custodyId}/accept`, { method: 'POST', token: fdMgr, body: {} });
    assert.equal(senderAccept.status, 403, `sender must not manager-confirm own custody, got ${senderAccept.status}`);
    const thirdParty = await api(`/api/shifts/handovers/${custodyId}/accept`, { method: 'POST', token: rec, body: {} });
    assert.equal(thirdParty.status, 403, 'third-party accept refused');
    const accepts = await Promise.all(
      Array.from({ length: 10 }, () => api(`/api/shifts/handovers/${custodyId}/accept`, { method: 'POST', token: rec2, body: {} }))
    );
    assert.equal(accepts.filter((x) => x.status === 200).length, 1,
      `exactly 1 of 10 concurrent custody accepts may win, got ${accepts.map((x) => x.status).join(',')}`);
    const acceptAudits = db
      .prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'CUSTODY_HANDOVER_ACCEPTED'")
      .get() as { c: number };
    assert.equal(acceptAudits.c, 1, 'exactly one custody-accept audit row');

    for (const bad of [null, '18000', true, -1, 100_000_001]) {
      const res = await api(`/api/shifts/${shiftId}/close`, {
        method: 'POST', token: rec, body: { countedCash: bad }
      });
      assert.equal(res.status, 400, `countedCash=${JSON.stringify(bad)} must be 400, got ${res.status}`);
    }
    const closes = await Promise.all(
      Array.from({ length: 10 }, () =>
        api(`/api/shifts/${shiftId}/close`, { method: 'POST', token: rec, body: { countedCash: 17900 } })
      )
    );
    assert.equal(closes.filter((x) => x.status === 200).length, 1,
      `exactly 1 of 10 concurrent shift closes may win, got ${closes.map((x) => x.status).join(',')}`);
    const opsCount = db
      .prepare('SELECT COUNT(*) AS c FROM fd_shift_operations WHERE shift_id = ?')
      .get(shiftId) as { c: number };
    const closeAudits = db
      .prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'SHIFT_CLOSED'")
      .get() as { c: number };
    assert.equal(closeAudits.c, 1, 'exactly one shift-close audit row');
    void opsCount;

    // Variance -100: receive needs a real reason; double receive refused.
    const noReason = await api(`/api/shifts/${shiftId}/receive`, { method: 'POST', token: mgr, body: {} });
    assert.equal(noReason.status, 400, 'variance receive without reason refused');
    const receives = await Promise.all(
      Array.from({ length: 10 }, () =>
        api(`/api/shifts/${shiftId}/receive`, {
          method: 'POST', token: mgr, body: { varianceReason: 'عجز عدّ موثّق لاختبار الاستلام المتزامن' }
        })
      )
    );
    assert.equal(receives.filter((x) => x.status === 200).length, 1,
      `exactly 1 of 10 concurrent receives may win, got ${receives.map((x) => x.status).join(',')}`);
    const varianceJes = db
      .prepare("SELECT COUNT(*) AS c FROM journal_entries WHERE source_module = 'SHIFT_RECEIVE' AND source_id = ?")
      .get(String(shiftId)) as { c: number };
    assert.ok(varianceJes.c >= 1, 'variance journal posted once (plus transfers)');
    const receiveAudits = db
      .prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'SHIFT_RECEIVED'")
      .get() as { c: number };
    assert.equal(receiveAudits.c, 1, 'exactly one receive audit row');

    // close-old: duplicate shift ids in one batch + giant count.
    const dupBatch = await api('/api/shifts/close-old', {
      method: 'POST', token: mgr,
      body: { closes: [{ shiftId: 999001, countedCash: 0 }, { shiftId: 999001, countedCash: 0 }] }
    });
    assert.equal(dupBatch.status, 400, `duplicate shiftId in close-old batch must be 400, got ${dupBatch.status}`);
    const giantBatch = await api('/api/shifts/close-old', {
      method: 'POST', token: mgr, body: { closes: [{ shiftId: 999001, countedCash: 100_000_001 }] }
    });
    assert.equal(giantBatch.status, 400, 'giant close-old count refused');
  } finally { await close(); }
});

// ------------------------------------------------------------------ T7
test('T7 ancient close locks only its past; closing yesterday does not block today money; handover record after day close moves no money', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const db = getDb();
    const r = await review(api, mgr);
    const today = r.today as string;
    const yesterday = addDays(today, -1);

    // Ancient close: allowed as catch-up, locks only <= that date.
    await closeOwnShift(api, rec);
    await closeDay(api, mgr, '2020-01-01');
    await api('/api/shifts/open', { method: 'POST', token: rec, body: { shiftName: 'MORNING', openingCashCounted: 0 } }); // back on shift for today money
    const payAfterAncient = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa24-t7-pay' },
      body: { bookingId: 1, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount: 10 }
    });
    assert.equal(payAfterAncient.status, 201, 'ancient close must not block today');

    // Close yesterday: today money still flows, yesterday expense refused.
    await closeOwnShift(api, rec);
    await closeDay(api, mgr, yesterday);
    const cat = db.prepare("SELECT id FROM expense_categories WHERE section = 'OPERATIONS' LIMIT 1").get() as { id: number };
    const expYesterday = await api('/api/expenses', {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa24-t7-exp-y' },
      body: {
        section: 'OPERATIONS', categoryId: cat.id, amount: 10, containerId: cashContainerId(),
        payee: 'مورد اختبار', date: yesterday, noReceiptReason: 'لا يوجد إيصال ورقي من البائع'
      }
    });
    assert.equal(expYesterday.status, 409, 'expense into closed yesterday refused');
    const expToday = await api('/api/expenses', {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa24-t7-exp-t' },
      body: {
        section: 'OPERATIONS', categoryId: cat.id, amount: 10, containerId: cashContainerId(),
        payee: 'مورد اختبار', date: today, noReceiptReason: 'لا يوجد إيصال ورقي من البائع'
      }
    });
    assert.equal(expToday.status, 201, `expense today after closing yesterday must work: ${JSON.stringify(expToday.json)}`);

    // Shift closed before day close; handover (record only) after day
    // close is allowed and moves no money / posts no journal.
    const open = await api('/api/shifts/open', {
      method: 'POST', token: rec, body: { shiftName: 'NIGHT', openingCashCounted: 18000 }
    });
    assert.equal(open.status, 201, JSON.stringify(open.json));
    const shiftId = Number(open.json.shift.id);
    const preview = await api(`/api/shifts/${shiftId}/handover-preview`, { token: rec });
    const counts = (preview.json.containers as Array<{ containerId: number; expected: number }>)
      .map((c) => ({ containerId: c.containerId, counted: c.expected }));
    const closeShiftRes = await api(`/api/shifts/${shiftId}/close`, {
      method: 'POST', token: rec, body: { countedCash: 18000 }
    });
    assert.equal(closeShiftRes.status, 200, JSON.stringify(closeShiftRes.json));
    await closeDay(api, mgr, today);
    const jeBefore = (db.prepare('SELECT COUNT(*) AS c FROM journal_entries').get() as { c: number }).c;
    cloneReceptionist('reception2');
    const handover = await api(`/api/shifts/${shiftId}/full-handover`, {
      method: 'POST', token: rec,
      body: { counts, outgoingPassword: SEED_PW, incomingUserId: userId('reception2'), incomingPassword: SEED_PW }
    });
    assert.equal(handover.status, 201, `handover record after day close: ${JSON.stringify(handover.json).slice(0, 200)}`);
    const jeAfter = (db.prepare('SELECT COUNT(*) AS c FROM journal_entries').get() as { c: number }).c;
    assert.equal(jeAfter, jeBefore, 'handover after close posts no journal');
  } finally { await close(); }
});
