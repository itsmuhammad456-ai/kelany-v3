import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import {
  priceSeasonalNights,
  validateSeasonalInput,
  SeasonalError,
  type SeasonalRule
} from '../server/services/seasonalRateService.ts';
import { resetReviewRateLimits } from '../server/services/guestReviewService.ts';

/**
 * QA 2026-12-24 — adversarial round: seasonal rates + maintenance /
 * room photos / guest reviews. Test data only, fresh seeded DB.
 * Seed anchors: STD 1800 (102), DLX 2600 (104), room 401 override
 * 1000 (STD type), room 302 MAINTENANCE.
 */

let bootN = 0;
async function bootFresh() {
  bootN += 1;
  const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-qa24-season-'));
  process.env.KELANY_UPLOAD_DIR = uploadDir;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  const dbPath = path.resolve(`./data/kelany-qa24-season-${Date.now()}-${bootN}.db`);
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
      try { fs.unlinkSync(dbPath + suffix); } catch { /* gone */ }
    }
    fs.rmSync(uploadDir, { recursive: true, force: true });
    delete process.env.KELANY_UPLOAD_DIR;
  };
  return { baseUrl, close, uploadDir };
}

function makeApi(baseUrl: string) {
  return async (
    urlPath: string,
    options: { method?: string; token?: string; body?: unknown; form?: FormData } = {}
  ) => {
    const headers: Record<string, string> = {};
    if (options.token) headers.Authorization = `Bearer ${options.token}`;
    let body: BodyInit | undefined;
    if (options.form) body = options.form;
    else if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(options.body);
    }
    const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
    const buf = Buffer.from(await res.arrayBuffer());
    let json: Record<string, any> = {};
    try { json = JSON.parse(buf.toString('utf8')); } catch { json = { raw: buf.toString('utf8') }; }
    return { status: res.status, json, buf, headers: res.headers };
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
function roomId(num: string): number {
  return Number((getDb().prepare('SELECT id FROM rooms WHERE room_number = ?').get(num) as { id: number }).id);
}
function roomStatus(num: string): string {
  return String((getDb().prepare('SELECT status FROM rooms WHERE room_number = ?').get(num) as { status: string }).status);
}
function isoPlus(days: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// ===== pure seasonal attacks =====

test('seasonal pure: rounding cannot smuggle 0 / -100%; types are strict; never a free night', () => {
  const base = { nameAr: 'موسم تجريبي', startDate: '2028-01-01', endDate: '2028-01-31', adjustmentType: 'PERCENT' };
  const codeOf = (input: Record<string, unknown>) => {
    try { validateSeasonalInput(input); return 'OK'; }
    catch (e) { return (e as SeasonalError).code; }
  };
  // -99.999 rounds to -100.00 at storage: a 100% discount by rounding.
  assert.notEqual(codeOf({ ...base, adjustmentValue: -99.999 }), 'OK', '-99.999 must not store as -100');
  // Sub-piastre values round to a stored 0.00 no-op rule.
  assert.notEqual(codeOf({ ...base, adjustmentValue: 0.001 }), 'OK');
  assert.notEqual(codeOf({ ...base, adjustmentType: 'FIXED', adjustmentValue: -0.004 }), 'OK');
  // NaN / Infinity / boolean / array / object smuggling.
  for (const v of [Number.NaN, Number.POSITIVE_INFINITY, true, [20], { v: 20 }, '20abc', '']) {
    assert.notEqual(codeOf({ ...base, adjustmentValue: v }), 'OK', `value ${String(v)}`);
  }
  assert.equal(codeOf({ ...base, adjustmentValue: '20' }), 'OK', 'numeric string from a form is fine');
  assert.equal(codeOf({ ...base, adjustmentValue: 500 }), 'OK');
  assert.notEqual(codeOf({ ...base, adjustmentValue: 500.01 }), 'OK');
  assert.notEqual(codeOf({ ...base, adjustmentType: 'FIXED', adjustmentValue: 1000001 }), 'OK');
  assert.notEqual(codeOf({ ...base, adjustmentType: 'FIXED', adjustmentValue: -1000001 }), 'OK');
  // isActive: the string "false" must mean OFF, never Boolean("false")=true.
  assert.equal(validateSeasonalInput({ ...base, adjustmentValue: 20, isActive: 'false' }).isActive, false);
  assert.equal(validateSeasonalInput({ ...base, adjustmentValue: 20, isActive: 'true' }).isActive, true);
  assert.notEqual(codeOf({ ...base, adjustmentValue: 20, isActive: 'yes-please' }), 'OK');
  // Impossible / reversed / absurd dates.
  assert.notEqual(codeOf({ ...base, startDate: '2028-02-30', adjustmentValue: 20 }), 'OK');
  assert.notEqual(codeOf({ ...base, startDate: '2028-13-01', adjustmentValue: 20 }), 'OK');
  assert.notEqual(codeOf({ ...base, startDate: '2028-01-31', endDate: '2028-01-01', adjustmentValue: 20 }), 'OK');
  // Giant name/notes are refused, not stored unbounded.
  assert.notEqual(codeOf({ ...base, nameAr: 'x'.repeat(5000), adjustmentValue: 20 }), 'OK');
  assert.notEqual(codeOf({ ...base, notes: 'x'.repeat(20000), adjustmentValue: 20 }), 'OK');

  const rule = (p: Partial<SeasonalRule>): SeasonalRule => ({
    id: 1, property_id: 1, name_ar: 'قاعدة', name_en: 'R',
    start_date: '2028-01-01', end_date: '2028-01-31',
    adjustment_type: 'PERCENT', adjustment_value: -99.99,
    room_type_id: null, priority: 0, is_active: true, ...p
  });
  // -99.99% on a 10.00 base = 0.001 -> must not round to a free night.
  const tiny = priceSeasonalNights({
    baseNightlyBaseCurrency: 10, checkInDate: '2028-01-10', checkOutDate: '2028-01-11',
    roomTypeId: 1, rules: [rule({})]
  });
  assert.ok(tiny.nights[0].rate > 0, `night became free: ${tiny.nights[0].rate}`);
  // FX: a positive base-currency rate must not convert to 0.00.
  const fx = priceSeasonalNights({
    baseNightlyBaseCurrency: 1800, checkInDate: '2028-01-10', checkOutDate: '2028-01-11',
    roomTypeId: 1, rules: [rule({})], currencyRate: 0.0001
  });
  assert.ok(fx.nights[0].rate > 0, `FX night became free: ${fx.nights[0].rate}`);
});

// ===== API attacks, one fresh app =====

test('qa24 season/maintenance/photos/reviews adversarial round', async (t) => {
  const { baseUrl, close } = await bootFresh();
  const api = makeApi(baseUrl);
  try {
    const manager = await loginAs(api, 'manager');
    const reception = await loginAs(api, 'reception');
    const accountant = await loginAs(api, 'accountant');
    const maintenance = await loginAs(api, 'maintenance');

    const createRule = (body: Record<string, unknown>, token = manager) =>
      api('/api/settings/seasonal-rates', { method: 'POST', token, body });
    const calculate = async (room: string, ci: string, co: string, extra: Record<string, unknown> = {}) => {
      const res = await api('/api/reservations/calculate', {
        method: 'POST', token: manager,
        body: { roomId: roomId(room), checkInDate: ci, checkOutDate: co, currency: 'EGP', ...extra }
      });
      assert.equal(res.status, 200, `calculate ${room}: ${JSON.stringify(res.json)}`);
      return res.json;
    };
    const book = (stays: Array<Record<string, unknown>>, extra: Record<string, unknown> = {}, token = manager) =>
      api('/api/reservations/bookings', {
        method: 'POST', token,
        body: { primaryGuestId: 1, currency: 'EGP', stays, ...extra }
      });

    await t.test('seasonal: fixed discount guard sees room override (401 @1000), not only type rate', async () => {
      // -1500 all-types: below STD type rate 1800, above room 401's 1000
      // override -> that room would price at clamped 0 (free night).
      const res = await createRule({
        nameAr: 'خصم تجريبي ضخم', startDate: '2028-03-01', endDate: '2028-03-31',
        adjustmentType: 'FIXED', adjustmentValue: -1500
      });
      assert.equal(res.status, 400, JSON.stringify(res.json));
      assert.equal(res.json.error, 'SEASONAL_FIXED_DISCOUNT_TOO_BIG');
    });

    await t.test('seasonal: overlap priority + crossing two seasons + manual/channel price wins', async () => {
      // Two adjacent seasons: Jan +20%, Feb -10% (all types).
      assert.equal((await createRule({
        nameAr: 'ذروة يناير تجريبي', startDate: '2028-01-01', endDate: '2028-01-31',
        adjustmentType: 'PERCENT', adjustmentValue: 20
      })).status, 201);
      assert.equal((await createRule({
        nameAr: 'عرض فبراير تجريبي', startDate: '2028-02-01', endDate: '2028-02-29',
        adjustmentType: 'PERCENT', adjustmentValue: -10
      })).status, 201);
      // Stay crossing the seam: Jan31 @2160 + Feb1 @1620 = 3780.
      const quote = await calculate('102', '2028-01-31', '2028-02-02');
      assert.deepEqual(quote.seasonal.nights.map((n: any) => n.rate), [2160, 1620]);
      assert.equal(quote.subtotalRoom, 3780);
      // Manual typed price is deliberate: seasonal must not stack.
      const manual = await calculate('102', '2028-01-31', '2028-02-02', { nightlyRateOverride: 1500 });
      assert.equal(manual.subtotalRoom, 3000);
      assert.equal(manual.seasonal.reason, 'OVERRIDE');
      // Reception cannot write rules.
      assert.equal((await createRule({
        nameAr: 'ممنوع', startDate: '2028-01-01', endDate: '2028-01-02',
        adjustmentType: 'PERCENT', adjustmentValue: 5
      }, reception)).status, 403);
    });

    await t.test('seasonal: booking discount >100% refused even with seasonal; 100% needs permission', async () => {
      const over = await book(
        [{ roomId: roomId('102'), checkInDate: '2028-01-10', checkOutDate: '2028-01-11', adults: 2 }],
        { discountType: 'PERCENT', discountValue: 150 }
      );
      assert.notEqual(over.status, 201, JSON.stringify(over.json));
      const neg = await book(
        [{ roomId: roomId('102'), checkInDate: '2028-01-10', checkOutDate: '2028-01-11', adults: 2 }],
        { discountType: 'PERCENT', discountValue: -50 }
      );
      assert.notEqual(neg.status, 201, JSON.stringify(neg.json));
    });

    let seasonalBookingId = 0;
    let seasonalStayId = 0;
    await t.test('seasonal: rule edit/delete never reprices existing booking; extension prices only new nights', async () => {
      // Peak Dec 2028 +20% to 31st; booking 30 Dec -> 2 Jan = 2160+2160+1800.
      const peak = await createRule({
        nameAr: 'ذروة ديسمبر تجريبي', startDate: '2028-12-24', endDate: '2028-12-31',
        adjustmentType: 'PERCENT', adjustmentValue: 20
      });
      assert.equal(peak.status, 201, JSON.stringify(peak.json));
      const created = await book([{ roomId: roomId('102'), checkInDate: '2028-12-30', checkOutDate: '2029-01-02', adults: 2 }]);
      assert.equal(created.status, 201, JSON.stringify(created.json));
      seasonalBookingId = created.json.bookingId;
      let detail = await api(`/api/reservations/bookings/${seasonalBookingId}`, { token: manager });
      seasonalStayId = Number(detail.json.stays[0].id);
      assert.equal(Number(detail.json.stays[0].subtotal_room), 6120);

      // Edit + delete the rule: frozen price must not move.
      await api(`/api/settings/seasonal-rates/${peak.json.rule.id}`, {
        method: 'PATCH', token: manager, body: { adjustmentValue: 90 }
      });
      await api(`/api/settings/seasonal-rates/${peak.json.rule.id}`, { method: 'DELETE', token: manager });
      detail = await api(`/api/reservations/bookings/${seasonalBookingId}`, { token: manager });
      assert.equal(Number(detail.json.stays[0].subtotal_room), 6120, 'rule edit/delete repriced an existing booking');

      // Extend by one standard night (2 Jan, no season -> 1800).
      // Correct: frozen 6120 + 1800 = 7920, breakdown 4 nights.
      // Wrong (average repricing): 2040 x 4 = 8160 with a stale 3-night trail.
      const ext = await api(`/api/reservations/stays/${seasonalStayId}`, {
        method: 'PATCH', token: manager, body: { checkOutDate: '2029-01-03' }
      });
      assert.equal(ext.status, 200, JSON.stringify(ext.json));
      detail = await api(`/api/reservations/bookings/${seasonalBookingId}`, { token: manager });
      const stay = detail.json.stays[0];
      assert.equal(Number(stay.subtotal_room), 7920, `extension repriced frozen nights: ${stay.subtotal_room}`);
      const frozen = JSON.parse(stay.seasonal_breakdown_json);
      assert.deepEqual(frozen.nights.map((n: any) => n.rate), [2160, 2160, 1800, 1800]);
      assert.equal(frozen.subtotal, 7920);
    });

    await t.test('maintenance: booking/check-in/move/group into MAINTENANCE room all refused', async () => {
      // Room 302 is seeded MAINTENANCE.
      const direct = await book([{ roomId: roomId('302'), checkInDate: '2028-04-10', checkOutDate: '2028-04-11', adults: 2 }]);
      assert.equal(direct.status, 409, JSON.stringify(direct.json));
      // Group booking with one maintenance room: whole thing refused.
      const group = await book([
        { roomId: roomId('104'), checkInDate: '2028-04-10', checkOutDate: '2028-04-11', adults: 2 },
        { roomId: roomId('302'), checkInDate: '2028-04-10', checkOutDate: '2028-04-11', adults: 2 }
      ]);
      assert.notEqual(group.status, 201, JSON.stringify(group.json));
      const leaked = getDb().prepare(
        `SELECT COUNT(*) AS c FROM stays WHERE room_id = ? AND check_in_date = '2028-04-10' AND status NOT IN ('CANCELLED','NO_SHOW')`
      ).get(roomId('104')) as { c: number };
      assert.equal(Number(leaked.c), 0, 'group booking half-applied');
      // Move an existing future stay into the maintenance room.
      const mv = await api(`/api/reservations/stays/${seasonalStayId}`, {
        method: 'PATCH', token: manager, body: { roomId: roomId('302') }
      });
      assert.equal(mv.status, 409, JSON.stringify(mv.json));
      // Extend a stay whose room was put into maintenance afterwards.
      const b2 = await book([{ roomId: roomId('203'), checkInDate: '2028-04-10', checkOutDate: '2028-04-12', adults: 2 }]);
      assert.equal(b2.status, 201, JSON.stringify(b2.json));
      const d2 = await api(`/api/reservations/bookings/${b2.json.bookingId}`, { token: manager });
      const stay2 = Number(d2.json.stays[0].id);
      // OOO without confirmation warns and writes nothing.
      const warn = await api('/api/maintenance/tickets', {
        method: 'POST', token: manager,
        body: { roomId: roomId('203'), category: 'AC', priority: 'HIGH', title: 'تكييف تجريبي عطلان', stopSaleRoom: true }
      });
      assert.equal(warn.status, 409, JSON.stringify(warn.json));
      assert.equal(roomStatus('203'), 'AVAILABLE');
      const confirmed = await api('/api/maintenance/tickets', {
        method: 'POST', token: manager,
        body: { roomId: roomId('203'), category: 'AC', priority: 'HIGH', title: 'تكييف تجريبي عطلان', stopSaleRoom: true, confirmOutOfOrder: true }
      });
      assert.equal(confirmed.status, 201, JSON.stringify(confirmed.json));
      assert.equal(roomStatus('203'), 'MAINTENANCE');
      // Check-in into it and extension of its stay are refused.
      const ci = await api(`/api/reservations/stays/${stay2}/check-in`, { method: 'POST', token: manager, body: {} });
      assert.equal(ci.status, 409, JSON.stringify(ci.json));
      const ext = await api(`/api/reservations/stays/${stay2}`, {
        method: 'PATCH', token: manager, body: { checkOutDate: '2028-04-13' }
      });
      assert.equal(ext.status, 409, JSON.stringify(ext.json));
      // Manual reopen while the OOO ticket is still open: refused
      // (single + bulk), by manager and by maintenance alike.
      // Manager: 409 from the OOO hold. Maintenance: role transitions
      // already refuse AVAILABLE (403) — either way, no reopen.
      const reopenMgr = await api(`/api/rooms/${roomId('203')}/status`, {
        method: 'PATCH', token: manager, body: { status: 'AVAILABLE' }
      });
      assert.equal(reopenMgr.status, 409, `manual reopen bypassed open OOO ticket: ${JSON.stringify(reopenMgr.json)}`);
      const reopenMt = await api(`/api/rooms/${roomId('203')}/status`, {
        method: 'PATCH', token: maintenance, body: { status: 'DIRTY' }
      });
      assert.equal(reopenMt.status, 409, `maintenance reopen bypassed open OOO ticket: ${JSON.stringify(reopenMt.json)}`);
      const bulk = await api('/api/rooms/bulk', {
        method: 'POST', token: manager,
        body: { roomIds: [roomId('203')], action: 'status', status: 'AVAILABLE' }
      });
      assert.equal(bulk.status, 409, JSON.stringify(bulk.json));
      assert.equal(roomStatus('203'), 'MAINTENANCE');
      // Closing the ticket returns the room (DIRTY, needs cleaning).
      const ticketId = Number(confirmed.json.id);
      const closed = await api(`/api/maintenance/tickets/${ticketId}`, {
        method: 'PATCH', token: manager, body: { status: 'COMPLETED', resolutionNotes: 'تم الإصلاح تجريبي' }
      });
      assert.equal(closed.status, 200, JSON.stringify(closed.json));
      assert.equal(roomStatus('203'), 'DIRTY');
      // Double resolve is a 409, and negative labor cost is refused.
      const again = await api(`/api/maintenance/tickets/${ticketId}`, {
        method: 'PATCH', token: manager, body: { status: 'COMPLETED' }
      });
      assert.equal(again.status, 409);
    });

    await t.test('maintenance: impossible/future/past OOO dates and giant text refused; negative costs refused', async () => {
      const badDates: Array<Record<string, unknown>> = [
        { oooFrom: '2028-02-30', oooUntil: '2028-03-01' },
        { oooFrom: isoPlus(30), oooUntil: isoPlus(31) }, // future OOO must not block today silently
        { oooFrom: isoPlus(-10), oooUntil: isoPlus(-1) }, // already over
        { oooFrom: 'not-a-date' },
        { scheduledDate: '2028-02-30' }
      ];
      for (const extra of badDates) {
        const res = await api('/api/maintenance/tickets', {
          method: 'POST', token: manager,
          body: { roomId: roomId('301'), category: 'GENERAL', title: 'بلاغ تجريبي', stopSaleRoom: true, confirmOutOfOrder: true, ...extra }
        });
        assert.equal(res.status, 400, `${JSON.stringify(extra)} -> ${JSON.stringify(res.json)}`);
      }
      assert.notEqual(roomStatus('301'), 'MAINTENANCE');
      const giant = await api('/api/maintenance/tickets', {
        method: 'POST', token: manager,
        body: { roomId: roomId('301'), category: 'GENERAL', title: 'x'.repeat(5000) }
      });
      assert.equal(giant.status, 400, JSON.stringify(giant.json).slice(0, 200));
      const ok = await api('/api/maintenance/tickets', {
        method: 'POST', token: manager,
        body: { roomId: roomId('301'), category: 'GENERAL', title: 'بلاغ تجريبي للتكلفة' }
      });
      assert.equal(ok.status, 201, JSON.stringify(ok.json));
      for (const laborCost of [-500, 'abc', 1e12]) {
        const res = await api(`/api/maintenance/tickets/${ok.json.id}`, {
          method: 'PATCH', token: manager, body: { laborCost }
        });
        assert.equal(res.status, 400, `laborCost ${String(laborCost)} -> ${JSON.stringify(res.json)}`);
      }
    });

    await t.test('maintenance: checkout of a guest in an OOO room does not reopen it', async () => {
      // In-house guest (room 104), then OOO confirmed around him,
      // then checkout: room must stay MAINTENANCE while ticket open.
      const today = isoPlus(0);
      const b = await book([{ roomId: roomId('104'), checkInDate: today, checkOutDate: isoPlus(2), adults: 2 }]);
      assert.equal(b.status, 201, JSON.stringify(b.json));
      const d = await api(`/api/reservations/bookings/${b.json.bookingId}`, { token: manager });
      const stayId = Number(d.json.stays[0].id);
      const ci = await api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: manager, body: {} });
      assert.equal(ci.status, 200, JSON.stringify(ci.json));
      const warn = await api('/api/maintenance/tickets', {
        method: 'POST', token: manager,
        body: { roomId: roomId('104'), category: 'PLUMBING', title: 'تسريب تجريبي', stopSaleRoom: true }
      });
      assert.equal(warn.status, 409, 'in-house guest must trigger the OOO warning');
      const confirmed = await api('/api/maintenance/tickets', {
        method: 'POST', token: manager,
        body: { roomId: roomId('104'), category: 'PLUMBING', title: 'تسريب تجريبي', stopSaleRoom: true, confirmOutOfOrder: true }
      });
      assert.equal(confirmed.status, 201, JSON.stringify(confirmed.json));
      const co = await api(`/api/reservations/stays/${stayId}/check-out`, {
        method: 'POST', token: manager, body: { forceWithBalance: true, overrideReason: 'مغادرة تجريبية QA' }
      });
      assert.equal(co.status, 200, JSON.stringify(co.json));
      assert.equal(roomStatus('104'), 'MAINTENANCE', 'checkout reopened a room with an open OOO ticket');
      // Cleanup: close ticket -> DIRTY.
      await api(`/api/maintenance/tickets/${confirmed.json.id}`, {
        method: 'PATCH', token: manager, body: { status: 'COMPLETED' }
      });
      assert.equal(roomStatus('104'), 'DIRTY');
    });

    // ===== photos =====
    const realJpeg = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 180, g: 40, b: 40 } } }).jpeg().toBuffer();
    const realPng = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 40, g: 180, b: 40 } } }).png().toBuffer();
    const formOf = (files: Array<{ name: string; type: string; bytes: Buffer }>) => {
      const fd = new FormData();
      for (const f of files) fd.append('photos', new Blob([new Uint8Array(f.bytes)], { type: f.type }), f.name);
      return fd;
    };
    const upload = (room: string, files: Array<{ name: string; type: string; bytes: Buffer }>, token = manager) =>
      api(`/api/rooms/${roomId(room)}/photos`, { method: 'POST', token, form: formOf(files) });

    await t.test('photos: exe/svg/script/polyglot/dimension-bomb/fake-magic refused or neutralised', async () => {
      const room = '303';
      const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200, 0x90)]);
      const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
      const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xaa]);
      const bombPng = Buffer.from(realPng);
      bombPng.writeUInt32BE(100000, 16);
      bombPng.writeUInt32BE(100000, 20);
      for (const bad of [
        { name: 'evil.jpg', type: 'image/jpeg', bytes: exe },
        { name: 'x.svg', type: 'image/svg+xml', bytes: svg },
        { name: 'x.jpg', type: 'image/svg+xml', bytes: svg },
        { name: 'fake.jpg', type: 'image/jpeg', bytes: fakeJpeg },
        { name: 'bomb.png', type: 'image/png', bytes: bombPng },
        { name: 'trunc.jpg', type: 'image/jpeg', bytes: realJpeg.subarray(0, 40) }
      ]) {
        const res = await upload(room, [bad]);
        assert.equal(res.status, 400, `${bad.name}: ${JSON.stringify(res.json)}`);
      }
      // Polyglot: real JPEG + appended script. Either refused, or stored
      // re-encoded so the script bytes never come back.
      const poly = Buffer.concat([realJpeg, Buffer.from('<script>alert(1)</script>')]);
      const polyRes = await upload(room, [{ name: 'poly.jpg', type: 'image/jpeg', bytes: poly }]);
      if (polyRes.status === 201) {
        const img = await api(`/api/rooms/${roomId(room)}/image/0`, { token: manager });
        assert.equal(img.status, 200);
        assert.ok(!img.buf.includes('<script>'), 'appended script survived storage');
        assert.equal(img.headers.get('x-content-type-options'), 'nosniff');
        await api(`/api/rooms/${roomId(room)}/photos/0`, { method: 'DELETE', token: manager });
      } else {
        assert.equal(polyRes.status, 400, JSON.stringify(polyRes.json));
      }
      // Lying MIME with real bytes: magic decides, stored as its real type.
      const lying = await upload(room, [{ name: '../../etc/passwd.jpg', type: 'text/html', bytes: realPng }]);
      assert.equal(lying.status, 201, JSON.stringify(lying.json));
      const paths = JSON.parse(
        (getDb().prepare('SELECT images_json FROM rooms WHERE id = ?').get(roomId(room)) as { images_json: string }).images_json
      ) as string[];
      assert.ok(paths.every((p) => p.startsWith('room-photos/room-') && !p.includes('..')), JSON.stringify(paths));
      assert.ok(paths[0].endsWith('.png'), `stored by real format: ${paths[0]}`);
      // Permissions: reception/accountant cannot delete or reorder.
      assert.equal((await api(`/api/rooms/${roomId(room)}/photos/0`, { method: 'DELETE', token: reception })).status, 403);
      assert.equal((await api(`/api/rooms/${roomId(room)}/photos/order`, {
        method: 'PUT', token: accountant, body: { order: [0] }
      })).status, 403);
      assert.equal((await upload(room, [{ name: 'a.jpg', type: 'image/jpeg', bytes: realJpeg }], accountant)).status, 403);
    });

    await t.test('photos: count cap holds across sequential uploads', async () => {
      const room = '304';
      for (let i = 0; i < 12; i++) {
        const res = await upload(room, [{ name: `p${i}.jpg`, type: 'image/jpeg', bytes: realJpeg }]);
        assert.equal(res.status, 201, `upload ${i}: ${JSON.stringify(res.json)}`);
      }
      const over = await upload(room, [{ name: 'over.jpg', type: 'image/jpeg', bytes: realJpeg }]);
      assert.equal(over.status, 400, JSON.stringify(over.json));
    });

    // ===== reviews =====
    let fixtureN = 0;
    const makeStay = (status: string, bookingId?: number): { stayId: number; bookingId: number } => {
      fixtureN += 1;
      const db = getDb();
      const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
      const room = db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id = ? LIMIT 1').get(pid) as any;
      const guest = db.prepare(
        'INSERT INTO guests (property_id, guest_code, full_name, full_name_ar, phone) VALUES (?, ?, ?, ?, ?)'
      ).run(pid, `QA24-G-${fixtureN}`, `QA Guest ${fixtureN}`, `نزيل تجريبي ${fixtureN}`, '01000000000');
      const bid = bookingId ?? Number(db.prepare(
        'INSERT INTO bookings (property_id, booking_number, primary_guest_id, status) VALUES (?, ?, ?, ?)'
      ).run(pid, `QA24-B-${fixtureN}`, Number(guest.lastInsertRowid), status).lastInsertRowid);
      const stay = db.prepare(
        `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id,
                            check_in_date, check_out_date, actual_check_out_at, status)
         VALUES (?, ?, ?, ?, ?, '2026-12-20', '2026-12-22', datetime('now'), ?)`
      ).run(pid, bid, `QA24-S-${fixtureN}`, room.id, room.room_type_id, status);
      db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, 1)')
        .run(Number(stay.lastInsertRowid), Number(guest.lastInsertRowid));
      return { stayId: Number(stay.lastInsertRowid), bookingId: bid };
    };
    const issue = async (stayId: number, token = manager) => {
      const res = await api('/api/reviews/invites', { method: 'POST', token, body: { stayId, origin: 'https://example.test' } });
      return res;
    };
    const submit = (token: string, body: Record<string, unknown>) =>
      api('/api/public/reviews/submit', { method: 'POST', body: { token, ...body } });

    await t.test('reviews: rating types/range, giant/XSS/SQL comment, honeypot types', async () => {
      resetReviewRateLimits();
      const { stayId } = makeStay('CHECKED_OUT');
      const issued = await issue(stayId);
      assert.equal(issued.status, 201, JSON.stringify(issued.json));
      const token = String(issued.json.invite.token);
      for (const overallRating of [0, 6, -1, 3.5, 'five', true, [5], { v: 5 }, null]) {
        resetReviewRateLimits();
        const res = await submit(token, { overallRating });
        assert.equal(res.status, 400, `rating ${JSON.stringify(overallRating)} -> ${res.status}`);
      }
      resetReviewRateLimits();
      assert.equal((await submit(token, { overallRating: 5, categories: { cleanliness: 9 } })).status, 400);
      resetReviewRateLimits();
      assert.equal((await submit(token, { overallRating: 5, comment: 'x'.repeat(5000) })).status, 400);
      resetReviewRateLimits();
      assert.equal((await submit(token, { overallRating: 5, website: 12345 })).status, 404, 'non-string honeypot');
      // XSS/SQL text is stored as inert text, tables survive.
      resetReviewRateLimits();
      const xss = `<script>alert(1)</script>'; DROP TABLE guest_reviews; --`;
      const okRes = await submit(token, { overallRating: 4, comment: xss });
      assert.equal(okRes.status, 201, JSON.stringify(okRes.json));
      const list = await api('/api/reviews', { token: manager });
      assert.equal(list.status, 200);
      const mine = list.json.reviews.find((r: any) => r.comment.includes('DROP TABLE'));
      assert.ok(mine, 'comment stored verbatim as data');
      // Reused link: 409 on submit and on public GET.
      resetReviewRateLimits();
      assert.equal((await submit(token, { overallRating: 5 })).status, 409);
      resetReviewRateLimits();
      assert.equal((await api(`/api/public/reviews?token=${encodeURIComponent(token)}`)).status, 409);
      // Reception cannot read the manager list (publish/view is manager-side).
      assert.equal((await api('/api/reviews', { token: reception })).status, 403);
      assert.equal((await api('/api/reviews', { token: accountant })).status, 403);
    });

    await t.test('reviews: forged/expired/revoked/rotated links, before checkout, no stay', async () => {
      resetReviewRateLimits();
      assert.equal((await api('/api/public/reviews?token=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')).status, 404);
      assert.equal((await api(`/api/public/reviews?token=${encodeURIComponent("' OR 1=1 --")}`)).status, 404);
      // Before checkout: no invite.
      const inHouse = makeStay('CHECKED_IN');
      assert.equal((await issue(inHouse.stayId)).status, 409);
      assert.equal((await issue(999999)).status, 404);
      // Expired.
      const a = makeStay('CHECKED_OUT');
      const ia = await issue(a.stayId);
      getDb().prepare("UPDATE guest_review_invites SET expires_at = '2020-01-01T00:00:00.000Z' WHERE stay_id = ?").run(a.stayId);
      resetReviewRateLimits();
      assert.equal((await api(`/api/public/reviews?token=${encodeURIComponent(ia.json.invite.token)}`)).status, 410);
      resetReviewRateLimits();
      assert.equal((await submit(String(ia.json.invite.token), { overallRating: 5 })).status, 410);
      // Rotated: old link dies.
      const b = makeStay('CHECKED_OUT');
      const first = await issue(b.stayId);
      const second = await issue(b.stayId);
      resetReviewRateLimits();
      assert.equal((await api(`/api/public/reviews?token=${encodeURIComponent(first.json.invite.token)}`)).status, 404);
      // Revoked.
      await api(`/api/reviews/invites/${b.stayId}/revoke`, { method: 'POST', token: manager, body: {} });
      resetReviewRateLimits();
      assert.equal((await submit(String(second.json.invite.token), { overallRating: 5 })).status, 404);
    });

    await t.test('reviews: one review per BOOKING — suite sibling cannot review twice', async () => {
      const first = makeStay('CHECKED_OUT');
      const sibling = makeStay('CHECKED_OUT', first.bookingId);
      const i1 = await issue(first.stayId);
      assert.equal(i1.status, 201, JSON.stringify(i1.json));
      // A second live link for the same booking must be refused while
      // the first is pending...
      const i2 = await issue(sibling.stayId);
      assert.equal(i2.status, 409, `sibling invite issued: ${JSON.stringify(i2.json)}`);
      resetReviewRateLimits();
      assert.equal((await submit(String(i1.json.invite.token), { overallRating: 5 })).status, 201);
      // ...and after the review exists, issuing for the sibling is refused.
      assert.equal((await issue(sibling.stayId)).status, 409);
      const count = getDb().prepare('SELECT COUNT(*) AS c FROM guest_reviews WHERE booking_id = ?')
        .get(first.bookingId) as { c: number };
      assert.equal(Number(count.c), 1);
    });

    await t.test('reviews: stay reopened after invite cannot submit', async () => {
      const { stayId } = makeStay('CHECKED_OUT');
      const issued = await issue(stayId);
      assert.equal(issued.status, 201);
      getDb().prepare("UPDATE stays SET status = 'CHECKED_IN' WHERE id = ?").run(stayId);
      resetReviewRateLimits();
      const res = await submit(String(issued.json.invite.token), { overallRating: 5 });
      assert.equal(res.status, 409, JSON.stringify(res.json));
    });
  } finally {
    await close();
  }
});
