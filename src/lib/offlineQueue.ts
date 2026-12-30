/**
 * وضع عدم الاتصال للريسبشن (Offline queue).
 *
 * When the connection drops, ONLY two reception operations may be
 * queued locally: creating a booking and recording a payment. Both
 * endpoints already run through the server's `runIdempotent`
 * (idempotency_keys table), so each queued op carries ONE stable
 * Idempotency-Key generated before the first attempt and reused on
 * every retry — syncing twice (or a request that actually reached
 * the server before the drop) can never double-book or double-pay:
 * the server replays the stored response for the same key+payload.
 *
 * Nothing is ever silently lost:
 * - success            -> op removed from the queue
 * - room taken meanwhile (409 OVERLAPPING_BOOKING / ROOM_UNAVAILABLE
 *   / CHANNEL_BLOCKED) -> op stays as «تعارض» needing a human
 *   decision (retry after freeing a room, or discard with confirm)
 * - other 4xx          -> op stays as «مرفوضة» with the server's
 *   Arabic reason, same human decision
 * - network / 5xx      -> op stays queued, attempts++, retry with
 *   capped exponential backoff; sync stops to preserve FIFO order
 *
 * Storage: IndexedDB when available (survives reload / weak device),
 * localStorage fallback. The queue logic itself is storage-agnostic
 * and unit-tested with an in-memory adapter (tests/offline_queue).
 */

export type OfflineOpKind = 'booking' | 'payment';
export type OfflineOpStatus = 'queued' | 'conflict' | 'failed';

export interface OfflineOp {
  /** Stable idempotency key — also the op id. Never regenerated. */
  id: string;
  kind: OfflineOpKind;
  method: string;
  path: string;
  /** Exact JSON body string sent on every attempt (hash-stable). */
  body: string;
  labelAr: string;
  createdAt: number;
  attempts: number;
  status: OfflineOpStatus;
  /** Server Arabic reason for conflict/failed, shown verbatim. */
  errorAr?: string;
  errorCode?: string;
  nextRetryAt?: number;
}

export interface OfflineStorageAdapter {
  load(): Promise<OfflineOp[]>;
  save(ops: OfflineOp[]): Promise<void>;
}

const QUEUEABLE: Array<{ method: string; path: string; kind: OfflineOpKind }> = [
  { method: 'POST', path: '/api/reservations/bookings', kind: 'booking' },
  { method: 'POST', path: '/api/payments/split', kind: 'payment' },
  { method: 'POST', path: '/api/payments', kind: 'payment' }
];

export function offlineKindFor(method: string, path: string): OfflineOpKind | null {
  const clean = path.split('?')[0];
  const hit = QUEUEABLE.find((q) => q.method === method.toUpperCase() && q.path === clean);
  return hit ? hit.kind : null;
}

/** Human Arabic label derived from the payload — no guest PII beyond ids. */
export function offlineLabelAr(kind: OfflineOpKind, bodyJson: string): string {
  let b: Record<string, unknown> = {};
  try { b = JSON.parse(bodyJson || '{}') as Record<string, unknown>; } catch { /* keep {} */ }
  if (kind === 'booking') {
    const stays = Array.isArray(b.stays) ? (b.stays as Array<Record<string, unknown>>) : [];
    const first = stays[0] || {};
    const rooms = stays.length > 1 ? `${stays.length} غرف` : 'غرفة واحدة';
    const dates = first.checkInDate && first.checkOutDate
      ? ` — من ${String(first.checkInDate)} إلى ${String(first.checkOutDate)}` : '';
    return `حجز جديد (${rooms})${dates}`;
  }
  const parts = Array.isArray(b.parts) ? (b.parts as Array<Record<string, unknown>>) : [];
  if (parts.length) {
    const total = parts.reduce((s, p) => s + (Number(p.originalAmount) || 0), 0);
    const cur = String(parts[0].currency || '');
    return `دفعة ${total.toLocaleString('ar-EG')} ${cur} — حجز #${String(b.bookingId ?? '')}`;
  }
  return `دفعة ${Number(b.originalAmount || b.amount || 0).toLocaleString('ar-EG')} ${String(b.currency || '')} — حجز #${String(b.bookingId ?? '')}`;
}

/** Capped exponential backoff: 2s, 4s, 8s … max 60s (+ deterministic jitter by attempt). */
export function backoffMs(attempts: number): number {
  const base = Math.min(60_000, 2_000 * 2 ** Math.max(0, attempts - 1));
  return base + ((attempts * 137) % 500);
}

const CONFLICT_CODES = new Set(['OVERLAPPING_BOOKING', 'ROOM_UNAVAILABLE', 'CHANNEL_BLOCKED', 'IDEMPOTENCY_CONFLICT']);

export function classifySyncError(status: number, code: string): 'conflict' | 'failed' | 'retry' {
  if (status === 409 || CONFLICT_CODES.has(code)) return 'conflict';
  // QA 2026-12-24: 401 (session expired while offline), 403 (training
  // mode switched on meanwhile / permission changed), 408 and 429 are
  // TRANSIENT — they used to mark every queued op «مرفوضة» one by one.
  // Stop the FIFO run and retry later instead; bounded attempts in
  // sync() dead-letter a permanently-refused op for a human.
  if (status === 401 || status === 403 || status === 408 || status === 429) return 'retry';
  if (status >= 400 && status < 500) return 'failed';
  return 'retry'; // 0 (network), 5xx, anything else transient
}

/** Server-refused (non-network) retries before an op waits for a human. */
export const MAX_RETRY_ATTEMPTS = 10;

const isPosInt = (v: unknown): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 2_147_483_647;
const isSaneAmount = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 10_000_000;
const isIsoDate = (v: unknown): v is string => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

/**
 * Deep shape check for a queueable body (QA 2026-12-26). Enqueue used
 * to accept ANY JSON object — negative/Infinity amounts, a string
 * bookingId, an empty body — and told reception «اتحفظت» for an op
 * that could never sync (or, server-side, became an orphan payment).
 * Returns an Arabic refusal reason, or null when the body is sound.
 * The server re-validates everything; this is the honest early «لا».
 */
export function validateOfflineBody(kind: OfflineOpKind, path: string, bodyJson: string): string | null {
  // QA30: a giant body (pasted blob / tampered storage) must not
  // sit in the queue eating the weak device's storage — real
  // booking/payment bodies are a few KB.
  if (typeof bodyJson !== 'string' || bodyJson.length > 131_072) {
    return 'بيانات العملية كبيرة زيادة — لن تُحفظ دون اتصال';
  }
  let b: Record<string, unknown>;
  try {
    const parsed = JSON.parse(bodyJson) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'بيانات العملية غير سليمة — لن تُحفظ دون اتصال';
    b = parsed as Record<string, unknown>;
  } catch { return 'بيانات العملية غير سليمة — لن تُحفظ دون اتصال'; }
  if (kind === 'booking') {
    if (!isPosInt(b.primaryGuestId)) return 'النزيل غير محدد في الحجز — لن يُحفظ دون اتصال';
    const stays = b.stays;
    if (!Array.isArray(stays) || stays.length === 0 || stays.length > 50) {
      return 'الحجز بدون غرف — لن يُحفظ دون اتصال';
    }
    for (const s of stays as Array<Record<string, unknown>>) {
      if (!s || typeof s !== 'object' || !isPosInt(s.roomId)) return 'غرفة غير محددة في الحجز — لن يُحفظ دون اتصال';
      if (!isIsoDate(s.checkInDate) || !isIsoDate(s.checkOutDate) || String(s.checkOutDate) <= String(s.checkInDate)) {
        return 'تواريخ الحجز غير سليمة — لن يُحفظ دون اتصال';
      }
      if (s.adults !== undefined && !(typeof s.adults === 'number' && Number.isInteger(s.adults) && s.adults >= 1 && s.adults <= 50)) {
        return 'عدد النزلاء غير سليم — لن يُحفظ دون اتصال';
      }
      for (const k of ['nightlyRateOverride', 'quotedNightlyRate']) {
        const v = s[k];
        if (v !== undefined && v !== null && !(typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1_000_000)) {
          return 'سعر الليلة غير سليم — لن يُحفظ دون اتصال';
        }
      }
    }
    return null;
  }
  // payment
  if (b.bookingId !== undefined && b.bookingId !== null && !isPosInt(b.bookingId)) {
    return 'رقم الحجز في الدفعة غير سليم — لن تُحفظ دون اتصال';
  }
  if (path.split('?')[0] === '/api/payments/split') {
    if (!isPosInt(b.bookingId)) return 'الدفعة بدون حجز محدد — لن تُحفظ دون اتصال';
    const parts = b.parts;
    if (!Array.isArray(parts) || parts.length === 0 || parts.length > 20) {
      return 'الدفعة بدون أجزاء — لن تُحفظ دون اتصال';
    }
    for (const p of parts as Array<Record<string, unknown>>) {
      if (!p || typeof p !== 'object' || !isSaneAmount(p.originalAmount ?? p.amount)) {
        return 'مبلغ الدفعة غير سليم (لازم رقم أكبر من صفر) — لن تُحفظ دون اتصال';
      }
      for (const k of ['containerId', 'cashBoxId']) {
        if (p[k] !== undefined && p[k] !== null && !isPosInt(p[k])) {
          return 'الحاوية المختارة في الدفعة غير سليمة — لن تُحفظ دون اتصال';
        }
      }
    }
    return null;
  }
  if (!isSaneAmount(b.originalAmount ?? b.amount)) {
    return 'مبلغ الدفعة غير سليم (لازم رقم أكبر من صفر) — لن تُحفظ دون اتصال';
  }
  return null;
}

/** Idempotency keys travel in an HTTP header: printable, no spaces. */
export function isValidOfflineOpId(id: unknown): id is string {
  return typeof id === 'string' && id.length >= 1 && id.length <= 200 && /^[\x21-\x7e]+$/.test(id);
}

/** Shape check for ops read back from storage (legacy/corrupt rows). */
export function isWellFormedOp(op: Partial<OfflineOp> | null | undefined): op is OfflineOp {
  if (!op || !isValidOfflineOpId(op.id)) return false;
  if (typeof op.method !== 'string' || typeof op.path !== 'string' || typeof op.body !== 'string') return false;
  if (offlineKindFor(op.method, op.path) !== op.kind) return false;
  return validateOfflineBody(op.kind as OfflineOpKind, op.path, op.body) === null;
}

const MALFORMED_AR = 'عملية محفوظة تالفة على الجهاز — راجعها واحذفها يدويًا لو مش مطلوبة';

/**
 * Sanitize whatever storage hands back (QA 2026-12-26): one null /
 * junk / duplicate-id / NaN-attempts row used to crash sync()
 * outright (sort on null.createdAt) or silently vanish (remove(id)
 * deleting both duplicates) — the whole queue died or money was
 * lost without a trace. Now every stored row survives as a visible
 * op: sound rows normalized, corrupt rows kept as «مرفوضة» for a
 * human, duplicate ids renamed + failed (never auto-sent under a
 * changed key), a tampered far-future nextRetryAt unblocked.
 */
export function sanitizeLoadedOps(raw: unknown, now: number = Date.now()): OfflineOp[] {
  const rows: unknown[] = Array.isArray(raw) ? raw : [raw];
  const seen = new Set<string>();
  const out: OfflineOp[] = [];
  rows.forEach((row, index) => {
    const r = (row && typeof row === 'object' && !Array.isArray(row))
      ? row as Partial<OfflineOp> : null;
    if (!r || !isValidOfflineOpId(r.id) || typeof r.method !== 'string'
      || typeof r.path !== 'string' || typeof r.body !== 'string'
      || offlineKindFor(r.method, r.path) !== r.kind) {
      let id = `corrupt-${index}`;
      while (seen.has(id)) id = `${id}-x`;
      seen.add(id);
      out.push({
        id, kind: 'payment', method: 'POST', path: '/api/payments/split', body: '{}',
        labelAr: 'عملية محفوظة تالفة على الجهاز', createdAt: index, attempts: 0,
        status: 'failed', errorCode: 'MALFORMED_OP', errorAr: MALFORMED_AR
      });
      return;
    }
    const kind = r.kind as OfflineOpKind;
    const bodyProblem = validateOfflineBody(kind, r.path, r.body);
    let id = r.id;
    let status: OfflineOpStatus = (r.status === 'queued' || r.status === 'conflict' || r.status === 'failed')
      ? r.status : 'failed';
    let errorAr = typeof r.errorAr === 'string' && r.errorAr ? r.errorAr : undefined;
    let errorCode = typeof r.errorCode === 'string' && r.errorCode ? r.errorCode : undefined;
    if (seen.has(id)) {
      // Same key twice in storage: sending the first and removing by
      // id used to silently delete the second — possibly different
      // money. Keep it visible, renamed, for a human decision.
      let n = 2;
      while (seen.has(`${id}#dup${n}`)) n++;
      id = `${id}#dup${n}`;
      status = 'failed';
      errorCode = 'DUPLICATE_OP_ID';
      errorAr = 'عملية مكررة بنفس المفتاح على الجهاز — لم تُرسل تلقائيًا حتى لا يتكرر المال، راجعها واحذفها أو أعد إدخالها';
    }
    seen.add(id);
    if (bodyProblem && status === 'queued') {
      status = 'failed';
      errorCode = errorCode || 'MALFORMED_OP';
      errorAr = errorAr || MALFORMED_AR;
    }
    if (status !== 'queued' && !errorAr) {
      // Invalid/legacy status forced to failed above: always show why.
      errorCode = errorCode || 'MALFORMED_OP';
      errorAr = MALFORMED_AR;
    }
    const attempts = typeof r.attempts === 'number' && Number.isFinite(r.attempts)
      ? Math.min(1000, Math.max(0, Math.floor(r.attempts))) : 0;
    const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) && r.createdAt > 0
      ? r.createdAt : index;
    // Backoff caps at ~60s by construction; a nextRetryAt far in the
    // future is tampered/legacy and must not block the FIFO forever.
    const nextRetryAt = typeof r.nextRetryAt === 'number' && Number.isFinite(r.nextRetryAt)
      && r.nextRetryAt > 0 && r.nextRetryAt <= now + 120_000 ? r.nextRetryAt : undefined;
    out.push({
      id, kind, method: r.method.toUpperCase(), path: r.path, body: r.body,
      labelAr: typeof r.labelAr === 'string' && r.labelAr ? r.labelAr : offlineLabelAr(kind, r.body),
      createdAt, attempts, status, errorAr, errorCode, nextRetryAt
    });
  });
  return out;
}

/* -------- pending idempotency keys (api.ts fingerprint map) -------- */

/**
 * QA 2026-12-27 — hashed client fingerprint. The pending-key map used
 * to be keyed by the RAW request (`METHOD path body`) persisted in
 * localStorage, so any idempotent body carrying a secret (the full
 * shift handover carries outgoing/incoming/manager sign-off
 * passwords) would sit in plaintext on the shared reception device —
 * which is why the handover could not use `idempotent: true`. The
 * fingerprint is now a fixed-size iterated SHA-256 of that same
 * string: nothing recoverable is stored, a huge body (base64
 * signature/photo) costs one pass and stores 67 chars, and iteration
 * raises the cost of dictionary-guessing a weak sign-off password
 * from an extracted hash. Synchronous because apiFetch must decide
 * the key before sending (crypto.subtle is async-only).
 */
const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
];

export function sha256HexSync(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const padded = new Uint8Array((((bytes.length + 9 + 63) >> 6) << 6));
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 4, bitLen >>> 0);
  dv.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000));
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
}

// 512 rounds ≈ 17ms here; the weak reception device must stay snappy
// (measured 2048 rounds = 67ms on the dev VM — too much there).
const FINGERPRINT_ITERATIONS = 512;

/** Fixed-size fingerprint of one idempotent operation; never the body. */
export function idempotencyFingerprint(method: string, path: string, body: string): string {
  let digest = sha256HexSync(`${method.toUpperCase()} ${path} ${body}`);
  for (let i = 1; i < FINGERPRINT_ITERATIONS; i++) digest = sha256HexSync(digest);
  return `h1:${digest}`;
}

/** Legacy (pre-2026-12-27) map keys were the raw `METHOD path body`. */
const LEGACY_FINGERPRINT_RE = /^(GET|POST|PUT|PATCH|DELETE) \//;
function migrateLegacyFingerprint(legacyKey: string): string {
  // Hashing the legacy key string itself yields exactly the new
  // fingerprint of the same operation, so a pending key recorded
  // before this deploy is still found — and the raw body (possibly
  // carrying sign-off passwords) is dropped from storage on load.
  let digest = sha256HexSync(legacyKey);
  for (let i = 1; i < FINGERPRINT_ITERATIONS; i++) digest = sha256HexSync(digest);
  return `h1:${digest}`;
}


export interface PendingKeyStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}
export const PENDING_IDEMPOTENCY_STORAGE_KEY = 'kelany_pending_idempotency_v1';
export const PENDING_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

export function loadPendingIdempotencyKeys(
  storage: PendingKeyStorage, now: number = Date.now()
): Record<string, { key: string; at: number }> {
  try {
    const raw = storage.getItem(PENDING_IDEMPOTENCY_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) as Record<string, { key: string; at: number }> : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    for (const k of Object.keys(parsed)) {
      const v = parsed[k];
      if (!v || typeof v.key !== 'string' || typeof v.at !== 'number' || now - v.at > PENDING_IDEMPOTENCY_TTL_MS) {
        delete parsed[k];
      }
    }
    // QA 2026-12-27: re-key legacy raw-body fingerprints to their
    // hash (see idempotencyFingerprint) so no raw body stays stored.
    for (const k of Object.keys(parsed)) {
      if (LEGACY_FINGERPRINT_RE.test(k)) {
        const hashed = migrateLegacyFingerprint(k);
        if (!parsed[hashed]) parsed[hashed] = parsed[k];
        delete parsed[k];
      }
    }
    return parsed;
  } catch { return {}; }
}
export function savePendingIdempotencyKeys(
  storage: PendingKeyStorage, map: Record<string, { key: string; at: number }>
): void {
  try { storage.setItem(PENDING_IDEMPOTENCY_STORAGE_KEY, JSON.stringify(map)); } catch { /* private mode */ }
}
/**
 * QA 2026-12-26: a queued-offline op keeps its fingerprint key until
 * the server definitively answers. Sync success (or human discard)
 * MUST clear it — otherwise the next identical payment inside 24h
 * reuses the old key, the server replays the old response, and the
 * new money is silently never recorded while the UI says success.
 */
export function clearPendingIdempotencyKey(storage: PendingKeyStorage, key: string): boolean {
  const map = loadPendingIdempotencyKeys(storage);
  let cleared = false;
  for (const fp of Object.keys(map)) {
    if (map[fp].key === key) { delete map[fp]; cleared = true; }
  }
  if (cleared) savePendingIdempotencyKeys(storage, map);
  return cleared;
}

export interface SyncSummary { synced: number; conflicts: number; failed: number; remaining: number; stoppedForRetry: boolean }

/** QA30: hard queue ceiling — a flooded/tampered queue must refuse
 *  loudly instead of growing until device storage dies. Far above
 *  any real offline day at one desk (600-op timing test included). */
export const MAX_QUEUE_OPS = 2000;

export type OfflineSender = (op: OfflineOp) => Promise<unknown>;

/** Error shape the sender throws (ApiError-compatible, duck-typed). */
export interface OfflineSendError { status?: number; code?: string; message?: string }

export class OfflineQueue {
  private ops: OfflineOp[] | null = null;
  private listeners = new Set<() => void>();
  private syncing: Promise<SyncSummary> | null = null;
  private storage: OfflineStorageAdapter;
  // QA 2026-12-24: enqueue/remove/requeue raced on a shared snapshot —
  // 20 concurrent enqueues kept only a fraction (lost update). Every
  // mutation now runs through one promise chain.
  private mutationChain: Promise<unknown> = Promise.resolve();
  constructor(storage: OfflineStorageAdapter) { this.storage = storage; }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationChain.then(fn, fn);
    this.mutationChain = run.catch(() => undefined);
    return run;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(): void { for (const fn of this.listeners) { try { fn(); } catch { /* listener only */ } } }

  private sortedCache: { src: OfflineOp[]; sorted: OfflineOp[] } | null = null;
  async list(): Promise<OfflineOp[]> {
    if (!this.ops) this.ops = sanitizeLoadedOps(await this.storage.load());
    // sync() re-reads the list per op; with hundreds queued the
    // repeated sort dominated. Mutations replace this.ops, which
    // invalidates the cache by reference.
    if (!this.sortedCache || this.sortedCache.src !== this.ops) {
      this.sortedCache = { src: this.ops, sorted: [...this.ops].sort((a, b) => a.createdAt - b.createdAt) };
    }
    return [...this.sortedCache.sorted];
  }
  private async persist(): Promise<void> {
    await this.storage.save(this.ops || []);
    this.emit();
  }

  /**
   * QA30: if persisting a mutation fails (quota/blocked storage),
   * roll the in-memory list back to the pre-mutation snapshot.
   * Before this, enqueue threw «لم تُحفظ» yet the op stayed in
   * memory (and rode the NEXT successful save to disk), and a
   * failed remove made an op vanish from the UI while it was
   * still stored — both silent money lies.
   */
  private async persistOrRollback(prev: OfflineOp[] | null): Promise<void> {
    try {
      await this.persist();
    } catch (e) {
      this.ops = prev;
      throw e;
    }
  }

  /**
   * Queue an op. Same id + same body = the same operation (returns the
   * existing one, never a duplicate). Same id + different body is a
   * programming error and throws — mirroring the server's 409 rule.
   * Garbage (bad JSON, kind/path mismatch, empty id) never enters.
   */
  enqueue(input: { id: string; kind: OfflineOpKind; method: string; path: string; body: string; now?: number }): Promise<OfflineOp> {
    return this.withLock(async () => {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      if (!isValidOfflineOpId(id) || offlineKindFor(input.method, input.path) !== input.kind) {
        throw new Error('عملية غير صالحة للحفظ دون اتصال — لن تُحفظ');
      }
      const bodyProblem = validateOfflineBody(input.kind, input.path, input.body);
      if (bodyProblem) throw new Error(bodyProblem);
      const ops = await this.list();
      const existing = ops.find((o) => o.id === id);
      if (existing) {
        if (existing.body !== input.body || existing.path !== input.path) {
          throw new Error('مفتاح عدم التكرار مستخدم لعملية مختلفة — لن تُحفظ العملية مرتين');
        }
        return existing;
      }
      // QA 2026-12-26: the SAME operation under a DIFFERENT key (key
      // regenerated after the 24h fingerprint TTL, storage cleared,
      // double entry) queued twice and double-paid at sync. An
      // identical body already waiting is refused loudly — a truly
      // second identical installment differentiates itself by note.
      const twin = ops.find((o) => o.status === 'queued' && o.path === input.path && o.body === input.body);
      if (twin) {
        throw new Error('نفس العملية محفوظة بالفعل على الجهاز ومستنية المزامنة — لم تُحفظ مرة ثانية حتى لا يتكرر المال. لو دي عملية ثانية فعلًا، غيّر الملاحظة أو المبلغ أو استنى مزامنة الأولى');
      }
      if (ops.length >= MAX_QUEUE_OPS) {
        throw new Error('طابور عدم الاتصال مليان على الجهاز — زامِن أو راجع العمليات المحفوظة الأول، العملية دي لم تُحفظ');
      }
      const op: OfflineOp = {
        id, kind: input.kind, method: input.method.toUpperCase(), path: input.path,
        body: input.body, labelAr: offlineLabelAr(input.kind, input.body),
        createdAt: input.now ?? Date.now(), attempts: 0, status: 'queued'
      };
      const prev = this.ops;
      this.ops = [...ops, op];
      await this.persistOrRollback(prev);
      return op;
    });
  }

  remove(id: string): Promise<void> {
    return this.withLock(async () => {
      const ops = await this.list();
      const prev = this.ops;
      this.ops = ops.filter((o) => o.id !== id);
      await this.persistOrRollback(prev);
    });
  }

  /** Human decision on a conflict/failed op: try again from scratch. */
  requeue(id: string): Promise<void> {
    return this.withLock(async () => {
      const ops = await this.list();
      // QA30: requeue must honour the same twin rule as enqueue —
      // a conflicted copy of an operation that is ALSO waiting
      // queued under another key would double-pay at sync.
      const target = ops.find((o) => o.id === id);
      if (target && target.status !== 'queued') {
        const twin = ops.find((o) => o.id !== id && o.status === 'queued'
          && o.path === target.path && o.body === target.body);
        if (twin) {
          throw new Error('نفس العملية محفوظة بالفعل ومستنية المزامنة بمفتاح تاني — لم تُعد إرسال دي حتى لا يتكرر المال. احذف واحدة منهم بعد ما تتأكد');
        }
      }
      const prev = this.ops;
      this.ops = ops.map((o) => o.id === id
        ? { ...o, status: 'queued' as const, attempts: 0, errorAr: undefined, errorCode: undefined, nextRetryAt: undefined }
        : o);
      await this.persistOrRollback(prev);
    });
  }

  private async updateOp(id: string, patch: (o: OfflineOp) => OfflineOp): Promise<void> {
    await this.withLock(async () => {
      const ops = await this.list();
      const prev = this.ops;
      this.ops = ops.map((o) => (o.id === id ? patch(o) : o));
      await this.persistOrRollback(prev);
    });
  }

  /**
   * FIFO sync. Concurrent calls share one run (double-tap / online
   * event + timer can never race two syncs). Conflict/failed ops are
   * skipped (they wait for a human) and do not block later ops; a
   * transient failure stops the run to preserve order.
   */
  sync(send: OfflineSender, now: () => number = Date.now): Promise<SyncSummary> {
    if (this.syncing) return this.syncing;
    this.syncing = (async (): Promise<SyncSummary> => {
      const summary: SyncSummary = { synced: 0, conflicts: 0, failed: 0, remaining: 0, stoppedForRetry: false };
      try {
        for (const snapshotOp of await this.list()) {
          // Re-read: a human may have removed/requeued it mid-run, and
          // ops enqueued mid-run wait for the next sync.
          const op = (await this.list()).find((o) => o.id === snapshotOp.id);
          if (!op || op.status !== 'queued') continue;
          if (!isWellFormedOp(op as Partial<OfflineOp>)) {
            // Legacy/corrupt row: keep it visible for a human, never
            // send it, never let it sink the ops behind it.
            await this.updateOp(op.id, (o) => ({
              ...o, status: 'failed', attempts: o.attempts + 1,
              errorCode: 'MALFORMED_OP',
              errorAr: 'عملية محفوظة تالفة على الجهاز — راجعها واحذفها يدويًا لو مش مطلوبة',
              nextRetryAt: undefined
            }));
            summary.failed++;
            continue;
          }
          if (op.nextRetryAt && op.nextRetryAt > now()) { summary.stoppedForRetry = true; break; }
          try {
            await send(op);
            await this.remove(op.id);
            summary.synced++;
          } catch (e) {
            const err = (e || {}) as OfflineSendError;
            const status = Number(err.status || 0);
            const code = String(err.code || '');
            let verdict = classifySyncError(status, code);
            const attempts = op.attempts + 1;
            // QA 2026-12-24: a permanently-500/401/403 head op blocked
            // the whole FIFO queue forever. Network loss (status 0)
            // retries forever; a server that keeps refusing
            // dead-letters after MAX_RETRY_ATTEMPTS for a human
            // decision, and the ops behind it flow.
            if (verdict === 'retry' && status !== 0 && attempts >= MAX_RETRY_ATTEMPTS) {
              verdict = 'failed';
            }
            if (verdict === 'retry') {
              await this.updateOp(op.id, (o) => ({
                ...o, attempts, nextRetryAt: now() + backoffMs(attempts)
              }));
              summary.stoppedForRetry = true;
              break;
            }
            await this.updateOp(op.id, (o) => ({
              ...o, status: verdict, attempts, errorCode: code || undefined,
              errorAr: String(err.message || 'رفض الخادم العملية بدون سبب مكتوب'),
              nextRetryAt: undefined
            }));
            if (verdict === 'conflict') summary.conflicts++; else summary.failed++;
          }
        }
      } finally {
        summary.remaining = (await this.list()).length;
        this.syncing = null;
      }
      return summary;
    })();
    return this.syncing;
  }
}

/* ---------------- browser storage (IndexedDB -> localStorage) ---------------- */

const LS_KEY = 'kelany_offline_queue_v1';
const IDB_NAME = 'kelany-offline';
const IDB_STORE = 'queue';

function idbAdapter(): OfflineStorageAdapter | null {
  if (typeof indexedDB === 'undefined') return null;
  const open = (): Promise<IDBDatabase> => new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => { req.result.createObjectStore(IDB_STORE); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return {
    async load() {
      try {
        const db = await open();
        return await new Promise<OfflineOp[]>((resolve) => {
          const req = db.transaction(IDB_STORE).objectStore(IDB_STORE).get('ops');
          // undefined = nothing stored yet. Anything else non-array is
          // corruption: hand it to sanitizeLoadedOps as one visible
          // failed op instead of silently loading an empty queue.
          req.onsuccess = () => resolve(req.result === undefined ? [] : (req.result as OfflineOp[]));
          req.onerror = () => resolve([]);
        });
      } catch { return lsAdapter().load(); }
    },
    async save(ops) {
      try {
        const db = await open();
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction(IDB_STORE, 'readwrite');
          tx.objectStore(IDB_STORE).put(ops, 'ops');
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } catch { await lsAdapter().save(ops); }
    }
  };
}

function lsAdapter(): OfflineStorageAdapter {
  return {
    async load() {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LS_KEY) : null;
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) throw new Error('bad shape');
        return parsed as OfflineOp[];
      } catch {
        // QA 2026-12-24: corrupt queue used to load as [] and the next
        // save silently overwrote the evidence. Preserve the raw copy
        // AND surface one visible failed op (QA 2026-12-26: throwing
        // here killed list()/sync() entirely — the queue vanished
        // from the UI instead of waiting for a human).
        try { localStorage.setItem(`${LS_KEY}.corrupt`, raw); } catch { /* keep original */ }
        return sanitizeLoadedOps(raw);
      }
    },
    async save(ops) {
      // Quota/blocked storage must fail loud: the UI must never say
      // «اتحفظت على الجهاز» for an op that only lives in memory.
      if (typeof localStorage === 'undefined') throw new Error('تخزين الجهاز غير متاح — العملية لم تُحفظ');
      try {
        localStorage.setItem(LS_KEY, JSON.stringify(ops));
      } catch {
        throw new Error('مساحة تخزين الجهاز ممتلئة أو محظورة — العملية لم تُحفظ دون اتصال');
      }
    }
  };
}

export function memoryAdapter(initial: OfflineOp[] = []): OfflineStorageAdapter & { dump(): OfflineOp[] } {
  let data = [...initial];
  return {
    async load() { return [...data]; },
    async save(ops) { data = [...ops]; },
    dump() { return [...data]; }
  };
}

/** App-wide singleton (browser storage). */
export const offlineQueue = new OfflineQueue(idbAdapter() || lsAdapter());

/* ------------- read-only cached board (front-desk, stale-labelled) ------------- */

const BOARD_CACHE_KEY = 'kelany_cached_board_v1';

export function cacheReadonlyBoard(data: unknown): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(BOARD_CACHE_KEY, JSON.stringify({ cachedAt: Date.now(), data }));
    }
  } catch { /* quota: board cache is best-effort */ }
}

export function readCachedBoard<T>(): { cachedAt: number; data: T } | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(BOARD_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { cachedAt?: number; data?: T };
    if (!parsed.cachedAt || parsed.data === undefined) return null;
    return { cachedAt: parsed.cachedAt, data: parsed.data };
  } catch { return null; }
}
