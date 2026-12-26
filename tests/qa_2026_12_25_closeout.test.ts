import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { getDb as getUnifiedDb, withTransaction } from '../server/db/database.ts';
import { DayClosedError, runWithDayGuard } from '../server/db/dayLockGuard.ts';
import { setupWebSocket } from '../server/ws.ts';

/**
 * QA 2026-12-25 closeout — regression proof for the three stale
 * fixtures and the day-close race fix:
 * 1. approvals_detail FX: seed booking 1 is CHANNEL_COLLECTED; the
 *    double-collect guard must still refuse a guest payment above
 *    guestDue (the fixture moved to a direct booking, guard intact).
 * 2. shifts S9b: reception uses the scoped container picker
 *    (migration 069), full list with balances stays cash.view-only.
 * 3. bulk B20-6: opening watermarks exclude pre-open seed movements
 *    from expected cash (no double-count of the opening balance).
 * 4. Day-close race: middleware check -> close commits -> money
 *    transaction must re-check under the shared day lock and refuse
 *    DAY_CLOSED (SQLite seam here; Postgres advisory-lock wiring is
 *    asserted structurally — no real Postgres in this environment).
 * All data is synthetic seed/test data only.
 */

let bootN = 0;
async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-qa25-closeout-${Date.now()}-${bootN}.db`);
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

function makeApi(baseUrl: string) {
  return async (
    urlPath: string,
    options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
  ) => {
    const headers: Record<string, string> = { ...(options.headers || {}) };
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
type Api = ReturnType<typeof makeApi>;

async function loginAs(api: Api, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  return String(res.json.token);
}

const CONFIRM = { cashCounted: true, arrivalsReviewed: true, duesReviewed: true };

test('channel double-collect guard intact + reception picker scoped (fixtures 1+2)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const rec = await loginAs(api, 'reception');

    // Seed booking 1 is a DIRECT booking since the 2026-12-25 seed /
    // migration-078 fix (it used to inherit CHANNEL_COLLECTED). Flip
    // it to a channel-collected fixture explicitly: the guest then
    // owes only guestDue (direct extension + services) and paying
    // above it must refuse (QA 2026-12-26 fixture repair).
    await getUnifiedDb().prepare(
      "UPDATE bookings SET collection_mode = 'CHANNEL_COLLECTED' WHERE id = 1"
    ).run();
    await getUnifiedDb().prepare(
      "UPDATE stays SET collection_mode = 'CHANNEL_COLLECTED' WHERE booking_id = 1"
    ).run();
    const bk = await api('/api/reservations/bookings/1', { token: mgr });
    assert.equal(bk.status, 200, JSON.stringify(bk.json));
    const guestDue = Number(bk.json.financials.guestDue);
    assert.ok(Number.isFinite(guestDue) && guestDue >= 0, `guestDue=${guestDue}`);
    const over = await api('/api/payments', {
      method: 'POST', token: mgr, headers: { 'Idempotency-Key': 'qa25-over-guestdue' },
      body: { bookingId: 1, guestId: 1, cashBoxId: 2, paymentMethod: 'CASH', amount: guestDue + 1000, notes: 'qa25 guard probe' }
    });
    assert.equal(over.status, 409, JSON.stringify(over.json));
    assert.equal(over.json.error, 'CHANNEL_COLLECTED_DOUBLE_COLLECT');
    assert.match(String(over.json.message), /القناة/);

    // Reception: picker works without balances; full list stays 403.
    const full = await api('/api/cash/containers', { token: rec });
    assert.equal(full.status, 403, JSON.stringify(full.json));
    const picker = await api('/api/cash/containers/picker', { token: rec });
    assert.equal(picker.status, 200, JSON.stringify(picker.json));
    assert.ok(picker.json.containers.length > 0);
    for (const c of picker.json.containers) {
      assert.ok(!('current_balance' in c) && !('balance' in c) && !('portions' in c),
        `picker leaked a balance: ${JSON.stringify(c)}`);
    }
  } finally { await close(); }
});

test('close-old expected cash excludes pre-open seed movements (watermark, fixture 3)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const admin = await loginAs(api, 'admin');
    const open = await api('/api/shifts/open', {
      method: 'POST', token: rec, body: { shiftName: 'MORNING', openingCashCounted: 5000 }
    });
    assert.equal(open.status, 201, JSON.stringify(open.json));
    const shiftId = Number(open.json.shift.id);
    getDb().prepare("UPDATE fd_shifts SET shift_date = date('now','-1 day'), opened_at = datetime('now','-1 day') WHERE id = ?").run(shiftId);
    const res = await api('/api/shifts/close-old', {
      method: 'POST', token: admin,
      body: { closes: [{ shiftId, countedCash: 5000, ledgerNotes: 'qa25 watermark probe' }] }
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    // Seed +18000 OPENING movement predates the shift: expected is
    // the opening count alone, variance zero — never 23000.
    assert.equal(res.json.closed[0].expectedCash, 5000);
    assert.equal(res.json.closed[0].variance, 0);
  } finally { await close(); }
});

test('day-close race seam: guard context re-checks inside the transaction (SQLite)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const review = await api('/api/night-audit/review', { token: mgr });
    assert.equal(review.status, 200, JSON.stringify(review.json));
    const today = String(review.json.review.today);
    const pid = (getDb().prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id;

    // Middleware verified the day open, then the close commits
    // before the money transaction begins: the in-transaction
    // re-check must refuse and the write must never run.
    const closed = await api('/api/night-audit/close', {
      method: 'POST', token: mgr,
      body: { date: today, confirmations: CONFIRM, overrideReason: 'إقفال اختبار سباق الإقفال' }
    });
    assert.equal(closed.status, 200, JSON.stringify(closed.json));

    let wrote = false;
    await assert.rejects(
      runWithDayGuard({ propertyId: pid, date: today }, () =>
        withTransaction(async () => {
          wrote = true;
          await getUnifiedDb().prepare(
            "INSERT INTO buffet_sessions (property_id, session_date, meal_type, included_count, extra_count, notes, recorded_by) VALUES (?, ?, 'BREAKFAST', 0, 0, 'qa25 race probe', NULL)"
          ).run(pid, today);
        })
      ),
      (err: unknown) => err instanceof DayClosedError && (err as DayClosedError).code === 'DAY_CLOSED'
    );
    assert.equal(wrote, false, 'money write must not run after the day closed');
    const rows = getDb().prepare("SELECT COUNT(*) AS c FROM buffet_sessions WHERE notes = 'qa25 race probe'").get() as { c: number };
    assert.equal(rows.c, 0);

    // A guarded HTTP money route after the close is refused too.
    const buffet = await loginAs(api, 'buffet');
    const late = await api('/api/fb/buffet', {
      method: 'POST', token: buffet, body: { sessionDate: today, mealType: 'DINNER', includedCount: 1, extraCount: 0 }
    });
    assert.equal(late.status, 409, JSON.stringify(late.json));
    assert.equal(late.json.error, 'DAY_CLOSED');
  } finally { await close(); }
});

test('concurrent close x guarded money: every movement lands before close or refuses DAY_CLOSED', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const buffet = await loginAs(api, 'buffet');
    const review = await api('/api/night-audit/review', { token: mgr });
    const today = String(review.json.review.today);

    const attempts = Array.from({ length: 6 }, (_, i) =>
      api('/api/fb/buffet', {
        method: 'POST', token: buffet,
        body: { sessionDate: today, mealType: 'LUNCH', includedCount: i, extraCount: 0, notes: `qa25-race-${i}` }
      })
    );
    const [closeRes, ...money] = await Promise.all([
      api('/api/night-audit/close', {
        method: 'POST', token: mgr,
        body: { date: today, confirmations: CONFIRM, overrideReason: 'إقفال متزامن لاختبار السباق' }
      }),
      ...attempts
    ]);
    assert.equal(closeRes.status, 200, JSON.stringify(closeRes.json));
    let landed = 0;
    for (const m of money) {
      if (m.status === 201) landed += 1;
      else {
        assert.equal(m.status, 409, JSON.stringify(m.json));
        assert.equal(m.json.error, 'DAY_CLOSED', JSON.stringify(m.json));
      }
    }
    const rows = getDb().prepare("SELECT COUNT(*) AS c FROM buffet_sessions WHERE notes LIKE 'qa25-race-%'").get() as { c: number };
    assert.equal(rows.c, landed, 'rows in DB must equal accepted movements — none slipped in after close');
  } finally { await close(); }
});

test('Postgres advisory-lock wiring is present on both sides (structural; no PG here)', () => {
  const guard = fs.readFileSync(path.resolve('server/db/dayLockGuard.ts'), 'utf8');
  assert.match(guard, /pg_advisory_xact_lock_shared\(\?, \?\)/, 'money side takes the shared xact lock');
  assert.match(guard, /pg_advisory_xact_lock\(\?, \?\)/, 'close side takes the exclusive xact lock');
  assert.ok(!/pg_advisory_lock\(|pg_advisory_lock_shared\(/.test(guard),
    'no session advisory locks (transaction-pooler unsafe)');

  const dayLock = fs.readFileSync(path.resolve('server/services/dayLockService.ts'), 'utf8');
  assert.match(dayLock, /await lockDayShared\(db, propertyId\);[\s\S]*?lockingClose/,
    'assertDayOpen locks shared before checking');
  assert.match(dayLock, /runWithDayGuard\(/, 'middleware carries the guard into the handler transaction');

  const database = fs.readFileSync(path.resolve('server/db/database.ts'), 'utf8');
  assert.match(database, /assertDayStillOpenInTx\(getDb\(\), guard\)/,
    'withTransaction re-checks under the lock at BEGIN');

  const nightAudit = fs.readFileSync(path.resolve('server/services/nightAuditService.ts'), 'utf8');
  const closeBody = nightAudit.slice(nightAudit.indexOf('export async function closeNightAudit'));
  assert.ok(closeBody.indexOf('lockDayExclusive') < closeBody.indexOf('nightAuditReview(db'),
    'close takes the exclusive lock before freezing the review');
  const reopenBody = nightAudit.slice(nightAudit.indexOf('export async function reopenNightAudit'));
  assert.ok(reopenBody.indexOf('lockDayExclusive') < reopenBody.indexOf('getNightAudit(db'),
    'reopen takes the exclusive lock before reading the row');
});
