import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Night audit / day close (إقفال اليوم الليلي, migration 071).
 * Every test boots its own FRESH-SEED app+DB. Seed facts relied on:
 * - 1 pending approval (APR-2026-0001, PAYMENT_RECEIPT 2,000 EGP).
 * - Users: manager (HOTEL_MANAGER: night_audit.view+close),
 *   fd_manager (FRONT_DESK_MANAGER: view only), accountant (view
 *   only), reception (neither), admin (SYSTEM_ADMIN).
 * Extreme cases: double close, close with pending (blocked, then
 * manager override with reason), backdated edit into a closed day,
 * approving pending from a closed day, reversal as the correction
 * path, open shift hard block, reopen guards.
 */

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-night-audit-${Date.now()}-${bootN}.db`);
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

async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

const CONFIRM = { cashCounted: true, arrivalsReviewed: true, duesReviewed: true };

async function closeOwnShift(api: Api, token: string) {
  // Shift gate: receptionist opened his shift at login; night audit
  // rightly refuses to close the day over an open shift.
  const cur = await api('/api/shifts/current', { token });
  const id = cur.json.shift?.id;
  if (id) await api(`/api/shifts/${id}/close`, { method: 'POST', token, body: { countedCash: 0 } });
}

async function review(api: Api, token: string, date?: string) {
  const res = await api(`/api/night-audit/review${date ? `?date=${date}` : ''}`, { token });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json.review;
}

function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function cashContainerId(): number {
  const row = getDb()
    .prepare(`SELECT id FROM cash_containers WHERE kind = 'CASH' AND currency = 'EGP' ORDER BY id LIMIT 1`)
    .get() as { id: number };
  return row.id;
}

async function recordExpense(api: Api, token: string, date: string, key: string) {
  const cat = getDb().prepare("SELECT id FROM expense_categories WHERE section = 'OPERATIONS' LIMIT 1").get() as { id: number };
  return api('/api/expenses', {
    method: 'POST', token, headers: { 'Idempotency-Key': key },
    body: {
      section: 'OPERATIONS', categoryId: cat.id, amount: 120, containerId: cashContainerId(),
      payee: 'مورد اختبار الإقفال', date, notes: 'night audit test',
      noReceiptReason: 'لا يوجد إيصال ورقي من البائع'
    }
  });
}

test('review: shape, checklist, containers, occupancy; permission gates', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const accountant = await loginAs(api, 'accountant');
    const reception = await loginAs(api, 'reception');

    const denied = await api('/api/night-audit/review', { token: reception });
    assert.equal(denied.status, 403, 'reception has no night_audit.view');

    const r = await review(api, accountant);
    assert.equal(r.status, 'OPEN');
    assert.ok(r.date && r.today && r.baseCurrency);
    assert.ok(Array.isArray(r.checks) && r.checks.length >= 5);
    assert.ok(r.checks.some((c: any) => c.code === 'OPEN_SHIFT'));
    assert.ok(r.checks.some((c: any) => c.code === 'PENDING'));
    assert.ok(Array.isArray(r.containers) && r.containers.length > 0, 'cash per container present');
    assert.ok(r.containers.every((c: any) => typeof c.currentBalance === 'number'));
    assert.ok(r.occupancy.totalRooms > 0);
    assert.ok(Array.isArray(r.dues.items) && Array.isArray(r.movement.arrivals));
    assert.equal(r.pending.approvalsCount >= 1, true, 'seed pending approval is reported, never collected');
    assert.equal(r.requiresOverride, true);

    const closeDenied = await api('/api/night-audit/close', {
      method: 'POST', token: accountant, body: { date: r.date, confirmations: CONFIRM, overrideReason: 'سبب تجاوز واضح وكافٍ' }
    });
    assert.equal(closeDenied.status, 403, 'accountant may view but not close');

    const future = await review(api, mgr, addDays(r.today, 3));
    assert.equal(future.canClose, false, 'future day can never close');
    assert.ok(future.checks.some((c: any) => c.code === 'FUTURE_DATE' && !c.ok));
  } finally { await close(); }
});

test('close with pending: checklist + override guards, sign-off snapshot, double close 409', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const r = await review(api, mgr);

    const noConfirm = await api('/api/night-audit/close', {
      method: 'POST', token: mgr, body: { date: r.date, confirmations: { cashCounted: true }, overrideReason: 'سبب تجاوز واضح وكافٍ' }
    });
    assert.equal(noConfirm.status, 400);
    assert.equal(noConfirm.json.error, 'CHECKLIST_INCOMPLETE');

    const noOverride = await api('/api/night-audit/close', {
      method: 'POST', token: mgr, body: { date: r.date, confirmations: CONFIRM }
    });
    assert.equal(noOverride.status, 409, 'pending blocks the close without an override reason');
    assert.equal(noOverride.json.error, 'PENDING_OVERRIDE_REQUIRED');

    const closed = await api('/api/night-audit/close', {
      method: 'POST', token: mgr,
      body: { date: r.date, confirmations: CONFIRM, overrideReason: 'دفعة بانتظار إثبات التحويل من النزيل' }
    });
    assert.equal(closed.status, 200, JSON.stringify(closed.json));
    assert.equal(closed.json.close.status, 'CLOSED');
    assert.equal(closed.json.review.status, 'CLOSED');
    const snapshot = JSON.parse(closed.json.close.snapshot_json);
    assert.ok(snapshot.signOff?.name, 'manager sign-off frozen in snapshot');
    assert.equal(snapshot.overrideReason, 'دفعة بانتظار إثبات التحويل من النزيل');
    assert.ok(snapshot.pending.approvalsCount >= 1, 'pending list frozen, not absorbed');
    const audit = getDb()
      .prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'NIGHT_AUDIT_CLOSED'")
      .get() as { c: number };
    assert.equal(audit.c, 1, 'close is audited');

    const again = await api('/api/night-audit/close', {
      method: 'POST', token: mgr,
      body: { date: r.date, confirmations: CONFIRM, overrideReason: 'محاولة إقفال مزدوج للاختبار' }
    });
    assert.equal(again.status, 409, 'double close refused');
    assert.equal(again.json.error, 'ALREADY_CLOSED');

    const hist = await api('/api/night-audit/history', { token: mgr });
    assert.equal(hist.json.history.length, 1);
    assert.equal(hist.json.history[0].snapshot_json, undefined, 'history never ships snapshots');
  } finally { await close(); }
});

test('closed day is locked: backdated expense, new payment, approving old pending all 409; reject stays open', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');
    const treasurer = await loginAs(api, 'treasurer');
    const r = await review(api, mgr);
    await closeOwnShift(api, rec);
    const closed = await api('/api/night-audit/close', {
      method: 'POST', token: mgr,
      body: { date: r.date, confirmations: CONFIRM, overrideReason: 'دفعة بانتظار إثبات التحويل من النزيل' }
    });
    assert.equal(closed.status, 200, JSON.stringify(closed.json));

    const expToday = await recordExpense(api, treasurer, r.date, 'na-exp-today');
    assert.equal(expToday.status, 409, JSON.stringify(expToday.json));
    assert.equal(expToday.json.error, 'DAY_CLOSED');

    const expYesterday = await recordExpense(api, treasurer, addDays(r.date, -1), 'na-exp-yesterday');
    assert.equal(expYesterday.status, 409, 'earlier day is covered by the later close');
    assert.equal(expYesterday.json.error, 'DAY_CLOSED');

    const pay = await api('/api/payments', {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'na-pay-1' }, // manager: no shift, so DAY_CLOSED is the refusal tested
      body: { bookingId: 1, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount: 100, notes: 'after close' }
    });
    assert.equal(pay.status, 409, JSON.stringify(pay.json));
    assert.equal(pay.json.error, 'DAY_CLOSED');

    const pending = getDb()
      .prepare("SELECT id FROM approval_requests WHERE status = 'PENDING_APPROVAL' ORDER BY id LIMIT 1")
      .get() as { id: number };
    const approve = await api(`/api/approvals/${pending.id}/decide`, {
      method: 'POST', token: mgr, body: { decision: 'APPROVED', reason: 'محاولة اعتماد بعد الإقفال' }
    });
    assert.equal(approve.status, 409, JSON.stringify(approve.json));
    assert.equal(approve.json.error, 'DAY_CLOSED');

    const reject = await api(`/api/approvals/${pending.id}/decide`, {
      method: 'POST', token: mgr, body: { decision: 'REJECTED', reason: 'تنظيف المعلّقات بعد الإقفال' }
    });
    assert.equal(reject.status, 200, `rejecting pending stays open: ${JSON.stringify(reject.json)}`);
  } finally { await close(); }
});

test('correction by reversal still works on a closed day', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');

    const pay = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'na-rev-pay' },
      body: { bookingId: 1, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount: 300, notes: 'reversal-after-close test' }
    });
    assert.equal(pay.status, 201, JSON.stringify(pay.json));
    const approvalId = Number(pay.json.approvalRequestId);
    const dec = await api(`/api/approvals/${approvalId}/decide`, {
      method: 'POST', token: admin, body: { decision: 'APPROVED', reason: 'verified' }
    });
    assert.equal(dec.status, 200, JSON.stringify(dec.json));

    const r = await review(api, mgr);
    await closeOwnShift(api, rec);
    const closed = await api('/api/night-audit/close', {
      method: 'POST', token: mgr,
      body: { date: r.date, confirmations: CONFIRM, overrideReason: 'معلّقات أخرى بانتظار الإثبات غدًا' }
    });
    assert.equal(closed.status, 200, JSON.stringify(closed.json));

    const rev = await api(`/api/approvals/${approvalId}/reverse`, {
      method: 'POST', token: admin, body: { reason: 'تصحيح بعد الإقفال بعكس العملية' }
    });
    assert.equal(rev.status, 200, `reversal is the correction path: ${JSON.stringify(rev.json)}`);
    assert.equal(rev.json.status, 'REVERSED');
  } finally { await close(); }
});

test('open front-desk shift is a hard blocker, override cannot bypass it', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const r = await review(api, mgr);
    const db = getDb();
    const box = db.prepare('SELECT id FROM cash_boxes ORDER BY id LIMIT 1').get() as { id: number };
    const mgrRow = db.prepare("SELECT id FROM users WHERE username = 'manager'").get() as { id: number };
    db.prepare(
      `INSERT INTO fd_shifts (property_id, shift_number, shift_name, shift_date, cash_box_id, status, opened_by)
       VALUES (1, 'SH-TEST-NA', 'NIGHT', ?, ?, 'OPEN', ?)`
    ).run(r.date, box.id, mgrRow.id);

    const r2 = await review(api, mgr, r.date);
    assert.equal(r2.canClose, false);
    const attempt = await api('/api/night-audit/close', {
      method: 'POST', token: mgr,
      body: { date: r.date, confirmations: CONFIRM, overrideReason: 'محاولة تجاوز وردية مفتوحة للاختبار' }
    });
    assert.equal(attempt.status, 409);
    assert.equal(attempt.json.error, 'NIGHT_AUDIT_BLOCKED');
  } finally { await close(); }
});

test('reopen: manager-only, reason required, unlocks edits, re-close works', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const fdMgr = await loginAs(api, 'fd_manager');
    const treasurer = await loginAs(api, 'treasurer');
    const r = await review(api, mgr);
    const closed = await api('/api/night-audit/close', {
      method: 'POST', token: mgr,
      body: { date: r.date, confirmations: CONFIRM, overrideReason: 'دفعة بانتظار إثبات التحويل من النزيل' }
    });
    assert.equal(closed.status, 200, JSON.stringify(closed.json));

    const fdAttempt = await api('/api/night-audit/reopen', {
      method: 'POST', token: fdMgr, body: { date: r.date, reason: 'سبب إعادة فتح من مدير الاستقبال' }
    });
    assert.equal(fdAttempt.status, 403, 'reopen needs night_audit.close + manager role');

    const noReason = await api('/api/night-audit/reopen', {
      method: 'POST', token: mgr, body: { date: r.date, reason: 'قصير' }
    });
    assert.equal(noReason.status, 400);

    const reopened = await api('/api/night-audit/reopen', {
      method: 'POST', token: mgr, body: { date: r.date, reason: 'مصروف اتسجّل بتاريخ غلط ولازم يتصحح' }
    });
    assert.equal(reopened.status, 200, JSON.stringify(reopened.json));
    assert.equal(reopened.json.close.status, 'REOPENED');
    const audit = getDb()
      .prepare("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'NIGHT_AUDIT_REOPENED'")
      .get() as { c: number };
    assert.equal(audit.c, 1);

    const exp = await recordExpense(api, treasurer, r.date, 'na-exp-after-reopen');
    assert.equal(exp.status, 201, `edits unlock after reopen: ${JSON.stringify(exp.json)}`);

    const reclosed = await api('/api/night-audit/close', {
      method: 'POST', token: mgr,
      body: { date: r.date, confirmations: CONFIRM, overrideReason: 'معلّقات متبقية بانتظار الإثبات غدًا' }
    });
    assert.equal(reclosed.status, 200, JSON.stringify(reclosed.json));
    assert.equal(reclosed.json.close.status, 'CLOSED');

    const reopenAgain = await api('/api/night-audit/reopen', {
      method: 'POST', token: mgr, body: { date: addDays(r.date, -5), reason: 'يوم غير مقفول أصلًا للاختبار' }
    });
    assert.equal(reopenAgain.status, 409);
    assert.equal(reopenAgain.json.error, 'NOT_CLOSED');
  } finally { await close(); }
});
