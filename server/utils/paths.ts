import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Resolve a file/dir inside the repo's server/ tree (assets,
 * migrations-pg SQL) in every runtime layout:
 *  - local `node server/index.ts`: this module is server/utils/, so
 *    ../<segments> is server/<segments>;
 *  - Vercel: server code is esbuild-bundled into dist-server/index.js
 *    (scripts/build-vercel-api.mjs), so import.meta.url points there
 *    and ../server/<segments> is the copy shipped via includeFiles
 *    in vercel.json; cwd is the function root (/var/task) too.
 * Plain `new URL('../assets/...', import.meta.url)` at call sites
 * broke under bundling, hence this helper. First existing candidate
 * wins; if none exists the cwd-based path is returned so error
 * messages name the expected location.
 */
export function resolveServerPath(...segments: string[]): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(process.cwd(), 'server', ...segments),
    path.resolve(moduleDir, '..', 'server', ...segments),
    path.resolve(moduleDir, '..', ...segments),
    path.resolve(moduleDir, '..', '..', 'server', ...segments),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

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
