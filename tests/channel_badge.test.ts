import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * Channel badge (addendum 1): the booking payload discloses channel
 * code/names, channel vs direct nightly, collection mode and settlement
 * state. Money rules do NOT change — a Booking.com booking never shows
 * as guest-owed; the receivable is from the channel.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-channel-badge-${Date.now()}-${bootN}.db`);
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

function ids() {
  const db = getDb();
  const q = (sql: string, ...args: Array<string | number>) => db.prepare(sql).get(...args) as any;
  return {
    room102: Number(q('SELECT id FROM rooms WHERE room_number = ?', '102').id),
    room103: Number(q('SELECT id FROM rooms WHERE room_number = ?', '103').id),
    stdType: Number(q("SELECT id FROM room_types WHERE code = 'STD'").id),
    directSource: Number(q("SELECT id FROM booking_sources WHERE code = 'DIRECT'").id),
    bookingCom: Number(q("SELECT id FROM channels WHERE code = 'BOOKING_COM'").id),
    airbnb: Number(q("SELECT id FROM channels WHERE code = 'AIRBNB'").id),
    adminUser: Number(q("SELECT id FROM users WHERE username = 'admin'").id),
    egpContainer: Number(q("SELECT id FROM cash_containers WHERE code = 'CNT-CB-FB'").id)
  };
}

function addChannelRate(channelId: number, roomTypeId: number, nightlyRate: number) {
  const db = getDb();
  db.prepare(
    'INSERT INTO channel_room_rates (property_id, channel_id, room_type_id, nightly_rate, is_active) VALUES (1, ?, ?, ?, 1)'
  ).run(channelId, roomTypeId, nightlyRate);
}

async function createChannelBooking(api: Api, token: string, channelId: number, roomId: number, checkIn: string, checkOut: string) {
  const res = await api('/api/reservations/bookings', {
    method: 'POST',
    token,
    body: {
      primaryGuestId: 1,
      currency: 'EGP',
      channelId,
      collectionMode: 'CHANNEL_COLLECTED',
      stays: [{ roomId, checkInDate: checkIn, checkOutDate: checkOut, adults: 2 }]
    }
  });
  assert.equal(res.status, 201, `Create channel booking failed: ${JSON.stringify(res.json)}`);
  return { bookingId: Number(res.json.bookingId), stayId: Number(res.json.stays[0].id) };
}

async function getBooking(api: Api, token: string, bookingId: number) {
  const res = await api(`/api/reservations/bookings/${bookingId}`, { token });
  assert.equal(res.status, 200, `Get booking failed: ${JSON.stringify(res.json)}`);
  return res.json;
}

test('direct booking: DIRECT code, PROPERTY_COLLECTED, no settlement, direct rate shown', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const { room102, directSource } = ids();
    const res = await api('/api/reservations/bookings', {
      method: 'POST',
      token: admin,
      body: {
        primaryGuestId: 1,
        currency: 'EGP',
        bookingSourceId: directSource,
        stays: [{ roomId: room102, checkInDate: '2027-03-10', checkOutDate: '2027-03-13', adults: 2 }]
      }
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const detail = await getBooking(api, admin, Number(res.json.bookingId));
    assert.equal(detail.channel.code, 'DIRECT');
    assert.equal(detail.channel.isChannel, false);
    assert.equal(detail.channel.collectionMode, 'PROPERTY_COLLECTED');
    assert.equal(detail.channel.settlementStatus, null);
    assert.equal(detail.stays[0].direct_nightly_rate, 1800);
    assert.equal(detail.stays[0].channel_nightly_rate, null);
    assert.equal(detail.stays[0].settlement_status, null);
    // The list payload carries the same badge.
    const list = await api('/api/reservations/bookings?limit=200', { token: admin });
    const row = (list.json.bookings as any[]).find((b) => b.id === Number(res.json.bookingId));
    assert.ok(row, 'booking missing from list');
    assert.equal(row.channel.code, 'DIRECT');
    assert.equal(row.stays[0].direct_nightly_rate, 1800);
    assert.equal(row.dailySchedule.nights.length, 3);
  } finally {
    await close();
  }
});

test('Booking.com booking: channel rate vs direct, CHANNEL_COLLECTED, RECEIVABLE, guest owes 0', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const { room102, stdType, bookingCom } = ids();
    addChannelRate(bookingCom, stdType, 1500);
    const { bookingId } = await createChannelBooking(api, admin, bookingCom, room102, '2027-03-10', '2027-03-13');
    const detail = await getBooking(api, admin, bookingId);
    assert.equal(detail.channel.code, 'BOOKING_COM');
    assert.equal(detail.channel.isChannel, true);
    assert.equal(detail.channel.collectionMode, 'CHANNEL_COLLECTED');
    assert.equal(detail.channel.settlementMode, 'MONTHLY');
    assert.equal(detail.channel.settlementStatus, 'RECEIVABLE');
    // 3 nights × 1500 = 4500 gross, 15% commission = 675, net 3825.
    assert.equal(detail.channel.channelGross, 4500);
    assert.equal(detail.channel.channelCommission, 675);
    assert.equal(detail.channel.channelNetReceivable, 3825);
    assert.equal(detail.channel.channelOutstanding, 3825);
    assert.equal(detail.stays[0].channel_nightly_rate, 1500);
    assert.equal(detail.stays[0].direct_nightly_rate, 1800);
    assert.equal(detail.stays[0].settlement_status, 'RECEIVABLE');
    // Money rule unchanged: the guest owes nothing for the room.
    assert.equal((detail.financials as any).guestDue, 0);
    assert.equal((detail.financials as any).balanceDue, 0);
    // The daily table bills the channel, never the guest — and at NET
    // of the 15% commission (1275/night), so it sums to the 3825 net
    // receivable, not the 4500 gross.
    assert.deepEqual(detail.dailySchedule.nights.map((n: any) => n.payer), ['CHANNEL', 'CHANNEL', 'CHANNEL']);
    assert.deepEqual(detail.dailySchedule.nights.map((n: any) => n.amount), [1275, 1275, 1275]);
    assert.equal(detail.dailySchedule.totals.amount, 3825);
    assert.deepEqual(detail.dailySchedule.nights.map((n: any) => n.status), ['DUE', 'DUE', 'DUE']);
  } finally {
    await close();
  }
});

test('Airbnb payout flips the settlement to RECEIVED with received = net', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const reception = await loginAs(api, 'reception');
    const { room103, stdType, airbnb, egpContainer } = ids();
    addChannelRate(airbnb, stdType, 1500);
    // Check-in today so the per-reservation settlement can generate.
    const today = new Date().toISOString().slice(0, 10);
    const plus2 = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    const { bookingId, stayId } = await createChannelBooking(api, admin, airbnb, room103, today, plus2);
    // Force check-in into the room needs a manager (reception cannot
    // override a dirty room).
    const checkIn = await api(`/api/reservations/stays/${stayId}/check-in`, {
      method: 'POST',
      token: admin,
      body: { forceClean: true }
    });
    assert.equal(checkIn.status, 200, JSON.stringify(checkIn.json));
    const gen = await api('/api/channels/settlements/generate', { method: 'POST', token: admin, body: { stayId } });
    assert.equal(gen.status, 200, JSON.stringify(gen.json));
    const settlementId = Number(gen.json.settlementId);
    // 2 nights × 1500 = 3000 gross, 3% = 90, net 2910.
    const payout = await api(`/api/channels/settlements/${settlementId}/payouts`, {
      method: 'POST',
      token: admin,
      body: { amount: 2910, currency: 'EGP', containerId: egpContainer, reference: 'AIRBNB-PAY-1', receivedDate: today }
    });
    assert.equal(payout.status, 201, JSON.stringify(payout.json));
    const detail = await getBooking(api, admin, bookingId);
    assert.equal(detail.channel.settlementStatus, 'RECEIVED');
    assert.equal(detail.channel.channelReceived, 2910);
    assert.equal(detail.channel.channelOutstanding, 0);
    assert.equal(detail.stays[0].settlement_status, 'RECEIVED');
    // Nights at NET of the 3% Airbnb fee (1455/night) — the 2910 payout
    // covers them exactly.
    assert.deepEqual(detail.dailySchedule.nights.map((n: any) => n.amount), [1455, 1455]);
    assert.deepEqual(detail.dailySchedule.nights.map((n: any) => n.status), ['PAID', 'PAID']);
    assert.equal(detail.dailySchedule.totals.paid, 2910);
  } finally {
    await close();
  }
});

test('old booking with no source and no channel returns channel null', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const { room103, adminUser } = ids();
    const db = getDb();
    const bookingId = Number(
      db
        .prepare(
          `INSERT INTO bookings (property_id, booking_number, primary_guest_id, booking_source_id, channel_id, status, currency, created_by)
           VALUES (1, 'BK-OLD-0001', 1, NULL, NULL, 'CONFIRMED', 'EGP', ?)`
        )
        .run(adminUser).lastInsertRowid
    );
    db.prepare(
      `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan, check_in_date, check_out_date, adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount, status)
       VALUES (1, ?, 'ST-OLD-0001-1', ?, 1, NULL, 'RO', '2027-03-10', '2027-03-12', 2, 1800, 3600, 0, 0, 3600, 'CONFIRMED')`
    ).run(bookingId, room103);
    const detail = await getBooking(api, admin, bookingId);
    assert.equal(detail.channel, null);
    const list = await api('/api/reservations/bookings?limit=200', { token: admin });
    const row = (list.json.bookings as any[]).find((b) => b.id === bookingId);
    assert.ok(row, 'booking missing from list');
    assert.equal(row.channel, null);
  } finally {
    await close();
  }
});
