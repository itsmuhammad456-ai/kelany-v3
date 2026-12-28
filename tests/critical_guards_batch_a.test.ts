import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { cairoTodayISO, normalizeOccupancy } from '../server/services/reservationService.ts';

/**
 * Batch A critical guards: channel double-collect, early check-in,
 * room swap active-only, legacy payroll 410, expense limit 0/absent =
 * no limit, guest manual-create normalization/validation, unknown
 * guest 404 + adults/capacity guard. Test data only (seed rooms:
 * 102 STD capacity 3, 104/203 DLX capacity 4).
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-guards-a-${Date.now()}-${bootN}.db`);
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

type Api = ReturnType<typeof makeApi>;

function makeApi(baseUrl: string) {
  return async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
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
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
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

function q(sql: string, ...args: Array<string | number>): any {
  return getDb().prepare(sql).get(...args);
}
function roomId(num: string): number {
  return Number(q('SELECT id FROM rooms WHERE room_number = ?', num).id);
}
function cashContainerId(): number {
  return Number(q("SELECT id FROM cash_containers WHERE kind = 'CASH' AND currency = 'EGP' ORDER BY id LIMIT 1").id);
}
function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const ARABIC = /[؀-ۿ]/;

test('pure guards: cairo today + occupancy', () => {
  // 2026-12-22 23:30 UTC is already 2026-12-23 in Cairo (UTC+2).
  assert.equal(cairoTodayISO(new Date('2026-12-22T23:30:00Z')), '2026-12-23');
  assert.deepEqual(normalizeOccupancy(undefined, undefined), { adults: 1, children: 0 });
  assert.throws(() => normalizeOccupancy(0, 0), /البالغين/);
  assert.throws(() => normalizeOccupancy(1.5, 0), /البالغين/);
  assert.throws(() => normalizeOccupancy(1, -1), /الأطفال/);
});

test('1 channel double-collect: guest payment refused, direct extension due collectable up to the piastre', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const bookingCom = Number(q("SELECT id FROM channels WHERE code = 'BOOKING_COM'").id);
    const stdType = Number(q("SELECT id FROM room_types WHERE code = 'STD'").id);
    getDb().prepare(
      'INSERT INTO channel_room_rates (property_id, channel_id, room_type_id, nightly_rate, is_active) VALUES (1, ?, ?, 1500, 1)'
    ).run(bookingCom, stdType);
    const containerId = cashContainerId();

    // Pure channel booking: guest owes 0 — any guest payment refused.
    const ch = await api('/api/reservations/bookings', {
      method: 'POST', token: admin,
      body: {
        primaryGuestId: 1, currency: 'EGP', channelId: bookingCom, collectionMode: 'CHANNEL_COLLECTED',
        stays: [{ roomId: roomId('102'), checkInDate: '2027-04-10', checkOutDate: '2027-04-12', adults: 2 }]
      }
    });
    assert.equal(ch.status, 201, JSON.stringify(ch.json));
    const pay1 = await api('/api/payments', {
      method: 'POST', token: admin,
      body: { bookingId: ch.json.bookingId, guestId: 1, containerId, paymentMethod: 'CASH', amount: 100 }
    });
    assert.equal(pay1.status, 409, JSON.stringify(pay1.json));
    assert.equal(pay1.json.error, 'CHANNEL_COLLECTED_DOUBLE_COLLECT');
    assert.match(String(pay1.json.message), ARABIC);
    assert.equal(Number(q('SELECT COUNT(*) AS c FROM payments WHERE booking_id = ?', ch.json.bookingId).c), 0);

    // Channel nights + 1 direct extension night (2,600 DLX direct rate):
    // only the extension due may be collected from the guest.
    const ext = await api('/api/reservations/bookings', {
      method: 'POST', token: admin,
      body: {
        primaryGuestId: 1, currency: 'EGP', channelId: bookingCom, collectionMode: 'CHANNEL_COLLECTED',
        stays: [
          { roomId: roomId('104'), checkInDate: '2027-04-10', checkOutDate: '2027-04-12', adults: 2 },
          {
            roomId: roomId('104'), checkInDate: '2027-04-12', checkOutDate: '2027-04-13', adults: 2,
            channelId: null, collectionMode: 'PROPERTY_COLLECTED', extensionOfStayIndex: 0
          }
        ]
      }
    });
    assert.equal(ext.status, 201, JSON.stringify(ext.json));
    assert.equal(ext.json.financials.guestDue, 2600);
    const over = await api('/api/payments', {
      method: 'POST', token: admin,
      body: { bookingId: ext.json.bookingId, guestId: 1, containerId, paymentMethod: 'CASH', amount: 2601 }
    });
    assert.equal(over.status, 409, JSON.stringify(over.json));
    assert.equal(over.json.error, 'CHANNEL_COLLECTED_DOUBLE_COLLECT');
    const ok = await api('/api/payments', {
      method: 'POST', token: admin,
      body: { bookingId: ext.json.bookingId, guestId: 1, containerId, paymentMethod: 'CASH', amount: 2600 }
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    // Pending extension payment already covers the due — no second bite.
    const again = await api('/api/payments', {
      method: 'POST', token: admin,
      body: { bookingId: ext.json.bookingId, guestId: 1, containerId, paymentMethod: 'CASH', amount: 1 }
    });
    assert.equal(again.status, 409, JSON.stringify(again.json));
  } finally {
    await close();
  }
});

test('2 early check-in: before arrival date blocked, manager override needs reason + audit, same-day allowed', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const manager = await loginAs(api, 'manager');
    const reception = await loginAs(api, 'reception');
    const today = cairoTodayISO();
    const future = await api('/api/reservations/bookings', {
      method: 'POST', token: admin,
      body: {
        primaryGuestId: 1, currency: 'EGP',
        stays: [{ roomId: roomId('102'), checkInDate: addDays(today, 3), checkOutDate: addDays(today, 5), adults: 1 }]
      }
    });
    assert.equal(future.status, 201, JSON.stringify(future.json));
    const stayId = Number(future.json.stays[0].id);

    const recTry = await api(`/api/reservations/stays/${stayId}/check-in`, {
      method: 'POST', token: reception, body: { earlyOverrideReason: 'وصل بدري' }
    });
    assert.equal(recTry.status, 409, JSON.stringify(recTry.json));
    assert.equal(recTry.json.error, 'CHECKIN_BEFORE_ARRIVAL');
    assert.match(String(recTry.json.message), ARABIC);

    const mgrNoReason = await api(`/api/reservations/stays/${stayId}/check-in`, {
      method: 'POST', token: manager, body: {}
    });
    assert.equal(mgrNoReason.status, 409, JSON.stringify(mgrNoReason.json));
    assert.equal(mgrNoReason.json.error, 'CHECKIN_EARLY_REASON_REQUIRED');

    const mgrOk = await api(`/api/reservations/stays/${stayId}/check-in`, {
      method: 'POST', token: manager, body: { earlyOverrideReason: 'وصل قبل ميعاده والغرفة فاضية' }
    });
    assert.equal(mgrOk.status, 200, JSON.stringify(mgrOk.json));
    const audit = q("SELECT COUNT(*) AS c FROM audit_logs WHERE action = 'CHECKIN_EARLY_OVERRIDE' AND entity_id = ?", String(stayId));
    assert.equal(Number(audit.c), 1);

    // Same-day arrival: normal check-in, no override needed.
    const sameDay = await api('/api/reservations/bookings', {
      method: 'POST', token: admin,
      body: {
        primaryGuestId: 1, currency: 'EGP',
        stays: [{ roomId: roomId('203'), checkInDate: today, checkOutDate: addDays(today, 2), adults: 1 }]
      }
    });
    assert.equal(sameDay.status, 201, JSON.stringify(sameDay.json));
    const ci = await api(`/api/reservations/stays/${sameDay.json.stays[0].id}/check-in`, {
      method: 'POST', token: reception, body: {}
    });
    assert.equal(ci.status, 200, JSON.stringify(ci.json));
  } finally {
    await close();
  }
});

test('3 room swap: only two checked-in stays', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const today = cairoTodayISO();
    const mk = async (room: string, ci: string, co: string) => {
      const r = await api('/api/reservations/bookings', {
        method: 'POST', token: admin,
        body: { primaryGuestId: 1, currency: 'EGP', stays: [{ roomId: roomId(room), checkInDate: ci, checkOutDate: co, adults: 1 }] }
      });
      assert.equal(r.status, 201, JSON.stringify(r.json));
      return Number(r.json.stays[0].id);
    };
    const a = await mk('102', today, addDays(today, 2));
    const b = await mk('104', today, addDays(today, 2));
    const future = await mk('203', addDays(today, 4), addDays(today, 6));
    for (const id of [a, b]) {
      const ci = await api(`/api/reservations/stays/${id}/check-in`, { method: 'POST', token: admin, body: {} });
      assert.equal(ci.status, 200, JSON.stringify(ci.json));
    }
    const bad = await api('/api/reservations/stays/swap', {
      method: 'POST', token: admin, body: { stayIdA: a, stayIdB: future }
    });
    assert.equal(bad.status, 409, JSON.stringify(bad.json));
    assert.equal(bad.json.error, 'SWAP_REQUIRES_ACTIVE_STAYS');
    assert.match(String(bad.json.message), ARABIC);

    const ok = await api('/api/reservations/stays/swap', {
      method: 'POST', token: admin, body: { stayIdA: a, stayIdB: b, reason: 'اختبار تبديل' }
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(Number(q('SELECT room_id FROM stays WHERE id = ?', a).room_id), roomId('104'));
    assert.equal(Number(q('SELECT room_id FROM stays WHERE id = ?', b).room_id), roomId('102'));
    // room_type_id follows the room (102 STD, 104 DLX).
    const typeA = q('SELECT rt.code AS code FROM stays s JOIN room_types rt ON rt.id = s.room_type_id WHERE s.id = ?', a);
    assert.equal(typeA.code, 'DLX');
  } finally {
    await close();
  }
});

test('4 legacy POST /api/hr/payroll is 410 Arabic and writes nothing', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const before = Number(q('SELECT COUNT(*) AS c FROM payroll_entries').c);
    const emp = q('SELECT id FROM employees LIMIT 1');
    const res = await api('/api/hr/payroll', {
      method: 'POST', token: admin,
      body: { employeeId: emp?.id ?? 1, periodMonth: '2026-12', bonuses: 0, advances: 0, deductions: 0 }
    });
    assert.equal(res.status, 410, JSON.stringify(res.json));
    assert.equal(res.json.error, 'LEGACY_PAYROLL_DISABLED');
    assert.match(String(res.json.message), ARABIC);
    assert.equal(Number(q('SELECT COUNT(*) AS c FROM payroll_entries').c), before);
  } finally {
    await close();
  }
});

test('5 expense limits: absent and 0 mean no limit, a set limit still bites', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const reception = await loginAs(api, 'reception');
    const cat = q("SELECT id, section FROM expense_categories WHERE section = 'OPERATIONS' LIMIT 1");
    assert.ok(cat, 'no OPERATIONS category in seed');
    const today = cairoTodayISO();
    const body = (amount: number) => ({
      section: cat.section, categoryId: cat.id, amount, containerId: cashContainerId(),
      payee: 'مورد اختبار', date: today, noReceiptReason: 'لا يوجد إيصال ورقي من البائع'
    });
    // Absent settings: 5,000 > old hidden cap 500 / threshold 1,000.
    const absent = await api('/api/expenses', { method: 'POST', token: reception, body: body(5000) });
    assert.equal(absent.status, 201, JSON.stringify(absent.json));
    // Explicit 0: still no limit.
    for (const key of ['expense_receptionist_cap', 'expense_receipt_threshold']) {
      getDb().prepare(
        `INSERT INTO hotel_settings (property_id, setting_key, setting_value) VALUES (1, ?, '0')
         ON CONFLICT(property_id, setting_key) DO UPDATE SET setting_value = '0'`
      ).run(key);
    }
    const zero = await api('/api/expenses', { method: 'POST', token: reception, body: body(6000) });
    assert.equal(zero.status, 201, JSON.stringify(zero.json));
    // A real limit set by management still applies.
    getDb().prepare(
      "UPDATE hotel_settings SET setting_value = '100' WHERE property_id = 1 AND setting_key = 'expense_receptionist_cap'"
    ).run();
    const capped = await api('/api/expenses', { method: 'POST', token: reception, body: body(200) });
    assert.equal(capped.status, 409, JSON.stringify(capped.json));
    assert.equal(capped.json.error, 'EXPENSE_CAP_EXCEEDED');
  } finally {
    await close();
  }
});

test('6 guest manual create: trimmed name, normalized ID stored, Egyptian ID validated when national', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');

    const spaces = await api('/api/guests', {
      method: 'POST', token: admin, body: { fullNameAr: '   ', fullName: '  ' }
    });
    assert.equal(spaces.status, 400, JSON.stringify(spaces.json));
    assert.match(String(spaces.json.message), ARABIC);

    // Eastern digits + spaces, valid structure (2000-01-01, Cairo).
    const ok = await api('/api/guests', {
      method: 'POST', token: admin,
      body: { fullNameAr: '  نزيل   اختبار  ', documentType: 'NATIONAL_ID', idNumber: '٣٠٠٠ ١٠١٠ ١١٢٣ ٤٥' }
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    const stored = q('SELECT full_name_ar, id_number FROM guests WHERE id = ?', ok.json.guest.id);
    assert.equal(stored.id_number, '30001010112345');
    assert.equal(stored.full_name_ar, 'نزيل اختبار');

    const badId = await api('/api/guests', {
      method: 'POST', token: admin,
      body: { fullNameAr: 'نزيل آخر', documentType: 'NATIONAL_ID', idNumber: '12345' }
    });
    assert.equal(badId.status, 400, JSON.stringify(badId.json));
    assert.equal(badId.json.error, 'INVALID_NATIONAL_ID');
    assert.match(String(badId.json.message), ARABIC);

    // Impossible birth date inside a 14-digit number is also refused.
    const badDate = await api('/api/guests', {
      method: 'POST', token: admin,
      body: { fullNameAr: 'نزيل ثالث', documentType: 'NATIONAL_ID', idNumber: '30013210112345' }
    });
    assert.equal(badDate.status, 400, JSON.stringify(badDate.json));

    // Passport numbers are not Egyptian IDs: short alphanumeric is fine,
    // still stored normalized (spaces stripped).
    const passport = await api('/api/guests', {
      method: 'POST', token: admin,
      body: { fullName: 'Test Guest', documentType: 'PASSPORT', idNumber: 'A12 345' }
    });
    assert.equal(passport.status, 201, JSON.stringify(passport.json));
    assert.equal(q('SELECT id_number FROM guests WHERE id = ?', passport.json.guest.id).id_number, 'A12345');
  } finally {
    await close();
  }
});

test('7 unknown guest 404, adults >= 1, capacity guard with extra-bed cover', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const admin = await loginAs(api, 'admin');
    const stay = (extra: Record<string, unknown>) => ({
      roomId: roomId('102'), checkInDate: '2027-05-10', checkOutDate: '2027-05-12', ...extra
    });

    const unknown = await api('/api/reservations/bookings', {
      method: 'POST', token: admin,
      body: { primaryGuestId: 999999, currency: 'EGP', stays: [stay({ adults: 1 })] }
    });
    assert.equal(unknown.status, 404, JSON.stringify(unknown.json));
    assert.equal(unknown.json.error, 'GUEST_NOT_FOUND');
    assert.match(String(unknown.json.message), ARABIC);

    const zeroAdults = await api('/api/reservations/bookings', {
      method: 'POST', token: admin,
      body: { primaryGuestId: 1, currency: 'EGP', stays: [stay({ adults: 0 })] }
    });
    assert.equal(zeroAdults.status, 400, JSON.stringify(zeroAdults.json));
    assert.equal(zeroAdults.json.error, 'INVALID_ADULTS');

    // Room 102 capacity = 2 adults + 1 child = 3; 4 adults refused.
    const overCap = await api('/api/reservations/bookings', {
      method: 'POST', token: admin,
      body: { primaryGuestId: 1, currency: 'EGP', stays: [stay({ adults: 4 })] }
    });
    assert.equal(overCap.status, 409, JSON.stringify(overCap.json));
    assert.equal(overCap.json.error, 'ROOM_CAPACITY_EXCEEDED');
    assert.match(String(overCap.json.message), ARABIC);

    // Extra bed covers the 4th guest once priced in settings.
    getDb().prepare(
      `INSERT INTO hotel_settings (property_id, setting_key, setting_value) VALUES (1, 'extra_bed_price', '100')
       ON CONFLICT(property_id, setting_key) DO UPDATE SET setting_value = '100'`
    ).run();
    const withBed = await api('/api/reservations/bookings', {
      method: 'POST', token: admin,
      body: { primaryGuestId: 1, currency: 'EGP', stays: [stay({ adults: 4, extraBeds: 1 })] }
    });
    assert.equal(withBed.status, 201, JSON.stringify(withBed.json));
  } finally {
    await close();
  }
});
