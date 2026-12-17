import fs from 'node:fs';
import path from 'node:path';

/**
 * Upload base directory.
 *
 * Local / always-on host: KELANY_UPLOAD_DIR or ./data/uploads
 * (unchanged behaviour).
 *
 * Vercel serverless: the deployment filesystem is read-only except
 * /tmp, and route modules create their upload dirs at import time —
 * pointing the default at ./data/uploads there would crash the
 * function on cold start (EROFS) before any request is served. So on
 * Vercel the default base is /tmp/kelany-uploads. Files there are
 * EPHEMERAL (lost when the instance is recycled): since Vercel
 * batch 2 durable uploads live in Supabase Storage
 * (server/db/storage.ts) and /tmp only holds per-request scratch
 * (e.g. the OCR scan temp file while the engine reads it).
 * An explicit KELANY_UPLOAD_DIR always wins.
 */
export function kelanyUploadDir(...segments: string[]): string {
  const base =
    process.env.KELANY_UPLOAD_DIR ||
    (process.env.VERCEL ? '/tmp/kelany-uploads' : './data/uploads');
  return path.resolve(base, ...segments);
}

/**
 * mkdir -p that never crashes module import on a read-only
 * filesystem. On Vercel the upload base is /tmp (writable), so this
 * is belt-and-braces for any other read-only deployment; the actual
 * upload then fails at request time with a clear error instead of
 * taking the whole function down at cold start.
 */
export function ensureDir(dir: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    console.warn(`[Kelany HMS] Could not create directory ${dir}:`, err);
  }
}
