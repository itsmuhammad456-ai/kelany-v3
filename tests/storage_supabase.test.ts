import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../server/index.ts';
import { closeDatabase, getDb } from '../server/db/connection.ts';
import {
  STORAGE_BUCKETS,
  StorageError,
  __setStorageClientForTests,
  assertBucketReady,
  getObject,
  getStoredObject,
  normalizeStoredKey,
  parseStoredKey,
  putObject,
  storageMode,
} from '../server/db/storage.ts';

/**
 * Vercel batch 2: durable uploads to Supabase Storage.
 * The Supabase client is MOCKED in-memory — no real network, no real
 * credentials, nothing touches Muhammad's project. Covers:
 * upload→key→download round-trip, missing-bucket clear error,
 * local-mode fallback unchanged, Vercel-without-env refuses to save,
 * legacy path normalisation, and the auth/permission gates on the
 * proxy download routes with the Supabase backend active.
 */

interface FakeObject { buffer: Buffer; contentType: string }

function makeFakeSupabase(existingBuckets: string[]) {
  const objects = new Map<string, FakeObject>();
  const buckets = new Set(existingBuckets);
  const client = {
    storage: {
      async getBucket(bucket: string) {
        if (!buckets.has(bucket)) {
          return { data: null, error: { message: 'Bucket not found' } };
        }
        return { data: { id: bucket, name: bucket, public: false }, error: null };
      },
      from(bucket: string) {
        return {
          async upload(name: string, buffer: Buffer, opts?: { contentType?: string }) {
            if (!buckets.has(bucket)) {
              return { data: null, error: { message: 'Bucket not found' } };
            }
            objects.set(`${bucket}/${name}`, {
              buffer: Buffer.from(buffer),
              contentType: opts?.contentType || 'application/octet-stream',
            });
            return { data: { path: name }, error: null };
          },
          async download(name: string) {
            if (!buckets.has(bucket)) {
              return { data: null, error: { message: 'Bucket not found' } };
            }
            const obj = objects.get(`${bucket}/${name}`);
            if (!obj) return { data: null, error: { message: 'Object not found' } };
            return {
              data: new Blob([new Uint8Array(obj.buffer)], { type: obj.contentType }),
              error: null,
            };
          },
          async remove(names: string[]) {
            for (const n of names) objects.delete(`${bucket}/${n}`);
            return { data: [], error: null };
          },
        };
      },
    },
  };
  return { client, objects };
}

const ENV_KEYS = ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'VERCEL', 'KELANY_UPLOAD_DIR'] as const;

function snapshotEnv(): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) snap[k] = process.env[k];
  return snap;
}

function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const k of ENV_KEYS) {
    if (snap[k] === undefined) delete process.env[k];
    else process.env[k] = snap[k];
  }
  __setStorageClientForTests(null);
}

function useSupabaseEnv(): void {
  process.env.SUPABASE_URL = 'https://example.invalid';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-not-a-real-key';
  delete process.env.VERCEL;
}

test('storage: supabase round-trip upload→key→download (mocked)', async () => {
  const snap = snapshotEnv();
  try {
    useSupabaseEnv();
    const fake = makeFakeSupabase([STORAGE_BUCKETS.expenseReceipts]);
    __setStorageClientForTests(fake.client as never);
    assert.equal(storageMode(), 'supabase');

    const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const key = await putObject(STORAGE_BUCKETS.expenseReceipts, 'exp-test.jpg', bytes, 'image/jpeg');
    assert.equal(key, 'expense-receipts/exp-test.jpg');

    const got = await getObject(STORAGE_BUCKETS.expenseReceipts, 'exp-test.jpg');
    assert.ok(got);
    assert.deepEqual(got.buffer, bytes);
    assert.equal(got.contentType, 'image/jpeg');

    const viaKey = await getStoredObject(key);
    assert.ok(viaKey);
    assert.deepEqual(viaKey.buffer, bytes);

    assert.equal(await getObject(STORAGE_BUCKETS.expenseReceipts, 'missing.jpg'), null);
  } finally {
    restoreEnv(snap);
  }
});

test('storage: missing bucket fails clearly, never silently drops', async () => {
  const snap = snapshotEnv();
  try {
    useSupabaseEnv();
    const fake = makeFakeSupabase([]); // no buckets at all
    __setStorageClientForTests(fake.client as never);

    await assert.rejects(
      putObject(STORAGE_BUCKETS.paymentProofs, 'pay-x.jpg', Buffer.from('x'), 'image/jpeg'),
      (err: unknown) => {
        assert.ok(err instanceof StorageError);
        assert.equal(err.code, 'STORAGE_BUCKET_MISSING');
        assert.match(err.message, /payment-proofs/);
        assert.match(err.message, /لم يُحفظ/);
        return true;
      }
    );
    await assert.rejects(assertBucketReady(STORAGE_BUCKETS.ocrDocuments), (err: unknown) => {
      assert.ok(err instanceof StorageError);
      assert.equal(err.code, 'STORAGE_BUCKET_MISSING');
      return true;
    });
  } finally {
    restoreEnv(snap);
  }
});

test('storage: local-mode fallback unchanged + legacy paths resolve', async () => {
  const snap = snapshotEnv();
  const dir = path.resolve(`./data/kelany-storage-test-${Date.now()}-${process.pid}`);
  try {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.VERCEL;
    process.env.KELANY_UPLOAD_DIR = dir;
    __setStorageClientForTests(null);
    assert.equal(storageMode(), 'local');

    const bytes = Buffer.from('receipt-bytes');
    const key = await putObject(STORAGE_BUCKETS.expenseReceipts, 'exp-local.pdf', bytes, 'application/pdf');
    assert.equal(key, 'expense-receipts/exp-local.pdf');
    assert.ok(fs.existsSync(path.join(dir, 'expense-receipts', 'exp-local.pdf')));

    const got = await getStoredObject(key);
    assert.ok(got);
    assert.deepEqual(got.buffer, bytes);
    assert.equal(got.contentType, 'application/pdf');

    // Legacy cwd-relative value normalises to the same key and resolves.
    assert.equal(
      normalizeStoredKey('data/uploads/expense-receipts/exp-local.pdf'),
      'expense-receipts/exp-local.pdf'
    );
    const legacy = await getStoredObject('data/uploads/expense-receipts/exp-local.pdf');
    assert.ok(legacy);
    assert.deepEqual(legacy.buffer, bytes);

    // Legacy raw filesystem path (old OCR rows) still reads locally.
    const rawPath = path.join(dir, 'ocr', 'rawscan');
    fs.mkdirSync(path.dirname(rawPath), { recursive: true });
    fs.writeFileSync(rawPath, bytes);
    const raw = await getStoredObject(rawPath);
    assert.ok(raw);
    assert.deepEqual(raw.buffer, bytes);

    // Unrecognised values pass through normalisation untouched.
    assert.equal(normalizeStoredKey('uploads/test-receipt.jpg'), 'uploads/test-receipt.jpg');
    assert.equal(parseStoredKey('uploads/test-receipt.jpg'), null);
    assert.deepEqual(parseStoredKey('ocr-documents/abc.jpg'), {
      bucket: 'ocr-documents',
      name: 'abc.jpg',
    });
  } finally {
    restoreEnv(snap);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('storage: Vercel without Supabase env refuses to pretend-save', async () => {
  const snap = snapshotEnv();
  try {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    process.env.VERCEL = '1';
    __setStorageClientForTests(null);
    await assert.rejects(
      putObject(STORAGE_BUCKETS.ocrDocuments, 'x.jpg', Buffer.from('x'), 'image/jpeg'),
      (err: unknown) => {
        assert.ok(err instanceof StorageError);
        assert.equal(err.code, 'STORAGE_NOT_CONFIGURED');
        return true;
      }
    );
  } finally {
    restoreEnv(snap);
  }
});

/* ------------------------------------------------------------------ */
/* Integration: proxy downloads keep auth + permission gates           */
/* ------------------------------------------------------------------ */

let bootN = 0;

async function bootFresh(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  bootN += 1;
  const dbPath = path.resolve(`./data/kelany-storage-${Date.now()}-${bootN}.db`);
  const app = createApp({ dbPath, seed: true });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) {
      fs.rmSync(dbPath + suffix, { force: true });
    }
  };
  return { baseUrl, close };
}

async function login(baseUrl: string, username: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'Kelany@2026' }),
  });
  assert.equal(res.status, 200, `login ${username}`);
  const body = (await res.json()) as { token: string };
  // Shift gate (2026-12-28): receptionist writes need his open shift.
  if (username === 'reception') await fetch(`${baseUrl}/api/shifts/open`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${body.token}` }, body: JSON.stringify({ shiftName: 'MORNING', openingCashCounted: 0 }) });
  return body.token;
}

test('storage integration: uploads land in Supabase buckets, downloads stay gated', async () => {
  const snap = snapshotEnv();
  useSupabaseEnv();
  const fake = makeFakeSupabase([
    STORAGE_BUCKETS.ocrDocuments,
    STORAGE_BUCKETS.expenseReceipts,
    STORAGE_BUCKETS.paymentProofs,
    STORAGE_BUCKETS.roomPhotos,
  ]);
  __setStorageClientForTests(fake.client as never);
  const { baseUrl, close } = await bootFresh();
  try {
    const rec = await login(baseUrl, 'reception');
    const mgr = await login(baseUrl, 'manager');
    const admin = await login(baseUrl, 'admin');
    const laundry = await login(baseUrl, 'laundry');

    // Payment proof upload → key form, bytes in the (mocked) bucket.
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    );
    const fd = new FormData();
    fd.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'proof.png');
    const up = await fetch(`${baseUrl}/api/payments/proofs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rec}` },
      body: fd,
    });
    assert.equal(up.status, 201);
    const upBody = (await up.json()) as { path: string };
    assert.match(upBody.path, /^payment-proofs\/pay-p\d+-\d+-[0-9a-f]+\.(jpg|png)$/);
    assert.ok(fake.objects.has(upBody.path), 'proof bytes stored in bucket');

    const name = upBody.path.split('/').pop() as string;
    const ok = await fetch(`${baseUrl}/api/files/payment-proofs/${name}`, {
      headers: { Authorization: `Bearer ${mgr}` },
    });
    assert.equal(ok.status, 200);
    // Re-encoded on upload (QA 2026-12-26): PNG magic, not byte-equal.
    assert.equal(Buffer.from(await ok.arrayBuffer()).subarray(0, 4).toString('hex'), '89504e47');
    assert.match(ok.headers.get('content-disposition') || '', new RegExp(name));

    const anon = await fetch(`${baseUrl}/api/files/payment-proofs/${name}`);
    assert.equal(anon.status, 401);
    const noPerm = await fetch(`${baseUrl}/api/files/payment-proofs/${name}`, {
      headers: { Authorization: `Bearer ${laundry}` },
    });
    assert.equal(noPerm.status, 403);

    // Expense receipt upload → key form + gated download.
    const fd2 = new FormData();
    fd2.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'receipt.png');
    const up2 = await fetch(`${baseUrl}/api/expenses/receipts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rec}` },
      body: fd2,
    });
    assert.equal(up2.status, 201);
    const up2Body = (await up2.json()) as { path: string };
    assert.match(up2Body.path, /^expense-receipts\/exp-p\d+-\d+-[0-9a-f]+\.png$/);
    const rName = up2Body.path.split('/').pop() as string;
    const rOk = await fetch(`${baseUrl}/api/files/expense-receipts/${rName}`, {
      headers: { Authorization: `Bearer ${mgr}` },
    });
    assert.equal(rOk.status, 200);
    assert.equal(Buffer.from(await rOk.arrayBuffer()).subarray(0, 4).toString('hex'), '89504e47');

    // OCR document image: planted row pointing at a bucket key.
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    await putObject(STORAGE_BUCKETS.ocrDocuments, 'planted-card.jpg', jpeg, 'image/jpeg');
    const db = getDb();
    const adminRow = await db
      .prepare("SELECT id, property_id FROM users WHERE username = 'admin'")
      .get() as { id: number; property_id: number };
    const ins = await db
      .prepare(
        `INSERT INTO ocr_documents (property_id, document_type, image_path, raw_text, extracted_json,
           confidence_json, overall_confidence, status, requires_human_review, scanned_by)
         VALUES (?, 'EGY_ID_FRONT', 'ocr-documents/planted-card.jpg', '', '{}', '{}', 0.9, 'PENDING_REVIEW', true, ?)`
      )
      .run(adminRow.property_id, adminRow.id);
    const docId = Number(ins.lastInsertRowid);

    const img = await fetch(`${baseUrl}/api/ocr/image/${docId}`, {
      headers: { Authorization: `Bearer ${admin}` },
    });
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await img.arrayBuffer()), jpeg);

    const imgNoPerm = await fetch(`${baseUrl}/api/ocr/image/${docId}`, {
      headers: { Authorization: `Bearer ${laundry}` },
    });
    assert.equal(imgNoPerm.status, 403);
    const imgAnon = await fetch(`${baseUrl}/api/ocr/image/${docId}`);
    assert.equal(imgAnon.status, 401);
  } finally {
    await close();
    restoreEnv(snap);
  }
});
