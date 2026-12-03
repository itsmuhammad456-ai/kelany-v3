import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { initDatabase, runMigrations, closeDatabase } from '../server/db/connection.ts';
import { ALL_MIGRATIONS } from '../server/db/migrations/index.ts';
import { seedDatabase } from '../server/db/seed.ts';
import { createApp } from '../server/index.ts';

/**
 * Migration 040 regression — FOREIGN KEY constraint failed on a real DB.
 *
 * Root cause: 040 rebuilds four tables (CREATE *_new + copy + DROP +
 * RENAME) and toggled `PRAGMA foreign_keys=OFF` inside `up()` — but
 * runMigrations wraps every migration in a transaction, and SQLite
 * documents that `PRAGMA foreign_keys` is a no-op inside a
 * transaction. Enforcement stayed ON, so DROP-ing a parent table
 * with live child rows (payments.approval_request_id ->
 * approval_requests) failed. The fix disables FK enforcement OUTSIDE
 * the transaction (Migration.needsForeignKeysOff, handled in
 * runMigrations). 041 has the same rebuild pattern for
 * laundry_orders/tour_bookings and carries the same flag.
 *
 * This test reproduces the user's exact scenario: a DB migrated to
 * 039, seeded (payment + approval request linked to each other, plus
 * a laundry order + item and a tour booking), then migrations 040+041
 * run on top of the live rows. Before the fix it failed with
 * `FOREIGN KEY constraint failed` and 040 stayed unapplied; after
 * the fix 040+041 apply, the data is untouched, foreign_key_check is
 * empty, FK enforcement is back ON, and the server boots on the DB.
 */

let n = 0;

function freshDbPath(): string {
  n += 1;
  return path.resolve(`./data/kelany-mig040-fk-${Date.now()}-${n}.db`);
}

function unlinkDb(dbPath: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(dbPath + suffix)) {
      try {
        fs.unlinkSync(dbPath + suffix);
      } catch {
        // ignore cleanup race
      }
    }
  }
}

/** Build the user's scenario: 001-039 + seed + extra linked rows. */
function buildLinkedRowsDb(dbPath: string) {
  const db = initDatabase(dbPath);
  runMigrations(
    db,
    ALL_MIGRATIONS.filter((m) => m.id < '040')
  );
  seedDatabase(db);
  // Seed gives: payment PAY-2026-0001 <-> approval APR-2026-0001
  // (payments.approval_request_id -> approval_requests). Add a
  // laundry order + item and a tour booking for 041's rebuilds.
  const svc = db.prepare("SELECT id FROM laundry_services WHERE code='LND-SHIRT'").get() as { id: number };
  const tour = db.prepare('SELECT id FROM tours LIMIT 1').get() as { id: number };
  const lo = db
    .prepare(
      `INSERT INTO laundry_orders (property_id, order_number, received_date, expected_delivery_date, total_amount, billing_mode)
       VALUES (1, 'LND-2026-0001', '2026-12-03', '2026-12-04', 65, 'ROOM_CHARGE')`
    )
    .run();
  db.prepare(
    `INSERT INTO laundry_order_items (laundry_order_id, laundry_service_id, item_description, quantity, unit_price, line_total)
     VALUES (?, ?, 'قميص', 1, 65, 65)`
  ).run(Number(lo.lastInsertRowid), svc.id);
  db.prepare(
    `INSERT INTO tour_bookings (property_id, tour_booking_number, tour_id, tour_date, customer_name, total_amount, billing_mode)
     VALUES (1, 'TR-2026-0001', ?, '2026-12-04', 'ضيف تجريبي', 1450, 'ROOM_CHARGE')`
  ).run(tour.id);
  return db;
}

function countRows(db: ReturnType<typeof initDatabase>, table: string): number {
  return (db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
}

function tableSql(db: ReturnType<typeof initDatabase>, table: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as
    | { sql: string }
    | undefined;
  return row?.sql || '';
}

test('040+041 apply on a DB with linked rows; data intact; FK check clean; server boots', async () => {
  const dbPath = freshDbPath();
  let server: http.Server | null = null;
  try {
    const db = buildLinkedRowsDb(dbPath);
    const before = {
      payments: countRows(db, 'payments'),
      approval_requests: countRows(db, 'approval_requests'),
      laundry_orders: countRows(db, 'laundry_orders'),
      laundry_order_items: countRows(db, 'laundry_order_items'),
      tour_bookings: countRows(db, 'tour_bookings'),
    };
    assert.equal(before.payments, 1, 'seed payment present');
    assert.equal(before.approval_requests, 1, 'seed approval request present');
    assert.equal(before.laundry_order_items, 1, 'seeded laundry item present');

    // The exact step that failed on the user's machine.
    const applied = runMigrations(db, ALL_MIGRATIONS);
    assert.ok(applied.includes('040'), '040 applied');
    assert.ok(applied.includes('041'), '041 applied');

    // Data untouched by the rebuilds.
    for (const [table, count] of Object.entries(before)) {
      assert.equal(countRows(db, table), count, `${table} rows unchanged`);
    }
    // Linked rows still resolve.
    const linked = db
      .prepare('SELECT p.approval_request_id AS ar FROM payments p WHERE p.payment_number=?')
      .get('PAY-2026-0001') as { ar: number };
    assert.ok(linked.ar > 0, 'payment still points at its approval request');
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS c FROM approval_requests WHERE id=?').get(linked.ar) as { c: number }).c,
      1,
      'linked approval request still exists'
    );

    // New states accepted + FK integrity clean + enforcement back ON.
    for (const table of ['approval_requests', 'payments', 'expenses', 'employee_advances']) {
      assert.ok(tableSql(db, table).includes("'REVERSED'"), `${table} CHECK accepts REVERSED`);
    }
    for (const table of ['laundry_orders', 'tour_bookings']) {
      assert.ok(tableSql(db, table).includes("'GUEST_CREDIT'"), `${table} CHECK accepts GUEST_CREDIT`);
    }
    assert.ok(tableSql(db, 'guest_credit_transactions').length > 0, '041 table created');
    const violations = db.prepare('PRAGMA foreign_key_check').all();
    assert.deepEqual(violations, [], 'foreign_key_check is empty');
    const fk = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
    assert.equal(fk.foreign_keys, 1, 'foreign_keys back ON after migrations');
    closeDatabase();

    // The server must boot on the migrated DB (the user's blocked step).
    const app = createApp({ dbPath, seed: false });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/health`);
    assert.equal(res.status, 200, 'health 200');
    const body = (await res.json()) as { status: string };
    assert.equal(body.status, 'ok', 'health ok');
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    closeDatabase();
    unlinkDb(dbPath);
  }
});

test('re-running migrations is a no-op and leaves FK enforcement ON', async () => {
  const dbPath = freshDbPath();
  try {
    const db = buildLinkedRowsDb(dbPath);
    const applied = runMigrations(db, ALL_MIGRATIONS);
    assert.ok(applied.includes('040') && applied.includes('041'), '040+041 applied');
    const again = runMigrations(db, ALL_MIGRATIONS);
    assert.deepEqual(again, [], 'second run applies nothing');
    const fk = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number };
    assert.equal(fk.foreign_keys, 1, 'foreign_keys ON after re-run');
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [], 'foreign_key_check empty');
  } finally {
    closeDatabase();
    unlinkDb(dbPath);
  }
});
