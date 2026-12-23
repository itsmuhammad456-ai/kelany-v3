import type { Db } from '../db/database.ts';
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

export async function isDayLocked(db: Db, propertyId: number, date: string): Promise<boolean> {
  return (await lockingClose(db, propertyId, date)) !== null;
}

/** Throws 409 DAY_CLOSED when `date` falls inside a closed day. */
export async function assertDayOpen(db: Db, propertyId: number, date: string): Promise<void> {
  const lock = await lockingClose(db, propertyId, date);
  if (lock) {
    throw new AccountingError(
      'DAY_CLOSED',
      `يوم ${lock.audit_date} مقفول (إقفال ليلي) — لا يمكن تسجيل أو تعديل عمليات بتاريخ ${date}. التصحيح يكون بعكس العملية فقط، أو يعيد المدير فتح اليوم بسبب موثّق`,
      409
    );
  }
}
