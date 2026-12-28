import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/database.ts';
import { resolveFollowUp } from '../server/services/assistantService.ts';
import { fitGroup } from '../server/services/availabilityAssistantService.ts';

/**
 * AI Availability v2 acceptance tests (read-only).
 *
 * Boots its own FRESH-SEED app+DB per test. Base currency EGP. Dates in
 * June/July 2027 — far from the seed's sample stays, so the free
 * inventory is fully known (15 rooms, 302 MAINTENANCE → 14 free).
 *
 * Gate scenarios (a)–(f) from the v2 brief:
 *  (a) group 100 vs total capacity → partial, correct unplaced, verdict first.
 *  (b) group == total capacity → fits exactly (suite-vs-children repair).
 *  (c) capacity+1 → partial by 1.
 *  (d) rooms list matches the availability endpoint exactly.
 *  (e) chat flow 50 ← «خاليهم 70» resolves from context.
 *  (f) system-knowledge questions answer with the right page.
 * Plus: persona (Astro voice, recommendation with a reason), the
 * «كام فرد؟» → bare-number flow, and resolveFollowUp unit cases.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-avail-v2-${Date.now()}-${bootN}.db`);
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

async function ask(
  api: ReturnType<typeof makeApi>,
  token: string,
  question: string,
  context?: Record<string, unknown> | null,
  currentPage?: string
) {
  const body: Record<string, unknown> = { question };
  if (context !== undefined) body.context = context;
  if (currentPage !== undefined) body.currentPage = currentPage;
  const res = await api('/api/assistant/ask', { method: 'POST', token, body });
  assert.equal(res.status, 200, `ask should succeed: ${res.text}`);
  return res.json!;
}

async function endpointAvailability(api: ReturnType<typeof makeApi>, token: string, checkIn: string, checkOut: string) {
  const res = await api(
    `/api/reservations/availability?checkInDate=${checkIn}&checkOutDate=${checkOut}`,
    { token }
  );
  assert.equal(res.status, 200, `availability endpoint should succeed: ${res.text}`);
  return res.json!;
}

/** Total free capacity from the endpoint payload (individual rooms). */
function freeCapacity(endpointJson: Record<string, any>): number {
  return (endpointJson.rooms as Array<Record<string, any>>).reduce(
    (sum, r) => sum + Number(r.max_adults ?? 0) + Number(r.max_children ?? 0),
    0
  );
}

/** Insert a CONFIRMED booking+stay directly (deterministic seeding). */
let seedN = 0;
async function seedStay(opts: {
  roomNumber: string;
  checkIn: string;
  checkOut: string;
  halfDayBefore?: number;
  halfDayAfter?: number;
  status?: string;
}): Promise<void> {
  seedN += 1;
  const db = getDb();
  const room = await db.prepare('SELECT id, room_type_id FROM rooms WHERE property_id = 1 AND room_number = ?').get(opts.roomNumber) as {
    id: number;
    room_type_id: number;
  };
  assert.ok(room, `seed room ${opts.roomNumber} must exist`);
  const guest = await db.prepare('SELECT id FROM guests WHERE property_id = 1 ORDER BY id LIMIT 1').get() as { id: number };
  const bk = Number(
    (await db.prepare(
      `INSERT INTO bookings (property_id, booking_number, primary_guest_id, status, currency, created_by)
       VALUES (1, ?, ?, 'CONFIRMED', 'EGP', 1)`
    ).run(`BK-AV2-${seedN}`, guest.id)).lastInsertRowid
  );
  await db.prepare(
    `INSERT INTO stays (property_id, booking_id, stay_number, room_id, room_type_id, check_in_date, check_out_date,
                        adults, nightly_rate, subtotal_room, tax_amount, service_charge_amount, total_room_amount,
                        status, half_day_before, half_day_after)
     VALUES (1, ?, ?, ?, ?, ?, ?, 2, 1000, 1000, 0, 0, 1000, ?, ?, ?)`
  ).run(bk, `ST-AV2-${seedN}`, room.id, room.room_type_id, opts.checkIn, opts.checkOut, opts.status ?? 'CONFIRMED', opts.halfDayBefore ?? 0, opts.halfDayAfter ?? 0);
}

const IN = '2027-06-20';
const OUT = '2027-06-21';

/* ------------------------- resolveFollowUp (unit) ------------------------- */

test('resolveFollowUp: «خاليهم 70» replaces the group size, never adds', () => {
  const ctx = { checkIn: IN, checkOut: OUT, nights: 1, guests: 50, lastIntent: 'group_availability' };
  assert.equal(resolveFollowUp('طيب خاليهم 70', ctx), 'معاي 70 فرد يوم 2027-06-20');
  assert.equal(resolveFollowUp('خليهم 70؟', ctx), 'معاي 70 فرد يوم 2027-06-20');
  assert.equal(resolveFollowUp('بدل 50 بـ70', ctx), 'معاي 70 فرد يوم 2027-06-20');
  assert.equal(resolveFollowUp('غيرهم لـ70', ctx), 'معاي 70 فرد يوم 2027-06-20');
  assert.equal(resolveFollowUp('خاليهم سبعين', ctx), 'معاي 70 فرد يوم 2027-06-20');
});

test('resolveFollowUp: bare number answers «كام فرد؟»; date-only shifts the date', () => {
  // No size open yet → a bare number is the group size.
  assert.equal(resolveFollowUp('50', { checkIn: IN, checkOut: OUT, nights: 1 }), 'معاي 50 فرد يوم 2027-06-20');
  assert.equal(resolveFollowUp('سبعين', { checkIn: IN, checkOut: OUT, nights: 1 }), 'معاي 70 فرد يوم 2027-06-20');
  // Size open → a bare day number is a date, not more people.
  assert.equal(
    resolveFollowUp('يوم 21؟', { checkIn: IN, checkOut: OUT, nights: 1, guests: 50 }),
    'معاي 50 فرد يوم 21'
  );
  assert.equal(
    resolveFollowUp('21 يونيو؟', { checkIn: IN, checkOut: OUT, nights: 1, guests: 50 }),
    'معاي 50 فرد يوم 2027-06-21'
  );
});

test('resolveFollowUp: date-only completes a guests-only context', () => {
  // «خاليهم 70» → «في أي تاريخ؟» leaves { guests: 70 } — a date then
  // completes the group without re-asking the size.
  assert.equal(
    resolveFollowUp('يوم 20', { guests: 70, lastIntent: 'group_availability' }),
    'معاي 70 فرد يوم 20'
  );
  assert.equal(
    resolveFollowUp('20 يونيو 2027', { guests: 70, lastIntent: 'group_availability' }),
    'معاي 70 فرد يوم 2027-06-20'
  );
  assert.equal(resolveFollowUp('يوم 20', null), null);
});

test('resolveFollowUp: next day, distribute, room check, and no-context', () => {
  const ctx = { checkIn: IN, checkOut: OUT, nights: 1, guests: 50, lastIntent: 'group_availability' };
  assert.equal(resolveFollowUp('واليوم اللي بعده؟', ctx), 'معاي 50 فرد يوم 2027-06-21');
  assert.equal(resolveFollowUp('وبكره؟', ctx), 'معاي 50 فرد يوم 2027-06-21');
  assert.equal(resolveFollowUp('وزعهم', ctx), 'وزع 50 فرد يوم 2027-06-20');
  assert.equal(resolveFollowUp('طيب وغرفة 201؟', ctx), 'غرفة 201 متاحة يوم 2027-06-20؟');
  assert.equal(resolveFollowUp('جروب 50 فرد', ctx), 'معاي 50 فرد يوم 2027-06-20');
  assert.equal(resolveFollowUp('خاليهم 70', null), null);
  assert.equal(resolveFollowUp('خاليهم 70', undefined), null);
  assert.equal(resolveFollowUp('جروب 50 فرد يوم 20 يونيو 2027 متاح؟', ctx), null);
  assert.equal(resolveFollowUp('هل متاح يوم 20 يونيو 2027؟', ctx), null);
});

/* ------------------------- gate scenarios (a)–(f) ------------------------- */

test('(a) group 100 vs total capacity: partial, correct unplaced, verdict FIRST', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const ep = await endpointAvailability(api, rec, IN, OUT);
    const cap = freeCapacity(ep);
    assert.ok(cap > 0 && cap < 100, `seed capacity should be below 100 (got ${cap})`);
    const res = await ask(api, rec, 'جروب 100 فرد يوم 20 يونيو 2027 متاح؟');
    assert.equal(res.intent, 'group_availability');
    assert.equal(res.refused, false);
    // The verdict leads the answer — before the distribution and before
    // any «احجز»-style content.
    const answer = String(res.answer);
    assert.ok(answer.startsWith('مش هينفع كده'), `verdict must lead the answer, got: ${answer.slice(0, 80)}`);
    assert.match(answer, new RegExp(`يناسب ${cap} .* فقط`));
    assert.match(answer, new RegExp(`${100 - cap} .* بلا غرفة`));
    // Numbers: placed == capacity, unplaced == 100 - capacity.
    const dist = res.rich.distribution as Array<Record<string, any>>;
    const placedSum = dist.reduce((s, u) => s + Number(u.guests), 0);
    assert.equal(placedSum, cap, 'placed must equal the real capacity');
    assert.equal(res.rich.unplaced, 100 - cap);
    for (const u of dist) {
      assert.ok(Number(u.guests) <= Number(u.capacity), `${u.label} must not exceed capacity`);
    }
    // No nearby date can fit 100 at all (hotel capacity is below
    // 100) — the answer says so plainly instead of faking a hope.
    assert.match(answer, /ولا يوجد تاريخ قريب/);
    assert.match(answer, new RegExp(`أقصى ما يمكن توزيعه هو ${cap} فردًا`));
    // Alternatives really fit the whole group (endpoint cross-check;
    // vacuous here — none can fit 100 — but the check stands).
    for (const a of res.rich.alternatives as Array<Record<string, any>>) {
      const altEp = await endpointAvailability(api, rec, String(a.checkIn), String(a.checkOut));
      assert.ok(freeCapacity(altEp) >= 100, `${a.checkIn} must fit 100 per the endpoint`);
    }
    // The rooms list is present in the rich payload too.
    assert.equal((res.rich.freeRooms as Array<unknown>).length, (ep.rooms as Array<unknown>).length);
  } finally {
    await close();
  }
});

test('(a2) fully-booked date: group 50 gets a recommendation with a reason', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const db = getDb();
    const rooms = await db.prepare("SELECT room_number FROM rooms WHERE property_id = 1 AND is_active = 1").all() as Array<{ room_number: string }>;
    assert.equal(rooms.length, 15);
    for (const r of rooms) await seedStay({ roomNumber: r.room_number, checkIn: '2027-06-25', checkOut: '2027-06-26' });
    const res = await ask(api, rec, 'جروب 50 فرد يوم 25 يونيو 2027 متاح؟');
    assert.equal(res.intent, 'group_availability');
    assert.ok(String(res.answer).startsWith('مش هينفع كده'), 'verdict must lead');
    assert.equal(res.rich.unplaced, 50);
    const alts = res.rich.alternatives as Array<Record<string, any>>;
    assert.ok(alts.length > 0, 'alternatives must be suggested');
    // The recommendation names the cheapest fitting alternative.
    assert.match(String(res.answer), /أنصحك بـ/);
    assert.match(String(res.answer), /أرخص تاريخ قريب يناسب الجروب كاملًا/);
    for (const a of alts) {
      const altEp = await endpointAvailability(api, rec, String(a.checkIn), String(a.checkOut));
      assert.ok(freeCapacity(altEp) >= 50, `${a.checkIn} must fit 50 per the endpoint`);
    }
  } finally {
    await close();
  }
});

test('(b) group == total capacity fits exactly (suite-vs-children repair)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const ep = await endpointAvailability(api, rec, IN, OUT);
    const cap = freeCapacity(ep);
    // Direct service check: the repair must place the whole capacity.
    const fit = await fitGroup(getDb(), 1, cap, IN, OUT);
    assert.equal(fit.unplaced, 0, 'fitGroup(capacity) must place everyone');
    assert.equal(
      fit.placed.reduce((s, p) => s + p.guests, 0),
      cap
    );
    const res = await ask(api, rec, `جروب ${cap} فرد يوم 20 يونيو 2027 متاح؟`);
    assert.equal(res.intent, 'group_availability');
    assert.equal(res.rich.unplaced, 0);
    assert.match(String(res.answer), /يناسب ✓/);
    assert.doesNotMatch(String(res.answer), /بلا غرفة/);
    const dist = res.rich.distribution as Array<Record<string, any>>;
    assert.equal(dist.reduce((s, u) => s + Number(u.guests), 0), cap);
  } finally {
    await close();
  }
});

test('(c) capacity+1: partial by exactly one', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const ep = await endpointAvailability(api, rec, IN, OUT);
    const cap = freeCapacity(ep);
    const res = await ask(api, rec, `جروب ${cap + 1} فرد يوم 20 يونيو 2027 متاح؟`);
    assert.equal(res.intent, 'group_availability');
    assert.equal(res.rich.unplaced, 1);
    assert.ok(String(res.answer).startsWith('مش هينفع كده'), 'verdict must lead');
    assert.match(String(res.answer), /1 .* بلا غرفة/);
    const dist = res.rich.distribution as Array<Record<string, any>>;
    assert.equal(dist.reduce((s, u) => s + Number(u.guests), 0), cap);
  } finally {
    await close();
  }
});

test('(d) rooms list matches the availability endpoint exactly', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const ep = await endpointAvailability(api, rec, IN, OUT);
    const res = await ask(api, rec, 'هل متاح يوم 20 يونيو 2027؟');
    assert.equal(res.intent, 'availability');
    assert.match(String(res.answer), /الغرف الفاضية \(14\)/);
    const freeRooms = res.rich.freeRooms as Array<Record<string, any>>;
    assert.equal(freeRooms.length, (ep.rooms as Array<unknown>).length);
    const epById = new Map(
      (ep.rooms as Array<Record<string, any>>).map((r) => [Number(r.id), r])
    );
    for (const fr of freeRooms) {
      const er = epById.get(Number(fr.roomId));
      assert.ok(er, `room ${fr.roomId} must come from the endpoint`);
      assert.equal(fr.roomNumber, String(er.room_number));
      assert.equal(fr.typeName, String(er.room_type_name_ar));
      assert.equal(fr.floorName, String(er.floor_name_ar));
      const expectedRate = Number(er.base_rate_override ?? er.base_rate);
      assert.equal(fr.nightlyRate, expectedRate, `room ${fr.roomNumber} rate must match the endpoint`);
      const expectedCap = Number(er.max_adults ?? 0) + Number(er.max_children ?? 0);
      assert.equal(fr.capacity, expectedCap);
    }
    // The list is sorted by room number.
    const nums = freeRooms.map((r) => String(r.roomNumber));
    assert.deepEqual(nums, [...nums].sort((a, b) => Number(a) - Number(b)));
  } finally {
    await close();
  }
});

test('(e) chat flow: 50 ← «خاليهم 70» resolves from context, then follow-ups', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const ep = await endpointAvailability(api, rec, IN, OUT);
    const cap = freeCapacity(ep);
    // Turn 1: group 50.
    const first = await ask(api, rec, 'جروب 50 فرد يوم 20 يونيو 2027 متاح؟');
    assert.equal(first.intent, 'group_availability');
    assert.equal(first.rich.guests, 50);
    assert.ok(first.context, 'the answer must return the open-chat context');
    assert.equal(first.context.checkIn, IN);
    assert.equal(first.context.guests, 50);
    // Turn 2: «طيب خاليهم 70» — no re-asking, same date, new size.
    const second = await ask(api, rec, 'طيب خاليهم 70', first.context);
    assert.equal(second.intent, 'group_availability');
    assert.equal(second.rich.guests, 70, 'follow-up must re-answer for 70, not 50');
    assert.equal(second.rich.checkIn, IN);
    assert.equal(second.rich.unplaced, 70 - cap);
    assert.match(String(second.answer), /70 فرد/);
    // Turn 3: next day, same group.
    const third = await ask(api, rec, 'واليوم اللي بعده؟', second.context);
    assert.equal(third.intent, 'group_availability');
    assert.equal(third.rich.guests, 70);
    assert.equal(third.rich.checkIn, '2027-06-21');
    // Turn 4: distribute the open group.
    const fourth = await ask(api, rec, 'وزعهم', third.context);
    assert.equal(fourth.intent, 'group_availability');
    assert.equal(fourth.rich.guests, 70);
    assert.equal(fourth.rich.checkIn, '2027-06-21');
    // Turn 5: room check on the open date.
    const fifth = await ask(api, rec, 'طيب وغرفة 201؟', fourth.context);
    assert.equal(fifth.intent, 'availability');
    assert.match(String(fifth.answer), /غرفة 201/);
    // Without context the same follow-up cannot resolve the date —
    // it is still a group question, so it asks for the date honestly
    // instead of inventing one — and it KEEPS the size (70) so the
    // next turn («يوم 20») completes the group.
    const noCtx = await ask(api, rec, 'طيب خاليهم 70');
    assert.equal(noCtx.intent, 'group_availability');
    assert.match(String(noCtx.answer), /في أي تاريخ؟/);
    assert.ok(noCtx.context, 'the clarification must keep the known group size');
    assert.equal(noCtx.context.guests, 70);
    const recovered = await ask(api, rec, '20 يونيو 2027', noCtx.context);
    assert.equal(recovered.intent, 'group_availability');
    assert.equal(recovered.rich.guests, 70);
    assert.equal(recovered.rich.checkIn, IN);
  } finally {
    await close();
  }
});

test('(e2) «كام فرد؟» then a bare number answers the size', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const noSize = await ask(api, rec, 'جروب يوم 20 يونيو 2027 متاح؟');
    assert.equal(noSize.intent, 'group_availability');
    assert.match(String(noSize.answer), /كام فرد؟/);
    assert.ok(noSize.context, 'the clarification must save the date context');
    assert.equal(noSize.context.checkIn, IN);
    const sized = await ask(api, rec, '50', noSize.context);
    assert.equal(sized.intent, 'group_availability');
    assert.equal(sized.rich.guests, 50);
    assert.equal(sized.rich.checkIn, IN);
  } finally {
    await close();
  }
});

test('(f) system knowledge: right page, right permission, current page', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const mgr = await loginAs(api, 'manager');
    // «فين أعمل حجز جديد؟» → reservations page, openable.
    const r1 = await ask(api, rec, 'فين أعمل حجز جديد؟');
    assert.equal(r1.intent, 'system_help');
    assert.equal(r1.rich.route, 'reservations');
    assert.equal(r1.rich.canOpen, true);
    assert.match(String(r1.answer), /الحجوزات والمجموعات/);
    // «صفحة الخزنة فين؟» → cash page.
    const r2 = await ask(api, mgr, 'صفحة الخزنة فين؟');
    assert.equal(r2.intent, 'system_help');
    assert.equal(r2.rich.route, 'cash');
    assert.equal(r2.rich.canOpen, true);
    // Settings is manager-only: reception gets a neutral refusal with
    // no page name/description hint; manager gets the page.
    const r3 = await ask(api, rec, 'إيه اللي في صفحة الإعدادات؟');
    assert.equal(r3.intent, 'system_help');
    assert.equal(r3.refused, true);
    assert.equal(r3.rich, null);
    assert.match(String(r3.answer), /مش قادر أساعدك في النقطة دي/);
    assert.doesNotMatch(String(r3.answer), /إعدادات|المدير/);
    const r4 = await ask(api, mgr, 'إيه اللي في صفحة الإعدادات؟');
    assert.equal(r4.rich.route, 'settings');
    assert.equal(r4.rich.canOpen, true);
    assert.match(String(r4.answer), /إعدادات الفندق/);
    // «الصفحة دي فيها إيه؟» — the page the user is standing on.
    const r5 = await ask(api, rec, 'الصفحة دي فيها إيه؟', null, 'rooms');
    assert.equal(r5.intent, 'system_help');
    assert.equal(r5.rich.route, 'rooms');
    assert.equal(r5.rich.isCurrentPage, true);
    assert.match(String(r5.answer), /الغرف والمباني/);
    // A data question must NOT become a navigation answer.
    const r6 = await ask(api, rec, 'فين غرفة 201؟');
    assert.notEqual(r6.intent, 'system_help');
    const r7 = await ask(api, rec, 'الخزنة فيها كام؟');
    assert.notEqual(r7.intent, 'system_help');
  } finally {
    await close();
  }
});

test('persona: Astro greets by name, corrects honestly, never invents', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'manager');
    const greet = await ask(api, mgr, 'ازيك؟');
    assert.equal(greet.intent, 'greeting');
    assert.match(String(greet.answer), /Astro/);
    assert.match(String(greet.answer), /يا طارق/);
    const unknown = await ask(api, mgr, 'إيه رأيك في فندق المنافس؟');
    assert.equal(unknown.intent, 'unknown');
    assert.match(String(unknown.answer), /مش فاهم قصدك/);
    assert.doesNotMatch(String(unknown.answer), /لا أعرف الإجابة من بيانات النظام/);
    // Group 10 still takes the Family Suite whole alone (v1 behaviour).
    const rec = await loginAs(api, 'reception');
    const ten = await ask(api, rec, 'جروب 10 أفراد يوم 20 يونيو 2027 متاح؟');
    const dist = ten.rich.distribution as Array<Record<string, any>>;
    assert.equal(dist.length, 1);
    assert.equal(dist[0].kind, 'suite');
    assert.equal(ten.rich.totalPrice, 3000);
  } finally {
    await close();
  }
});
