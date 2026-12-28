import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Check-in without a deposit (Track A — owner decision 2026-12-03:
 * "لا دخول عادي مش شرط انه دافع").
 *
 * The old rule blocked check-in (409 DEPOSIT_REQUIRED) while the deposit
 * was unpaid or only pending-approval. That rule is abolished: check-in
 * is plain, whether the deposit is unpaid or pending-only. What must NOT
 * change: the due stays visible and correct on the booking after
 * check-in, and the collection reminder keeps tracking the real due.
 *
 * Harness follows tests/pending_as_paid.test.ts (fresh-seed app+DB per test).
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-checkin-nodeposit-${Date.now()}-${bootN}.db`);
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

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

function todayCairo(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

function addDaysISO(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

interface Ctx {
  api: ReturnType<typeof makeApi>;
  rec: string;
  mgr: string;
  cashContainerId: number;
  today: string;
}

async function setupCtx(baseUrl: string): Promise<Ctx> {
  const api = makeApi(baseUrl);
  const rec = await loginAs(api, 'reception');
  const mgr = await loginAs(api, 'manager');
  const contRes = await api('/api/cash/containers', { token: mgr });
  assert.equal(contRes.status, 200);
  const containers = contRes.json.containers as Array<{ id: number; code: string }>;
  const cash = containers.find((c) => c.code === 'CNT-CB-FB');
  assert.ok(cash, 'Seed shared EGP cash container CNT-CB-FB missing');
  return { api, rec, mgr, cashContainerId: Number(cash.id), today: todayCairo() };
}

interface DepositStay {
  bookingId: number;
  stayId: number;
  roomNumber: string;
  rate: number;
  nights: number;
  total: number;
  deposit: number;
}

/** Plant a DEPOSIT_BALANCE stay with an explicit unpaid deposit. */
async function plantDepositStay(ctx: Ctx, opts: { nights?: number; checkOutOffset?: number } = {}): Promise<DepositStay> {
  const { api, rec, today } = ctx;
  const nights = opts.nights ?? 4;
  const checkIn = addDaysISO(today, -1);
  const checkOut = opts.checkOutOffset !== undefined ? addDaysISO(today, opts.checkOutOffset) : addDaysISO(checkIn, nights);
  const avail = await api(`/api/reservations/availability?checkInDate=${checkIn}&checkOutDate=${checkOut}`, { token: rec });
  assert.equal(avail.status, 200, `Availability failed: ${JSON.stringify(avail.json)}`);
  const rooms = avail.json.rooms as Array<{ id: number; room_number: string; base_rate?: number }>;
  assert.ok(rooms.length >= 1, 'Expected at least 1 available room');
  const room = rooms[0];
  const rate = Number(room.base_rate);
  assert.ok(rate > 0, 'Room has no base rate');

  const bk = await api('/api/reservations/bookings', {
    method: 'POST',
    token: rec,
    body: {
      primaryGuestId: 1,
      paymentSchedule: 'DEPOSIT_BALANCE',
      depositExpected: rate,
      stays: [{ roomId: room.id, checkInDate: checkIn, checkOutDate: checkOut, adults: 1, guestIds: [1] }]
    }
  });
  assert.equal(bk.status, 201, `Booking create failed: ${JSON.stringify(bk.json)}`);
  const bookingId = Number(bk.json.bookingId);
  const stayId = Number((bk.json.stays as Array<{ id: number }>)[0].id);
  const stayRow = getDb().prepare('SELECT total_room_amount FROM stays WHERE id = ?').get(stayId) as { total_room_amount: number };
  return {
    bookingId,
    stayId,
    roomNumber: room.room_number,
    rate,
    nights,
    total: Number(stayRow.total_room_amount),
    deposit: rate
  };
}

async function bookingFinancials(ctx: Ctx, bookingId: number) {
  const bk = await ctx.api(`/api/reservations/bookings/${bookingId}`, { token: ctx.rec });
  assert.equal(bk.status, 200, `Booking fetch failed: ${JSON.stringify(bk.json)}`);
  return bk.json.financials as {
    totalAmount: number;
    netCollected: number;
    balanceDue: number;
    guestDue: number;
    pendingApprovalAmount: number;
    depositExpected: number;
    depositPaid: number;
    depositRemaining: number;
    depositStatus: string;
  };
}

async function stayStatus(ctx: Ctx, stayId: number): Promise<string> {
  const row = getDb().prepare('SELECT status FROM stays WHERE id = ?').get(stayId) as { status: string };
  return row.status;
}

test('c1. check-in with an UNPAID deposit succeeds and the due stays visible', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const stay = await plantDepositStay(ctx, { nights: 4 });
    assert.equal(stay.total, stay.rate * 4, '4-night total must be 4x nightly rate');

    // Before check-in: deposit fully unpaid.
    let fin = await bookingFinancials(ctx, stay.bookingId);
    assert.equal(fin.depositExpected, stay.deposit);
    assert.equal(fin.depositPaid, 0);
    assert.equal(fin.depositRemaining, stay.deposit);
    assert.equal(fin.depositStatus, 'UNPAID');

    // Check-in with NO deposit paid: must be 200 (old rule: 409 DEPOSIT_REQUIRED).
    const ci = await ctx.api(`/api/reservations/stays/${stay.stayId}/check-in`, { method: 'POST', token: ctx.rec, body: {} });
    assert.equal(ci.status, 200, `Check-in with unpaid deposit failed: ${JSON.stringify(ci.json)}`);
    assert.equal(ci.json.status, 'CHECKED_IN');
    assert.equal(await stayStatus(ctx, stay.stayId), 'CHECKED_IN');

    // After check-in the due is still visible and correct — nothing hidden.
    fin = await bookingFinancials(ctx, stay.bookingId);
    assert.equal(fin.depositExpected, stay.deposit);
    assert.equal(fin.depositRemaining, stay.deposit);
    assert.equal(fin.depositStatus, 'UNPAID');
    assert.equal(fin.totalAmount, stay.total);
    assert.equal(fin.guestDue, stay.total);
    assert.equal(fin.balanceDue, stay.total);
    assert.equal(fin.pendingApprovalAmount, 0);
  } finally {
    await close();
  }
});

test('c2. check-in with a PENDING-ONLY deposit succeeds', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const stay = await plantDepositStay(ctx, { nights: 4 });

    // Record the full deposit as reception: it stays PENDING_APPROVAL
    // (no manager decision) — under the old rule this did NOT unlock
    // check-in because only approved payments counted.
    const pay = await ctx.api('/api/payments', {
      method: 'POST',
      token: ctx.rec,
      headers: { 'Idempotency-Key': 'idem-checkin-pending-deposit' },
      body: { bookingId: stay.bookingId, guestId: 1, containerId: ctx.cashContainerId, paymentMethod: 'CASH', amount: stay.deposit, notes: 'Deposit, pending approval' }
    });
    assert.equal(pay.status, 201, `Payment failed: ${JSON.stringify(pay.json)}`);
    assert.equal(pay.json.status, 'PENDING_APPROVAL');

    const ci = await ctx.api(`/api/reservations/stays/${stay.stayId}/check-in`, { method: 'POST', token: ctx.rec, body: {} });
    assert.equal(ci.status, 200, `Check-in with pending-only deposit failed: ${JSON.stringify(ci.json)}`);
    assert.equal(ci.json.status, 'CHECKED_IN');

    // Guest view: pending counts as paid on the guest's account, so the
    // guest due drops by the deposit; the official deposit status still
    // counts approved-only (unchanged rule).
    const fin = await bookingFinancials(ctx, stay.bookingId);
    assert.equal(fin.pendingApprovalAmount, stay.deposit);
    assert.equal(fin.guestDue, stay.total - stay.deposit);
    assert.equal(fin.balanceDue, stay.total);
    assert.equal(fin.depositRemaining, stay.deposit);
    assert.equal(fin.depositStatus, 'UNPAID');
  } finally {
    await close();
  }
});

test('c3. after check-in without a deposit, the collection reminder still tracks the real due', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    // 1-night DEPOSIT_BALANCE stay checking out today: the balance falls
    // due today, so the reminder window must list it after check-in.
    const stay = await plantDepositStay(ctx, { nights: 1, checkOutOffset: 0 });
    assert.equal(stay.total, stay.rate);

    const ci = await ctx.api(`/api/reservations/stays/${stay.stayId}/check-in`, { method: 'POST', token: ctx.rec, body: {} });
    assert.equal(ci.status, 200, `Check-in failed: ${JSON.stringify(ci.json)}`);

    const todayRes = await ctx.api('/api/collections/today', { token: ctx.rec });
    assert.equal(todayRes.status, 200, `GET /collections/today failed: ${JSON.stringify(todayRes.json)}`);
    const rows = todayRes.json.rows as Array<{ bookingId: number; dueToday?: number; overdue?: number }>;
    const row = rows.find((r) => r.bookingId === stay.bookingId);
    assert.ok(row, 'Checked-in unpaid-deposit booking must still appear in the collection reminder');
    assert.ok((row.dueToday || 0) + (row.overdue || 0) > 0, 'Reminder row must carry a positive due');

    const monRes = await ctx.api('/api/collections/monitor', { token: ctx.mgr });
    assert.equal(monRes.status, 200, `GET /collections/monitor failed: ${JSON.stringify(monRes.json)}`);
    const mon = monRes.json.monitor as { remaining: number; dueTodayCount: number };
    assert.ok(mon.remaining >= stay.total, `Monitor remaining (${mon.remaining}) must still include the unpaid ${stay.total}`);
    assert.ok(mon.dueTodayCount >= 1, 'Monitor must count the due-today booking');

    // And the booking card numbers still show the full due.
    const fin = await bookingFinancials(ctx, stay.bookingId);
    assert.equal(fin.guestDue, stay.total);
    assert.equal(fin.depositRemaining, stay.deposit);
  } finally {
    await close();
  }
});
