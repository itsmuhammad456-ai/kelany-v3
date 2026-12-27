import {
  cacheReadonlyBoard,
  clearPendingIdempotencyKey,
  idempotencyFingerprint,
  loadPendingIdempotencyKeys,
  offlineKindFor,
  offlineQueue,
  readCachedBoard,
  savePendingIdempotencyKeys,
  type OfflineOp
} from './offlineQueue';

const TOKEN_STORAGE_KEY = 'kelany_hms_token';

/** Returned (never faked as server success) when a booking/payment was queued offline. */
export interface QueuedOfflineResult {
  queuedOffline: true;
  offlineOpId: string;
  message: string;
}

export function isQueuedOffline(v: unknown): v is QueuedOfflineResult {
  return Boolean(v && typeof v === 'object' && (v as QueuedOfflineResult).queuedOffline === true);
}

export const OFFLINE_QUEUED_MESSAGE =
  'غير متصل — العملية اتحفظت على الجهاز ده وهتتزامن تلقائيًا أول ما الاتصال يرجع. لسه ما اتأكدتش من الخادم.';

/**
 * Sync the offline queue now (online event / timer / «مزامنة الآن»).
 * Each op replays with its ORIGINAL Idempotency-Key, so a request
 * that reached the server before the drop replays the stored
 * response instead of creating a second booking/payment.
 */
export async function syncOfflineQueueNow() {
  // QA 2026-12-24: syncing logged-out burned attempts on 401s.
  if (!getStoredToken()) {
    return { synced: 0, conflicts: 0, failed: 0, remaining: (await offlineQueue.list()).length, stoppedForRetry: true };
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { synced: 0, conflicts: 0, failed: 0, remaining: (await offlineQueue.list()).length, stoppedForRetry: true };
  }
  return offlineQueue.sync(async (op: OfflineOp) => {
    const headers = new Headers({
      'Content-Type': 'application/json',
      'Idempotency-Key': op.id,
      // When the op was created on this device: lets the server tell
      // a cross-device duplicate (same payload, same minute) from a
      // legitimately repeated installment queued hours apart.
      'X-Offline-Created-At': String(op.createdAt)
    });
    const token = getStoredToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);
    let res: Response;
    try {
      res = await fetch(apiUrl(op.path), { method: op.method, headers, body: op.body });
    } catch {
      throw new ApiError(0, 'NETWORK_ERROR', 'تعذّر الوصول للخادم — هتتعاد المحاولة تلقائيًا');
    }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { message: text }; }
    if (!res.ok) {
      throw new ApiError(res.status, String(json.error || 'HTTP_ERROR'),
        String(json.message || 'رفض الخادم العملية'), json);
    }
    // QA 2026-12-26: definitive server answer — release the pending
    // fingerprint key, or the next identical payment inside 24h
    // reuses it and the server replays THIS response instead of
    // recording the new money.
    try { clearPendingIdempotencyKey(localStorage, op.id); } catch { /* storage unavailable */ }
    return json;
  });
}

/** Human discard of a queued op: also releases its fingerprint key. */
export async function discardOfflineOp(id: string): Promise<void> {
  await offlineQueue.remove(id);
  try { clearPendingIdempotencyKey(localStorage, id); } catch { /* storage unavailable */ }
}

/**
 * Base URL of the Kelany backend API.
 *
 * - Local dev / the all-in-one server: leave `VITE_API_URL` unset and the
 *   frontend talks to the same origin (relative `/api/...`, as before).
 * - Deployed frontend (Vercel static hosting): set `VITE_API_URL` to the
 *   always-on backend's public URL (e.g. `https://kelany-api.onrender.com`)
 *   in the Vercel dashboard — the built frontend then calls the backend
 *   cross-origin instead of `<vercel-domain>/api/...`, which would 404.
 * The value is a build-time Vite env var, baked into the bundle at build.
 */
export const API_BASE: string = (import.meta.env.VITE_API_URL ?? '').trim().replace(/\/+$/, '');

/**
 * Resolve an API path against {@link API_BASE}. Absolute URLs (e.g. a
 * Supabase signed URL) pass through unchanged; relative paths are
 * prefixed with the base only when one is configured.
 */
export function apiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  if (!API_BASE) return path;
  return `${API_BASE}${path.startsWith('/') ? path : `/${path}`}`;
}

/**
 * WebSocket URL of the backend (`/ws`). Empty when no `VITE_API_URL` is
 * set — callers then fall back to the same-origin host.
 */
export const WS_URL: string = API_BASE ? `${API_BASE.replace(/^http/i, 'ws')}/ws` : '';

export function getStoredToken(): string | null {
  return localStorage.getItem(TOKEN_STORAGE_KEY);
}

export function setStoredToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
  else localStorage.removeItem(TOKEN_STORAGE_KEY);
}

export function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export class ApiError extends Error {
  status: number;
  code: string;
  data?: unknown;
  constructor(status: number, code: string, message: string, data?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

// In-flight GET dedupe: several components mounting together (tab
// switch, page + widgets) often request the same endpoint at once;
// they now share one network request instead of N identical ones.
const inFlightGets = new Map<string, Promise<unknown>>();

// Stable idempotency (track B 2026-12-23): a fresh key per call made
// the server-side protection useless exactly when it matters — a
// double-tap, or a retry after a timeout where the server had already
// saved. Now: identical in-flight writes share one request; the key
// is persisted BEFORE sending and only cleared on a definitive answer
// (success or 4xx). A network drop / 5xx / page reload keeps the key,
// so re-sending the identical operation replays the original result
// instead of duplicating money. A legitimately repeated identical
// payment after a confirmed success gets a fresh key (cleared above).
const inFlightWrites = new Map<string, Promise<unknown>>();

function idemFingerprint(path: string, options: RequestInit): string {
  const body = typeof options.body === 'string' ? options.body : '';
  // QA 2026-12-27: hash only — the raw body (which may carry sign-off
  // passwords, e.g. the full shift handover) is never persisted in
  // the pending-key map nor held as an in-flight map key.
  return idempotencyFingerprint(options.method || 'POST', path, body);
}
function loadPendingKeys(): Record<string, { key: string; at: number }> {
  try { return loadPendingIdempotencyKeys(localStorage); } catch { return {}; }
}
function savePendingKeys(map: Record<string, { key: string; at: number }>): void {
  try { savePendingIdempotencyKeys(localStorage, map); } catch { /* private mode: in-memory dedupe still applies */ }
}

export async function apiFetch<T = unknown>(
  path: string,
  options: RequestInit & { idempotent?: boolean } = {}
): Promise<T> {
  const method0 = (options.method || 'GET').toUpperCase();
  if (options.idempotent && method0 !== 'GET' && typeof options.body === 'string') {
    const fp = idemFingerprint(path, options);
    const inFlight = inFlightWrites.get(fp);
    if (inFlight) return inFlight.then((v) => structuredClone(v)) as Promise<T>;
    const pending = loadPendingKeys();
    const key = pending[fp]?.key || generateIdempotencyKey();
    pending[fp] = { key, at: Date.now() };
    savePendingKeys(pending);
    const headers = new Headers(options.headers || {});
    if (!headers.has('Idempotency-Key')) headers.set('Idempotency-Key', key);
    const promise = apiFetchInner<T>(path, { ...options, headers }).then(
      (v) => {
        // QA 2026-12-24: a queued-offline result is NOT a server
        // confirmation. Clearing the key here let a re-submit while
        // still offline queue a SECOND op with a fresh key — a
        // duplicate payment at sync time. Keep the key until the
        // queue drains / a definitive server answer arrives.
        if (!isQueuedOffline(v)) {
          const m = loadPendingKeys(); delete m[fp]; savePendingKeys(m);
        }
        return v;
      },
      (e: unknown) => {
        const status = (e as { status?: number })?.status ?? 0;
        if (status >= 400 && status < 500) {
          const m = loadPendingKeys(); delete m[fp]; savePendingKeys(m);
        }
        throw e;
      }
    );
    inFlightWrites.set(fp, promise as Promise<unknown>);
    promise.then(
      () => inFlightWrites.delete(fp),
      () => inFlightWrites.delete(fp)
    );
    return promise.then((v) => structuredClone(v));
  }
  if (method0 === 'GET' && !options.body) {
    const key = `${getStoredToken() || ''}|${path}`;
    const existing = inFlightGets.get(key);
    if (existing) return existing.then((v) => structuredClone(v)) as Promise<T>;
    const promise = apiFetchInner<T>(path, options);
    inFlightGets.set(key, promise as Promise<unknown>);
    promise.then(
      () => inFlightGets.delete(key),
      () => inFlightGets.delete(key)
    );
    return promise.then((v) => structuredClone(v));
  }
  return apiFetchInner<T>(path, options);
}

async function apiFetchInner<T = unknown>(
  path: string,
  options: RequestInit & { idempotent?: boolean } = {}
): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  // وضع عدم الاتصال: booking + payment writes queue locally with a
  // stable idempotency key and sync on reconnect (never faked as
  // confirmed). Every other write stays blocked offline — no silent
  // queueing of operations the server cannot replay safely.
  const kind = offlineKindFor(method, path);
  const bodyStr = typeof options.body === 'string' ? options.body : null;
  const headers = new Headers(options.headers || {});
  // Generate the key BEFORE the first attempt so the queued replay
  // reuses it even if this attempt reached the server before dropping.
  if ((options.idempotent || kind) && !headers.has('Idempotency-Key')) {
    headers.set('Idempotency-Key', generateIdempotencyKey());
  }
  const queueOffline = async (): Promise<T> => {
    const op = await offlineQueue.enqueue({
      id: headers.get('Idempotency-Key')!, kind: kind!, method, path, body: bodyStr!
    });
    return { queuedOffline: true, offlineOpId: op.id, message: OFFLINE_QUEUED_MESSAGE } as T;
  };
  if (method !== 'GET' && typeof navigator !== 'undefined' && !navigator.onLine) {
    if (kind && bodyStr) return queueOffline();
    throw new ApiError(
      0,
      'OFFLINE_BLOCKED',
      'غير متصل — العملية دي ما بتتحفظش دون اتصال. الحجز والدفع بس بيتحفظوا ويتزامنوا، والباقي يستنى رجوع الاتصال.'
    );
  }

  const token = getStoredToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (!(options.body instanceof FormData) && options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let res: Response;
  try {
    res = await fetch(apiUrl(path), { ...options, headers });
  } catch {
    // Connection dropped mid-request: queue with the SAME key — if
    // the server already processed it, sync replays its response.
    if (kind && bodyStr) return queueOffline();
    if (method === 'GET' && path.split('?')[0] === '/api/frontdesk/board') {
      const cached = readCachedBoard<Record<string, unknown>>();
      if (cached) return { ...cached.data, __cachedAt: cached.cachedAt } as T;
    }
    throw new ApiError(0, 'NETWORK_ERROR', 'تعذّر الوصول للخادم — تحقق من الاتصال وحاول تاني');
  }
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { message: text };
  }

  if (!res.ok) {
    throw new ApiError(
      res.status,
      String(json.error || 'HTTP_ERROR'),
      String(json.message || res.statusText || 'Request failed'),
      json
    );
  }
  // Read-only cached board: last good front-desk board, shown offline
  // with its timestamp — never presented as live.
  if (method === 'GET' && path.split('?')[0] === '/api/frontdesk/board') {
    cacheReadonlyBoard(json);
  }
  return json as T;
}
