import { AsyncLocalStorage } from 'node:async_hooks';
import type { Db } from './database.ts';

/**
 * Day-close race guard (QA 2026-12-25) — the lock half of the
 * night-audit day lock, kept in db/ so database.ts (transaction
 * seam) and services/dayLockService.ts can both import it without
 * an import cycle.
 *
 * The race: requireBusinessDayOpen checked "day open" in middleware,
 * BEFORE the handler's transaction began. On Postgres a concurrent
 * night-audit close could commit between that check and the money
 * write, landing a movement inside a closed day (SQLite hid it:
 * outer transactions serialize on a mutex — but even there the
 * middleware check ran before queueing on the mutex, so the same
 * hole existed in miniature).
 *
 * The fix is a shared/exclusive advisory lock pair, one key per
 * property (a close of date D locks every date <= D, so per-date
 * keys would not serialize a backdated movement against a later
 * close — one property key is the correct granularity):
 * - Money paths take the SHARED lock (pg_advisory_xact_lock_shared)
 *   inside their transaction, then re-check the day is still open.
 *   Money-vs-money never blocks.
 * - Night-audit close/reopen take the EXCLUSIVE lock
 *   (pg_advisory_xact_lock) as the first statement of their
 *   transaction: they wait for in-flight money to commit, and money
 *   arriving during the close waits, then re-checks and is refused
 *   DAY_CLOSED. The close snapshot therefore cannot miss a movement
 *   that committed before it, and no movement can land after it.
 * - xact locks release at COMMIT/ROLLBACK and are safe under the
 *   Supabase transaction pooler (unlike session advisory locks,
 *   which pg.ts rules out). Lock order is always day-lock first,
 *   then row locks, on both sides — no deadlock cycle: close/reopen
 *   never take the shared lock first, and money paths never upgrade.
 * - On SQLite the lock calls are no-ops (single connection,
 *   serialized outer transactions); the in-transaction re-check is
 *   what closes the middleware-check-then-queue hole there.
 *
 * How the re-check reaches middleware-guarded routes:
 * requireBusinessDayOpen stores { propertyId, date } in
 * AsyncLocalStorage around next(); withTransaction (database.ts)
 * sees the context at the outermost BEGIN and runs
 * assertDayStillOpenInTx before the handler body. Service-level
 * asserts (assertDayOpen) take the shared lock themselves, covering
 * money paths that assert inside their own transaction without the
 * middleware. A shared lock taken OUTSIDE a transaction (middleware
 * pre-check) releases immediately on Postgres — it is only a fast
 * fail; the in-transaction lock + re-check is the enforcement.
 */

export class DayClosedError extends Error {
  statusCode = 409;
  code = 'DAY_CLOSED';
  constructor(message: string) {
    super(message);
    this.name = 'DayClosedError';
  }
}

export interface DayGuardContext {
  propertyId: number;
  /** Business date the middleware verified open (property timezone). */
  date: string;
}

const guardStore = new AsyncLocalStorage<DayGuardContext>();

export function runWithDayGuard<T>(ctx: DayGuardContext, fn: () => T): T {
  return guardStore.run(ctx, fn);
}

export function currentDayGuard(): DayGuardContext | undefined {
  return guardStore.getStore();
}

// Advisory-lock namespace (first int of the two-int key form); the
// second int is the property id. Distinct from any other advisory
// lock use so day-close never contends with unrelated locks.
const DAY_LOCK_NAMESPACE = 727_001;

function isPg(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

/** Shared lock: money movement in progress. No-op on SQLite. */
export async function lockDayShared(db: Db, propertyId: number): Promise<void> {
  if (!isPg()) return;
  await db
    .prepare('SELECT pg_advisory_xact_lock_shared(?, ?)')
    .get(DAY_LOCK_NAMESPACE, propertyId);
}

/** Exclusive lock: night-audit close/reopen. No-op on SQLite. */
export async function lockDayExclusive(db: Db, propertyId: number): Promise<void> {
  if (!isPg()) return;
  await db
    .prepare('SELECT pg_advisory_xact_lock(?, ?)')
    .get(DAY_LOCK_NAMESPACE, propertyId);
}

/**
 * Fiscal-period lock pair (QA 2026-12-27 month/year close): journal
 * postings take the SHARED lock inside their transaction, fiscal
 * close/reopen take the EXCLUSIVE lock first — a close can therefore
 * never freeze a preview while a journal for that period is still in
 * flight, and a journal arriving during the close waits, then
 * re-checks and is refused PERIOD_CLOSED. Distinct namespace from
 * the day lock; lock order is always day-shared (middleware) →
 * fiscal-shared (posting), and fiscal close takes no day lock, so
 * the two pairs cannot deadlock against each other.
 */
const FISCAL_LOCK_NAMESPACE = 727_002;

/** Shared lock: journal posting in progress. No-op on SQLite. */
export async function lockFiscalShared(db: Db, propertyId: number): Promise<void> {
  if (!isPg()) return;
  await db
    .prepare('SELECT pg_advisory_xact_lock_shared(?, ?)')
    .get(FISCAL_LOCK_NAMESPACE, propertyId);
}

/** Exclusive lock: fiscal close/reopen. No-op on SQLite. */
export async function lockFiscalExclusive(db: Db, propertyId: number): Promise<void> {
  if (!isPg()) return;
  await db
    .prepare('SELECT pg_advisory_xact_lock(?, ?)')
    .get(FISCAL_LOCK_NAMESPACE, propertyId);
}

/**
 * In-transaction enforcement for middleware-guarded money routes:
 * take the shared lock (waits out a concurrent close on Postgres),
 * then re-check that no CLOSED audit covers `date`. Throws
 * DayClosedError (409 DAY_CLOSED, Arabic) when the day closed
 * between the middleware check and this transaction.
 */
export async function assertDayStillOpenInTx(db: Db, ctx: DayGuardContext): Promise<void> {
  await lockDayShared(db, ctx.propertyId);
  const lock = (await db
    .prepare(
      `SELECT audit_date FROM night_audits
       WHERE property_id = ? AND status = 'CLOSED' AND audit_date >= ?
       ORDER BY audit_date ASC LIMIT 1`
    )
    .get(ctx.propertyId, ctx.date)) as { audit_date: string } | undefined;
  if (lock) {
    throw new DayClosedError(
      `يوم ${lock.audit_date} مقفول (إقفال ليلي) — لا يمكن تسجيل أو تعديل عمليات بتاريخ ${ctx.date}. التصحيح يكون بعكس العملية فقط، أو يعيد المدير فتح اليوم بسبب موثّق`
    );
  }
}
