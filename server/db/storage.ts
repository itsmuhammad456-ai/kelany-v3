import { createClient } from '@supabase/supabase-js';
import type { SupabaseClient } from '@supabase/supabase-js';
import fs from 'node:fs';
import path from 'node:path';
import { kelanyUploadDir } from '../utils/paths.ts';

// Storage backend: Supabase Storage when SUPABASE_URL +
// SUPABASE_SERVICE_ROLE_KEY are set, otherwise a local-disk fallback that
// keeps the same contract (the DB stores only the relative path
// `<bucket>/<file>`). The fallback exists so OCR scans (and receipt /
// payment-proof uploads) work on a local/staging server without cloud env;
// it is NOT a substitute for the `ocr-documents` bucket on the cloud
// project — the bucket must still be created before cutover, because
// getSignedUrl() has no local equivalent (the view route 404s without
// Supabase env) and locally-stored files do not travel with the database.
let client: SupabaseClient | null = null;

function useLocalStorage(): boolean {
  return !process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY;
}

function localBaseDir(): string {
  return kelanyUploadDir();
}

function localFilePath(bucket: string, filePath: string): string {
  const base = path.resolve(localBaseDir(), bucket);
  const full = path.resolve(base, filePath);
  if (full !== base && !full.startsWith(base + path.sep)) {
    throw new Error('Invalid storage path');
  }
  return full;
}

function stripBucketPrefix(bucket: string, storedPath: string): string {
  return storedPath.startsWith(`${bucket}/`)
    ? storedPath.slice(bucket.length + 1)
    : storedPath;
}

function getStorageClient(): SupabaseClient {
  if (client) return client;
  const url = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !serviceRoleKey) {
    throw new Error(
      'SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set to use Supabase Storage.'
    );
  }
  client = createClient(url, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return client;
}

export async function uploadToStorage(
  bucket: string,
  filePath: string,
  buffer: Buffer,
  contentType: string
): Promise<string> {
  if (useLocalStorage()) {
    const full = localFilePath(bucket, filePath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, buffer);
    return `${bucket}/${filePath}`;
  }
  const supabase = getStorageClient();
  const { data, error } = await supabase.storage
    .from(bucket)
    .upload(filePath, buffer, { contentType, upsert: true });
  if (error) {
    throw new Error(
      `Failed to upload ${filePath} to bucket ${bucket}: ${error.message}`
    );
  }
  return data.path;
}

export async function getSignedUrl(
  bucket: string,
  filePath: string,
  expiresInSeconds: number = 3600
): Promise<string> {
  if (useLocalStorage()) {
    // No local equivalent: the view route returns 404 without Supabase env.
    // The file itself is on local disk (see uploadToStorage fallback).
    throw new Error(
      'Local storage fallback: signed URLs need Supabase Storage ' +
        '(SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY). Create the ' +
        `'${bucket}' bucket before cutover.`
    );
  }
  const supabase = getStorageClient();
  const { data, error } = await supabase.storage
    .from(bucket)
    .createSignedUrl(filePath, expiresInSeconds);
  if (error) {
    throw new Error(
      `Failed to create signed URL for ${filePath} in bucket ${bucket}: ${error.message}`
    );
  }
  return data.signedUrl;
}

export async function deleteFromStorage(
  bucket: string,
  filePath: string
): Promise<void> {
  if (useLocalStorage()) {
    try {
      fs.unlinkSync(localFilePath(bucket, stripBucketPrefix(bucket, filePath)));
    } catch {
      // best effort: the file may already be gone
    }
    return;
  }
  const supabase = getStorageClient();
  const { error } = await supabase.storage.from(bucket).remove([filePath]);
  if (error) {
    throw new Error(
      `Failed to delete ${filePath} from bucket ${bucket}: ${error.message}`
    );
  }
}
