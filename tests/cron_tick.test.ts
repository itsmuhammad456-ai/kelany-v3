import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { emitNotification } from '../server/services/notificationService.ts';
import { runCronTick, cairoDateOf } from '../server/services/cronService.ts';
import { shouldRunBriefingAt } from '../server/services/proactiveBriefingService.ts';

/**
 * Vercel batch 4 acceptance tests: the CRON_SECRET-gated,
 * cadence-agnostic cron tick.
 *
 * - Auth: no CRON_SECRET -> 503 (never open, local or Vercel);
 *   missing/wrong Bearer -> 401; correct -> 200 (GET and POST,
 *   Vercel Cron sends GET).
 * - Due windows use the Africa/Cairo wall clock via an injected
 *   clock: the 08:00 briefing fires at 06:00 UTC in winter (UTC+2)
 *   and 05:00 UTC in summer (UTC+3, Egypt DST), never before 08:00
 *   Cairo, so a fixed UTC cron schedule is absorbed safely.
 * - Idempotency: a second tick in the same window creates no new
 *   notification rows, sends no second push, closes no second
 *   attendance session; cron_runs records the window + run count.
 * - Push drain runs inside the tick (mocked sender, no network):
 *   urgent/routed types push once, bell-only briefing never pushes.
 *
 * The fire-and-forget drain after emit is disabled; the tick drains
 * manually with the fake sender, exactly like the serverless path.
 */

process.env.KELANY_DISABLE_PUSH_DRAIN = '1';

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-cron-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try {
          fs.unlinkSync(dbPath + suffix);
        } catch {
          // ignore cleanup race
        }
      }
    }
  };
  return { baseUrl, close };
}

async function login(baseUrl: string, username: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'Kelany@2026' })
  });
  assert.equal(res.status, 200, `login ${username}`);
  const body = (await res.json()) as { token: string };
  return body.token;
}

test('1. cron auth: unset secret refuses (503), wrong/missing Bearer 401, correct secret 200 on GET and POST', async () => {
  const { baseUrl, close } = await bootFresh();
  const prevSecret = process.env.CRON_SECRET;
  try {
    delete process.env.CRON_SECRET;
    const unset = await fetch(`${baseUrl}/api/cron/tick`);
    assert.equal(unset.status, 503, 'no CRON_SECRET -> endpoint stays closed');
    const unsetBody = (await unset.json()) as { error: string };
    assert.equal(unsetBody.error, 'CRON_NOT_CONFIGURED');

    process.env.CRON_SECRET = 'test-cron-secret-0123456789';
    const noHeader = await fetch(`${baseUrl}/api/cron/tick`);
    assert.equal(noHeader.status, 401, 'missing Bearer -> 401');

    const wrong = await fetch(`${baseUrl}/api/cron/tick`, {
      headers: { Authorization: 'Bearer wrong-secret-value-000000' }
    });
    assert.equal(wrong.status, 401, 'wrong Bearer -> 401');

    const okGet = await fetch(`${baseUrl}/api/cron/tick`, {
      headers: { Authorization: 'Bearer test-cron-secret-0123456789' }
    });
    assert.equal(okGet.status, 200, 'Vercel Cron GET with secret -> 200');
    const okBody = (await okGet.json()) as { ok: boolean; properties: unknown[] };
    assert.equal(okBody.ok, true);
    assert.ok(okBody.properties.length >= 1, 'tick reports per-property results');

    const okPost = await fetch(`${baseUrl}/api/cron/tick`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-cron-secret-0123456789' }
    });
    assert.equal(okPost.status, 200, 'external pinger POST with secret -> 200');
  } finally {
    if (prevSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = prevSecret;
    await close();
  }
});

test('2. Cairo due windows across DST: briefing never before 08:00 Cairo, once per day', async () => {
  const { close } = await bootFresh();
  try {
    const db = getDb();
    const briefingCount = async (date: string) =>
      (
        (await db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM notifications WHERE category = 'MORNING_BRIEFING' AND dedup_key LIKE ?`
          )
          .get(`MORNING_BRIEFING:${date}:%`)) as { cnt: number }
      ).cnt;

    // Pure window checks (the local 60s scheduler shares this logic —
    // local behaviour unchanged).
    assert.equal(shouldRunBriefingAt('Africa/Cairo', new Date('2026-12-17T06:00:00Z')), true, 'winter 08:00 Cairo');
    assert.equal(shouldRunBriefingAt('Africa/Cairo', new Date('2026-12-17T05:59:00Z')), false, 'winter 07:59 Cairo');
    assert.equal(shouldRunBriefingAt('Africa/Cairo', new Date('2026-07-15T05:00:00Z')), true, 'summer 08:00 Cairo (DST)');
    assert.equal(shouldRunBriefingAt('Africa/Cairo', new Date('2026-07-15T06:00:00Z')), false, 'summer 09:00 Cairo is past the local window');
    assert.equal(cairoDateOf(new Date('2026-12-17T22:30:00Z')), '2026-12-18', 'Cairo date rolls at 22:00 UTC in winter');

    // Winter: 05:30 UTC = 07:30 Cairo — too early, no briefing.
    const early = await runCronTick(db, { now: new Date('2026-12-17T05:30:00Z') });
    assert.equal(early.properties[0].cairoDate, '2026-12-17');
    assert.equal(await briefingCount('2026-12-17'), 0, 'no briefing before 08:00 Cairo');

    // Winter: 06:00 UTC = 08:00 Cairo — the vercel.json schedule.
    const due = await runCronTick(db, { now: new Date('2026-12-17T06:00:00Z') });
    assert.ok(due.properties[0].digestsCreated.includes('MORNING_BRIEFING'), 'briefing delivered at 08:00 Cairo');
    const afterDue = await briefingCount('2026-12-17');
    assert.ok(afterDue >= 1, 'briefing rows exist (one per role)');

    // Duplicate tick in the same window: no new rows anywhere.
    const totalBefore = (
      (await db.prepare('SELECT COUNT(*) AS cnt FROM notifications').get()) as { cnt: number }
    ).cnt;
    const again = await runCronTick(db, { now: new Date('2026-12-17T06:15:00Z') });
    assert.equal(again.ok, true);
    assert.equal(await briefingCount('2026-12-17'), afterDue, 'second tick adds no briefing rows');
    const totalAfter = (
      (await db.prepare('SELECT COUNT(*) AS cnt FROM notifications').get()) as { cnt: number }
    ).cnt;
    assert.equal(totalAfter, totalBefore, 'second tick creates no duplicate notifications');

    // cron_runs recorded the window and counted every invocation.
    const run = (await db
      .prepare(`SELECT run_count, detail FROM cron_runs WHERE job = 'digests' AND window_key = '2026-12-17'`)
      .get()) as { run_count: number; detail: string } | undefined;
    assert.ok(run, 'cron_runs row for the digests window');
    assert.equal(Number(run.run_count), 3, 'three ticks recorded for the window');

    // Summer DST: 05:00 UTC = 08:00 Cairo — briefing due an hour
    // earlier in UTC; the fixed 06:00 UTC cron lands 09:00 Cairo,
    // still same-day and deduped, never early.
    const summer = await runCronTick(db, { now: new Date('2026-07-15T05:00:00Z') });
    assert.ok(summer.properties[0].digestsCreated.includes('MORNING_BRIEFING'), 'summer briefing at 08:00 Cairo');
    assert.ok((await briefingCount('2026-07-15')) >= 1);
  } finally {
    await close();
  }
});

test('3. tick drains push once (mocked sender) and auto-checks-out open attendance once', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const db = getDb();
    const rec = await login(baseUrl, 'reception');
    const sub = await fetch(`${baseUrl}/api/notifications/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${rec}` },
      body: JSON.stringify({
        endpoint: 'https://fcm.googleapis.com/fcm/send/ep-cron-rec',
        keys: { p256dh: 'p256dh-cron', auth: 'auth-cron' },
        deviceName: 'هاتف الاستقبال',
        deviceType: 'phone'
      })
    });
    assert.equal(sub.status, 201, 'reception phone subscribed');

    // A routed (push) notification sitting in the outbox, as if the
    // emitting instance froze before its fire-and-forget drain ran.
    const ids = await emitNotification(db, {
      propertyId: 1,
      type: 'COLLECTION_DUE_TODAY',
      audience: { roleCode: 'RECEPTIONIST' },
      titleAr: 'تحصيل مستحق',
      titleEn: 'Collection due',
      bodyAr: 'غرفة 201 عليها تحصيل النهاردة',
      bodyEn: 'Room 201 has collection due today',
      dedupKey: 'CRON_TEST_COLLECTION:2026-12-17'
    });
    assert.equal(ids.length, 1);

    // An employee who never checked out yesterday (Cairo).
    const emp = (await db
      .prepare('SELECT id FROM employees WHERE property_id = 1 AND is_active = ? ORDER BY id LIMIT 1')
      .get(true)) as { id: number } | undefined;
    assert.ok(emp, 'seed has an active employee');
    await db
      .prepare(
        `INSERT INTO attendance_events (property_id, employee_id, event_at, event_date, event_type, method)
         VALUES (1, ?, '2026-12-16T06:00:00.000Z', '2026-12-16', 'IN', 'MANUAL')`
      )
      .run(emp.id);

    const sent: Array<{ endpoint: string; payload: string }> = [];
    const fakeSender = async (
      subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
      payload: string
    ) => {
      sent.push({ endpoint: subscription.endpoint, payload });
    };

    const now = new Date('2026-12-17T06:00:00Z'); // 08:00 Cairo
    const tick = await runCronTick(db, { now, sender: fakeSender });
    assert.equal(tick.ok, true);
    assert.equal(tick.pushPendingAfter, 0, 'outbox fully drained by the tick');
    assert.equal(sent.length, 1, 'exactly one push sent');
    assert.equal(sent[0].endpoint, 'https://fcm.googleapis.com/fcm/send/ep-cron-rec');
    assert.equal(tick.properties[0].autoCheckoutClosed, 1, 'open session auto-closed');

    const out = (await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM attendance_events WHERE employee_id = ? AND event_type = 'OUT' AND notes = 'AUTO_CHECKOUT'`
      )
      .get(emp.id)) as { cnt: number };
    assert.equal(out.cnt, 1, 'one AUTO_CHECKOUT OUT event recorded');

    // Second tick, same window: nothing sends or closes twice.
    const tick2 = await runCronTick(db, { now, sender: fakeSender });
    assert.equal(sent.length, 1, 'no second push on duplicate tick');
    assert.equal(tick2.properties[0].autoCheckoutClosed, 0, 'no second auto-checkout');
    assert.equal(tick2.pushPendingAfter, 0);
  } finally {
    await close();
  }
});
