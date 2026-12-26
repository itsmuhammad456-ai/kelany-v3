// وضع عدم الاتصال للريسبشن — extreme tests (2026-12-23).
// Queue 20 ops, sync twice, room-taken conflict, payment duplicate
// prevention. The fake server below mirrors runIdempotent semantics:
// same key+payload replays the stored response, never re-executes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OfflineQueue, memoryAdapter, offlineKindFor, backoffMs, classifySyncError,
  type OfflineOp
} from '../src/lib/offlineQueue.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const bookingBody = (roomId: number) => JSON.stringify({
  primaryGuestId: 7, currency: 'EGP',
  stays: [{ roomId, checkInDate: '2027-01-10', checkOutDate: '2027-01-12', adults: 2, children: 0 }]
});
const paymentBody = (bookingId: number, amount: number) => JSON.stringify({
  bookingId, parts: [{ currency: 'EGP', originalAmount: amount, paymentMethod: 'CASH', containerId: 1 }]
});

/** Fake idempotent server: counts REAL executions per key. */
function fakeServer(opts: { takenRooms?: Set<number> } = {}) {
  const executed = new Map<string, { body: string; response: unknown }>();
  const executions: string[] = [];
  const send = async (op: OfflineOp) => {
    const prior = executed.get(op.id);
    if (prior) {
      if (prior.body !== op.body) throw { status: 409, code: 'IDEMPOTENCY_CONFLICT', message: 'مفتاح مكرر' };
      return prior.response; // replay — no second booking/payment
    }
    const b = JSON.parse(op.body);
    if (op.kind === 'booking' && opts.takenRooms?.has(b.stays[0].roomId)) {
      throw { status: 409, code: 'OVERLAPPING_BOOKING', message: `غرفة ${b.stays[0].roomId} محجوزة بالفعل — اختر غرفة أو تواريخ تانية.` };
    }
    executions.push(op.id);
    const response = op.kind === 'booking' ? { bookingId: executions.length } : { payments: [1], dueAfter: 0 };
    executed.set(op.id, { body: op.body, response });
    return response;
  };
  return { send, executions };
}

test('only booking + payment POSTs are queueable', () => {
  assert.equal(offlineKindFor('POST', '/api/reservations/bookings'), 'booking');
  assert.equal(offlineKindFor('POST', '/api/payments/split'), 'payment');
  assert.equal(offlineKindFor('POST', '/api/payments'), 'payment');
  assert.equal(offlineKindFor('POST', '/api/expenses'), null);
  assert.equal(offlineKindFor('GET', '/api/reservations/bookings'), null);
  assert.equal(offlineKindFor('POST', '/api/reservations/bookings/5/status'), null);
});

test('EXTREME: queue 20 ops, sync, sync again — exactly 20 executions, queue empty', async () => {
  const q = new OfflineQueue(memoryAdapter());
  for (let i = 0; i < 10; i++) {
    await q.enqueue({ id: `bk-${i}`, kind: 'booking', method: 'POST', path: '/api/reservations/bookings', body: bookingBody(100 + i), now: 1000 + i });
    await q.enqueue({ id: `pay-${i}`, kind: 'payment', method: 'POST', path: '/api/payments/split', body: paymentBody(50 + i, 500), now: 2000 + i });
  }
  assert.equal((await q.list()).length, 20);
  const server = fakeServer();
  const s1 = await q.sync(server.send);
  assert.deepEqual([s1.synced, s1.conflicts, s1.failed, s1.remaining], [20, 0, 0, 0]);
  const s2 = await q.sync(server.send); // double-sync
  assert.equal(s2.synced, 0);
  assert.equal(server.executions.length, 20);
  assert.equal(new Set(server.executions).size, 20);
});

test('payment duplicate prevention: same key enqueued twice + replayed sync = one payment', async () => {
  const q = new OfflineQueue(memoryAdapter());
  const body = paymentBody(9, 1500);
  const a = await q.enqueue({ id: 'pay-dup', kind: 'payment', method: 'POST', path: '/api/payments/split', body });
  const b = await q.enqueue({ id: 'pay-dup', kind: 'payment', method: 'POST', path: '/api/payments/split', body });
  assert.equal(a.id, b.id);
  assert.equal((await q.list()).length, 1);
  // Same key, different amount must refuse — never silently merge money.
  await assert.rejects(
    q.enqueue({ id: 'pay-dup', kind: 'payment', method: 'POST', path: '/api/payments/split', body: paymentBody(9, 9999) }),
    /مختلفة/);
  const server = fakeServer();
  // Simulate: first attempt reached server, response lost, op still queued.
  await server.send((await q.list())[0]);
  const s = await q.sync(server.send); // replay with same key
  assert.equal(s.synced, 1);
  assert.equal(server.executions.length, 1); // paid exactly once
});

test('conflict: room taken meanwhile stays visible, later ops still sync, human requeue works', async () => {
  const q = new OfflineQueue(memoryAdapter());
  await q.enqueue({ id: 'bk-taken', kind: 'booking', method: 'POST', path: '/api/reservations/bookings', body: bookingBody(5), now: 1 });
  await q.enqueue({ id: 'pay-after', kind: 'payment', method: 'POST', path: '/api/payments/split', body: paymentBody(3, 200), now: 2 });
  const taken = new Set([5]);
  const server = fakeServer({ takenRooms: taken });
  const s = await q.sync(server.send);
  assert.deepEqual([s.synced, s.conflicts, s.remaining], [1, 1, 1]);
  const [op] = await q.list();
  assert.equal(op.status, 'conflict');
  assert.match(op.errorAr || '', /محجوزة بالفعل/);
  // Syncing again does NOT retry or drop the conflict silently.
  const s2 = await q.sync(server.send);
  assert.equal(s2.synced, 0);
  assert.equal((await q.list()).length, 1);
  // Human decision: room freed -> requeue -> syncs.
  taken.delete(5);
  await q.requeue('bk-taken');
  const s3 = await q.sync(server.send);
  assert.equal(s3.synced, 1);
  assert.equal((await q.list()).length, 0);
});

test('transient failure: backoff, FIFO stop, no loss; 4xx kept as failed with Arabic reason', async () => {
  const q = new OfflineQueue(memoryAdapter());
  await q.enqueue({ id: 'a', kind: 'booking', method: 'POST', path: '/api/reservations/bookings', body: bookingBody(1), now: 1 });
  await q.enqueue({ id: 'b', kind: 'booking', method: 'POST', path: '/api/reservations/bookings', body: bookingBody(2), now: 2 });
  let calls = 0;
  const down = async () => { calls++; throw { status: 0, code: 'NETWORK_ERROR', message: 'down' }; };
  const s = await q.sync(down, () => 10_000);
  assert.equal(calls, 1); // stopped at first op, order preserved
  assert.equal(s.stoppedForRetry, true);
  const ops = await q.list();
  assert.equal(ops.length, 2);
  assert.equal(ops[0].attempts, 1);
  assert.ok((ops[0].nextRetryAt || 0) > 10_000);
  // Not yet due: sync is a no-op.
  const sEarly = await q.sync(down, () => 10_500);
  assert.equal(sEarly.synced, 0);
  assert.equal(calls, 1);
  // Backoff grows and caps.
  assert.ok(backoffMs(3) > backoffMs(1));
  assert.ok(backoffMs(30) <= 60_500);
  assert.equal(classifySyncError(409, 'OVERLAPPING_BOOKING'), 'conflict');
  assert.equal(classifySyncError(422, 'VALIDATION_ERROR'), 'failed');
  assert.equal(classifySyncError(500, ''), 'retry');
  assert.equal(classifySyncError(0, ''), 'retry');
});

test('concurrent sync calls share one run (online event + timer + tap)', async () => {
  const q = new OfflineQueue(memoryAdapter());
  for (let i = 0; i < 5; i++) {
    await q.enqueue({ id: `c-${i}`, kind: 'payment', method: 'POST', path: '/api/payments/split', body: paymentBody(i + 1, 100), now: i });
  }
  const server = fakeServer();
  const slow = async (op: OfflineOp) => { await new Promise((r) => setTimeout(r, 5)); return server.send(op); };
  const [s1, s2, s3] = await Promise.all([q.sync(slow), q.sync(slow), q.sync(slow)]);
  assert.equal(s1.synced + s2.synced + s3.synced >= 5, true);
  assert.equal(server.executions.length, 5);
});

test('queue survives reload (storage round-trip keeps keys + status)', async () => {
  const adapter = memoryAdapter();
  const q1 = new OfflineQueue(adapter);
  await q1.enqueue({ id: 'persist-1', kind: 'booking', method: 'POST', path: '/api/reservations/bookings', body: bookingBody(8) });
  const q2 = new OfflineQueue(adapter); // "reloaded" app
  const ops = await q2.list();
  assert.equal(ops.length, 1);
  assert.equal(ops[0].id, 'persist-1');
  assert.match(ops[0].labelAr, /حجز جديد/);
});

test('wiring: api queues with pre-generated key, banner text, server idempotency on both routes', () => {
  const api = fs.readFileSync(path.join(ROOT, 'src/lib/api.ts'), 'utf8');
  assert.match(api, /غير متصل — العملية اتحفظت على الجهاز/);
  assert.match(api, /offlineQueue\.enqueue/);
  assert.match(api, /'Idempotency-Key': op\.id/);
  const banner = fs.readFileSync(path.join(ROOT, 'src/components/OfflineQueueBanner.tsx'), 'utf8');
  assert.match(banner, /غير متصل — العمليات محفوظة وهتتزامن/);
  assert.match(banner, /addEventListener\('online'/);
  assert.match(banner, /HelpTip/);
  const pms = fs.readFileSync(path.join(ROOT, 'server/routes/pmsRoutes.ts'), 'utf8');
  assert.match(pms, /post\('\/reservations\/bookings'[\s\S]{0,600}runIdempotent/);
  const fin = fs.readFileSync(path.join(ROOT, 'server/routes/financeRoutes.ts'), 'utf8');
  assert.match(fin, /post\('\/payments\/split'[\s\S]{0,1500}runIdempotent/);
});
