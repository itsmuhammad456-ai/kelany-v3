// Booking-wizard Batch B tests (Muhammad, 2026-12-19): draft
// auto-save, quick-nights, booking status, extra-bed preview math,
// companion pagination. All figures/names are synthetic test data.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BOOKING_WIZARD_DRAFT_KEY,
  clearBookingWizardDraft,
  draftHasContent,
  loadBookingWizardDraft,
  parseBookingWizardDraft,
  saveBookingWizardDraft,
  type BookingWizardDraft,
  type DraftStorage,
} from '../src/lib/bookingWizardDraft.ts';
import {
  activeQuickNights,
  capacityWithExtraBeds,
  clampExtraBeds,
  extraBedTotalFor,
  normalizeBookingStatus,
  paginateList,
  quickNightsCheckout,
} from '../src/lib/bookingWizardFlow.ts';

function memoryStorage(): DraftStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, v); },
    removeItem: (k) => { map.delete(k); },
  };
}

function sampleDraft(overrides: Partial<BookingWizardDraft> = {}): BookingWizardDraft {
  return {
    version: 1,
    savedAt: 1_000_000,
    step: 2,
    checkIn: '2026-12-20',
    checkOut: '2026-12-23',
    guestCount: 3,
    stays: [{
      roomId: 7, roomNumber: '101', roomTypeName: 'غرفة ثلاثية (بيانات اختبار)',
      checkInDate: '2026-12-20', checkOutDate: '2026-12-23',
      adults: 3, children: 0, guestIds: [42], extraBeds: 1,
    }],
    suiteChoice: null,
    suiteId: null,
    suiteMode: 'NONE',
    primaryGuestId: 41,
    primaryGuest: { id: 41, name: 'نزيل اختبار', phone: '01000000000' },
    companionGuests: [{ id: 42, name: 'مرافق اختبار', phone: '01111111111' }],
    ratePlanId: null,
    halfDayMode: 'NONE',
    bookingSourceId: null,
    corpId: null,
    groupId: null,
    currency: 'EGP',
    discountType: 'NONE',
    discountValue: 0,
    applyTax: false,
    collectionMode: 'CHANNEL_COLLECTED',
    externalCode: '',
    notes: '',
    reminderIntervalDays: 1,
    payLater: false,
    payLaterNote: '',
    bookingStatus: 'TENTATIVE',
    rateReason: '',
    ...overrides,
  };
}

test('draft save/restore round-trips the wizard state', () => {
  const storage = memoryStorage();
  const draft = sampleDraft();
  saveBookingWizardDraft(storage, draft);
  const loaded = loadBookingWizardDraft(storage, draft.savedAt + 60_000);
  // JSON round-trip drops undefined override keys on both sides.
  assert.deepEqual(JSON.parse(JSON.stringify(loaded)), JSON.parse(JSON.stringify(draft)));
});

test('draft clear removes it; nothing is offered afterwards', () => {
  const storage = memoryStorage();
  saveBookingWizardDraft(storage, sampleDraft());
  clearBookingWizardDraft(storage);
  assert.equal(storage.map.has(BOOKING_WIZARD_DRAFT_KEY), false);
  assert.equal(loadBookingWizardDraft(storage, 1_000_000), null);
});

test('stale drafts (>24h) are ignored and removed', () => {
  const storage = memoryStorage();
  const draft = sampleDraft();
  saveBookingWizardDraft(storage, draft);
  const after25h = draft.savedAt + 25 * 60 * 60 * 1000;
  assert.equal(loadBookingWizardDraft(storage, after25h), null);
  assert.equal(storage.map.has(BOOKING_WIZARD_DRAFT_KEY), false);
  // Exactly at the boundary it still resumes.
  saveBookingWizardDraft(storage, draft);
  assert.ok(loadBookingWizardDraft(storage, draft.savedAt + 24 * 60 * 60 * 1000));
});

test('corrupt / wrong-version / empty drafts never resume', () => {
  const storage = memoryStorage();
  storage.setItem(BOOKING_WIZARD_DRAFT_KEY, '{not json');
  assert.equal(loadBookingWizardDraft(storage, 1_000_000), null);
  storage.setItem(BOOKING_WIZARD_DRAFT_KEY, JSON.stringify({ ...sampleDraft(), version: 2 }));
  assert.equal(loadBookingWizardDraft(storage, 1_000_000), null);
  // Untouched wizard (no rooms/guest/notes) is not worth offering.
  const empty = sampleDraft({ stays: [], primaryGuestId: null, primaryGuest: null, companionGuests: [] });
  assert.equal(draftHasContent(empty), false);
  saveBookingWizardDraft(storage, empty);
  assert.equal(loadBookingWizardDraft(storage, empty.savedAt + 1000), null);
});

test('draft parsing sanitises stays and never carries ID numbers', () => {
  const raw = JSON.stringify({
    ...sampleDraft(),
    stays: [
      { roomId: 7, roomNumber: '101', roomTypeName: 'x', checkInDate: '2026-12-20', checkOutDate: '2026-12-23', adults: 99, children: -2, guestIds: [42, 'bad', -1], extraBeds: 99, id_number: 'SHOULD-NOT-SURVIVE' },
      { roomId: 'bad', checkInDate: '2026-12-20', checkOutDate: '2026-12-23' },
    ],
  });
  const parsed = parseBookingWizardDraft(raw, 1_000_000);
  assert.ok(parsed);
  assert.equal(parsed.stays.length, 1);
  assert.equal(parsed.stays[0].adults, 20);
  assert.equal(parsed.stays[0].children, 0);
  assert.deepEqual(parsed.stays[0].guestIds, [42]);
  assert.equal(parsed.stays[0].extraBeds, 10);
  assert.equal(JSON.stringify(parsed).includes('SHOULD-NOT-SURVIVE'), false);
});

test('quick nights set checkout = checkin + N, timezone-safe', () => {
  assert.equal(quickNightsCheckout('2026-12-20', 1), '2026-12-21');
  assert.equal(quickNightsCheckout('2026-12-20', 2), '2026-12-22');
  assert.equal(quickNightsCheckout('2026-12-20', 3), '2026-12-23');
  assert.equal(quickNightsCheckout('2026-12-20', 7), '2026-12-27');
  assert.equal(quickNightsCheckout('2026-12-31', 1), '2027-01-01');
  assert.equal(quickNightsCheckout('2026-02-28', 7), '2026-03-07');
  assert.equal(activeQuickNights('2026-12-20', '2026-12-21'), 1);
  assert.equal(activeQuickNights('2026-12-20', '2026-12-27'), 7);
  assert.equal(activeQuickNights('2026-12-20', '2026-12-25'), null);
});

test('booking status payload: tentative only on explicit choice', () => {
  assert.equal(normalizeBookingStatus('TENTATIVE'), 'TENTATIVE');
  assert.equal(normalizeBookingStatus('CONFIRMED'), 'CONFIRMED');
  assert.equal(normalizeBookingStatus(undefined), 'CONFIRMED');
  assert.equal(normalizeBookingStatus('anything-else'), 'CONFIRMED');
  // The create payload the wizard sends carries the chosen status.
  const payload = { status: normalizeBookingStatus(sampleDraft().bookingStatus) };
  assert.equal(payload.status, 'TENTATIVE');
});

test('extra-bed preview total matches beds x price x nights', () => {
  assert.equal(extraBedTotalFor(1, 300, 3), 900);
  assert.equal(extraBedTotalFor(2, 250.5, 2), 1002);
  assert.equal(extraBedTotalFor(0, 300, 3), 0);
  assert.equal(extraBedTotalFor(1, 0, 3), 0); // price 0 = off, hidden
  assert.equal(clampExtraBeds(-1), 0);
  assert.equal(clampExtraBeds(2.9), 2);
  assert.equal(clampExtraBeds(99), 10);
  // Capacity: +1 per bed closes the shortfall.
  assert.equal(capacityWithExtraBeds(2, 1), 3);
  assert.equal(capacityWithExtraBeds(2, 0), 2);
});

test('companion pagination pages instead of a first-12 cut-off', () => {
  const items = Array.from({ length: 20 }, (_, i) => i + 1);
  const p1 = paginateList(items, 1, 8);
  assert.deepEqual(p1.pageItems, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(p1.pages, 3);
  const p3 = paginateList(items, 3, 8);
  assert.deepEqual(p3.pageItems, [17, 18, 19, 20]);
  // Out-of-range page clamps (shrinking search results).
  assert.equal(paginateList(items, 99, 8).page, 3);
  assert.equal(paginateList([], 5, 8).pages, 1);
});

// Endpoint: the wizard preview quote (POST /reservations/calculate)
// must carry the extra-bed line at the same price the create path
// snapshots, and report disabled (not fail) when the price is 0.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb } from '../server/db/database.ts';
import { setupWebSocket } from '../server/ws.ts';

test('calculate quote includes extra-bed line matching the created booking', async () => {
  const dbPath = path.resolve(`./data/kelany-wizard-b-${Date.now()}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const api = async (urlPath: string, options: { method?: string; token?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = {};
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: string | undefined;
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : {} };
  };
  try {
    const login = await api('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'Kelany@2026' } });
    assert.equal(login.status, 200, JSON.stringify(login.json));
    const admin = String(login.json.token);
    const room = await getDb().prepare('SELECT id FROM rooms WHERE room_number = ?').get('102');
    const roomId = Number(room.id);
    const quoteBody = {
      roomId, checkInDate: '2027-04-10', checkOutDate: '2027-04-13',
      taxExempt: true, currency: 'EGP', extraBeds: 1,
    };

    // Price 0 (seed default): quote reports disabled, amount 0, no 400.
    const disabled = await api('/api/reservations/calculate', { method: 'POST', token: admin, body: quoteBody });
    assert.equal(disabled.status, 200, JSON.stringify(disabled.json));
    assert.equal(disabled.json.extraBedDisabled, true);
    assert.equal(disabled.json.extraBedAmount, 0);

    await api('/api/settings', { method: 'PUT', token: admin, body: { settings: { extra_bed_price: '200' } } });
    const quote = await api('/api/reservations/calculate', { method: 'POST', token: admin, body: quoteBody });
    assert.equal(quote.status, 200, JSON.stringify(quote.json));
    assert.equal(quote.json.extraBedPrice, 200);
    assert.equal(quote.json.extraBedAmount, 600); // 1 bed x 200 x 3 nights
    assert.equal(quote.json.extraBedDisabled, false);

    // Create with the same inputs: folio extra-bed line == quote.
    const created = await api('/api/reservations/bookings', {
      method: 'POST', token: admin,
      body: {
        primaryGuestId: 1, currency: 'EGP', status: 'TENTATIVE',
        stays: [{ roomId, checkInDate: '2027-04-10', checkOutDate: '2027-04-13', adults: 2, extraBeds: 1 }],
      },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.equal(created.json.status, 'TENTATIVE');
    assert.equal(created.json.financials.extraBedTotal, quote.json.extraBedAmount);

    // One-tap convert endpoint the success screen calls.
    const converted = await api(`/api/reservations/bookings/${created.json.bookingId}/status`, {
      method: 'POST', token: admin, body: { status: 'CONFIRMED' },
    });
    assert.equal(converted.status, 200, JSON.stringify(converted.json));
    const detail = await api(`/api/reservations/bookings/${created.json.bookingId}`, { token: admin });
    assert.equal(detail.json.booking.status, 'CONFIRMED');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try { fs.unlinkSync(dbPath + suffix); } catch { /* cleanup race */ }
      }
    }
  }
});
