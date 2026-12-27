import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import fs from 'node:fs';
import path from 'node:path';
import { kelanyUploadDir } from '../utils/paths.ts';

/**
 * Unified durable-file storage (Vercel batch 2).
 *
 * Two backends, one contract — the DB always stores a storage KEY of
 * the form `<bucket>/<name>`:
 *
 * - Supabase Storage, when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY
 *   are set. The service-role key bypasses RLS, so the buckets stay
 *   PRIVATE with zero policies and every download goes through the
 *   existing authenticated, permission-gated API routes (proxy
 *   streaming). No public URLs, no signed URLs for guest documents.
 * - Local disk otherwise (local dev / PC + tunnel, unchanged):
 *   `<uploadDir>/<bucket>/<name>`.
 *
 * On Vercel the filesystem is ephemeral, so local mode there would
 * silently lose files on cold start — uploads in that configuration
 * fail with a clear config error instead of pretending to save.
 *
 * Legacy values keep resolving in local mode: OCR rows stored a raw
 * filesystem path, receipt/proof rows stored a cwd-relative path like
 * `data/uploads/expense-receipts/exp-….jpg`. normalizeStoredKey()
 * maps those to key form; anything unrecognised is returned as-is and
 * the caller falls back to a direct local-file read.
 */

export const STORAGE_BUCKETS = {
  ocrDocuments: 'ocr-documents',
  expenseReceipts: 'expense-receipts',
  paymentProofs: 'payment-proofs',
  roomPhotos: 'room-photos',
  // Private bucket for JSON backup snapshots (migration 068).
  // Must be created once in Supabase Storage (Private); until then
  // backupService falls back to the backup_payloads table and the
  // UI says so — a backup is never silently lost.
  backups: 'backups',
} as const;

const KNOWN_BUCKETS: string[] = Object.values(STORAGE_BUCKETS);

export class StorageError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 500) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export function storageMode(): 'supabase' | 'local' {
  return process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY
    ? 'supabase'
    : 'local';
}

function assertWritableBackend(bucket: string): void {
  if (storageMode() === 'local' && process.env.VERCEL) {
    throw new StorageError(
      'STORAGE_NOT_CONFIGURED',
      `تخزين الملفات غير مهيأ على Vercel: عيّن SUPABASE_URL و SUPABASE_SERVICE_ROLE_KEY وأنشئ bucket «${bucket}» في Supabase Storage — الملف لم يُحفظ. ` +
        `(Supabase Storage is not configured; file NOT saved. Set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY and create the private bucket "${bucket}".)`
    );
  }
}

function bucketMissingError(bucket: string): StorageError {
  return new StorageError(
    'STORAGE_BUCKET_MISSING',
    `bucket التخزين «${bucket}» غير موجود في Supabase — أنشئه من لوحة Supabase (Storage → New bucket، Private) ثم أعد المحاولة. الملف لم يُحفظ. ` +
      `(Supabase Storage bucket "${bucket}" does not exist; create it as a private bucket, then retry. File NOT saved.)`
  );
}

function isBucketMissing(message: string): boolean {
  return /bucket not found/i.test(message);
}

/* ------------------------------------------------------------------ */
/* Client (injectable for tests — no real network/credentials there)  */
/* ------------------------------------------------------------------ */

type StorageClientLike = Pick<SupabaseClient, 'storage'>;

let client: SupabaseClient | null = null;
let testClient: StorageClientLike | null = null;

/** Test seam: inject a mocked Supabase client (null clears it). */
export function __setStorageClientForTests(fake: StorageClientLike | null): void {
  testClient = fake;
}

function getStorageClient(): StorageClientLike {
  if (testClient) return testClient;
  if (client) return client;
  const url = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) {
    throw new StorageError(
      'STORAGE_NOT_CONFIGURED',
      'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set to use Supabase Storage.'
    );
  }
  client = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return client;
}

/* ------------------------------------------------------------------ */
/* Key handling                                                        */
/* ------------------------------------------------------------------ */

function assertSafeName(name: string): void {
  if (
    !name ||
    name.startsWith('/') ||
    /^[a-zA-Z]:/.test(name) ||
    name.split('/').includes('..') ||
    name.includes('\\')
  ) {
    throw new StorageError('STORAGE_INVALID_KEY', `Invalid storage key: ${name}`, 400);
  }
}

/**
 * Map a stored DB value to canonical `<bucket>/<name>` key form.
 * Handles new keys, legacy cwd-relative paths
 * (`data/uploads/expense-receipts/exp-….jpg`) and legacy absolute
 * paths containing a known bucket segment. Unrecognised values are
 * returned unchanged (callers may still resolve them as local files).
 */
export function normalizeStoredKey(value: string | null | undefined): string | null {
  if (!value) return null;
  const v = String(value).trim().replace(/\\/g, '/');
  if (!v) return null;
  for (const bucket of KNOWN_BUCKETS) {
    if (v.startsWith(`${bucket}/`)) return v;
    const marker = `/${bucket}/`;
    const idx = v.indexOf(marker);
    if (idx >= 0) return v.slice(idx + 1);
  }
  return v;
}

/** Split a canonical key into bucket + name, or null if not a key. */
export function parseStoredKey(
  value: string | null | undefined
): { bucket: string; name: string } | null {
  const key = normalizeStoredKey(value);
  if (!key) return null;
  const slash = key.indexOf('/');
  if (slash <= 0) return null;
  const bucket = key.slice(0, slash);
  if (!KNOWN_BUCKETS.includes(bucket)) return null;
  return { bucket, name: key.slice(slash + 1) };
}

/**
 * Does a stored DB value belong to `bucket` (QA 2026-12-27)? A row
 * planted with another bucket's key — a room photo pointing at
 * `ocr-documents/…` (a guest ID scan), a maintenance photo or OCR
 * document pointing at `backups/…` — must never be served or deleted
 * through the wrong feature's route. Canonical keys must name this
 * bucket; legacy raw paths must sit under this bucket's upload dir.
 */
export function storedValueBelongsToBucket(
  value: string | null | undefined,
  bucket: string
): boolean {
  if (!value) return false;
  const parsed = parseStoredKey(value);
  if (parsed) return parsed.bucket === bucket && parsed.name.length > 0;
  const base = path.resolve(kelanyUploadDir(), bucket);
  const full = path.resolve(String(value).trim());
  return full.startsWith(base + path.sep);
}

/* ------------------------------------------------------------------ */
/* Local-disk backend                                                  */
/* ------------------------------------------------------------------ */

function localFilePath(bucket: string, name: string): string {
  assertSafeName(name);
  const base = path.resolve(kelanyUploadDir(), bucket);
  const full = path.resolve(base, name);
  if (full !== base && !full.startsWith(base + path.sep)) {
    throw new StorageError('STORAGE_INVALID_KEY', 'Invalid storage path', 400);
  }
  return full;
}

const CONTENT_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
};

export function contentTypeForName(name: string): string {
  return CONTENT_TYPES[path.extname(name).toLowerCase()] || 'application/octet-stream';
}

/* ------------------------------------------------------------------ */
/* Operations                                                          */
/* ------------------------------------------------------------------ */

/**
 * Pre-flight: in Supabase mode, fail fast (before burning OCR CPU)
 * if the bucket does not exist. No-op in local mode.
 */
export async function assertBucketReady(bucket: string): Promise<void> {
  assertWritableBackend(bucket);
  if (storageMode() !== 'supabase') return;
  const supabase = getStorageClient();
  const { error } = await supabase.storage.getBucket(bucket);
  if (error) {
    if (isBucketMissing(error.message)) throw bucketMissingError(bucket);
    throw new StorageError(
      'STORAGE_UNAVAILABLE',
      `تعذّر الوصول إلى تخزين Supabase (bucket «${bucket}»): ${error.message} — أعد المحاولة. ` +
        `(Supabase Storage check failed for bucket "${bucket}": ${error.message})`,
      502
    );
  }
}

/** Store bytes durably; returns the canonical `<bucket>/<name>` key. */
export async function putObject(
  bucket: string,
  name: string,
  buffer: Buffer,
  contentType: string
): Promise<string> {
  assertSafeName(name);
  assertWritableBackend(bucket);
  if (storageMode() === 'local') {
    const full = localFilePath(bucket, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, buffer);
    return `${bucket}/${name}`;
  }
  const supabase = getStorageClient();
  const { error } = await supabase.storage
    .from(bucket)
    .upload(name, buffer, { contentType, upsert: true });
  if (error) {
    if (isBucketMissing(error.message)) throw bucketMissingError(bucket);
    throw new StorageError(
      'STORAGE_UPLOAD_FAILED',
      `فشل حفظ الملف في تخزين Supabase (bucket «${bucket}»): ${error.message} — الملف لم يُحفظ، أعد المحاولة. ` +
        `(Failed to save file to Supabase Storage bucket "${bucket}": ${error.message}. File NOT saved.)`,
      502
    );
  }
  return `${bucket}/${name}`;
}

export interface StoredObject {
  buffer: Buffer;
  contentType: string;
}

/** Read bytes back, or null when the object does not exist. */
export async function getObject(bucket: string, name: string): Promise<StoredObject | null> {
  assertSafeName(name);
  if (storageMode() === 'local') {
    const full = localFilePath(bucket, name);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
    return { buffer: fs.readFileSync(full), contentType: contentTypeForName(name) };
  }
  const supabase = getStorageClient();
  const { data, error } = await supabase.storage.from(bucket).download(name);
  if (error || !data) {
    if (error && isBucketMissing(error.message)) throw bucketMissingError(bucket);
    return null;
  }
  const buffer = Buffer.from(await data.arrayBuffer());
  const contentType =
    data.type && data.type !== 'application/octet-stream'
      ? data.type
      : contentTypeForName(name);
  return { buffer, contentType };
}

/**
 * Resolve a stored DB value to bytes: canonical keys go through the
 * active backend; legacy raw filesystem paths are read directly
 * (local mode only — in Supabase mode those files live on the old
 * PC disk, not in the cloud, so they honestly 404).
 */
export async function getStoredObject(
  value: string | null | undefined
): Promise<StoredObject | null> {
  const parsed = parseStoredKey(value);
  if (parsed) return getObject(parsed.bucket, parsed.name);
  if (!value || storageMode() !== 'local') return null;
  const full = path.resolve(String(value));
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
  return { buffer: fs.readFileSync(full), contentType: contentTypeForName(full) };
}

/** Best-effort delete; a missing object never blocks the caller. */
export async function deleteStoredObject(value: string | null | undefined): Promise<void> {
  const parsed = parseStoredKey(value);
  if (!parsed) {
    if (value && storageMode() === 'local') {
      try {
        fs.unlinkSync(path.resolve(String(value)));
      } catch {
        /* already gone */
      }
    }
    return;
  }
  if (storageMode() === 'local') {
    try {
      fs.unlinkSync(localFilePath(parsed.bucket, parsed.name));
    } catch {
      /* already gone */
    }
    return;
  }
  try {
    const supabase = getStorageClient();
    await supabase.storage.from(parsed.bucket).remove([parsed.name]);
  } catch {
    /* best effort: row deletion must not be blocked by storage */
  }
}
