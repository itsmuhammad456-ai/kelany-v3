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
  if (status >= 400 && status < 500) return 'failed';
  return 'retry'; // 0 (network), 5xx, anything else transient
}

export interface SyncSummary { synced: number; conflicts: number; failed: number; remaining: number; stoppedForRetry: boolean }

export type OfflineSender = (op: OfflineOp) => Promise<unknown>;

/** Error shape the sender throws (ApiError-compatible, duck-typed). */
export interface OfflineSendError { status?: number; code?: string; message?: string }

export class OfflineQueue {
  private ops: OfflineOp[] | null = null;
  private listeners = new Set<() => void>();
  private syncing: Promise<SyncSummary> | null = null;
  private storage: OfflineStorageAdapter;
  constructor(storage: OfflineStorageAdapter) { this.storage = storage; }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(): void { for (const fn of this.listeners) { try { fn(); } catch { /* listener only */ } } }

  async list(): Promise<OfflineOp[]> {
    if (!this.ops) this.ops = await this.storage.load();
    return [...this.ops].sort((a, b) => a.createdAt - b.createdAt);
  }
  private async persist(): Promise<void> {
    await this.storage.save(this.ops || []);
    this.emit();
  }

  /**
   * Queue an op. Same id + same body = the same operation (returns the
   * existing one, never a duplicate). Same id + different body is a
   * programming error and throws — mirroring the server's 409 rule.
   */
  async enqueue(input: { id: string; kind: OfflineOpKind; method: string; path: string; body: string; now?: number }): Promise<OfflineOp> {
    const ops = await this.list();
    const existing = ops.find((o) => o.id === input.id);
    if (existing) {
      if (existing.body !== input.body || existing.path !== input.path) {
        throw new Error('مفتاح عدم التكرار مستخدم لعملية مختلفة — لن تُحفظ العملية مرتين');
      }
      return existing;
    }
    const op: OfflineOp = {
      id: input.id, kind: input.kind, method: input.method.toUpperCase(), path: input.path,
      body: input.body, labelAr: offlineLabelAr(input.kind, input.body),
      createdAt: input.now ?? Date.now(), attempts: 0, status: 'queued'
    };
    this.ops = [...ops, op];
    await this.persist();
    return op;
  }

  async remove(id: string): Promise<void> {
    const ops = await this.list();
    this.ops = ops.filter((o) => o.id !== id);
    await this.persist();
  }

  /** Human decision on a conflict/failed op: try again from scratch. */
  async requeue(id: string): Promise<void> {
    const ops = await this.list();
    this.ops = ops.map((o) => o.id === id
      ? { ...o, status: 'queued' as const, errorAr: undefined, errorCode: undefined, nextRetryAt: undefined }
      : o);
    await this.persist();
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
        for (const op of await this.list()) {
          if (op.status !== 'queued') continue;
          if (op.nextRetryAt && op.nextRetryAt > now()) { summary.stoppedForRetry = true; break; }
          try {
            await send(op);
            await this.remove(op.id);
            summary.synced++;
          } catch (e) {
            const err = (e || {}) as OfflineSendError;
            const status = Number(err.status || 0);
            const code = String(err.code || '');
            const verdict = classifySyncError(status, code);
            const ops = await this.list();
            if (verdict === 'retry') {
              const attempts = op.attempts + 1;
              this.ops = ops.map((o) => o.id === op.id
                ? { ...o, attempts, nextRetryAt: now() + backoffMs(attempts) } : o);
              await this.persist();
              summary.stoppedForRetry = true;
              break;
            }
            this.ops = ops.map((o) => o.id === op.id
              ? { ...o, status: verdict, attempts: o.attempts + 1, errorCode: code || undefined,
                  errorAr: String(err.message || 'رفض الخادم العملية بدون سبب مكتوب'), nextRetryAt: undefined }
              : o);
            await this.persist();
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
          req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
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
      try {
        const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LS_KEY) : null;
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
      } catch { return []; }
    },
    async save(ops) {
      try { if (typeof localStorage !== 'undefined') localStorage.setItem(LS_KEY, JSON.stringify(ops)); } catch { /* full/blocked: op stays in memory */ }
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
