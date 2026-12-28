// OCR upload-safety regression tests (WP-1 DoS fix).
//
// Baseline repro (2026-12-03, baseline-results.md §6): uploading a .txt
// file to POST /api/ocr/scan killed the whole server process — Tesseract's
// pixReadStream threw inside its worker thread, uncaught, and Node exited;
// /api/health went unreachable. These tests prove the fix:
//   1. a .txt upload is rejected 400 BEFORE Tesseract ever sees it —
//      both with an honest text/plain MIME and spoofed as image/png
//      (the multer MIME filter alone cannot stop the spoof);
//   2. a corrupt PNG (valid magic, garbage body) is a clean typed 400,
//      not a leaked sharp error and not a crash;
//   3. the server is still alive afterwards (health 200) and still
//      scans a valid image (201) — i.e. no DB row for the rejects and
//      no process death.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import { setupWebSocket } from '../server/ws.ts';
import { shutdownOcrPool } from '../server/services/ocrService.ts';

let server: http.Server;
let baseUrl: string;
const testDbPath = path.resolve(`./data/kelany-ocr-upload-safety-${Date.now()}.db`);

async function api(
  urlPath: string,
  options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}
) {
  const headers: Record<string, string> = { ...(options.headers || {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: BodyInit | undefined;
  if (options.body instanceof FormData) {
    body = options.body;
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function loginAs(username: string): Promise<string> {
  const res = await api('/api/auth/login', { method: 'POST', body: { username, password: 'Kelany@2026' } });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.json)}`);
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await api('/api/shifts/open', { method: 'POST', token: String((res.json as { token: string }).token), body: { shiftName: 'MORNING', openingCashCounted: 0 } });
  return String(res.json.token);
}

// Small valid PNG (blank white, long edge 1200px so it passes the OCR
// minimum-size / retake check) — same builder as e2e_acceptance.test.ts.
function createDummyPng(): Buffer {
  const w = 1200, h = 400;
  const raw = Buffer.alloc((w * 4 + 1) * h, 255);
  for (let y = 0; y < h; y++) raw[y * (w * 4 + 1)] = 0;
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c ^= buf[i];
      for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function ocrDocCount(): number {
  const db = getDb();
  return (db.prepare('SELECT COUNT(*) AS c FROM ocr_documents').get() as { c: number }).c;
}

test.before(async () => {
  const app = createApp({ dbPath: testDbPath, seed: true });
  server = http.createServer(app);
  setupWebSocket(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await shutdownOcrPool();
  closeDatabase();
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(testDbPath + suffix)) {
      try {
        fs.unlinkSync(testDbPath + suffix);
      } catch {
        // ignore cleanup race
      }
    }
  }
});

test('OCR upload safety: non-image uploads are rejected 400 and the server stays alive', async () => {
  const recToken = await loginAs('reception');
  const docsBefore = ocrDocCount();

  // 1. Plain .txt with an honest MIME — multer filter rejects it.
  const plainFd = new FormData();
  plainFd.append('image', new Blob(['This is not an image. It is a text file.'], { type: 'text/plain' }), 'note.txt');
  const plain = await api('/api/ocr/scan', { method: 'POST', token: recToken, body: plainFd });
  assert.equal(plain.status, 400);
  assert.equal(plain.json.error, 'UNSUPPORTED_FILE_TYPE');

  // 2. Same bytes SPOOFED as image/png — the MIME filter passes this;
  //    the magic-bytes check must catch it. This is the baseline DoS.
  const spoofFd = new FormData();
  spoofFd.append('image', new Blob(['This is not an image. It is a text file.'], { type: 'image/png' }), 'evil.png');
  const spoof = await api('/api/ocr/scan', { method: 'POST', token: recToken, body: spoofFd });
  assert.equal(spoof.status, 400);
  assert.equal(spoof.json.error, 'UNSUPPORTED_FILE_TYPE');

  // 3. Corrupt PNG: valid magic header, garbage body — typed 400, no
  //    leaked libvips internals, no SERVER_ERROR, no crash.
  const corruptFd = new FormData();
  corruptFd.append(
    'image',
    new Blob([new Uint8Array(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('this is not png data at all'.repeat(20))]))], { type: 'image/png' }),
    'corrupt.png'
  );
  const corrupt = await api('/api/ocr/scan', { method: 'POST', token: recToken, body: corruptFd });
  assert.equal(corrupt.status, 400);
  assert.notEqual(corrupt.json.error, 'SERVER_ERROR');
  assert.equal('message' in corrupt.json && !String(corrupt.json.message).includes('Vips'), true);

  // 4. The server is still alive: health responds, and no DB rows were
  //    created for any rejected upload.
  const health = await api('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.status, 'ok');
  assert.equal(ocrDocCount(), docsBefore);

  // 5. ...and it still scans: a valid image returns 201 afterwards.
  const okFd = new FormData();
  okFd.append('image', new Blob([new Uint8Array(createDummyPng())], { type: 'image/png' }), 'blank.png');
  const ok = await api('/api/ocr/scan', { method: 'POST', token: recToken, body: okFd });
  assert.equal(ok.status, 201);
  assert.equal(ocrDocCount(), docsBefore + 1);
});
