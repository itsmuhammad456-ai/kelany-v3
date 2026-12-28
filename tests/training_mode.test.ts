import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { applyTrainingOp, canManageTraining, seedTrainingState } from '../server/services/trainingService.ts';

/**
 * Training mode (وضع التدريب) extreme isolation test:
 * a trainee books/pays/checks in/out/buffet/advance inside training,
 * and the REAL cashboxes, containers, payments, journal (GL), bookings,
 * guests, employees, advances and attendance must be byte-identical
 * before/after. Also: non-manager cannot enable (self or others),
 * trainee real-system writes are blocked while training, reset works,
 * exit restores real writes.
 */

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-training-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      closeDatabase();
      for (const suffix of ['', '-wal', '-shm']) {
        if (fs.existsSync(dbPath + suffix)) { try { fs.unlinkSync(dbPath + suffix); } catch { /* race */ } }
      }
    }
  };
}

function makeApi(baseUrl: string) {
  return async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.body !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(options.body); }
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
  assert.equal(res.status, 200, `login ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}
function q(sql: string, ...args: Array<string | number>): any {
  return getDb().prepare(sql).get(...args);
}
/** Snapshot of everything real that training must never touch. */
function realSnapshot(): Record<string, number> {
  const one = (sql: string) => Number(q(sql)?.v ?? 0);
  return {
    cashBoxesBalance: one('SELECT COALESCE(SUM(current_balance),0) AS v FROM cash_boxes'),
    containersBalance: one('SELECT COALESCE(SUM(current_balance),0) AS v FROM cash_containers'),
    payments: one('SELECT COUNT(*) AS v FROM payments'),
    paymentsSum: one('SELECT COALESCE(SUM(amount),0) AS v FROM payments'),
    journalEntries: one('SELECT COUNT(*) AS v FROM journal_entries'),
    journalLines: one('SELECT COUNT(*) AS v FROM journal_lines'),
    bookings: one('SELECT COUNT(*) AS v FROM bookings'),
    guests: one('SELECT COUNT(*) AS v FROM guests'),
    employees: one('SELECT COUNT(*) AS v FROM employees'),
    advances: one('SELECT COUNT(*) AS v FROM employee_advances'),
    attendance: one('SELECT COUNT(*) AS v FROM attendance_events'),
    posOrders: one('SELECT COUNT(*) AS v FROM pos_orders')
  };
}

test('training state machine: book/pay/buffet/checkout guard/advance cap', () => {
  const s = seedTrainingState();
  assert.equal(s.cashbox.balance, 5000);
  // checkout blocked while due > 0 (the lesson)
  assert.throws(() => applyTrainingOp(s, { op: 'checkout', bookingId: 1 }), /باقي/);
  // overpay refused
  assert.throws(() => applyTrainingOp(s, { op: 'pay', bookingId: 1, amount: 99999 }), /أكبر من الباقي/);
  applyTrainingOp(s, { op: 'buffet', bookingId: 1, itemId: 1, qty: 2 }); // +240
  applyTrainingOp(s, { op: 'pay', bookingId: 1, amount: 1040 }); // 1600+240-800
  assert.equal(s.cashbox.balance, 6040);
  applyTrainingOp(s, { op: 'checkout', bookingId: 1 });
  assert.equal(s.rooms[0].status, 'DIRTY');
  applyTrainingOp(s, { op: 'clean', roomId: 1 });
  assert.equal(s.rooms[0].status, 'AVAILABLE');
  // book occupied/reserved room refused; free room works
  assert.throws(() => applyTrainingOp(s, { op: 'book', guestName: 'س', roomId: 2, nights: 1 }), /مش متاحة/);
  applyTrainingOp(s, { op: 'book', guestName: 'ليلى الوهمية', roomId: 3, nights: 2 });
  const b = s.bookings[s.bookings.length - 1];
  assert.equal(b.roomTotal, 2200);
  applyTrainingOp(s, { op: 'checkin', bookingId: b.id });
  // advance cap = half salary
  assert.throws(() => applyTrainingOp(s, { op: 'advance', employeeId: 2, amount: 9999 }), /الحد/);
  applyTrainingOp(s, { op: 'advance', employeeId: 2, amount: 500 });
  assert.equal(s.cashbox.balance, 5540);
  // ledger balanced
  const debit = s.ledger.reduce((a, l) => a + l.debit, 0);
  const credit = s.ledger.reduce((a, l) => a + l.credit, 0);
  assert.equal(debit, credit);
  assert.equal(canManageTraining({ roleCode: 'RECEPTIONIST', permissions: ['frontdesk.operate'] }), false);
  assert.equal(canManageTraining({ roleCode: 'HOTEL_MANAGER', permissions: [] }), true);
});

test('training mode end-to-end: isolation, permissions, write-guard, reset, exit', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const reception = await loginAs(api, 'reception');
    const receptionId = Number(q("SELECT id FROM users WHERE username = 'reception'").id);
    const managerId = Number(q("SELECT id FROM users WHERE username = 'manager'").id);

    // Non-manager cannot enable for himself or for others, cannot list users.
    let r = await api('/api/training/enable', { method: 'POST', token: reception, body: { userId: receptionId } });
    assert.equal(r.status, 403, JSON.stringify(r.json));
    r = await api('/api/training/enable', { method: 'POST', token: reception, body: { userId: managerId } });
    assert.equal(r.status, 403);
    r = await api('/api/training/users', { token: reception });
    assert.equal(r.status, 403);
    // Training op before enable refused.
    r = await api('/api/training/op', { method: 'POST', token: reception, body: { op: 'pay', bookingId: 1, amount: 100 } });
    assert.equal(r.status, 403);

    const before = realSnapshot();

    // Manager enables training for the receptionist.
    r = await api('/api/training/enable', { method: 'POST', token: manager, body: { userId: receptionId } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    r = await api('/api/training/me', { token: reception });
    assert.equal(r.json.active, true);
    assert.equal(r.json.state.cashbox.balance, 5000);
    assert.ok(r.json.state.rooms.length >= 6 && r.json.state.employees.length >= 3);

    // Trainee does a full fake shift: book, check-in, buffet, pay all, check-out, advance.
    const op = async (body: unknown) => {
      const res = await api('/api/training/op', { method: 'POST', token: reception, body });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      return res.json;
    };
    let out = await op({ op: 'book', guestName: 'نزيل وهمي جديد', roomId: 3, nights: 2 });
    const newBooking = out.state.bookings[out.state.bookings.length - 1];
    await op({ op: 'checkin', bookingId: newBooking.id });
    await op({ op: 'buffet', bookingId: newBooking.id, itemId: 2, qty: 3 }); // 120
    out = await op({ op: 'pay', bookingId: newBooking.id, amount: 2320 }); // 2200+120
    assert.equal(out.state.cashbox.balance, 7320);
    await op({ op: 'checkout', bookingId: newBooking.id });
    out = await op({ op: 'advance', employeeId: 1, amount: 1000 });
    assert.equal(out.state.cashbox.balance, 6320);

    // THE isolation assertion: real money/GL/counts untouched.
    assert.deepEqual(realSnapshot(), before, 'training touched real data!');

    // Write-guard: trainee cannot write to the real system while training.
    r = await api('/api/guests', { method: 'POST', token: reception, body: { fullNameAr: 'تسريب حقيقي' } });
    assert.equal(r.status, 403, JSON.stringify(r.json));
    assert.equal(r.json.error, 'TRAINING_MODE_ACTIVE');
    assert.deepEqual(realSnapshot(), before);

    // Another user (manager) is unaffected and not in training.
    r = await api('/api/training/me', { token: manager });
    assert.equal(r.json.active, false);
    assert.equal(r.json.canManage, true);

    // Reset restores the seed exactly.
    r = await api('/api/training/reset', { method: 'POST', token: reception, body: {} });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.state.cashbox.balance, 5000);
    assert.equal(r.json.state.bookings.length, 2);
    assert.deepEqual(realSnapshot(), before);

    // Exit returns to the real system; training ops then refused.
    r = await api('/api/training/exit', { method: 'POST', token: reception, body: {} });
    assert.equal(r.status, 200);
    r = await api('/api/training/me', { token: reception });
    assert.equal(r.json.active, false);
    r = await api('/api/training/op', { method: 'POST', token: reception, body: { op: 'pay', bookingId: 1, amount: 10 } });
    assert.equal(r.status, 403);
    assert.deepEqual(realSnapshot(), before);

    // Manager can switch training off for someone else too.
    await api('/api/training/enable', { method: 'POST', token: manager, body: { userId: receptionId } });
    r = await api('/api/training/exit', { method: 'POST', token: manager, body: { userId: receptionId } });
    assert.equal(r.status, 200);
    r = await api('/api/training/me', { token: reception });
    assert.equal(r.json.active, false);
    assert.deepEqual(realSnapshot(), before);
  } finally {
    await close();
  }
});
