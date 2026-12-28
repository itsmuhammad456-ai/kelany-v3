import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';

/**
 * Track B 2026-12-23 — deliberate user errors, network retry,
 * extreme inputs (amounts/dates/names/injection/uploads).
 * Every case that used to be wrongly accepted / crash / leak English
 * is pinned here; local SQLite test data only.
 */
const ARABIC = /[\u0600-\u06FF]/;
let server: http.Server;
let base: string;
const dbPath = path.resolve(`./data/kelany-track-b-${Date.now()}.db`);

async function api(p: string, o: any = {}) {
  const h: any = { ...(o.headers || {}) };
  if (o.token) h.Authorization = `Bearer ${o.token}`;
  let body = o.body;
  if (body !== undefined && !(body instanceof FormData)) {
    h['Content-Type'] = 'application/json';
    body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const r = await fetch(base + p, { method: o.method || 'GET', headers: h, body });
  const t = await r.text();
  let j: any = {};
  try { j = t ? JSON.parse(t) : {}; } catch { j = { raw: t }; }
  return { status: r.status, json: j };
}
async function login(u: string) {
  const r = await api('/api/auth/login', { method: 'POST', body: { username: u, password: 'Kelany@2026' } });
  assert.equal(r.status, 200);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (u === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((r.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return r.json.token as string;
}
async function cnt(table: string): Promise<number> {
  const r: any = await getDb().prepare(`SELECT COUNT(*) c FROM ${table}`).get();
  return Number(r.c);
}
let rec: string, mgr: string, containerId: number;
function todayPlus(n: number): string {
  const d = new Date(); d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
async function freeRoom(ci: string, co: string) {
  const r = await api(`/api/reservations/availability?checkInDate=${ci}&checkOutDate=${co}`, { token: rec });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.rooms[0];
}
async function makeBooking(ci: string, co: string, extra: any = {}) {
  const room = await freeRoom(ci, co);
  const r = await api('/api/reservations/bookings', {
    method: 'POST', token: rec,
    body: { primaryGuestId: 1, stays: [{ roomId: room.id, checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] }], ...extra }
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  return r.json;
}

test.before(async () => {
  const app = createApp({ dbPath, seed: true });
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  rec = await login('reception');
  mgr = await login('manager');
  const c = await api('/api/cash/containers', { token: mgr });
  containerId = c.json.containers.find((x: any) => x.code === 'CNT-CB-FB').id;
});
test.after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  closeDatabase();
  for (const s of ['', '-wal', '-shm']) try { fs.unlinkSync(dbPath + s); } catch { /* ignore */ }
});

test('duplicate writes: same idempotency key never duplicates money, state guards hold', async () => {
  const bk = await makeBooking(todayPlus(40), todayPlus(42));
  const pay = { bookingId: bk.bookingId, stayId: bk.stays[0].id, guestId: 1, amount: 200, containerId, paymentMethod: 'CASH' };
  const before = await cnt('payments');
  const same = await Promise.all([0, 1, 2].map(() =>
    api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'tb-pay-1' }, body: pay })));
  assert.deepEqual(same.map((x) => x.status), [201, 201, 201]);
  assert.equal(new Set(same.map((x) => x.json.paymentId)).size, 1);
  assert.equal((await cnt('payments')) - before, 1, 'same-key retry must not duplicate the payment');
  // Sequential retry with the same key (timeout after server saved):
  const retry = await api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'tb-pay-1' }, body: pay });
  assert.equal(retry.json.paymentId, same[0].json.paymentId);
  assert.equal((await cnt('payments')) - before, 1);
  // Same key, different payload: Arabic 409, nothing written.
  const conflict = await api('/api/payments', { method: 'POST', token: rec, headers: { 'Idempotency-Key': 'tb-pay-1' }, body: { ...pay, amount: 201 } });
  assert.equal(conflict.status, 409);
  assert.match(conflict.json.message, ARABIC);
  assert.equal((await cnt('payments')) - before, 1);

  // Approval decide twice (different keys): one journal effect, Arabic refusal.
  const apprId = same[0].json.approvalRequestId;
  const jBefore = await cnt('journal_entries');
  const dec = await Promise.all([0, 1].map((i) =>
    api(`/api/approvals/${apprId}/decide`, { method: 'POST', token: mgr, headers: { 'Idempotency-Key': `tb-appr-${i}` }, body: { decision: 'APPROVED', reason: 'ok' } })));
  assert.deepEqual(dec.map((x) => x.status).sort(), [200, 409]);
  assert.match(dec.find((x) => x.status === 409)!.json.message, ARABIC);
  assert.equal((await cnt('journal_entries')) - jBefore, 1, 'double approval must post once');
  const badDecision = await api(`/api/approvals/${apprId}/decide`, { method: 'POST', token: mgr, body: { decision: 'MAYBE' } });
  assert.equal(badDecision.status, 400);
  assert.match(badDecision.json.message, ARABIC);
});

test('check-in/out/cancel/no-show duplicates: one effect, Arabic refusal', async () => {
  const bk = await makeBooking(todayPlus(-1), todayPlus(2));
  const stayId = bk.stays[0].id;
  const fBefore = await cnt('folio_charges');
  const ci = await Promise.all([0, 1, 2].map((i) =>
    api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: rec, headers: { 'Idempotency-Key': `tb-ci-${i}` }, body: {} })));
  assert.deepEqual(ci.map((x) => x.status).sort(), [200, 409, 409]);
  for (const x of ci.filter((y) => y.status === 409)) assert.match(x.json.message, ARABIC);
  assert.equal((await cnt('folio_charges')) - fBefore, 1, 'room charge posted once');
  const co = await Promise.all([0, 1].map((i) =>
    api(`/api/reservations/stays/${stayId}/check-out`, { method: 'POST', token: mgr, headers: { 'Idempotency-Key': `tb-co-${i}` }, body: { forceWithBalance: true, overrideReason: 'اختبار مغادرة مع مستحق' } })));
  assert.deepEqual(co.map((x) => x.status).sort(), [200, 409]);
  assert.match(co.find((x) => x.status === 409)!.json.message, ARABIC);

  const bk2 = await makeBooking(todayPlus(50), todayPlus(52));
  const cancel = await Promise.all([0, 1].map(() =>
    api(`/api/reservations/stays/${bk2.stays[0].id}/cancel`, { method: 'POST', token: mgr, body: { reason: 'test' } })));
  assert.deepEqual(cancel.map((x) => x.status).sort(), [200, 409]);
  assert.match(cancel.find((x) => x.status === 409)!.json.message, ARABIC);

  const bk3 = await makeBooking(todayPlus(60), todayPlus(62));
  const jBefore = await cnt('journal_entries');
  const ns = await Promise.all([0, 1].map(() =>
    api(`/api/reservations/stays/${bk3.stays[0].id}/no-show`, { method: 'POST', token: mgr, body: { reason: 'test' } })));
  assert.deepEqual(ns.map((x) => x.status).sort(), [200, 409]);
  assert.equal((await cnt('journal_entries')) - jBefore, 1, 'no-show fee posted once');
});

test('extreme amounts are refused in Arabic with no partial write', async () => {
  const bk = await makeBooking(todayPlus(70), todayPlus(72));
  const basePay = { bookingId: bk.bookingId, stayId: bk.stays[0].id, guestId: 1, containerId, paymentMethod: 'CASH' };
  for (const amount of [0, -100, 'abc', null, '', 1e12, 1e308, Number.MAX_SAFE_INTEGER, '1e9', '100.999', '0.005', true, [100], {}, '100,50']) {
    const before = await cnt('payments');
    const r = await api('/api/payments', { method: 'POST', token: rec, body: { ...basePay, amount } });
    assert.equal(r.status, 400, `amount ${JSON.stringify(amount)} -> ${r.status} ${JSON.stringify(r.json)}`);
    assert.match(r.json.message, ARABIC);
    assert.equal(await cnt('payments'), before, `amount ${JSON.stringify(amount)} wrote a row`);
  }
  // Sane amounts still work, incl. Arabic-Indic digits and piastre.
  for (const amount of [0.01, '١٠٠', 100.5]) {
    const r = await api('/api/payments', { method: 'POST', token: rec, body: { ...basePay, amount } });
    assert.equal(r.status, 201, `amount ${amount}: ${JSON.stringify(r.json)}`);
  }
  // Split with a bad second part: nothing partial.
  const before = await cnt('payments');
  const split = await api('/api/payments/split', {
    method: 'POST', token: rec,
    body: { bookingId: bk.bookingId, stayId: bk.stays[0].id, guestId: 1, parts: [
      { currency: 'EGP', originalAmount: 50, paymentMethod: 'CASH', containerId },
      { currency: 'EGP', originalAmount: -5, paymentMethod: 'CASH', containerId }
    ] }
  });
  assert.equal(split.status, 400);
  assert.equal(await cnt('payments'), before);
});

test('impossible / typo dates are refused in Arabic; leap day and month-end work', async () => {
  const room = await freeRoom(todayPlus(80), todayPlus(82));
  const cases: Array<[string, string]> = [
    ['2027-02-29', '2027-03-02'], ['2027-02-30', '2027-03-05'], ['2027-04-31', '2027-05-02'],
    ['2027-13-01', '2027-13-05'], ['2027-00-10', '2027-01-12'], ['2027-05-00', '2027-05-02'],
    ['1900-01-01', '1900-01-03'], ['2100-01-01', '2100-01-03'], ['9999-12-30', '9999-12-31'],
    [todayPlus(90), todayPlus(88)], [todayPlus(90), todayPlus(90)], ['hello', todayPlus(90)]
  ];
  for (const [ci, co] of cases) {
    const before = await cnt('bookings');
    const r = await api('/api/reservations/bookings', {
      method: 'POST', token: rec,
      body: { primaryGuestId: 1, stays: [{ roomId: room.id, checkInDate: ci, checkOutDate: co, adults: 1, guestIds: [1] }] }
    });
    assert.equal(r.status, 400, `${ci}->${co} gave ${r.status}`);
    assert.match(r.json.message, ARABIC, `${ci}->${co}: ${r.json.message}`);
    assert.equal(await cnt('bookings'), before);
  }
  const availBad = await api('/api/reservations/availability?checkInDate=2027-02-30&checkOutDate=2027-03-05', { token: rec });
  assert.equal(availBad.status, 400);
  assert.match(availBad.json.message, ARABIC);
  // 2028 is a leap year; year-end crossing works.
  await makeBooking('2028-02-28', '2028-03-01');
  await makeBooking(todayPlus(364), todayPlus(366));
  // Extension to the past / reversed: refused, stay unchanged.
  const bk = await makeBooking(todayPlus(-1), todayPlus(3));
  const stayId = bk.stays[0].id;
  await api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: rec, body: {} });
  for (const checkOutDate of [todayPlus(-5), '2027-02-30', 'hello']) {
    const r = await api(`/api/reservations/stays/${stayId}`, { method: 'PATCH', token: rec, body: { checkOutDate } });
    assert.equal(r.status, 400, `${checkOutDate}: ${JSON.stringify(r.json)}`);
    assert.match(r.json.message, ARABIC);
  }
  const row: any = await getDb().prepare('SELECT check_out_date FROM stays WHERE id = ?').get(stayId);
  assert.equal(row.check_out_date, todayPlus(3));
});

test('booking numeric abuse: discount / rate override / fees', async () => {
  const room = await freeRoom(todayPlus(100), todayPlus(101));
  const mk = (extra: any, token = mgr) => api('/api/reservations/bookings', {
    method: 'POST', token,
    body: { primaryGuestId: 1, stays: [{ roomId: room.id, checkInDate: todayPlus(100), checkOutDate: todayPlus(101), adults: 1, guestIds: [1] }], ...extra }
  });
  for (const extra of [
    { discountType: 'PERCENT', discountValue: 150 },
    { discountType: 'PERCENT', discountValue: -50 },
    { discountType: 'FIXED', discountValue: 1e12 },
    { discountType: 'HACK', discountValue: 10 }
  ]) {
    const before = await cnt('bookings');
    const r = await mk(extra);
    assert.equal(r.status, 400, `${JSON.stringify(extra)} -> ${r.status}`);
    assert.match(r.json.message, ARABIC);
    assert.equal(await cnt('bookings'), before);
  }
  for (const nightlyRateOverride of [-500, 1e12, 0.001, 'abc']) {
    const before = await cnt('bookings');
    const r = await api('/api/reservations/bookings', {
      method: 'POST', token: rec,
      body: { primaryGuestId: 1, stays: [{ roomId: room.id, checkInDate: todayPlus(100), checkOutDate: todayPlus(101), adults: 1, guestIds: [1], nightlyRateOverride }] }
    });
    assert.equal(r.status, 400, `override ${nightlyRateOverride} -> ${r.status} ${JSON.stringify(r.json)}`);
    assert.equal(await cnt('bookings'), before);
  }
  for (const fee of [-100, 'abc', 1e12, 0.001]) {
    const bk = await makeBooking(todayPlus(110), todayPlus(112));
    const r = await api(`/api/reservations/stays/${bk.stays[0].id}/cancel`, { method: 'POST', token: mgr, body: { reason: 't', cancellationFee: fee } });
    assert.equal(r.status, 400, `cancel fee ${fee} -> ${r.status}`);
    assert.match(r.json.message, ARABIC);
    const row: any = await getDb().prepare('SELECT status FROM stays WHERE id = ?').get(bk.stays[0].id);
    assert.equal(row.status, 'CONFIRMED', 'bad fee must not cancel');
  }
});

test('guest text abuse: long names, injection stored as inert text, bad fields refused', async () => {
  const longAr = 'محمد'.repeat(300);
  let before = await cnt('guests');
  let r = await api('/api/guests', { method: 'POST', token: mgr, body: { fullNameAr: longAr } });
  assert.equal(r.status, 400);
  assert.match(r.json.message, ARABIC);
  assert.equal(await cnt('guests'), before);

  r = await api('/api/guests', { method: 'POST', token: mgr, body: { fullNameAr: "'; DROP TABLE guests; --", fullName: '<script>alert(1)</script>' } });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.ok((await cnt('guests')) > before, 'guests table must survive injection text');
  const search = await api('/api/guests?q=' + encodeURIComponent("' OR '1'='1"), { token: mgr });
  assert.equal(search.status, 200);
  assert.ok((search.json.guests?.length ?? 0) <= 1, 'search injection must not dump all guests');
  const pct = await api('/api/guests?q=' + encodeURIComponent('%'), { token: mgr });
  assert.equal(pct.json.guests?.length ?? 0, 0, '% must be literal, not a wildcard');

  for (const body of [
    { fullNameAr: 'نزيل', phone: '9'.repeat(500) },
    { fullNameAr: 'نزيل', phone: 'abc-def' },
    { fullNameAr: 'نزيل', email: 'not-an-email' },
    { fullNameAr: 'نزيل', dateOfBirth: '2100-01-01' },
    { fullNameAr: 'نزيل', dateOfBirth: '1900-01-01' },
    { fullNameAr: 'نزيل', companyId: 'abc' },
    { fullNameAr: 'نزيل', companyId: 999999 },
    { fullNameAr: 'نزيل', vipLevel: 'HACKER' },
    { fullNameAr: 'نزيل', documentType: '../../etc/passwd', idNumber: '123' },
    { fullNameAr: '   ' }
  ]) {
    before = await cnt('guests');
    const rr = await api('/api/guests', { method: 'POST', token: mgr, body });
    assert.equal(rr.status, 400, `${JSON.stringify(body).slice(0, 60)} -> ${rr.status} ${JSON.stringify(rr.json)}`);
    assert.match(rr.json.message, ARABIC);
    assert.equal(await cnt('guests'), before);
  }
  // Control / bidi characters are stripped, emoji name is fine.
  r = await api('/api/guests', { method: 'POST', token: mgr, body: { fullNameAr: 'نزيل\u0000\u202E 😀' } });
  assert.equal(r.status, 201);
  assert.ok(!/[\u0000\u202E]/.test(r.json.guest.full_name_ar));
});

test('malicious / oversized uploads refused in Arabic, server stays alive', async () => {
  async function upload(filename: string, type: string, data: Buffer) {
    const fd = new FormData();
    fd.append('image', new Blob([data as any], { type }), filename);
    const r = await fetch(base + '/api/ocr/check-frame', { method: 'POST', headers: { Authorization: `Bearer ${rec}` }, body: fd });
    const t = await r.text();
    let j: any = {}; try { j = JSON.parse(t); } catch { j = { raw: t }; }
    return { status: r.status, json: j };
  }
  const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200, 0x90)]);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>');
  for (const [fn, type, data] of [
    ['evil.png', 'image/png', exe],
    ['evil.png', 'image/png', svg],
    ['evil.jpg', 'image/jpeg', Buffer.from('<html><script>alert(1)</script></html>')],
    ['x.png', 'image/png', Buffer.alloc(0)]
  ] as const) {
    const r = await upload(fn, type, data);
    assert.equal(r.status, 400, `${fn} -> ${r.status}`);
    assert.match(r.json.message, ARABIC);
  }
  const nullName = await upload('evil\u0000.png', 'image/png', exe);
  assert.equal(nullName.status, 400, `null-byte filename -> ${nullName.status}`);
  assert.match(nullName.json.message, ARABIC);
  const big = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(11 * 1024 * 1024, 1)]);
  const rBig = await upload('big.png', 'image/png', big);
  assert.equal(rBig.status, 413);
  assert.match(rBig.json.message, ARABIC);
  // Malformed JSON + oversized JSON: Arabic, no 500.
  const badJson = await fetch(base + '/api/guests', {
    method: 'POST', headers: { Authorization: `Bearer ${mgr}`, 'Content-Type': 'application/json' }, body: '{oops'
  });
  assert.equal(badJson.status, 400);
  assert.match((await badJson.json()).message, ARABIC);
  const huge = await api('/api/guests', { method: 'POST', token: mgr, body: { fullNameAr: 'ن'.repeat(11 * 1024 * 1024) } });
  assert.equal(huge.status, 413);
  assert.match(huge.json.message, ARABIC);
  const health = await api('/api/health');
  assert.equal(health.status, 200);
});
