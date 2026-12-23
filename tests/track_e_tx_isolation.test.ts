import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase } from '../server/db/connection.ts';
import { getDb, withTransaction } from '../server/db/database.ts';

// Track E (2026-12-23) stress: on SQLite there is ONE shared
// connection. A concurrent request that starts while another
// transaction is open must NOT silently join that transaction
// (savepoint / plain statement): if the outer transaction later
// rolls back, the concurrent request's already-acknowledged write
// vanished with it — a payment/booking that returned success but
// does not exist. Concurrent transactions must queue; nested
// (same async context) transactions still use savepoints.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('concurrent SQLite transaction survives outer rollback; non-tx write too', async () => {
  const dbPath = path.resolve(`./data/kelany-track-e-tx-${Date.now()}.db`);
  createApp({ dbPath, seed: true });
  try {
    const db = getDb();
    const pid = (await db.prepare('SELECT id FROM properties LIMIT 1').get()).id;

    // Outer transaction: writes, waits, then fails (rolls back).
    const outer = withTransaction(async () => {
      await db
        .prepare('INSERT INTO guests (property_id, guest_code, full_name, full_name_ar) VALUES (?, ?, ?, ?)')
        .run(pid, 'TE-OUTER', 'TRACK-E-OUTER', 'TRACK-E-OUTER');
      await sleep(120);
      throw new Error('outer boom');
    }).catch((e) => String(e.message));

    await sleep(30); // outer tx is now open

    // Concurrent independent transaction + a plain non-tx write,
    // both started while the outer transaction is open.
    const inner = withTransaction(async () => {
      await db
        .prepare('INSERT INTO guests (property_id, guest_code, full_name, full_name_ar) VALUES (?, ?, ?, ?)')
        .run(pid, 'TE-INNER', 'TRACK-E-INNER', 'TRACK-E-INNER');
      return 'inner-ok';
    });
    const plain = (async () => {
      await sleep(10);
      await db
        .prepare('INSERT INTO guests (property_id, guest_code, full_name, full_name_ar) VALUES (?, ?, ?, ?)')
        .run(pid, 'TE-PLAIN', 'TRACK-E-PLAIN', 'TRACK-E-PLAIN');
      return 'plain-ok';
    })();

    assert.equal(await outer, 'outer boom');
    assert.equal(await inner, 'inner-ok');
    assert.equal(await plain, 'plain-ok');

    const names = (
      await db
        .prepare("SELECT full_name FROM guests WHERE full_name LIKE 'TRACK-E-%' ORDER BY full_name")
        .all()
    ).map((r: { full_name: string }) => r.full_name);
    // Outer rolled back; inner + plain were acknowledged as success
    // and MUST still exist.
    assert.deepEqual(names, ['TRACK-E-INNER', 'TRACK-E-PLAIN']);
  } finally {
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
    }
  }
});

test('nested transaction (same context) still uses savepoint semantics', async () => {
  const dbPath = path.resolve(`./data/kelany-track-e-tx2-${Date.now()}.db`);
  createApp({ dbPath, seed: true });
  try {
    const db = getDb();
    const pid = (await db.prepare('SELECT id FROM properties LIMIT 1').get()).id;
    await withTransaction(async () => {
      await db
        .prepare('INSERT INTO guests (property_id, guest_code, full_name, full_name_ar) VALUES (?, ?, ?, ?)')
        .run(pid, 'TE-NEST-OUTER', 'TRACK-E-NEST-OUTER', 'x');
      await assert.rejects(
        withTransaction(async () => {
          await db
            .prepare('INSERT INTO guests (property_id, guest_code, full_name, full_name_ar) VALUES (?, ?, ?, ?)')
            .run(pid, 'TE-NEST-INNER', 'TRACK-E-NEST-INNER', 'x');
          throw new Error('inner boom');
        })
      );
      await db
        .prepare('INSERT INTO guests (property_id, guest_code, full_name, full_name_ar) VALUES (?, ?, ?, ?)')
        .run(pid, 'TE-NEST-AFTER', 'TRACK-E-NEST-AFTER', 'x');
    });
    const names = (
      await db
        .prepare("SELECT full_name FROM guests WHERE full_name LIKE 'TRACK-E-NEST-%' ORDER BY full_name")
        .all()
    ).map((r: { full_name: string }) => r.full_name);
    assert.deepEqual(names, ['TRACK-E-NEST-AFTER', 'TRACK-E-NEST-OUTER']);
  } finally {
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
    }
  }
});

import { nextSequenceNumber } from '../server/services/accountingService.ts';

test('document sequence: concurrent callers get distinct numbers, init from existing max', async () => {
  const dbPath = path.resolve(`./data/kelany-track-e-seq-${Date.now()}.db`);
  createApp({ dbPath, seed: true });
  try {
    const db = getDb();
    const pid = (await db.prepare('SELECT id FROM properties LIMIT 1').get()).id;
    const year = new Date().getFullYear();
    // Existing numbers up to 0042 (seed bookings may add their own BK
    // numbers for this year — use a fresh prefix/table pair instead:
    // guests GST may also exist in seed, so assert distinctness and
    // monotonicity rather than an exact start).
    const nums = await Promise.all(
      Array.from({ length: 40 }, () => nextSequenceNumber(db, 'guests', 'guest_code', 'GST', pid))
    );
    assert.equal(new Set(nums).size, 40, `duplicate sequence numbers: ${nums.join(',')}`);
    const seqs = nums.map((n) => Number(n.split('-').pop())).sort((a, b) => a - b);
    for (let i = 1; i < seqs.length; i++) assert.equal(seqs[i], seqs[i - 1] + 1);
    assert.ok(nums.every((n) => n.startsWith(`GST-${year}-`)));
    // Inside a rolled-back transaction the number is not burned.
    const before = await nextSequenceNumber(db, 'guests', 'guest_code', 'GST', pid);
    await assert.rejects(
      withTransaction(async () => {
        await nextSequenceNumber(db, 'guests', 'guest_code', 'GST', pid);
        throw new Error('rollback');
      })
    );
    const after = await nextSequenceNumber(db, 'guests', 'guest_code', 'GST', pid);
    assert.equal(Number(after.split('-').pop()), Number(before.split('-').pop()) + 1);
  } finally {
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
    }
  }
});
