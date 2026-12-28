import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { detectIntent } from '../server/services/assistantService.ts';

/**
 * AI audit-log questions acceptance tests (wave-3 item 3).
 *
 * READ-ONLY. The assistant never creates, edits or deletes an audit
 * row: it reads the same live source as the Audit Log page
 * (`audit_logs`, GET /api/admin/audit-logs).
 *
 * Seed (fresh seed, base currency EGP, property timezone Africa/Cairo):
 * - ZERO audit rows in the seed — every row below is planted per test.
 * - BK-2026-0001: room 101 STD CHECKED_IN, guest خالد منصور السيد.
 * - BK-2026-0002: room 202 DLX CONFIRMED.
 *
 * Planted rows (per test, via getDb() — the live DB handle):
 * - Today rows use created_at = now (UTC); "yesterday" rows use
 *   now − 26h (always the previous property date, even in the
 *   00:00–02:00 EET window); old rows use now − 72h.
 * - Payroll: a real payroll_runs row (PAY-2026-0001, period 2026-12)
 *   + PAYROLL_RUN_APPROVED / PAYROLL_LINE_CORRECTED audit rows whose
 *   message_ar carries fake totals (99,999 / 88,888) and whose
 *   before/after JSON carries per-employee gross/net (9,500 / 7,800)
 *   — none of those figures may appear in any answer.
 *
 * Gate: `admin.audit` (SYSTEM_ADMIN, HOTEL_MANAGER and
 * ACCOUNTING_MANAGER hold it). FRONT_DESK_MANAGER, RECEPTIONIST and
 * ACCOUNTANT do NOT (verified from the seed roles) — they get the
 * standard refusal with no rows, names or numbers. No salaries ever
 * appear in any answer.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-audit-${Date.now()}-${bootN}.db`);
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

/** UTC «YYYY-MM-DD HH:MM:SS» N days/hours ago (audit_logs stores UTC). */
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

/** Plant one audit_logs row (entity_id is a TEXT column). */
function plantAuditRow(opts: {
  username: string;
  action: string;
  entityType: string;
  entityId: string;
  entityLabel?: string | null;
  message?: string | null;
  reason?: string;
  createdAt?: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
}): number {
  const db = getDb();
  const res = db.prepare(`
    INSERT INTO audit_logs (
      property_id, user_id, username, action, entity_type, entity_id,
      entity_label, message_ar, reason, created_at, before_json, after_json
    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    userId(opts.username),
    opts.username,
    opts.action,
    opts.entityType,
    opts.entityId,
    opts.entityLabel ?? null,
    opts.message ?? null,
    opts.reason ?? '',
    opts.createdAt || utcTs(),
    opts.before ? JSON.stringify(opts.before) : null,
    opts.after ? JSON.stringify(opts.after) : null
  );
  return Number(res.lastInsertRowid);
}

function plantPayrollRun(voucherNumber: string, periodMonth: string): number {
  const db = getDb();
  const res = db.prepare(`
    INSERT INTO payroll_runs (property_id, period_month, voucher_number, status, employee_count, gross_total, net_total, prepared_by)
    VALUES (1, ?, ?, 'APPROVED', 2, 17300, 17300, ?)
  `).run(periodMonth, voucherNumber, userId('manager'));
  return Number(res.lastInsertRowid);
}

/** Plant a minimal approval_requests row for the decisions join. */
function plantApprovalRequest(number: string, op: string): number {
  const db = getDb();
  const res = db.prepare(`
    INSERT INTO approval_requests (
      property_id, request_number, operation_type, entity_type, entity_id,
      amount, currency, reason, payload_json, status, required_levels, requested_by, requested_at
    ) VALUES (1, ?, ?, 'EXPENSE', '0', 0, 'EGP', ?, '{}', 'PENDING_APPROVAL', 1, ?, ?)
  `).run(number, op, `طلب اختبار ${number}`, userId('reception'), utcTs());
  return Number(res.lastInsertRowid);
}

/* ------------------------------------------------------------------ */
/* detection (pure — no DB)                                            */
/* ------------------------------------------------------------------ */

test('detection: «مين عمل إيه النهاردة؟» is audit_today (today)', () => {
  const d = detectIntent('مين عمل إيه النهاردة؟');
  assert.equal(d.intent, 'audit_today');
  assert.equal(d.auditDateOffset, 0);
});

test('detection: «مين عمل إيه امبارح؟» is audit_today (yesterday)', () => {
  const d = detectIntent('مين عمل إيه امبارح؟');
  assert.equal(d.intent, 'audit_today');
  assert.equal(d.auditDateOffset, -1);
});

test('detection: «إيه اللي اتغير في الحجز BK-2026-0001؟» is audit_booking_history', () => {
  const d = detectIntent('إيه اللي اتغير في الحجز BK-2026-0001؟');
  assert.equal(d.intent, 'audit_booking_history');
  assert.equal(d.auditBookingNumber, 'BK-2026-0001');
});

test('detection: «إيه اللي اتغير في حجز غرفة 101؟» is audit_booking_history by room', () => {
  const d = detectIntent('إيه اللي اتغير في حجز غرفة 101؟');
  assert.equal(d.intent, 'audit_booking_history');
  assert.equal(d.auditRoomNumber, '101');
});

test('detection: «مين غيّر سعر غرفة 101؟» is audit_price_change, not a price suggestion', () => {
  const d = detectIntent('مين غيّر سعر غرفة 101؟');
  assert.equal(d.intent, 'audit_price_change');
  assert.equal(d.auditRoomNumber, '101');
});

test('detection: «مين دخل على النظام امبارح؟» is audit_logins (yesterday)', () => {
  const d = detectIntent('مين دخل على النظام امبارح؟');
  assert.equal(d.intent, 'audit_logins');
  assert.equal(d.auditDateOffset, -1);
});

test('detection: «مين دخل على النظام النهاردة؟» is audit_logins (today)', () => {
  const d = detectIntent('مين دخل على النظام النهاردة؟');
  assert.equal(d.intent, 'audit_logins');
  assert.equal(d.auditDateOffset, 0);
});

test('detection: «فيه حد رفض موافقة النهاردة؟» is audit_approval_decisions (rejected)', () => {
  const d = detectIntent('فيه حد رفض موافقة النهاردة؟');
  assert.equal(d.intent, 'audit_approval_decisions');
  assert.equal(d.auditDecisionFilter, 'rejected');
  assert.equal(d.auditDateOffset, 0);
});

test('detection: «مين وافق على موافقة امبارح؟» is audit_approval_decisions (approved, yesterday)', () => {
  const d = detectIntent('مين وافق على موافقة امبارح؟');
  assert.equal(d.intent, 'audit_approval_decisions');
  assert.equal(d.auditDecisionFilter, 'approved');
  assert.equal(d.auditDateOffset, -1);
});

test('detection: «إيه اللي في سجل التدقيق النهاردة؟» is audit_today', () => {
  const d = detectIntent('إيه اللي في سجل التدقيق النهاردة؟');
  assert.equal(d.intent, 'audit_today');
});

test('detection: «إيه السعر المناسب لغرفة 101؟» stays a price suggestion', () => {
  assert.equal(detectIntent('إيه السعر المناسب لغرفة 101؟').intent, 'price_suggest');
});

test('detection: «إيه حجوزات الغرفة 101؟» stays a room search', () => {
  assert.equal(detectIntent('إيه حجوزات الغرفة 101؟').intent, 'search_room');
});

test('detection: bare «BK-2026-0001» stays a booking search', () => {
  assert.equal(detectIntent('BK-2026-0001').intent, 'search_booking');
});

test('detection: «التدقيق الليلي جاهز يتقفل؟» stays night-audit ops', () => {
  assert.equal(detectIntent('التدقيق الليلي جاهز يتقفل؟').intent, 'ops_night_audit');
});

test('detection: generic «إيه الموافقات؟» stays approvals_pending', () => {
  assert.equal(detectIntent('إيه الموافقات؟').intent, 'approvals_pending');
});

test('detection: «مين غيّر سعر الدولار؟» stays FX, never audit', () => {
  const d = detectIntent('مين غيّر سعر الدولار؟');
  assert.notEqual(d.intent, 'audit_price_change');
  assert.equal(d.intent, 'fx_rate');
});

test('detection: «مين غايب النهاردة؟» stays a shifts question', () => {
  assert.equal(detectIntent('مين غايب النهاردة؟').intent, 'shift_absence');
});

test('detection: «مين عمل الوردية النهاردة؟» is not an audit question', () => {
  assert.notEqual(detectIntent('مين عمل الوردية النهاردة؟').intent, 'audit_today');
});

/* ------------------------------------------------------------------ */
/* live: today                                                         */
/* ------------------------------------------------------------------ */

test('live: audit_today lists today rows only, newest first', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const bk = bookingRow('BK-2026-0001');
    plantAuditRow({
      username: 'manager', action: 'BOOKING_CREATED', entityType: 'BOOKING', entityId: String(bk.id),
      entityLabel: 'BK-2026-0001', message: 'تم إنشاء الحجز BK-2026-0001', createdAt: utcTs(0, 0.5)
    });
    plantAuditRow({
      username: 'reception', action: 'LOGIN', entityType: 'USER', entityId: String(userId('reception')),
      createdAt: utcTs(0, 0.5)
    });
    plantAuditRow({
      username: 'reception', action: 'RATE_CHANGE_REQUESTED', entityType: 'BOOKING', entityId: String(bk.id),
      entityLabel: 'BK-2026-0001',
      message: 'طلب عمر خالد خفض سعر الليلة للغرفة 101 من 1800 إلى 1500 EGP — الطلب APR-2026-0001 بانتظار الاعتماد',
      createdAt: utcTs()
    });
    // Yesterday + old rows must NOT appear.
    plantAuditRow({
      username: 'manager', action: 'BOOKING_CREATED', entityType: 'BOOKING', entityId: String(bk.id),
      entityLabel: 'BK-2026-0001', message: 'إجراء امبارح — لازم ما يظهرش', createdAt: utcTs(1, 2)
    });
    plantAuditRow({
      username: 'manager', action: 'LOGIN', entityType: 'USER', entityId: String(userId('manager')),
      createdAt: utcTs(3)
    });

    const r = await ask(api, token, 'مين عمل إيه النهاردة؟');
    assert.equal(r.intent, 'audit_today');
    assert.equal(r.rich.kind, 'audit');
    assert.equal(r.rich.section, 'today');
    // 3 planted rows + the LOGIN row the login itself wrote.
    assert.equal(r.rich.totalCount, 4);
    assert.equal(r.rich.rows.length, 4);
    // Newest first: the RATE_CHANGE_REQUESTED row (planted last) is first.
    assert.equal(r.rich.rows[0].action, 'RATE_CHANGE_REQUESTED');
    assert.ok(r.rich.rows.some((row: any) => row.action === 'LOGIN'), 'the login row is in the log');
    assert.equal(r.rich.rows[0].username, 'reception');
    assert.match(r.answer, /4 إجراء/);
    assert.match(r.answer, /خفض سعر الليلة للغرفة 101 من 1800 إلى 1500/);
    assert.doesNotMatch(r.answer, /إجراء امبارح/);
    assert.match(r.sources.join(' '), /سجل التدقيق/);
  } finally {
    await close();
  }
});

test('live: audit_today empty day says so', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const r = await ask(api, token, 'مين عمل إيه امبارح؟');
    assert.equal(r.intent, 'audit_today');
    assert.equal(r.rich.totalCount, 0);
    assert.match(r.answer, /مفيش أي إجراء مسجَّل/);
  } finally {
    await close();
  }
});

test('live: reception is refused audit questions with no rows', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'reception');
    const bk = bookingRow('BK-2026-0001');
    plantAuditRow({
      username: 'manager', action: 'BOOKING_CREATED', entityType: 'BOOKING', entityId: String(bk.id),
      entityLabel: 'BK-2026-0001', message: 'تم إنشاء الحجز BK-2026-0001'
    });
    for (const q of ['مين عمل إيه النهاردة؟', 'إيه اللي اتغير في الحجز BK-2026-0001؟', 'مين غيّر سعر غرفة 101؟', 'مين دخل على النظام امبارح؟', 'فيه حد رفض موافقة النهاردة؟']) {
      const r = await ask(api, token, q);
      assert.equal(r.refused, true, `${q} should be refused`);
      assert.match(r.answer, /مش قادر أساعدك في النقطة دي/);
      assert.doesNotMatch(r.answer, /BK-2026-0001|101|1800/);
      assert.equal(r.rich, null);
    }
  } finally {
    await close();
  }
});

test('live: accounting manager holds admin.audit and sees the log', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'acc_manager');
    // The day holds only her own login row (the login writes it).
    const r = await ask(api, token, 'مين عمل إيه النهاردة؟');
    assert.equal(r.refused, false);
    assert.equal(r.rich.totalCount, 1);
    assert.equal(r.rich.rows[0].username, 'acc_manager');
    assert.equal(r.rich.rows[0].actionLabel, 'دخل على النظام');
  } finally {
    await close();
  }
});

test('live: payroll rows show run number + period only — no totals, no salaries', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const runId = plantPayrollRun('PAY-2026-0001', '2026-12');
    plantAuditRow({
      username: 'manager', action: 'PAYROLL_RUN_APPROVED', entityType: 'PAYROLL_RUN', entityId: String(runId),
      entityLabel: 'PAY-2026-0001',
      message: 'تم اعتماد مسير رواتب شهر 2026-12 (PAY-2026-0001): إجمالي 99,999 — صافي مستحق 88,888',
      after: { status: 'APPROVED', grossTotal: 99999, netTotal: 88888 }
    });
    plantAuditRow({
      username: 'manager', action: 'PAYROLL_LINE_CORRECTED', entityType: 'PAYROLL_RUN', entityId: String(runId),
      entityLabel: 'PAY-2026-0001',
      message: 'تم تصحيح سطر الموظف في مسير PAY-2026-0001 يدويًا',
      before: { grossSalary: 9500, netSalary: 7800 },
      after: { grossSalary: 9600, netSalary: 7900 }
    });
    const r = await ask(api, token, 'مين عمل إيه النهاردة؟');
    // 2 payroll rows + the LOGIN row the login itself wrote.
    assert.equal(r.rich.totalCount, 3);
    assert.equal(r.rich.rows[0].isPayroll, true);
    assert.equal(r.rich.rows[1].isPayroll, true);
    assert.match(r.answer, /PAY-2026-0001/);
    assert.match(r.answer, /2026-12/);
    const payload = JSON.stringify(r);
    for (const leak of ['99,999', '99999', '88,888', '88888', '9500', '7800', '9600', '7900']) {
      assert.doesNotMatch(payload, new RegExp(leak), `salary/total ${leak} must never appear`);
    }
    assert.equal(r.rich.rows[0].message, null);
    assert.equal(r.rich.rows[0].payrollPeriod, '2026-12');
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* live: booking history                                               */
/* ------------------------------------------------------------------ */

test('live: booking history shows the booking rows, newest first, other bookings excluded', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const bk1 = bookingRow('BK-2026-0001');
    const bk2 = bookingRow('BK-2026-0002');
    plantAuditRow({
      username: 'manager', action: 'BOOKING_CREATED', entityType: 'BOOKING', entityId: String(bk1.id),
      entityLabel: 'BK-2026-0001', message: 'تم إنشاء الحجز BK-2026-0001', createdAt: utcTs(0, 0.5)
    });
    plantAuditRow({
      username: 'reception', action: 'STAY_MODIFIED', entityType: 'STAY', entityId: String(bk1.stayId),
      entityLabel: 'ST-2026-0001', message: 'تم تعديل سعر الليلة من 1800 إلى 1500 EGP', createdAt: utcTs(0, 0.25)
    });
    plantAuditRow({
      username: 'manager', action: 'RATE_CHANGE_BY_SYSTEM_ADMIN', entityType: 'BOOKING', entityId: String(bk1.id),
      entityLabel: 'BK-2026-0001',
      message: 'غيّر مدير النظام سعر الليلة للغرفة 101 من 1800 إلى 1500 EGP بلا اعتماد',
      before: { nightlyRate: 1800 }, after: { nightlyRate: 1500, currency: 'EGP', directBySystemAdmin: true },
      createdAt: utcTs()
    });
    // Another booking's row must NOT appear.
    plantAuditRow({
      username: 'manager', action: 'BOOKING_CREATED', entityType: 'BOOKING', entityId: String(bk2.id),
      entityLabel: 'BK-2026-0002', message: 'تم إنشاء الحجز BK-2026-0002 — لازم ما يظهرش'
    });

    const r = await ask(api, token, 'إيه اللي اتغير في الحجز BK-2026-0001؟');
    assert.equal(r.intent, 'audit_booking_history');
    assert.equal(r.rich.bookingNumber, 'BK-2026-0001');
    assert.equal(r.rich.totalCount, 3);
    assert.equal(r.rich.rows[0].action, 'RATE_CHANGE_BY_SYSTEM_ADMIN');
    assert.match(r.answer, /1800/);
    assert.match(r.answer, /1500/);
    assert.match(r.answer, /Khaled Mansour El-Sayed/);
    assert.match(r.answer, /غرفة 101/);
    assert.doesNotMatch(r.answer, /BK-2026-0002/);
  } finally {
    await close();
  }
});

test('live: booking history for an unknown number says so', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const r = await ask(api, token, 'إيه اللي اتغير في الحجز BK-2026-9999؟');
    assert.equal(r.intent, 'audit_booking_history');
    assert.match(r.answer, /مفيش حجز برقم BK-2026-9999/);
    assert.equal(r.rich.notFound, 'BK-2026-9999');
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* live: price change                                                  */
/* ------------------------------------------------------------------ */

test('live: price change shows who changed room 101, old vs new, other rooms excluded', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const bk = bookingRow('BK-2026-0001');
    plantAuditRow({
      username: 'reception', action: 'RATE_CHANGE_REQUESTED', entityType: 'BOOKING', entityId: String(bk.id),
      entityLabel: 'BK-2026-0001',
      message: 'طلب عمر خالد خفض سعر الليلة للغرفة 101 من 1800 إلى 1500 EGP — الطلب APR-2026-0001 بانتظار الاعتماد — السبب: ضيف دائم',
      before: { nightlyRate: 1800, halfDayAmount: 900, totalRoomAmount: 6300 },
      after: { requestedNightlyRate: 1500, halfDayAmount: 750, approvalRequestNumber: 'APR-2026-0001' },
      createdAt: utcTs(0, 0.25)
    });
    plantAuditRow({
      username: 'manager', action: 'RATE_CHANGE_BY_SYSTEM_ADMIN', entityType: 'BOOKING', entityId: String(bk.id),
      entityLabel: 'BK-2026-0001',
      message: 'غيّر مدير النظام سعر الليلة للغرفة 101 من 1500 إلى 1400 EGP بلا اعتماد (تغيير مباشر مسجَّل)',
      before: { nightlyRate: 1500, halfDayAmount: 750, currency: 'EGP' },
      after: { nightlyRate: 1400, halfDayAmount: 700, currency: 'EGP', directBySystemAdmin: true },
      createdAt: utcTs()
    });
    plantAuditRow({
      username: 'manager', action: 'RATE_CHANGE_REJECTED', entityType: 'BOOKING', entityId: String(bk.id),
      entityLabel: 'BK-2026-0001',
      message: 'تم رفض خفض سعر الليلة للغرفة 101 من 1800 إلى 1200 EGP على الحجز BK-2026-0001 — رفضه طارق منصور',
      before: { nightlyRate: 1800 },
      after: { nightlyRate: 1800, requestedNightlyRate: 1200, approvalRequestNumber: 'APR-2026-0002' },
      createdAt: utcTs(0, 0.5)
    });
    // Room 102's change must NOT appear.
    plantAuditRow({
      username: 'manager', action: 'RATE_CHANGE_BY_SYSTEM_ADMIN', entityType: 'BOOKING', entityId: String(bk.id),
      entityLabel: 'BK-2026-0001',
      message: 'غيّر مدير النظام سعر الليلة للغرفة 102 من 2600 إلى 2500 EGP بلا اعتماد',
      before: { nightlyRate: 2600 }, after: { nightlyRate: 2500, currency: 'EGP' }
    });

    const r = await ask(api, token, 'مين غيّر سعر غرفة 101؟');
    assert.equal(r.intent, 'audit_price_change');
    assert.equal(r.rich.roomNumber, '101');
    assert.equal(r.rich.totalCount, 3);
    assert.equal(r.rich.priceRows.length, 3);
    // Newest first: the REJECTED row (planted last) is first.
    assert.equal(r.rich.priceRows[0].action, 'RATE_CHANGE_REJECTED');
    // The direct change (1500 → 1400).
    const direct = r.rich.priceRows.find((p: any) => p.action === 'RATE_CHANGE_BY_SYSTEM_ADMIN');
    assert.equal(direct.oldRate, 1500);
    assert.equal(direct.newRate, 1400);
    assert.equal(direct.currency, 'EGP');
    // The requested row keeps the requested rate + approval number.
    const requested = r.rich.priceRows.find((p: any) => p.action === 'RATE_CHANGE_REQUESTED');
    assert.equal(requested.oldRate, 1800);
    assert.equal(requested.newRate, 1500);
    assert.equal(requested.approvalNumber, 'APR-2026-0001');
    // The rejected row keeps the requested (refused) rate.
    const rejected = r.rich.priceRows.find((p: any) => p.action === 'RATE_CHANGE_REJECTED');
    assert.equal(rejected.newRate, 1200);
    assert.equal(rejected.approvalNumber, 'APR-2026-0002');
    assert.match(r.answer, /1,800/);
    assert.match(r.answer, /1,500/);
    assert.match(r.answer, /1,400/);
    assert.doesNotMatch(r.answer, /غرفة 102/);
    assert.doesNotMatch(r.answer, /2,600|2,500/);
  } finally {
    await close();
  }
});

test('live: price change with no room asks for the room number', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const r = await ask(api, token, 'مين غيّر سعر الليلة؟');
    assert.equal(r.intent, 'audit_price_change');
    assert.match(r.answer, /قولي رقم الغرفة/);
  } finally {
    await close();
  }
});

test('live: price change with no rows says so', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const r = await ask(api, token, 'مين غيّر سعر غرفة 304؟');
    assert.equal(r.intent, 'audit_price_change');
    assert.equal(r.rich.totalCount, 0);
    assert.match(r.answer, /مفيش أي تغيير سعر مسجَّل لغرفة 304/);
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* live: logins                                                        */
/* ------------------------------------------------------------------ */

test('live: logins group by user per day, yesterday vs today', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    plantAuditRow({ username: 'manager', action: 'LOGIN', entityType: 'USER', entityId: String(userId('manager')), createdAt: utcTs(0, 0.25) });
    plantAuditRow({ username: 'manager', action: 'LOGIN', entityType: 'USER', entityId: String(userId('manager')), createdAt: utcTs() });
    plantAuditRow({ username: 'reception', action: 'LOGIN', entityType: 'USER', entityId: String(userId('reception')), createdAt: utcTs(0, 0.5) });
    plantAuditRow({ username: 'manager', action: 'LOGIN', entityType: 'USER', entityId: String(userId('manager')), createdAt: utcTs(1, 2) });
    plantAuditRow({ username: 'reception', action: 'LOGIN', entityType: 'USER', entityId: String(userId('reception')), createdAt: utcTs(3) });

    const today = await ask(api, token, 'مين دخل على النظام النهاردة؟');
    assert.equal(today.intent, 'audit_logins');
    // 3 planted logins + the LOGIN row the login itself wrote (manager).
    assert.equal(today.rich.totalLogins, 4);
    assert.equal(today.rich.loginGroups.length, 2);
    const mgr = today.rich.loginGroups.find((g: any) => g.username === 'manager');
    assert.equal(mgr.count, 3);
    assert.ok(mgr.firstAt < mgr.lastAt, 'first login is earlier than last login');
    assert.match(today.answer, /4 دخول/);

    const yesterday = await ask(api, token, 'مين دخل على النظام امبارح؟');
    assert.equal(yesterday.rich.totalLogins, 1);
    assert.equal(yesterday.rich.loginGroups.length, 1);
    assert.equal(yesterday.rich.loginGroups[0].username, 'manager');
    assert.equal(yesterday.rich.loginGroups[0].count, 1);
  } finally {
    await close();
  }
});

/* ------------------------------------------------------------------ */
/* live: approval decisions                                            */
/* ------------------------------------------------------------------ */

test('live: approval decisions filter by rejected / approved / all, with request numbers', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const req1 = plantApprovalRequest('APR-2026-0011', 'PAYMENT_RECEIPT');
    const req2 = plantApprovalRequest('APR-2026-0012', 'EXPENSE_PAYMENT');
    const req3 = plantApprovalRequest('APR-2026-0013', 'EXPENSE_PAYMENT');
    plantAuditRow({
      username: 'manager', action: 'APPROVAL_REJECTED', entityType: 'APPROVAL_REQUEST', entityId: String(req1),
      reason: 'مبلغ غير مكتمل', after: { status: 'REJECTED', operationType: 'PAYMENT_RECEIPT' }
    });
    plantAuditRow({
      username: 'manager', action: 'APPROVAL_APPROVED', entityType: 'APPROVAL_REQUEST', entityId: String(req2),
      reason: 'تمام', after: { status: 'APPROVED', operationType: 'EXPENSE_PAYMENT' }
    });
    plantAuditRow({
      username: 'admin', action: 'SELF_APPROVAL_BY_SYSTEM_ADMIN', entityType: 'APPROVAL_REQUEST', entityId: String(req3),
      reason: 'مستعجل', after: { status: 'APPROVED', operationType: 'EXPENSE_PAYMENT', selfDecisionBySystemAdmin: true }
    });
    // Yesterday's rejection must NOT appear in today's answers.
    plantAuditRow({
      username: 'manager', action: 'APPROVAL_REJECTED', entityType: 'APPROVAL_REQUEST', entityId: String(req1),
      reason: 'رفض امبارح — لازم ما يظهرش', createdAt: utcTs(1, 2)
    });

    const rejected = await ask(api, token, 'فيه حد رفض موافقة النهاردة؟');
    assert.equal(rejected.intent, 'audit_approval_decisions');
    assert.equal(rejected.rich.decisionFilter, 'rejected');
    assert.equal(rejected.rich.decisions.length, 1);
    assert.equal(rejected.rich.decisions[0].requestNumber, 'APR-2026-0011');
    assert.equal(rejected.rich.decisions[0].decision, 'rejected');
    assert.match(rejected.answer, /مبلغ غير مكتمل/);
    assert.doesNotMatch(rejected.answer, /رفض امبارح/);

    const approved = await ask(api, token, 'مين وافق على موافقة النهاردة؟');
    assert.equal(approved.rich.decisionFilter, 'approved');
    assert.equal(approved.rich.decisions.length, 2);
    assert.deepEqual(
      approved.rich.decisions.map((d: any) => d.requestNumber).sort(),
      ['APR-2026-0012', 'APR-2026-0013']
    );

    const all = await ask(api, token, 'فيه حد رفض أو وافق على موافقة النهاردة؟');
    assert.equal(all.rich.decisionFilter, 'all');
    assert.equal(all.rich.decisions.length, 3);
    const self = all.rich.decisions.find((d: any) => d.requestNumber === 'APR-2026-0013');
    assert.equal(self.selfDecision, true);
    assert.match(all.answer, /قرار بنفسه/);
  } finally {
    await close();
  }
});

test('live: approval decisions with none today says so', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const token = await loginAs(api, 'manager');
    const r = await ask(api, token, 'فيه حد رفض موافقة النهاردة؟');
    assert.equal(r.intent, 'audit_approval_decisions');
    assert.equal(r.rich.decisions.length, 0);
    assert.match(r.answer, /محدش رفض أي موافقة/);
  } finally {
    await close();
  }
});
