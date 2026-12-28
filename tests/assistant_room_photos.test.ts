import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { detectIntent } from '../server/services/assistantService.ts';
import { detectRoomPhotosIntent, parseRoomImagePaths, roomPhotoUrls } from '../server/services/roomPhotosAssistantService.ts';

/**
 * AI room photos in chat acceptance tests (wave-3 item 22).
 *
 * READ-ONLY. The assistant never uploads, changes or deletes a
 * photo; never posts, approves or moves money. It shows a room's
 * stored photos (rooms.images_json — the same room data as GET
 * /api/rooms) in the chat: a one-room gallery for «وريني صور غرفة
 * 102», photo thumbnails in the day/group availability free-rooms
 * list, and the named room's photos in a one-room availability
 * check (free or not). Photos are served only through the
 * authenticated GET /api/rooms/:id/image/:index route (rooms.view);
 * no public link, no unauthenticated endpoint.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `rooms.images_json` TEXT NOT NULL DEFAULT '[]' (migration 002;
 *   Postgres jsonb in schema-a). NOTHING in the app reads or writes
 *   it today — no Rooms-page UI, no upload endpoint, no seed value.
 *   The format contract (defined in roomPhotosAssistantService.ts):
 *   a JSON array of paths RELATIVE to the uploads dir
 *   (KELANY_UPLOAD_DIR, default data/uploads); absolute paths and
 *   `..` escapes are dropped by parseRoomImagePaths and refused by
 *   the route. There is NO uploader yet — photos reach a room only
 *   by a direct DB update; that is the follow-up, not this track.
 * - `GET /api/rooms` returns `r.*`, and getAvailableRooms selects
 *   `r.*`, so images_json already flows with the room rows the
 *   availability code reads.
 * - Authenticated image serving already exists for OCR documents
 *   (GET /api/ocr/image/:id — requireAuth + permission, magic-bytes
 *   format detection, inline Content-Disposition).
 * - Gate: rooms.view — the same gate as GET /api/rooms. Seed
 *   holders: SYSTEM_ADMIN, HOTEL_MANAGER, FRONT_DESK_MANAGER,
 *   RECEPTIONIST, LAUNDRY_STAFF, MAINTENANCE_STAFF,
 *   HOUSEKEEPING_STAFF. ACCOUNTANT / ACCOUNTING_MANAGER (and
 *   storekeeper, restaurant manager, buffet, tours, HR) do NOT hold
 *   it and are refused with no figures and no photos.
 *
 * Seed rooms (hand-verified): 101 STD 1800 OCCUPIED, 102 STD 1800
 * AVAILABLE, 103 STD DIRTY, 104 DLX 2600 AVAILABLE, 201 DLX
 * OCCUPIED, 202 DLX RESERVED, 203 DLX AVAILABLE, 204 SUITE 4800
 * CLEANING, 301 DLX AVAILABLE, 302 DLX MAINTENANCE, 303/304 SUITE
 * AVAILABLE, 401/402/403 suite children. Seed stays are relative to
 * today (101 yesterday→+3d, 202 today→+3d, 201 departs today), so on
 * «يوم 20» (2026-12-20, ten days out) every seed room is free.
 *
 * Planted scenario (files under <clone>/data/uploads/rooms-test/,
 * the server's upload dir when KELANY_UPLOAD_DIR is unset):
 * - 102: ["rooms-test/102-1.jpg" (JPEG bytes), "rooms-test/102-2.png"
 *   (PNG bytes)] — 2 photos, both files exist.
 * - 104: '[]' — no photos.
 * - 103: 'not json{' — corrupt images_json → no photos, no error.
 * - 301: ["../outside.jpg"] — traversal → dropped; a real file IS
 *   written at <clone>/data/outside.jpg to prove the route never
 *   serves it.
 * - 302 (MAINTENANCE): ["rooms-test/302-1.jpg"] — 1 photo, for the
 *   booked/maintenance single-room check.
 *
 * Privacy: no salary ever appears (seed salaries 9500/7800/8500/7500
 * asserted absent), no national ID number, dates day + month only.
 */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-roomphotos-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  const { setupWebSocket } = await import('../server/ws.ts');
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(dbPath + suffix)) {
        try {
          fs.unlinkSync(dbPath + suffix);
        } catch {
          // ignore cleanup race
        }
      }
    }
    cleanupPlantedFiles();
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
    const buf = Buffer.from(await res.arrayBuffer());
    let json: unknown = null;
    try {
      json = JSON.parse(buf.toString('utf8'));
    } catch {
      json = null;
    }
    return { status: res.status, text: buf.toString('utf8'), buf, json: json as Record<string, any> | null, contentType: res.headers.get('content-type') };
  };
}

async function loginAs(api: ReturnType<typeof makeApi>, username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `login ${username} should succeed: ${res.text}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json!.token);
}

async function ask(api: ReturnType<typeof makeApi>, token: string, question: string) {
  const res = await api('/api/assistant/ask', { method: 'POST', token, body: { question } });
  assert.equal(res.status, 200, `ask should succeed: ${res.text}`);
  return res.json!;
}

/** No national ID, no salary word/figure. */
function assertNoPiiOrSalary(answer: string) {
  assert.doesNotMatch(answer, /\d{14}/, `answer must not contain a national ID number: ${answer}`);
  assert.doesNotMatch(answer, /مرتب|راتب|صافي الراتب/, `answer must not mention salaries: ${answer}`);
  assert.doesNotMatch(answer, /9,?500|7,?800|8,?500|7,?500/, `answer must not contain a seed salary figure: ${answer}`);
}

/** Minimal valid image bytes (magic bytes only — format detection reads those). */
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

const PLANTED_DIR = path.resolve('./data/uploads/rooms-test');
const OUTSIDE_FILE = path.resolve('./data/outside.jpg');

function cleanupPlantedFiles() {
  for (const f of ['102-1.jpg', '102-2.png', '302-1.jpg']) {
    try {
      fs.unlinkSync(path.join(PLANTED_DIR, f));
    } catch {
      // already gone
    }
  }
  try {
    fs.rmdirSync(PLANTED_DIR);
  } catch {
    // not empty / already gone
  }
  try {
    fs.unlinkSync(OUTSIDE_FILE);
  } catch {
    // already gone
  }
}

/** Plant the room-photos scenario straight into the DB + disk. */
function plantScenario() {
  const db = getDb();
  const pid = Number((db.prepare('SELECT id FROM properties LIMIT 1').get() as { id: number }).id);
  fs.mkdirSync(PLANTED_DIR, { recursive: true });
  fs.writeFileSync(path.join(PLANTED_DIR, '102-1.jpg'), JPEG_BYTES);
  fs.writeFileSync(path.join(PLANTED_DIR, '102-2.png'), PNG_BYTES);
  fs.writeFileSync(path.join(PLANTED_DIR, '302-1.jpg'), JPEG_BYTES);
  // A real file OUTSIDE the uploads dir — the route must never serve it.
  fs.writeFileSync(OUTSIDE_FILE, JPEG_BYTES);
  const setImages = (roomNumber: string, imagesJson: string) => {
    const r = db.prepare('UPDATE rooms SET images_json = ? WHERE property_id = ? AND room_number = ?').run(imagesJson, pid, roomNumber);
    assert.equal(r.changes, 1, `room ${roomNumber} must exist to plant images`);
  };
  setImages('102', JSON.stringify(['rooms-test/102-1.jpg', 'rooms-test/102-2.png']));
  setImages('104', '[]');
  setImages('103', 'not json{');
  setImages('301', JSON.stringify(['../outside.jpg']));
  setImages('302', JSON.stringify(['rooms-test/302-1.jpg']));
  const roomId = (roomNumber: string) =>
    Number((db.prepare('SELECT id FROM rooms WHERE property_id = ? AND room_number = ?').get(pid, roomNumber) as { id: number }).id);
  return { pid, room102Id: roomId('102'), room104Id: roomId('104'), room301Id: roomId('301'), room302Id: roomId('302') };
}

// ---------------------------------------------------------------- routing

test('routing: room-photo questions route to 0c33; neighbours stay untouched', () => {
  assert.equal(detectIntent('وريني صور غرفة 102').intent, 'room_photos');
  assert.equal(detectIntent('وريني صور غرفة 102').roomPhotosNumber, '102');
  assert.equal(detectIntent('شكل غرفة 104 عامل إزاي؟').intent, 'room_photos');
  assert.equal(detectIntent('شكل غرفة 104 عامل إزاي؟').roomPhotosNumber, '104');
  assert.equal(detectIntent('وريني صور الغرفة').intent, 'room_photos');
  assert.equal(detectIntent('وريني صور الغرفة').roomPhotosNumber, undefined);
  // Photos of the FREE rooms stay availability (0d) — its free-rooms
  // list carries the photos.
  assert.equal(detectIntent('وريني صور الغرف الفاضية يوم 20').intent, 'availability');
  // Neighbours: no photo word, no steal.
  assert.equal(detectIntent('غرفة 101 فاضية يوم 20؟').intent, 'availability');
  assert.equal(detectIntent('غرفة 101 جاهزة؟').intent, 'hk_room_status');
  assert.equal(detectIntent('سعر غرفة 101 كام؟').intent, 'price_suggest');
  assert.equal(detectIntent('إيه حجوزات الغرفة 101؟').intent, 'search_room');
  // Document / guest photos are NOT room photos.
  assert.notEqual(detectIntent('صورة بطاقة غرفة 101').intent, 'room_photos');
  assert.notEqual(detectIntent('وريني صور ضيف غرفة 101').intent, 'room_photos');
  assert.notEqual(detectIntent('إيه حالة مستندات غرفة 101؟').intent, 'room_photos');
});

test('unit: parseRoomImagePaths drops escapes and corrupt values; roomPhotoUrls indexes them', () => {
  assert.deepEqual(parseRoomImagePaths('["rooms/101-1.jpg","rooms/101-2.jpg"]'), ['rooms/101-1.jpg', 'rooms/101-2.jpg']);
  assert.deepEqual(parseRoomImagePaths('[]'), []);
  assert.deepEqual(parseRoomImagePaths('not json{'), []);
  assert.deepEqual(parseRoomImagePaths(null), []);
  assert.deepEqual(parseRoomImagePaths(['rooms/a.jpg', 42, null, '']), ['rooms/a.jpg']);
  assert.deepEqual(parseRoomImagePaths('["../outside.jpg"]'), []);
  assert.deepEqual(parseRoomImagePaths('["/etc/passwd"]'), []);
  assert.deepEqual(parseRoomImagePaths('["C:\\\\secret.jpg"]'), []);
  assert.deepEqual(parseRoomImagePaths('["rooms/../outside.jpg"]'), []);
  assert.deepEqual(roomPhotoUrls(7, '["rooms/a.jpg","rooms/b.jpg"]'), ['/api/rooms/7/image/0', '/api/rooms/7/image/1']);
  assert.equal(detectRoomPhotosIntent('وريني صور غرفة 102')?.roomNumber, '102');
  assert.equal(detectRoomPhotosIntent('وريني صور الغرف الفاضية يوم 20'), null);
  assert.equal(detectRoomPhotosIntent('صورة بطاقة غرفة 101'), null);
});

// ---------------------------------------------------------------- one room

test('room with photos: gallery + facts; room without photos is honest', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'admin');
    const planted = plantScenario();
    const withPhotos = await ask(api, mgr, 'وريني صور غرفة 102');
    assert.equal(withPhotos.intent, 'room_photos');
    assert.match(String(withPhotos.answer), /غرفة 102/);
    assert.match(String(withPhotos.answer), /غرفة قياسية/);
    assert.match(String(withPhotos.answer), /1,800\.00 EGP/);
    assert.match(String(withPhotos.answer), /متاحة/);
    assert.match(String(withPhotos.answer), /2 صور/);
    assertNoPiiOrSalary(String(withPhotos.answer));
    assert.equal(withPhotos.rich.kind, 'room_photos');
    assert.equal(withPhotos.rich.roomNumber, '102');
    assert.equal(withPhotos.rich.typeName, 'غرفة قياسية');
    assert.equal(withPhotos.rich.nightlyRate, 1800);
    assert.equal(withPhotos.rich.status, 'متاحة');
    assert.equal(withPhotos.rich.hasPhotos, true);
    assert.deepEqual(
      withPhotos.rich.photos.map((p: { url: string }) => p.url),
      [`/api/rooms/${planted.room102Id}/image/0`, `/api/rooms/${planted.room102Id}/image/1`]
    );

    const noPhotos = await ask(api, mgr, 'وريني صور غرفة 104');
    assert.equal(noPhotos.intent, 'room_photos');
    assert.match(String(noPhotos.answer), /غرفة 104/);
    assert.match(String(noPhotos.answer), /2,600\.00 EGP/);
    assert.match(String(noPhotos.answer), /لسه مفيش صور مسجلة للغرفة دي/);
    assert.equal(noPhotos.rich.hasPhotos, false);
    assert.deepEqual(noPhotos.rich.photos, []);
    assertNoPiiOrSalary(String(noPhotos.answer));
  } finally {
    await close();
  }
});

test('corrupt / traversal images_json: honest no-photos, nothing served', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'admin');
    plantScenario();
    const corrupt = await ask(api, mgr, 'وريني صور غرفة 103');
    assert.equal(corrupt.intent, 'room_photos');
    assert.match(String(corrupt.answer), /لسه مفيش صور مسجلة للغرفة دي/);
    assert.deepEqual(corrupt.rich.photos, []);
    const traversal = await ask(api, mgr, 'وريني صور غرفة 301');
    assert.equal(traversal.intent, 'room_photos');
    assert.match(String(traversal.answer), /لسه مفيش صور مسجلة للغرفة دي/);
    assert.deepEqual(traversal.rich.photos, []);
  } finally {
    await close();
  }
});

test('unknown room / no room number: honest clarification, no invented photo', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'admin');
    plantScenario();
    const missing = await ask(api, mgr, 'وريني صور غرفة 999');
    assert.equal(missing.intent, 'room_photos');
    assert.match(String(missing.answer), /لم أجد غرفة برقم 999/);
    assert.equal(missing.rich, null);
    const noNumber = await ask(api, mgr, 'وريني صور الغرفة');
    assert.equal(noNumber.intent, 'room_photos');
    assert.match(String(noNumber.answer), /أنهي غرفة؟/);
    assert.equal(noNumber.rich, null);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- availability carries photos

test('day + group availability: free-rooms list carries each room’s photos', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const planted = plantScenario();
    const day = await ask(api, rec, 'هل متاح يوم 20؟');
    assert.equal(day.intent, 'availability');
    const rooms = day.rich.freeRooms as Array<{ roomNumber: string; photos: string[] }>;
    assert.ok(rooms.length > 0, 'free rooms listed');
    const r102 = rooms.find((r) => r.roomNumber === '102');
    assert.ok(r102, 'room 102 is free on day 20');
    assert.deepEqual(r102.photos, [`/api/rooms/${planted.room102Id}/image/0`, `/api/rooms/${planted.room102Id}/image/1`]);
    const r104 = rooms.find((r) => r.roomNumber === '104');
    assert.ok(r104, 'room 104 is free on day 20');
    assert.deepEqual(r104.photos, []);
    // Every free room carries a photos array (never undefined).
    for (const r of rooms) assert.ok(Array.isArray(r.photos), `room ${r.roomNumber} must carry a photos array`);

    const group = await ask(api, rec, 'جروب 4 فرد يوم 20');
    assert.equal(group.intent, 'group_availability');
    const g102 = (group.rich.freeRooms as Array<{ roomNumber: string; photos: string[] }>).find((r) => r.roomNumber === '102');
    assert.ok(g102, 'room 102 is in the group free-rooms list');
    assert.equal(g102.photos.length, 2);
    assertNoPiiOrSalary(String(group.answer));
  } finally {
    await close();
  }
});

test('single-room check: free room lists itself with photos; booked room shows checkedRoom', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const rec = await loginAs(api, 'reception');
    const planted = plantScenario();
    const free = await ask(api, rec, 'غرفة 102 فاضية يوم 20؟');
    assert.equal(free.intent, 'availability');
    assert.match(String(free.answer), /متاحة/);
    assert.equal(free.rich.freeRooms.length, 1);
    assert.equal(free.rich.freeRooms[0].roomNumber, '102');
    assert.deepEqual(free.rich.freeRooms[0].photos, [
      `/api/rooms/${planted.room102Id}/image/0`,
      `/api/rooms/${planted.room102Id}/image/1`
    ]);

    // 302 is MAINTENANCE — not free — but its photo still shows.
    const booked = await ask(api, rec, 'غرفة 302 فاضية يوم 20؟');
    assert.equal(booked.intent, 'availability');
    assert.match(String(booked.answer), /غير متاحة/);
    assert.match(String(booked.answer), /صيانة/);
    assert.equal(booked.rich.checkedRoom.roomNumber, '302');
    assert.equal(booked.rich.checkedRoom.status, 'صيانة');
    assert.deepEqual(booked.rich.checkedRoom.photos, [`/api/rooms/${planted.room302Id}/image/0`]);
    assert.deepEqual(booked.rich.freeRooms, []);
    assertNoPiiOrSalary(String(booked.answer));
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- alias + gate + image route

test('learned room alias applies to photo questions (via the 0c1 wrapper)', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'admin');
    plantScenario();
    const taught = await ask(api, mgr, 'غرفة 102 اسمها الغرفة الذهبية');
    assert.equal(taught.intent, 'learn_correction');
    const photos = await ask(api, mgr, 'وريني صور الغرفة الذهبية');
    assert.equal(photos.intent, 'room_photos');
    assert.equal(photos.rich.roomNumber, '102');
    assert.equal(photos.rich.photos.length, 2);
    assert.match(String(photos.answer), /حسب ما علمتني قبل كده/);
  } finally {
    await close();
  }
});

test('gate: rooms.view only — accountant refused with no photos; housekeeping sees them', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    plantScenario();
    const acc = await loginAs(api, 'accountant');
    const refused = await ask(api, acc, 'وريني صور غرفة 102');
    assert.equal(refused.intent, 'room_photos');
    assert.equal(refused.refused, true);
    assert.doesNotMatch(String(refused.answer), /1,800/);
    assert.doesNotMatch(String(refused.answer), /صور/);
    assert.ok(!refused.rich, 'refusal carries no rich payload');
    const hk = await loginAs(api, 'housekeeping');
    const seen = await ask(api, hk, 'وريني صور غرفة 102');
    assert.equal(seen.refused, false);
    assert.equal(seen.rich.photos.length, 2);
  } finally {
    await close();
  }
});

test('image route: serves real bytes with the right type; traversal/404/401/403', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const api = makeApi(baseUrl);
    const mgr = await loginAs(api, 'admin');
    const acc = await loginAs(api, 'accountant');
    const planted = plantScenario();
    const jpeg = await api(`/api/rooms/${planted.room102Id}/image/0`, { token: mgr });
    assert.equal(jpeg.status, 200);
    assert.match(jpeg.contentType || '', /image\/jpeg/);
    assert.deepEqual([...jpeg.buf.subarray(0, 3)], [0xff, 0xd8, 0xff]);
    const png = await api(`/api/rooms/${planted.room102Id}/image/1`, { token: mgr });
    assert.equal(png.status, 200);
    assert.match(png.contentType || '', /image\/png/);
    assert.deepEqual([...png.buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    // Out of range / no photos / traversal target.
    assert.equal((await api(`/api/rooms/${planted.room102Id}/image/2`, { token: mgr })).status, 404);
    assert.equal((await api(`/api/rooms/${planted.room104Id}/image/0`, { token: mgr })).status, 404);
    assert.equal((await api(`/api/rooms/${planted.room301Id}/image/0`, { token: mgr })).status, 404);
    // The file outside the uploads dir exists on disk — still 404.
    assert.ok(fs.existsSync(OUTSIDE_FILE), 'outside file exists for the test');
    // Unknown room.
    assert.equal((await api('/api/rooms/99999/image/0', { token: mgr })).status, 404);
    // Auth: no token → 401, accountant (no rooms.view) → 403.
    assert.equal((await api(`/api/rooms/${planted.room102Id}/image/0`)).status, 401);
    assert.equal((await api(`/api/rooms/${planted.room102Id}/image/0`, { token: acc })).status, 403);
  } finally {
    await close();
  }
});
