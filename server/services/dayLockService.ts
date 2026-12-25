import type { NextFunction, Request, Response } from 'express';
import { getDb, type Db } from '../db/database.ts';
import { lockDayShared, runWithDayGuard } from '../db/dayLockGuard.ts';

export { lockDayExclusive, DayClosedError } from '../db/dayLockGuard.ts';
import { AccountingError } from './accountingService.ts';

/**
 * Day lock (إقفال اليوم الليلي, migration 071) — the enforcement seam.
 *
 * Once a business day is CLOSED, no money edit may land on that day
 * or any earlier day (a later close locks everything up to it, so a
 * backdated edit cannot slip into an unclosed gap). Corrections to a
 * closed day go through REVERSAL only (approval reversal stays open
 * and audited), or the manager reopens the day with a recorded
 * reason. Kept in its own module so payment / expense / approval
 * paths can import the lock without import cycles.
 *
 * QA 2026-12-24: the lock originally guarded only payment create,
 * expense create and payment/expense approval — buffet, cash
 * container moves, manual journals, guest credit, shift receive and
 * every other approval execution walked straight into a closed day.
 * `assertBusinessDayOpen` / `requireBusinessDayOpen` are the shared
 * seam every money-moving entry point now goes through.
 */

export interface DayCloseRow {
  id: number;
  property_id: number;
  audit_date: string;
  status: 'CLOSED' | 'REOPENED';
  closed_by: number | null;
  closed_at: string | null;
}

/** Latest CLOSED audit on/after `date`, i.e. the lock covering it. */
export async function lockingClose(db: Db, propertyId: number, date: string): Promise<DayCloseRow | null> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return null;
  const row = await db
    .prepare(
      `SELECT id, property_id, audit_date, status, closed_by, closed_at
       FROM night_audits
       WHERE property_id = ? AND status = 'CLOSED' AND audit_date >= ?
       ORDER BY audit_date ASC LIMIT 1`
    )
    .get(propertyId, date) as DayCloseRow | undefined;
  return row ?? null;
}

/** Latest CLOSED audit overall — everything on/before it is locked. */
export async function latestClose(db: Db, propertyId: number): Promise<DayCloseRow | null> {
  const row = await db
    .prepare(
      `SELECT id, property_id, audit_date, status, closed_by, closed_at
       FROM night_audits
       WHERE property_id = ? AND status = 'CLOSED'
       ORDER BY audit_date DESC LIMIT 1`
    )
    .get(propertyId) as DayCloseRow | undefined;
  return row ?? null;
}

export async function isDayLocked(db: Db, propertyId: number, date: string): Promise<boolean> {
  return (await lockingClose(db, propertyId, date)) !== null;
}

/** Throws 409 DAY_CLOSED when `date` falls inside a closed day. */
export async function assertDayOpen(db: Db, propertyId: number, date: string): Promise<void> {
  // Shared day lock BEFORE the check (QA 2026-12-25): inside a
  // transaction this serializes against a concurrent night-audit
  // close (exclusive lock) until commit; outside one it releases
  // immediately and the check is only a fast fail — see
  // db/dayLockGuard.ts for the full protocol.
  await lockDayShared(db, propertyId);
  const lock = await lockingClose(db, propertyId, date);
  if (lock) {
    throw new AccountingError(
      'DAY_CLOSED',
      `يوم ${lock.audit_date} مقفول (إقفال ليلي) — لا يمكن تسجيل أو تعديل عمليات بتاريخ ${date}. التصحيح يكون بعكس العملية فقط، أو يعيد المدير فتح اليوم بسبب موثّق`,
      409
    );
  }
}

/**
 * Business "today" in the property timezone. Duplicated from
 * collectionService.todayInPropertyTimezone on purpose: importing it
 * here would drag reservationService into every money path and risk
 * an import cycle (approval → dayLock → collection → reservation).
 */
export async function businessToday(db: Db, propertyId: number): Promise<string> {
  const prop = await db.prepare('SELECT timezone FROM properties WHERE id = ?').get(propertyId) as
    | { timezone: string }
    | undefined;
  const timezone = prop?.timezone || 'Africa/Cairo';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/**
 * Throws 409 DAY_CLOSED when the current business day is closed.
 * Every money movement dated "now" (buffet, cash moves, journals,
 * approvals executing, shift receive…) must pass this first.
 */
export async function assertBusinessDayOpen(db: Db, propertyId: number): Promise<void> {
  await assertDayOpen(db, propertyId, await businessToday(db, propertyId));
}

/**
 * Express middleware form of assertBusinessDayOpen for route-level
 * money endpoints whose handlers are not a single service call.
 * Runs after requireAuth (needs req.user.propertyId).
 */
export async function requireBusinessDayOpen(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const user = (req as Request & { user?: { propertyId: number } }).user;
    if (!user) throw new AccountingError('UNAUTHORIZED', 'تسجيل الدخول مطلوب', 401);
    const db = getDb();
    const date = await businessToday(db, user.propertyId);
    await assertDayOpen(db, user.propertyId, date);
    // Carry the verified-open date into the handler's transaction:
    // withTransaction re-checks it under the shared day lock at
    // BEGIN (QA 2026-12-25), closing the check-then-write race
    // against a concurrent night-audit close.
    runWithDayGuard({ propertyId: user.propertyId, date }, () => next());
  } catch (err) {
    next(err);
  }
}
