import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';
import { getReportsData } from '../server/services/reportsService.ts';
import { computeCollections } from '../server/services/collectionService.ts';
import { effectiveCapacity } from '../server/services/reservationService.ts';

/**
 * Batch A (migration 053): tentative bookings «قيد الانتظار» (item 9)
 * + extra beds (item 7), backend foundation. Test data only — seed
 * room 102 is STD 1,800/night, capacity 2 adults + 1 child = 3.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-tentative-${Date.now()}-${bootN}.db`);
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
    options: { method?: string; token?: string; body?: unknown } = {}
  ) => {
    const headers: Record<string, string> = {};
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
  return String(res.json.token);
}

async function roomIdByNumber(roomNumber: string): Promise<number> {
  const row = await getDb().prepare('SELECT id FROM rooms WHERE room_number = ?').get(roomNumber);
  return Number(row.id);
}

async function createBooking(api: Api, token: string, body: Record<string, unknown>) {
  return api('/api/reservations/bookings', { method: 'POST', token, body });
}

test('tentative booking holds the room, stays out of revenue/receivables/reminders, blocks check-in, then converts', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const room102 = await roomIdByNumber('102');

    const range = { preset: 'custom' as const, startDate: '2027-03-01', endDate: '2027-03-31', days: 31 };
    const reportsBefore = await getReportsData(getDb(), 1, range);
    const dashBefore = await api('/api/dashboard', { token: admin });
    assert.equal(dashBefore.status, 200, JSON.stringify(dashBefore.json));

    const created = await createBooking(api, admin, {
      primaryGuestId: 1,
      currency: 'EGP',
      status: 'TENTATIVE',
      paymentSchedule: 'PER_DAY',
      stays: [{ roomId: room102, checkInDate: '2027-03-10', checkOutDate: '2027-03-13', adults: 2 }]
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.status, 'TENTATIVE');
    const bookingId = Number(created.json.bookingId);
    const stayId = Number(created.json.stays[0].id);
    // Its own folio still shows the full price if confirmed: 3 × 1,800.
    assert.equal(created.json.financials.totalAmount, 5400);

    const detail = await api(`/api/reservations/bookings/${bookingId}`, { token: admin });
    assert.equal(detail.json.booking.status, 'TENTATIVE');
    assert.equal(detail.json.stays[0].status, 'TENTATIVE');

    // Holds the room: an overlapping confirmed booking is refused…
    const overlap = await createBooking(api, admin, {
      primaryGuestId: 1,
      currency: 'EGP',
      stays: [{ roomId: room102, checkInDate: '2027-03-11', checkOutDate: '2027-03-12', adults: 1 }]
    });
    assert.equal(overlap.status, 409, JSON.stringify(overlap.json));
    assert.equal(overlap.json.error, 'OVERLAPPING_BOOKING');

    // …and availability does not offer the held room.
    const avail = await api('/api/reservations/availability?checkInDate=2027-03-10&checkOutDate=2027-03-13', { token: admin });
    assert.equal(avail.status, 200, JSON.stringify(avail.json));
    assert.ok(!avail.json.rooms.some((r: any) => Number(r.id) === room102), 'held room must not be available');

    // Not confirmed revenue/occupancy, not a dashboard receivable.
    const reportsAfter = await getReportsData(getDb(), 1, range);
    assert.equal(reportsAfter.hotelKpis.roomNights, reportsBefore.hotelKpis.roomNights);
    assert.equal(reportsAfter.hotelKpis.totalRoomRevenue, reportsBefore.hotelKpis.totalRoomRevenue);
    const dashAfter = await api('/api/dashboard', { token: admin });
    assert.equal(dashAfter.json.receivables, dashBefore.json.receivables);
    assert.equal(dashAfter.json.arrivalsToday, dashBefore.json.arrivalsToday);

    // No collection reminder as confirmed debt.
    const collections = await computeCollections(getDb(), 1, '2027-03-10');
    assert.ok(!collections.allRows.some((r: any) => Number(r.bookingId) === bookingId));
    assert.ok(!collections.followUpRows.some((r: any) => Number(r.bookingId) === bookingId));

    // Check-in is refused until explicitly confirmed, in Arabic.
    const checkIn = await api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: admin, body: {} });
    assert.equal(checkIn.status, 409, JSON.stringify(checkIn.json));
    assert.equal(checkIn.json.error, 'BOOKING_TENTATIVE');
    assert.match(String(checkIn.json.message), /قيد الانتظار/);

    // One-tap convert to CONFIRMED, audited.
    const converted = await api(`/api/reservations/bookings/${bookingId}/status`, {
      method: 'POST',
      token: admin,
      body: { status: 'CONFIRMED' }
    });
    assert.equal(converted.status, 200, JSON.stringify(converted.json));
    assert.equal(converted.json.status, 'CONFIRMED');
    assert.equal(converted.json.staysChanged, 1);
    const audit = await getDb()
      .prepare("SELECT message_ar FROM audit_logs WHERE action = 'BOOKING_CONFIRMED' AND entity_id = ?")
      .get(String(bookingId));
    assert.ok(audit, 'conversion must be audited');

    // Converting again is refused; back to tentative works while clean.
    const again = await api(`/api/reservations/bookings/${bookingId}/status`, {
      method: 'POST',
      token: admin,
      body: { status: 'CONFIRMED' }
    });
    assert.equal(again.status, 409);
    const back = await api(`/api/reservations/bookings/${bookingId}/status`, {
      method: 'POST',
      token: admin,
      body: { status: 'TENTATIVE' }
    });
    assert.equal(back.status, 200, JSON.stringify(back.json));
    assert.equal(back.json.status, 'TENTATIVE');

    // Cancel works like CONFIRMED and frees the room.
    const cancel = await api(`/api/reservations/stays/${stayId}/cancel`, {
      method: 'POST',
      token: admin,
      body: { reason: 'اختبار إلغاء قيد الانتظار', cancellationFee: 0 }
    });
    assert.equal(cancel.status, 200, JSON.stringify(cancel.json));
    const availAfter = await api('/api/reservations/availability?checkInDate=2027-03-10&checkOutDate=2027-03-13', { token: admin });
    assert.ok(availAfter.json.rooms.some((r: any) => Number(r.id) === room102), 'cancelled hold frees the room');
  } finally {
    await close();
  }
});

test('extra beds: settings price 0 disables, priced beds join the total as their own line and raise capacity', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const room102 = await roomIdByNumber('102');

    // Default price 0 = feature off: beds are refused with a clear error.
    const disabled = await createBooking(api, admin, {
      primaryGuestId: 1,
      currency: 'EGP',
      stays: [{ roomId: room102, checkInDate: '2027-03-10', checkOutDate: '2027-03-13', adults: 2, extraBeds: 1 }]
    });
    assert.equal(disabled.status, 400, JSON.stringify(disabled.json));
    assert.equal(disabled.json.error, 'EXTRA_BED_DISABLED');

    // Management sets the nightly price in Settings.
    const put = await api('/api/settings', {
      method: 'PUT',
      token: admin,
      body: { settings: { extra_bed_price: '200' } }
    });
    assert.equal(put.status, 200, JSON.stringify(put.json));
    assert.equal(put.json.bookingPolicy.extraBedPrice, 200);
    assert.equal(put.json.settings.extra_bed_price, '200');

    // 2 beds × 200 × 3 nights = 1,200 on top of 3 × 1,800 = 5,400.
    const created = await createBooking(api, admin, {
      primaryGuestId: 1,
      currency: 'EGP',
      stays: [{ roomId: room102, checkInDate: '2027-03-10', checkOutDate: '2027-03-13', adults: 4, extraBeds: 2 }]
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.stays[0].extraBeds, 2);
    assert.equal(created.json.stays[0].extraBedPrice, 200);
    assert.equal(created.json.stays[0].extraBedAmount, 1200);
    assert.equal(created.json.financials.extraBedTotal, 1200);
    assert.equal(created.json.financials.totalAmount, 6600);
    assert.equal(created.json.financials.balanceDue, 6600);

    // Capacity: base 3 + 2 extra beds = 5, exposed on the details payload.
    const detail = await api(`/api/reservations/bookings/${created.json.bookingId}`, { token: admin });
    assert.equal(detail.json.stays[0].extra_beds, 2);
    assert.equal(detail.json.stays[0].capacity, 3);
    assert.equal(detail.json.stays[0].effective_capacity, 5);
    assert.equal(effectiveCapacity(2, 1, 2), 5);

    // A later settings change never rewrites the snapshot.
    await api('/api/settings', { method: 'PUT', token: admin, body: { settings: { extra_bed_price: '300' } } });
    const detail2 = await api(`/api/reservations/bookings/${created.json.bookingId}`, { token: admin });
    assert.equal(detail2.json.stays[0].extra_bed_price, 200);
    assert.equal(detail2.json.financials.extraBedTotal, 1200);
    assert.equal(detail2.json.financials.totalAmount, 6600);

    // Availability exposes the current settings price for the wizard.
    const avail = await api('/api/reservations/availability?checkInDate=2027-04-01&checkOutDate=2027-04-03', { token: admin });
    assert.equal(avail.json.extraBedPrice, 300);
  } finally {
    await close();
  }
});

test('extra beds survive check-in as a folio line and edit after check-in adjusts the folio', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const room102 = await roomIdByNumber('102');
    await api('/api/settings', { method: 'PUT', token: admin, body: { settings: { extra_bed_price: '200' } } });

    const today = new Date().toISOString().slice(0, 10);
    const out = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    const created = await createBooking(api, admin, {
      primaryGuestId: 1,
      currency: 'EGP',
      stays: [{ roomId: room102, checkInDate: today, checkOutDate: out, adults: 3, extraBeds: 1 }]
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const bookingId = Number(created.json.bookingId);
    const stayId = Number(created.json.stays[0].id);
    // 2 nights: room 3,600 + extra bed 400.
    assert.equal(created.json.financials.totalAmount, 4000);

    const checkIn = await api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: admin, body: {} });
    assert.equal(checkIn.status, 200, JSON.stringify(checkIn.json));
    const detail = await api(`/api/reservations/bookings/${bookingId}`, { token: admin });
    assert.equal(detail.json.financials.extraBedTotal, 400);
    assert.equal(detail.json.financials.totalAmount, 4000);
    const ebCharge = detail.json.charges.find((c: any) => String(c.description).startsWith('سرير إضافي'));
    assert.ok(ebCharge, 'extra-bed folio line must post at check-in');
    assert.equal(Number(ebCharge.total_amount), 400);

    // Adding a second bed after check-in (settings price now 250)
    // posts the difference: 2 beds × 250 × 2 nights = 1,000 total.
    await api('/api/settings', { method: 'PUT', token: admin, body: { settings: { extra_bed_price: '250' } } });
    const patch = await api(`/api/reservations/bookings/${bookingId}`, {
      method: 'PATCH',
      token: admin,
      body: {
        reason: 'إضافة سرير إضافي ثانٍ — اختبار',
        stays: [{ id: stayId, roomId: room102, checkInDate: today, checkOutDate: out, adults: 3, extraBeds: 2 }]
      }
    });
    assert.equal(patch.status, 200, JSON.stringify(patch.json));
    const detail2 = await api(`/api/reservations/bookings/${bookingId}`, { token: admin });
    assert.equal(detail2.json.financials.extraBedTotal, 1000);
    assert.equal(detail2.json.financials.totalAmount, 4600);
  } finally {
    await close();
  }
});

test('invalid booking status is refused; default stays CONFIRMED', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const room102 = await roomIdByNumber('102');
    const bad = await createBooking(api, admin, {
      primaryGuestId: 1,
      currency: 'EGP',
      status: 'MAYBE',
      stays: [{ roomId: room102, checkInDate: '2027-03-10', checkOutDate: '2027-03-11', adults: 1 }]
    });
    assert.equal(bad.status, 400, JSON.stringify(bad.json));
    assert.equal(bad.json.error, 'INVALID_BOOKING_STATUS');

    const ok = await createBooking(api, admin, {
      primaryGuestId: 1,
      currency: 'EGP',
      stays: [{ roomId: room102, checkInDate: '2027-03-10', checkOutDate: '2027-03-11', adults: 1 }]
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.equal(ok.json.status, 'CONFIRMED');
  } finally {
    await close();
  }
});
