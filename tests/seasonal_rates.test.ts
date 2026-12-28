import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import {
  pickSeasonalWinner,
  priceSeasonalNights,
  validateSeasonalInput,
  SeasonalError,
  type SeasonalRule
} from '../server/services/seasonalRateService.ts';

/**
 * Seasonal rates & offers (migration 073). Seed rates: STD 1800
 * (room 102), DLX 2600 (room 104), SUITE 4800.
 * Money anchors: +20% on 1800 = 2160; crossing stay
 * 2027-12-30 -> 2028-01-02 with peak ending 2027-12-31 prices
 * 2160 + 2160 + 1800 = 6120 (avg 2040, adjustment +720).
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-seasonal-${Date.now()}-${bootN}.db`);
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
        try { fs.unlinkSync(dbPath + suffix); } catch { /* ignore */ }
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

function roomIdByNumber(roomNumber: string): number {
  const row = getDb().prepare('SELECT id FROM rooms WHERE room_number = ?').get(roomNumber) as { id: number };
  return Number(row.id);
}
function roomTypeIdByCode(code: string): number {
  const row = getDb().prepare('SELECT id FROM room_types WHERE code = ?').get(code) as { id: number };
  return Number(row.id);
}

async function createRule(api: Api, token: string, body: Record<string, unknown>) {
  return api('/api/settings/seasonal-rates', { method: 'POST', token, body });
}

async function calculate(api: Api, token: string, roomNumber: string, checkIn: string, checkOut: string, extra: Record<string, unknown> = {}) {
  const res = await api('/api/reservations/calculate', {
    method: 'POST',
    token,
    body: { roomId: roomIdByNumber(roomNumber), checkInDate: checkIn, checkOutDate: checkOut, currency: 'EGP', ...extra }
  });
  assert.equal(res.status, 200, `calculate failed: ${JSON.stringify(res.json)}`);
  return res.json;
}

async function createBooking(api: Api, token: string, roomNumber: string, checkIn: string, checkOut: string) {
  const res = await api('/api/reservations/bookings', {
    method: 'POST',
    token,
    body: {
      primaryGuestId: 1,
      currency: 'EGP',
      stays: [{ roomId: roomIdByNumber(roomNumber), checkInDate: checkIn, checkOutDate: checkOut, adults: 2 }]
    }
  });
  assert.equal(res.status, 201, `Create booking failed: ${JSON.stringify(res.json)}`);
  return res.json;
}

// ===== pure guards & conflict rule =====

test('guards: 0, -100%, beyond, reversed and impossible dates are refused', () => {
  const base = { nameAr: 'موسم', startDate: '2027-12-24', endDate: '2027-12-31', adjustmentType: 'PERCENT' };
  const codeOf = (input: Record<string, unknown>) => {
    try {
      validateSeasonalInput(input);
      return 'OK';
    } catch (e) {
      return (e as SeasonalError).code;
    }
  };
  assert.equal(codeOf({ ...base, adjustmentValue: 0 }), 'SEASONAL_VALUE_ZERO');
  assert.equal(codeOf({ ...base, adjustmentType: 'FIXED', adjustmentValue: 0 }), 'SEASONAL_VALUE_ZERO');
  assert.equal(codeOf({ ...base, adjustmentValue: -100 }), 'SEASONAL_DISCOUNT_100');
  assert.equal(codeOf({ ...base, adjustmentValue: -150 }), 'SEASONAL_DISCOUNT_100');
  assert.equal(codeOf({ ...base, adjustmentValue: 501 }), 'SEASONAL_PERCENT_TOO_HIGH');
  assert.equal(codeOf({ ...base, adjustmentValue: -99.99 }), 'OK');
  assert.equal(codeOf({ ...base, adjustmentValue: 500 }), 'OK');
  assert.equal(codeOf({ ...base, startDate: '2027-12-31', endDate: '2027-12-24', adjustmentValue: 20 }), 'SEASONAL_DATES_INVALID');
  assert.equal(codeOf({ ...base, startDate: '2027-02-30', adjustmentValue: 20 }), 'SEASONAL_DATES_INVALID');
  assert.equal(codeOf({ ...base, nameAr: '  ', adjustmentValue: 20 }), 'SEASONAL_NAME_REQUIRED');
});

function rule(partial: Partial<SeasonalRule>): SeasonalRule {
  return {
    id: 1, property_id: 1, name_ar: 'قاعدة', name_en: 'Rule',
    start_date: '2027-12-01', end_date: '2027-12-31',
    adjustment_type: 'PERCENT', adjustment_value: 20,
    room_type_id: null, priority: 0, is_active: true,
    ...partial
  };
}

test('conflict: specific beats all-types even at lower priority; then priority, narrower, newest', () => {
  const allHigh = rule({ id: 1, name_ar: 'الكل', priority: 10, adjustment_value: 20 });
  const stdLow = rule({ id: 2, name_ar: 'قياسية', priority: 0, adjustment_value: -10, room_type_id: 7 });
  assert.equal(pickSeasonalWinner([allHigh, stdLow], '2027-12-15', 7)?.id, 2);
  assert.equal(pickSeasonalWinner([allHigh, stdLow], '2027-12-15', 8)?.id, 1);

  const low = rule({ id: 3, priority: 1 });
  const high = rule({ id: 4, priority: 5 });
  assert.equal(pickSeasonalWinner([low, high], '2027-12-15', 7)?.id, 4);

  const wide = rule({ id: 5, start_date: '2027-12-01', end_date: '2027-12-31' });
  const narrow = rule({ id: 6, start_date: '2027-12-24', end_date: '2027-12-26' });
  assert.equal(pickSeasonalWinner([wide, narrow], '2027-12-25', 7)?.id, 6);
  assert.equal(pickSeasonalWinner([wide, narrow], '2027-12-20', 7)?.id, 5);

  const older = rule({ id: 7 });
  const newer = rule({ id: 8 });
  assert.equal(pickSeasonalWinner([older, newer], '2027-12-15', 7)?.id, 8);

  const off = rule({ id: 9, is_active: false, priority: 99 });
  assert.equal(pickSeasonalWinner([off], '2027-12-15', 7), null);
});

test('pure pricing: boundary nights, fixed clamp floor, FX conversion of fixed', () => {
  const peak = rule({ id: 1, start_date: '2027-12-24', end_date: '2027-12-31', adjustment_value: 20 });
  const p = priceSeasonalNights({
    baseNightlyBaseCurrency: 1800, checkInDate: '2027-12-30', checkOutDate: '2028-01-02',
    roomTypeId: 7, rules: [peak]
  });
  assert.deepEqual(p.nights.map((n) => n.rate), [2160, 2160, 1800]);
  assert.equal(p.subtotal, 6120);
  assert.equal(p.baseSubtotal, 5400);
  assert.equal(p.adjustmentTotal, 720);

  // Fixed discount bigger than a since-lowered base floors at 0, flagged.
  const bigCut = rule({ id: 2, adjustment_type: 'FIXED', adjustment_value: -2000 });
  const clamped = priceSeasonalNights({
    baseNightlyBaseCurrency: 1800, checkInDate: '2027-12-10', checkOutDate: '2027-12-11',
    roomTypeId: 7, rules: [bigCut]
  });
  assert.equal(clamped.nights[0].rate, 0);
  assert.equal(clamped.nights[0].clamped, true);

  // FIXED +300 EGP at fx 0.02 => +6 in booking currency on 36 base.
  const fixed = rule({ id: 3, adjustment_type: 'FIXED', adjustment_value: 300 });
  const fx = priceSeasonalNights({
    baseNightlyBaseCurrency: 1800, checkInDate: '2027-12-10', checkOutDate: '2027-12-11',
    roomTypeId: 7, rules: [fixed], currencyRate: 0.02
  });
  assert.equal(fx.nights[0].baseRate, 36);
  assert.equal(fx.nights[0].rate, 42);
});

// ===== API + booking flow =====

test('CRUD permission, overlap warning, crossing-boundary booking freezes breakdown', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const reception = await loginAs(api, 'reception');

    const denied = await createRule(api, reception, {
      nameAr: 'ذروة', startDate: '2027-12-24', endDate: '2027-12-31',
      adjustmentType: 'PERCENT', adjustmentValue: 20
    });
    assert.equal(denied.status, 403, JSON.stringify(denied.json));

    const peak = await createRule(api, manager, {
      nameAr: 'موسم الذروة', startDate: '2027-12-24', endDate: '2027-12-31',
      adjustmentType: 'PERCENT', adjustmentValue: 20
    });
    assert.equal(peak.status, 201, JSON.stringify(peak.json));
    assert.deepEqual(peak.json.warnings, []);

    // Overlapping rule: allowed, but warned by name.
    const overlap = await createRule(api, manager, {
      nameAr: 'عرض متداخل', startDate: '2027-12-28', endDate: '2028-01-05',
      adjustmentType: 'PERCENT', adjustmentValue: -10, priority: -1
    });
    assert.equal(overlap.status, 201, JSON.stringify(overlap.json));
    assert.equal(overlap.json.warnings.length, 1);
    assert.match(overlap.json.warnings[0].messageAr, /موسم الذروة/);
    // Remove it again so the money below is peak-only.
    const del = await api(`/api/settings/seasonal-rates/${overlap.json.rule.id}`, { method: 'DELETE', token: manager });
    assert.equal(del.status, 200);

    // Wizard quote crossing the boundary: 2160 + 2160 + 1800 = 6120.
    const quote = await calculate(api, reception, '102', '2027-12-30', '2028-01-02');
    assert.equal(quote.subtotalRoom, 6120);
    assert.equal(quote.nightlyRate, 2040);
    assert.equal(quote.seasonal.applied, true);
    assert.equal(quote.seasonal.adjustmentTotal, 720);
    assert.deepEqual(quote.seasonal.nights.map((n: any) => n.rate), [2160, 2160, 1800]);
    assert.equal(quote.seasonal.nights[2].ruleId, null);

    // Booking freezes the same numbers + the per-night audit trail.
    const booking = await createBooking(api, reception, '102', '2027-12-30', '2028-01-02');
    const detail = await api(`/api/reservations/bookings/${booking.bookingId}`, { token: manager });
    assert.equal(detail.status, 200);
    const stay = detail.json.stays[0];
    assert.equal(Number(stay.subtotal_room), 6120);
    assert.equal(Number(stay.nightly_rate), 2040);
    assert.equal(Number(stay.total_room_amount), 6120);
    assert.equal(Number(stay.seasonal_adjustment_amount), 720);
    const frozen = JSON.parse(stay.seasonal_breakdown_json);
    assert.deepEqual(frozen.nights.map((n: any) => n.rate), [2160, 2160, 1800]);
    assert.equal(frozen.appliedRules[0].nameAr, 'موسم الذروة');

    // Editing then deleting the rule never reprices the existing booking.
    const patch = await api(`/api/settings/seasonal-rates/${peak.json.rule.id}`, {
      method: 'PATCH', token: manager, body: { adjustmentValue: 50 }
    });
    assert.equal(patch.status, 200, JSON.stringify(patch.json));
    const afterEdit = await api(`/api/reservations/bookings/${booking.bookingId}`, { token: manager });
    assert.equal(Number(afterEdit.json.stays[0].subtotal_room), 6120);
    await api(`/api/settings/seasonal-rates/${peak.json.rule.id}`, { method: 'DELETE', token: manager });
    const afterDelete = await api(`/api/reservations/bookings/${booking.bookingId}`, { token: manager });
    assert.equal(Number(afterDelete.json.stays[0].subtotal_room), 6120);
    assert.equal(Number(afterDelete.json.stays[0].seasonal_adjustment_amount), 720);
  } finally {
    await close();
  }
});

test('specific-type offer beats all-types peak; fixed guards; override bypass; inactive off', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    const stdId = roomTypeIdByCode('STD');

    // All-types +20% at priority 10 vs STD-only -10% at priority 0.
    await createRule(api, manager, {
      nameAr: 'ذروة الكل', startDate: '2027-06-01', endDate: '2027-06-30',
      adjustmentType: 'PERCENT', adjustmentValue: 20, priority: 10
    });
    const specific = await createRule(api, manager, {
      nameAr: 'عرض القياسية', startDate: '2027-06-01', endDate: '2027-06-30',
      adjustmentType: 'PERCENT', adjustmentValue: -10, priority: 0, roomTypeId: stdId
    });
    assert.equal(specific.status, 201, JSON.stringify(specific.json));
    assert.equal(specific.json.warnings.length, 1, 'specific vs all-types overlap must warn');

    const stdQuote = await calculate(api, manager, '102', '2027-06-10', '2027-06-12');
    assert.equal(stdQuote.nightlyRate, 1620); // 1800 - 10%
    assert.equal(stdQuote.subtotalRoom, 3240);
    const dlxQuote = await calculate(api, manager, '104', '2027-06-10', '2027-06-12');
    assert.equal(dlxQuote.nightlyRate, 3120); // 2600 + 20%
    assert.equal(dlxQuote.subtotalRoom, 6240);

    // Explicit typed price is deliberate: seasonal does not stack on it.
    const override = await calculate(api, manager, '102', '2027-06-10', '2027-06-12', { nightlyRateOverride: 1500 });
    assert.equal(override.subtotalRoom, 3000);
    assert.equal(override.seasonal.applied, false);
    assert.equal(override.seasonal.reason, 'OVERRIDE');

    // Fixed discount guard: -2000 for all types would zero the STD 1800.
    const tooBig = await createRule(api, manager, {
      nameAr: 'خصم ضخم', startDate: '2027-07-01', endDate: '2027-07-31',
      adjustmentType: 'FIXED', adjustmentValue: -2000
    });
    assert.equal(tooBig.status, 400, JSON.stringify(tooBig.json));
    assert.equal(tooBig.json.error, 'SEASONAL_FIXED_DISCOUNT_TOO_BIG');
    // Same -2000 scoped to SUITE (4800) is fine: 4800 -> 2800.
    const suiteCut = await createRule(api, manager, {
      nameAr: 'عرض الجناح', startDate: '2027-07-01', endDate: '2027-07-31',
      adjustmentType: 'FIXED', adjustmentValue: -2000, roomTypeId: roomTypeIdByCode('SUITE')
    });
    assert.equal(suiteCut.status, 201, JSON.stringify(suiteCut.json));

    // 0% and -100% through the API.
    for (const [value, code] of [[0, 'SEASONAL_VALUE_ZERO'], [-100, 'SEASONAL_DISCOUNT_100']] as const) {
      const res = await createRule(api, manager, {
        nameAr: 'مرفوض', startDate: '2027-08-01', endDate: '2027-08-31',
        adjustmentType: 'PERCENT', adjustmentValue: value
      });
      assert.equal(res.status, 400, JSON.stringify(res.json));
      assert.equal(res.json.error, code);
    }

    // Deactivating the STD offer falls back to the all-types peak.
    const off = await api(`/api/settings/seasonal-rates/${specific.json.rule.id}`, {
      method: 'PATCH', token: manager, body: { isActive: false }
    });
    assert.equal(off.status, 200, JSON.stringify(off.json));
    const fallback = await calculate(api, manager, '102', '2027-06-10', '2027-06-12');
    assert.equal(fallback.nightlyRate, 2160);
    assert.equal(fallback.subtotalRoom, 4320);
  } finally {
    await close();
  }
});

test('single-night season: inclusive ends, checkout day not charged', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const manager = await loginAs(api, 'manager');
    await createRule(api, manager, {
      nameAr: 'ليلة واحدة', startDate: '2027-06-15', endDate: '2027-06-15',
      adjustmentType: 'FIXED', adjustmentValue: 300
    });
    // Nights 14 (standard 1800) + 15 (2100) = 3900, avg 1950.
    const crossing = await calculate(api, manager, '102', '2027-06-14', '2027-06-16');
    assert.deepEqual(crossing.seasonal.nights.map((n: any) => n.rate), [1800, 2100]);
    assert.equal(crossing.subtotalRoom, 3900);
    assert.equal(crossing.nightlyRate, 1950);
    // Checkout ON the season day: that night is not slept, not charged.
    const before = await calculate(api, manager, '102', '2027-06-13', '2027-06-15');
    assert.equal(before.subtotalRoom, 3600);
    assert.equal(before.seasonal.applied, false);
    // Starting on the season day charges it.
    const onDay = await calculate(api, manager, '102', '2027-06-15', '2027-06-16');
    assert.equal(onDay.subtotalRoom, 2100);
  } finally {
    await close();
  }
});
