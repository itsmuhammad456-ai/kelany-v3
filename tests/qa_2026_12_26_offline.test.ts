// جولة تعجيزية 2026-12-26 — عدم الاتصال وفوضى المزامنة (بأمر محمد).
// Offline queue under chaos: triple replay, room/price/cancel
// conflicts, disabled/revoked user, inverted order, ancient queue,
// partial sync + disconnect + resume, malformed ops, cross-property
// ids, cross-device duplicates, huge queue timing. Local test data.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import {
  OfflineQueue, memoryAdapter, classifySyncError, sanitizeLoadedOps,
  loadPendingIdempotencyKeys, savePendingIdempotencyKeys, clearPendingIdempotencyKey,
  type OfflineOp
} from '../src/lib/offlineQueue.ts';

process.env.KELANY_DISABLE_PUSH_DRAIN = '1';
delete process.env.SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;
delete process.env.DATABASE_URL;

const payBody = (bookingId: number, amount: number, containerId = 1, notes?: string) => JSON.stringify({
  bookingId,
  parts: [{ currency: 'EGP', originalAmount: amount, paymentMethod: 'CASH', containerId, ...(notes ? { notes } : {}) }]
});
const bkBody = (roomId: number, checkIn = '2027-08-10', checkOut = '2027-08-12') => JSON.stringify({
  primaryGuestId: 1, currency: 'EGP',
  stays: [{ roomId, checkInDate: checkIn, checkOutDate: checkOut, adults: 1 }]
});

/* ================= pure client chaos ================= */

test('client: corrupt storage rows never crash sync, never vanish, never block valid ops', async () => {
  const corrupt = [
    null, 'junk', { id: 'x' },
    { id: 'dup', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 100), labelAr: 'أ', createdAt: 1, attempts: 0, status: 'queued' },
    { id: 'dup', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 999), labelAr: 'ب', createdAt: 2, attempts: 0, status: 'queued' },
    { id: 'nan', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 50), labelAr: 'ج', createdAt: 'soon', attempts: undefined, status: 'weird' },
    { id: 'future', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 60), labelAr: 'د', createdAt: 3, attempts: 1, status: 'queued', nextRetryAt: Date.now() + 10 * 365 * 86_400_000 },
    { id: 'neg-amt', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, -500), labelAr: 'هـ', createdAt: 4, attempts: 0, status: 'queued' }
  ] as unknown as OfflineOp[];
  const q = new OfflineQueue(memoryAdapter(corrupt));
  const sent: string[] = [];
  const s = await q.sync(async (op) => { sent.push(op.id); return {}; });
  // Valid ops flow: first dup + the far-future-retry op (unblocked).
  assert.deepEqual(sent, ['dup', 'future']);
  assert.equal(s.synced, 2);
  const left = await q.list();
  // Nothing silently lost: 8 stored rows - 2 synced = 6 visible.
  assert.equal(left.length, 6, JSON.stringify(left.map((o) => o.id)));
  assert.ok(left.every((o) => o.status === 'failed' && (o.errorAr || '').length > 5),
    JSON.stringify(left.map((o) => [o.id, o.status, o.errorAr])));
  assert.ok(left.some((o) => o.id === 'dup#dup2'), 'duplicate-id twin kept visible, not deleted with the first');
  // Syncing again is a no-op, still no crash.
  const s2 = await q.sync(async () => { throw new Error('must not send'); });
  assert.equal(s2.synced, 0);
  // sanitizeLoadedOps on a non-array (corrupt localStorage payload).
  const ph = sanitizeLoadedOps('{{{not json');
  assert.equal(ph.length, 1);
  assert.equal(ph[0].status, 'failed');
});

test('client: malformed ops are refused at enqueue with Arabic reason; twin body under new key refused', async () => {
  const q = new OfflineQueue(memoryAdapter());
  const bad: Array<[string, 'booking' | 'payment', string, string]> = [
    ['neg', 'payment', '/api/payments/split', payBody(1, -500)],
    ['inf', 'payment', '/api/payments/split', '{"bookingId":1,"parts":[{"currency":"EGP","originalAmount":1e999,"paymentMethod":"CASH","containerId":1}]}'],
    ['empty', 'payment', '/api/payments/split', '{}'],
    ['strid', 'payment', '/api/payments/split', '{"bookingId":"1; DROP","parts":[{"originalAmount":10,"containerId":1}]}'],
    ['zero', 'payment', '/api/payments/split', payBody(1, 0)],
    ['nostays', 'booking', '/api/reservations/bookings', '{"primaryGuestId":1,"stays":[]}'],
    ['baddates', 'booking', '/api/reservations/bookings', bkBody(1, '2027-08-12', '2027-08-10')],
    ['fakdate', 'booking', '/api/reservations/bookings', bkBody(1, '2027-02-30', '2027-03-02')]
  ];
  for (const [id, kind, p, body] of bad) {
    await assert.rejects(q.enqueue({ id, kind, method: 'POST', path: p, body }), /[؀-ۿ]/, id);
  }
  await assert.rejects(
    q.enqueue({ id: 'bad\nkey', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 10) }),
    /غير صالحة/);
  assert.equal((await q.list()).length, 0, 'garbage entered the queue');

  // Same operation, different key, while first still queued: refused.
  await q.enqueue({ id: 'k1', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 500), now: 1 });
  await assert.rejects(
    q.enqueue({ id: 'k2', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 500), now: 2 }),
    /محفوظة بالفعل/);
  // A truly second installment differentiates by note: allowed.
  await q.enqueue({ id: 'k3', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 500, 1, 'قسط ثانٍ'), now: 3 });
  assert.equal((await q.list()).length, 2);
  // After the first syncs, an identical new payment queues fine.
  await q.sync(async () => ({}));
  await q.enqueue({ id: 'k4', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 500), now: 4 });
  assert.equal((await q.list()).length, 1);
});

test('client: pending fingerprint key cleared on sync success, TTL expiry', () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); }
  };
  const now = Date.now();
  savePendingIdempotencyKeys(storage, {
    'fp-pay': { key: 'op-1', at: now },
    'fp-other': { key: 'op-2', at: now },
    'fp-old': { key: 'op-3', at: now - 25 * 3600_000 }
  });
  assert.deepEqual(Object.keys(loadPendingIdempotencyKeys(storage, now)).sort(), ['fp-other', 'fp-pay']);
  assert.equal(clearPendingIdempotencyKey(storage, 'op-1'), true);
  assert.deepEqual(Object.keys(loadPendingIdempotencyKeys(storage, now)), ['fp-other']);
  assert.equal(clearPendingIdempotencyKey(storage, 'op-1'), false);
});

test('client: partial sync, response lost mid-run, resume + triple sync = exactly once', async () => {
  const executed = new Map<string, unknown>();
  const executions: string[] = [];
  const serverSend = async (op: OfflineOp) => {
    if (executed.has(op.id)) return executed.get(op.id); // replay
    executions.push(op.id);
    const r = { ok: op.id };
    executed.set(op.id, r);
    return r;
  };
  const q = new OfflineQueue(memoryAdapter());
  for (let i = 0; i < 8; i++) {
    await q.enqueue({ id: `p-${i}`, kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 100 + i), now: i });
  }
  let n = 0;
  const flaky = async (op: OfflineOp) => {
    n++;
    const r = await serverSend(op);
    if (n === 4) throw { status: 0, code: 'NETWORK_ERROR', message: 'انقطع بعد التنفيذ' }; // executed, response lost
    return r;
  };
  const s1 = await q.sync(flaky, () => 10_000);
  assert.equal(s1.synced, 3);
  assert.equal(s1.stoppedForRetry, true);
  assert.equal((await q.list()).length, 5);
  const s2 = await q.sync(serverSend, () => 10_000 + 120_000); // backoff passed
  assert.equal(s2.synced, 5);
  const s3 = await q.sync(serverSend); // third sync: nothing left
  assert.equal(s3.synced, 0);
  assert.equal(executions.length, 8, `executions: ${executions.join(',')}`);
  assert.equal(new Set(executions).size, 8);
  assert.equal((await q.list()).length, 0);
  // Ancient op (created 30 days ago) still syncs — no silent expiry.
  await q.enqueue({ id: 'ancient', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1, 42), now: Date.now() - 30 * 86_400_000 });
  assert.equal((await q.sync(serverSend)).synced, 1);
  assert.equal(classifySyncError(409, 'PRICE_CHANGED'), 'conflict');
  assert.equal(classifySyncError(409, 'BOOKING_CANCELLED'), 'conflict');
  assert.equal(classifySyncError(409, 'DUPLICATE_SUSPECTED'), 'conflict');
});

test('client: huge queue 600 ops — timing', async () => {
  let stored = '[]';
  const jsonAdapter = {
    async load() { return JSON.parse(stored) as OfflineOp[]; },
    async save(ops: OfflineOp[]) { stored = JSON.stringify(ops); }
  };
  const q = new OfflineQueue(jsonAdapter);
  const t0 = Date.now();
  for (let i = 0; i < 600; i++) {
    await q.enqueue({ id: `h-${i}`, kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(1000 + i, 100), now: i });
  }
  const tEnqueue = Date.now() - t0;
  const t1 = Date.now();
  const s = await q.sync(async () => ({}));
  const tSync = Date.now() - t1;
  console.log(`[qa26] client 600 ops: enqueue=${tEnqueue}ms sync=${tSync}ms`);
  assert.equal(s.synced, 600);
  assert.ok(tSync < 5000, `sync 600 took ${tSync}ms`);
});

/* ================= real server chaos ================= */

let bootN = 0;
async function bootFresh() {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-qa26-${Date.now()}-${bootN}.db`);
  const uploadDir = path.resolve(`./data/kelany-qa26-up-${Date.now()}-${bootN}`);
  process.env.KELANY_UPLOAD_DIR = uploadDir;
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      await closeDatabase();
      for (const s of ['', '-wal', '-shm']) { try { fs.unlinkSync(dbPath + s); } catch { /* ignore */ } }
      fs.rmSync(uploadDir, { recursive: true, force: true });
    }
  };
}

test('server: offline chaos — replay x3, conflicts, inverted order, ancient, malformed, cross-device, huge', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const call = async (token: string | null, method: string, p: string, body?: unknown,
      headers: Record<string, string> = {}, rawBody?: string) => {
      const res = await fetch(`${baseUrl}${p}`, {
        method,
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
        body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body))
      });
      const text = await res.text();
      let json: any = {};
      try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
      return { status: res.status, json };
    };
    const login = async (u: string) => {
      const r = await call(null, 'POST', '/api/auth/login', { username: u, password: 'Kelany@2026' });
      assert.equal(r.status, 200, `login ${u}`);
      // Shift gate (2026-12-28): receptionist writes need his open shift.
      if (u === 'reception') await call(r.json.token, 'POST', '/api/shifts/open', { shiftName: 'MORNING', openingCashCounted: 0 });
      return r.json.token as string;
    };
    const reception = await login('reception');
    const manager = await login('manager');
    const housekeeping = await login('housekeeping');
    const rooms = (await db.prepare('SELECT id, room_type_id FROM rooms ORDER BY id LIMIT 12').all()) as Array<{ id: number; room_type_id: number }>;
    const containerId = Number(((await db.prepare('SELECT id FROM cash_containers ORDER BY id LIMIT 1').get()) as any).id);
    const cnt = async (t: string) => Number(((await db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get()) as any).c);
    const sender = (token: string) => async (op: OfflineOp) => {
      const r = await call(token, op.method, op.path, JSON.parse(op.body),
        { 'Idempotency-Key': op.id, 'X-Offline-Created-At': String(op.createdAt) });
      if (r.status >= 400) throw { status: r.status, code: r.json.error, message: r.json.message };
      return r.json;
    };
    const mkBooking = async (roomId: number, key: string, checkIn = '2027-08-10', checkOut = '2027-08-12', extra: Record<string, unknown> = {}) => {
      const r = await call(reception, 'POST', '/api/reservations/bookings',
        { primaryGuestId: 1, currency: 'EGP', stays: [{ roomId, checkInDate: checkIn, checkOutDate: checkOut, adults: 1, ...extra }] },
        { 'Idempotency-Key': key });
      return r;
    };

    /* 1) Triple replay: booking + payment, response lost, sync x3 */
    const bkA = await mkBooking(rooms[0].id, 'qa26-bk-a');
    assert.equal(bkA.status, 201, JSON.stringify(bkA.json));
    const bookingA = bkA.json.bookingId as number;
    const q1 = new OfflineQueue(memoryAdapter());
    await q1.enqueue({ id: 'qa26-pay-a', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(bookingA, 300, containerId), now: Date.now() });
    await q1.enqueue({ id: 'qa26-bk-b', kind: 'booking', method: 'POST', path: '/api/reservations/bookings', body: bkBody(rooms[1].id), now: Date.now() + 1 });
    // First attempt reached the server, response lost: execute directly.
    const direct = await call(reception, 'POST', '/api/payments/split', JSON.parse(payBody(bookingA, 300, containerId)),
      { 'Idempotency-Key': 'qa26-pay-a', 'X-Offline-Created-At': String(Date.now()) });
    assert.equal(direct.status, 201);
    const payBefore = await cnt('payments');
    const bkBefore = await cnt('bookings');
    for (let round = 0; round < 3; round++) {
      const s = await q1.sync(sender(reception));
      if (round === 0) assert.equal(s.synced, 2, JSON.stringify(s));
      else assert.equal(s.synced, 0);
    }
    assert.equal(await cnt('payments'), payBefore, 'payment duplicated on replay');
    assert.equal((await cnt('bookings')) - bkBefore, 1, 'booking duplicated on replay');

    /* 2) Room sold online meanwhile -> conflict; later op still syncs */
    const q2 = new OfflineQueue(memoryAdapter());
    await q2.enqueue({ id: 'qa26-conflict', kind: 'booking', method: 'POST', path: '/api/reservations/bookings', body: bkBody(rooms[0].id, '2027-08-11', '2027-08-13'), now: 1 });
    await q2.enqueue({ id: 'qa26-after', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(bookingA, 50, containerId), now: 2 });
    const s2 = await q2.sync(sender(reception));
    assert.deepEqual([s2.synced, s2.conflicts], [1, 1]);
    assert.match((await q2.list())[0].errorAr || '', /محجوزة|متاحة/);

    /* 2b) Price changed while offline -> PRICE_CHANGED conflict, no booking */
    const rt = rooms[2].room_type_id;
    const oldRate = Number(((await db.prepare('SELECT base_rate FROM room_types WHERE id = ?').get(rt)) as any).base_rate);
    await db.prepare('UPDATE room_types SET base_rate = ? WHERE id = ?').run(oldRate + 700, rt);
    const bkCount0 = await cnt('bookings');
    const priceUp = await mkBooking(rooms[2].id, 'qa26-price-up', '2027-08-10', '2027-08-11', { quotedNightlyRate: oldRate });
    assert.equal(priceUp.status, 409, JSON.stringify(priceUp.json));
    assert.equal(priceUp.json.error, 'PRICE_CHANGED');
    assert.match(priceUp.json.message, new RegExp(`${oldRate}`));
    assert.equal(await cnt('bookings'), bkCount0, 'repriced booking was created');
    const priceOk = await mkBooking(rooms[2].id, 'qa26-price-ok', '2027-08-10', '2027-08-11', { quotedNightlyRate: oldRate + 700 });
    assert.equal(priceOk.status, 201, JSON.stringify(priceOk.json));
    await db.prepare('UPDATE room_types SET base_rate = ? WHERE id = ?').run(oldRate, rt);
    const priceDown = await mkBooking(rooms[3].id, 'qa26-price-down', '2027-08-10', '2027-08-11', { quotedNightlyRate: oldRate + 700 });
    assert.equal(priceDown.status, 409, 'price drop also conflicts, never silent');
    assert.equal(priceDown.json.error, 'PRICE_CHANGED');

    /* 2c) Payment on cancelled booking: refused; cancellation fee collectable up to due */
    const bkC = await mkBooking(rooms[4].id, 'qa26-bk-c');
    assert.equal(bkC.status, 201);
    const stayC = Number(((await db.prepare('SELECT id FROM stays WHERE booking_id = ?').get(bkC.json.bookingId)) as any).id);
    const cancel = await call(manager, 'POST', `/api/reservations/stays/${stayC}/cancel`,
      { reason: 'اختبار إلغاء', cancellationFee: 500 });
    assert.ok(cancel.status === 200 || cancel.status === 201, `cancel: ${cancel.status} ${JSON.stringify(cancel.json)}`);
    const payC0 = await cnt('payments');
    const overFee = await call(reception, 'POST', '/api/payments/split',
      JSON.parse(payBody(bkC.json.bookingId, 600, containerId)), { 'Idempotency-Key': 'qa26-pay-overfee' });
    assert.equal(overFee.status, 409, JSON.stringify(overFee.json));
    assert.equal(overFee.json.error, 'BOOKING_CANCELLED');
    const feePay = await call(reception, 'POST', '/api/payments/split',
      JSON.parse(payBody(bkC.json.bookingId, 500, containerId)), { 'Idempotency-Key': 'qa26-pay-fee' });
    assert.equal(feePay.status, 201, `fee collection: ${JSON.stringify(feePay.json)}`);
    const afterFee = await call(reception, 'POST', '/api/payments/split',
      JSON.parse(payBody(bkC.json.bookingId, 1, containerId)), { 'Idempotency-Key': 'qa26-pay-afterfee' });
    assert.equal(afterFee.status, 409, 'nothing owed after fee covered');
    assert.equal((await cnt('payments')) - payC0, 1);
    // Fully cancelled, no fee: queued offline payment becomes visible conflict.
    const bkD = await mkBooking(rooms[5].id, 'qa26-bk-d');
    await db.prepare("UPDATE bookings SET status = 'CANCELLED' WHERE id = ?").run(bkD.json.bookingId);
    await db.prepare("UPDATE stays SET status = 'CANCELLED' WHERE booking_id = ?").run(bkD.json.bookingId);
    const q3 = new OfflineQueue(memoryAdapter());
    await q3.enqueue({ id: 'qa26-pay-cancelled', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(bkD.json.bookingId, 111, containerId), now: Date.now() });
    const s3 = await q3.sync(sender(reception));
    assert.deepEqual([s3.synced, s3.conflicts], [0, 1]);
    assert.match((await q3.list())[0].errorAr || '', /ملغي/);
    // Checked-out booking with a balance: collection still legal.
    const bkE = await mkBooking(rooms[6].id, 'qa26-bk-e');
    await db.prepare("UPDATE bookings SET status = 'CHECKED_OUT' WHERE id = ?").run(bkE.json.bookingId);
    await db.prepare("UPDATE stays SET status = 'CHECKED_OUT' WHERE booking_id = ?").run(bkE.json.bookingId);
    const coPay = await call(reception, 'POST', '/api/payments/split',
      JSON.parse(payBody(bkE.json.bookingId, 200, containerId)), { 'Idempotency-Key': 'qa26-pay-checkout' });
    assert.equal(coPay.status, 201, `checked-out collection: ${JSON.stringify(coPay.json)}`);

    /* 2d) Disabled user / revoked permission: op waits, then syncs once */
    const q4 = new OfflineQueue(memoryAdapter());
    await q4.enqueue({ id: 'qa26-pay-perm', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(bookingA, 70, containerId), now: Date.now() });
    const payP0 = await cnt('payments');
    const sHk = await q4.sync(sender(housekeeping)); // no payments.record
    assert.equal(sHk.synced, 0);
    assert.equal(sHk.failed, 0, '403 must not instantly fail the op');
    assert.equal((await q4.list())[0].status, 'queued');
    await db.prepare("UPDATE users SET is_active = false WHERE username = 'reception'").run();
    const sDis = await q4.sync(sender(reception), () => Date.now() + 120_000);
    assert.equal(sDis.synced, 0);
    assert.equal((await q4.list())[0].status, 'queued', 'disabled user op kept for later');
    await db.prepare("UPDATE users SET is_active = true WHERE username = 'reception'").run();
    const sOk = await q4.sync(sender(reception), () => Date.now() + 240_000);
    assert.equal(sOk.synced, 1);
    assert.equal((await cnt('payments')) - payP0, 1);

    /* 3) Inverted order: payment before its booking exists */
    const q5 = new OfflineQueue(memoryAdapter());
    await q5.enqueue({ id: 'qa26-pay-orphan', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(999999, 80, containerId), now: 1 });
    await q5.enqueue({ id: 'qa26-bk-late', kind: 'booking', method: 'POST', path: '/api/reservations/bookings', body: bkBody(rooms[7].id), now: 2 });
    const payO0 = await cnt('payments');
    const s5 = await q5.sync(sender(reception));
    assert.deepEqual([s5.synced, s5.failed], [1, 1]);
    assert.equal(await cnt('payments'), payO0, 'orphan payment recorded');
    const orphan = (await q5.list())[0];
    assert.equal(orphan.status, 'failed');
    assert.match(orphan.errorAr || '', /الحجز غير موجود/);

    /* 4) Ancient queue: past booking within backdate window syncs; too old fails visible */
    const today = new Date();
    const iso = (d: Date) => d.toISOString().slice(0, 10);
    const pastIn = iso(new Date(today.getTime() - 25 * 86_400_000));
    const pastOut = iso(new Date(today.getTime() - 23 * 86_400_000));
    const q6 = new OfflineQueue(memoryAdapter());
    await q6.enqueue({ id: 'qa26-bk-past', kind: 'booking', method: 'POST', path: '/api/reservations/bookings', body: bkBody(rooms[8].id, pastIn, pastOut), now: Date.now() - 30 * 86_400_000 });
    await q6.enqueue({ id: 'qa26-bk-ancient', kind: 'booking', method: 'POST', path: '/api/reservations/bookings', body: bkBody(rooms[9].id, '2025-01-10', '2025-01-12'), now: Date.now() - 29 * 86_400_000 });
    await q6.enqueue({ id: 'qa26-pay-ancient', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(bookingA, 33, containerId), now: Date.now() - 28 * 86_400_000 });
    const s6 = await q6.sync(sender(reception));
    assert.deepEqual([s6.synced, s6.failed], [2, 1], JSON.stringify(s6));
    assert.match((await q6.list())[0].errorAr || '', /خارج النطاق/);

    /* 4b) Partial sync + disconnect mid-run + resume (real server) */
    const q7 = new OfflineQueue(memoryAdapter());
    for (let i = 0; i < 8; i++) {
      await q7.enqueue({ id: `qa26-part-${i}`, kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(bookingA, 10 + i, containerId), now: Date.now() + i * 1000 });
    }
    const payPart0 = await cnt('payments');
    let calls = 0;
    const flakySender = async (op: OfflineOp) => {
      calls++;
      const r = await sender(reception)(op);
      if (calls === 4) throw { status: 0, code: 'NETWORK_ERROR', message: 'انقطع في المنتصف' };
      return r;
    };
    const s7a = await q7.sync(flakySender, () => Date.now());
    assert.equal(s7a.synced, 3);
    const s7b = await q7.sync(sender(reception), () => Date.now() + 120_000);
    assert.equal(s7b.synced, 5);
    assert.equal((await cnt('payments')) - payPart0, 8, 'partial+resume duplicated or lost money');

    /* 5) Malformed payloads + cross-property ids: 4xx Arabic, no rows */
    await db.prepare("INSERT INTO properties (code, name_ar, name_en) VALUES ('QA26-2', 'فندق اختبار ثانٍ', 'QA26-2')").run();
    const prop2 = Number(((await db.prepare("SELECT id FROM properties WHERE code = 'QA26-2'").get()) as any).id);
    const guest2 = Number((await db.prepare(
      "INSERT INTO guests (property_id, guest_code, full_name, full_name_ar) VALUES (?, 'QA26-G2', 'Other Hotel Guest', 'نزيل فندق آخر')")
      .run(prop2)).lastInsertRowid);
    const room2 = Number((await db.prepare(
      `INSERT INTO rooms (property_id, building_id, floor_id, room_type_id, room_number)
       SELECT ?, building_id, floor_id, room_type_id, 'QA26-X' FROM rooms WHERE id = ?`)
      .run(prop2, rooms[0].id)).lastInsertRowid);
    const payM0 = await cnt('payments');
    const bkM0 = await cnt('bookings');
    const malformed: Array<[string, string, string]> = [
      ['negative', '/api/payments/split', `{"bookingId":${bookingA},"parts":[{"currency":"EGP","originalAmount":-50,"paymentMethod":"CASH","containerId":${containerId}}]}`],
      ['1e999', '/api/payments/split', `{"bookingId":${bookingA},"parts":[{"currency":"EGP","originalAmount":1e999,"paymentMethod":"CASH","containerId":${containerId}}]}`],
      ['bookingId-string', '/api/payments/split', `{"bookingId":"1; DROP TABLE payments","parts":[{"currency":"EGP","originalAmount":50,"paymentMethod":"CASH","containerId":${containerId}}]}`],
      ['bookingId-bool', '/api/payments/split', `{"bookingId":true,"parts":[{"currency":"EGP","originalAmount":50,"paymentMethod":"CASH","containerId":${containerId}}]}`],
      ['bookingId-array', '/api/payments/split', `{"bookingId":[${bookingA}],"parts":[{"currency":"EGP","originalAmount":50,"paymentMethod":"CASH","containerId":${containerId}}]}`],
      ['bookingId-float', '/api/payments/split', `{"bookingId":${bookingA}.5,"parts":[{"currency":"EGP","originalAmount":50,"paymentMethod":"CASH","containerId":${containerId}}]}`],
      ['guest-other-hotel', '/api/payments/split', JSON.stringify({ bookingId: bookingA, guestId: guest2, parts: [{ currency: 'EGP', originalAmount: 50, paymentMethod: 'CASH', containerId }] })],
      ['container-missing', '/api/payments/split', payBody(bookingA, 50, 999999)],
      ['room-other-hotel', '/api/reservations/bookings', bkBody(room2)],
      ['guest-other-hotel-bk', '/api/reservations/bookings', JSON.stringify({ primaryGuestId: guest2, currency: 'EGP', stays: [{ roomId: rooms[10].id, checkInDate: '2027-08-10', checkOutDate: '2027-08-11', adults: 1 }] })]
    ];
    for (const [label, p, raw] of malformed) {
      const r = await call(reception, 'POST', p, undefined, { 'Idempotency-Key': `qa26-bad-${label}` }, raw);
      assert.ok(r.status >= 400 && r.status < 500, `${label}: ${r.status} ${JSON.stringify(r.json)}`);
      assert.match(String(r.json.message || ''), /[؀-ۿ]/, `${label} Arabic reason`);
    }
    assert.equal(await cnt('payments'), payM0, 'malformed payment recorded');
    assert.equal(await cnt('bookings'), bkM0, 'malformed booking recorded');
    const orphans = Number(((await db.prepare('SELECT COUNT(*) AS c FROM payments WHERE booking_id IS NULL AND pos_order_id IS NULL AND guest_id IS NULL').get()) as any).c);
    assert.equal(orphans, 0, 'orphan payments exist');

    /* 6) Cross-device duplicate: same payload, two keys, same minute */
    const t0 = Date.now();
    const dupPayload = JSON.parse(payBody(bookingA, 444, containerId));
    const payD0 = await cnt('payments');
    const d1 = await call(reception, 'POST', '/api/payments/split', dupPayload,
      { 'Idempotency-Key': 'qa26-dup-dev1', 'X-Offline-Created-At': String(t0) });
    assert.equal(d1.status, 201, JSON.stringify(d1.json));
    const q8 = new OfflineQueue(memoryAdapter());
    await q8.enqueue({ id: 'qa26-dup-dev2', kind: 'payment', method: 'POST', path: '/api/payments/split', body: payBody(bookingA, 444, containerId), now: t0 + 30_000 });
    const s8 = await q8.sync(sender(reception));
    assert.deepEqual([s8.synced, s8.conflicts], [0, 1], 'cross-device duplicate synced');
    assert.match((await q8.list())[0].errorAr || '', /جهاز تاني/);
    assert.equal((await cnt('payments')) - payD0, 1);
    // Same payload created 3 hours later = legit second installment.
    const d3 = await call(reception, 'POST', '/api/payments/split', dupPayload,
      { 'Idempotency-Key': 'qa26-dup-later', 'X-Offline-Created-At': String(t0 + 3 * 3600_000) });
    assert.equal(d3.status, 201, JSON.stringify(d3.json));
    assert.equal((await cnt('payments')) - payD0, 2);

    /* 6b) Replay answers before FX/permission validation */
    await db.prepare(
      `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at)
       VALUES (1, 'USD', 'EGP', 50, 'qa26-test', datetime('now'))`).run();
    // QA30: stale expectation after the 2026-12-29 payment hierarchy —
    // USD cash must enter the USD cash container, not the EGP one.
    const usdContainerId = Number(((await db.prepare(
      "SELECT id FROM cash_containers WHERE code = 'CNT-USD-CASH'").get()) as any).id);
    const fxPayload = { bookingId: bookingA, parts: [{ currency: 'USD', originalAmount: 10, paymentMethod: 'CASH', containerId: usdContainerId, exchangeRate: 50 }] };
    const fx1 = await call(manager, 'POST', '/api/payments/split', fxPayload, { 'Idempotency-Key': 'qa26-fx-1' });
    assert.equal(fx1.status, 201, JSON.stringify(fx1.json));
    const payFx0 = await cnt('payments');
    // Reception lacks payments.fx_override: a fresh attempt would 403,
    // but the replay of the recorded op must answer the stored 201.
    const fx2 = await call(reception, 'POST', '/api/payments/split', fxPayload, { 'Idempotency-Key': 'qa26-fx-1' });
    assert.equal(fx2.status, 201, `replay blocked by FX validation: ${JSON.stringify(fx2.json)}`);
    assert.equal(await cnt('payments'), payFx0);

    /* 6c) Replay after day close answers stored; new payment conflicts */
    const todayIso = iso(new Date());
    await db.prepare("INSERT INTO night_audits (property_id, audit_date, status) VALUES (1, ?, 'CLOSED')").run(todayIso);
    const replayClosed = await call(reception, 'POST', '/api/payments/split',
      JSON.parse(payBody(bookingA, 300, containerId)), { 'Idempotency-Key': 'qa26-pay-a' });
    assert.equal(replayClosed.status, 201, `replay on closed day: ${JSON.stringify(replayClosed.json)}`);
    const newClosed = await call(reception, 'POST', '/api/payments/split',
      JSON.parse(payBody(bookingA, 21, containerId)), { 'Idempotency-Key': 'qa26-pay-closed-new' });
    assert.equal(newClosed.status, 409);
    await db.prepare('DELETE FROM night_audits WHERE audit_date = ?').run(todayIso);

    /* 7) Huge queue against real server: 100 payments, timing + exact count */
    const q9 = new OfflineQueue(memoryAdapter());
    for (let i = 0; i < 100; i++) {
      await q9.enqueue({
        id: `qa26-huge-${i}`, kind: 'payment', method: 'POST', path: '/api/payments/split',
        body: payBody(bookingA, 1000 + i, containerId), now: Date.now() + i * 1000
      });
    }
    const payH0 = await cnt('payments');
    const tHuge = Date.now();
    const s9 = await q9.sync(sender(reception));
    const hugeMs = Date.now() - tHuge;
    console.log(`[qa26] server sync 100 payments: ${hugeMs}ms (${(hugeMs / 100).toFixed(1)}ms/op)`);
    assert.equal(s9.synced, 100, JSON.stringify(s9));
    assert.equal((await cnt('payments')) - payH0, 100);
  } finally { await close(); }
});
