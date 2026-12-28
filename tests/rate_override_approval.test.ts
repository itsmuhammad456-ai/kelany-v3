import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Rate override (migration 042): a below-standard nightly cut needs a
 * manager approval; the price stays live until approved. System Admin
 * changes directly but never silently (§9). Covers the reference edit
 * model too: nightly ↔ total, half-day as an independent line, and the
 * daily table (addendum 4) recomputed from the new prices.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-rate-override-${Date.now()}-${bootN}.db`);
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

type Api = ReturnType<typeof makeApi>;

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
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json };
  };
}

async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

function roomIdByNumber(roomNumber: string): number {
  const db = getDb();
  const row = db.prepare('SELECT id FROM rooms WHERE room_number = ?').get(roomNumber) as { id: number };
  return Number(row.id);
}

async function createBooking(
  api: Api,
  token: string,
  opts: {
    roomNumber?: string;
    checkIn?: string;
    checkOut?: string;
    nightlyRateOverride?: number;
    halfDayBefore?: boolean;
    halfDayAfter?: boolean;
    halfDayAmount?: number;
  } = {}
): Promise<{ bookingId: number; bookingNumber: string; stayId: number; roomNumber: string }> {
  const roomNumber = opts.roomNumber || '102';
  const res = await api('/api/reservations/bookings', {
    method: 'POST',
    token,
    body: {
      primaryGuestId: 1,
      currency: 'EGP',
      stays: [
        {
          roomId: roomIdByNumber(roomNumber),
          checkInDate: opts.checkIn || '2027-03-10',
          checkOutDate: opts.checkOut || '2027-03-13',
          adults: 2,
          nightlyRateOverride: opts.nightlyRateOverride,
          halfDayBefore: opts.halfDayBefore,
          halfDayAfter: opts.halfDayAfter,
          halfDayAmount: opts.halfDayAmount
        }
      ]
    }
  });
  assert.equal(res.status, 201, `Create booking failed: ${JSON.stringify(res.json)}`);
  const stay = res.json.stays[0];
  return { bookingId: Number(res.json.bookingId), bookingNumber: String(res.json.bookingNumber), stayId: Number(stay.id), roomNumber };
}

async function getBooking(api: Api, token: string, bookingId: number) {
  const res = await api(`/api/reservations/bookings/${bookingId}`, { token });
  assert.equal(res.status, 200, `Get booking failed: ${JSON.stringify(res.json)}`);
  return res.json;
}

function stayOf(booking: any) {
  return booking.stays[0];
}

async function patchBooking(api: Api, token: string, bookingId: number, body: any) {
  return api(`/api/reservations/bookings/${bookingId}`, { method: 'PATCH', token, body });
}

async function decide(api: Api, token: string, approvalId: number, decision: 'APPROVED' | 'REJECTED', reason = 'Test decision') {
  return api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token, body: { decision, reason } });
}

function auditRows(action: string): Array<{ entity_type: string; entity_id: number; message_ar: string; username: string }> {
  const db = getDb();
  return db.prepare('SELECT entity_type, entity_id, message_ar, username FROM audit_logs WHERE action = ?').all(action) as any;
}

function requestStatus(requestNumber: string): string {
  const db = getDb();
  const row = db.prepare('SELECT status FROM approval_requests WHERE request_number = ?').get(requestNumber) as { status: string } | undefined;
  return row ? String(row.status) : 'MISSING';
}

async function recordPayment(api: Api, token: string, bookingId: number, amount: number, key: string): Promise<number> {
  const res = await api('/api/payments', {
    method: 'POST',
    token,
    headers: { 'Idempotency-Key': key },
    body: { bookingId, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount, notes: 'Rate override test payment' }
  });
  assert.equal(res.status, 201, `Payment record failed: ${JSON.stringify(res.json)}`);
  assert.equal(res.json.status, 'PENDING_APPROVAL');
  return Number(res.json.approvalRequestId);
}

test('receptionist cut 1800→1600 stays pending, old price live, non-price edit applied', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const reception = await loginAs(api, 'reception');
    const { bookingId, stayId } = await createBooking(api, admin);
    const res = await patchBooking(api, reception, bookingId, {
      reason: 'ضيف دائم — خصم',
      notes: 'ملاحظة غير سعرية',
      stays: [{ id: stayId, nightlyRateOverride: 1600 }]
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.approvalRequired, true);
    assert.equal(res.json.rateApprovals.length, 1);
    assert.match(String(res.json.rateApprovals[0].approvalRequestNumber), /^APR-/);
    assert.equal(res.json.rateApprovals[0].oldNightlyRate, 1800);
    assert.equal(res.json.rateApprovals[0].requestedNightlyRate, 1600);
    assert.equal(res.json.balance.remaining, 5400);
    assert.equal(res.json.balance.currency, 'EGP');
    // Old price still live; the non-price edit (notes) applied.
    const after = await getBooking(api, admin, bookingId);
    assert.equal(stayOf(after).nightly_rate, 1800);
    assert.equal(stayOf(after).total_room_amount, 5400);
    assert.equal((after.booking as any).notes, 'ملاحظة غير سعرية');
    assert.equal(requestStatus(String(res.json.rateApprovals[0].approvalRequestNumber)), 'PENDING_APPROVAL');
    assert.ok(auditRows('RATE_CHANGE_REQUESTED').length >= 1, 'RATE_CHANGE_REQUESTED audit row missing');
    // Pending rate request is visible on the card payload.
    assert.equal(after.pendingRateRequests.length, 1);
    assert.equal(after.pendingRateRequests[0].request_number, res.json.rateApprovals[0].approvalRequestNumber);
  } finally {
    await close();
  }
});

test('manager approval applies the cut and keeps base_nightly_rate at 1800', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const reception = await loginAs(api, 'reception');
    const manager = await loginAs(api, 'manager');
    const { bookingId, stayId } = await createBooking(api, admin);
    const cut = await patchBooking(api, reception, bookingId, {
      reason: 'ضيف دائم',
      stays: [{ id: stayId, nightlyRateOverride: 1600 }]
    });
    const approvalId = Number(cut.json.rateApprovals[0].approvalRequestId);
    const dec = await decide(api, manager, approvalId, 'APPROVED', 'موافق');
    assert.equal(dec.status, 200, JSON.stringify(dec.json));
    const after = await getBooking(api, admin, bookingId);
    assert.equal(stayOf(after).nightly_rate, 1600);
    assert.equal(stayOf(after).total_room_amount, 4800);
    assert.equal(stayOf(after).base_nightly_rate, 1800);
    assert.equal((after.financials as any).balanceDue, 4800);
    assert.equal(requestStatus(String(cut.json.rateApprovals[0].approvalRequestNumber)), 'APPROVED');
    assert.ok(auditRows('RATE_CHANGE_APPROVED').length >= 1, 'RATE_CHANGE_APPROVED audit row missing');
    assert.ok(auditRows('STAY_MODIFIED').length >= 1, 'STAY_MODIFIED audit row missing');
  } finally {
    await close();
  }
});

test('manager rejection keeps 1800; rejection without a reason is refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const reception = await loginAs(api, 'reception');
    const manager = await loginAs(api, 'manager');
    const { bookingId, stayId } = await createBooking(api, admin);
    const cut = await patchBooking(api, reception, bookingId, {
      reason: 'خصم',
      stays: [{ id: stayId, nightlyRateOverride: 1600 }]
    });
    const approvalId = Number(cut.json.rateApprovals[0].approvalRequestId);
    const noReason = await api(`/api/approvals/${approvalId}/decide`, { method: 'POST', token: manager, body: { decision: 'REJECTED', reason: '' } });
    assert.equal(noReason.status, 400, `Rejection without reason should fail: ${JSON.stringify(noReason.json)}`);
    const dec = await decide(api, manager, approvalId, 'REJECTED', 'السعر غير مناسب');
    assert.equal(dec.status, 200, JSON.stringify(dec.json));
    const after = await getBooking(api, admin, bookingId);
    assert.equal(stayOf(after).nightly_rate, 1800);
    assert.equal(stayOf(after).total_room_amount, 5400);
    assert.equal(requestStatus(String(cut.json.rateApprovals[0].approvalRequestNumber)), 'REJECTED');
    assert.ok(auditRows('RATE_CHANGE_REJECTED').length >= 1, 'RATE_CHANGE_REJECTED audit row missing');
  } finally {
    await close();
  }
});

test('System Admin changes directly with a full audit trail, no request', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const { bookingId, stayId } = await createBooking(api, admin);
    const res = await patchBooking(api, admin, bookingId, {
      reason: 'تعديل مباشر',
      stays: [{ id: stayId, nightlyRateOverride: 1500 }]
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.approvalRequired, undefined);
    const after = await getBooking(api, admin, bookingId);
    assert.equal(stayOf(after).nightly_rate, 1500);
    assert.equal(stayOf(after).total_room_amount, 4500);
    assert.equal(after.pendingRateRequests.length, 0);
    const adminRows = auditRows('RATE_CHANGE_BY_SYSTEM_ADMIN');
    assert.ok(adminRows.length >= 1, 'RATE_CHANGE_BY_SYSTEM_ADMIN audit row missing');
    assert.equal(adminRows[0].username, 'admin');
    assert.match(adminRows[0].message_ar, /1500/);
    assert.ok(auditRows('STAY_MODIFIED').length >= 1);
  } finally {
    await close();
  }
});

test('raise applies immediately with audit (receptionist)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const reception = await loginAs(api, 'reception');
    const { bookingId, stayId } = await createBooking(api, admin);
    const res = await patchBooking(api, reception, bookingId, {
      reason: 'موسم الذروة',
      stays: [{ id: stayId, nightlyRateOverride: 2000 }]
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.approvalRequired, undefined);
    const after = await getBooking(api, admin, bookingId);
    assert.equal(stayOf(after).nightly_rate, 2000);
    assert.equal(stayOf(after).total_room_amount, 6000);
    assert.ok(auditRows('STAY_MODIFIED').length >= 1);
  } finally {
    await close();
  }
});

test('second pending request on the same stay is 409', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const reception = await loginAs(api, 'reception');
    const { bookingId, stayId } = await createBooking(api, admin);
    const first = await patchBooking(api, reception, bookingId, {
      reason: 'خصم أول',
      stays: [{ id: stayId, nightlyRateOverride: 1600 }]
    });
    assert.equal(first.status, 200);
    const second = await patchBooking(api, reception, bookingId, {
      reason: 'خصم ثانٍ',
      stays: [{ id: stayId, nightlyRateOverride: 1500 }]
    });
    assert.equal(second.status, 409, JSON.stringify(second.json));
    assert.equal(second.json.error, 'DUPLICATE_RATE_REQUEST');
    assert.equal(second.json.approvalRequestNumber, first.json.rateApprovals[0].approvalRequestNumber);
  } finally {
    await close();
  }
});

test('STALE_RATE: price moves while the request waits, approval is refused', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const reception = await loginAs(api, 'reception');
    const manager = await loginAs(api, 'manager');
    const { bookingId, stayId } = await createBooking(api, admin);
    const cut = await patchBooking(api, reception, bookingId, {
      reason: 'خصم',
      stays: [{ id: stayId, nightlyRateOverride: 1600 }]
    });
    const approvalId = Number(cut.json.rateApprovals[0].approvalRequestId);
    // Admin moves the price while the request waits.
    const adminMove = await patchBooking(api, admin, bookingId, {
      reason: 'تعديل إداري',
      stays: [{ id: stayId, nightlyRateOverride: 1700 }]
    });
    assert.equal(adminMove.status, 200);
    const dec = await decide(api, manager, approvalId, 'APPROVED', 'موافق');
    assert.equal(dec.status, 409, JSON.stringify(dec.json));
    assert.equal(dec.json.error, 'STALE_RATE');
    assert.equal(requestStatus(String(cut.json.rateApprovals[0].approvalRequestNumber)), 'PENDING_APPROVAL');
    const after = await getBooking(api, admin, bookingId);
    assert.equal(stayOf(after).nightly_rate, 1700);
  } finally {
    await close();
  }
});

test('discount without reservations.discount permission is 403', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const reception = await loginAs(api, 'reception');
    const { bookingId, stayId } = await createBooking(api, admin);
    const res = await patchBooking(api, reception, bookingId, {
      reason: 'خصم',
      discountType: 'PERCENT',
      discountValue: 10,
      stays: [{ id: stayId }]
    });
    assert.equal(res.status, 403, JSON.stringify(res.json));
    assert.equal(res.json.error, 'DISCOUNT_PERMISSION_REQUIRED');
    const after = await getBooking(api, admin, bookingId);
    assert.equal((after.booking as any).discount_type, 'NONE');
  } finally {
    await close();
  }
});

test('total-derived cut: send totalRoomAmount, nightly is derived, approval applies it', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const reception = await loginAs(api, 'reception');
    const manager = await loginAs(api, 'manager');
    const { bookingId, stayId } = await createBooking(api, admin);
    // 3 nights × 1600 = 4800 total.
    const res = await patchBooking(api, reception, bookingId, {
      reason: 'إجمالي مخفّض',
      stays: [{ id: stayId, totalRoomAmount: 4800 }]
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.approvalRequired, true);
    assert.equal(res.json.rateApprovals[0].requestedNightlyRate, 1600);
    let after = await getBooking(api, admin, bookingId);
    assert.equal(stayOf(after).nightly_rate, 1800);
    const dec = await decide(api, manager, Number(res.json.rateApprovals[0].approvalRequestId), 'APPROVED', 'موافق');
    assert.equal(dec.status, 200, JSON.stringify(dec.json));
    after = await getBooking(api, admin, bookingId);
    assert.equal(stayOf(after).nightly_rate, 1600);
    assert.equal(stayOf(after).total_room_amount, 4800);
  } finally {
    await close();
  }
});

test('conflicting nightly + total is 409 RATE_TOTAL_MISMATCH', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const reception = await loginAs(api, 'reception');
    const { bookingId, stayId } = await createBooking(api, admin);
    const res = await patchBooking(api, reception, bookingId, {
      reason: 'تناقض',
      stays: [{ id: stayId, nightlyRateOverride: 1600, totalRoomAmount: 5000 }]
    });
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.equal(res.json.error, 'RATE_TOTAL_MISMATCH');
    const after = await getBooking(api, admin, bookingId);
    assert.equal(stayOf(after).nightly_rate, 1800);
  } finally {
    await close();
  }
});

test('half-day cut is gated like a rate cut and applies on approval', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const reception = await loginAs(api, 'reception');
    const manager = await loginAs(api, 'manager');
    // Half-day before, default = half of 1800 = 900.
    const { bookingId, stayId } = await createBooking(api, admin, { halfDayBefore: true });
    let after = await getBooking(api, admin, bookingId);
    assert.equal(stayOf(after).half_day_amount, 900);
    assert.equal((after.financials as any).totalAmount, 6300);
    const res = await patchBooking(api, reception, bookingId, {
      reason: 'نصف يوم مخفّض',
      stays: [{ id: stayId, halfDayAmount: 500 }]
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.approvalRequired, true);
    assert.equal(res.json.rateApprovals[0].halfDayNew, 500);
    after = await getBooking(api, admin, bookingId);
    assert.equal(stayOf(after).half_day_amount, 900);
    const dec = await decide(api, manager, Number(res.json.rateApprovals[0].approvalRequestId), 'APPROVED', 'موافق');
    assert.equal(dec.status, 200, JSON.stringify(dec.json));
    after = await getBooking(api, admin, bookingId);
    assert.equal(stayOf(after).half_day_amount, 500);
    assert.equal(stayOf(after).total_room_amount, 5400);
    assert.equal((after.financials as any).totalAmount, 5900);
  } finally {
    await close();
  }
});

test('create-time gate: receptionist creates at standard + pending request; approval applies the cut', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const reception = await loginAs(api, 'reception');
    const manager = await loginAs(api, 'manager');
    const created = await createBooking(api, reception, { nightlyRateOverride: 1600 });
    // createBooking helper asserts 201; the gate response carries the flag.
    const raw = await api('/api/reservations/bookings', {
      method: 'POST',
      token: reception,
      body: {
        primaryGuestId: 1,
        currency: 'EGP',
        stays: [{ roomId: roomIdByNumber('103'), checkInDate: '2027-03-10', checkOutDate: '2027-03-13', adults: 2, nightlyRateOverride: 1600 }]
      }
    });
    assert.equal(raw.status, 201, JSON.stringify(raw.json));
    assert.equal(raw.json.approvalRequired, true);
    assert.equal(raw.json.rateApprovals.length, 1);
    assert.match(String(raw.json.rateApprovals[0].approvalRequestNumber), /^APR-/);
    assert.equal(raw.json.balance.remaining, 5400);
    let after = await getBooking(api, admin, Number(raw.json.bookingId));
    assert.equal(stayOf(after).nightly_rate, 1800);
    assert.equal(stayOf(after).base_nightly_rate, 1800);
    const dec = await decide(api, manager, Number(raw.json.rateApprovals[0].approvalRequestId), 'APPROVED', 'موافق');
    assert.equal(dec.status, 200, JSON.stringify(dec.json));
    after = await getBooking(api, admin, Number(raw.json.bookingId));
    assert.equal(stayOf(after).nightly_rate, 1600);
    assert.equal(stayOf(after).total_room_amount, 4800);
    // The first booking (created by the helper) proves the same flow.
    const first = await getBooking(api, admin, created.bookingId);
    assert.equal(stayOf(first).nightly_rate, 1800);
    assert.equal(first.pendingRateRequests.length, 1);
  } finally {
    await close();
  }
});

test('System Admin creates at the cut rate immediately, audited', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const created = await createBooking(api, admin, { nightlyRateOverride: 1600 });
    const after = await getBooking(api, admin, created.bookingId);
    assert.equal(stayOf(after).nightly_rate, 1600);
    assert.equal(stayOf(after).total_room_amount, 4800);
    assert.equal(stayOf(after).base_nightly_rate, 1800);
    assert.equal(after.pendingRateRequests.length, 0);
    assert.ok(auditRows('RATE_CHANGE_BY_SYSTEM_ADMIN').length >= 1);
  } finally {
    await close();
  }
});

test('preview shows requiresApproval + the daily table at the new prices', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const reception = await loginAs(api, 'reception');
    const { bookingId, stayId } = await createBooking(api, admin);
    const res = await api(`/api/reservations/bookings/${bookingId}/preview`, {
      method: 'POST',
      token: reception,
      body: { stays: [{ id: stayId, nightlyRateOverride: 1600 }] }
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.stays[0].requiresApproval, true);
    assert.equal(res.json.stays[0].nightlyRate, 1600);
    assert.equal(res.json.stays[0].baseNightlyRate, 1800);
    assert.equal(res.json.stays[0].approvalAmount, 600);
    const sched = res.json.dailySchedule;
    assert.equal(sched.nights.length, 3);
    assert.deepEqual(sched.nights.map((n: any) => n.amount), [1600, 1600, 1600]);
    assert.equal(sched.totals.amount, 4800);
    assert.equal(sched.totals.due, 4800);
    assert.deepEqual(sched.nights.map((n: any) => n.status), ['DUE', 'DUE', 'DUE']);
  } finally {
    await close();
  }
});

test('daily table: FIFO — approved night PAID, pending night PENDING, rest DUE', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const reception = await loginAs(api, 'reception');
    const manager = await loginAs(api, 'manager');
    const { bookingId } = await createBooking(api, admin);
    let detail = await getBooking(api, admin, bookingId);
    assert.equal(detail.dailySchedule.nights.length, 3);
    assert.deepEqual(detail.dailySchedule.nights.map((n: any) => n.amount), [1800, 1800, 1800]);
    assert.deepEqual(detail.dailySchedule.nights.map((n: any) => n.status), ['DUE', 'DUE', 'DUE']);
    assert.equal(detail.dailySchedule.totals.amount, 5400);
    // Night 1: payment recorded (pending) then approved.
    const pay1 = await recordPayment(api, reception, bookingId, 1800, 'rate-test-pay-1');
    detail = await getBooking(api, admin, bookingId);
    assert.equal(detail.dailySchedule.nights[0].status, 'PENDING');
    assert.equal(detail.dailySchedule.nights[0].pendingAmount, 1800);
    assert.equal(detail.dailySchedule.nights[0].dueAmount, 0);
    assert.deepEqual(detail.dailySchedule.nights.slice(1).map((n: any) => n.status), ['DUE', 'DUE']);
    const dec1 = await decide(api, manager, pay1, 'APPROVED', 'تم الاستلام');
    assert.equal(dec1.status, 200, JSON.stringify(dec1.json));
    detail = await getBooking(api, admin, bookingId);
    assert.equal(detail.dailySchedule.nights[0].status, 'PAID');
    assert.equal(detail.dailySchedule.nights[0].paidAmount, 1800);
    assert.equal(detail.dailySchedule.totals.paid, 1800);
    assert.equal(detail.dailySchedule.totals.due, 3600);
    // Night 2: approved payment covers it exactly.
    const pay2 = await recordPayment(api, reception, bookingId, 1800, 'rate-test-pay-2');
    const dec2 = await decide(api, manager, pay2, 'APPROVED', 'تم الاستلام');
    assert.equal(dec2.status, 200, JSON.stringify(dec2.json));
    detail = await getBooking(api, admin, bookingId);
    assert.deepEqual(detail.dailySchedule.nights.map((n: any) => n.status), ['PAID', 'PAID', 'DUE']);
    assert.equal(detail.dailySchedule.totals.due, 1800);
  } finally {
    await close();
  }
});
