import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * QA 2026-12-26 — «الانقطاع وسط المعاملة والاسترداد» (local SQLite,
 * seed/test data only, fresh DB per scenario, deleted after).
 *
 * Fault injection = SQLite triggers that RAISE(ABORT) on a chosen
 * table insert, i.e. the write dies mid-transaction after partial
 * writes. "Response lost after commit" = replay the same request
 * with the same Idempotency-Key. Invariants: no duplicated or lost
 * money, no half state (paid booking without journal, executed
 * approval without effect or the reverse), GL balanced, refusals
 * are specific Arabic — and a retry always converges to exactly
 * one execution.
 *
 * Real-Postgres races (cross-user same-key duplicate, day-lock
 * wait, backend kill mid-decide) were proven against a local
 * throwaway PG 16 in this round; see the round report. The
 * structural PG-migration assertions below keep the empty
 * schema-q.sql defect from returning.
 */

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-qa26-int-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as { port: number };
  const close = async () => {
    await new Promise<void>((r) => server.close(() => r()));
    closeDatabase();
    for (const s of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + s)) { try { fs.unlinkSync(dbPath + s); } catch { /* ignore */ } }
    }
  };
  return { baseUrl: `http://127.0.0.1:${addr.port}`, close };
}

function makeApi(baseUrl: string) {
  return async (urlPath: string, options: {
    method?: string; token?: string; body?: unknown; rawBody?: string;
    headers?: Record<string, string>;
  } = {}) => {
    const headers: Record<string, string> = { ...(options.headers || {}) };
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.rawBody !== undefined) { headers['Content-Type'] = 'application/json'; body = options.rawBody; }
    else if (options.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(options.body); }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    let json: Record<string, any> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    return { status: res.status, json };
  };
}
type Api = ReturnType<typeof makeApi>;
const ARABIC = /[\u0600-\u06FF]/;

async function loginAs(api: Api, username: string, withShift = true): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception' && withShift) await api('/api/shifts/open', { method: 'POST', token: String(res.json.token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}
const today = () => new Date().toISOString().slice(0, 10);
function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const db = () => getDb();
const one = (sql: string, ...p: unknown[]) => db().prepare(sql).get(...(p as never[])) as Record<string, any>;
const count = (sql: string, ...p: unknown[]) => Number(one(sql, ...p).n);
function roomId(num: string): number {
  return Number(one('SELECT id FROM rooms WHERE room_number = ?', num).id);
}
function portion(containerCode: string, boxCode: string): number {
  const row = one(
    `SELECT cbc.balance AS b FROM cash_box_containers cbc
     JOIN cash_containers cc ON cc.id = cbc.container_id
     JOIN cash_boxes cb ON cb.id = cbc.cash_box_id
     WHERE cc.code = ? AND cb.code = ?`, containerCode, boxCode);
  return Number(row?.b ?? 0);
}
function assertGlBalanced() {
  assert.equal(count(
    `SELECT COUNT(*) AS n FROM (
       SELECT je.id FROM journal_entries je JOIN journal_lines jl ON jl.journal_entry_id = je.id
       WHERE je.status = 'POSTED' GROUP BY je.id HAVING ABS(SUM(jl.debit) - SUM(jl.credit)) > 0.01)`),
    0, 'every POSTED journal balances');
  assert.equal(count('SELECT COUNT(*) AS n FROM cash_box_containers WHERE balance < -0.001'),
    0, 'no negative container portion');
}
/** Arm a mid-transaction fault: INSERT into `table` aborts. */
function armFault(table: string) {
  db().exec(`CREATE TRIGGER qa26_fault BEFORE INSERT ON ${table}
             BEGIN SELECT RAISE(ABORT, 'QA26_FAULT_INJECTED'); END;`);
}
function disarmFault() {
  db().exec('DROP TRIGGER IF EXISTS qa26_fault;');
}
async function checkedIn(api: Api, rec: string, room = '102') {
  const t = today();
  const bk = await api('/api/reservations/bookings', {
    method: 'POST', token: rec, headers: { 'Idempotency-Key': `qa26-bk-${room}-${Math.random()}` },
    body: { primaryGuestId: 1, stays: [{ roomId: roomId(room), checkInDate: t, checkOutDate: addDays(t, 2), adults: 1, guestIds: [1] }] }
  });
  assert.equal(bk.status, 201, JSON.stringify(bk.json));
  const ci = await api(`/api/reservations/stays/${bk.json.stays[0].id}/check-in`, { method: 'POST', token: rec, body: {} });
  assert.equal(ci.status, 200, JSON.stringify(ci.json));
  return { bookingId: Number(bk.json.bookingId), stayId: Number(bk.json.stays[0].id) };
}
async function cashIds(api: Api, mgr: string) {
  const containers = (await api('/api/cash/containers', { token: mgr })).json.containers as Array<{ id: number; code: string; currency: string }>;
  const boxes = (await api('/api/cash/boxes', { token: mgr })).json.boxes as Array<{ id: number; code: string }>;
  return {
    containerId: Number(containers.find((c) => c.code === 'CNT-CB-FB')?.id),
    fdBoxId: Number(boxes.find((b) => b.code === 'CB-FD')?.id),
    mainBoxId: Number(boxes.find((b) => b.code === 'CB-MAIN')?.id),
    dest: containers.find((c) => c.currency === 'EGP' && c.code !== 'CNT-CB-FB')!,
    containers
  };
}

test('I1. Payment create dies mid-transaction (approval row / idempotency row): nothing half-lands, same-key retry executes once', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn(api, rec);
    const fdBefore = portion('CNT-CB-FB', 'CB-FD');
    const body = { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 700, notes: 'QA26 fault payment' };

    // Fault A: approval_requests insert aborts AFTER the payment row.
    armFault('approval_requests');
    const f1 = await api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i1' }, body });
    disarmFault();
    assert.ok(f1.status >= 500, `fault surfaces as 5xx, got ${f1.status}`);
    assert.match(String(f1.json.message || ''), ARABIC);
    assert.equal(count('SELECT COUNT(*) AS n FROM payments WHERE booking_id = ?', bookingId), 0, 'no orphan payment');
    assert.equal(count("SELECT COUNT(*) AS n FROM idempotency_keys WHERE idem_key = 'qa26-i1'"), 0, 'key not burned by the fault');

    // Fault B: idempotency_keys insert aborts AFTER the whole
    // operation (payment + approval + notification) — the classic
    // "committed but response lost" twin: everything must roll back.
    armFault('idempotency_keys');
    const f2 = await api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i1' }, body });
    disarmFault();
    assert.ok(f2.status >= 500);
    assert.equal(count('SELECT COUNT(*) AS n FROM payments WHERE booking_id = ?', bookingId), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM approval_requests WHERE operation_type = 'PAYMENT' AND booking_id = ?", bookingId), 0);

    // Retry with the SAME key now executes exactly once; a further
    // replay (response lost after commit) returns the same payment.
    const ok = await api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i1' }, body });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    const replay = await api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i1' }, body });
    assert.equal(replay.status, 201);
    assert.equal(replay.json.paymentId, ok.json.paymentId);
    assert.equal(count('SELECT COUNT(*) AS n FROM payments WHERE booking_id = ?', bookingId), 1);
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdBefore, 'pending still moves no money');
    assertGlBalanced();
  } finally { await close(); }
});

test('I2. Approval decide (approve + reject) dies mid-transaction: no journal/decision/effect, retry once, replay no-op', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn(api, rec);
    const fdBefore = portion('CNT-CB-FB', 'CB-FD');
    const mkPay = async (key: string, amount: number) => {
      const r = await api('/api/payments', {
        method: 'POST', token: rec, headers: { 'Idempotency-Key': key },
        body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount, notes: 'QA26 decide fault' }
      });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return Number(r.json.approvalRequestId);
    };

    const a1 = await mkPay('qa26-i2-p1', 1000);
    armFault('journal_lines');
    const f = await api(`/api/approvals/${a1}/decide`, {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i2-d1' },
      body: { decision: 'APPROVED', reason: 'QA26' }
    });
    disarmFault();
    assert.ok(f.status >= 500, `decide fault 5xx, got ${f.status}`);
    assert.equal(one('SELECT status FROM approval_requests WHERE id = ?', a1).status, 'PENDING_APPROVAL');
    assert.equal(count('SELECT COUNT(*) AS n FROM approval_decisions WHERE approval_request_id = ?', a1), 0);
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdBefore, 'no cash moved');
    assert.equal(count(
      `SELECT COUNT(*) AS n FROM journal_entries WHERE source_module = 'PAYMENTS'
       AND source_id = (SELECT entity_id FROM approval_requests WHERE id = ?)`, a1), 0, 'no journal');

    const ok = await api(`/api/approvals/${a1}/decide`, {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i2-d1' },
      body: { decision: 'APPROVED', reason: 'QA26' }
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const replay = await api(`/api/approvals/${a1}/decide`, {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i2-d1' },
      body: { decision: 'APPROVED', reason: 'QA26' }
    });
    assert.equal(replay.status, 200, 'lost-response replay returns the stored decision');
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdBefore + 1000, 'money moved exactly once');
    assert.equal(count('SELECT COUNT(*) AS n FROM approval_decisions WHERE approval_request_id = ?', a1), 1);

    // Reject path with fault on the decision row itself.
    const a2 = await mkPay('qa26-i2-p2', 400);
    armFault('approval_decisions');
    const fr = await api(`/api/approvals/${a2}/decide`, {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i2-d2' },
      body: { decision: 'REJECTED', reason: 'QA26 reject fault' }
    });
    disarmFault();
    assert.ok(fr.status >= 500);
    assert.equal(one('SELECT status FROM approval_requests WHERE id = ?', a2).status, 'PENDING_APPROVAL');
    const okR = await api(`/api/approvals/${a2}/decide`, {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i2-d2' },
      body: { decision: 'REJECTED', reason: 'QA26 reject fault' }
    });
    assert.equal(okR.status, 200, JSON.stringify(okR.json));
    assert.equal(one('SELECT status FROM approval_requests WHERE id = ?', a2).status, 'REJECTED');
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdBefore + 1000, 'rejected payment never moved cash');
    assertGlBalanced();
  } finally { await close(); }
});

test('I3. Two-level approval: level-2 with the SAME key as level-1 (other approver) executes; cross-user payment replay still protected', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const acc = await loginAs(api, 'acc_manager');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn(api, rec);
    const fdBefore = portion('CNT-CB-FB', 'CB-FD');

    const ref = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i3-ref' },
      body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 300, direction: 'REFUND', notes: 'QA26 two-level' }
    });
    assert.equal(ref.status, 201, JSON.stringify(ref.json));
    const apprId = Number(ref.json.approvalRequestId);
    const dBody = { decision: 'APPROVED', reason: 'QA26 decide' };
    const l1 = await api(`/api/approvals/${apprId}/decide`, { method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i3-decide' }, body: dBody });
    assert.equal(l1.status, 200, JSON.stringify(l1.json));
    assert.equal(l1.json.executed, false);
    // Before the fix this replayed the level-1 response (200,
    // executed:false) and level 2 silently never ran.
    const l2 = await api(`/api/approvals/${apprId}/decide`, { method: 'POST', token: acc, headers: { 'Idempotency-Key': 'qa26-i3-decide' }, body: dBody });
    assert.equal(l2.status, 200, JSON.stringify(l2.json));
    assert.equal(one('SELECT status FROM approval_requests WHERE id = ?', apprId).status, 'APPROVED', 'level 2 executed');
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdBefore - 300, 'refund cash left exactly once');
    assert.equal(count('SELECT COUNT(*) AS n FROM approval_decisions WHERE approval_request_id = ? AND decision = \'APPROVED\'', apprId), 2);
    // Level-2 replay by the same approver/key is a no-op.
    const l2r = await api(`/api/approvals/${apprId}/decide`, { method: 'POST', token: acc, headers: { 'Idempotency-Key': 'qa26-i3-decide' }, body: dBody });
    assert.equal(l2r.status, 200);
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdBefore - 300);

    // The shift-change device-queue protection stays: another user
    // syncing the same queued payment key replays, never duplicates.
    const payBody = { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 250, notes: 'QA26 queue sync' };
    const p1 = await api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i3-queue' }, body: payBody });
    const p2 = await api('/api/payments', { method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i3-queue' }, body: payBody });
    assert.equal(p1.status, 201); assert.equal(p2.status, 201);
    assert.equal(p2.json.paymentId, p1.json.paymentId, 'cross-user queue replay, one payment');
    assertGlBalanced();
  } finally { await close(); }
});

test('I4. Key semantics: reordered JSON replays, different payload conflicts, overlong key refused, returned refusal not pinned to the key', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn(api, rec);

    const raw1 = `{"bookingId":${bookingId},"guestId":1,"containerId":${containerId},"cashBoxId":${fdBoxId},"paymentMethod":"CASH","amount":300,"notes":"QA26 order"}`;
    const raw2 = `{"notes":"QA26 order","amount":300,"paymentMethod":"CASH","cashBoxId":${fdBoxId},"containerId":${containerId},"guestId":1,"bookingId":${bookingId}}`;
    const b1 = await api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i4' }, rawBody: raw1 });
    const b2 = await api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i4' }, rawBody: raw2 });
    assert.equal(b1.status, 201, JSON.stringify(b1.json));
    assert.equal(b2.status, 201, `reordered retry must replay, got ${b2.status} ${JSON.stringify(b2.json)}`);
    assert.equal(b2.json.paymentId, b1.json.paymentId);

    const diff = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i4' },
      body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 301, notes: 'QA26 order' }
    });
    assert.equal(diff.status, 409);
    assert.equal(diff.json.error, 'IDEMPOTENCY_CONFLICT');
    assert.match(String(diff.json.message), ARABIC);
    assert.equal(count('SELECT COUNT(*) AS n FROM payments WHERE booking_id = ? AND amount = 301', bookingId), 0);

    const long = await api('/api/payments', {
      method: 'POST', token: rec, headers: { 'Idempotency-Key': 'x'.repeat(300) },
      body: { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 10, notes: 'QA26 long key' }
    });
    assert.equal(long.status, 400);
    assert.match(String(long.json.message), ARABIC);

    // Returned (not thrown) 409 must not pin the key: laundry
    // service duplicate code, then the blocker is removed and the
    // same-key retry executes.
    const svc = { code: 'QA26-SVC', nameAr: 'خدمة اختبار', nameEn: 'QA26 svc', price: 50 };
    const s1 = await api('/api/laundry/services', { method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i4-svc1' }, body: svc });
    assert.equal(s1.status, 201, JSON.stringify(s1.json));
    const s2 = await api('/api/laundry/services', { method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i4-svc2' }, body: svc });
    assert.equal(s2.status, 409);
    assert.equal(s2.json.error, 'DUPLICATE_CODE');
    db().prepare("DELETE FROM laundry_services WHERE code = 'QA26-SVC'").run();
    const s3 = await api('/api/laundry/services', { method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i4-svc2' }, body: svc });
    assert.equal(s3.status, 201, `same-key retry after blocker cleared must execute: ${JSON.stringify(s3.json)}`);
    assertGlBalanced();
  } finally { await close(); }
});

test('I5. Night close dies mid-transaction + lost-response replay + keyless retry refused clearly', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const review = await api('/api/night-audit/review', { token: mgr });
    assert.equal(review.status, 200, JSON.stringify(review.json));
    const date = String(review.json.review.date);
    const body = { date, confirmations: { cashCounted: true, arrivalsReviewed: true, duesReviewed: true }, overrideReason: 'QA26 close fault' };

    armFault('night_audits');
    const f = await api('/api/night-audit/close', { method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i5' }, body });
    disarmFault();
    assert.ok(f.status >= 500, `close fault 5xx, got ${f.status}`);
    assert.equal(count("SELECT COUNT(*) AS n FROM night_audits WHERE audit_date = ? AND status = 'CLOSED'", date), 0, 'day not half-closed');

    const ok = await api('/api/night-audit/close', { method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i5' }, body });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const replay = await api('/api/night-audit/close', { method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i5' }, body });
    assert.equal(replay.status, 200, 'lost-response replay');
    assert.equal(count("SELECT COUNT(*) AS n FROM night_audits WHERE audit_date = ? AND status = 'CLOSED'", date), 1);
    const keyless = await api('/api/night-audit/close', { method: 'POST', token: mgr, body });
    assert.equal(keyless.status, 409, 'keyless retry refused, not double-closed');
    assert.match(String(keyless.json.message || ''), ARABIC);
    assertGlBalanced();
  } finally { await close(); }
});

test('I6. Shift open / custody / full handover / close: keyed replay, keyless custody duplicate refused, handover fault rolls back', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception', false); // I6 opens itself
    const openBody = { shiftName: 'MORNING', openingCashCounted: 0 };
    const o1 = await api('/api/shifts/open', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i6-open' }, body: openBody });
    assert.equal(o1.status, 201, JSON.stringify(o1.json));
    const shiftId = Number(o1.json.shift.id);
    const o2 = await api('/api/shifts/open', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i6-open' }, body: openBody });
    assert.equal(o2.status, 201, 'lost-response open replays instead of SHIFT_ALREADY_OPEN');
    assert.equal(Number(o2.json.shift.id), shiftId);
    assert.equal(count("SELECT COUNT(*) AS n FROM fd_shifts WHERE status = 'OPEN'"), 1);

    const mgr = await loginAs(api, 'manager');
    const { containerId } = await cashIds(api, mgr);
    const fdUser = one("SELECT id FROM users WHERE username = 'fd_manager'");
    const custBody = { toUserId: fdUser.id, containerId, amount: 200, note: 'QA26 custody' };
    const c1 = await api(`/api/shifts/${shiftId}/handovers`, { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i6-cust' }, body: custBody });
    assert.equal(c1.status, 201, JSON.stringify(c1.json));
    const c2 = await api(`/api/shifts/${shiftId}/handovers`, { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i6-cust' }, body: custBody });
    assert.equal(c2.status, 201);
    assert.equal(c2.json.handover.id, c1.json.handover.id, 'keyed custody replay, one record');
    const c3 = await api(`/api/shifts/${shiftId}/handovers`, { method: 'POST', token: rec, body: { ...custBody, amount: 150, note: 'QA26 custody keyless' } });
    assert.equal(c3.status, 201, JSON.stringify(c3.json));
    const c4 = await api(`/api/shifts/${shiftId}/handovers`, { method: 'POST', token: rec, body: { ...custBody, amount: 150, note: 'QA26 custody keyless' } });
    assert.equal(c4.status, 409, 'identical keyless custody resend refused');
    assert.equal(c4.json.error, 'DUPLICATE_SUSPECTED');
    assert.equal(count('SELECT COUNT(*) AS n FROM custody_handovers WHERE shift_id = ?', shiftId), 2);

    const preview = await api(`/api/shifts/${shiftId}/handover-preview`, { token: rec });
    const counts = (preview.json.containers as Array<{ containerId: number; expected: number }>)
      .map((c) => ({ containerId: c.containerId, counted: c.expected }));
    const hoBody = { counts, outgoingPassword: 'Kelany@2026', incomingUserId: fdUser.id, incomingPassword: 'Kelany@2026', notes: 'QA26 handover' };
    armFault('shift_handover_snapshots');
    const fh = await api(`/api/shifts/${shiftId}/full-handover`, { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i6-ho' }, body: hoBody });
    disarmFault();
    assert.ok(fh.status >= 500, `handover fault 5xx, got ${fh.status}`);
    assert.equal(count('SELECT COUNT(*) AS n FROM shift_handover_snapshots WHERE shift_id = ?', shiftId), 0);
    const h1 = await api(`/api/shifts/${shiftId}/full-handover`, { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i6-ho' }, body: hoBody });
    assert.equal(h1.status, 201, JSON.stringify(h1.json));
    const h2 = await api(`/api/shifts/${shiftId}/full-handover`, { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i6-ho' }, body: hoBody });
    assert.equal(h2.status, 201, 'lost-response handover replays the snapshot');
    assert.equal(count('SELECT COUNT(*) AS n FROM shift_handover_snapshots WHERE shift_id = ?', shiftId), 1);

    const closeBody = { countedCash: portion('CNT-CB-FB', 'CB-FD') };
    const cl1 = await api(`/api/shifts/${shiftId}/close`, { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i6-close' }, body: closeBody });
    assert.equal(cl1.status, 200, JSON.stringify(cl1.json));
    const cl2 = await api(`/api/shifts/${shiftId}/close`, { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i6-close' }, body: closeBody });
    assert.equal(cl2.status, 200, 'lost-response close replays');
    assertGlBalanced();
  } finally { await close(); }
});

test('I7. Payroll create/submit/approve/pay: fault at pay rolls back, same-key retry pays once, resends never re-pay', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const hr = await loginAs(api, 'hr');
    const mgr = await loginAs(api, 'manager');
    const treasurer = await loginAs(api, 'treasurer');
    // Previous month, one test employee present 28 days, salary 3000.
    const now = new Date();
    const prev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const period = prev.toISOString().slice(0, 7);
    const emp = await api('/api/hr/employees', {
      method: 'POST', token: hr,
      body: { employeeCode: 'QA26-EMP', fullName: 'موظف اختبار الانقطاع', department: 'الاستقبال', jobTitle: 'موظف', hireDate: `${period}-01`, baseSalary: 3000, shiftName: 'MORNING', allowances: [], salaryEffectiveFrom: `${period}-01` }
    });
    assert.equal(emp.status, 201, JSON.stringify(emp.json));
    const empId = Number(emp.json.employee.id);
    db().prepare("UPDATE employees SET leave_policy = 'NONE' WHERE id = ?").run(empId);
    const ins = db().prepare(
      `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method, device_id)
       VALUES (1, ?, ?, ?, ?, 'FINGERPRINT', 'QA26')`);
    for (let d = 1; d <= 28; d++) {
      const date = `${period}-${String(d).padStart(2, '0')}`;
      ins.run(empId, `${date} 06:00:00`, date, 'IN');
      ins.run(empId, `${date} 14:00:00`, date, 'OUT');
    }

    const runBody = { periodMonth: period };
    const r1 = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, headers: { 'Idempotency-Key': 'qa26-i7-run' }, body: runBody });
    assert.equal(r1.status, 201, JSON.stringify(r1.json));
    const runId = Number(r1.json.run.id);
    const r2 = await api('/api/hr/payroll/runs', { method: 'POST', token: hr, headers: { 'Idempotency-Key': 'qa26-i7-run' }, body: runBody });
    assert.equal(r2.status, 201);
    assert.equal(Number(r2.json.run.id), runId, 'lost-response run create replays');
    assert.equal(count('SELECT COUNT(*) AS n FROM payroll_runs WHERE period_month = ?', period), 1);

    const sub = await api(`/api/hr/payroll/runs/${runId}/submit`, { method: 'POST', token: hr, headers: { 'Idempotency-Key': 'qa26-i7-submit' }, body: {} });
    assert.equal(sub.status, 200, JSON.stringify(sub.json));
    const appr = await api(`/api/approvals/${sub.json.approvalRequestId}/decide`, {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i7-approve' },
      body: { decision: 'APPROVED', reason: 'QA26 payroll' }
    });
    assert.equal(appr.status, 200, JSON.stringify(appr.json));
    const detail = await api(`/api/hr/payroll/runs/${runId}`, { token: mgr });
    const net = Number(detail.json.run.net_total);
    assert.ok(net > 0, `net total positive, got ${net}`);
    const { containerId } = await cashIds(api, mgr);
    const portionBefore = count('SELECT COALESCE(SUM(balance),0) AS n FROM cash_box_containers WHERE container_id = ?', containerId);

    armFault('journal_lines');
    const fp = await api(`/api/hr/payroll/runs/${runId}/pay`, {
      method: 'POST', token: treasurer, headers: { 'Idempotency-Key': 'qa26-i7-pay' }, body: { containerId }
    });
    disarmFault();
    assert.ok(fp.status >= 500, `pay fault 5xx, got ${fp.status} ${JSON.stringify(fp.json)}`);
    assert.equal(one('SELECT status FROM payroll_runs WHERE id = ?', runId).status, 'APPROVED', 'run not half-paid');
    assert.equal(count('SELECT COALESCE(SUM(balance),0) AS n FROM cash_box_containers WHERE container_id = ?', containerId), portionBefore);

    const pay = await api(`/api/hr/payroll/runs/${runId}/pay`, {
      method: 'POST', token: treasurer, headers: { 'Idempotency-Key': 'qa26-i7-pay' }, body: { containerId }
    });
    assert.equal(pay.status, 200, JSON.stringify(pay.json));
    const payReplay = await api(`/api/hr/payroll/runs/${runId}/pay`, {
      method: 'POST', token: treasurer, headers: { 'Idempotency-Key': 'qa26-i7-pay' }, body: { containerId }
    });
    assert.equal(payReplay.status, 200);
    const payKeyless = await api(`/api/hr/payroll/runs/${runId}/pay`, {
      method: 'POST', token: treasurer, body: { containerId }
    });
    assert.ok([200, 409].includes(payKeyless.status), 'keyless resend is a no-op or a clear refusal');
    if (payKeyless.status === 200) assert.equal(payKeyless.json.alreadyPaid, true);
    assert.equal(count('SELECT COALESCE(SUM(balance),0) AS n FROM cash_box_containers WHERE container_id = ?', containerId),
      portionBefore - net, 'container paid exactly once');
    assertGlBalanced();
  } finally { await close(); }
});

test('I8. POS expense + container transfer: fault rolls back, keyed replay once, identical keyless resend refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const { containerId, fdBoxId, mainBoxId, dest } = await cashIds(api, mgr);
    const cat = one("SELECT id FROM expense_categories WHERE section = 'OPERATIONS' LIMIT 1");
    const expBody = {
      section: 'OPERATIONS', categoryId: cat.id, amount: 123, containerId,
      payee: 'مورد اختبار الانقطاع', date: today(), notes: 'QA26 expense',
      noReceiptReason: 'لا يوجد إيصال ورقي من البائع'
    };
    const fdBefore = portion('CNT-CB-FB', 'CB-FD');
    armFault('journal_lines');
    const fe = await api('/api/expenses', { method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i8-exp' }, body: expBody });
    disarmFault();
    assert.ok(fe.status >= 500, `expense fault 5xx, got ${fe.status}`);
    assert.equal(count("SELECT COUNT(*) AS n FROM expenses WHERE notes = 'QA26 expense'"), 0, 'no half expense');
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdBefore);

    const e1 = await api('/api/expenses', { method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i8-exp' }, body: expBody });
    assert.equal(e1.status, 201, JSON.stringify(e1.json));
    const e2 = await api('/api/expenses', { method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i8-exp' }, body: expBody });
    assert.equal(e2.status, 201);
    assert.equal(e2.json.expense.id, e1.json.expense.id);
    const e3 = await api('/api/expenses', { method: 'POST', token: mgr, body: { ...expBody, amount: 124, notes: 'QA26 expense keyless' } });
    assert.equal(e3.status, 201, JSON.stringify(e3.json));
    const e4 = await api('/api/expenses', { method: 'POST', token: mgr, body: { ...expBody, amount: 124, notes: 'QA26 expense keyless' } });
    assert.equal(e4.status, 409, 'identical keyless expense resend refused (was: posted twice)');
    assert.equal(e4.json.error, 'DUPLICATE_SUSPECTED');
    assert.equal(count("SELECT COUNT(*) AS n FROM expenses WHERE notes LIKE 'QA26 expense%'"), 2);

    const trBody = { fromContainerId: containerId, toContainerId: dest.id, amount: 50, fromCashBoxId: fdBoxId, toCashBoxId: mainBoxId, notes: 'QA26 transfer' };
    const fdMid = portion('CNT-CB-FB', 'CB-FD');
    armFault('journal_lines');
    const ft = await api('/api/cash/containers/transfer', { method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i8-tr' }, body: trBody });
    disarmFault();
    assert.ok(ft.status >= 500, `transfer fault 5xx, got ${ft.status}`);
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdMid, 'no half transfer');
    const t1 = await api('/api/cash/containers/transfer', { method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i8-tr' }, body: trBody });
    assert.equal(t1.status, 200, JSON.stringify(t1.json));
    const t2 = await api('/api/cash/containers/transfer', { method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i8-tr' }, body: trBody });
    assert.equal(t2.status, 200);
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdMid - 50, 'transfer moved exactly once');
    const t3 = await api('/api/cash/containers/transfer', { method: 'POST', token: mgr, body: { ...trBody, amount: 60, notes: 'QA26 transfer keyless' } });
    assert.equal(t3.status, 200, JSON.stringify(t3.json));
    const t4 = await api('/api/cash/containers/transfer', { method: 'POST', token: mgr, body: { ...trBody, amount: 60, notes: 'QA26 transfer keyless' } });
    assert.equal(t4.status, 409, 'identical keyless transfer resend refused (was: moved twice)');
    assert.equal(t4.json.error, 'DUPLICATE_SUSPECTED');
    assert.equal(portion('CNT-CB-FB', 'CB-FD'), fdMid - 110);
    assertGlBalanced();
  } finally { await close(); }
});

test('I9. No phantom broadcast: a rolled-back payment emits no WS notification and does not move live_version; the committed retry does', async () => {
  const { baseUrl, close } = await bootFresh();
  const events: Array<Record<string, any>> = [];
  let ws: WebSocket | undefined;
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn(api, rec);

    ws = new WebSocket(`${baseUrl.replace('http', 'ws')}/ws`);
    await new Promise<void>((resolve, reject) => {
      ws!.once('open', () => resolve());
      ws!.once('error', reject);
    });
    ws.on('message', (raw) => {
      try { events.push(JSON.parse(raw.toString())); } catch { /* ignore */ }
    });
    ws.send(JSON.stringify({ type: 'AUTH', token: mgr }));
    await new Promise((r) => setTimeout(r, 300));
    events.length = 0;
    const versionBefore = count('SELECT COALESCE((SELECT version FROM live_version WHERE property_id = 1), 0) AS n');

    const body = { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 500, notes: 'QA26 phantom' };
    armFault('idempotency_keys');
    const f = await api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i9' }, body });
    disarmFault();
    assert.ok(f.status >= 500);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(events.filter((e) => e.type === 'NOTIFICATION_CREATED').length, 0,
      `rolled-back payment must not broadcast, got ${JSON.stringify(events.map((e) => e.type))}`);
    assert.equal(count('SELECT COALESCE((SELECT version FROM live_version WHERE property_id = 1), 0) AS n'), versionBefore,
      'live_version must not move for a rolled-back write');
    assert.equal(count('SELECT COUNT(*) AS n FROM payments WHERE booking_id = ?', bookingId), 0);

    const ok = await api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i9' }, body });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(events.filter((e) => e.type === 'NOTIFICATION_CREATED').length >= 1,
      'committed retry broadcasts after commit');
    assertGlBalanced();
  } finally {
    ws?.close();
    await close();
  }
});

test('I10. Triple resend storm (concurrent + sequential, mixed users) and cross-property key isolation', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    const { containerId, fdBoxId } = await cashIds(api, mgr);
    const { bookingId } = await checkedIn(api, rec);
    const body = { bookingId, guestId: 1, containerId, cashBoxId: fdBoxId, paymentMethod: 'CASH', amount: 800, notes: 'QA26 storm' };
    const storm = await Promise.all([
      ...Array.from({ length: 10 }, () => api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i10' }, body })),
      ...Array.from({ length: 10 }, () => api('/api/payments', { method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa26-i10' }, body }))
    ]);
    assert.ok(storm.every((r) => r.status === 201), JSON.stringify(storm.map((r) => r.status)));
    assert.equal(new Set(storm.map((r) => r.json.paymentId)).size, 1, 'one payment across 20 mixed-user resends');
    for (let i = 0; i < 3; i++) {
      const again = await api('/api/payments', { method: 'POST', token: i % 2 ? mgr : rec, headers: { 'Idempotency-Key': 'qa26-i10' }, body });
      assert.equal(again.json.paymentId, storm[0].json.paymentId);
    }
    assert.equal(count('SELECT COUNT(*) AS n FROM payments WHERE booking_id = ? AND amount = 800', bookingId), 1);

    // Same key in ANOTHER property is an independent operation:
    // clone reception into a second test property and open its
    // shift with the same key/body property 1 used.
    const openBody = { shiftName: 'MORNING', openingCashCounted: 0 };
    const cur = await api('/api/shifts/current', { token: rec }); // auto-opened at login (shift gate)
    await api(`/api/shifts/${cur.json.shift.id}/close`, { method: 'POST', token: rec, body: { countedCash: 0 } });
    const o1 = await api('/api/shifts/open', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'qa26-i10-open' }, body: openBody });
    assert.equal(o1.status, 201, JSON.stringify(o1.json));
    const prop = db().prepare(
      `INSERT INTO properties (code, name_ar, name_en) VALUES ('QA26-P2', 'فندق اختبار ثانٍ', 'QA26 second')
       RETURNING id`).get() as { id: number };
    const recRow = one("SELECT * FROM users WHERE username = 'reception'");
    db().prepare(
      `INSERT INTO users (property_id, username, password_hash, full_name, role_id, department, is_active)
       VALUES (?, 'qa26_rec2', ?, 'QA26 reception 2', ?, ?, 1)`)
      .run(prop.id, recRow.password_hash, recRow.role_id, recRow.department);
    const fdBox = one("SELECT * FROM cash_boxes WHERE code = 'CB-FD'");
    db().prepare(
      `INSERT INTO cash_boxes (property_id, code, name_ar, name_en, department, account_id, is_active)
       VALUES (?, 'CB-FD', 'خزينة استقبال اختبار', 'QA26 FD', ?, ?, 1)`)
      .run(prop.id, fdBox.department, fdBox.account_id);
    const rec2 = await loginAs(api, 'qa26_rec2');
    const o2 = await api('/api/shifts/open', { method: 'POST', token: rec2, headers: { 'Idempotency-Key': 'qa26-i10-open' }, body: openBody });
    assert.equal(o2.status, 201, `other property executes independently: ${JSON.stringify(o2.json)}`);
    assert.notEqual(Number(o2.json.shift.id), Number(o1.json.shift.id));
    assert.equal(Number(o2.json.shift.property_id), Number(prop.id));
    assertGlBalanced();
  } finally { await close(); }
});

test('I11. Postgres migration files: schema-q (063) is not empty and 079 repairs training table + 078 on existing ledgers', () => {
  const q = fs.readFileSync(path.resolve('server/db/migrations-pg/schema-q.sql'), 'utf8');
  assert.match(q, /CREATE TABLE IF NOT EXISTS training_workspaces/);
  const af = fs.readFileSync(path.resolve('server/db/migrations-pg/schema-af.sql'), 'utf8');
  assert.match(af, /CREATE TABLE IF NOT EXISTS training_workspaces/);
  assert.match(af, /PROPERTY_COLLECTED/);
  const migrate = fs.readFileSync(path.resolve('server/db/pg-migrate.ts'), 'utf8');
  assert.match(migrate, /schema-af\.sql/);
  assert.match(migrate, /ids: \['079'\]/);
  // No other empty PG schema file may ship.
  for (const f of fs.readdirSync(path.resolve('server/db/migrations-pg'))) {
    if (!f.endsWith('.sql')) continue;
    const size = fs.statSync(path.resolve('server/db/migrations-pg', f)).size;
    assert.ok(size > 0, `${f} must not be empty`);
  }
});
