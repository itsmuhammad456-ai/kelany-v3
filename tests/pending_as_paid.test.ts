import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Pending-as-paid acceptance tests.
 *
 * The user's decision: a payment the receptionist already recorded counts
 * as paid ON THE GUEST'S ACCOUNT even while it waits for internal
 * approval — otherwise the guest is shown as owing money he already
 * handed over and may be charged twice. The official, approved-only
 * balanceDue NEVER changes; the guest view (guestDue) is what the
 * collection window, the reminder, check-out and the assistant answer
 * with. Pending money is never "collected" (collectedToday, GL, trial
 * balance and the shift envelope stay approved-only).
 *
 * Harness follows tests/collections.test.ts (fresh-seed app+DB per test).
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-pending-paid-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  {
    // Backdate seed rows by 26h so the seed sample payment never counts
    // as "collected today" (even near midnight Cairo time).
    const db = getDb();
    db.prepare(`UPDATE payments SET created_at = datetime('now', '-26 hours')`).run();
    db.prepare(`UPDATE cash_container_transactions SET created_at = datetime('now', '-26 hours')`).run();
    db.prepare(`UPDATE journal_entries SET created_at = datetime('now', '-26 hours')`).run();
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

interface StayPlant {
  bookingId: number;
  stayId: number;
  roomNumber: string;
  rate: number;
  totalRoomAmount: number;
}

/** Plant a 4-night PER_DAY stay (check-in `checkInOffset` days from today) and check it in. */
async function plantPerDayStay(ctx: Ctx, opts: { checkInOffset?: number; payLater?: boolean; payLaterNote?: string } = {}): Promise<StayPlant> {
  const { api, rec, today } = ctx;
  const checkIn = addDaysISO(today, opts.checkInOffset ?? -1);
  const checkOut = addDaysISO(checkIn, 4);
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
      paymentSchedule: 'PER_DAY',
      payLater: opts.payLater,
      payLaterNote: opts.payLaterNote,
      stays: [{ roomId: room.id, checkInDate: checkIn, checkOutDate: checkOut, adults: 1, guestIds: [1] }]
    }
  });
  assert.equal(bk.status, 201, `Booking create failed: ${JSON.stringify(bk.json)}`);
  const bookingId = Number(bk.json.bookingId);
  const stayId = Number((bk.json.stays as Array<{ id: number }>)[0].id);

  const ci = await api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: rec, body: {} });
  assert.equal(ci.status, 200, `Check-in failed: ${JSON.stringify(ci.json)}`);

  const stayRow = getDb().prepare('SELECT total_room_amount FROM stays WHERE id = ?').get(stayId) as { total_room_amount: number };
  return { bookingId, stayId, roomNumber: room.room_number, rate, totalRoomAmount: Number(stayRow.total_room_amount) };
}

/** Record a payment as reception and leave it PENDING_APPROVAL. */
async function recordPending(ctx: Ctx, bookingId: number, amount: number, idem: string) {
  const pay = await ctx.api('/api/payments', {
    method: 'POST',
    token: ctx.rec,
    headers: { 'Idempotency-Key': idem },
    body: { bookingId, guestId: 1, containerId: ctx.cashContainerId, paymentMethod: 'CASH', amount, notes: 'Pending-as-paid test payment' }
  });
  assert.equal(pay.status, 201, `Payment failed: ${JSON.stringify(pay.json)}`);
  assert.equal(pay.json.status, 'PENDING_APPROVAL');
  return pay.json as { approvalRequestId: number; dueAfter: number };
}

async function approvePayment(ctx: Ctx, approvalRequestId: number) {
  const dec = await ctx.api(`/api/approvals/${approvalRequestId}/decide`, {
    method: 'POST',
    token: ctx.mgr,
    body: { decision: 'APPROVED' }
  });
  assert.equal(dec.status, 200, `Approve failed: ${JSON.stringify(dec.json)}`);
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
    pendingCoveredDue: number;
    overpayment: number;
  };
}

async function collectionsToday(ctx: Ctx) {
  const res = await ctx.api('/api/collections/today', { token: ctx.rec });
  assert.equal(res.status, 200, `GET /collections/today failed: ${JSON.stringify(res.json)}`);
  return res.json as {
    rows: Array<Record<string, any>>;
    overdueRows: Array<Record<string, any>>;
    pendingRows: Array<Record<string, any>>;
    window: { show: boolean; shownCount: number; times: number; mode: string };
  };
}

async function collectionsMonitor(ctx: Ctx) {
  const res = await ctx.api('/api/collections/monitor', { token: ctx.mgr });
  assert.equal(res.status, 200, `GET /collections/monitor failed: ${JSON.stringify(res.json)}`);
  return res.json as {
    canSeeMonitor: boolean;
    rows: Array<Record<string, any>>;
    overdueRows: Array<Record<string, any>>;
    pendingRows: Array<Record<string, any>>;
    followUpRows: Array<Record<string, any>>;
    monitor: {
      expectedToday: number;
      collectedToday: number;
      remaining: number;
      overdueTotal: number;
      overdueCount: number;
      dueTodayCount: number;
      pendingAwaitingConfirmation: number;
      pendingCount: number;
    };
  };
}

async function trialBalanced(ctx: Ctx): Promise<boolean> {
  const tb = await ctx.api('/api/accounting/trial-balance', { token: ctx.mgr });
  assert.equal(tb.status, 200, `Trial balance failed: ${JSON.stringify(tb.json)}`);
  return Boolean((tb.json.totals as { is_balanced: boolean }).is_balanced);
}

async function managerNotifications(ctx: Ctx) {
  const list = await ctx.api('/api/notifications?limit=50', { token: ctx.mgr });
  assert.equal(list.status, 200, `Notifications list failed: ${JSON.stringify(list.json)}`);
  return list.json.notifications as Array<{ category: string; title_ar?: string; body_ar?: string }>;
}

test('a1. guestDue = total − approved − pending (partial pending)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const stay = await plantPerDayStay(ctx, { checkInOffset: -1 });
    assert.equal(stay.totalRoomAmount, stay.rate * 4, '4-night total must be 4x nightly rate');

    // Zero pending: guest due equals the official due.
    let fin = await bookingFinancials(ctx, stay.bookingId);
    assert.equal(fin.balanceDue, stay.rate * 4);
    assert.equal(fin.guestDue, stay.rate * 4);
    assert.equal(fin.pendingApprovalAmount, 0);
    assert.equal(fin.pendingCoveredDue, 0);

    // One night recorded, still pending: official due UNCHANGED, guest due down by one night.
    const pay = await recordPending(ctx, stay.bookingId, stay.rate, 'idem-pap-a1');
    assert.equal(pay.dueAfter, stay.rate * 3, 'dueAfter in the payment response is the guest due');
    fin = await bookingFinancials(ctx, stay.bookingId);
    assert.equal(fin.balanceDue, stay.rate * 4, 'Pending must NEVER reduce the official balanceDue');
    assert.equal(fin.guestDue, stay.rate * 3, 'Pending DOES reduce the guest due');
    assert.equal(fin.pendingApprovalAmount, stay.rate);
    assert.equal(fin.pendingCoveredDue, stay.rate);
    assert.equal(fin.netCollected, 0, 'Nothing approved yet');
  } finally {
    await close();
  }
});

test('a2. guestDue = 0 when pending covers the whole total', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const stay = await plantPerDayStay(ctx, { checkInOffset: -1 });
    await recordPending(ctx, stay.bookingId, stay.rate * 4, 'idem-pap-a2');
    const fin = await bookingFinancials(ctx, stay.bookingId);
    assert.equal(fin.balanceDue, stay.rate * 4, 'Official due still full until approval');
    assert.equal(fin.guestDue, 0, 'Guest owes nothing on his account');
    assert.equal(fin.pendingCoveredDue, stay.rate * 4);
  } finally {
    await close();
  }
});

test('a3. guestDue = total − approved − pending (mixed approved + pending)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const stay = await plantPerDayStay(ctx, { checkInOffset: -1 });
    const p1 = await recordPending(ctx, stay.bookingId, stay.rate, 'idem-pap-a3-1');
    await approvePayment(ctx, p1.approvalRequestId);
    await recordPending(ctx, stay.bookingId, stay.rate, 'idem-pap-a3-2');
    const fin = await bookingFinancials(ctx, stay.bookingId);
    assert.equal(fin.netCollected, stay.rate, 'One night approved');
    assert.equal(fin.balanceDue, stay.rate * 3, 'Official due = total − approved');
    assert.equal(fin.guestDue, stay.rate * 2, 'Guest due = total − approved − pending');
    assert.equal(fin.pendingCoveredDue, stay.rate);
  } finally {
    await close();
  }
});

test('b. Pending allocates FIFO over PER_DAY installments: partial cover shrinks the row, full cover moves it to pendingRows', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    // Checked in yesterday, paid nothing: night 1 overdue, night 2 due today.
    const stay = await plantPerDayStay(ctx, { checkInOffset: -1 });

    let today = await collectionsToday(ctx);
    let row = today.rows.find((r) => r.bookingId === stay.bookingId);
    assert.ok(row, 'Row missing before any payment');
    assert.equal(row.dueToday, stay.rate);
    assert.equal(row.overdue, stay.rate);
    assert.equal(row.pendingAmount, 0);

    // Pending payment of exactly night 1 (the OLDEST installment): the
    // overdue part is covered, today stays due.
    await recordPending(ctx, stay.bookingId, stay.rate, 'idem-pap-b1');
    today = await collectionsToday(ctx);
    row = today.rows.find((r) => r.bookingId === stay.bookingId);
    assert.ok(row, 'Partially covered row must STAY in rows');
    assert.equal(row.dueToday, stay.rate, 'Night 2 is still due today');
    assert.equal(row.overdue, 0, 'Night 1 is covered by the pending payment');
    assert.equal(row.pendingAmount, stay.rate, 'The covered night shows as pendingAmount');
    assert.equal(today.pendingRows.find((r) => r.bookingId === stay.bookingId), undefined);

    // Pending payment of night 2 as well: nothing left to collect today.
    await recordPending(ctx, stay.bookingId, stay.rate, 'idem-pap-b2');
    today = await collectionsToday(ctx);
    assert.equal(today.rows.find((r) => r.bookingId === stay.bookingId), undefined, 'Fully covered row must LEAVE rows');
    assert.equal(today.overdueRows.find((r) => r.bookingId === stay.bookingId), undefined, 'Fully covered row must LEAVE overdueRows');
    const pending = today.pendingRows.find((r) => r.bookingId === stay.bookingId);
    assert.ok(pending, 'Fully covered row must appear in pendingRows');
    assert.equal(pending.dueToday, stay.rate, 'pendingRows dueToday holds the COVERED amount');
    assert.equal(pending.overdue, stay.rate, 'pendingRows overdue holds the COVERED amount');
    assert.equal(pending.pendingAmount, stay.rate * 2);
    assert.equal(pending.totalDue, stay.rate * 2);

    // Manager monitor: nothing expected/overdue, remaining = nights 3-4,
    // pending awaiting confirmation = 2 nights, collected today still 0.
    const mon = await collectionsMonitor(ctx);
    assert.equal(mon.monitor.expectedToday, 0);
    assert.equal(mon.monitor.overdueTotal, 0);
    assert.equal(mon.monitor.remaining, stay.rate * 2, 'Remaining is the guest due (nights 3-4)');
    assert.equal(mon.monitor.pendingAwaitingConfirmation, stay.rate * 2);
    assert.equal(mon.monitor.pendingCount, 1);
    assert.equal(mon.monitor.collectedToday, 0, 'Pending is never counted as collected');
    assert.ok(mon.pendingRows.find((r) => r.bookingId === stay.bookingId), 'Manager sees the pending row');
  } finally {
    await close();
  }
});

test('c. The reminder window does not count pending-covered rows', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const stay = await plantPerDayStay(ctx, { checkInOffset: -1 });
    await recordPending(ctx, stay.bookingId, stay.rate * 2, 'idem-pap-c1');
    const today = await collectionsToday(ctx);
    assert.equal(today.rows.length, 0, 'No receptionist rows when everything due is pending-covered');
    assert.equal(today.pendingRows.length, 1);
    assert.equal(today.window.show, false, 'Window must not pop for pending-covered rows');
  } finally {
    await close();
  }
});

test('d. Trusted / pay-later booking: manager follow-up shows the pending-covered amount', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const stay = await plantPerDayStay(ctx, { checkInOffset: -1, payLater: true, payLaterNote: 'شركة — ادفع لاحقًا' });
    await recordPending(ctx, stay.bookingId, stay.rate, 'idem-pap-d1');

    const today = await collectionsToday(ctx);
    assert.equal(today.rows.find((r) => r.bookingId === stay.bookingId), undefined, 'Trusted booking never in receptionist rows');

    const mon = await collectionsMonitor(ctx);
    const fu = mon.followUpRows.find((r) => r.bookingId === stay.bookingId);
    assert.ok(fu, 'Trusted booking stays in the manager follow-up');
    assert.equal(fu.balanceDue, stay.rate * 4, 'Official balance stays real and visible');
    assert.equal(fu.pendingAmount, stay.rate, 'The pending-covered part is shown separately');
    assert.equal(mon.monitor.pendingAwaitingConfirmation, stay.rate);
    assert.equal(mon.monitor.remaining, stay.rate * 3, 'Remaining is the guest due');
  } finally {
    await close();
  }
});

test('e. Check-out is allowed with pending-only due: pendingWarning + manager warning notification', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const stay = await plantPerDayStay(ctx, { checkInOffset: -1 });
    await recordPending(ctx, stay.bookingId, stay.rate * 4, 'idem-pap-e1');

    const co = await ctx.api(`/api/reservations/stays/${stay.stayId}/check-out`, { method: 'POST', token: ctx.rec, body: {} });
    assert.equal(co.status, 200, `Check-out with pending-only due must be allowed: ${JSON.stringify(co.json)}`);
    assert.equal(co.json.status, 'CHECKED_OUT');
    const warning = co.json.pendingWarning as { amount: number; currency: string; count: number } | undefined;
    assert.ok(warning, 'Check-out result must carry pendingWarning');
    assert.equal(warning.amount, stay.rate * 4);
    assert.equal(warning.currency, 'EGP');
    assert.equal(warning.count, 1);

    const notes = await managerNotifications(ctx);
    const warn = notes.find((n) => n.category === 'CHECKED_OUT_WITH_PENDING');
    assert.ok(warn, `Expected a CHECKED_OUT_WITH_PENDING notification, got: ${notes.map((n) => n.category).join(', ')}`);
    assert.ok(String(warn.body_ar || '').includes('معلّق'), 'Warning body must mention the pending amount');
    assert.equal(notes.some((n) => n.category === 'CHECKED_OUT_WITH_BALANCE'), false, 'No balance error notification for a pending-only check-out');
  } finally {
    await close();
  }
});

test('f. Check-out is still blocked with a real (uncovered) due; manager override still fires the balance alert', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const stay = await plantPerDayStay(ctx, { checkInOffset: -1 });

    let co = await ctx.api(`/api/reservations/stays/${stay.stayId}/check-out`, { method: 'POST', token: ctx.rec, body: {} });
    assert.equal(co.status, 409, 'Check-out with an unpaid balance must be refused');
    assert.equal(co.json.error, 'CHECKOUT_BALANCE_DUE');

    // Partial pending cover does NOT unlock it: 3 nights are still really owed.
    await recordPending(ctx, stay.bookingId, stay.rate, 'idem-pap-f1');
    co = await ctx.api(`/api/reservations/stays/${stay.stayId}/check-out`, { method: 'POST', token: ctx.rec, body: {} });
    assert.equal(co.status, 409, 'Partial pending cover must NOT unlock check-out');
    assert.equal(co.json.pendingWarning, undefined, 'A refused check-out carries no pendingWarning');

    // Manager override with a reason: allowed, and the balance alert fires.
    co = await ctx.api(`/api/reservations/stays/${stay.stayId}/check-out`, {
      method: 'POST',
      token: ctx.mgr,
      body: { forceWithBalance: true, overrideReason: 'test override — guest pays tomorrow' }
    });
    assert.equal(co.status, 200, `Manager override must allow check-out: ${JSON.stringify(co.json)}`);
    assert.equal(co.json.pendingWarning, undefined, 'Override with a real due carries no pendingWarning');

    const notes = await managerNotifications(ctx);
    assert.ok(
      notes.some((n) => n.category === 'CHECKED_OUT_WITH_BALANCE'),
      `Expected a CHECKED_OUT_WITH_BALANCE notification, got: ${notes.map((n) => n.category).join(', ')}`
    );
    assert.equal(notes.some((n) => n.category === 'CHECKED_OUT_WITH_PENDING'), false, 'No pending warning when a real due remains');
  } finally {
    await close();
  }
});

test('g. collectedToday and the trial balance never include pending money', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const stay = await plantPerDayStay(ctx, { checkInOffset: -1 });

    const p = await recordPending(ctx, stay.bookingId, stay.rate, 'idem-pap-g1');
    let mon = await collectionsMonitor(ctx);
    assert.equal(mon.monitor.collectedToday, 0, 'Pending payment must not count as collected today');
    assert.equal(await trialBalanced(ctx), true, 'Trial balance must stay balanced with a pending payment');

    await approvePayment(ctx, p.approvalRequestId);
    mon = await collectionsMonitor(ctx);
    assert.equal(mon.monitor.collectedToday, stay.rate, 'After approval the same payment counts as collected today');
    assert.equal(await trialBalanced(ctx), true, 'Trial balance must stay balanced after approval');
  } finally {
    await close();
  }
});
