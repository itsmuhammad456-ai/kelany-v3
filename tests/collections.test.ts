import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import { setSetting } from '../server/services/fxService.ts';

/**
 * Daily Collection Reminders acceptance tests (migration 034).
 * Every test boots its own FRESH-SEED app+DB. Base currency EGP.
 *
 * The real case: a guest books 4 days and PAYS DAY BY DAY (PER_DAY).
 * Installments are per-night amounts; approved payments allocate FIFO to
 * the earliest unpaid installments; due_today = today's installment minus
 * approved payments not already allocated earlier; past unpaid
 * installments = overdue. Pending payments NEVER reduce a due.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-collections-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  {
    // Backdate seed rows by 26h so the seed sample payment never counts
    // as "collected today" (even near midnight Cairo time).
    const db = getDb();
    await db.prepare(`UPDATE payments SET created_at = datetime('now', '-26 hours')`).run();
    await db.prepare(`UPDATE cash_container_transactions SET created_at = datetime('now', '-26 hours')`).run();
    await db.prepare(`UPDATE journal_entries SET created_at = datetime('now', '-26 hours')`).run();
  }
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDatabase();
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

/** "Today" in the property timezone (Africa/Cairo), same as the server. */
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
async function plantPerDayStay(
  ctx: Ctx,
  opts: { checkInOffset?: number; paymentSchedule?: string; reminderIntervalDays?: number; payLater?: boolean; payLaterNote?: string } = {}
): Promise<StayPlant> {
  const { api, rec, today } = ctx;
  const checkIn = addDaysISO(today, opts.checkInOffset ?? -1);
  const checkOut = addDaysISO(checkIn, 4);
  const avail = await api(
    `/api/reservations/availability?checkInDate=${checkIn}&checkOutDate=${checkOut}`,
    { token: rec }
  );
  assert.equal(avail.status, 200, `Availability failed: ${JSON.stringify(avail.json)}`);
  const rooms = avail.json.rooms as Array<{ id: number; room_number: string; base_rate?: number }>;
  assert.ok(rooms.length >= 1, 'Expected at least 1 available room');
  const room = rooms[0];
  // Nightly rate comes from the room type (availability returns rt.base_rate);
  // rooms themselves only carry an optional override.
  const rate = Number(room.base_rate);
  assert.ok(rate > 0, 'Room has no base rate');

  const bk = await api('/api/reservations/bookings', {
    method: 'POST',
    token: rec,
    body: {
      primaryGuestId: 1,
      paymentSchedule: opts.paymentSchedule ?? 'PER_DAY',
      reminderIntervalDays: opts.reminderIntervalDays,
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

  const stayRow = await getDb().prepare('SELECT total_room_amount FROM stays WHERE id = ?').get(stayId) as { total_room_amount: number };
  return { bookingId, stayId, roomNumber: room.room_number, rate, totalRoomAmount: Number(stayRow.total_room_amount) };
}

/** Record a payment as reception, then approve it as manager. Returns the approved amount. */
async function payAndApprove(ctx: Ctx, bookingId: number, amount: number, idem: string): Promise<void> {
  const { api, rec, mgr } = ctx;
  const pay = await api('/api/payments', {
    method: 'POST',
    token: rec,
    headers: { 'Idempotency-Key': idem },
    body: { bookingId, guestId: 1, containerId: ctx.cashContainerId, paymentMethod: 'CASH', amount, notes: 'Collections test payment' }
  });
  assert.equal(pay.status, 201, `Payment failed: ${JSON.stringify(pay.json)}`);
  assert.equal(pay.json.status, 'PENDING_APPROVAL');
  const approvalId = Number(pay.json.approvalRequestId);
  assert.ok(approvalId > 0, 'Payment must create an approval request');
  const dec = await api(`/api/approvals/${approvalId}/decide`, {
    method: 'POST',
    token: mgr,
    body: { decision: 'APPROVED' }
  });
  assert.equal(dec.status, 200, `Approve failed: ${JSON.stringify(dec.json)}`);
}

async function collectionsToday(ctx: Ctx) {
  const res = await ctx.api('/api/collections/today', { token: ctx.rec });
  assert.equal(res.status, 200, `GET /collections/today failed: ${JSON.stringify(res.json)}`);
  return res.json as {
    rows: Array<Record<string, any>>;
    overdueRows: Array<Record<string, any>>;
    pendingRows: Array<Record<string, any>>;
    window: { show: boolean; shownCount: number; times: number; mode: string };
    frequency: { raw: string };
  };
}

async function collectionsMonitor(ctx: Ctx) {
  const res = await ctx.api('/api/collections/monitor', { token: ctx.mgr });
  assert.equal(res.status, 200, `GET /collections/monitor failed: ${JSON.stringify(res.json)}`);
  return res.json as {
    canSeeMonitor: boolean;
    rows: Array<Record<string, any>>;
    overdueRows: Array<Record<string, any>>;
    followUpRows: Array<Record<string, any>>;
    monitor: { expectedToday: number; collectedToday: number; remaining: number; overdueTotal: number; overdueCount: number; dueTodayCount: number };
  };
}

test('1. 4-day pay-daily stay: day 2 due = 1 night; pay it -> clears; day 3 due next morning', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    // Guest checked in yesterday and paid night 1 on arrival (day by day).
    const stay = await plantPerDayStay(ctx, { checkInOffset: -1 });
    assert.equal(stay.totalRoomAmount, stay.rate * 4, '4-night total must be 4x nightly rate');
    await payAndApprove(ctx, stay.bookingId, stay.rate, 'idem-coll-day1');

    // Day 2: due = exactly 1 night, nothing overdue.
    let today = await collectionsToday(ctx);
    let row = today.rows.find((r) => r.bookingId === stay.bookingId);
    assert.ok(row, 'Day-2 row missing from /collections/today');
    assert.equal(row.dueToday, stay.rate, 'Day 2 due must be exactly 1 night');
    assert.equal(row.overdue, 0, 'Nothing overdue on day 2 when night 1 was paid');
    assert.equal(row.daysLate, 0);

    // Pay day 2 from the reminder: while PENDING it counts as paid on
    // the guest's account (pending-as-paid) — the row leaves the
    // receptionist list and moves to pendingRows (manager-visible, no
    // reminder), so the same night is never collected twice.
    const pay = await ctx.api('/api/payments', {
      method: 'POST',
      token: ctx.rec,
      headers: { 'Idempotency-Key': 'idem-coll-day2' },
      body: { bookingId: stay.bookingId, guestId: 1, containerId: ctx.cashContainerId, paymentMethod: 'CASH', amount: stay.rate, notes: 'Day 2 collection' }
    });
    assert.equal(pay.status, 201);
    assert.equal(pay.json.status, 'PENDING_APPROVAL');
    today = await collectionsToday(ctx);
    row = today.rows.find((r) => r.bookingId === stay.bookingId);
    assert.equal(row, undefined, 'Row must LEAVE the receptionist list while the day-2 payment is pending approval');
    const pendingRow = today.pendingRows.find((r) => r.bookingId === stay.bookingId);
    assert.ok(pendingRow, 'Row must appear in pendingRows while the day-2 payment is pending approval');
    assert.equal(pendingRow.dueToday, stay.rate, 'pendingRows dueToday holds the covered amount');
    assert.equal(pendingRow.pendingAmount, stay.rate);

    // Approve it: day 2 clears completely (from pendingRows too).
    const dec = await ctx.api(`/api/approvals/${Number(pay.json.approvalRequestId)}/decide`, {
      method: 'POST',
      token: ctx.mgr,
      body: { decision: 'APPROVED' }
    });
    assert.equal(dec.status, 200);
    today = await collectionsToday(ctx);
    row = today.rows.find((r) => r.bookingId === stay.bookingId);
    assert.equal(row, undefined, 'Day 2 must clear once its payment is approved');
    assert.equal(today.pendingRows.find((r) => r.bookingId === stay.bookingId), undefined, 'Day 2 must clear from pendingRows once approved');

    // Day 3: move the stay one day back (check-in 2 days ago) — the next
    // morning shows exactly 1 night due again (night 3).
    const db = getDb();
    await db.prepare('UPDATE stays SET check_in_date = ?, check_out_date = ? WHERE id = ?').run(
      addDaysISO(ctx.today, -2),
      addDaysISO(ctx.today, 2),
      stay.stayId
    );
    today = await collectionsToday(ctx);
    row = today.rows.find((r) => r.bookingId === stay.bookingId);
    assert.ok(row, 'Day-3 row missing');
    assert.equal(row.dueToday, stay.rate, 'Day 3 due must be exactly 1 night');
    assert.equal(row.overdue, 0, 'Nights 1-2 were paid, so nothing overdue on day 3');

    // Manager monitor: expected today = 1 night; collected today = 2 nights
    // (day 1 + day 2 approvals); remaining = 2 nights.
    const mon = await collectionsMonitor(ctx);
    assert.equal(mon.canSeeMonitor, true);
    assert.equal(mon.monitor.expectedToday, stay.rate);
    assert.equal(mon.monitor.collectedToday, stay.rate * 2);
    assert.equal(mon.monitor.remaining, stay.rate * 2);
  } finally {
    await close();
  }
});

test('2. Unpaid past installment is OVERDUE with the right aging, and the manager is notified', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    // Checked in yesterday, paid nothing: night 1 is 1 day late, night 2 due today.
    const stay = await plantPerDayStay(ctx, { checkInOffset: -1 });

    const today = await collectionsToday(ctx);
    const row = today.rows.find((r) => r.bookingId === stay.bookingId);
    assert.ok(row, 'Overdue row missing from /collections/today');
    assert.equal(row.dueToday, stay.rate, 'Today installment still due');
    assert.equal(row.overdue, stay.rate, 'Yesterday installment is overdue');
    assert.equal(row.daysLate, 1, 'Aging must be 1 day late');

    const mon = await collectionsMonitor(ctx);
    assert.equal(mon.monitor.overdueTotal, stay.rate);
    assert.equal(mon.monitor.overdueCount, 1);
    const od = mon.overdueRows.find((r) => r.bookingId === stay.bookingId);
    assert.ok(od, 'Overdue row missing from the monitor');
    assert.equal(od.daysLate, 1);

    // The overdue digest must reach the manager (bell + center).
    const dig = await ctx.api('/api/notifications/digests', { method: 'POST', token: ctx.mgr });
    assert.equal(dig.status, 200);
    const list = await ctx.api('/api/notifications?limit=50', { token: ctx.mgr });
    assert.equal(list.status, 200);
    const notes = list.json.notifications as Array<{ category: string }>;
    assert.ok(
      notes.some((n) => n.category === 'COLLECTION_OVERDUE'),
      `Expected a COLLECTION_OVERDUE notification for the manager, got: ${notes.map((n) => n.category).join(', ')}`
    );
  } finally {
    await close();
  }
});

test('3. Trusted / pay-later booking: never in the receptionist list, balance stays real, manager follow-up', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const stay = await plantPerDayStay(ctx, {
      checkInOffset: -1,
      payLater: true,
      payLaterNote: 'شركة النيل — التاريخ غير معروف'
    });

    // Receptionist: no collection row at all for the trusted booking.
    const today = await collectionsToday(ctx);
    assert.equal(
      today.rows.find((r) => r.bookingId === stay.bookingId),
      undefined,
      'Trusted booking must NOT appear in the receptionist collection list'
    );

    // Manager monitor: it appears as a follow-up with the full balance due.
    const mon = await collectionsMonitor(ctx);
    const fu = mon.followUpRows.find((r) => r.bookingId === stay.bookingId);
    assert.ok(fu, 'Trusted booking must appear in the manager follow-up list');
    assert.equal(fu.balanceDue, stay.rate * 4, 'The balance due stays real and visible');
    assert.equal(fu.payLaterNote, 'شركة النيل — التاريخ غير معروف');

    // Booking card / folio: the balance is still due, never hidden.
    const bk = await ctx.api(`/api/reservations/bookings/${stay.bookingId}`, { token: ctx.rec });
    assert.equal(bk.status, 200);
    assert.equal(Number((bk.json.financials as { balanceDue: number }).balanceDue), stay.rate * 4);
  } finally {
    await close();
  }
});

test('4. Per-booking reminder interval is honored (every 3 days, not daily)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    // Arrived today, first night due at arrival, interval 3 days, reminded yesterday.
    const stay = await plantPerDayStay(ctx, { checkInOffset: 0, reminderIntervalDays: 3 });
    const db = getDb();
    await db.prepare('UPDATE bookings SET last_reminder_at = ? WHERE id = ?').run(addDaysISO(ctx.today, -1), stay.bookingId);

    let today = await collectionsToday(ctx);
    assert.equal(
      today.rows.find((r) => r.bookingId === stay.bookingId),
      undefined,
      'Booking reminded yesterday with a 3-day interval must not be nagged today'
    );

    // 3 days since the last reminder: it becomes remindable again.
    await db.prepare('UPDATE bookings SET last_reminder_at = ? WHERE id = ?').run(addDaysISO(ctx.today, -3), stay.bookingId);
    today = await collectionsToday(ctx);
    const row = today.rows.find((r) => r.bookingId === stay.bookingId);
    assert.ok(row, 'Booking must be remindable again after its 3-day interval');
    assert.equal(row.dueToday, stay.rate);
    assert.equal(row.intervalDays, 3);
  } finally {
    await close();
  }
});

test('5. Frequency setting: day1 shows once, day2 shows again (count tracked per day)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const stay = await plantPerDayStay(ctx, { checkInOffset: 0 });
    const db = getDb();
    await setSetting(db, 1, 'collection_reminder_frequency', 'day1');

    let today = await collectionsToday(ctx);
    assert.equal(today.frequency.raw, 'day1');
    assert.equal(today.window.show, true, 'Window must show the first time (1x/day)');
    assert.equal(today.window.times, 1);

    const shown = await ctx.api('/api/collections/mark-shown', {
      method: 'POST',
      token: ctx.rec,
      body: { bookingIds: [stay.bookingId] }
    });
    assert.equal(shown.status, 200);
    assert.equal((shown.json.window as { shownCount: number }).shownCount, 1);
    // mark-shown stamps last_reminder_at on the shown booking.
    const stamped = await db.prepare('SELECT last_reminder_at FROM bookings WHERE id = ?').get(stay.bookingId) as { last_reminder_at: string };
    assert.equal(stamped.last_reminder_at, ctx.today);

    today = await collectionsToday(ctx);
    assert.equal(today.window.show, false, 'After 1 showing at 1x/day the window must stop until tomorrow');

    // Management raises the count to 2x/day: it shows once more.
    await setSetting(db, 1, 'collection_reminder_frequency', 'day2');
    today = await collectionsToday(ctx);
    assert.equal(today.window.show, true, 'At 2x/day the window must show again after 1 showing');
    assert.equal(today.window.times, 2);
    await ctx.api('/api/collections/mark-shown', { method: 'POST', token: ctx.rec, body: { bookingIds: [stay.bookingId] } });
    today = await collectionsToday(ctx);
    assert.equal(today.window.show, false, 'After the 2nd showing at 2x/day the window must stop');
  } finally {
    await close();
  }
});

test('7. Monitor keeps collected-today and remaining after a booking clears its daily due', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    // 4-day pay-daily stay, checked in yesterday, nights 1-2 paid (approved).
    const stay = await plantPerDayStay(ctx, { checkInOffset: -1 });
    await payAndApprove(ctx, stay.bookingId, stay.rate, 'idem-coll-mon-1');
    await payAndApprove(ctx, stay.bookingId, stay.rate, 'idem-coll-mon-2');

    // No row left for today — but the monitor must NOT forget the money:
    // 2 nights were collected today, and nights 3-4 (2x rate) are still owed.
    const today = await collectionsToday(ctx);
    assert.equal(today.rows.find((r) => r.bookingId === stay.bookingId), undefined);
    const mon = await collectionsMonitor(ctx);
    assert.equal(mon.monitor.expectedToday, 0, 'Nothing due today once day 2 is paid');
    assert.equal(mon.monitor.collectedToday, stay.rate * 2, 'Both approved payments today must count');
    assert.equal(mon.monitor.remaining, stay.rate * 2, 'Nights 3-4 are still owed');
    assert.equal(mon.monitor.overdueTotal, 0);
  } finally {
    await close();
  }
});

test('6. Edit modal fields round-trip: schedule + interval + pay-later are saved on the booking', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const ctx = await setupCtx(baseUrl);
    const stay = await plantPerDayStay(ctx, { checkInOffset: 0, paymentSchedule: 'FULL' });
    const before = await ctx.api(`/api/reservations/bookings/${stay.bookingId}`, { token: ctx.rec });
    assert.equal((before.json.booking as { payment_schedule: string }).payment_schedule, 'FULL');

    const patch = await ctx.api(`/api/reservations/bookings/${stay.bookingId}`, {
      method: 'PATCH',
      token: ctx.rec,
      body: { paymentSchedule: 'PER_DAY', reminderIntervalDays: 3, payLater: true, payLaterNote: 'شركة — التاريخ غير معروف' }
    });
    assert.equal(patch.status, 200, `PATCH failed: ${JSON.stringify(patch.json)}`);

    const after = await ctx.api(`/api/reservations/bookings/${stay.bookingId}`, { token: ctx.rec });
    const afterBooking = after.json.booking as { payment_schedule: string; reminder_interval_days: number; pay_later: number; pay_later_note: string };
    assert.equal(afterBooking.payment_schedule, 'PER_DAY');
    assert.equal(Number(afterBooking.reminder_interval_days), 3);
    assert.equal(Number(afterBooking.pay_later), 1);
    assert.equal(afterBooking.pay_later_note, 'شركة — التاريخ غير معروف');

    // Now trusted: it leaves the receptionist list and joins follow-ups.
    const today = await collectionsToday(ctx);
    assert.equal(today.rows.find((r) => r.bookingId === stay.bookingId), undefined);
    const mon = await collectionsMonitor(ctx);
    assert.ok(mon.followUpRows.find((r) => r.bookingId === stay.bookingId));
  } finally {
    await close();
  }
});
