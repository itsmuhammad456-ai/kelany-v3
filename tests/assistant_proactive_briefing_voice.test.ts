import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import {
  runMorningBriefing,
  shouldRunBriefingAt,
  buildMorningBriefingSummary,
  roleUser,
  MORNING_BRIEFING_ROLES
} from '../server/services/proactiveBriefingService.ts';
import { getDailyBriefing } from '../server/services/briefingAssistantService.ts';
import { fmtMoney, getHousekeepingData } from '../server/services/assistantService.ts';
import { getEffectiveChannel } from '../server/services/pushService.ts';
import { getDefaultChannel } from '../server/services/notificationRouting.ts';
import { todayInPropertyTimezone } from '../server/services/collectionService.ts';
import {
  getVoiceConsent,
  setVoiceConsent,
  isVoiceInputAvailable,
  startVoiceInput,
  VOICE_CONSENT_KEY
} from '../src/lib/voiceInput.ts';

/**
 * AI proactive 8am morning briefing + voice input acceptance tests
 * (wave-2 item 7 — LAST wave-2 item).
 *
 * Part 1 — the briefing: the same live numbers the «إيه أخبار النهاردة؟»
 * intent answers, delivered automatically as a bell-only notification
 * (never a phone push) at 08:00 in the property timezone, one row per
 * role, idempotent per day (date-scoped dedup key). Two triggers call
 * the same function: a 60s server timer (main block only — NOT started
 * by createApp, so no timer runs in these tests) and a catch-up inside
 * runNotificationDigests (first login after 08:00).
 *
 * Part 2 — voice input: the Web Speech API library. In node (no
 * window) it reports unavailable and startVoiceInput returns null;
 * consent helpers work against an injected fake storage.
 *
 * Every live test boots its own FRESH-SEED app+DB. Base currency EGP.
 * Seed facts (same as the briefing item): Khaled (BK-2026-0001 room
 * 101 CHECKED_IN, folio 5,400, one PENDING_APPROVAL payment of 2,000
 * → guestDue 3,400), Elena (BK-2026-0002 room 202 CONFIRMED), Tarek
 * (BK-2026-0003 room 201 CHECKED_IN, checkout today), one pending
 * approval APR-2026-0001 (payment 2,000 EGP).
 *
 * The deliberate non-answers under test, in one line each:
 * - before 08:00 Cairo nothing is emitted, even on repeated calls;
 * - a role without approvals.view (reception) gets NO approvals
 *   section at all — never a misleading zero;
 * - pending money is named as pending, never counted as collected;
 * - no salary figure (9500/7800/8500/7500) or salary word ever
 *   appears in any briefing row;
 * - the type is 'bell' for every role (including SYSTEM_ADMIN) via
 *   the same getEffectiveChannel the push drain uses — the briefing
 *   never reaches a phone;
 * - the digest catch-up is asserted deterministically from the REAL
 *   Cairo clock at run time (present iff now ≥ 08:00), so the test
 *   cannot flake with the time of day.
 */

const SALARY_LEAKS = ['9500', '7800', '8500', '7500', 'راتب', 'مرتب'];

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-pb-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  const { setupWebSocket } = await import('../server/ws.ts');
  setupWebSocket(server);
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
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, text, json: json as Record<string, any> | null };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username} should succeed: ${res.text}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json!.token);
}

/** Cairo wall-clock time for a given UTC instant (December = EET, UTC+2). */
function cairoDate(hour: number, minute = 0): Date {
  // 2026-12-09 08:00 Cairo == 06:00 UTC.
  return new Date(Date.UTC(2026, 11, 9, hour - 2, minute, 0));
}

async function briefingRows(dateISO: string): Promise<Array<Record<string, any>>> {
  // emitNotification stores the dedup key with a role suffix:
  // `MORNING_BRIEFING:<date>:R<ROLE>`.
  const db = getDb();
  return await db
    .prepare(
      `SELECT * FROM notifications WHERE category = 'MORNING_BRIEFING' AND dedup_key LIKE ? ORDER BY user_id`
    )
    .all(`MORNING_BRIEFING:${dateISO}:%`) as Array<Record<string, any>>;
}

test('1. Before 08:00 Cairo nothing is emitted, even on repeated calls', async () => {
  const { close } = await bootFresh();
  try {
    const db = getDb();
    const today = await todayInPropertyTimezone(db, 1);
    const r1 = await runMorningBriefing(db, 1, cairoDate(7, 30));
    assert.equal(r1.created, false, 'Nothing before 08:00');
    assert.deepEqual(r1.roles, []);
    const r2 = await runMorningBriefing(db, 1, cairoDate(7, 59));
    assert.equal(r2.created, false, 'Nothing at 07:59 either');
    assert.equal((await briefingRows(today)).length, 0, 'No briefing rows before 08:00');
  } finally {
    await close();
  }
});

test('2. At/after 08:00: one row per role, correct type/dedup/link/severity, idempotent', async () => {
  const { close } = await bootFresh();
  try {
    const db = getDb();
    const today = await todayInPropertyTimezone(db, 1);
    const res = await runMorningBriefing(db, 1, cairoDate(8, 30));
    assert.equal(res.created, true);
    assert.deepEqual([...res.roles].sort(), [...MORNING_BRIEFING_ROLES].sort());
    const rows = await briefingRows(today);
    assert.equal(rows.length, 3, `Expected 3 briefing rows, got ${rows.length}`);
    for (const row of rows) {
      assert.equal(row.category, 'MORNING_BRIEFING');
      assert.ok(
        String(row.dedup_key).startsWith(`MORNING_BRIEFING:${today}:R`),
        `Dedup key must be date-scoped per role, got ${row.dedup_key}`
      );
      assert.equal(row.link_route, '/assistant');
      assert.equal(row.entity_type, 'BRIEFING');
      assert.equal(row.entity_id, today);
      assert.equal(row.severity, 'info');
      assert.ok(String(row.title_ar).startsWith('إحاطة الصباح'), `Title should start with إحاطة الصباح, got ${row.title_ar}`);
      const data = JSON.parse(String(row.data_json || '{}')) as Record<string, unknown>;
      assert.equal(data.date, today);
    }
    // Idempotent: a second call the same day refreshes, never duplicates.
    const res2 = await runMorningBriefing(db, 1, cairoDate(9, 15));
    assert.equal(res2.created, true, 'Second call still reports the roles (refresh in place)');
    assert.equal((await briefingRows(today)).length, 3, 'Row count must stay 3 after a second call');
  } finally {
    await close();
  }
});

test('3. Bell-only for every role (the push drain skips it) — including SYSTEM_ADMIN', async () => {
  const { close } = await bootFresh();
  try {
    const db = getDb();
    for (const role of ['HOTEL_MANAGER', 'FRONT_DESK_MANAGER', 'RECEPTIONIST', 'SYSTEM_ADMIN']) {
      assert.equal(await getEffectiveChannel(db, 1, 'MORNING_BRIEFING', role), 'bell', `${role} must be bell-only`);
      assert.equal(getDefaultChannel(role, 'MORNING_BRIEFING'), 'bell', `${role} default must be bell`);
    }
  } finally {
    await close();
  }
});

test('4. Content matches the live briefing numbers (manager role)', async () => {
  const { close } = await bootFresh();
  try {
    const db = getDb();
    const today = await todayInPropertyTimezone(db, 1);
    const mgr = await roleUser(db, 1, 'HOTEL_MANAGER');
    assert.ok(mgr, 'Manager role user must build');
    const briefing = await getDailyBriefing(db, mgr, today);
    const summary = await buildMorningBriefingSummary(db, 1, today, 'HOTEL_MANAGER');
    assert.ok(summary, 'Manager summary must build');
    const data = summary.data as Record<string, unknown>;
    assert.equal(data.arrivals, briefing.arrivals ? briefing.arrivals.count : null);
    assert.equal(data.departures, briefing.departures ? briefing.departures.count : null);
    assert.equal(data.occupancyPct, briefing.occupancy ? briefing.occupancy.occupancyPct : null);
    assert.equal(data.expectedToday, briefing.collections ? briefing.collections.expectedToday : null);
    assert.equal(data.remaining, briefing.collections ? briefing.collections.remaining : null);
    assert.equal(data.overdueTotal, briefing.collections ? briefing.collections.overdueTotal : null);
    assert.equal(data.approvalsCount, briefing.approvals.count, 'Manager sees ALL pending approvals');
    const hk = await getHousekeepingData(db, 1);
    assert.equal(data.dirtyCount, hk.dirtyCount, 'Dirty rooms must match the housekeeping source');
    // Seed expectations (guard against a silently-changed seed).
    assert.ok(Number(data.arrivals) >= 1, 'Seed has at least one arrival today (Elena)');
    assert.ok(Number(data.departures) >= 1, 'Seed has at least one departure today (Tarek)');
    assert.equal(data.approvalsCount, 1, 'Seed has exactly one pending approval');
  } finally {
    await close();
  }
});

test('5. Reception: approvals section omitted entirely (never a misleading zero)', async () => {
  const { close } = await bootFresh();
  try {
    const db = getDb();
    const today = await todayInPropertyTimezone(db, 1);
    const summary = await buildMorningBriefingSummary(db, 1, today, 'RECEPTIONIST');
    assert.ok(summary, 'Reception summary must build');
    assert.equal(summary.data.approvalsCount, null, 'Reception data must carry no approvals count');
    assert.ok(!summary.bodyAr.includes('الموافقات'), `Reception body must not mention approvals, got: ${summary.bodyAr}`);
    assert.ok(!summary.bodyEn.includes('approvals'), 'Reception EN body must not mention approvals');
    // ...but the rest of the briefing is still there.
    assert.ok(summary.bodyAr.includes('الوصول'), 'Reception still gets arrivals');
    assert.ok(summary.bodyAr.includes('الغرف المتسخة'), 'Reception still gets dirty rooms');
  } finally {
    await close();
  }
});

test('6. Seed-only briefing: no salaries anywhere; pending figure matches the live source', async () => {
  const { close } = await bootFresh();
  try {
    const db = getDb();
    const today = await todayInPropertyTimezone(db, 1);
    await runMorningBriefing(db, 1, cairoDate(8, 30));
    const rows = await briefingRows(today);
    assert.equal(rows.length, 3);
    const mgr = await roleUser(db, 1, 'HOTEL_MANAGER');
    assert.ok(mgr, 'Manager role user must build');
    const briefing = await getDailyBriefing(db, mgr, today);
    for (const row of rows) {
      const hay = `${row.title_ar} ${row.body_ar} ${row.title_en} ${row.body_en} ${row.data_json}`;
      for (const leak of SALARY_LEAKS) {
        assert.ok(!hay.includes(leak), `Salary leak ${leak} in briefing row ${row.id}`);
      }
      const data = JSON.parse(String(row.data_json || '{}')) as Record<string, unknown>;
      // Seed truth: Khaled's 2,000 EGP pending payment sits on a booking
      // whose balance is NOT due today, so the collections monitor (and
      // therefore the briefing) reports 0 pending awaiting confirmation.
      // The figure must equal the live source exactly — never invented.
      assert.equal(
        data.pendingAwaitingConfirmation,
        briefing.collections ? briefing.collections.pendingAwaitingConfirmation : null,
        'Pending figure must match the live briefing source'
      );
    }
  } finally {
    await close();
  }
});

/** "Today" in the property timezone (Africa/Cairo), same as the server. */
function todayCairo(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
}

function addDaysISO(iso: string, n: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

async function seedUserId(username: string): Promise<number> {
  const db = getDb();
  const row = await db.prepare('SELECT id FROM users WHERE property_id = 1 AND username = ?').get(username) as { id: number };
  assert.ok(row, `seed user ${username} must exist`);
  return Number(row.id);
}

/** Plant a 4-night PER_DAY stay (check-in yesterday) and check it in. */
async function plantPerDayStay(api: ReturnType<typeof makeApi>, rec: string, today: string) {
  const checkIn = addDaysISO(today, -1);
  const checkOut = addDaysISO(checkIn, 4);
  const avail = await api(
    `/api/reservations/availability?checkInDate=${checkIn}&checkOutDate=${checkOut}`,
    { token: rec }
  );
  assert.equal(avail.status, 200, `Availability failed: ${JSON.stringify(avail.json)}`);
  const rooms = avail.json!.rooms as Array<{ id: number; room_number: string; base_rate?: number }>;
  assert.ok(rooms.length >= 1, 'Expected at least 1 available room');
  const room = rooms[0];
  const rate = Number(room.base_rate);
  assert.ok(rate > 0, 'Room has no base rate');
  const bk = await api('/api/reservations/bookings', {
    method: 'POST',
    token: rec,
    body: {
      primaryGuestId: 1,
      paymentSchedule: 'PER_DAY',
      stays: [{ roomId: room.id, checkInDate: checkIn, checkOutDate: checkOut, adults: 1, guestIds: [1] }]
    }
  });
  assert.equal(bk.status, 201, `Booking create failed: ${JSON.stringify(bk.json)}`);
  const bookingId = Number(bk.json!.bookingId);
  const stayId = Number((bk.json!.stays as Array<{ id: number }>)[0].id);
  const ci = await api(`/api/reservations/stays/${stayId}/check-in`, { method: 'POST', token: rec, body: {} });
  assert.equal(ci.status, 200, `Check-in failed: ${JSON.stringify(ci.json)}`);
  return { bookingId, stayId, roomNumber: room.room_number, rate };
}

test('6b. Planted pending: in-scope pending money is named as pending, never counted as collected', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const today = todayCairo();
    const stay = await plantPerDayStay(api, rec, today);
    // Record one night's worth as a PENDING_APPROVAL payment (same shape
    // as the seed's Khaled payment — a payments row, no approval row
    // needed for the finance sums).
    const db = getDb();
    await db.prepare(
      `INSERT INTO payments (
         property_id, payment_number, direction, booking_id, stay_id, guest_id, cash_box_id,
         payment_method, amount, currency, status, gateway_status, notes, recorded_by
       ) VALUES (1, ?, 'INBOUND', ?, ?, 1, (SELECT id FROM cash_boxes WHERE code='CB-FD' AND property_id=1), 'CASH', ?, 'EGP', 'PENDING_APPROVAL', 'NOT_APPLICABLE', ?, ?)`
    ).run(`PAY-TEST-${Date.now()}`, stay.bookingId, stay.stayId, stay.rate, 'pending test payment', await seedUserId('reception'));

    const summary = await buildMorningBriefingSummary(db, 1, today, 'HOTEL_MANAGER');
    assert.ok(summary, 'Manager summary must build');
    const data = summary.data as Record<string, unknown>;
    assert.equal(data.pendingAwaitingConfirmation, stay.rate, 'One pending night must be the pending figure');
    assert.ok(
      summary.bodyAr.includes('بانتظار التأكيد'),
      `Body must name the pending amount as pending, got: ${summary.bodyAr}`
    );
    assert.ok(
      summary.bodyAr.includes(fmtMoney(stay.rate, 'EGP')),
      `Body must show the pending amount ${fmtMoney(stay.rate, 'EGP')}, got: ${summary.bodyAr}`
    );
    // And it must NOT be counted as collected: this scenario has zero
    // approved payments today, so collectedToday must be exactly 0.
    const mgr = await roleUser(db, 1, 'HOTEL_MANAGER');
    assert.ok(mgr, 'Manager role user must build');
    const briefing = await getDailyBriefing(db, mgr, today);
    assert.equal(briefing.collections!.collectedToday, 0, 'Pending money must not leak into collectedToday');
    assert.ok(
      summary.bodyAr.includes(`تم تحصيل ${fmtMoney(0, 'EGP')}`),
      `Body must report 0 collected, got: ${summary.bodyAr}`
    );
  } finally {
    await close();
  }
});

test('7. Digest catch-up: first login after 08:00 delivers the briefing (deterministic by real Cairo clock)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const db = getDb();
    const nowCairo = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Cairo',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(new Date());
    const after8 = nowCairo >= '08:00';
    const dig = await api('/api/notifications/digests', { method: 'POST', token: mgr });
    assert.equal(dig.status, 200, `Digests failed: ${dig.text}`);
    const created = (dig.json?.created as string[]) || [];
    if (after8) {
      assert.ok(created.includes('MORNING_BRIEFING'), `After 08:00 Cairo (${nowCairo}) the digest must create the briefing, got: ${created.join(', ')}`);
      const list = await api('/api/notifications?category=MORNING_BRIEFING&limit=10', { token: mgr });
      assert.equal(list.status, 200);
      const notes = (list.json?.notifications as Array<Record<string, unknown>>) || [];
      assert.ok(notes.length >= 1, 'Manager must see the briefing in the center');
    } else {
      assert.ok(
        !created.includes('MORNING_BRIEFING'),
        `Before 08:00 Cairo (${nowCairo}) the digest must NOT create the briefing, got: ${created.join(', ')}`
      );
    }
  } finally {
    await close();
  }
});

test('8. shouldRunBriefingAt: 08:00–08:04 window only (Cairo)', () => {
  // 2026-12-09 is EET (UTC+2): 08:00 Cairo == 06:00 UTC.
  assert.equal(shouldRunBriefingAt('Africa/Cairo', new Date(Date.UTC(2026, 11, 9, 5, 59))), false);
  assert.equal(shouldRunBriefingAt('Africa/Cairo', new Date(Date.UTC(2026, 11, 9, 6, 0))), true);
  assert.equal(shouldRunBriefingAt('Africa/Cairo', new Date(Date.UTC(2026, 11, 9, 6, 4))), true);
  assert.equal(shouldRunBriefingAt('Africa/Cairo', new Date(Date.UTC(2026, 11, 9, 6, 5))), false);
  assert.equal(shouldRunBriefingAt('Africa/Cairo', new Date(Date.UTC(2026, 11, 9, 7, 0))), false);
});

test('9. Voice input library: unavailable in node, consent helpers work with fake storage', () => {
  // No window in node: the API is unavailable and start returns null.
  assert.equal(isVoiceInputAvailable(), false);
  assert.equal(startVoiceInput({ lang: 'ar-EG', onFinal: () => undefined }), null);
  // Consent: null → granted/denied round-trip on a fake storage.
  const store = new Map<string, string>();
  const fake = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    }
  };
  assert.equal(getVoiceConsent(fake), null);
  setVoiceConsent('granted', fake);
  assert.equal(getVoiceConsent(fake), 'granted');
  assert.equal(store.get(VOICE_CONSENT_KEY), 'granted');
  setVoiceConsent('denied', fake);
  assert.equal(getVoiceConsent(fake), 'denied');
});
