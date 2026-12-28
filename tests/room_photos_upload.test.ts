import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import {
  MAX_ROOM_PHOTOS,
  MAX_ROOM_PHOTO_BYTES,
  isPhotoOrderPermutation,
  movePhoto,
  roomPhotoCount,
  roomPhotoCountError,
  roomPhotoFileError
} from '../src/lib/roomPhotos.ts';

/**
 * Room-photos uploader acceptance (feature 8 — رفع صور الغرف).
 *
 * Write side over the existing read contract: rooms.images_json
 * ordered keys (index 0 = cover), private bucket `room-photos`
 * (local disk here via KELANY_UPLOAD_DIR), served back through the
 * authenticated GET /api/rooms/:id/image/:index.
 *
 * Extreme cases: huge file (>2 MB post-compression cap), wrong type
 * (text renamed .jpg, GIF, empty), many photos (13 in one request;
 * 10 existing + 3), no files, unknown room, receptionist without
 * rooms.manage/rooms.photos (403), accountant without rooms.view
 * (403 on list), stale reorder, delete bad index, all-or-nothing
 * batch (one bad file stores nothing).
 */

// Real decodable 2x2 images: the server now decodes + re-encodes every
// upload (QA 2026-12-24), so a bare magic-byte header is refused.
const JPEG = Buffer.from('/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAwT/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCbAFAH/9k=', 'base64');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEUlEQVQImWPgEpHjEpFjgFAABk4A8YCCZIUAAAAASUVORK5CYII=', 'base64');
const WEBP = Buffer.from('UklGRi4AAABXRUJQVlA4ICIAAABwAQCdASoCAAIAAUAmJZQCdAFAAAD+/DeBV/fU6D4r4AAA', 'base64');
const GIF = Buffer.from('GIF89a123456');
const TEXT = Buffer.from('this is not a photo at all');

let bootN = 0;

async function bootFresh() {
  bootN += 1;
  const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-roomphotos-'));
  process.env.KELANY_UPLOAD_DIR = uploadDir;
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  const dbPath = path.resolve(`./data/kelany-roomphotos-upload-${Date.now()}-${bootN}.db`);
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
      try {
        fs.unlinkSync(dbPath + suffix);
      } catch {
        /* gone */
      }
    }
    fs.rmSync(uploadDir, { recursive: true, force: true });
    delete process.env.KELANY_UPLOAD_DIR;
  };
  return { baseUrl, close, uploadDir };
}

async function login(baseUrl: string, username: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'Kelany@2026' })
  });
  assert.equal(res.status, 200, `login ${username}`);
  const tok = String(((await res.json()) as { token: string }).token);
  // Shift gate (2026-12-28): receptionist writes need his open shift,
  // so the 403s below are the real permission denial, not the gate.
  if (username === 'reception') await fetch(`${baseUrl}/api/shifts/open`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: JSON.stringify({ shiftName: 'MORNING', openingCashCounted: 0 }) });
  return tok;
}

async function api(
  baseUrl: string,
  urlPath: string,
  options: { method?: string; token?: string; body?: unknown; form?: FormData } = {}
) {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: BodyInit | undefined;
  if (options.form) body = options.form;
  else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
  const buf = Buffer.from(await res.arrayBuffer());
  let json: Record<string, any> | null = null;
  try {
    json = JSON.parse(buf.toString('utf8'));
  } catch {
    json = null;
  }
  return { status: res.status, buf, json, text: buf.toString('utf8') };
}

function formOf(files: Array<{ name: string; type: string; bytes: Buffer }>): FormData {
  const fd = new FormData();
  for (const f of files) fd.append('photos', new Blob([new Uint8Array(f.bytes)], { type: f.type }), f.name);
  return fd;
}

function roomIdOf(roomNumber: string): number {
  const db = getDb();
  const row = db.prepare('SELECT id FROM rooms WHERE room_number = ?').get(roomNumber) as { id: number };
  return Number(row.id);
}

function storedPaths(roomId: number): string[] {
  const db = getDb();
  const row = db.prepare('SELECT images_json FROM rooms WHERE id = ?').get(roomId) as { images_json: string };
  return JSON.parse(row.images_json) as string[];
}

// ---------------------------------------------------------------- unit

test('unit: shared limits + Arabic validation', () => {
  assert.equal(MAX_ROOM_PHOTOS, 12);
  assert.equal(roomPhotoCountError(0, 1), null);
  assert.match(roomPhotoCountError(12, 1)!, /12 صورة/);
  assert.match(roomPhotoCountError(10, 3)!, /تقدر ترفع 2 بس/);
  assert.match(roomPhotoCountError(0, 0)!, /صورة واحدة على الأقل/);
  assert.equal(roomPhotoFileError({ name: 'a.jpg', type: 'image/jpeg', size: 5 * 1024 * 1024 }), null);
  assert.match(roomPhotoFileError({ name: 'big.jpg', type: 'image/jpeg', size: 40 * 1024 * 1024 })!, /أكبر من الحد المسموح 25 ميجا/);
  assert.match(roomPhotoFileError({ name: 'notes.pdf', type: 'application/pdf', size: 1000 })!, /مش صورة/);
  assert.match(roomPhotoFileError({ name: 'empty.jpg', type: 'image/jpeg', size: 0 })!, /ملف فاضي/);
  assert.equal(isPhotoOrderPermutation([2, 0, 1], 3), true);
  assert.equal(isPhotoOrderPermutation([0, 0, 1], 3), false);
  assert.equal(isPhotoOrderPermutation([0, 1], 3), false);
  assert.equal(isPhotoOrderPermutation([0, 1, 3], 3), false);
  assert.deepEqual(movePhoto(['a', 'b', 'c'], 2, 0), ['c', 'a', 'b']);
  assert.deepEqual(movePhoto(['a', 'b', 'c'], 0, 99), ['b', 'c', 'a']);
  assert.equal(roomPhotoCount('["room-photos/x.jpg","room-photos/y.jpg"]'), 2);
  assert.equal(roomPhotoCount('not json'), 0);
});

// ---------------------------------------------------------------- happy path

test('upload multiple, cover order, reorder, delete — bytes served back', async () => {
  const { baseUrl, close, uploadDir } = await bootFresh();
  try {
    const mgr = await login(baseUrl, 'manager');
    const roomId = roomIdOf('102');

    const empty = await api(baseUrl, `/api/rooms/${roomId}/photos`, { token: mgr });
    assert.equal(empty.status, 200);
    assert.equal(empty.json!.count, 0);
    assert.equal(empty.json!.max, 12);

    const up = await api(baseUrl, `/api/rooms/${roomId}/photos`, {
      method: 'POST',
      token: mgr,
      form: formOf([
        { name: 'front.jpg', type: 'image/jpeg', bytes: JPEG },
        { name: 'bath.png', type: 'image/png', bytes: PNG },
        { name: 'view.webp', type: 'image/webp', bytes: WEBP }
      ])
    });
    assert.equal(up.status, 201, up.text);
    assert.equal(up.json!.count, 3);
    assert.equal(up.json!.photos[0].cover, true);
    const paths = storedPaths(roomId);
    assert.equal(paths.length, 3);
    assert.ok(paths.every((p) => p.startsWith('room-photos/room-')), JSON.stringify(paths));
    for (const p of paths) {
      assert.ok(fs.existsSync(path.join(uploadDir, p)), `stored file ${p}`);
    }

    // Served back through the existing authenticated image route.
    const img0 = await api(baseUrl, `/api/rooms/${roomId}/image/0`, { token: mgr });
    assert.equal(img0.status, 200);
    // Stored bytes are the server re-encode, not the upload verbatim.
    assert.equal(img0.buf[0], 0xff);
    assert.equal(img0.buf[1], 0xd8);

    // Reorder: make the WebP (index 2) the cover.
    const re = await api(baseUrl, `/api/rooms/${roomId}/photos/order`, {
      method: 'PUT',
      token: mgr,
      body: { order: [2, 0, 1] }
    });
    assert.equal(re.status, 200, re.text);
    assert.deepEqual(storedPaths(roomId), [paths[2], paths[0], paths[1]]);
    const cover = await api(baseUrl, `/api/rooms/${roomId}/image/0`, { token: mgr });
    assert.equal(cover.buf.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(cover.buf.subarray(8, 12).toString('ascii'), 'WEBP');

    // Delete the cover: next becomes cover, file removed from disk.
    const del = await api(baseUrl, `/api/rooms/${roomId}/photos/0`, { method: 'DELETE', token: mgr });
    assert.equal(del.status, 200, del.text);
    assert.equal(del.json!.count, 2);
    assert.deepEqual(storedPaths(roomId), [paths[0], paths[1]]);
    assert.ok(!fs.existsSync(path.join(uploadDir, paths[2])), 'deleted photo file is gone');

    // Audit rows exist for upload/reorder/delete.
    const db = getDb();
    const audits = db
      .prepare("SELECT action FROM audit_logs WHERE entity_type = 'room' AND entity_id = ? ORDER BY id")
      .all(String(roomId)) as Array<{ action: string }>;
    assert.deepEqual(audits.map((a) => a.action), ['ROOM_PHOTOS_UPLOAD', 'ROOM_PHOTOS_REORDER', 'ROOM_PHOTO_DELETE']);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- extremes

test('extreme: huge file, wrong types, empty, many photos — Arabic, nothing stored', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const mgr = await login(baseUrl, 'manager');
    const roomId = roomIdOf('104');

    // Huge: valid JPEG magic but over the 2 MB post-compression cap.
    const huge = Buffer.concat([JPEG, Buffer.alloc(MAX_ROOM_PHOTO_BYTES)]);
    const hugeRes = await api(baseUrl, `/api/rooms/${roomId}/photos`, {
      method: 'POST',
      token: mgr,
      form: formOf([{ name: 'huge.jpg', type: 'image/jpeg', bytes: huge }])
    });
    assert.equal(hugeRes.status, 413, hugeRes.text);
    assert.match(hugeRes.json!.message, /أكبر من الحد المسموح/);

    // Wrong type: text renamed .jpg (magic bytes decide), GIF, empty.
    for (const bad of [
      { name: 'fake.jpg', type: 'image/jpeg', bytes: TEXT },
      { name: 'anim.gif', type: 'image/gif', bytes: GIF },
      { name: 'empty.jpg', type: 'image/jpeg', bytes: Buffer.alloc(0) },
      { name: 'doc.pdf', type: 'application/pdf', bytes: Buffer.from('%PDF-1.4 hello') }
    ]) {
      const res = await api(baseUrl, `/api/rooms/${roomId}/photos`, { method: 'POST', token: mgr, form: formOf([bad]) });
      assert.equal(res.status, 400, `${bad.name}: ${res.text}`);
      assert.match(res.json!.message, /مش صورة سليمة/);
      assert.ok(res.json!.message.includes(bad.name), 'error names the file');
    }

    // All-or-nothing: one good + one bad stores NOTHING.
    const mixed = await api(baseUrl, `/api/rooms/${roomId}/photos`, {
      method: 'POST',
      token: mgr,
      form: formOf([
        { name: 'good.jpg', type: 'image/jpeg', bytes: JPEG },
        { name: 'bad.jpg', type: 'image/jpeg', bytes: TEXT }
      ])
    });
    assert.equal(mixed.status, 400);
    assert.deepEqual(storedPaths(roomId), []);

    // Many: 13 in one request.
    const many = await api(baseUrl, `/api/rooms/${roomId}/photos`, {
      method: 'POST',
      token: mgr,
      form: formOf(Array.from({ length: 13 }, (_, i) => ({ name: `p${i}.jpg`, type: 'image/jpeg', bytes: JPEG })))
    });
    assert.equal(many.status, 400, many.text);
    assert.match(many.json!.message, /الحد الأقصى 12/);
    assert.deepEqual(storedPaths(roomId), []);

    // Fill to 10, then 3 more would exceed the room cap.
    const ten = await api(baseUrl, `/api/rooms/${roomId}/photos`, {
      method: 'POST',
      token: mgr,
      form: formOf(Array.from({ length: 10 }, (_, i) => ({ name: `p${i}.jpg`, type: 'image/jpeg', bytes: JPEG })))
    });
    assert.equal(ten.status, 201, ten.text);
    const over = await api(baseUrl, `/api/rooms/${roomId}/photos`, {
      method: 'POST',
      token: mgr,
      form: formOf(Array.from({ length: 3 }, (_, i) => ({ name: `q${i}.jpg`, type: 'image/jpeg', bytes: JPEG })))
    });
    assert.equal(over.status, 400);
    assert.match(over.json!.message, /تقدر ترفع 2 بس/);
    assert.equal(storedPaths(roomId).length, 10);

    // No files at all + unknown room.
    const none = await api(baseUrl, `/api/rooms/${roomId}/photos`, { method: 'POST', token: mgr, form: new FormData() });
    assert.equal(none.status, 400);
    assert.match(none.json!.message, /صورة واحدة على الأقل/);
    const ghost = await api(baseUrl, `/api/rooms/99999/photos`, {
      method: 'POST',
      token: mgr,
      form: formOf([{ name: 'a.jpg', type: 'image/jpeg', bytes: JPEG }])
    });
    assert.equal(ghost.status, 404);
    assert.match(ghost.json!.message, /الغرفة غير موجودة/);

    // Stale reorder + delete bad index.
    const stale = await api(baseUrl, `/api/rooms/${roomId}/photos/order`, {
      method: 'PUT',
      token: mgr,
      body: { order: [0, 1, 2] }
    });
    assert.equal(stale.status, 409);
    assert.match(stale.json!.message, /حدّث الصفحة/);
    const delBad = await api(baseUrl, `/api/rooms/${roomId}/photos/99`, { method: 'DELETE', token: mgr });
    assert.equal(delBad.status, 404);
    assert.match(delBad.json!.message, /مش موجودة/);
    assert.equal(storedPaths(roomId).length, 10);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------- permissions

test('permissions: reception view-only, accountant refused, fd_manager + rooms.photos work', async () => {
  const { baseUrl, close } = await bootFresh();
  try {
    const roomId = roomIdOf('201');
    const reception = await login(baseUrl, 'reception');
    const accountant = await login(baseUrl, 'accountant');
    const fd = await login(baseUrl, 'fd_manager');

    // Receptionist holds rooms.view: can list, cannot write.
    assert.equal((await api(baseUrl, `/api/rooms/${roomId}/photos`, { token: reception })).status, 200);
    const recUp = await api(baseUrl, `/api/rooms/${roomId}/photos`, {
      method: 'POST',
      token: reception,
      form: formOf([{ name: 'a.jpg', type: 'image/jpeg', bytes: JPEG }])
    });
    assert.equal(recUp.status, 403);
    assert.equal((await api(baseUrl, `/api/rooms/${roomId}/photos/order`, { method: 'PUT', token: reception, body: { order: [] } })).status, 403);
    assert.equal((await api(baseUrl, `/api/rooms/${roomId}/photos/0`, { method: 'DELETE', token: reception })).status, 403);

    // Accountant has no rooms.view at all.
    assert.equal((await api(baseUrl, `/api/rooms/${roomId}/photos`, { token: accountant })).status, 403);
    // Unauthenticated.
    assert.equal((await api(baseUrl, `/api/rooms/${roomId}/photos`)).status, 401);

    // Front-desk manager holds rooms.manage (+ rooms.photos by seed).
    const fdUp = await api(baseUrl, `/api/rooms/${roomId}/photos`, {
      method: 'POST',
      token: fd,
      form: formOf([{ name: 'a.jpg', type: 'image/jpeg', bytes: JPEG }])
    });
    assert.equal(fdUp.status, 201, fdUp.text);

    // The fine-grained permission alone (no rooms.manage) also works:
    // grant rooms.photos to the RECEPTIONIST role, fresh login picks it up.
    const db = getDb();
    const perm = db.prepare("SELECT id FROM permissions WHERE code = 'rooms.photos'").get() as { id: number } | undefined;
    assert.ok(perm, 'rooms.photos permission is seeded (migration 075)');
    const role = db.prepare("SELECT id FROM roles WHERE code = 'RECEPTIONIST'").get() as { id: number };
    db.prepare('INSERT OR IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)').run(role.id, perm!.id);
    const reception2 = await login(baseUrl, 'reception');
    const recUp2 = await api(baseUrl, `/api/rooms/${roomId}/photos`, {
      method: 'POST',
      token: reception2,
      form: formOf([{ name: 'b.png', type: 'image/png', bytes: PNG }])
    });
    assert.equal(recUp2.status, 201, recUp2.text);
    assert.equal(storedPaths(roomId).length, 2);
  } finally {
    await close();
  }
});
