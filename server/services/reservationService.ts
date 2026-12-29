import type { Db } from '../db/database.ts';
import { addDaysISO, diffDaysISO, formatDateISO, parseStrictMoney, roundMoney } from '../utils/crypto.ts';
import { type AuthUser, writeArabicAuditLog } from '../middleware/auth.ts';
import { emitNotification } from './notificationService.ts';
import { getAccountIdByRole, getCostCenterIdByCode, nextSequenceNumber, postJournalEntry, propertyToday, type JournalLineInput } from './accountingService.ts';
import { getDb, isPostgres, withTransaction } from '../db/database.ts';
import { computeChannelMoney, findBlockingBlock, getChannelById, getChannelNightlyRate } from './channelService.ts';
import { getActiveCurrencies, getBaseCurrency, getHalfDayPercent, getSetting, halfDayAmount, storedRateOrNull, sumInBaseCurrency } from './fxService.ts';
import { getBookingPolicy, getExtraBedPrice, getTaxPolicy, getTentativeHoldSettings } from './settingsService.ts';
import { listSeasonalRules, priceSeasonalNights, type SeasonalPricing } from './seasonalRateService.ts';
import { openOutOfOrderTicket } from './maintenanceService.ts';
import { broadcastEvent } from '../ws.ts';
import { enqueueWhatsAppSafe } from './whatsappQueueService.ts';
import { ensureReviewInvitesAfterCheckout } from './guestReviewService.ts';

/** SQLite 'YYYY-MM-DD HH:MM:SS' (UTC, same as datetime('now')). */
function nowSql(): string {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}


export class ReservationError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

function isRealCalendarDate(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const [y, m, d] = iso.split('-').map(Number);
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function validateDateRange(checkInDate: string, checkOutDate: string): number {
  if (!isRealCalendarDate(checkInDate) || !isRealCalendarDate(checkOutDate)) {
    throw new ReservationError('INVALID_DATES', 'التاريخ غير صحيح — راجع اليوم والشهر والسنة (مثال: 2027-02-28)، ولا يوجد 29 فبراير إلا في السنة الكبيسة');
  }
  const nights = diffDaysISO(checkInDate, checkOutDate);
  if (nights <= 0) {
    throw new ReservationError('INVALID_DATE_RANGE', 'تاريخ المغادرة يجب أن يكون بعد تاريخ الوصول — راجع التواريخ');
  }
  if (nights > 730) {
    throw new ReservationError('INVALID_DATE_RANGE', 'مدة الإقامة أطول من سنتين — راجع تاريخ المغادرة، غالبًا فيه خطأ في السنة');
  }
  return nights;
}

/** Money sanity bound shared by rate/fee overrides (per night / per fee). */
export function assertSaneMoney(value: unknown, labelAr: string, max = 10_000_000): number {
  // Strict (QA 2026-12-25): '0x10'/'1e9'/'' used to coerce through
  // Number(...) into prices; only a plain decimal number/string is
  // money, piastre-exact, within the sane bound.
  const n = parseStrictMoney(value, { allowZero: true, max });
  if (n === null) {
    throw new ReservationError('INVALID_AMOUNT', `${labelAr}: الرقم غير منطقي — اكتبه رقمًا بالقرش بالضبط (منزلتان عشريتان كحد أقصى، والحد الأقصى ${max.toLocaleString('en-US')})`);
  }
  return n;
}

export type HalfDayMode = 'NONE' | 'BEFORE' | 'AFTER' | 'BOTH';

/**
 * Tentative booking («قيد الانتظار», migration 053 / batch A item 9).
 * Semantics, implemented exactly:
 * - A TENTATIVE stay HOLDS its room: availability/conflict queries
 *   filter NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT'), so it blocks
 *   exactly like CONFIRMED — a held room never double-books (the
 *   assistant availability and the iCal channel export include it too).
 * - It is NOT confirmed revenue/occupancy: reports, dashboard
 *   arrivals/receivables, front-desk receivables, channel receivable
 *   and collection reminders select CONFIRMED/CHECKED_IN explicitly,
 *   so tentative money never enters them as confirmed debt/revenue.
 *   Its own folio still shows the full total (the price if confirmed).
 * - Check-in from TENTATIVE is refused (clear Arabic error) until the
 *   booking is explicitly confirmed via convertBookingStatus — never
 *   auto-confirmed at the door.
 * - Cancel / no-show work exactly like CONFIRMED (same fee policy).
 * - Booking status derives from stays (syncBookingStatus): all
 *   tentative (or tentative+cancelled) => TENTATIVE; a mix with a
 *   CONFIRMED stay => CONFIRMED (part of the booking is confirmed;
 *   the tentative stays still show their own status).
 */
export type BookingStatusInput = 'CONFIRMED' | 'TENTATIVE';

export function normalizeBookingStatusInput(raw?: string | null): BookingStatusInput {
  if (raw === undefined || raw === null || raw === '' || raw === 'CONFIRMED') return 'CONFIRMED';
  if (raw === 'TENTATIVE') return 'TENTATIVE';
  throw new ReservationError(
    'INVALID_BOOKING_STATUS',
    'حالة الحجز يجب أن تكون CONFIRMED (مؤكد) أو TENTATIVE (قيد الانتظار)',
    400
  );
}

/**
 * Tentative confirmation deadline (migration 054 / batch C,
 * Muhammad's decision 2026-12-19): a TENTATIVE booking holds its
 * room only until `bookings.tentative_deadline_at`, snapshotted at
 * creation (and when a confirmed booking is sent back to tentative)
 * from the `tentative_hold_hours` setting.
 *
 * CHOSEN DEFAULT: hold 24 hours from creation, but never past
 * arrival-day 18:00 Africa/Cairo — a room held for a guest arriving
 * today must be confirmed or freed the same evening, not tomorrow.
 * Two floors keep it humane: the deadline is never less than 1 hour
 * from creation (created 17:50 for today => 18:50, not 18:00), and
 * if arrival-day 18:00 Cairo is already past (evening walk-in held
 * as tentative), the deadline is creation + min(hold, 2h) instead
 * of expiring instantly. Warning default: 4 hours before
 * (`tentative_warning_hours_before`), once per deadline.
 *
 * Past the deadline, processTentativeDeadlines (cron tick +
 * local 60s scheduler — one shared function) cancels the tentative
 * stays with reason «انتهت مهلة التأكيد», frees the rooms, audits
 * as system and notifies — EXCEPT when money was collected on the
 * booking (approved or pending inbound payment): auto-release is
 * skipped and the manager is notified instead (money safety; a
 * human decides). Converting to CONFIRMED clears the deadline, so
 * a confirmed booking can never expire. Tentative bookings created
 * before migration 054 have no deadline and are never retroactively
 * expired — extending one sets its first deadline.
 */

/** 'YYYY-MM-DD HH:MM:SS' UTC (house format) for an instant. */
export function sqlTsOf(d: Date): string {
  return d.toISOString().slice(0, 19).replace('T', ' ');
}

/** Parse a stored timestamp (SQLite space format, PG '+00' suffix,
 *  or ISO) to epoch ms; NaN when unparseable/absent. */
export function parseSqlTs(raw: unknown): number {
  if (!raw) return NaN;
  const text = String(raw).trim();
  const iso = text.includes('T') ? text : text.replace(' ', 'T');
  // Postgres timestamptz text ends '+00' (hour-only offset) — the old
  // regex demanded 4 offset digits, appended 'Z' after '+00', and
  // Date.parse returned NaN: extend then fell back to now+hours and
  // SHORTENED a 24h deadline by ~22h. Normalise '+00' -> '+00:00'.
  const zoned = iso.replace(/([+-]\d{2})$/, '$1:00');
  const withZone = /(Z|[+-]\d{2}:?\d{2})$/.test(zoned) ? zoned : `${zoned}Z`;
  return Date.parse(withZone);
}

/** UTC instant of a wall-clock time in Africa/Cairo on a date.
 *  Two-pass Intl offset resolution (Egypt observes DST). */
export function cairoWallTimeUtc(dateISO: string, hour: number, minute = 0): Date {
  const guess = Date.parse(`${dateISO}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`);
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).formatToParts(new Date(guess));
  const get = (t: string) => Number(parts.find((x) => x.type === t)?.value || 0);
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return new Date(guess - (asUtc - guess));
}

/** Pure deadline rule (see block comment). Arrival = earliest stay. */
export function computeTentativeDeadline(opts: {
  now: Date;
  arrivalDate: string;
  holdHours: number;
}): Date {
  const holdMs = Math.max(1, Math.round(opts.holdHours)) * 3600_000;
  const nowMs = opts.now.getTime();
  const byHold = nowMs + holdMs;
  const cap = cairoWallTimeUtc(opts.arrivalDate, 18, 0).getTime();
  if (cap <= nowMs) {
    // Arrival-day 18:00 Cairo already passed: short grace, never
    // an instant expiry and never a full extra day of holding.
    return new Date(nowMs + Math.min(holdMs, 2 * 3600_000));
  }
  return new Date(Math.max(Math.min(byHold, cap), nowMs + 3600_000));
}

/** «2026-12-20 18:00» in Africa/Cairo, for Arabic messages/UI. */
export function formatDeadlineCairo(d: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(d);
  const get = (t: string) => parts.find((x) => x.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')} ${String(Number(get('hour')) % 24).padStart(2, '0')}:${get('minute')}`;
}

/** Arabic remaining-time label: «٣ ساعات» style with western digits. */
export function remainingLabelAr(ms: number): string {
  if (ms <= 0) return 'انتهت المهلة';
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} دقيقة`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest > 0 ? `${hours} ساعة و${rest} دقيقة` : `${hours} ساعة`;
  const days = Math.floor(hours / 24);
  const restH = hours % 24;
  return restH > 0 ? `${days} يوم و${restH} ساعة` : `${days} يوم`;
}

/** Snapshot deadline for a new/back-to-tentative booking. */
export async function resolveTentativeDeadline(
  db: Db,
  propertyId: number,
  arrivalDate: string,
  now: Date = new Date()
): Promise<{ deadlineAt: string; holdHours: number }> {
  const { holdHours } = await getTentativeHoldSettings(db, propertyId);
  const deadline = computeTentativeDeadline({ now, arrivalDate, holdHours });
  return { deadlineAt: sqlTsOf(deadline), holdHours };
}

export interface TentativeDeadlineResult {
  warned: number[];
  released: number[];
  /** Past deadline but money collected — NOT released, manager told. */
  blockedByPayment: number[];
  errors: string[];
}

/**
 * The one shared deadline processor: warning once per deadline,
 * auto-release past it (money safety above). Called by the cron
 * tick (serverless) and the local 60s scheduler; idempotent —
 * a released booking is CANCELLED so it never re-enters, a warned
 * booking carries tentative_warned_at, and the payment-blocked
 * notice fires once per deadline (warned_at moves past the
 * deadline; extending resets it). `now` is injectable for tests.
 */
export async function processTentativeDeadlines(
  db: Db,
  propertyId: number,
  now: Date = new Date()
): Promise<TentativeDeadlineResult> {
  const result: TentativeDeadlineResult = { warned: [], released: [], blockedByPayment: [], errors: [] };
  const { warningHoursBefore } = await getTentativeHoldSettings(db, propertyId);
  const rows = await db
    .prepare(
      `SELECT id, booking_number, tentative_deadline_at, tentative_warned_at
       FROM bookings
       WHERE property_id = ? AND status = 'TENTATIVE' AND tentative_deadline_at IS NOT NULL
       ORDER BY tentative_deadline_at ASC`
    )
    .all(propertyId) as Array<{
      id: number; booking_number: string;
      tentative_deadline_at: string; tentative_warned_at: string | null;
    }>;
  const nowMs = now.getTime();

  for (const bk of rows) {
    try {
      const deadlineMs = parseSqlTs(bk.tentative_deadline_at);
      if (!Number.isFinite(deadlineMs)) continue;
      const warnedMs = parseSqlTs(bk.tentative_warned_at);
      const deadlineLabel = formatDeadlineCairo(new Date(deadlineMs));

      if (deadlineMs > nowMs) {
        // Warning window: once per deadline.
        if (!Number.isFinite(warnedMs) && nowMs >= deadlineMs - warningHoursBefore * 3600_000) {
          const remaining = remainingLabelAr(deadlineMs - nowMs);
          await emitNotification(db, {
            propertyId,
            type: 'TENTATIVE_DEADLINE_WARNING',
            audience: { roleCodes: ['RECEPTIONIST', 'FRONT_DESK_MANAGER', 'HOTEL_MANAGER', 'SYSTEM_ADMIN'] },
            titleAr: `حجز قيد الانتظار ${bk.booking_number} — مهلة التأكيد تقترب`,
            titleEn: `Tentative booking ${bk.booking_number} — confirmation deadline approaching`,
            bodyAr: `حجز قيد الانتظار ${bk.booking_number} ينتهي تأكيده خلال ${remaining} (${deadlineLabel} بتوقيت القاهرة) — أكّده أو سيُحرَّر تلقائيًا وتُتاح الغرفة لغيره`,
            bodyEn: `Tentative booking ${bk.booking_number} must be confirmed within ${remaining} (by ${deadlineLabel} Cairo) or it will be released automatically`,
            linkRoute: '/reservations',
            entityType: 'BOOKING',
            entityId: bk.id,
            data: { bookingId: bk.id, bookingNumber: bk.booking_number, deadlineAt: bk.tentative_deadline_at },
            dedupKey: `TENTATIVE_WARN:${bk.id}:${bk.tentative_deadline_at}`
          });
          await db.prepare('UPDATE bookings SET tentative_warned_at = ? WHERE id = ?').run(sqlTsOf(now), bk.id);
          result.warned.push(bk.id);
        }
        continue;
      }

      // Past the deadline. Money safety first: any collected money
      // (approved, or pending-approval — the guest already handed it
      // over) blocks auto-release; a human decides.
      const payments = await db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM payments
           WHERE booking_id = ? AND status IN ('APPROVED','PENDING_APPROVAL') AND direction = 'INBOUND'`
        )
        .get(bk.id) as { cnt: number };
      if (Number(payments.cnt) > 0) {
        // Once per deadline: warned_at at/after the deadline means
        // the manager was already told about THIS deadline.
        if (!Number.isFinite(warnedMs) || warnedMs < deadlineMs) {
          await emitNotification(db, {
            propertyId,
            type: 'TENTATIVE_EXPIRED',
            audience: { roleCodes: ['HOTEL_MANAGER', 'SYSTEM_ADMIN', 'FRONT_DESK_MANAGER'] },
            titleAr: `حجز قيد الانتظار ${bk.booking_number} انتهت مهلته وعليه دفعات — لم يُحرَّر`,
            titleEn: `Tentative booking ${bk.booking_number} expired with payments — NOT released`,
            bodyAr: `انتهت مهلة تأكيد الحجز ${bk.booking_number} (${deadlineLabel} بتوقيت القاهرة) لكن عليه دفعات مسجلة، فلم يُلغَ تلقائيًا حمايةً للمال — أكّده أو ألغه يدويًا`,
            bodyEn: `Tentative booking ${bk.booking_number} passed its deadline (${deadlineLabel} Cairo) but has recorded payments, so it was NOT auto-cancelled — confirm or cancel it manually`,
            linkRoute: '/reservations',
            entityType: 'BOOKING',
            entityId: bk.id,
            data: { bookingId: bk.id, bookingNumber: bk.booking_number, deadlineAt: bk.tentative_deadline_at, blockedByPayment: true },
            dedupKey: `TENTATIVE_EXPIRED_PAID:${bk.id}:${bk.tentative_deadline_at}`
          });
          await db.prepare('UPDATE bookings SET tentative_warned_at = ? WHERE id = ?').run(sqlTsOf(now), bk.id);
        }
        result.blockedByPayment.push(bk.id);
        continue;
      }

      // Auto-release: cancel the tentative stays (no fee — the guest
      // never confirmed; this is not a cancellation-fee event), free
      // the rooms, history + audit + notification. One transaction
      // per booking so a failure cannot half-release it.
      await withTransaction(async () => {
        const stays = await db
          .prepare(
            `SELECT s.id, s.stay_number, s.room_id, r.room_number
             FROM stays s JOIN rooms r ON r.id = s.room_id
             WHERE s.booking_id = ? AND s.status = 'TENTATIVE' ORDER BY s.id ASC`
          )
          .all(bk.id) as Array<{ id: number; stay_number: string; room_id: number; room_number: string }>;
        for (const st of stays) {
          await db.prepare("UPDATE stays SET status = 'CANCELLED', updated_at = ? WHERE id = ?").run(nowSql(), st.id);
          await db.prepare("UPDATE rooms SET status = 'AVAILABLE' WHERE id = ? AND status = 'RESERVED'").run(st.room_id);
          await db.prepare(
            `UPDATE housekeeping_tasks SET status = 'CANCELLED'
             WHERE property_id = ? AND stay_id = ? AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')`
          ).run(propertyId, st.id);
          await db.prepare(
            `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
             VALUES (?, ?, ?, 'CANCELLED', ?, NULL)`
          ).run(
            propertyId, bk.id, st.id,
            `انتهت مهلة التأكيد — حُرّرت غرفة ${st.room_number} تلقائيًا (الحجز كان قيد الانتظار ولم يُؤكَّد قبل ${deadlineLabel} بتوقيت القاهرة)`
          );
        }
        await syncBookingStatus(db, bk.id);
        await writeArabicAuditLog(db, {
          propertyId,
          userId: null,
          username: 'system',
          action: 'BOOKING_TENTATIVE_EXPIRED',
          entityType: 'BOOKING',
          entityId: bk.id,
          entityLabel: bk.booking_number,
          messageAr: `انتهت مهلة التأكيد — أُلغي الحجز ${bk.booking_number} (قيد الانتظار) تلقائيًا وحُرّرت ${stays.length} غرفة بدون رسوم — لم يُؤكَّد قبل ${deadlineLabel} بتوقيت القاهرة ولم تكن عليه دفعات`,
          reason: 'انتهت مهلة التأكيد',
          before: { status: 'TENTATIVE', tentativeDeadlineAt: bk.tentative_deadline_at },
          after: { status: 'CANCELLED', staysReleased: stays.length, automatic: true }
        });
        await emitNotification(db, {
          propertyId,
          type: 'TENTATIVE_EXPIRED',
          audience: { roleCodes: ['RECEPTIONIST', 'FRONT_DESK_MANAGER', 'HOTEL_MANAGER', 'SYSTEM_ADMIN'] },
          titleAr: `حُرّر الحجز ${bk.booking_number} — انتهت مهلة التأكيد`,
          titleEn: `Booking ${bk.booking_number} released — confirmation deadline passed`,
          bodyAr: `انتهت مهلة تأكيد الحجز قيد الانتظار ${bk.booking_number} (${deadlineLabel} بتوقيت القاهرة) فأُلغي تلقائيًا وحُرّرت الغرفة — السبب: انتهت مهلة التأكيد`,
          bodyEn: `Tentative booking ${bk.booking_number} was not confirmed by ${deadlineLabel} Cairo and was auto-cancelled; the room is free again`,
          linkRoute: '/reservations',
          entityType: 'BOOKING',
          entityId: bk.id,
          data: { bookingId: bk.id, bookingNumber: bk.booking_number, deadlineAt: bk.tentative_deadline_at },
          dedupKey: `TENTATIVE_EXPIRED:${bk.id}:${bk.tentative_deadline_at}`
        });
      });
      broadcastEvent(propertyId, 'RESERVATION_CHANGED', { bookingId: bk.id, bookingNumber: bk.booking_number, status: 'CANCELLED', reason: 'TENTATIVE_EXPIRED' });
      result.released.push(bk.id);
    } catch (err) {
      // One booking failing must not starve the others.
      result.errors.push(`${bk.booking_number}: ${err instanceof Error ? err.message : String(err)}`);
      console.error(`[tentative-deadline] booking ${bk.booking_number} failed:`, err instanceof Error ? err.message : err);
    }
  }
  return result;
}

/**
 * Extend a tentative booking's confirmation deadline by whole hours
 * (receptionist/manager, reservations.edit at the route, audited).
 * Extends from the current deadline when it is still ahead, else
 * from now — «+6h» always buys at least 6 more hours. Resets the
 * warned flag so the new deadline gets its own warning. A tentative
 * booking with no deadline (pre-054) gains one from now.
 */
export async function extendTentativeDeadline(
  db: Db,
  params: { propertyId: number; bookingId: number; hours: number; user: AuthUser }
) {
  const hours = Number(params.hours);
  if (!Number.isFinite(hours) || Math.round(hours) !== hours || hours < 1 || hours > 720) {
    throw new ReservationError('INVALID_EXTEND_HOURS', 'عدد ساعات التمديد يجب أن يكون عددًا صحيحًا بين 1 و 720', 400);
  }
  const booking = await db
    .prepare('SELECT id, booking_number, status, tentative_deadline_at FROM bookings WHERE id = ? AND property_id = ?')
    .get(params.bookingId, params.propertyId) as
    | { id: number; booking_number: string; status: string; tentative_deadline_at: string | null }
    | undefined;
  if (!booking) throw new ReservationError('BOOKING_NOT_FOUND', 'الحجز غير موجود', 404);
  const tentative = await db
    .prepare("SELECT COUNT(*) AS cnt FROM stays WHERE booking_id = ? AND status = 'TENTATIVE'")
    .get(params.bookingId) as { cnt: number };
  if (Number(tentative.cnt) === 0) {
    throw new ReservationError('NOT_TENTATIVE', 'هذا الحجز ليس قيد الانتظار — لا توجد مهلة تأكيد لتمديدها', 409);
  }
  const nowMs = Date.now();
  const currentMs = parseSqlTs(booking.tentative_deadline_at);
  const baseMs = Number.isFinite(currentMs) && currentMs > nowMs ? currentMs : nowMs;
  const newDeadline = new Date(baseMs + hours * 3600_000);
  const newDeadlineAt = sqlTsOf(newDeadline);
  await db
    .prepare('UPDATE bookings SET tentative_deadline_at = ?, tentative_warned_at = NULL, updated_at = ? WHERE id = ?')
    .run(newDeadlineAt, nowSql(), params.bookingId);
  const stays = await db
    .prepare("SELECT id FROM stays WHERE booking_id = ? AND status = 'TENTATIVE' ORDER BY id ASC")
    .all(params.bookingId) as Array<{ id: number }>;
  for (const st of stays) {
    await db.prepare(
      `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
       VALUES (?, ?, ?, 'TENTATIVE_EXTENDED', ?, ?)`
    ).run(
      params.propertyId, params.bookingId, st.id,
      `مُدّدت مهلة تأكيد الحجز ${booking.booking_number} بمقدار ${hours} ساعة — تنتهي الآن ${formatDeadlineCairo(newDeadline)} بتوقيت القاهرة`,
      params.user.id
    );
  }
  await writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'BOOKING_TENTATIVE_EXTENDED',
    entityType: 'BOOKING',
    entityId: params.bookingId,
    entityLabel: booking.booking_number,
    messageAr: `مدّد ${params.user.username} مهلة تأكيد الحجز ${booking.booking_number} (قيد الانتظار) بمقدار ${hours} ساعة — تنتهي الآن ${formatDeadlineCairo(newDeadline)} بتوقيت القاهرة`,
    before: { tentativeDeadlineAt: booking.tentative_deadline_at },
    after: { tentativeDeadlineAt: newDeadlineAt, extendHours: hours }
  });
  broadcastEvent(params.propertyId, 'RESERVATION_CHANGED', { bookingId: params.bookingId, bookingNumber: booking.booking_number, tentativeDeadlineAt: newDeadlineAt });
  return { bookingId: params.bookingId, bookingNumber: booking.booking_number, tentativeDeadlineAt: newDeadlineAt, extendHours: hours };
}

/**
 * Local-mode scheduler: every 60s, run the shared deadline
 * processor for every active property (serverless uses the cron
 * tick instead — same function). Started ONLY from the server main
 * block, like the morning-briefing scheduler; unref'd.
 */
export async function startTentativeDeadlineScheduler(db: Db): Promise<ReturnType<typeof setInterval>> {
  const tick = async () => {
    try {
      const props = await db.prepare('SELECT id FROM properties WHERE is_active = ?').all(true) as Array<{ id: number }>;
      for (const p of props) {
        await processTentativeDeadlines(db, p.id);
      }
    } catch (err) {
      console.error('[tentative-deadline] scheduler tick failed:', err instanceof Error ? err.message : err);
    }
  };
  await tick();
  const timer = setInterval(tick, 60_000);
  if (typeof (timer as unknown as { unref?: unknown }).unref === 'function') {
    (timer as unknown as { unref: () => void }).unref();
  }
  return timer;
}

/**
 * Extra beds (migration 053 / batch A item 7): count per stay, priced
 * per night from the `extra_bed_price` setting (base currency,
 * default 0 = feature off). The nightly price is SNAPSHOTTED onto the
 * stay in the booking currency; the amount (beds × price × nights) is
 * its own breakdown line, stored apart from total_room_amount exactly
 * like half_day_amount, with no tax/service on it (half-day
 * treatment). There is deliberately NO manual per-booking price
 * override in this batch — the settings price is the only price, so
 * no rate-override approval path can be bypassed; adding beds at the
 * settings price needs no approval. Each extra bed adds +1 to the
 * room's effective capacity for fit warnings.
 */
export function normalizeExtraBeds(raw?: number | null): number {
  if (raw === undefined || raw === null) return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 10 || Math.floor(n) !== n) {
    throw new ReservationError('INVALID_EXTRA_BEDS', 'عدد الأسرّة الإضافية يجب أن يكون عددًا صحيحًا بين 0 و 10', 400);
  }
  return n;
}

export async function resolveExtraBed(
  db: Db,
  propertyId: number,
  opts: {
    beds: number;
    nights: number;
    /** Base→booking FX rate (1 = booking in base currency). */
    fxRate?: number;
    /** Stored snapshot price (booking currency) of an existing stay. */
    snapshotPrice?: number;
    /** Keep the snapshot (count unchanged on edit) instead of re-reading settings. */
    keepSnapshot?: boolean;
  }
): Promise<{ price: number; amount: number }> {
  const beds = normalizeExtraBeds(opts.beds);
  if (beds === 0) return { price: 0, amount: 0 };
  let price: number;
  if (opts.keepSnapshot && Number(opts.snapshotPrice || 0) > 0) {
    price = roundMoney(Number(opts.snapshotPrice));
  } else {
    const settingsPrice = await getExtraBedPrice(db, propertyId);
    if (settingsPrice <= 0) {
      if (Number(opts.snapshotPrice || 0) > 0) {
        price = roundMoney(Number(opts.snapshotPrice));
      } else {
        throw new ReservationError(
          'EXTRA_BED_DISABLED',
          'السرير الإضافي غير مفعّل — حدّد سعر الليلة من الإعدادات ← الحجز أولًا (السعر الحالي 0)',
          400
        );
      }
    } else {
      price = roundMoney(settingsPrice * (opts.fxRate ?? 1));
    }
  }
  return { price, amount: roundMoney(beds * price * opts.nights) };
}

/** Room capacity for fit warnings: base capacity + 1 per extra bed. */
export function effectiveCapacity(maxAdults: number, maxChildren: number, extraBeds: number): number {
  return Math.max(0, Number(maxAdults || 0)) + Math.max(0, Number(maxChildren || 0)) + normalizeExtraBeds(extraBeds);
}

/** Today in Africa/Cairo (hotel local date), YYYY-MM-DD. */
export function cairoTodayISO(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(now);
}

/**
 * Occupancy guard (Batch A critical guards): adults is a whole number
 * >= 1 and children a whole number >= 0 — 0/negative/fractional counts
 * from a direct API call are refused in Arabic, never silently stored
 * as 1. Absent adults keeps the historical default of 1.
 */
export function normalizeOccupancy(adults?: number | null, children?: number | null): { adults: number; children: number } {
  const a = adults === undefined || adults === null ? 1 : Number(adults);
  const c = children === undefined || children === null ? 0 : Number(children);
  if (!Number.isInteger(a) || a < 1) {
    throw new ReservationError('INVALID_ADULTS', 'عدد البالغين يجب أن يكون 1 على الأقل', 400);
  }
  if (!Number.isInteger(c) || c < 0) {
    throw new ReservationError('INVALID_CHILDREN', 'عدد الأطفال لا يمكن أن يكون سالبًا', 400);
  }
  return { adults: a, children: c };
}

/** Unknown guest = clean Arabic 404, never an FK-violation 500. */
export async function assertGuestExists(db: Db, propertyId: number, guestId: number): Promise<void> {
  const gid = Number(guestId);
  const row = Number.isInteger(gid) && gid > 0
    ? await db.prepare('SELECT id FROM guests WHERE id = ? AND property_id = ? AND merged_into_guest_id IS NULL').get(gid, propertyId)
    : undefined;
  if (!row) throw new ReservationError('GUEST_NOT_FOUND', 'النزيل غير موجود — اختر نزيلًا مسجلًا أو أنشئ ملف نزيل جديدًا أولًا', 404);
}

/**
 * Capacity guard: adults + children must fit the room type capacity
 * (max_adults + max_children, the wizard's fit rule) plus one place
 * per extra bed. Over-capacity is refused in Arabic naming the room
 * and its capacity — add extra beds or pick a larger room.
 */
export async function assertRoomCapacity(
  db: Db,
  propertyId: number,
  roomId: number,
  adults: number,
  children: number,
  extraBeds?: number | null
): Promise<void> {
  const room = await db
    .prepare(
      `SELECT r.room_number, rt.max_adults, rt.max_children
       FROM rooms r JOIN room_types rt ON rt.id = r.room_type_id
       WHERE r.id = ? AND r.property_id = ?`
    )
    .get(roomId, propertyId) as { room_number: string; max_adults: number; max_children: number } | undefined;
  if (!room) throw new ReservationError('ROOM_NOT_FOUND', 'الغرفة غير موجودة', 404);
  const capacity = effectiveCapacity(room.max_adults, room.max_children, extraBeds ?? 0);
  if (adults + children > capacity) {
    throw new ReservationError(
      'ROOM_CAPACITY_EXCEEDED',
      `عدد النزلاء (${adults + children}) أكبر من سعة غرفة ${room.room_number} (${capacity}) — اختر غرفة أكبر أو أضف سريرًا إضافيًا`,
      409
    );
  }
}

/**
 * Payment schedule (migration 034 — daily collection reminders).
 * FULL = pay everything (the old behaviour); DEPOSIT_BALANCE = deposit
 * now, balance at checkout; PER_DAY = one night's amount due each
 * morning, paid day by day. First-class on the booking: chosen in the
 * wizard, shown on the card, editable.
 */
export type PaymentSchedule = 'FULL' | 'DEPOSIT_BALANCE' | 'PER_DAY';

export function normalizePaymentSchedule(raw?: string | null): PaymentSchedule {
  if (raw === 'PER_DAY' || raw === 'DEPOSIT_BALANCE') return raw;
  return 'FULL';
}

/** Per-booking reminder rhythm, in days (1 = daily). Clamped to 1–30. */
export function clampReminderInterval(raw?: number | null): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.min(30, Math.max(1, Math.floor(n)));
}

export function halfDayFlagsFromMode(mode?: HalfDayMode | string | null): { before: boolean; after: boolean } {
  return {
    before: mode === 'BEFORE' || mode === 'BOTH',
    after: mode === 'AFTER' || mode === 'BOTH'
  };
}

export function halfDayModeLabel(mode?: HalfDayMode | string | null): string {
  switch (mode) {
    case 'BEFORE':
      return 'نصف يوم قبل الوصول';
    case 'AFTER':
      return 'نصف يوم بعد المغادرة';
    case 'BOTH':
      return 'نصف يوم قبل الوصول وبعد المغادرة';
    default:
      return 'بدون نصف يوم';
  }
}

/**
 * A half-day before arrival blocks the room from the previous day and a
 * half-day after departure blocks it for one extra day, so the room is
 * effectively occupied over the widened range.
 */
export function effectiveStayRange(stay: {
  check_in_date: string;
  check_out_date: string;
  half_day_before?: number | boolean | null;
  half_day_after?: number | boolean | null;
}): { effectiveIn: string; effectiveOut: string } {
  return {
    effectiveIn: stay.half_day_before ? addDaysISO(stay.check_in_date, -1) : stay.check_in_date,
    effectiveOut: stay.half_day_after ? addDaysISO(stay.check_out_date, 1) : stay.check_out_date
  };
}

function rangesOverlap(aIn: string, aOut: string, bIn: string, bOut: string): boolean {
  return aIn < bOut && aOut > bIn;
}

export async function checkRoomOverlap(
  db: Db,
  propertyId: number,
  roomId: number,
  checkInDate: string,
  checkOutDate: string,
  excludeStayId?: number,
  halfDayBefore = false,
  halfDayAfter = false
) {
  // QA28 concurrency storm: on Postgres (read-committed) two
  // transactions could both pass the overlap check below for the
  // last room; only the exclusion constraint stopped the double
  // sale, as a raw 500. Lock the room row for this transaction so
  // create / extend / group bookings for one room serialize and the
  // loser gets the specific Arabic OVERLAPPING_BOOKING 409 below.
  // SQLite already serializes writers. Outside a transaction the
  // lock releases immediately (fast-fail check only).
  if (isPostgres()) {
    await db.prepare('SELECT id FROM rooms WHERE id = ? AND property_id = ? FOR UPDATE').get(roomId, propertyId);
  }
  const room = await db
    .prepare('SELECT id, room_number, status, is_active FROM rooms WHERE id = ? AND property_id = ?')
    .get(roomId, propertyId) as { id: number; room_number: string; status: string; is_active: number } | undefined;

  if (!room || !room.is_active) {
    throw new ReservationError('ROOM_NOT_FOUND', 'الغرفة غير موجودة أو غير مفعّلة — حدّث القائمة واختر غرفة تانية.', 404);
  }
  if (room.status === 'MAINTENANCE' || room.status === 'OUT_OF_SERVICE') {
    throw new ReservationError(
      'ROOM_UNAVAILABLE',
      `غرفة ${room.room_number} غير متاحة حاليًا ولا يمكن حجزها — اختر غرفة تانية.`,
      409
    );
  }

  // Widen the SQL pre-filter by one day on each side: a neighbouring stay
  // with a half-day can block this room even when the plain dates do not
  // overlap. The exact test below uses effective ranges.
  const candidates = await db
    .prepare(
      `SELECT s.id, s.stay_number, s.check_in_date, s.check_out_date,
              COALESCE(s.half_day_before, false) AS half_day_before,
              COALESCE(s.half_day_after, false) AS half_day_after,
              b.booking_number
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ? AND s.room_id = ?
         AND s.status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
         AND s.check_in_date < ? AND s.check_out_date > ?
         ${excludeStayId ? 'AND s.id != ?' : ''}`
    )
    .all(
      propertyId,
      roomId,
      addDaysISO(checkOutDate, 1),
      addDaysISO(checkInDate, -1),
      ...(excludeStayId ? [excludeStayId] : [])
    ) as Array<{
    id: number;
    stay_number: string;
    check_in_date: string;
    check_out_date: string;
    half_day_before: number;
    half_day_after: number;
    booking_number: string;
  }>;

  const candidateRange = effectiveStayRange({
    check_in_date: checkInDate,
    check_out_date: checkOutDate,
    half_day_before: halfDayBefore,
    half_day_after: halfDayAfter
  });
  const conflict = candidates.find((c) => {
    const other = effectiveStayRange(c);
    return rangesOverlap(candidateRange.effectiveIn, candidateRange.effectiveOut, other.effectiveIn, other.effectiveOut);
  });

  if (conflict) {
    throw new ReservationError(
      'OVERLAPPING_BOOKING',
      `غرفة ${room.room_number} محجوزة بالفعل (${conflict.booking_number}: من ${conflict.check_in_date} إلى ${conflict.check_out_date}) — اختر غرفة أو تواريخ تانية.`,
      409
    );
  }

  // Channel blocks occupy free dates exactly like a CONFIRMED stay
  // (design §5 rule 3 / §6.7): a new Kelany booking overlapping an ACTIVE
  // channel block is refused with CHANNEL_BLOCKED. Kelany stays are never
  // moved by a feed — the overlap the other way round is a conflict, not
  // a refusal (see channelService.detectConflictsForBlock).
  const channelBlock = await findBlockingBlock(db, propertyId, roomId, candidateRange.effectiveIn, candidateRange.effectiveOut);
  if (channelBlock) {
    throw new ReservationError(
      'CHANNEL_BLOCKED',
      `غرفة ${room.room_number} محجوزة من قناة ${channelBlock.channelName} (من ${channelBlock.startDate} إلى ${channelBlock.endDate}) — اختر غرفة أو تواريخ تانية.`,
      409
    );
  }
}

export async function getAvailableRooms(
  db: Db,
  propertyId: number,
  checkInDate: string,
  checkOutDate: string,
  roomTypeId?: number,
  excludeStayId?: number
) {
  const [free] = await getAvailableRoomsForRanges(
    db, propertyId, [{ checkInDate, checkOutDate }], roomTypeId, excludeStayId
  );
  return free;
}

/**
 * Batched twin of getAvailableRooms over many date ranges (QA
 * 2026-12-26 perf): rooms, stay candidates and channel blocks are
 * fetched ONCE for the whole window instead of 3 statements per
 * range (the assistant's ±14-day alternative scan paid 84). The
 * per-range blocked-room computation is the identical effective-
 * range test getAvailableRooms always ran.
 */
export async function getAvailableRoomsForRanges(
  db: Db,
  propertyId: number,
  ranges: Array<{ checkInDate: string; checkOutDate: string }>,
  roomTypeId?: number,
  excludeStayId?: number
) {
  for (const r of ranges) validateDateRange(r.checkInDate, r.checkOutDate);
  if (ranges.length === 0) return [];
  const typeFilter = roomTypeId ? 'AND r.room_type_id = ?' : '';
  const roomParams: (string | number)[] = [propertyId];
  if (roomTypeId) roomParams.push(roomTypeId);

  const rooms = await db
    .prepare(
      `SELECT r.*, rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
              rt.base_rate, rt.max_adults, rt.max_children,
              b.name_ar AS building_name_ar, b.name_en AS building_name_en,
              f.name_ar AS floor_name_ar, f.name_en AS floor_name_en,
              su.id AS suite_id, su.name_ar AS suite_name_ar, su.name_en AS suite_name_en,
              su.whole_rate AS suite_whole_rate
       FROM rooms r
       JOIN room_types rt ON rt.id = r.room_type_id
       JOIN buildings b ON b.id = r.building_id
       JOIN floors f ON f.id = r.floor_id
       LEFT JOIN suite_rooms sr ON sr.room_id = r.id AND sr.property_id = r.property_id
       LEFT JOIN suites su ON su.id = sr.suite_id AND su.is_active = true
       WHERE r.property_id = ? AND r.is_active = true
         AND r.status NOT IN ('MAINTENANCE','OUT_OF_SERVICE')
         ${typeFilter}
       ORDER BY r.room_number ASC`
    )
    .all(...roomParams) as Array<{ id: number } & Record<string, unknown>>;

  const minIn = ranges.reduce((m, r) => (r.checkInDate < m ? r.checkInDate : m), ranges[0].checkInDate);
  const maxOut = ranges.reduce((m, r) => (r.checkOutDate > m ? r.checkOutDate : m), ranges[0].checkOutDate);
  // Candidate pre-filter, widened by one day on each side (same window
  // checkRoomOverlap uses): a neighbouring stay with a half-day can block
  // this room even when the plain dates do not overlap. The exact test
  // below uses effective ranges, so a stay with NO half-day does NOT
  // block its checkout day — back-to-back stays stay available — while
  // a stay with half_day_after still blocks its checkout day.
  // The excludeStayId filter is a conditional clause, not
  // `(? IS NULL OR s.id != ?)`: that leaves a parameter Postgres
  // cannot type-infer ("could not determine data type of parameter
  // $4" — the /api/dashboard crash). Same rows either way.
  const candidates = await db
    .prepare(
      `SELECT s.room_id, s.check_in_date, s.check_out_date,
              COALESCE(s.half_day_before, false) AS half_day_before,
              COALESCE(s.half_day_after, false) AS half_day_after
       FROM stays s
       WHERE s.property_id = ?
         AND s.status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
         AND s.check_in_date < ? AND s.check_out_date > ?
         ${excludeStayId ? 'AND s.id != ?' : ''}`
    )
    .all(
      propertyId,
      addDaysISO(maxOut, 1),
      addDaysISO(minIn, -1),
      ...(excludeStayId ? [excludeStayId] : [])
    ) as Array<{
    room_id: number;
    check_in_date: string;
    check_out_date: string;
    half_day_before: number;
    half_day_after: number;
  }>;
  // Channel blocks occupy their room for their night range, exactly like
  // a CONFIRMED stay (design §6.7).
  const channelBlocks = await db
    .prepare(
      `SELECT room_id, start_date, end_date FROM channel_blocks
       WHERE property_id = ? AND status IN ('ACTIVE','CONFLICT')
         AND start_date < ? AND end_date > ?`
    )
    .all(propertyId, maxOut, minIn) as Array<{ room_id: number; start_date: string; end_date: string }>;

  return ranges.map(({ checkInDate, checkOutDate }) => {
    const blockedRoomIds = new Set<number>();
    for (const c of candidates) {
      const other = effectiveStayRange(c);
      if (rangesOverlap(checkInDate, checkOutDate, other.effectiveIn, other.effectiveOut)) {
        blockedRoomIds.add(c.room_id);
      }
    }
    for (const b of channelBlocks) {
      if (String(b.start_date) < checkOutDate && String(b.end_date) > checkInDate) {
        blockedRoomIds.add(b.room_id);
      }
    }
    return rooms.filter((r) => !blockedRoomIds.has(r.id));
  });
}

export type SuiteMode = 'NONE' | 'WHOLE' | 'ROOMS';

export interface SuiteChild {
  id: number;
  room_id: number;
  room_number: string;
  room_type_id: number;
  room_type_name_ar: string;
  room_type_name_en: string;
  building_id: number;
  floor_id: number;
  status: string;
  bathroom_type: string;
  effective_rate: number;
  max_adults: number;
  max_children: number;
  sort_order: number;
}

export interface SuiteRow {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  building_id: number | null;
  floor_id: number | null;
  building_name_ar?: string;
  floor_name_ar?: string;
  whole_rate: number;
  max_adults: number;
  max_children: number;
  description_ar: string;
  description_en: string;
  is_active: number;
  children: SuiteChild[];
}

export async function getSuiteChildren(db: Db, propertyId: number, suiteId: number): Promise<SuiteChild[]> {
  return await db
    .prepare(
      `SELECT sr.room_id, sr.sort_order, r.room_number, r.room_type_id, r.building_id, r.floor_id,
              r.status, COALESCE(r.bathroom_type, 'PRIVATE') AS bathroom_type,
              COALESCE(r.base_rate_override, rt.base_rate) AS effective_rate,
              rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
              rt.max_adults, rt.max_children
       FROM suite_rooms sr
       JOIN rooms r ON r.id = sr.room_id
       JOIN room_types rt ON rt.id = r.room_type_id
       WHERE sr.property_id = ? AND sr.suite_id = ? AND r.is_active = true
       ORDER BY sr.sort_order ASC, r.room_number ASC`
    )
    .all(propertyId, suiteId) as unknown as SuiteChild[];
}

export async function getSuiteWithChildren(db: Db, propertyId: number, suiteId: number): Promise<SuiteRow | undefined> {
  const suite = await db
    .prepare(
      `SELECT s.*, b.name_ar AS building_name_ar, f.name_ar AS floor_name_ar
       FROM suites s
       LEFT JOIN buildings b ON b.id = s.building_id
       LEFT JOIN floors f ON f.id = s.floor_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(suiteId, propertyId) as (Omit<SuiteRow, 'children'> & { children?: SuiteChild[] }) | undefined;
  if (!suite) return undefined;
  return { ...suite, children: await getSuiteChildren(db, propertyId, suiteId) };
}

/**
 * Suite availability for a date range (effective ranges, half-day aware).
 * A suite is available ONLY when every child room is free; a single
 * booked child makes the whole suite unavailable, while the other
 * children stay individually bookable.
 */
export interface SuiteAvailability {
  available: boolean;
  blockedRooms: string[];
  unavailableRooms: string[];
  children: Array<SuiteChild & { available: boolean }>;
}

/**
 * Batched suite availability (QA 2026-12-26 perf): children, stay
 * candidates and channel blocks for every suite in 3 grouped
 * queries, instead of checkRoomOverlap's 3 statements per child
 * room per suite (the assistant's alternative-date scan paid that
 * 28 times). Semantics replicate checkRoomOverlap per child
 * exactly: maintenance/OOS -> unavailable (checked first), else an
 * effective-range stay overlap -> blocked, else an ACTIVE/CONFLICT
 * channel block over the effective range -> blocked. Blocked /
 * unavailable lists keep child order (sort_order, room_number).
 */
export async function getSuitesAvailabilityBatch(
  db: Db,
  propertyId: number,
  suiteIds: number[],
  checkInDate: string,
  checkOutDate: string,
  halfDayBefore = false,
  halfDayAfter = false,
  excludeStayId?: number
): Promise<Map<number, SuiteAvailability>> {
  const [only] = await getSuitesAvailabilityForRanges(
    db, propertyId, suiteIds, [{ checkInDate, checkOutDate }], halfDayBefore, halfDayAfter, excludeStayId
  );
  return only;
}

/**
 * Same batch over many date ranges (QA 2026-12-26 perf): children,
 * candidates and channel blocks fetched once for the whole window;
 * the per-range, per-child verdict is the identical test.
 */
export async function getSuitesAvailabilityForRanges(
  db: Db,
  propertyId: number,
  suiteIds: number[],
  ranges: Array<{ checkInDate: string; checkOutDate: string }>,
  halfDayBefore = false,
  halfDayAfter = false,
  excludeStayId?: number
): Promise<Array<Map<number, SuiteAvailability>>> {
  const ids = [...new Set(suiteIds.map(Number).filter((n) => n > 0))];
  const emptyFor = () => {
    const m = new Map<number, SuiteAvailability>();
    for (const id of ids) m.set(id, { available: false, blockedRooms: [], unavailableRooms: [], children: [] });
    return m;
  };
  if (ids.length === 0 || ranges.length === 0) return ranges.map(emptyFor);
  const childRows = await db
    .prepare(
      `SELECT sr.suite_id, sr.room_id, sr.sort_order, r.property_id AS room_property_id, r.room_number, r.room_type_id, r.building_id, r.floor_id,
              r.status, COALESCE(r.bathroom_type, 'PRIVATE') AS bathroom_type,
              COALESCE(r.base_rate_override, rt.base_rate) AS effective_rate,
              rt.name_ar AS room_type_name_ar, rt.name_en AS room_type_name_en,
              rt.max_adults, rt.max_children
       FROM suite_rooms sr
       JOIN rooms r ON r.id = sr.room_id
       JOIN room_types rt ON rt.id = r.room_type_id
       WHERE sr.property_id = ? AND sr.suite_id IN (${ids.map(() => '?').join(',')}) AND r.is_active = true
       ORDER BY sr.suite_id ASC, sr.sort_order ASC, r.room_number ASC`
    )
    .all(propertyId, ...ids) as Array<SuiteChild & { suite_id: number; room_property_id: number }>;
  const childrenBySuite = new Map<number, Array<SuiteChild & { suite_id: number; room_property_id: number }>>();
  for (const c of childRows) {
    const list = childrenBySuite.get(Number(c.suite_id)) || [];
    list.push(c);
    childrenBySuite.set(Number(c.suite_id), list);
  }
  const roomIds = [...new Set(childRows.map((c) => Number(c.room_id)))];
  const minIn = ranges.reduce((m, r) => (r.checkInDate < m ? r.checkInDate : m), ranges[0].checkInDate);
  const maxOut = ranges.reduce((m, r) => (r.checkOutDate > m ? r.checkOutDate : m), ranges[0].checkOutDate);
  const windowRange = effectiveStayRange({
    check_in_date: minIn,
    check_out_date: maxOut,
    half_day_before: halfDayBefore,
    half_day_after: halfDayAfter
  });
  let candidates: Array<{ room_id: number; check_in_date: string; check_out_date: string; half_day_before: number; half_day_after: number }> = [];
  let channelBlocks: Array<{ room_id: number; start_date: string; end_date: string }> = [];
  if (roomIds.length > 0) {
    const ph = roomIds.map(() => '?').join(',');
    candidates = await db
      .prepare(
        `SELECT s.room_id, s.check_in_date, s.check_out_date,
                COALESCE(s.half_day_before, false) AS half_day_before,
                COALESCE(s.half_day_after, false) AS half_day_after
         FROM stays s
         WHERE s.property_id = ? AND s.room_id IN (${ph})
           AND s.status NOT IN ('CANCELLED','NO_SHOW','CHECKED_OUT')
           AND s.check_in_date < ? AND s.check_out_date > ?
           ${excludeStayId ? 'AND s.id != ?' : ''}`
      )
      .all(
        propertyId, ...roomIds,
        addDaysISO(maxOut, 1), addDaysISO(minIn, -1),
        ...(excludeStayId ? [excludeStayId] : [])
      ) as typeof candidates;
    channelBlocks = await db
      .prepare(
        `SELECT room_id, start_date, end_date FROM channel_blocks
         WHERE property_id = ? AND room_id IN (${ph}) AND status IN ('ACTIVE','CONFLICT')
           AND start_date < ? AND end_date > ?`
      )
      .all(propertyId, ...roomIds, windowRange.effectiveOut, windowRange.effectiveIn) as typeof channelBlocks;
  }
  return ranges.map(({ checkInDate, checkOutDate }) => {
  const candidateRange = effectiveStayRange({
    check_in_date: checkInDate,
    check_out_date: checkOutDate,
    half_day_before: halfDayBefore,
    half_day_after: halfDayAfter
  });
  const blockedRoomIds = new Set<number>();
  for (const c of candidates) {
    const other = effectiveStayRange(c);
    if (rangesOverlap(candidateRange.effectiveIn, candidateRange.effectiveOut, other.effectiveIn, other.effectiveOut)) {
      blockedRoomIds.add(Number(c.room_id));
    }
  }
  const channelBlockedRoomIds = new Set<number>();
  for (const b of channelBlocks) {
    if (String(b.start_date) < candidateRange.effectiveOut && String(b.end_date) > candidateRange.effectiveIn) {
      channelBlockedRoomIds.add(Number(b.room_id));
    }
  }
  const out = emptyFor();
  for (const id of ids) {
    const children = childrenBySuite.get(id) || [];
    const blockedRooms: string[] = [];
    const unavailableRooms: string[] = [];
    const childrenWithAvailability = children.map((c) => {
      const { suite_id: _suiteId, room_property_id: roomPropertyId, ...child } = c;
      let available = true;
      if (Number(roomPropertyId) !== propertyId) {
        // checkRoomOverlap's room lookup is property-scoped: a child
        // room from another property read as ROOM_NOT_FOUND -> blocked.
        available = false;
        blockedRooms.push(c.room_number);
      } else if (c.status === 'MAINTENANCE' || c.status === 'OUT_OF_SERVICE') {
        available = false;
        unavailableRooms.push(c.room_number);
      } else if (blockedRoomIds.has(Number(c.room_id)) || channelBlockedRoomIds.has(Number(c.room_id))) {
        available = false;
        blockedRooms.push(c.room_number);
      }
      return { ...child, available };
    });
    out.set(id, {
      available: blockedRooms.length === 0 && unavailableRooms.length === 0 && children.length > 0,
      blockedRooms,
      unavailableRooms,
      children: childrenWithAvailability
    });
  }
  return out;
  });
}

export async function getSuiteAvailability(
  db: Db,
  propertyId: number,
  suiteId: number,
  checkInDate: string,
  checkOutDate: string,
  halfDayBefore = false,
  halfDayAfter = false,
  excludeStayId?: number
): Promise<SuiteAvailability> {
  const batch = await getSuitesAvailabilityBatch(
    db, propertyId, [suiteId], checkInDate, checkOutDate, halfDayBefore, halfDayAfter, excludeStayId
  );
  return batch.get(suiteId)!;
}

export async function checkSuiteOverlap(
  db: Db,
  propertyId: number,
  suiteId: number,
  checkInDate: string,
  checkOutDate: string,
  halfDayBefore = false,
  halfDayAfter = false
): Promise<SuiteRow> {
  const suite = await getSuiteWithChildren(db, propertyId, suiteId);
  if (!suite || !suite.is_active) {
    throw new ReservationError('SUITE_NOT_FOUND', 'السويت غير موجود أو غير مفعّل — حدّث الصفحة وحاول تاني', 404);
  }
  if (suite.children.length === 0) {
    throw new ReservationError('SUITE_EMPTY', 'السويت لا يحتوي على غرف — راجع إعدادات السويت أولًا', 409);
  }
  const avail = await getSuiteAvailability(db, propertyId, suiteId, checkInDate, checkOutDate, halfDayBefore, halfDayAfter);
  if (!avail.available) {
    const parts: string[] = [];
    if (avail.blockedRooms.length > 0) {
      parts.push(`room(s) ${avail.blockedRooms.join(', ')} already booked for these dates (the other rooms can still be booked individually)`);
    }
    if (avail.unavailableRooms.length > 0) {
      parts.push(`room(s) ${avail.unavailableRooms.join(', ')} unavailable (maintenance / out of service)`);
    }
    throw new ReservationError(
      'OVERLAPPING_BOOKING',
      `Suite ${suite.name_ar} is not available as a whole: ${parts.join('; ')}`,
      409
    );
  }
  return suite;
}

/**
 * Split a whole-suite nightly rate across its child rooms, to the cent,
 * so the stays sum exactly to the suite rate (remainder on the last stay).
 */
export function splitSuiteRate(wholeRate: number, childCount: number): number[] {
  const per = Math.floor((roundMoney(wholeRate) / childCount) * 100) / 100;
  const rates = Array.from({ length: childCount }, () => per);
  const remainder = roundMoney(roundMoney(wholeRate) - roundMoney(per * childCount));
  if (rates.length > 0) rates[rates.length - 1] = roundMoney(rates[rates.length - 1] + remainder);
  return rates;
}

/**
 * Distribute a suite-level amount across child rooms, proportional to
 * their split nightly rates, to the cent — the parts sum exactly to the
 * total (remainder on the last room). Used so tax / service are computed
 * ONCE on the whole-suite total, never per room.
 */
function distributeAmount(total: number, weights: number[]): number[] {
  const weightSum = weights.reduce((a, w) => a + w, 0);
  if (weightSum <= 0 || weights.length === 0) return weights.map(() => 0);
  const parts = weights.map((w) => Math.floor((roundMoney(total) * w) / weightSum * 100) / 100);
  const remainder = roundMoney(roundMoney(total) - roundMoney(parts.reduce((a, p) => a + p, 0)));
  if (parts.length > 0) parts[parts.length - 1] = roundMoney(parts[parts.length - 1] + remainder);
  return parts;
}

/**
 * Half-day amounts for a whole-suite booking, to the cent.
 *
 * Each child's half-day is priced off its split nightly rate, then the
 * rounding residual is fixed on the last stay that actually has a
 * half-day — so the stays sum EXACTLY to the suite-level half-day
 * (suite rate × percent × half-day count). Pricing half-day per child
 * without this step drifted: a 3,000/night suite ÷ 7 rooms at 50% gave
 * 214.29 × 7 = 1,500.03 instead of 1,500.00.
 */
/**
 * Per-child half-day amounts for a whole-suite booking, with the rounding
 * residual fixed on the last stay that has a half-day, so the parts sum
 * EXACTLY to the suite-level half-day.
 *
 * A whole-suite half-day is ONE slot (before and/or after) on the WHOLE
 * rate — not one per child room. Charging the whole rate once per child
 * (7 × 1,500 = 10,500 for a 3,000 suite) is the same class of error as
 * pricing tax per child room. Each child's amount comes from its split
 * nightly rate (suite rate ÷ children, to the cent); the residual
 * (a few piasters of rounding) lands on the last flagged child.
 *
 * The residual fix applies only when every child carries the same flags
 * (the uniform case the wizard and the sibling propagation produce).
 * With mixed flags the per-child amounts stand as computed.
 */
function suiteHalfDayAmounts(
  suiteRate: number,
  percent: number,
  hdBeforeFlags: boolean[],
  hdAfterFlags: boolean[],
  splitRates: number[]
): number[] {
  const parts = hdBeforeFlags.map((b, i) =>
    halfDayAmount(splitRates[i], percent, (b ? 1 : 0) + (hdAfterFlags[i] ? 1 : 0))
  );
  const uniform =
    hdBeforeFlags.length > 0 &&
    hdBeforeFlags.every((b) => b === hdBeforeFlags[0]) &&
    hdAfterFlags.every((a) => a === hdAfterFlags[0]);
  if (!uniform) return parts;
  const slots = (hdBeforeFlags[0] ? 1 : 0) + (hdAfterFlags[0] ? 1 : 0);
  const totalExpected = roundMoney(halfDayAmount(suiteRate, percent, slots));
  const drift = roundMoney(totalExpected - parts.reduce((a, b) => roundMoney(a + b), 0));
  if (drift !== 0) {
    const lastIdx = hdBeforeFlags.map((b, i) => (b || hdAfterFlags[i] ? i : -1)).filter((i) => i >= 0).pop();
    if (lastIdx !== undefined) parts[lastIdx] = roundMoney(parts[lastIdx] + drift);
  }
  return parts;
}

export interface SuitePricingPerRoom {
  roomId: number;
  nightlyRate: number;
  subtotalRoom: number;
  taxAmount: number;
  serviceChargeAmount: number;
  cityTaxAmount: number;
  totalRoomAmount: number;
}

export interface SuitePricing {
  nights: number;
  suiteRate: number;
  subtotalRoom: number;
  taxAmount: number;
  serviceChargeAmount: number;
  cityTaxAmount: number;
  totalRoomAmount: number;
  perRoom: SuitePricingPerRoom[];
}

/**
 * Shared pricing inputs (QA 2026-12-26 perf): tax policy + seasonal
 * rules are property/range-level, yet calculateStayPricing re-read
 * them for every room (4 statements/room in the assistant's free-
 * rooms list). Callers pricing many rooms for one range load this
 * once and pass it in; values are identical.
 */
export interface PricingContext {
  taxPolicy: Awaited<ReturnType<typeof getTaxPolicy>>;
  seasonalRules: Awaited<ReturnType<typeof listSeasonalRules>>;
}

export async function getPricingContext(
  db: Db,
  propertyId: number,
  checkInDate: string,
  checkOutDate: string
): Promise<PricingContext> {
  const taxPolicy = await getTaxPolicy(db, propertyId);
  const seasonalRules = await listSeasonalRules(db, propertyId, {
    activeOnly: true,
    overlapping: { from: checkInDate, to: addDaysISO(checkOutDate, -1) }
  });
  return { taxPolicy, seasonalRules };
}

/**
 * Whole-suite pricing, computed ONCE on the suite total — this is the fix
 * for the "3,500 suite charged ~4,200/4,410" bug. Previously every child
 * stay ran calculateStayPricing on its own, so tax (14%) + service (12%)
 * were added per room and the wizard showed only the tax-inclusive total
 * labelled as "nights total", with no breakdown anywhere. Now:
 *   subtotal = whole_rate x nights (exactly the suite price),
 *   tax/service = the property's configured rates applied to that
 *   subtotal (0 unless the hotel configures rates AND the booking
 *   opts in — tax is opt-in, never automatic),
 *   total    = subtotal + tax + service,
 * and the three amounts are distributed across the child stays so the
 * per-stay rows still sum exactly to the suite-level figures.
 */
export async function calculateWholeSuitePricing(
  db: Db,
  propertyId: number,
  suiteId: number,
  checkInDate: string,
  checkOutDate: string,
  taxExempt = true,
  // Base→booking FX rate (1 = booking in base currency). Room/suite rates
  // are stored in the hotel base currency; a booking in another currency
  // must be priced in THAT currency, never by copying base-currency
  // numbers 1:1 under a foreign label (a USD booking used to store
  // 1,800 EGP as 1,800 USD). The split math below then runs entirely in
  // the booking currency, so the parts still sum exactly.
  currencyRate = 1,
  ctx?: PricingContext & { suite?: SuiteRow }
): Promise<SuitePricing> {
  const suite = ctx?.suite ?? await getSuiteWithChildren(db, propertyId, suiteId);
  if (!suite || !suite.is_active) throw new ReservationError('SUITE_NOT_FOUND', 'السويت غير موجود أو غير مفعّل — حدّث الصفحة وحاول تاني', 404);
  if (suite.children.length === 0) throw new ReservationError('SUITE_EMPTY', 'السويت لا يضم أي غرف', 400);
  const nights = validateDateRange(checkInDate, checkOutDate);
  // Tax/service apply ONLY when the hotel enabled them in Settings AND
  // the booking opts in (taxExempt=false). A hotel that never charges tax
  // (tax_enabled=0) never adds it, whatever the booking says.
  const taxPolicy = ctx?.taxPolicy ?? await getTaxPolicy(db, propertyId);
  const suiteRate = roundMoney(suite.whole_rate * currencyRate);
  const subtotal = roundMoney(suiteRate * nights);
  const taxAmount = taxExempt || !taxPolicy.taxEnabled ? 0 : roundMoney((subtotal * taxPolicy.taxRate) / 100);
  const serviceChargeAmount = taxExempt || !taxPolicy.serviceEnabled ? 0 : roundMoney((subtotal * taxPolicy.serviceRate) / 100);
  // City tax (migration 014): same opt-in gates as VAT/service — only
  // when the hotel enabled it in Settings AND the booking opts in.
  const cityTaxAmount = taxExempt || !taxPolicy.cityTaxEnabled ? 0 : roundMoney((subtotal * taxPolicy.cityTaxRate) / 100);
  const totalAmount = roundMoney(subtotal + taxAmount + serviceChargeAmount + cityTaxAmount);
  const splitRates = splitSuiteRate(suiteRate, suite.children.length);
  const subParts = distributeAmount(subtotal, splitRates);
  const taxParts = distributeAmount(taxAmount, splitRates);
  const svcParts = distributeAmount(serviceChargeAmount, splitRates);
  const cityParts = distributeAmount(cityTaxAmount, splitRates);
  const perRoom: SuitePricingPerRoom[] = suite.children.map((c, i) => ({
    roomId: c.room_id,
    nightlyRate: splitRates[i],
    subtotalRoom: subParts[i],
    taxAmount: taxParts[i],
    serviceChargeAmount: svcParts[i],
    cityTaxAmount: cityParts[i],
    totalRoomAmount: roundMoney(subParts[i] + taxParts[i] + svcParts[i] + cityParts[i])
  }));
  return { nights, suiteRate, subtotalRoom: subtotal, taxAmount, serviceChargeAmount, cityTaxAmount, totalRoomAmount: totalAmount, perRoom };
}

export async function calculateStayPricing(
  db: Db,
  propertyId: number,
  roomId: number,
  ratePlanId: number | null,
  checkInDate: string,
  checkOutDate: string,
  nightlyRateOverride?: number,
  taxExempt = true,
  // Base→booking FX rate (1 = booking in base currency). The room/rate-plan
  // rate is in base currency and is converted; an explicit nightly-rate
  // override is NOT converted — it is typed by the user in the booking
  // currency (what the wizard shows). See calculateWholeSuitePricing.
  currencyRate = 1,
  ctx?: PricingContext & {
    roomRow?: { base_rate_override: number | null; room_type_id: number; base_rate: number };
    // Preloaded rate plan (QA29 perf): `undefined` = not preloaded, query
    // as before; `null` = preloaded and absent (same outcome as no row).
    ratePlan?: { meal_plan: string; multiplier: number; fixed_rate: number | null } | null;
  }
) {
  const nights = validateDateRange(checkInDate, checkOutDate);
  if (nightlyRateOverride !== undefined && nightlyRateOverride !== null) {
    assertSaneMoney(nightlyRateOverride, 'سعر الليلة', 1_000_000);
  }
  // Settings-driven tax: the hotel-level toggles are the master switch;
  // the per-booking opt-in (taxExempt) is the second gate.
  const taxPolicy = ctx?.taxPolicy ?? await getTaxPolicy(db, propertyId);

  const roomRow = ctx?.roomRow ?? await db
    .prepare(
      `SELECT r.base_rate_override, r.room_type_id, rt.base_rate
       FROM rooms r JOIN room_types rt ON rt.id = r.room_type_id
       WHERE r.id = ? AND r.property_id = ?`
    )
    .get(roomId, propertyId) as { base_rate_override: number | null; room_type_id: number; base_rate: number } | undefined;

  if (!roomRow) throw new ReservationError('ROOM_NOT_FOUND', 'الغرفة غير موجودة — حدّث القائمة واختر غرفة تانية.', 404);

  let baseNightly = roomRow.base_rate_override ?? roomRow.base_rate;
  let mealPlan = 'RO';

  if (ratePlanId) {
    const rp = ctx?.ratePlan !== undefined
      ? ctx.ratePlan ?? undefined
      : await db
        .prepare('SELECT meal_plan, multiplier, fixed_rate FROM rate_plans WHERE id = ? AND property_id = ?')
        .get(ratePlanId, propertyId) as { meal_plan: string; multiplier: number; fixed_rate: number | null } | undefined;
    if (rp) {
      mealPlan = rp.meal_plan;
      baseNightly = rp.fixed_rate !== null ? rp.fixed_rate : roundMoney(baseNightly * rp.multiplier);
    }
  }

  // Seasonal rates & offers (migration 073): the standard rate is
  // adjusted PER NIGHT (a stay crossing a season boundary prices each
  // night at its own rate) in base currency, then converted night by
  // night. An explicit override — typed price, channel rate, or a
  // stored rate reused on edit — is a deliberate price and is never
  // seasonally adjusted, which is also what keeps existing bookings
  // unchanged when rules are edited later.
  const hasOverride = nightlyRateOverride !== undefined && nightlyRateOverride > 0;
  let seasonal: SeasonalPricing;
  if (hasOverride) {
    seasonal = { applied: false, reason: 'OVERRIDE', nights: [], subtotal: 0, baseSubtotal: 0, adjustmentTotal: 0, appliedRules: [] };
  } else {
    const rules = ctx?.seasonalRules ?? await listSeasonalRules(db, propertyId, {
      activeOnly: true,
      overlapping: { from: checkInDate, to: addDaysISO(checkOutDate, -1) }
    });
    seasonal = priceSeasonalNights({
      baseNightlyBaseCurrency: roundMoney(baseNightly),
      checkInDate,
      checkOutDate,
      roomTypeId: Number(roomRow.room_type_id),
      rules,
      currencyRate
    });
  }

  // Convert the base-currency nightly rate into the booking currency
  // BEFORE any per-night math; everything downstream (subtotal, tax,
  // service) is then in the booking currency. An override skips the
  // conversion — it is already in the booking currency.
  if (currencyRate !== 1) baseNightly = roundMoney(baseNightly * currencyRate);

  // With a seasonal rule in play the stored nightly_rate is the
  // per-night AVERAGE and subtotal_room is the exact per-night sum
  // (authoritative; average x nights can differ by a piastre).
  const nightlyRate = hasOverride
    ? roundMoney(nightlyRateOverride as number)
    : seasonal.applied
      ? roundMoney(seasonal.subtotal / nights)
      : roundMoney(baseNightly);
  const subtotalRoom = !hasOverride && seasonal.applied ? seasonal.subtotal : roundMoney(nightlyRate * nights);
  const serviceCharge = taxExempt || !taxPolicy.serviceEnabled ? 0 : roundMoney((subtotalRoom * taxPolicy.serviceRate) / 100);
  const taxAmount = taxExempt || !taxPolicy.taxEnabled ? 0 : roundMoney((subtotalRoom * taxPolicy.taxRate) / 100);
  // City tax (migration 014): same opt-in gates as VAT/service — the
  // hotel must enable it in Settings AND the booking must opt in.
  const cityTaxAmount = taxExempt || !taxPolicy.cityTaxEnabled ? 0 : roundMoney((subtotalRoom * taxPolicy.cityTaxRate) / 100);
  const totalRoomAmount = roundMoney(subtotalRoom + serviceCharge + taxAmount + cityTaxAmount);

  return { nights, mealPlan, nightlyRate, subtotalRoom, serviceCharge, taxAmount, cityTaxAmount, totalRoomAmount, seasonal };
}

/**
 * Frozen seasonal audit trail for a stay insert (migration 073): the
 * per-night breakdown exactly as priced, or NULL/0 when no rule
 * applied. Rule edits afterwards never touch the stay.
 */
export function seasonalFreezeValues(pricing: { seasonal?: SeasonalPricing }): {
  breakdownJson: string | null;
  adjustmentAmount: number;
} {
  if (!pricing.seasonal?.applied) return { breakdownJson: null, adjustmentAmount: 0 };
  return {
    breakdownJson: JSON.stringify(pricing.seasonal),
    adjustmentAmount: pricing.seasonal.adjustmentTotal
  };
}

/**
 * Policy snapshot (migration 082, QA27): the effective tax/service/
 * city/half-day/cancel/no-show policy frozen onto a stay at creation.
 * Settings changes steer NEW bookings only; editing/extending an
 * existing stay re-applies ITS snapshot, never today's settings, so
 * old nights are never silently repriced. Legacy stays (NULL
 * snapshot) derive tax/service/city/half-day from their stored
 * amounts; cancel/no-show fall back to current settings.
 */
export interface StayPolicySnapshot {
  taxRate: number; serviceRate: number; cityTaxRate: number;
  halfDayPercent: number; cancelFreeDays: number;
  cancelFeeNights: number; noShowFeeNights: number;
}

export async function currentPolicySnapshot(db: Db, propertyId: number): Promise<StayPolicySnapshot> {
  const [tax, booking, halfDayPercent] = await Promise.all([
    getTaxPolicy(db, propertyId),
    getBookingPolicy(db, propertyId),
    getHalfDayPercent(db, propertyId)
  ]);
  return {
    taxRate: tax.taxEnabled ? tax.taxRate : 0,
    serviceRate: tax.serviceEnabled ? tax.serviceRate : 0,
    cityTaxRate: tax.cityTaxEnabled ? tax.cityTaxRate : 0,
    halfDayPercent,
    cancelFreeDays: booking.cancelFreeDays,
    cancelFeeNights: booking.cancelFeeNights,
    noShowFeeNights: booking.noShowFeeNights
  };
}

type SnapshotRow = {
  subtotal_room?: number; tax_amount?: number; service_charge_amount?: number;
  city_tax_amount?: number; nightly_rate?: number;
  half_day_before?: number | boolean; half_day_after?: number | boolean;
  half_day_amount?: number;
  tax_rate_snapshot?: number | null; service_rate_snapshot?: number | null;
  city_tax_rate_snapshot?: number | null; half_day_percent_snapshot?: number | null;
  cancel_free_days_snapshot?: number | null; cancel_fee_nights_snapshot?: number | null;
  no_show_fee_nights_snapshot?: number | null;
};

export function policySnapshotFromStay(stay: SnapshotRow, current: StayPolicySnapshot): StayPolicySnapshot {
  const subtotal = Number(stay.subtotal_room || 0);
  const derive = (amount: number | undefined) =>
    subtotal > 0 ? (Number(amount || 0) / subtotal) * 100 : 0;
  const oldSlots = (stay.half_day_before ? 1 : 0) + (stay.half_day_after ? 1 : 0);
  const nightly = Number(stay.nightly_rate || 0);
  return {
    taxRate: stay.tax_rate_snapshot != null ? Number(stay.tax_rate_snapshot) : derive(stay.tax_amount),
    serviceRate: stay.service_rate_snapshot != null ? Number(stay.service_rate_snapshot) : derive(stay.service_charge_amount),
    cityTaxRate: stay.city_tax_rate_snapshot != null ? Number(stay.city_tax_rate_snapshot) : derive(stay.city_tax_amount),
    halfDayPercent: stay.half_day_percent_snapshot != null
      ? Number(stay.half_day_percent_snapshot)
      : oldSlots > 0 && nightly > 0
        ? (Number(stay.half_day_amount || 0) / (nightly * oldSlots)) * 100
        : current.halfDayPercent,
    cancelFreeDays: stay.cancel_free_days_snapshot != null ? Number(stay.cancel_free_days_snapshot) : current.cancelFreeDays,
    cancelFeeNights: stay.cancel_fee_nights_snapshot != null ? Number(stay.cancel_fee_nights_snapshot) : current.cancelFeeNights,
    noShowFeeNights: stay.no_show_fee_nights_snapshot != null ? Number(stay.no_show_fee_nights_snapshot) : current.noShowFeeNights
  };
}

/** Re-apply a frozen policy to a (re)priced subtotal. */
export function applyPolicySnapshot<T extends {
  subtotalRoom: number; taxAmount: number; serviceCharge: number;
  cityTaxAmount?: number; totalRoomAmount: number;
}>(pricing: T, snap: StayPolicySnapshot, taxExempt: boolean): T {
  const taxAmount = taxExempt ? 0 : roundMoney((pricing.subtotalRoom * snap.taxRate) / 100);
  const serviceCharge = taxExempt ? 0 : roundMoney((pricing.subtotalRoom * snap.serviceRate) / 100);
  const cityTaxAmount = taxExempt ? 0 : roundMoney((pricing.subtotalRoom * snap.cityTaxRate) / 100);
  return {
    ...pricing, taxAmount, serviceCharge, cityTaxAmount,
    totalRoomAmount: roundMoney(pricing.subtotalRoom + taxAmount + serviceCharge + cityTaxAmount)
  };
}

export interface StayInput {
  id?: number;
  roomId: number;
  checkInDate: string;
  checkOutDate: string;
  ratePlanId?: number | null;
  adults?: number;
  children?: number;
  /** Extra beds for this stay (migration 053): priced per night from
   * the extra_bed_price setting; 0/absent = none. */
  extraBeds?: number;
  nightlyRateOverride?: number;
  /** Standard nightly rate quoted to the guest at entry time. When
   * present (and no explicit override), creation refuses with
   * PRICE_CHANGED if the current standard moved — an offline-queued
   * booking must never silently reprice (QA 2026-12-26). */
  quotedNightlyRate?: number;
  /** Explicit half-day amounts (reference edit model): total for the
   * stay, or per-slot (before/after checkout) amounts — per-slot wins
   * when given. Absent = derived (half the nightly rate per slot). */
  halfDayAmount?: number;
  halfDayBeforeAmount?: number;
  halfDayAfterAmount?: number;
  guestIds?: number[];
  notes?: string;
  halfDayBefore?: boolean;
  halfDayAfter?: boolean;
  /** Per-stay channel override (default: the booking's channel). Null = direct (extension nights). */
  channelId?: number | null;
  collectionMode?: 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED';
  extensionOfStayId?: number | null;
  /** Index into the same request's stays array — resolves to the created stay id (extension nights). */
  extensionOfStayIndex?: number | null;
}

/**
 * Explicit half-day amounts (reference edit model): per-slot amounts win
 * when given; else an explicit total splits across the selected slots
 * (half each when both, whole amount when one); absent = derived from
 * the nightly rate (half the nightly rate per slot). Negative amounts
 * are refused. The caller must ignore the result for whole-suite
 * children — the suite reconciliation overwrites their half-day.
 */
export function resolveExplicitHalfDayAmount(opts: {
  nightlyRate: number;
  percent: number;
  before: boolean;
  after: boolean;
  halfDayAmount?: number;
  halfDayBeforeAmount?: number;
  halfDayAfterAmount?: number;
}): number {
  const derivedPerSlot = halfDayAmount(opts.nightlyRate, opts.percent, 1);
  // Strict (QA 2026-12-25): NaN explicit half-day used to be treated
  // as "not explicit" and silently replaced by the derived amount;
  // true/[50] coerced. Explicit money must be real money.
  const explicit = (v: number | undefined) => v !== undefined && v !== null;
  for (const v of [opts.halfDayBeforeAmount, opts.halfDayAfterAmount, opts.halfDayAmount]) {
    if (explicit(v)) assertSaneMoney(v, 'مبلغ نصف اليوم');
  }
  const total = opts.halfDayAmount !== undefined ? roundMoney(Number(opts.halfDayAmount)) : null;
  const beforeAmt = !opts.before
    ? 0
    : explicit(opts.halfDayBeforeAmount)
      ? roundMoney(Number(opts.halfDayBeforeAmount))
      : total !== null
        ? opts.after
          ? roundMoney(total / 2)
          : total
        : derivedPerSlot;
  const afterAmt = !opts.after
    ? 0
    : explicit(opts.halfDayAfterAmount)
      ? roundMoney(Number(opts.halfDayAfterAmount))
      : total !== null
        ? opts.before
          ? roundMoney(total - beforeAmt)
          : total
        : derivedPerSlot;
  return roundMoney(beforeAmt + afterAmt);
}

export async function createBooking(
  db: Db,
  params: {
    propertyId: number;
    primaryGuestId: number;
    bookingGroupId?: number | null;
    bookingSourceId?: number | null;
    corporateAccountId?: number | null;
    ratePlanId?: number | null;
    currency?: string;
    discountType?: 'NONE' | 'PERCENT' | 'FIXED';
    discountValue?: number;
    taxExempt?: boolean;
    depositExpected?: number;
    notes?: string;
    halfDayMode?: HalfDayMode;
    /** Composite suite: WHOLE books every child room at the suite price (server-split); ROOMS books listed rooms individually. */
    suiteId?: number | null;
    suiteMode?: SuiteMode;
    /** Base→booking FX rate resolved by the route (1 = booking in base currency). */
    fxRate?: number;
    /** Channel identity (design §7.1/§7.7): null = direct booking, always PROPERTY_COLLECTED. */
    channelId?: number | null;
    collectionMode?: 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED';
    externalReservationCode?: string;
    /** Daily collection reminders (migration 034). */
    paymentSchedule?: PaymentSchedule;
    /** CONFIRMED (default) or TENTATIVE «قيد الانتظار» (migration 053). */
    status?: BookingStatusInput | string;
    reminderIntervalDays?: number;
    payLater?: boolean;
    payLaterNote?: string;
    stays: StayInput[];
    user: AuthUser;
  }
) {
  if (!params.stays || params.stays.length === 0) {
    throw new ReservationError('STAYS_REQUIRED', 'اختر غرفة واحدة على الأقل للحجز');
  }
  // Typo guard (track B 2026-12-23): a NEW booking cannot arrive in
  // 1900 or 2100 — those are mistyped years, not stays. Backdating up
  // to a year (late entry) and booking up to 5 years ahead stay legal.
  {
    const todayIso = formatDateISO();
    const minIn = addDaysISO(todayIso, -366);
    const maxIn = addDaysISO(todayIso, 5 * 366);
    for (const st of params.stays) {
      validateDateRange(st.checkInDate, st.checkOutDate);
      if (st.checkInDate < minIn || st.checkInDate > maxIn) {
        throw new ReservationError('INVALID_DATE_RANGE', `تاريخ الوصول (${st.checkInDate}) خارج النطاق المنطقي — راجع السنة، الحجز الجديد يكون من سنة فاتت لخمس سنين قدام كحد أقصى`);
      }
      if (st.nightlyRateOverride !== undefined && st.nightlyRateOverride !== null) {
        assertSaneMoney(st.nightlyRateOverride, 'سعر الليلة', 1_000_000);
      }
      if (st.quotedNightlyRate !== undefined && st.quotedNightlyRate !== null) {
        assertSaneMoney(st.quotedNightlyRate, 'سعر الليلة المعروض', 1_000_000);
      }
    }
    if (params.notes && params.notes.length > 2000) {
      throw new ReservationError('VALIDATION_ERROR', 'ملاحظات الحجز طويلة جدًا — اختصرها في 2000 حرف كحد أقصى');
    }
    const dType = params.discountType || 'NONE';
    if (!['NONE', 'PERCENT', 'FIXED'].includes(dType)) {
      throw new ReservationError('INVALID_DISCOUNT', 'نوع الخصم غير صحيح');
    }
    if (params.discountValue !== undefined && params.discountValue !== null) {
      const dv = assertSaneMoney(params.discountValue, 'قيمة الخصم');
      if (dType === 'PERCENT' && dv > 100) {
        throw new ReservationError('INVALID_DISCOUNT', 'نسبة الخصم لا يمكن أن تتجاوز 100%');
      }
    }
  }
  const bookingStatus = normalizeBookingStatusInput(params.status);

  // Critical guards, BEFORE anything is written: the primary guest and
  // every companion must exist in this property (unknown guest = Arabic
  // 404, never an FK 500), adults >= 1 per stay, and occupancy must fit
  // the room capacity (+1 per extra bed). A whole-suite booking is
  // judged on the suite total, not per child room.
  await assertGuestExists(db, params.propertyId, params.primaryGuestId);
  for (const st of params.stays) {
    for (const gid of st.guestIds || []) await assertGuestExists(db, params.propertyId, gid);
  }
  if ((params.suiteMode || 'NONE') === 'WHOLE' && params.suiteId) {
    let occTotal = 0;
    let capTotal = 0;
    for (const st of params.stays) {
      const occ = normalizeOccupancy(st.adults, st.children);
      occTotal += occ.adults + occ.children;
      const room = await db
        .prepare(
          `SELECT rt.max_adults, rt.max_children FROM rooms r
           JOIN room_types rt ON rt.id = r.room_type_id
           WHERE r.id = ? AND r.property_id = ?`
        )
        .get(st.roomId, params.propertyId) as { max_adults: number; max_children: number } | undefined;
      if (!room) throw new ReservationError('ROOM_NOT_FOUND', 'الغرفة غير موجودة', 404);
      capTotal += effectiveCapacity(room.max_adults, room.max_children, st.extraBeds ?? 0);
    }
    if (occTotal > capTotal) {
      throw new ReservationError(
        'ROOM_CAPACITY_EXCEEDED',
        `عدد النزلاء (${occTotal}) أكبر من سعة السويت (${capTotal}) — أضف سريرًا إضافيًا أو اختر سويتًا أكبر`,
        409
      );
    }
  } else {
    for (const st of params.stays) {
      const occ = normalizeOccupancy(st.adults, st.children);
      await assertRoomCapacity(db, params.propertyId, st.roomId, occ.adults, occ.children, st.extraBeds ?? 0);
    }
  }

  // Deposit must be a non-negative amount. The upper bound (<= total) is
  // checked after pricing, once the total planned room amount is known.
  if (params.depositExpected !== undefined && params.depositExpected !== null) {
    assertSaneMoney(params.depositExpected, 'العربون المتوقع');
  }

  // Discount permission (design §5.3): `reservations.discount` exists in
  // the seed but was never enforced — a receptionist (who lacks it) could
  // cut the total with a booking discount. A discount at creation needs
  // the permission; it is NOT an approval request (the role that holds
  // the permission applies it directly).
  if (
    ((params.discountType && params.discountType !== 'NONE') || Number(params.discountValue || 0) > 0) &&
    !params.user.permissions.includes('reservations.discount')
  ) {
    throw new ReservationError(
      'DISCOUNT_PERMISSION_REQUIRED',
      'تغيير الخصم من صلاحيات المدير — لا تملك صلاحية reservations.discount',
      403
    );
  }

  // Ensure no duplicate rooms with overlapping dates inside the same request payload
  // (effective ranges: a half-day on either stay widens the blocked window).
  const modeFlags = halfDayFlagsFromMode(params.halfDayMode);
  for (let i = 0; i < params.stays.length; i++) {
    for (let j = i + 1; j < params.stays.length; j++) {
      const a = params.stays[i];
      const b = params.stays[j];
      if (a.roomId === b.roomId) {
        const ra = effectiveStayRange({
          check_in_date: a.checkInDate,
          check_out_date: a.checkOutDate,
          half_day_before: a.halfDayBefore ?? modeFlags.before,
          half_day_after: a.halfDayAfter ?? modeFlags.after
        });
        const rb = effectiveStayRange({
          check_in_date: b.checkInDate,
          check_out_date: b.checkOutDate,
          half_day_before: b.halfDayBefore ?? modeFlags.before,
          half_day_after: b.halfDayAfter ?? modeFlags.after
        });
        if (rangesOverlap(ra.effectiveIn, ra.effectiveOut, rb.effectiveIn, rb.effectiveOut)) {
          throw new ReservationError('DUPLICATE_ROOM_IN_BOOKING', 'نفس الغرفة محجوزة مرتين في تواريخ متداخلة داخل نفس الحجز — راجع الغرف والتواريخ');
        }
      }
    }
  }

  // --- Composite suite validation (before anything is written). ---
  // WHOLE: the stays must be exactly the suite's child rooms, and the
  // whole suite must be free (every child free). The server — never the
  // client — splits the suite nightly rate across the children.
  const suiteMode: SuiteMode = params.suiteMode || 'NONE';
  let suite: SuiteRow | undefined;
  if (params.suiteId) {
    suite = await getSuiteWithChildren(db, params.propertyId, params.suiteId);
    if (!suite || !suite.is_active) {
      throw new ReservationError('SUITE_NOT_FOUND', 'السويت غير موجود أو غير مفعّل', 404);
    }
  }
  if (suiteMode === 'WHOLE') {
    if (!suite) throw new ReservationError('SUITE_NOT_FOUND', 'اختر السويت أولاً لحجز السويت الكامل', 400);
    const childIds = new Set(suite.children.map((c) => c.room_id));
    const stayIds = new Set(params.stays.map((s) => s.roomId));
    if (stayIds.size !== childIds.size || [...stayIds].some((id) => !childIds.has(id))) {
      throw new ReservationError(
        'SUITE_INCOMPLETE',
        'حجز السويت الكامل يجب أن يشمل كل غرف السويت',
        400
      );
    }
    const first = params.stays[0];
    const modeFlags0 = halfDayFlagsFromMode(params.halfDayMode);
    await checkSuiteOverlap(
      db,
      params.propertyId,
      suite.id,
      first.checkInDate,
      first.checkOutDate,
      first.halfDayBefore ?? modeFlags0.before,
      first.halfDayAfter ?? modeFlags0.after
    );
  }

  // Tax / service charge are OPT-IN: a booking is tax-free unless the
  // caller explicitly opts in (taxExempt=false). Old bookings keep their
  // stored flag and amounts exactly as they were.
  const taxExempt = params.taxExempt ?? true;

  // Quoted-price guard (QA 2026-12-26): the wizard stamps the
  // standard rate it quoted; if the rate changed while the booking
  // waited in the offline queue (or in an open tab), creation is a
  // visible 409 conflict — never a silent reprice up or down.
  // Explicit overrides (typed price / channel / suite split) are
  // deliberate prices and skip the guard. Foreign-currency quotes
  // get 1% tolerance for FX drift between quote and sync.
  if (suiteMode !== 'WHOLE') {
    const baseCurrency = await getBaseCurrency(db, params.propertyId);
    const bookingCurrency = (params.currency || baseCurrency).toUpperCase();
    for (const st of params.stays) {
      if (st.quotedNightlyRate === undefined || st.quotedNightlyRate === null) continue;
      if (st.nightlyRateOverride !== undefined && st.nightlyRateOverride !== null) continue;
      if (st.channelId || params.channelId) continue;
      const current = await calculateStayPricing(
        db, params.propertyId, st.roomId, st.ratePlanId ?? params.ratePlanId ?? null,
        st.checkInDate, st.checkOutDate, undefined, taxExempt, params.fxRate ?? 1
      );
      const quoted = roundMoney(st.quotedNightlyRate);
      const tolerance = bookingCurrency === baseCurrency.toUpperCase()
        ? 0.01 : Math.max(0.01, roundMoney(quoted * 0.01));
      if (Math.abs(current.nightlyRate - quoted) > tolerance) {
        throw new ReservationError(
          'PRICE_CHANGED',
          `سعر الليلة تغيّر من وقت ما اتعرض على النزيل: كان ${quoted} ${bookingCurrency} وبقى ${current.nightlyRate} ${bookingCurrency} — لم يُنشأ الحجز بالسعر الجديد من وراك. راجع السعر مع النزيل وأعد إنشاء الحجز بالسعر الحالي أو بخصم معتمد`,
          409
        );
      }
    }
  }

  const policySnap = await currentPolicySnapshot(db, params.propertyId);
  const bookingNumber = await nextSequenceNumber(db, 'bookings', 'booking_number', 'BK', params.propertyId);
  // Channel identity: a booking with a channel defaults to the channel's
  // default collection mode; a DIRECT booking is always PROPERTY_COLLECTED
  // (the field is hidden for direct bookings — design §7.7).
  const bookingChannel = params.channelId ? await getChannelById(db, params.propertyId, params.channelId) : undefined;
  if (params.channelId && !bookingChannel) {
    throw new ReservationError('CHANNEL_NOT_FOUND', 'قناة الحجز غير موجودة — حدّث الصفحة واختر القناة من جديد', 404);
  }
  const bookingCollectionMode: 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED' = bookingChannel
    ? params.collectionMode || bookingChannel.default_collection_mode
    : 'PROPERTY_COLLECTED';
  // Tentative deadline (migration 054): snapshotted from settings at
  // creation — hold hours from now, capped at arrival-day 18:00
  // Cairo (see computeTentativeDeadline). Confirmed bookings carry
  // no deadline and can never auto-expire.
  const tentativeDeadline = bookingStatus === 'TENTATIVE'
    ? await resolveTentativeDeadline(
        db,
        params.propertyId,
        params.stays.map((st) => st.checkInDate).sort()[0]
      )
    : null;
  const bkRes = await db
    .prepare(
      `INSERT INTO bookings (
        property_id, booking_number, booking_group_id, primary_guest_id,
        booking_source_id, corporate_account_id, rate_plan_id, status,
        currency, discount_type, discount_value, deposit_expected, tax_exempt, notes, half_day_mode, created_by,
        suite_id, suite_mode, channel_id, collection_mode, external_reservation_code,
        payment_schedule, reminder_interval_days, pay_later, pay_later_note, tentative_deadline_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      params.propertyId,
      bookingNumber,
      params.bookingGroupId ?? null,
      params.primaryGuestId,
      params.bookingSourceId ?? bookingChannel?.booking_source_id ?? null,
      params.corporateAccountId ?? null,
      params.ratePlanId ?? null,
      bookingStatus,
      params.currency || 'EGP',
      params.discountType || 'NONE',
      roundMoney(params.discountValue || 0),
      roundMoney(params.depositExpected || 0),
      taxExempt ? true : false,
      params.notes || '',
      params.halfDayMode || 'NONE',
      params.user.id,
      suite ? suite.id : null,
      suiteMode,
      bookingChannel ? bookingChannel.id : null,
      bookingCollectionMode,
      params.externalReservationCode || '',
      normalizePaymentSchedule(params.paymentSchedule),
      clampReminderInterval(params.reminderIntervalDays),
      params.payLater ? true : false,
      params.payLater && params.payLaterNote ? params.payLaterNote.trim() : '',
      tentativeDeadline ? tentativeDeadline.deadlineAt : null
    );

  const bookingId = Number(bkRes.lastInsertRowid);
  const createdStays: Array<Record<string, unknown>> = [];
  // Direct rate changes by the System Admin at creation (§9 row 2):
  // an explicit override that differs from the frozen base is applied
  // immediately (no approval) but is NEVER silent — one audit row per
  // stay, with the admin's name, both rates and the reason (none at
  // creation — the booking itself is the record).
  const directRateChanges: Array<{
    roomNumber: string;
    baseNightlyRate: number;
    requestedRate: number;
    /** Half-day-only direct change: default vs explicit amount. */
    halfDayOld?: number;
    halfDayNew?: number;
  }> = [];

  // Whole-suite pricing is computed ONCE on the suite total (see
  // calculateWholeSuitePricing): the suite nightly price is exactly
  // whole_rate, tax/service are computed once on that total and then
  // distributed across the child stays — never priced per room.
  const suitePricing =
    suiteMode === 'WHOLE' && suite && params.stays.length > 0
      ? await calculateWholeSuitePricing(
          db,
          params.propertyId,
          suite.id,
          params.stays[0].checkInDate,
          params.stays[0].checkOutDate,
          taxExempt,
          params.fxRate ?? 1
        )
      : null;

  for (const [idx, st] of params.stays.entries()) {
    validateDateRange(st.checkInDate, st.checkOutDate);
    const hdBefore = st.halfDayBefore ?? modeFlags.before;
    const hdAfter = st.halfDayAfter ?? modeFlags.after;
    await checkRoomOverlap(db, params.propertyId, st.roomId, st.checkInDate, st.checkOutDate, undefined, hdBefore, hdAfter);

    const room = await db
      .prepare('SELECT id, room_type_id, room_number, status FROM rooms WHERE id = ?')
      .get(st.roomId) as { id: number; room_type_id: number; room_number: string; status: string };

    // Whole-suite stays take their amounts from the suite-level pricing
    // (server-computed, never from the room type rate or a client override).
    const suitePerRoom =
      suitePricing && suiteMode === 'WHOLE'
        ? suitePricing.perRoom.find((p) => p.roomId === st.roomId)
        : undefined;
    // Channel pricing (design §7.1): a channel stay prices at THAT
    // channel's rate, never silently at the direct rate. The wizard passes
    // the channel rate as nightlyRateOverride; if it did not, resolve it
    // here from channel_room_rates.
    let effectiveOverride = st.nightlyRateOverride;
    const stayChannelId = st.channelId !== undefined ? st.channelId : bookingChannel?.id ?? null;
    if (stayChannelId && effectiveOverride === undefined && !suitePerRoom) {
      const chRate = await getChannelNightlyRate(db, params.propertyId, stayChannelId, room.room_type_id, st.checkInDate);
      if (chRate !== null && chRate > 0) effectiveOverride = chRate;
    }
    const pricing = suitePerRoom
      ? {
          nights: suitePricing!.nights,
          mealPlan: 'RO',
          nightlyRate: suitePerRoom.nightlyRate,
          subtotalRoom: suitePerRoom.subtotalRoom,
          serviceCharge: suitePerRoom.serviceChargeAmount,
          taxAmount: suitePerRoom.taxAmount,
          cityTaxAmount: suitePerRoom.cityTaxAmount,
          totalRoomAmount: suitePerRoom.totalRoomAmount,
          // Whole-suite price is deliberate — never seasonally adjusted.
          seasonal: { applied: false, reason: 'OVERRIDE' as const, nights: [], subtotal: 0, baseSubtotal: 0, adjustmentTotal: 0, appliedRules: [] }
        }
      : await calculateStayPricing(
          db,
          params.propertyId,
          st.roomId,
          st.ratePlanId ?? params.ratePlanId ?? null,
          st.checkInDate,
          st.checkOutDate,
          effectiveOverride,
          taxExempt,
          params.fxRate ?? 1
        );

    // Half-day amount is priced off the nightly rate and stored separately:
    // total_room_amount stays nights-only so existing pricing/journal logic
    // is untouched; the summary adds half_day_amount to the planned total.
    // Explicit amounts (reference edit model) win over the derived
    // default; whole-suite children ignore them — the suite
    // reconciliation below overwrites their half-day from the suite price.
    const hdCount = (hdBefore ? 1 : 0) + (hdAfter ? 1 : 0);
    const stayHalfDayAmount = suitePerRoom
      ? halfDayAmount(pricing.nightlyRate, await getHalfDayPercent(db, params.propertyId), hdCount)
      : resolveExplicitHalfDayAmount({
          nightlyRate: pricing.nightlyRate,
          percent: await getHalfDayPercent(db, params.propertyId),
          before: hdBefore,
          after: hdAfter,
          halfDayAmount: st.halfDayAmount,
          halfDayBeforeAmount: st.halfDayBeforeAmount,
          halfDayAfterAmount: st.halfDayAfterAmount
        });

    // Extra beds (migration 053): settings price × beds × nights, its
    // own line like the half-day. Price 0 in settings = feature off —
    // resolveExtraBed refuses beds then, with a clear Arabic error.
    const extraBed = await resolveExtraBed(db, params.propertyId, {
      beds: normalizeExtraBeds(st.extraBeds),
      nights: pricing.nights,
      fxRate: params.fxRate ?? 1
    });

    const stayNumber = `${bookingNumber.replace('BK', 'ST')}-${idx + 1}`;
    // Per-stay channel money snapshot (design §7.2): gross = channel nights
    // × channel nightly rate (ex-tax room rate); commission at the channel's
    // settings rate, snapshotted so a later settings change never rewrites
    // history. Extension stays are DIRECT (channel null, property-collected).
    const extensionPre = st.extensionOfStayId || (st.extensionOfStayIndex !== undefined && st.extensionOfStayIndex !== null);
    const stayCollectionMode: 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED' = extensionPre ? 'PROPERTY_COLLECTED' : (st.collectionMode
      || (stayChannelId ? bookingCollectionMode : 'PROPERTY_COLLECTED'));
    const extensionOfStayId = st.extensionOfStayId
      ? Number(st.extensionOfStayId)
      : st.extensionOfStayIndex !== undefined && st.extensionOfStayIndex !== null
        ? Number((createdStays[st.extensionOfStayIndex] as { id?: number } | undefined)?.id ?? 0) || null
        : null;
    const isChannelStay = Boolean(stayChannelId) && stayCollectionMode === 'CHANNEL_COLLECTED' && !extensionOfStayId;
    const channelMoney = isChannelStay && bookingChannel
      ? computeChannelMoney(pricing.subtotalRoom + stayHalfDayAmount + extraBed.amount, bookingChannel.commission_rate)
      : { gross: 0, commission: 0, net: 0 };
    // Frozen standard rate (migration 042 / design §7.2): the rate the
    // stay WOULD have had without any explicit override — channel rate
    // for a channel stay, suite split for a whole-suite child, direct
    // standard otherwise. The override itself never becomes the base.
    const baseNightlyRate = suitePerRoom
      ? suitePerRoom.nightlyRate
      : await computeStandardNightlyRate(db, params.propertyId, {
          roomId: st.roomId,
          ratePlanId: st.ratePlanId ?? params.ratePlanId ?? null,
          checkInDate: st.checkInDate,
          checkOutDate: st.checkOutDate,
          taxExempt,
          fxRate: params.fxRate ?? 1,
          channelId: isChannelStay ? stayChannelId : null,
          roomTypeId: room.room_type_id,
          suiteId: suiteMode === 'WHOLE' ? suite?.id ?? null : null,
          suiteMode
        });
    const stayRes = await db
      .prepare(
        `INSERT INTO stays (
          property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan,
          check_in_date, check_out_date, adults, children, nightly_rate, base_nightly_rate, subtotal_room,
          tax_amount, service_charge_amount, city_tax_amount, total_room_amount, half_day_before, half_day_after,
          half_day_amount, extra_beds, extra_bed_price, extra_bed_amount, status, notes, suite_id,
          collection_mode, extension_of_stay_id, channel_gross, channel_commission,
          channel_commission_rate, channel_net_receivable, seasonal_breakdown_json, seasonal_adjustment_amount,
          tax_rate_snapshot, service_rate_snapshot, city_tax_rate_snapshot, half_day_percent_snapshot,
          cancel_free_days_snapshot, cancel_fee_nights_snapshot, no_show_fee_nights_snapshot,
          channel_commission_rate_snapshot
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        params.propertyId,
        bookingId,
        stayNumber,
        st.roomId,
        room.room_type_id,
        suiteMode === 'WHOLE' ? null : (st.ratePlanId ?? params.ratePlanId ?? null),
        pricing.mealPlan,
        st.checkInDate,
        st.checkOutDate,
        normalizeOccupancy(st.adults, st.children).adults,
        normalizeOccupancy(st.adults, st.children).children,
        pricing.nightlyRate,
        baseNightlyRate,
        pricing.subtotalRoom,
        pricing.taxAmount,
        pricing.serviceCharge,
        pricing.cityTaxAmount ?? 0,
        pricing.totalRoomAmount,
        hdBefore ? true : false,
        hdAfter ? true : false,
        stayHalfDayAmount,
        normalizeExtraBeds(st.extraBeds),
        extraBed.price,
        extraBed.amount,
        bookingStatus,
        st.notes || '',
        suite ? suite.id : null,
        stayCollectionMode,
        extensionOfStayId,
        channelMoney.gross,
        channelMoney.commission,
        isChannelStay && bookingChannel ? bookingChannel.commission_rate : 0,
        channelMoney.net,
        seasonalFreezeValues(pricing).breakdownJson,
        seasonalFreezeValues(pricing).adjustmentAmount,
        policySnap.taxRate, policySnap.serviceRate, policySnap.cityTaxRate, policySnap.halfDayPercent,
        policySnap.cancelFreeDays, policySnap.cancelFeeNights, policySnap.noShowFeeNights,
        isChannelStay && bookingChannel ? bookingChannel.commission_rate : null
      );

    const stayId = Number(stayRes.lastInsertRowid);
    // §9 row 2 at creation: a System Admin rate change (or a
    // half-day-only change) is direct but never silent. A half-day-only
    // change records the derived default vs the explicit amount.
    const hasExplicitHdAtCreate =
      st.halfDayAmount !== undefined || st.halfDayBeforeAmount !== undefined || st.halfDayAfterAmount !== undefined;
    const defaultHdAtCreate = halfDayAmount(pricing.nightlyRate, await getHalfDayPercent(db, params.propertyId), hdCount);
    if (
      params.user.roleCode === 'SYSTEM_ADMIN' &&
      !suitePerRoom &&
      ((st.nightlyRateOverride !== undefined && roundMoney(st.nightlyRateOverride) !== roundMoney(baseNightlyRate)) ||
        (hasExplicitHdAtCreate && roundMoney(stayHalfDayAmount) !== roundMoney(defaultHdAtCreate)))
    ) {
      directRateChanges.push({
        roomNumber: room.room_number,
        baseNightlyRate,
        requestedRate: roundMoney(st.nightlyRateOverride ?? baseNightlyRate),
        halfDayOld: hasExplicitHdAtCreate ? defaultHdAtCreate : undefined,
        halfDayNew: hasExplicitHdAtCreate ? stayHalfDayAmount : undefined
      });
    }
    const assignedGuests = st.guestIds && st.guestIds.length > 0 ? st.guestIds : [params.primaryGuestId];
    for (const [gIdx, gid] of assignedGuests.entries()) {
      await db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(
        stayId,
        gid,
        gIdx === 0
      );
    }

    // If room was AVAILABLE and check-in is today, mark RESERVED
    if (room.status === 'AVAILABLE' && st.checkInDate <= formatDateISO()) {
      await db.prepare("UPDATE rooms SET status = 'RESERVED' WHERE id = ?").run(room.id);
    }

    await db.prepare(
      `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, new_data_json, performed_by)
       VALUES (?, ?, ?, 'CREATED', ?, ?, ?)`
    ).run(
      params.propertyId,
      bookingId,
      stayId,
      `Created stay ${stayNumber} in room ${room.room_number} (${st.checkInDate} to ${st.checkOutDate})`,
      JSON.stringify({ roomId: st.roomId, checkInDate: st.checkInDate, checkOutDate: st.checkOutDate, total: pricing.totalRoomAmount }),
      params.user.id
    );

    createdStays.push({
      id: stayId,
      stayNumber,
      roomNumber: room.room_number,
      halfDayBefore: hdBefore,
      halfDayAfter: hdAfter,
      halfDayAmount: stayHalfDayAmount,
      extraBeds: normalizeExtraBeds(st.extraBeds),
      extraBedPrice: extraBed.price,
      extraBedAmount: extraBed.amount,
      status: bookingStatus,
      suiteId: suite ? suite.id : null,
      suiteMode,
      ...pricing
    });
  }

  // Whole-suite half-day: reconcile the per-child amounts so they sum
  // exactly to the suite-level half-day (see suiteHalfDayAmounts).
  // Must run BEFORE the deposit cap below, which reads halfDayAmount.
  if (suiteMode === 'WHOLE' && suitePricing && createdStays.length > 0) {
    const hdBefores = createdStays.map((s) => Boolean(s.halfDayBefore));
    const hdAfters = createdStays.map((s) => Boolean(s.halfDayAfter));
    // Align split rates with the created stays by roomId: perRoom is in
    // suite-children order, stays are in request order — they may differ.
    const splitRates = createdStays.map((_, i) => {
      const per = suitePricing.perRoom.find((p) => p.roomId === params.stays[i].roomId);
      return per ? per.nightlyRate : 0;
    });
    const fixed = suiteHalfDayAmounts(
      suitePricing.suiteRate,
      await getHalfDayPercent(db, params.propertyId),
      hdBefores,
      hdAfters,
      splitRates
    );
    for (const [i, s] of createdStays.entries()) {
      const fixedAmount = roundMoney(fixed[i] || 0);
      if (fixedAmount !== Number(s.halfDayAmount || 0)) {
        await db.prepare('UPDATE stays SET half_day_amount = ? WHERE id = ?').run(fixedAmount, Number(s.id));
        (s as { halfDayAmount?: number }).halfDayAmount = fixedAmount;
      }
    }
  }

  // Deposit cannot exceed the total the guest will actually owe: the
  // planned room + half-day amount MINUS the booking discount. The old
  // cap ignored the discount, so a 50%-discounted 2,000 booking (real
  // total 1,000) accepted a 1,500 deposit and forced a 500 overpayment
  // before check-in. updateBooking already caps against the full
  // (discounted) total — this matches it.
  const totalPlanned = roundMoney(
    createdStays.reduce(
      (sum, s) =>
        sum +
        Number((s as { totalRoomAmount?: number }).totalRoomAmount || 0) +
        Number((s as { halfDayAmount?: number }).halfDayAmount || 0) +
        Number((s as { extraBedAmount?: number }).extraBedAmount || 0),
      0
    )
  );
  const discountType = params.discountType || 'NONE';
  const discountValue = Number(params.discountValue || 0);
  const discountAmount =
    discountType === 'PERCENT'
      ? roundMoney((totalPlanned * Math.max(0, discountValue)) / 100)
      : discountType === 'FIXED'
        ? roundMoney(Math.min(Math.max(0, discountValue), totalPlanned))
        : 0;
  // QA28 roles: a FIXED discount larger than the booking total was
  // stored verbatim (only the amount math capped it) — reject clearly.
  if (discountType === 'FIXED' && roundMoney(discountValue) > totalPlanned + 0.01) {
    throw new ReservationError(
      'DISCOUNT_EXCEEDS_TOTAL',
      `الخصم الثابت (${roundMoney(discountValue)}) أكبر من إجمالي الحجز (${totalPlanned}) — الخصم لا يمكن أن يتجاوز الإجمالي، راجع قيمة الخصم`,
      400
    );
  }
  const depositCap = roundMoney(Math.max(totalPlanned - discountAmount, 0));
  const depositExpected = roundMoney(params.depositExpected || 0);
  if (depositExpected > depositCap + 0.01) {
    throw new ReservationError(
      'DEPOSIT_EXCEEDS_TOTAL',
      `العربون المتوقع (${depositExpected}) لا يمكن أن يتجاوز إجمالي الحجز بعد الخصم (${depositCap}) — راجع العربون أو الخصم`
    );
  }

  await writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'BOOKING_CREATED',
    entityType: 'BOOKING',
    entityId: bookingId,
    entityLabel: bookingNumber,
    messageAr:
      bookingStatus === 'TENTATIVE'
        ? `تم إنشاء الحجز ${bookingNumber} قيد الانتظار بعدد ${createdStays.length} غرفة — الغرف محجوزة ولا يُحتسب إيرادًا مؤكدًا حتى التأكيد — مهلة التأكيد تنتهي ${tentativeDeadline ? formatDeadlineCairo(new Date(parseSqlTs(tentativeDeadline.deadlineAt))) : ''} بتوقيت القاهرة وبعدها يُحرَّر تلقائيًا`
        : `تم إنشاء الحجز ${bookingNumber} بعدد ${createdStays.length} غرفة`,
    after: { bookingNumber, staysCount: createdStays.length, status: bookingStatus, tentativeDeadlineAt: tentativeDeadline?.deadlineAt ?? null }
  });

  // §9 row 2 — direct System Admin rate changes at creation, one row
  // per stay, in the same transaction as the booking itself.
  const bookingCurrency = params.currency || 'EGP';
  for (const ch of directRateChanges) {
    const hdPart =
      ch.halfDayOld !== undefined && ch.halfDayNew !== undefined
        ? ` ونصف اليوم من ${ch.halfDayOld} إلى ${ch.halfDayNew} ${bookingCurrency}`
        : '';
    const ratePart =
      roundMoney(ch.requestedRate) !== roundMoney(ch.baseNightlyRate)
        ? `سعر الليلة للغرفة ${ch.roomNumber} من ${ch.baseNightlyRate} إلى ${ch.requestedRate} ${bookingCurrency}`
        : `نصف اليوم للغرفة ${ch.roomNumber}`;
    await writeArabicAuditLog(db, {
      propertyId: params.propertyId,
      userId: params.user.id,
      username: params.user.username,
      action: 'RATE_CHANGE_BY_SYSTEM_ADMIN',
      entityType: 'BOOKING',
      entityId: bookingId,
      entityLabel: bookingNumber,
      messageAr: `غيّر مدير النظام ${ratePart}${hdPart} بلا اعتماد (تغيير مباشر مسجَّل) — عند إنشاء الحجز ${bookingNumber}`,
      reason: 'إنشاء حجز بسعر مباشر من مدير النظام',
      before: { nightlyRate: ch.baseNightlyRate, halfDayAmount: ch.halfDayOld ?? null, currency: bookingCurrency },
      after: { nightlyRate: ch.requestedRate, halfDayAmount: ch.halfDayNew ?? null, currency: bookingCurrency, directBySystemAdmin: true }
    });
  }

  // Audience widened: the receptionist who works the desk sees new
  // bookings too, not only the front-desk manager.
  await emitNotification(db, {
    propertyId: params.propertyId,
    type: 'NEW_BOOKING',
    audience: { roleCodes: ['FRONT_DESK_MANAGER', 'RECEPTIONIST'] },
    titleAr: bookingStatus === 'TENTATIVE' ? `حجز قيد الانتظار ${bookingNumber}` : `حجز جديد ${bookingNumber}`,
    titleEn: bookingStatus === 'TENTATIVE' ? `Tentative Reservation ${bookingNumber}` : `New Reservation ${bookingNumber}`,
    bodyAr:
      bookingStatus === 'TENTATIVE'
        ? `تم إنشاء حجز قيد الانتظار بعدد ${createdStays.length} غرفة — يحتاج تأكيدًا قبل ${tentativeDeadline ? formatDeadlineCairo(new Date(parseSqlTs(tentativeDeadline.deadlineAt))) : ''} بتوقيت القاهرة وإلا حُرّر تلقائيًا`
        : `تم إنشاء حجز بعدد ${createdStays.length} غرفة`,
    bodyEn: `Created reservation with ${createdStays.length} stay(s)`,
    linkRoute: '/reservations',
    entityType: 'BOOKING',
    entityId: bookingId,
    data: { bookingId, bookingNumber, staysCount: createdStays.length },
    dedupKey: `NEW_BOOKING:${bookingId}`
  });

  // Deposit unpaid at creation: check-in is no longer gated on the
  // deposit (owner decision 2026-12-03), so this is now just a heads-up
  // that money is still owed — the desk collects it, the reminder keeps
  // tracking it, but the door is open. At creation nothing is paid yet,
  // so remaining == expected.
  // A tentative booking's deposit is not confirmed debt yet — no
  // deposit-unpaid nag until it is confirmed.
  if (depositExpected > 0 && bookingStatus === 'CONFIRMED') {
    const earliestCheckIn = params.stays.map((s) => s.checkInDate).sort()[0];
    const todayStr = formatDateISO();
    if (earliestCheckIn <= addDaysISO(todayStr, 1)) {
      const currency = params.currency || 'EGP';
      await emitNotification(db, {
        propertyId: params.propertyId,
        type: 'DEPOSIT_UNPAID',
        audience: { roleCodes: ['RECEPTIONIST', 'FRONT_DESK_MANAGER'] },
        titleAr: `عربون غير مدفوع — ${bookingNumber}`,
        titleEn: `Deposit unpaid — ${bookingNumber}`,
        bodyAr: `الحجز ${bookingNumber} وصوله ${earliestCheckIn} وعربونه ${roundMoney(depositExpected)} ${currency} غير مدفوع — الدخول مسموح، والمبلغ مستحق ويُتابَع في التذكير`,
        bodyEn: `Booking ${bookingNumber} arrives ${earliestCheckIn} with deposit ${roundMoney(depositExpected)} ${currency} unpaid — check-in is allowed; the amount is still due and tracked in the reminder`,
        linkRoute: '/reservations',
        entityType: 'BOOKING',
        entityId: bookingId,
        data: { bookingId, bookingNumber, depositExpected, depositRemaining: depositExpected, currency, checkInDate: earliestCheckIn },
        dedupKey: `DEPOSIT_UNPAID:${bookingId}`
      });
    }
  }

  // Guest WhatsApp (migration 072): a CONFIRMED booking queues its
  // confirmation message for the desk to send manually (wa.me).
  // Tentative bookings queue nothing until conversion. Never throws.
  if (bookingStatus === 'CONFIRMED') {
    await enqueueWhatsAppSafe(db, {
      propertyId: params.propertyId,
      bookingId,
      templateCode: 'BOOKING_CONFIRMATION',
      userId: params.user.id
    });
  }

  broadcastEvent(params.propertyId, 'RESERVATION_CHANGED', { bookingId, bookingNumber });
  return {
    bookingId,
    bookingNumber,
    status: bookingStatus,
    tentativeDeadlineAt: tentativeDeadline?.deadlineAt ?? null,
    stays: createdStays
  };
}

export type StayUpdateInput = {
  propertyId: number;
  stayId: number;
  newRoomId?: number;
  newCheckInDate?: string;
  newCheckOutDate?: string;
  newAdults?: number;
  newChildren?: number;
  newNightlyRateOverride?: number;
  newRatePlanId?: number | null;
  halfDayBefore?: boolean;
  halfDayAfter?: boolean;
  /** Explicit half-day TOTAL for the stay (reference edit model: the
   * half-day is an independent adjustable line, default = half the
   * nightly rate per slot). When set, the derived amount is NOT used.
   * Suite children never receive it (the suite reconciles half-day at
   * suite level); the gate 409s it there first. */
  halfDayAmountOverride?: number;
  /** Per-slot / total explicit half-day amounts (same meaning as on
   * StayInput): resolved against the stay's final nightly rate inside
   * updateStayCore. halfDayAmountOverride wins when both are set. */
  halfDayAmount?: number;
  halfDayBeforeAmount?: number;
  halfDayAfterAmount?: number;
  /** Extra beds (migration 053). Absent = keep the stored count. */
  extraBeds?: number;
  reason?: string;
  user: AuthUser;
  /** Base→booking FX rate resolved by the route (1 = booking in base currency). */
  fxRate?: number;
  /** True when the booking currency changed: the stored nightly rate is in
   * the OLD currency and must not be reused as an override. */
  forceReprice?: boolean;
  /** Explicit tax-exempt toggle on the booking: the ONE deliberate
   *  reprice that adopts today's tax policy (and re-snapshots it). */
  refreshTaxPolicy?: boolean;
};

type StayRow = {
  id: number;
  booking_id: number;
  stay_number: string;
  room_id: number;
  room_number: string;
  room_type_id: number;
  rate_plan_id: number | null;
  check_in_date: string;
  check_out_date: string;
  adults: number;
  children: number;
  nightly_rate: number;
  /** Frozen standard nightly rate (migration 042) — NULL on pre-042 stays. */
  base_nightly_rate?: number | null;
  total_room_amount: number;
  half_day_before: number;
  half_day_after: number;
  half_day_amount: number;
  extra_beds?: number;
  extra_bed_price?: number;
  extra_bed_amount?: number;
  status: string;
  tax_exempt: number;
  /** Booking channel id (joined as booking_channel_id in updateStayCore). */
  booking_channel_id?: number | null;
  collection_mode?: string;
  extension_of_stay_id?: number | null;
  channel_commission_rate?: number;
};

/**
 * Standard nightly rate for a stay (migration 042 / design §4.1): what
 * calculateStayPricing would compute WITHOUT an explicit override —
 * room/type base -> rate plan -> channel rate (channel stay) or
 * whole-suite split (suite child) -> FX into the booking currency.
 * This is the "السعر القياسي" the rate-override gate compares against,
 * and the value frozen into stays.base_nightly_rate at creation.
 */
export async function computeStandardNightlyRate(
  db: Db,
  propertyId: number,
  args: {
    roomId: number;
    ratePlanId?: number | null;
    checkInDate: string;
    checkOutDate: string;
    taxExempt?: boolean;
    fxRate?: number;
    channelId?: number | null;
    roomTypeId?: number | null;
    suiteId?: number | null;
    suiteMode?: string;
    // Shared preloaded pricing inputs for batch callers (QA29 perf):
    // without it every stay re-read tax policy, room, rate plan and
    // seasonal rules (5 statements/stay on board + bookings list).
    ctx?: PricingContext & {
      roomRow?: { base_rate_override: number | null; room_type_id: number; base_rate: number };
      ratePlan?: { meal_plan: string; multiplier: number; fixed_rate: number | null } | null;
    };
  }
): Promise<number> {
  if (args.suiteId && args.suiteMode === 'WHOLE') {
    const sp = await calculateWholeSuitePricing(
      db,
      propertyId,
      args.suiteId,
      args.checkInDate,
      args.checkOutDate,
      args.taxExempt ?? true,
      args.fxRate ?? 1,
      args.ctx
    );
    const per = sp.perRoom.find((p) => p.roomId === args.roomId);
    if (per) return per.nightlyRate;
  }
  if (args.channelId) {
    const roomTypeId =
      args.roomTypeId ??
      (await db.prepare('SELECT room_type_id FROM rooms WHERE id = ?').get(args.roomId) as
        | { room_type_id: number }
        | undefined)?.room_type_id;
    if (roomTypeId) {
      const chRate = await getChannelNightlyRate(db, propertyId, args.channelId, roomTypeId, args.checkInDate);
      if (chRate !== null && chRate > 0) return roundMoney(chRate);
    }
  }
  return (await calculateStayPricing(
    db,
    propertyId,
    args.roomId,
    args.ratePlanId ?? null,
    args.checkInDate,
    args.checkOutDate,
    undefined,
    args.taxExempt ?? true,
    args.fxRate ?? 1,
    args.ctx
  )).nightlyRate;
}

/**
 * Nightly rate ↔ stay total, both directions (reference edit model,
 * old-system screenshot): the API accepts either field and derives the
 * other consistently. Given a target TOTAL_ROOM_AMOUNT (room total
 * incl. tax/service/city tax — the "الإجمالي" the editor shows), the
 * nightly rate is total ÷ (nights × tax multiplier), rounded to the
 * piastre. The multiplier is read off the standard pricing for the same
 * room/dates (tax/service are proportional to the subtotal), so with
 * tax off the derivation is exactly total ÷ nights. The caller must
 * re-price from the returned nightly rate: the stored total is the
 * recomputed one, which can differ from the typed total by rounding
 * slack (a few piastres) — the response always returns the stored
 * figures, never the typed ones.
 */
export async function deriveNightlyFromTotal(
  db: Db,
  propertyId: number,
  args: {
    roomId: number;
    ratePlanId?: number | null;
    checkInDate: string;
    checkOutDate: string;
    taxExempt?: boolean;
    fxRate?: number;
    targetTotalRoomAmount: number;
  }
): Promise<number> {
  const nights = validateDateRange(args.checkInDate, args.checkOutDate);
  if (!(args.targetTotalRoomAmount > 0)) {
    throw new ReservationError('INVALID_TOTAL', 'الإجمالي يجب أن يكون أكبر من صفر', 400);
  }
  const standard = await calculateStayPricing(
    db,
    propertyId,
    args.roomId,
    args.ratePlanId ?? null,
    args.checkInDate,
    args.checkOutDate,
    undefined,
    args.taxExempt ?? true,
    args.fxRate ?? 1
  );
  const standardTotal = roundMoney(standard.totalRoomAmount);
  const standardBase = roundMoney(standard.nightlyRate * nights);
  // Tax multiplier: total ÷ (nightly × nights) at standard pricing
  // (1.0 when tax/service/city tax are all off).
  const multiplier = standardBase > 0 ? standardTotal / standardBase : 1;
  const nightly = roundMoney(args.targetTotalRoomAmount / (nights * multiplier));
  if (!(nightly > 0)) {
    throw new ReservationError('INVALID_TOTAL', 'الإجمالي صغير جدًا — لا ينتج سعر ليلة صالحًا', 400);
  }
  return nightly;
}

/**
 * Channel badge (read-only disclosure, no money-rule change): everything
 * the card / booking detail / room page needs to show where a booking
 * came from — channel code + names, channel nightly vs the direct
 * standard, collection mode, and the settlement state of channel money.
 *
 * - `channel` is NULL when the booking has neither a channel nor a
 *   recorded source (old booking, source unregistered) — the UI shows
 *   «غير محدد» instead of hiding the badge.
 * - Direct bookings (source DIRECT / corporate / …) get code + names
 *   from booking_sources, `isChannel: false`, collection
 *   PROPERTY_COLLECTED (a direct booking is always collected at the
 *   property — the bookings.collection_mode column default
 *   'CHANNEL_COLLECTED' is a legacy trap for seed/direct rows and is
 *   NOT trusted for non-channel bookings) and settlementStatus null.
 * - Channel bookings get code + names + settlementMode from channels.
 * - Settlement state is derived from the frozen channel money vs what
 *   the settlement lines actually received (the same source as
 *   getChannelOutstanding): RECEIVABLE (nothing received yet),
 *   PARTIALLY_RECEIVED, RECEIVED (net fully received). It is a display
 *   derivation — it never marks anything collected: collection still
 *   requires a recorded payout (assertChannelCollected).
 * - `directNightlyRate` is the CURRENT catalogue direct standard in
 *   the booking currency (stored FX rate when foreign currency; null
 *   when no stored rate exists — never guessed). `channelNightlyRate`
 *   is the frozen channel rate (base_nightly_rate, nightly_rate as
 *   fallback for pre-042 stays).
 */
export type ChannelSettlementStatus = 'RECEIVABLE' | 'PARTIALLY_RECEIVED' | 'RECEIVED';

export interface BookingChannelBadge {
  id: number | null;
  code: string | null;
  nameAr: string | null;
  nameEn: string | null;
  sourceCode: string | null;
  sourceNameAr: string | null;
  sourceNameEn: string | null;
  isChannel: boolean;
  collectionMode: 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED';
  settlementMode: 'MONTHLY' | 'PER_RESERVATION' | null;
  settlementStatus: ChannelSettlementStatus | null;
  channelGross: number;
  channelCommission: number;
  channelNetReceivable: number;
  channelReceived: number;
  channelOutstanding: number;
  currency: string;
}

export interface StayChannelBadge {
  channelNightlyRate: number | null;
  directNightlyRate: number | null;
  settlementStatus: ChannelSettlementStatus | null;
  channelReceived: number;
  channelOutstanding: number;
}

export async function getBookingChannelBadge(
  db: Db,
  propertyId: number,
  bookingId: number
): Promise<{ channel: BookingChannelBadge | null; stays: Record<number, StayChannelBadge> }> {
  const empty = { channel: null as BookingChannelBadge | null, stays: {} as Record<number, StayChannelBadge> };
  const booking = await db
    .prepare(
      `SELECT bk.*, c.code AS channel_code, c.name_ar AS channel_name_ar, c.name_en AS channel_name_en,
              c.settlement_mode AS channel_settlement_mode,
              bs.code AS source_code, bs.name_ar AS source_name_ar, bs.name_en AS source_name_en
       FROM bookings bk
       LEFT JOIN channels c ON c.id = bk.channel_id
       LEFT JOIN booking_sources bs ON bs.id = bk.booking_source_id
       WHERE bk.id = ? AND bk.property_id = ?`
    )
    .get(bookingId, propertyId) as
    | {
        id: number;
        channel_id: number | null;
        booking_source_id: number | null;
        collection_mode: string;
        currency: string;
        tax_exempt: number;
        suite_mode: string;
        channel_code: string | null;
        channel_name_ar: string | null;
        channel_name_en: string | null;
        channel_settlement_mode: string | null;
        source_code: string | null;
        source_name_ar: string | null;
        source_name_en: string | null;
      }
    | undefined;
  if (!booking) return empty;

  const stays = await db.prepare('SELECT * FROM stays WHERE booking_id = ? AND property_id = ? ORDER BY id ASC').all(bookingId, propertyId) as Array<{
    id: number;
    room_id: number;
    room_type_id: number;
    rate_plan_id: number | null;
    check_in_date: string;
    check_out_date: string;
    nightly_rate: number;
    base_nightly_rate: number | null;
    half_day_before: number;
    half_day_after: number;
    status: string;
    suite_id: number | null;
    collection_mode: string;
    extension_of_stay_id: number | null;
    channel_gross: number;
    channel_commission: number;
    channel_net_receivable: number;
  }>;
  const stayIds = stays.map((s) => s.id);
  const receivedByStay = new Map<number, number>();
  if (stayIds.length > 0) {
    const placeholders = stayIds.map(() => '?').join(',');
    const rows = await db
      .prepare(
        `SELECT stay_id, COALESCE(SUM(received), 0) AS received FROM channel_settlement_lines
         WHERE property_id = ? AND stay_id IN (${placeholders}) GROUP BY stay_id`
      )
      .all(propertyId, ...stayIds) as Array<{ stay_id: number; received: number }>;
    for (const r of rows) receivedByStay.set(r.stay_id, roundMoney(Number(r.received || 0)));
  }

  const baseCurrency = await getBaseCurrency(db, propertyId);
  const currency = String(booking.currency || baseCurrency).toUpperCase();
  const fxRate = currency === baseCurrency ? 1 : await storedRateOrNull(db, propertyId, baseCurrency, currency);
  const isChannelBooking = booking.channel_id !== null && booking.channel_id !== undefined;

  const stayBadge = async (s: (typeof stays)[number]): Promise<StayChannelBadge> => {
    const isChannelStay = isChannelBooking && s.collection_mode === 'CHANNEL_COLLECTED' && !s.extension_of_stay_id;
    const channelNightlyRate = isChannelStay ? Number(s.base_nightly_rate ?? s.nightly_rate) : null;
    let directNightlyRate: number | null = null;
    if (fxRate !== null) {
      try {
        directNightlyRate = await computeStandardNightlyRate(db, propertyId, {
          roomId: s.room_id,
          ratePlanId: s.rate_plan_id,
          checkInDate: s.check_in_date,
          checkOutDate: s.check_out_date,
          taxExempt: Boolean(booking.tax_exempt),
          fxRate,
          channelId: null,
          roomTypeId: s.room_type_id,
          suiteId: s.suite_id,
          suiteMode: booking.suite_mode
        });
      } catch {
        directNightlyRate = null;
      }
    }
    const net = roundMoney(Number(s.channel_net_receivable || 0));
    const received = roundMoney(receivedByStay.get(s.id) || 0);
    const outstanding = roundMoney(Math.max(0, net - received));
    let settlementStatus: ChannelSettlementStatus | null = null;
    if (isChannelStay && s.status !== 'CANCELLED' && s.status !== 'NO_SHOW' && net > 0) {
      settlementStatus = received <= 0.005 ? 'RECEIVABLE' : received < net - 0.005 ? 'PARTIALLY_RECEIVED' : 'RECEIVED';
    }
    return { channelNightlyRate, directNightlyRate, settlementStatus, channelReceived: received, channelOutstanding: outstanding };
  };

  const badges: Record<number, StayChannelBadge> = {};
  for (const s of stays) badges[s.id] = await stayBadge(s);

  if (!isChannelBooking && (booking.booking_source_id === null || booking.booking_source_id === undefined)) {
    // Old booking, source never recorded: explicit null, never a guess.
    return { channel: null, stays: badges };
  }

  // Channel money aggregates over live (non-cancelled) channel stays.
  let channelGross = 0;
  let channelCommission = 0;
  let channelNetReceivable = 0;
  let channelReceived = 0;
  let channelOutstanding = 0;
  for (const s of stays) {
    if (!isChannelBooking || s.collection_mode !== 'CHANNEL_COLLECTED' || s.extension_of_stay_id || s.status === 'CANCELLED' || s.status === 'NO_SHOW') continue;
    channelGross = roundMoney(channelGross + Number(s.channel_gross || 0));
    channelCommission = roundMoney(channelCommission + Number(s.channel_commission || 0));
    channelNetReceivable = roundMoney(channelNetReceivable + Number(s.channel_net_receivable || 0));
    channelReceived = roundMoney(channelReceived + badges[s.id].channelReceived);
    channelOutstanding = roundMoney(channelOutstanding + badges[s.id].channelOutstanding);
  }
  let settlementStatus: ChannelSettlementStatus | null = null;
  if (isChannelBooking && channelNetReceivable > 0) {
    settlementStatus =
      channelReceived <= 0.005 ? 'RECEIVABLE' : channelReceived < channelNetReceivable - 0.005 ? 'PARTIALLY_RECEIVED' : 'RECEIVED';
  }

  const channel: BookingChannelBadge = {
    id: isChannelBooking ? booking.channel_id : null,
    code: isChannelBooking ? booking.channel_code : booking.source_code,
    nameAr: isChannelBooking ? booking.channel_name_ar : booking.source_name_ar,
    nameEn: isChannelBooking ? booking.channel_name_en : booking.source_name_en,
    sourceCode: booking.source_code,
    sourceNameAr: booking.source_name_ar,
    sourceNameEn: booking.source_name_en,
    isChannel: isChannelBooking,
    collectionMode: isChannelBooking
      ? (booking.collection_mode === 'PROPERTY_COLLECTED' ? 'PROPERTY_COLLECTED' : 'CHANNEL_COLLECTED')
      : 'PROPERTY_COLLECTED',
    settlementMode: isChannelBooking ? ((booking.channel_settlement_mode as 'MONTHLY' | 'PER_RESERVATION' | null) ?? null) : null,
    settlementStatus,
    channelGross,
    channelCommission,
    channelNetReceivable,
    channelReceived,
    channelOutstanding,
    currency
  };
  return { channel, stays: badges };
}

/**
 * Shared stay-update core: availability (effective ranges), repricing,
 * half-day repricing and the ADJUSTMENT folio when a room charge was
 * already posted. Writes no audit/history — callers add their own.
 */
/**
 * Balanced journal entry for a stay-price adjustment (room or half-day),
 * mirroring the check-in entry: Guest AR vs Room Revenue (+ VAT / Service).
 *
 * postJournalEntry rejects negative lines, so a negative diff flips the
 * whole entry (credit Guest AR, debit the revenue lines) instead of
 * posting negative amounts. Each component line goes on the side its own
 * sign dictates, so debits always equal credits. Returns the journal
 * entry id, or null when there is nothing to post.
 */
async function postStayAdjustmentJournal(
  db: Db,
  args: {
    propertyId: number;
    stay: StayRow;
    user: { id: number };
    reference: string;
    description: string;
    /** Signed guest-AR total; must equal the signed sum of components. */
    totalDiff: number;
    /** Signed revenue-side split of the total. */
    components: Array<{ role: 'REV_ROOM' | 'VAT_PAYABLE' | 'SERVICE_PAYABLE' | 'CITY_TAX_PAYABLE'; amount: number }>;
  }
): Promise<number | null> {
  const diff = roundMoney(args.totalDiff);
  if (Math.abs(diff) <= 0.01) return null;
  // QA28 roles: RATE_OVERRIDE after check-in on a discounted booking
  // posted an UNBALANCED journal (off by twice the discount): the AR
  // line follows the folio diff, the revenue split followed stored
  // pricing components, and the two disagreed. The room-revenue line
  // absorbs any component-vs-folio difference so debits always equal
  // credits and GL Guest AR always equals the folio movement.
  const components = args.components.map((c) => ({ ...c, amount: roundMoney(c.amount) }));
  const compSum = roundMoney(components.reduce((s, c) => s + c.amount, 0));
  const plug = roundMoney(diff - compSum);
  if (plug !== 0) {
    const rev = components.find((c) => c.role === 'REV_ROOM');
    if (rev) rev.amount = roundMoney(rev.amount + plug);
    else components.push({ role: 'REV_ROOM', amount: plug });
  }
  const lines: JournalLineInput[] = [];
  const arAccount = await getAccountIdByRole(db, args.propertyId, 'GUEST_AR');
  const roomsCc = await getCostCenterIdByCode(db, args.propertyId, 'CC-ROOMS');
  const guestId = (args.stay as { primary_guest_id?: number }).primary_guest_id ?? null;
  if (diff > 0) {
    lines.push({ accountId: arAccount, debit: diff, credit: 0, description: args.description, partyType: 'GUEST', partyId: guestId });
  } else {
    lines.push({ accountId: arAccount, debit: 0, credit: -diff, description: args.description, partyType: 'GUEST', partyId: guestId });
  }
  for (const comp of components) {
    const amt = roundMoney(comp.amount);
    if (amt === 0) continue;
    const accountId = await getAccountIdByRole(db, args.propertyId, comp.role);
    // QA28 roles root cause: the old side choice assumed the AR line
    // was always the debit side, so a NEGATIVE diff (rate cut after
    // check-in) put revenue on the credit side too — debit 0 vs
    // credit 2x the cut, UNBALANCED_JOURNAL. Signed rule instead:
    // a revenue component is a credit when positive, a debit when
    // negative, whatever the total's sign.
    if (amt < 0) {
      lines.push({ accountId, debit: Math.abs(amt), credit: 0, description: args.description, costCenterId: roomsCc });
    } else {
      lines.push({ accountId, debit: 0, credit: Math.abs(amt), description: args.description, costCenterId: roomsCc });
    }
  }
  if (lines.length < 2) return null;
  const je = await postJournalEntry(db, {
    propertyId: args.propertyId,
    sourceModule: 'FRONT_DESK',
    sourceId: args.stay.id,
    referenceNumber: args.reference,
    description: args.description,
    createdBy: args.user.id,
    lines
  });
  return je.id;
}

/**
 * Open ONE housekeeping task for a room a guest just vacated (check-out
 * or room move), unless the day board already has an open task for it.
 * TURNOVER when a new guest arrives into this room today (highest
 * priority, deadline = arrival time − SLA); otherwise CHECKOUT_CLEAN.
 * Returns the created task type, or null when an open task already
 * covers the room.
 */
async function ensureVacatedRoomHousekeepingTask(
  db: Db,
  propertyId: number,
  roomId: number,
  stayId: number,
  notes: string
): Promise<string | null> {
  const today = formatDateISO();
  const openTask = await db
    .prepare(
      `SELECT id FROM housekeeping_tasks WHERE property_id = ? AND room_id = ?
       AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD') LIMIT 1`
    )
    .get(propertyId, roomId);
  if (openTask) return null;
  const arrival = await db
    .prepare(
      `SELECT s.id FROM stays s WHERE s.property_id = ? AND s.room_id = ? AND s.check_in_date = ? AND s.status = 'CONFIRMED' LIMIT 1`
    )
    .get(propertyId, roomId, today);
  const isTurnover = Boolean(arrival);
  const checkInTime = (await db.prepare('SELECT check_in_time FROM properties WHERE id = ?').get(propertyId) as { check_in_time: string } | undefined)?.check_in_time || '14:00';
  const slaMin = Number(await getSetting(db, propertyId, 'hk_sla_minutes_turnover', '120')) || 120;
  const deadlineTime = await getSetting(db, propertyId, 'hk_default_deadline_time', '14:00') || '14:00';
  let dueAt = `${today} ${deadlineTime}`;
  if (isTurnover) {
    const [h, m] = checkInTime.split(':').map(Number);
    const totalMin = h * 60 + m - slaMin;
    dueAt = `${today} ${String(Math.max(0, Math.floor(totalMin / 60))).padStart(2, '0')}:${String(Math.max(0, totalMin % 60)).padStart(2, '0')}`;
  }
  const checklist = JSON.stringify([
    { id: 'item-1', label_ar: 'تغيير الملاءات', label_en: 'Change bed linen', done: false, done_at: null, done_by: null, required: true },
    { id: 'item-2', label_ar: 'تعقيم الحمام', label_en: 'Sanitise bathroom', done: false, done_at: null, done_by: null, required: true },
    { id: 'item-3', label_ar: 'فحص المفقودات', label_en: 'Check for lost items', done: false, done_at: null, done_by: null, required: true }
  ]);
  const taskType = isTurnover ? 'TURNOVER' : 'CHECKOUT_CLEAN';
  await db.prepare(
    `INSERT INTO housekeeping_tasks (property_id, room_id, stay_id, task_type, status, checklist_json, notes, work_date, priority, due_at)
     VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)`
  ).run(propertyId, roomId, stayId, taskType, checklist, notes, today, isTurnover ? 'HIGH' : 'MEDIUM', dueAt);
  return taskType;
}

async function updateStayCore(db: Db, params: StayUpdateInput) {
  // QA28: serialize against a concurrent check-out / cancel of the
  // same stay (Postgres). Without this, an extend that read
  // CHECKED_IN could commit after checkout and post a folio
  // adjustment onto a departed guest. The final UPDATE also CASes
  // on the status read here, as a backstop.
  if (isPostgres()) {
    await db.prepare('SELECT id FROM stays WHERE id = ? AND property_id = ? FOR UPDATE').get(params.stayId, params.propertyId);
  }
  const stay = await db
    .prepare(
      `SELECT s.*, b.tax_exempt, b.channel_id AS booking_channel_id, r.room_number
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN rooms r ON r.id = s.room_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(params.stayId, params.propertyId) as StayRow | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'الإقامة غير موجودة — حدّث الصفحة وحاول تاني', 404);
  if (stay.status === 'CANCELLED' || stay.status === 'CHECKED_OUT') {
    throw new ReservationError('STAY_CLOSED', `لا يمكن تعديل إقامة منتهية (${stay.status === 'CHECKED_OUT' ? 'تم تسجيل المغادرة' : 'ملغاة'}) — أنشئ حجزًا جديدًا بدل تمديد إقامة مغلقة`, 409);
  }

  const targetRoomId = params.newRoomId ?? stay.room_id;
  const targetIn = params.newCheckInDate ?? stay.check_in_date;
  const targetOut = params.newCheckOutDate ?? stay.check_out_date;
  const targetOcc = normalizeOccupancy(params.newAdults ?? stay.adults, params.newChildren ?? stay.children);
  const targetAdults = targetOcc.adults;
  const targetChildren = targetOcc.children;
  // Capacity guard on every stay edit (room change included): the
  // target room must fit the target occupancy (+1 per extra bed).
  await assertRoomCapacity(
    db,
    params.propertyId,
    params.newRoomId ?? stay.room_id,
    targetAdults,
    targetChildren,
    params.extraBeds !== undefined ? params.extraBeds : ((stay as unknown as { extra_beds?: number }).extra_beds ?? 0)
  );
  const targetRatePlanId = params.newRatePlanId !== undefined ? params.newRatePlanId : stay.rate_plan_id;
  const targetHdBefore = params.halfDayBefore ?? Boolean(stay.half_day_before);
  const targetHdAfter = params.halfDayAfter ?? Boolean(stay.half_day_after);

  validateDateRange(targetIn, targetOut);
  await checkRoomOverlap(db, params.propertyId, targetRoomId, targetIn, targetOut, stay.id, targetHdBefore, targetHdAfter);

  const newRoom = await db
    .prepare('SELECT id, room_type_id, room_number, status, hk_status FROM rooms WHERE id = ?')
    .get(targetRoomId) as { id: number; room_type_id: number; room_number: string; status: string; hk_status: string };

  // Room-move readiness gate (QA 2026-12-23 track A): a guest who is
  // ALREADY in-house may only be moved into a room that could accept a
  // check-in right now. Before this gate a direct stay edit moved the
  // guest into a DIRTY / CLEANING / MAINTENANCE room and silently
  // flipped it to OCCUPIED/CLEAN, bypassing the check-in cleanliness
  // gate. A not-yet-arrived (CONFIRMED) stay may still be reassigned
  // to a room that is dirty today — housekeeping has until arrival.
  if (stay.status === 'CHECKED_IN' && targetRoomId !== stay.room_id) {
    if (newRoom.status === 'MAINTENANCE' || newRoom.status === 'OUT_OF_SERVICE' || newRoom.status === 'OCCUPIED') {
      throw new ReservationError(
        'ROOM_NOT_READY',
        `لا يمكن نقل النزيل إلى غرفة ${newRoom.room_number} — حالتها الحالية ${newRoom.status === 'MAINTENANCE' ? 'صيانة' : newRoom.status === 'OUT_OF_SERVICE' ? 'خارج الخدمة' : 'مشغولة'}`,
        409
      );
    }
    const requireClean = await getSetting(db, params.propertyId, 'hk_require_clean_for_checkin', '1') === '1';
    if (requireClean && (newRoom.hk_status === 'DIRTY' || newRoom.hk_status === 'CLEANING')) {
      throw new ReservationError(
        'ROOM_NOT_CLEAN',
        `لا يمكن نقل النزيل إلى غرفة ${newRoom.room_number} — الغرفة ${newRoom.hk_status === 'DIRTY' ? 'متسخة' : 'قيد التنظيف'}، يجب أن تنهي النظافة عملها أولاً`,
        409
      );
    }
  }

  // Suite membership (StayRow's type omits suite_id, so it is read via a
  // cast) — needed both for pricing and for the half-day reconciliation.
  const staySuiteId = (stay as unknown as { suite_id?: number | null }).suite_id;
  const bookingSuiteMode = staySuiteId
    ? (await db.prepare('SELECT suite_mode FROM bookings WHERE id = ?').get(stay.booking_id) as
        | { suite_mode: string }
        | undefined)?.suite_mode
    : undefined;

  // Pricing in the booking currency (params.fxRate, base→booking).
  // - Unchanged room, no explicit override: keep the stored nightly rate
  //   (existing bookings keep their price; also immune to FX drift).
  // - Changed room: reprice from the new room's base rate, converted.
  // - Currency change (forceReprice): the stored rate is in the OLD
  //   currency, so it must NOT be reused — reprice from base rates, and
  //   for a whole-suite stay from the suite split (never the per-room rate).
  let pricing: Awaited<ReturnType<typeof calculateStayPricing>>;
  if (
    params.forceReprice &&
    staySuiteId &&
    bookingSuiteMode === 'WHOLE' &&
    (params.newRoomId === undefined || params.newRoomId === stay.room_id)
  ) {
    const sp = await calculateWholeSuitePricing(
      db,
      params.propertyId,
      staySuiteId,
      targetIn,
      targetOut,
      Boolean(stay.tax_exempt),
      params.fxRate ?? 1
    );
    const per = sp.perRoom.find((p) => p.roomId === targetRoomId);
    if (!per) throw new ReservationError('SUITE_ROOM_NOT_FOUND', 'الغرفة ليست جزءًا من هذا السويت — اختر غرفة من غرف السويت', 400);
    pricing = {
      nights: sp.nights,
      mealPlan: 'RO',
      nightlyRate: per.nightlyRate,
      subtotalRoom: per.subtotalRoom,
      serviceCharge: per.serviceChargeAmount,
      taxAmount: per.taxAmount,
      cityTaxAmount: per.cityTaxAmount,
      totalRoomAmount: per.totalRoomAmount,
      // Whole-suite price is deliberate — never seasonally adjusted.
      seasonal: { applied: false, reason: 'OVERRIDE', nights: [], subtotal: 0, baseSubtotal: 0, adjustmentTotal: 0, appliedRules: [] }
    };
  } else {
    pricing = await calculateStayPricing(
      db,
      params.propertyId,
      targetRoomId,
      targetRatePlanId,
      targetIn,
      targetOut,
      params.newNightlyRateOverride !== undefined
        ? params.newNightlyRateOverride
        : !params.forceReprice && targetRoomId === stay.room_id
          ? stay.nightly_rate
          : undefined,
      Boolean(stay.tax_exempt),
      params.fxRate ?? 1
    );
  }

  // Seasonal stay resized (extend/shorten/shift, same room & plan, no
  // explicit price): nights that were already sold keep their FROZEN
  // per-night rate from seasonal_breakdown_json — the stored
  // nightly_rate is only their average, and repricing every night at
  // that average over/under-charges (6120/3nt extended one standard
  // night billed 2040x4 instead of 6120+1800). Nights outside the
  // original range are a new sale and price at today's rules. The
  // breakdown trail is rewritten to match the new subtotal exactly.
  let seasonalTrailDirty =
    params.forceReprice === true ||
    targetRoomId !== stay.room_id ||
    targetRatePlanId !== stay.rate_plan_id ||
    params.newNightlyRateOverride !== undefined;
  const frozenJson = (stay as unknown as { seasonal_breakdown_json?: string | null }).seasonal_breakdown_json;
  if (
    !seasonalTrailDirty &&
    frozenJson &&
    (targetIn !== stay.check_in_date || targetOut !== stay.check_out_date)
  ) {
    try {
      const frozen = JSON.parse(frozenJson) as SeasonalPricing;
      const frozenByDate = new Map(frozen.nights.map((n) => [n.date, n]));
      const current = await calculateStayPricing(
        db, params.propertyId, targetRoomId, targetRatePlanId, targetIn, targetOut,
        undefined, Boolean(stay.tax_exempt), params.fxRate ?? 1
      );
      const currentByDate = new Map(current.seasonal.nights.map((n) => [n.date, n]));
      const nightsCount = diffDaysISO(targetIn, targetOut);
      const nights: SeasonalPricing['nights'] = [];
      for (let i = 0; i < nightsCount; i++) {
        const date = addDaysISO(targetIn, i);
        const kept = date >= stay.check_in_date && date < stay.check_out_date ? frozenByDate.get(date) : undefined;
        if (kept) { nights.push(kept); continue; }
        const cur = currentByDate.get(date);
        nights.push(cur ?? {
          date, baseRate: current.nightlyRate, rate: current.nightlyRate, adjustmentAmount: 0,
          ruleId: null, ruleNameAr: null, adjustmentType: null, adjustmentValue: null, clamped: false
        });
      }
      const subtotal = roundMoney(nights.reduce((sum, n) => sum + n.rate, 0));
      const baseSubtotal = roundMoney(nights.reduce((sum, n) => sum + n.baseRate, 0));
      const appliedMap = new Map<number, { id: number; nameAr: string; nights: number }>();
      for (const n of nights) {
        if (n.ruleId === null) continue;
        const seen = appliedMap.get(n.ruleId);
        if (seen) seen.nights += 1;
        else appliedMap.set(n.ruleId, { id: n.ruleId, nameAr: n.ruleNameAr || '', nights: 1 });
      }
      const taxPolicy = await getTaxPolicy(db, params.propertyId);
      const taxExempt = Boolean(stay.tax_exempt);
      const serviceCharge = taxExempt || !taxPolicy.serviceEnabled ? 0 : roundMoney((subtotal * taxPolicy.serviceRate) / 100);
      const taxAmount = taxExempt || !taxPolicy.taxEnabled ? 0 : roundMoney((subtotal * taxPolicy.taxRate) / 100);
      const cityTaxAmount = taxExempt || !taxPolicy.cityTaxEnabled ? 0 : roundMoney((subtotal * taxPolicy.cityTaxRate) / 100);
      pricing = {
        nights: nightsCount,
        mealPlan: pricing.mealPlan,
        nightlyRate: roundMoney(subtotal / nightsCount),
        subtotalRoom: subtotal,
        serviceCharge,
        taxAmount,
        cityTaxAmount,
        totalRoomAmount: roundMoney(subtotal + serviceCharge + taxAmount + cityTaxAmount),
        seasonal: {
          applied: appliedMap.size > 0,
          reason: appliedMap.size > 0 ? 'APPLIED' : 'NO_RULE',
          nights,
          subtotal,
          baseSubtotal,
          adjustmentTotal: roundMoney(subtotal - baseSubtotal),
          appliedRules: [...appliedMap.values()]
        }
      };
      seasonalTrailDirty = true;
    } catch {
      // A corrupt frozen trail must not block the edit; fall back to the
      // average-rate pricing above and leave the trail untouched.
    }
  }
  // Frozen policy (082): whatever path priced the subtotal above
  // (stored rate, room move, seasonal resize, suite, currency change),
  // tax/service/city re-apply the stay's OWN snapshot — a settings
  // change since booking never reprices old nights on a mere edit.
  const currentSnap = await currentPolicySnapshot(db, params.propertyId);
  const policySnap = params.refreshTaxPolicy
    ? currentSnap
    : policySnapshotFromStay(stay as unknown as SnapshotRow, currentSnap);
  pricing = applyPolicySnapshot(pricing, policySnap, Boolean(stay.tax_exempt));
  const hdCount = (targetHdBefore ? 1 : 0) + (targetHdAfter ? 1 : 0);
  // Explicit half-day total (reference edit model / approved rate
  // override): the derived amount is not used. Negative amounts are
  // refused; the suite reconciliation below is skipped for an explicit
  // amount (a suite child never receives one — the gate 409s it).
  // Per-slot / total explicit amounts resolve against the FINAL nightly
  // rate (after any room / rate-plan repricing); an explicit TOTAL via
  // halfDayAmountOverride wins when both are set.
  const hasExplicitHalfDay =
    params.halfDayAmount !== undefined || params.halfDayBeforeAmount !== undefined || params.halfDayAfterAmount !== undefined;
  let newHalfDayAmount =
    params.halfDayAmountOverride !== undefined
      ? roundMoney(params.halfDayAmountOverride)
      : hasExplicitHalfDay
        ? resolveExplicitHalfDayAmount({
            nightlyRate: pricing.nightlyRate,
            percent: policySnap.halfDayPercent,
            before: targetHdBefore,
            after: targetHdAfter,
            halfDayAmount: params.halfDayAmount,
            halfDayBeforeAmount: params.halfDayBeforeAmount,
            halfDayAfterAmount: params.halfDayAfterAmount
          })
        : halfDayAmount(pricing.nightlyRate, policySnap.halfDayPercent, hdCount);
  if (newHalfDayAmount < 0) {
    throw new ReservationError('INVALID_HALF_DAY', 'مبلغ نصف اليوم لا يمكن أن يكون سالبًا', 400);
  }

  // Extra beds (migration 053): count absent = keep stored; price is
  // the stay's snapshot while the count is unchanged (a settings
  // change never rewrites an existing booking), re-read from settings
  // when beds are added/changed or the currency changed.
  const oldExtraBeds = normalizeExtraBeds(stay.extra_beds ?? 0);
  const targetExtraBeds = params.extraBeds !== undefined ? normalizeExtraBeds(params.extraBeds) : oldExtraBeds;
  const extraBed = await resolveExtraBed(db, params.propertyId, {
    beds: targetExtraBeds,
    nights: pricing.nights,
    fxRate: params.fxRate ?? 1,
    snapshotPrice: Number(stay.extra_bed_price || 0),
    keepSnapshot: !params.forceReprice && targetExtraBeds === oldExtraBeds
  });

  // Frozen base rate (migration 042 / design §7.2): the base moves ONLY
  // when the stay is re-priced from a catalogue price — new room, new
  // rate plan, or currency change (forceReprice). A mere override
  // change (request / approval / direct admin change) NEVER touches it:
  // the base stays the standard to compare future changes against.
  // Whole-suite forceReprice: the base is the suite split share itself.
  const isChannelCollectedStay =
    Boolean(stay.booking_channel_id) &&
    (stay as unknown as { collection_mode?: string }).collection_mode === 'CHANNEL_COLLECTED' &&
    !(stay as unknown as { extension_of_stay_id?: number | null }).extension_of_stay_id;
  let newBaseRate: number | null = null;
  if (params.forceReprice || targetRoomId !== stay.room_id || targetRatePlanId !== stay.rate_plan_id) {
    if (
      params.forceReprice &&
      staySuiteId &&
      bookingSuiteMode === 'WHOLE' &&
      (params.newRoomId === undefined || params.newRoomId === stay.room_id)
    ) {
      newBaseRate = pricing.nightlyRate;
    } else {
      newBaseRate = await computeStandardNightlyRate(db, params.propertyId, {
        roomId: targetRoomId,
        ratePlanId: targetRatePlanId,
        checkInDate: targetIn,
        checkOutDate: targetOut,
        taxExempt: Boolean(stay.tax_exempt),
        fxRate: params.fxRate ?? 1,
        channelId: isChannelCollectedStay ? stay.booking_channel_id : null,
        roomTypeId: newRoom.room_type_id,
        suiteId: staySuiteId ?? null,
        suiteMode: bookingSuiteMode
      });
    }
  }

  // Whole-suite half-day: reconcile this stay's amount against its
  // siblings so the booking total equals the suite-level half-day
  // exactly (see suiteHalfDayAmounts). Without this, a split nightly
  // rate with fractional cents drifted the total by a few piasters.
  // Skipped for an explicit half-day override (never sent for a suite
  // child — the gate refuses it — so this is only a backstop).
  if (staySuiteId && params.halfDayAmountOverride === undefined && !hasExplicitHalfDay) {
    if (bookingSuiteMode === 'WHOLE') {
      // Direct read (not getSuiteWithChildren, which throws for an
      // inactive suite): a missing/inactive suite just skips the
      // reconciliation instead of breaking the stay edit.
      const suiteRow = await db
        .prepare('SELECT whole_rate FROM suites WHERE id = ? AND is_active = true')
        .get(staySuiteId) as { whole_rate: number } | undefined;
      if (suiteRow) {
        const siblings = await db
          .prepare(
            `SELECT id, half_day_before, half_day_after, half_day_amount, nightly_rate FROM stays
           WHERE booking_id = ? AND suite_id = ? AND status NOT IN ('CANCELLED','NO_SHOW')`
          )
          .all(stay.booking_id, staySuiteId) as Array<{
          id: number;
          half_day_before: number;
          half_day_after: number;
          half_day_amount: number;
        }>;
        const pct = policySnap.halfDayPercent;
        // Suite-level half-day = ONE slot (before/after) on the whole
        // rate, not one per child (see suiteHalfDayAmounts). Only
        // reconcile when the siblings' flags are uniform — the case the
        // wizard and the sibling propagation produce.
        const flags = siblings.map((sib) => ({
          before: sib.id === stay.id ? targetHdBefore : Boolean(sib.half_day_before),
          after: sib.id === stay.id ? targetHdAfter : Boolean(sib.half_day_after)
        }));
        const uniform = flags.every((f) => f.before === flags[0].before && f.after === flags[0].after);
        if (uniform) {
          const slots = (flags[0].before ? 1 : 0) + (flags[0].after ? 1 : 0);
          // QA27: the frozen split rates sum to the suite rate the
          // guest booked — today's whole_rate must not move the
          // half-day of an existing suite booking. (Currency change
          // reprices the split itself, so the sum stays correct.)
          const suiteRateBooking = roundMoney(
            siblings.reduce((sum, sib) => sum + (sib.id === stay.id ? pricing.nightlyRate : Number((sib as { nightly_rate?: number }).nightly_rate || 0)), 0)
          );
          const expected = roundMoney(halfDayAmount(suiteRateBooking, pct, slots));
          const actual = roundMoney(
            siblings.reduce(
              (s, sib) => s + (sib.id === stay.id ? newHalfDayAmount : Number(sib.half_day_amount || 0)),
              0
            )
          );
          const residual = roundMoney(expected - actual);
          if (residual !== 0) newHalfDayAmount = roundMoney(newHalfDayAmount + residual);
        }
      }
    }
  }

  const stayUpd = await db.prepare(
    `UPDATE stays
     SET room_id = ?, room_type_id = ?, rate_plan_id = ?, check_in_date = ?, check_out_date = ?,
         adults = ?, children = ?, nightly_rate = ?, base_nightly_rate = COALESCE(?, base_nightly_rate),
         subtotal_room = ?, tax_amount = ?,
         service_charge_amount = ?, city_tax_amount = ?, total_room_amount = ?,
         half_day_before = ?, half_day_after = ?, half_day_amount = ?,
         extra_beds = ?, extra_bed_price = ?, extra_bed_amount = ?,
         seasonal_breakdown_json = CASE WHEN ? THEN ? ELSE seasonal_breakdown_json END,
         seasonal_adjustment_amount = CASE WHEN ? THEN ? ELSE seasonal_adjustment_amount END,
         tax_rate_snapshot = ?, service_rate_snapshot = ?, city_tax_rate_snapshot = ?,
         half_day_percent_snapshot = ?, cancel_free_days_snapshot = ?,
         cancel_fee_nights_snapshot = ?, no_show_fee_nights_snapshot = ?,
         updated_at = ?
     WHERE id = ? AND status = ?`
  ).run(
    targetRoomId,
    newRoom.room_type_id,
    targetRatePlanId,
    targetIn,
    targetOut,
    targetAdults,
    targetChildren,
    pricing.nightlyRate,
    newBaseRate,
    pricing.subtotalRoom,
    pricing.taxAmount,
    pricing.serviceCharge,
    pricing.cityTaxAmount ?? 0,
    pricing.totalRoomAmount,
    targetHdBefore ? true : false,
    targetHdAfter ? true : false,
    newHalfDayAmount,
    targetExtraBeds,
    extraBed.price,
    extraBed.amount,
    seasonalTrailDirty,
    seasonalFreezeValues(pricing).breakdownJson,
    seasonalTrailDirty,
    seasonalFreezeValues(pricing).adjustmentAmount,
    policySnap.taxRate, policySnap.serviceRate, policySnap.cityTaxRate,
    policySnap.halfDayPercent, policySnap.cancelFreeDays,
    policySnap.cancelFeeNights, policySnap.noShowFeeNights,
    nowSql(),
    stay.id,
    stay.status
  );
  // CAS backstop (QA28): if check-out/cancel won the race between
  // our read and this write, match 0 rows and abort the whole
  // transaction — never adjust the folio of a closed stay.
  if (stayUpd.changes !== 1) {
    throw new ReservationError('STAY_CHANGED_CONCURRENTLY', 'تغيّرت حالة الإقامة أثناء التعديل (ربما سُجّلت مغادرة أو إلغاء من جهاز آخر) — حدّث الصفحة وتأكد قبل إعادة المحاولة', 409);
  }

  // Channel money (design §8): a channel-collected stay's receivable is
  // from the CHANNEL, so its gross / commission / net follow the new
  // room price — gross = new subtotal + new half-day, commission at the
  // snapshotted rate (never re-read from settings: history is frozen).
  // Property-collected and extension stays carry no channel money.
  if (isChannelCollectedStay) {
    const chSnap = (stay as unknown as { channel_commission_rate_snapshot?: number | null }).channel_commission_rate_snapshot;
    const chRate = chSnap != null
      ? Number(chSnap)
      : (stay as unknown as { channel_commission_rate?: number }).channel_commission_rate &&
          Number((stay as unknown as { channel_commission_rate?: number }).channel_commission_rate) > 0
        ? Number((stay as unknown as { channel_commission_rate?: number }).channel_commission_rate)
        : ((await getChannelById(db, params.propertyId, stay.booking_channel_id!))?.commission_rate ?? 0);
    const money = computeChannelMoney(roundMoney(pricing.subtotalRoom + newHalfDayAmount + extraBed.amount), chRate);
    await db.prepare(
      `UPDATE stays SET channel_gross = ?, channel_commission = ?, channel_commission_rate = ?, channel_net_receivable = ?,
         channel_commission_rate_snapshot = COALESCE(channel_commission_rate_snapshot, ?) WHERE id = ?`
    ).run(money.gross, money.commission, chRate, money.net, chRate, stay.id);
  }

  // If checked in and room changed, swap physical room statuses.
  // The vacated room gets the same treatment as a check-out room —
  // status history, an open housekeeping task and a housekeeping
  // notification (QA 2026-12-23 track A: before this it only flipped
  // to DIRTY, so no cleaning task ever appeared on the HK board).
  if (stay.status === 'CHECKED_IN' && targetRoomId !== stay.room_id) {
    // Vacated room stays held if maintenance has an open OOO ticket on it.
    const vacatedHold = await openOutOfOrderTicket(db, params.propertyId, stay.room_id);
    await db.prepare(
      vacatedHold
        ? "UPDATE rooms SET status = 'MAINTENANCE', hk_status = 'DIRTY' WHERE id = ?"
        : "UPDATE rooms SET status = 'DIRTY', hk_status = 'DIRTY' WHERE id = ?"
    ).run(stay.room_id);
    await db.prepare("UPDATE rooms SET status = 'OCCUPIED', hk_status = 'CLEAN' WHERE id = ?").run(targetRoomId);
    await db.prepare(
      `INSERT INTO room_status_history (property_id, room_id, old_status, new_status, reason, changed_by)
       VALUES (?, ?, 'OCCUPIED', 'DIRTY', ?, ?)`
    ).run(params.propertyId, stay.room_id, `Room move ${stay.stay_number}: ${stay.room_number} -> ${newRoom.room_number}`, params.user.id);
    await db.prepare(
      `INSERT INTO room_status_history (property_id, room_id, old_status, new_status, reason, changed_by)
       VALUES (?, ?, ?, 'OCCUPIED', ?, ?)`
    ).run(params.propertyId, targetRoomId, newRoom.status, `Room move ${stay.stay_number}: ${stay.room_number} -> ${newRoom.room_number}`, params.user.id);
    await ensureVacatedRoomHousekeepingTask(
      db,
      params.propertyId,
      stay.room_id,
      stay.id,
      `مهمة تنظيف تلقائية بعد نقل النزيل من غرفة ${stay.room_number} إلى ${newRoom.room_number} (${stay.stay_number})`
    );
    await emitNotification(db, {
      propertyId: params.propertyId,
      type: 'ROOM_READY_CLEANING',
      audience: { roleCode: 'HOUSEKEEPING_STAFF' },
      titleAr: `غرفة ${stay.room_number} بحاجة للتنظيف`,
      titleEn: `Room ${stay.room_number} Needs Cleaning After Room Move`,
      bodyAr: `نُقل النزيل من غرفة ${stay.room_number} إلى ${newRoom.room_number} — الغرفة المُخلاة بحاجة للتنظيف`,
      bodyEn: `Guest moved from room ${stay.room_number} to ${newRoom.room_number} — the vacated room needs cleaning`,
      linkRoute: '/housekeeping',
      entityType: 'ROOM',
      entityId: stay.room_id,
      data: { roomId: stay.room_id, roomNumber: stay.room_number, stayId: stay.id },
      dedupKey: `ROOM_MOVE_CLEAN:${stay.id}:${stay.room_id}:${Date.now()}`
    });
  }

  // If room folio charge already posted, adjust difference cleanly.
  // "Posted" MUST include earlier ADJUSTMENT rows (same stay, description
  // 'تعديل إقامة …'): the old query counted only charge_type='ROOM', so a
  // SECOND edit computed its diff against the ORIGINAL total and posted
  // the first adjustment again — e.g. 5,200 → 7,800 → 10,400 came out as
  // 13,000. The half-day adjustment rows ('تعديل نصف يوم…') are excluded
  // here by description and counted in the half-day block below.
  // The adjustment also posts a balanced journal entry (like check-in):
  // without it the folio balance moved while GL Guest AR did not.
  const existingRoomCharge = await db
    .prepare(
      `SELECT COALESCE(SUM(total_amount), 0) AS posted FROM folio_charges
       WHERE stay_id = ? AND status = 'POSTED'
       AND (charge_type = 'ROOM' OR (charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل إقامة %'))`
    )
    .get(stay.id) as { posted: number };
  const diff = roundMoney(pricing.totalRoomAmount - existingRoomCharge.posted);
  if (existingRoomCharge.posted > 0 && Math.abs(diff) > 0.01) {
    // (StayRow's type omits the stored pricing columns; read via cast.)
    const stayPricing = stay as unknown as {
      subtotal_room?: number;
      tax_amount?: number;
      service_charge_amount?: number;
      city_tax_amount?: number;
    };
    const subDiff = roundMoney(pricing.subtotalRoom - (stayPricing.subtotal_room || 0));
    const taxDiff = roundMoney(pricing.taxAmount - (stayPricing.tax_amount || 0));
    const svcDiff = roundMoney(pricing.serviceCharge - (stayPricing.service_charge_amount || 0));
    const cityDiff = roundMoney((pricing.cityTaxAmount ?? 0) - (stayPricing.city_tax_amount || 0));
    const adjDesc = `تعديل إقامة ${stay.stay_number} (${newRoom.room_number}: ${targetIn} → ${targetOut})`;
    const jeId = await postStayAdjustmentJournal(db, {
      propertyId: params.propertyId,
      stay,
      user: params.user,
      reference: stay.stay_number,
      description: adjDesc,
      totalDiff: diff,
      components: [
        { role: 'REV_ROOM', amount: subDiff },
        { role: 'VAT_PAYABLE', amount: taxDiff },
        { role: 'SERVICE_PAYABLE', amount: svcDiff },
        { role: 'CITY_TAX_PAYABLE', amount: cityDiff }
      ]
    });
    await db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, 'ADJUSTMENT', 'RESERVATIONS', ?, ?, 1, ?, ?, ?, ?, ?, ?)`
    ).run(
      params.propertyId,
      stay.booking_id,
      stay.id,
      String(stay.id),
      adjDesc,
      diff,
      roundMoney(taxDiff + svcDiff + cityDiff),
      diff,
      await propertyToday(db, params.propertyId),
      jeId,
      params.user.id
    );
  }

  // Same for an already-posted half-day charge (EXTRA 'نصف يوم…'), also
  // counting earlier half-day ADJUSTMENT rows so a second edit does not
  // double-count. Half-day carries no tax and joins the room revenue
  // line in the journal, exactly like check-in does.
  const existingHalfDay = await db
    .prepare(
      `SELECT COALESCE(SUM(total_amount), 0) AS posted FROM folio_charges
       WHERE stay_id = ? AND status = 'POSTED'
       AND ((charge_type = 'EXTRA' AND description LIKE 'نصف يوم%')
         OR (charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل نصف يوم%'))`
    )
    .get(stay.id) as { posted: number };
  const hdDiff = roundMoney(newHalfDayAmount - existingHalfDay.posted);
  if (existingHalfDay.posted > 0 && Math.abs(hdDiff) > 0.01) {
    const hdDesc = `تعديل نصف يوم إقامة ${stay.stay_number}`;
    const hdJeId = await postStayAdjustmentJournal(db, {
      propertyId: params.propertyId,
      stay,
      user: params.user,
      reference: stay.stay_number,
      description: hdDesc,
      totalDiff: hdDiff,
      components: [{ role: 'REV_ROOM', amount: hdDiff }]
    });
    await db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, 'ADJUSTMENT', 'RESERVATIONS', ?, ?, 1, ?, 0, ?, ?, ?, ?)`
    ).run(
      params.propertyId,
      stay.booking_id,
      stay.id,
      String(stay.id),
      hdDesc,
      hdDiff,
      hdDiff,
      await propertyToday(db, params.propertyId),
      hdJeId,
      params.user.id
    );
  }

  // Same for the extra-bed line (migration 053): once the room charge
  // is posted (checked in), an extra-bed change must move the folio +
  // GL by the difference — including ADDING beds after check-in when
  // no extra-bed charge exists yet (gate is the posted ROOM charge,
  // not a posted extra-bed charge). Before check-in nothing is posted
  // and the planned amount in the summary carries it. No tax, room
  // revenue line — half-day treatment.
  const existingExtraBed = await db
    .prepare(
      `SELECT COALESCE(SUM(total_amount), 0) AS posted FROM folio_charges
       WHERE stay_id = ? AND status = 'POSTED'
       AND ((charge_type = 'EXTRA' AND description LIKE 'سرير إضافي%')
         OR (charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل سرير إضافي%'))`
    )
    .get(stay.id) as { posted: number };
  const ebDiff = roundMoney(extraBed.amount - existingExtraBed.posted);
  if (existingRoomCharge.posted > 0 && Math.abs(ebDiff) > 0.01) {
    const ebDesc = `تعديل سرير إضافي إقامة ${stay.stay_number}`;
    const ebJeId = await postStayAdjustmentJournal(db, {
      propertyId: params.propertyId,
      stay,
      user: params.user,
      reference: stay.stay_number,
      description: ebDesc,
      totalDiff: ebDiff,
      components: [{ role: 'REV_ROOM', amount: ebDiff }]
    });
    await db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, 'ADJUSTMENT', 'RESERVATIONS', ?, ?, 1, ?, 0, ?, ?, ?, ?)`
    ).run(
      params.propertyId,
      stay.booking_id,
      stay.id,
      String(stay.id),
      ebDesc,
      ebDiff,
      ebDiff,
      await propertyToday(db, params.propertyId),
      ebJeId,
      params.user.id
    );
  }

  return {
    oldStay: stay,
    newRoom,
    targetRoomId,
    targetIn,
    targetOut,
    targetAdults,
    targetChildren,
    targetRatePlanId,
    targetHdBefore,
    targetHdAfter,
    newHalfDayAmount,
    targetExtraBeds,
    extraBedPrice: extraBed.price,
    extraBedAmount: extraBed.amount,
    pricing
  };
}

/**
 * Approved rate change (design §4.2 step 5 / §5.2 #2): the ONLY executor
 * for an approved RATE_OVERRIDE request. Called from approvalService's
 * executeApprovedOperation, inside decideApprovalRequest's transaction —
 * so a failure here (STAY_CLOSED / STALE_RATE / suite) leaves the
 * request PENDING_APPROVAL with no partial application.
 *
 * - Re-validates fresh at execution time: the stay must still be open
 *   and its stored nightly rate must still equal the `oldNightlyRate`
 *   the request was created against (409 STALE_RATE otherwise).
 * - Applies via updateStayCore (same repricing as a direct edit:
 *   subtotal / tax / service / half-day recomputed, ADJUSTMENT folio row
 *   + balanced journal when a ROOM charge was already posted, channel
 *   gross/commission/net recomputed for channel-collected stays).
 * - base_nightly_rate is NEVER touched (it stays the standard).
 * - Writes the STAY_MODIFIED row (§9 row 6) + stay_history itself —
 *   updateStayCore writes no audit, and the approval service's
 *   RATE_CHANGE_APPROVED row lives on the BOOKING.
 * - Does NOT re-check the deposit cap (§8): the deposit was agreed money.
 */
export async function applyApprovedRateChange(
  db: Db,
  params: {
    propertyId: number;
    stayId: number;
    newRate: number;
    expectedOldRate: number;
    reason: string;
    user: AuthUser;
    approvalRequestNumber?: string;
    /** Approved half-day change (reference edit model): explicit total
     * plus the flags it belongs to; staleness is checked against the
     * stored half-day amount when an expected old value is given. */
    halfDayAmountOverride?: number;
    halfDayBefore?: boolean;
    halfDayAfter?: boolean;
    expectedOldHalfDayAmount?: number;
  }
) {
  const stay = await db
    .prepare(
      `SELECT s.*, b.booking_number, b.currency, b.suite_mode AS booking_suite_mode, r.room_number
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN rooms r ON r.id = s.room_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(params.stayId, params.propertyId) as
    | {
        id: number;
        booking_id: number;
        stay_number: string;
        room_number: string;
        room_id: number;
        check_in_date: string;
        check_out_date: string;
        nightly_rate: number;
        total_room_amount: number;
        half_day_amount: number;
        status: string;
        suite_id: number | null;
        booking_number: string;
        currency: string;
        booking_suite_mode: string;
      }
    | undefined;
  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'الإقامة غير موجودة — حدّث الصفحة وحاول تاني', 404);
  if (stay.status === 'CANCELLED' || stay.status === 'CHECKED_OUT' || stay.status === 'NO_SHOW') {
    throw new ReservationError('STAY_CLOSED', 'لا يمكن تغيير سعر إقامة منتهية أو ملغاة — التصحيح يكون بعكس العملية أو بحجز جديد', 409);
  }
  if (stay.booking_suite_mode === 'WHOLE' && stay.suite_id) {
    throw new ReservationError(
      'SUITE_RATE_CHANGE_NOT_ALLOWED',
      'لا يمكن تغيير سعر غرفة واحدة من حجز سويت كامل — السويت وحدة واحدة وسعره سعر واحد',
      409
    );
  }
  if (roundMoney(stay.nightly_rate) !== roundMoney(params.expectedOldRate)) {
    throw new ReservationError(
      'STALE_RATE',
      `سعر الليلة الحالي (${stay.nightly_rate}) تغيّر منذ إنشاء طلب الاعتماد — اطلب اعتمادًا جديدًا بالسعر الحالي`,
      409
    );
  }
  if (!(params.newRate > 0)) {
    throw new ReservationError('INVALID_RATE', 'السعر المطلوب غير صالح', 400);
  }
  if (params.halfDayAmountOverride !== undefined && !(params.halfDayAmountOverride >= 0)) {
    throw new ReservationError('INVALID_HALF_DAY', 'مبلغ نصف اليوم لا يمكن أن يكون سالبًا', 400);
  }
  if (
    params.expectedOldHalfDayAmount !== undefined &&
    roundMoney(stay.half_day_amount || 0) !== roundMoney(params.expectedOldHalfDayAmount)
  ) {
    throw new ReservationError(
      'STALE_RATE',
      `مبلغ نصف اليوم الحالي (${stay.half_day_amount || 0}) تغيّر منذ إنشاء طلب الاعتماد — اطلب اعتمادًا جديدًا بالمبلغ الحالي`,
      409
    );
  }

  const oldTotal = roundMoney(stay.total_room_amount + (stay.half_day_amount || 0));
  const oldHalfDayAmount = roundMoney(stay.half_day_amount || 0);
  const res = await updateStayCore(db, {
    propertyId: params.propertyId,
    stayId: params.stayId,
    newNightlyRateOverride: params.newRate,
    halfDayAmountOverride: params.halfDayAmountOverride,
    halfDayBefore: params.halfDayBefore,
    halfDayAfter: params.halfDayAfter,
    reason: params.reason,
    user: params.user
  });
  const newTotal = roundMoney(res.pricing.totalRoomAmount + res.newHalfDayAmount);

  const msg = `تم تعديل سعر الليلة من ${stay.nightly_rate} إلى ${res.pricing.nightlyRate} ${stay.currency} (اعتماد ${params.approvalRequestNumber || 'RATE_OVERRIDE'})`;
  await writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'STAY_MODIFIED',
    entityType: 'STAY',
    entityId: stay.id,
    entityLabel: stay.stay_number,
    messageAr: msg,
    reason: params.reason,
    before: { room: stay.room_number, in: stay.check_in_date, out: stay.check_out_date, nightlyRate: stay.nightly_rate, halfDayAmount: oldHalfDayAmount },
    after: { nightlyRate: res.pricing.nightlyRate, halfDayAmount: res.newHalfDayAmount, totalRoomAmount: newTotal }
  });
  await db.prepare(
    `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, old_data_json, new_data_json, performed_by)
     VALUES (?, ?, ?, 'MODIFIED', ?, ?, ?, ?)`
  ).run(
    params.propertyId,
    stay.booking_id,
    stay.id,
    msg,
    JSON.stringify({ roomId: stay.room_id, checkInDate: stay.check_in_date, checkOutDate: stay.check_out_date, total: oldTotal }),
    JSON.stringify({ roomId: stay.room_id, checkInDate: stay.check_in_date, checkOutDate: stay.check_out_date, total: newTotal }),
    params.user.id
  );

  return {
    stayId: stay.id,
    bookingId: stay.booking_id,
    bookingNumber: stay.booking_number,
    roomNumber: stay.room_number,
    oldNightlyRate: stay.nightly_rate,
    newNightlyRate: res.pricing.nightlyRate,
    oldTotalRoomAmount: oldTotal,
    newTotalRoomAmount: newTotal,
    halfDayAmount: res.newHalfDayAmount,
    oldHalfDayAmount,
    currency: stay.currency
  };
}

export async function updateStayDatesOrRoom(
  db: Db,
  params: {
    propertyId: number;
    stayId: number;
    newRoomId?: number;
    newCheckInDate?: string;
    newCheckOutDate?: string;
    newAdults?: number;
    newChildren?: number;
    newNightlyRateOverride?: number;
    newRatePlanId?: number | null;
    halfDayBefore?: boolean;
    halfDayAfter?: boolean;
    reason?: string;
    user: AuthUser;
    fxRate?: number;
    forceReprice?: boolean;
  }
) {
  const result = await updateStayCore(db, params);
  const { oldStay: stay, newRoom, targetRoomId, targetIn, targetOut, pricing } = result;

  await db.prepare(
    `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, old_data_json, new_data_json, performed_by)
     VALUES (?, ?, ?, 'MODIFIED', ?, ?, ?, ?)`
  ).run(
    params.propertyId,
    stay.booking_id,
    stay.id,
    params.reason || `Moved/resized to Room ${newRoom.room_number} (${targetIn} -> ${targetOut})`,
    JSON.stringify({ roomId: stay.room_id, checkInDate: stay.check_in_date, checkOutDate: stay.check_out_date, total: stay.total_room_amount }),
    JSON.stringify({ roomId: targetRoomId, checkInDate: targetIn, checkOutDate: targetOut, total: pricing.totalRoomAmount }),
    params.user.id
  );

  const bookingRow = await db.prepare('SELECT booking_number FROM bookings WHERE id = ?').get(stay.booking_id) as
    | { booking_number: string }
    | undefined;
  const bookingNumber = bookingRow?.booking_number || '';
  const changeParts: string[] = [];
  if (targetRoomId !== stay.room_id) {
    changeParts.push(`تم تغيير الغرفة من ${stay.room_number} إلى ${newRoom.room_number}`);
  }
  if (targetIn !== stay.check_in_date) {
    changeParts.push(`تم تعديل تاريخ الوصول من ${stay.check_in_date} إلى ${targetIn}`);
  }
  if (targetOut !== stay.check_out_date) {
    changeParts.push(`تم تعديل تاريخ المغادرة من ${stay.check_out_date} إلى ${targetOut}`);
  }
  if (pricing.nightlyRate !== stay.nightly_rate) {
    changeParts.push(`تم تعديل سعر الليلة من ${stay.nightly_rate} إلى ${pricing.nightlyRate}`);
  }
  await writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'STAY_MODIFIED',
    entityType: 'STAY',
    entityId: stay.id,
    entityLabel: stay.stay_number,
    messageAr:
      changeParts.length > 0
        ? `${changeParts.join(' — ')} (الحجز ${bookingNumber})`
        : `تم تعديل إقامة ${stay.stay_number} في الحجز ${bookingNumber}`,
    reason: params.reason || '',
    before: { room: stay.room_number, in: stay.check_in_date, out: stay.check_out_date, nightlyRate: stay.nightly_rate },
    after: { room: newRoom.room_number, in: targetIn, out: targetOut, nightlyRate: pricing.nightlyRate }
  });

  broadcastEvent(params.propertyId, 'RESERVATION_CHANGED', { stayId: stay.id, bookingId: stay.booking_id });
  return { stayId: stay.id, roomNumber: newRoom.room_number, checkInDate: targetIn, checkOutDate: targetOut, pricing };
}

/**
 * One stay row as loaded for check-in. The target stay and the
 * whole-suite siblings share the shape.
 */
type CheckInStayRow = {
  id: number;
  booking_id: number;
  booking_number: string;
  currency: string;
  stay_number: string;
  room_id: number;
  room_number: string;
  room_status: string;
  room_hk_status: string;
  primary_guest_id: number;
  check_in_date: string;
  check_out_date: string;
  nightly_rate: number;
  subtotal_room: number;
  tax_amount: number;
  service_charge_amount: number;
  total_room_amount: number;
  half_day_before: number;
  half_day_after: number;
  half_day_amount: number;
  extra_beds?: number;
  extra_bed_price?: number;
  extra_bed_amount?: number;
  status: string;
  suite_id: number | null;
  suite_mode: string;
  // Channel money (migration 028): the booking's channel + this stay's
  // collection mode decide which journal the check-in posts.
  channel_id: number | null;
  collection_mode: string;
  extension_of_stay_id: number | null;
  channel_gross: number;
  channel_commission: number;
  channel_commission_rate: number;
  channel_net_receivable: number;
};

/**
 * Check in ONE stay: stay CHECKED_IN + room OCCUPIED + status history +
 * room-charge posting (balanced journal entry) + stay history + Arabic
 * audit row. Called by checkInStay for the target stay and, for a
 * WHOLE-suite booking, for every CONFIRMED sibling stay as well.
 */
async function checkInOneStay(db: Db, propertyId: number, stay: CheckInStayRow, user: AuthUser): Promise<void> {
  const ciUpd = await db.prepare("UPDATE stays SET status = 'CHECKED_IN', actual_check_in_at = ?, updated_at = ? WHERE id = ? AND status IN ('CONFIRMED','TENTATIVE')").run(nowSql(), nowSql(), stay.id);
  if (ciUpd.changes !== 1) throw new ReservationError('INVALID_CHECKIN', 'تم تسجيل دخول هذه الإقامة بالفعل من جهاز آخر — حدّث الصفحة وتأكد قبل إعادة المحاولة', 409);
  await db.prepare("UPDATE rooms SET status = 'OCCUPIED', hk_status = 'CLEAN' WHERE id = ?").run(stay.room_id);
  await db.prepare(
    `INSERT INTO room_status_history (property_id, room_id, old_status, new_status, reason, changed_by)
     VALUES (?, ?, ?, 'OCCUPIED', ?, ?)`
  ).run(propertyId, stay.room_id, stay.room_status, `Check-in ${stay.stay_number}`, user.id);

  // Post room charge + balanced journal entry if not posted yet
  // Channel money (design §7.5): the receivable for a CHANNEL_COLLECTED
  // stay is from the CHANNEL (1205/1206), never the guest — so no folio
  // ROOM charge is posted for it (the guest owes 0 for the room rate)
  // and the "already posted" check looks at the journal, not the folio.
  const isChannelStay = Boolean(stay.channel_id) && !stay.extension_of_stay_id;
  const isChannelCollected = isChannelStay && stay.collection_mode === 'CHANNEL_COLLECTED';
  const isChannelProperty = isChannelStay && stay.collection_mode === 'PROPERTY_COLLECTED';
  const channelRow = isChannelStay ? await getChannelById(db, propertyId, stay.channel_id!) : undefined;
  const alreadyPosted = isChannelCollected
    ? await db.prepare("SELECT id FROM journal_entries WHERE source_module = 'FRONT_DESK' AND source_id = ? LIMIT 1").get(String(stay.id))
    : await db.prepare("SELECT id FROM folio_charges WHERE stay_id = ? AND charge_type = 'ROOM' AND status = 'POSTED' LIMIT 1").get(stay.id);

  // Half-day amount is posted with the room charge so the guest balance
  // does not drop when the stay leaves CONFIRMED: it is an EXTRA folio
  // charge ('نصف يوم…') and its value joins the room revenue line, so
  // the journal stays balanced. No tax/service charge applies to it.
  const hdAmount = roundMoney(stay.half_day_amount || 0);
  // Extra beds (migration 053) post exactly like the half-day: an
  // EXTRA folio charge ('سرير إضافي…'), value joins the room revenue
  // line, no tax/service. Without this the amount would vanish from
  // the guest balance when the stay leaves CONFIRMED at check-in.
  const ebAmount = roundMoney(stay.extra_bed_amount || 0);
  const roomChargeTotal = roundMoney(stay.total_room_amount + hdAmount + ebAmount);
  if (!alreadyPosted) {
    const nights = diffDaysISO(stay.check_in_date, stay.check_out_date);
    const hdCount = (stay.half_day_before ? 1 : 0) + (stay.half_day_after ? 1 : 0);
    // Channel money snapshot at consumption (design §7.2): gross is the
    // ex-tax room rate; commission at the snapshotted settings rate.
    let channelMoney: { gross: number; commission: number; net: number } | null = null;
    if (isChannelStay && channelRow) {
      const gross = stay.channel_gross > 0 ? stay.channel_gross : roundMoney(stay.subtotal_room + hdAmount + ebAmount);
      const chSnap = (stay as unknown as { channel_commission_rate_snapshot?: number | null }).channel_commission_rate_snapshot;
      const rate = chSnap != null ? Number(chSnap)
        : stay.channel_commission_rate > 0 ? stay.channel_commission_rate : channelRow.commission_rate;
      channelMoney = computeChannelMoney(gross, rate);
      await db.prepare(
        `UPDATE stays SET channel_gross = ?, channel_commission = ?, channel_commission_rate = ?, channel_net_receivable = ?,
           channel_commission_rate_snapshot = COALESCE(channel_commission_rate_snapshot, ?) WHERE id = ?`
      ).run(channelMoney.gross, channelMoney.commission, rate, channelMoney.net, rate, stay.id);
    }
    const receivableRole = isChannelCollected && channelRow
      ? channelRow.code === 'AIRBNB' ? 'CHANNEL_AR_AIRBNB' : 'CHANNEL_AR_BOOKING_COM'
      : 'GUEST_AR';
    const lines: JournalLineInput[] = [
      {
        accountId: await getAccountIdByRole(db, propertyId, receivableRole),
        debit: roundMoney(stay.total_room_amount + hdAmount + ebAmount),
        credit: 0,
        description: isChannelCollected
          ? `إقامة ${stay.stay_number} - غرفة ${stay.room_number} (مستحق من ${channelRow?.name_ar || 'القناة'})`
          : `إقامة ${stay.stay_number} - غرفة ${stay.room_number}`,
        partyType: isChannelCollected ? 'CHANNEL' : 'GUEST',
        partyId: isChannelCollected ? (channelRow?.id ?? null) : stay.primary_guest_id
      },
      {
        accountId: await getAccountIdByRole(db, propertyId, 'REV_ROOM'),
        debit: 0,
        credit: roundMoney(stay.subtotal_room + hdAmount + ebAmount),
        description: `إيراد غرفة ${stay.room_number}`,
        costCenterId: await getCostCenterIdByCode(db, propertyId, 'CC-ROOMS')
      }
    ];
    if (stay.tax_amount > 0) {
      lines.push({
        accountId: await getAccountIdByRole(db, propertyId, 'VAT_PAYABLE'),
        debit: 0,
        credit: stay.tax_amount,
        description: 'ضريبة القيمة المضافة'
      });
    }
    if (stay.service_charge_amount > 0) {
      lines.push({
        accountId: await getAccountIdByRole(db, propertyId, 'SERVICE_PAYABLE'),
        debit: 0,
        credit: stay.service_charge_amount,
        description: 'رسوم الخدمة'
      });
    }
    // City tax (migration 014): credited to its own liability account,
    // like VAT and service — never folded into room revenue.
    const stayCityTax = (stay as { city_tax_amount?: number }).city_tax_amount || 0;
    if (stayCityTax > 0) {
      lines.push({
        accountId: await getAccountIdByRole(db, propertyId, 'CITY_TAX_PAYABLE'),
        debit: 0,
        credit: stayCityTax,
        description: 'ضريبة المدينة'
      });
    }

    const je = await postJournalEntry(db, {
      propertyId,
      sourceModule: 'FRONT_DESK',
      sourceId: stay.id,
      referenceNumber: stay.stay_number,
      description: `تسجيل وصول واستحقاق إقامة غرفة ${stay.room_number} (${stay.booking_number})`,
      createdBy: user.id,
      lines
    });

    // Commission JE (design §7.5) — recognised when the stay is consumed.
    // CHANNEL_COLLECTED: Dr 5205 / Cr channel receivable (net = gross − commission).
    // PROPERTY_COLLECTED: Dr 5205 / Cr 2110 commission payable (a liability —
    // the guest is never charged the commission).
    if (channelMoney && channelMoney.commission > 0 && channelRow) {
      await postJournalEntry(db, {
        propertyId,
        sourceModule: 'FRONT_DESK',
        sourceId: stay.id,
        referenceNumber: `${stay.stay_number}-COMM`,
        description: `عمولة ${channelRow.name_ar} — إقامة غرفة ${stay.room_number} (${stay.booking_number})`,
        createdBy: user.id,
        lines: [
          {
            accountId: await getAccountIdByRole(db, propertyId, 'EXP_CHANNEL_COMMISSION'),
            debit: channelMoney.commission,
            credit: 0,
            description: `عمولة ${channelRow.name_ar} ${channelMoney.commission} على ${channelMoney.gross}`,
            costCenterId: await getCostCenterIdByCode(db, propertyId, 'CC-ROOMS')
          },
          {
            accountId: await getAccountIdByRole(
              db,
              propertyId,
              isChannelCollected
                ? channelRow.code === 'AIRBNB' ? 'CHANNEL_AR_AIRBNB' : 'CHANNEL_AR_BOOKING_COM'
                : 'CHANNEL_COMMISSION_PAYABLE'
            ),
            debit: 0,
            credit: channelMoney.commission,
            description: `عمولة ${channelRow.name_ar} مستحقة`
          }
        ]
      });
    }

    // CHANNEL_COLLECTED: the guest owes 0 for the room rate — no folio
    // ROOM charge (the receivable lives on the channel, §7.4 rule 1).
    // Guest-payable extras (buffet/laundry/tours) still post to the folio
    // through their own flows.
    if (!isChannelCollected) {
    await db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, ?, 'ROOM', 'FRONT_DESK', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      propertyId,
      stay.booking_id,
      stay.id,
      stay.primary_guest_id,
      String(stay.id),
      `إقامة غرفة ${stay.room_number} (${nights} ليلة)`,
      nights,
      stay.nightly_rate,
      roundMoney(stay.tax_amount + stay.service_charge_amount + ((stay as { city_tax_amount?: number }).city_tax_amount || 0)),
      stay.total_room_amount,
      await propertyToday(db, propertyId),
      je.id,
      user.id
    );

    if (hdAmount > 0) {
      const hdLabel =
        stay.half_day_before && stay.half_day_after
          ? 'نصف يوم قبل الوصول وبعد المغادرة'
          : stay.half_day_before
            ? 'نصف يوم قبل الوصول'
            : 'نصف يوم بعد المغادرة';
      await db.prepare(
        `INSERT INTO folio_charges (
          property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
          description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
        ) VALUES (?, ?, ?, ?, 'EXTRA', 'FRONT_DESK', ?, ?, ?, ?, 0, ?, ?, ?, ?)`
      ).run(
        propertyId,
        stay.booking_id,
        stay.id,
        stay.primary_guest_id,
        String(stay.id),
        `${hdLabel} — غرفة ${stay.room_number} (${stay.stay_number})`,
        hdCount,
        roundMoney(hdAmount / hdCount),
        hdAmount,
        await propertyToday(db, propertyId),
        je.id,
        user.id
      );
    }

    if (ebAmount > 0) {
      const beds = normalizeExtraBeds(stay.extra_beds ?? 0);
      await db.prepare(
        `INSERT INTO folio_charges (
          property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
          description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
        ) VALUES (?, ?, ?, ?, 'EXTRA', 'FRONT_DESK', ?, ?, ?, ?, 0, ?, ?, ?, ?)`
      ).run(
        propertyId,
        stay.booking_id,
        stay.id,
        stay.primary_guest_id,
        String(stay.id),
        `سرير إضافي — غرفة ${stay.room_number} (${beds} سرير × ${nights} ليلة) (${stay.stay_number})`,
        beds * nights,
        roundMoney(stay.extra_bed_price || 0),
        ebAmount,
        await propertyToday(db, propertyId),
        je.id,
        user.id
      );
    }
    }
  }

  await db.prepare(
    `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
     VALUES (?, ?, ?, 'CHECKED_IN', ?, ?)`
  ).run(propertyId, stay.booking_id, stay.id, `Checked in Room ${stay.room_number}`, user.id);

  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'STAY_CHECKED_IN',
    entityType: 'STAY',
    entityId: stay.id,
    entityLabel: stay.stay_number,
    messageAr: alreadyPosted
      ? `تم تسجيل دخول النزيل في الحجز ${stay.booking_number} — غرفة ${stay.room_number}`
      : `تم تسجيل دخول النزيل في الحجز ${stay.booking_number} — غرفة ${stay.room_number} — تم ترحيل الإقامة بقيمة ${roomChargeTotal} ${stay.currency}`,
    after: { roomNumber: stay.room_number, status: 'CHECKED_IN', roomChargeTotal }
  });
}

export async function checkInStay(
  db: Db,
  propertyId: number,
  stayId: number,
  user: AuthUser,
  opts?: { forceClean?: boolean; earlyOverrideReason?: string; overrideReason?: string; today?: string }
) {
  const stay = await db
    .prepare(
      `SELECT s.*, r.room_number, r.status AS room_status, r.hk_status AS room_hk_status, b.primary_guest_id, b.booking_number, b.currency, b.suite_id, b.suite_mode, b.channel_id
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(stayId, propertyId) as CheckInStayRow | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'الإقامة غير موجودة — حدّث الصفحة وحاول تاني', 404);
  if (stay.status === 'TENTATIVE') {
    throw new ReservationError(
      'BOOKING_TENTATIVE',
      'هذا الحجز قيد الانتظار — أكّد الحجز أولًا ثم سجّل الدخول',
      409
    );
  }
  if (stay.status !== 'CONFIRMED') {
    throw new ReservationError('INVALID_CHECKIN', 'لا يمكن تسجيل الدخول — الإقامة ليست في حالة «مؤكدة» الآن (ربما سُجّل دخولها أو أُلغيت)، حدّث الصفحة وتأكد', 409);
  }
  // Early check-in guard: arriving on the arrival DATE (even early in
  // the morning) is normal; checking in days BEFORE the arrival date
  // would occupy the room and post the room charge early, so it is
  // blocked in Arabic. A manager may override with a written reason —
  // the override is audit-logged (same pattern as the dirty-room and
  // checkout-balance overrides).
  const todayCairo = opts?.today || cairoTodayISO();
  let earlyOverrideReason = '';
  if (stay.check_in_date > todayCairo) {
    const managerRoles = new Set(['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'FRONT_DESK_MANAGER']);
    const earlyReason = String(opts?.earlyOverrideReason || opts?.overrideReason || '').trim();
    if (!managerRoles.has(user.roleCode)) {
      throw new ReservationError(
        'CHECKIN_BEFORE_ARRIVAL',
        `لا يمكن تسجيل الدخول قبل تاريخ الوصول (${stay.check_in_date}) — اليوم ${todayCairo}. الدخول المبكر في نفس يوم الوصول مسموح، وقبل ذلك يحتاج مديرًا وسببًا مكتوبًا`,
        409
      );
    }
    if (!earlyReason) {
      throw new ReservationError(
        'CHECKIN_EARLY_REASON_REQUIRED',
        `تاريخ الوصول ${stay.check_in_date} لم يأتِ بعد (اليوم ${todayCairo}) — تسجيل الدخول المبكر يحتاج سببًا مكتوبًا من المدير`,
        409
      );
    }
    // Audit is written below, after every other gate passes, so a
    // blocked check-in never leaves a misleading override row.
    earlyOverrideReason = earlyReason;
  }
  if (stay.room_status === 'MAINTENANCE' || stay.room_status === 'OUT_OF_SERVICE' || stay.room_status === 'OCCUPIED') {
    throw new ReservationError('ROOM_NOT_READY', `غرفة ${stay.room_number} غير جاهزة حاليًا — راجع حالة الغرفة قبل تسجيل الدخول`, 409);
  }

  // Cleanliness gate (migration 029, HK-01 — the P0): a guest must never
  // be checked into a DIRTY / CLEANING room. The gate reads hk_status,
  // not rooms.status, so no manual status flip can smuggle a guest in.
  // A manager (housekeeping.operate + reservations.edit) may force it
  // from the error dialog; the override is audit-logged with a reason.
  const requireClean = await getSetting(db, propertyId, 'hk_require_clean_for_checkin', '1') === '1';
  const assertClean = async (roomNumber: string, hkStatus: string | undefined) => {
    if (!requireClean) return;
    if (hkStatus !== 'DIRTY' && hkStatus !== 'CLEANING') return;
    if (opts?.forceClean) {
      const perms = user.permissions || [];
      if (!perms.includes('housekeeping.operate') || !perms.includes('reservations.edit')) {
        throw new ReservationError('CLEAN_OVERRIDE_DENIED', 'تجاوز نظافة الغرفة صلاحية مدير فقط — راجع المدير أو انتظر تجهيز الغرفة', 403);
      }
      await writeArabicAuditLog(db, {
        propertyId,
        userId: user.id,
        username: user.username,
        action: 'CHECKIN_DIRTY_OVERRIDE',
        entityType: 'STAY',
        entityId: stay.id,
        entityLabel: stay.stay_number,
        messageAr: `تم تسجيل دخول قسري في غرفة ${roomNumber} رغم أن حالتها ${hkStatus === 'DIRTY' ? 'متسخة' : 'قيد التنظيف'} — تجاوز مدير`,
        after: { roomNumber, hkStatus }
      });
      return;
    }
    throw new ReservationError(
      'ROOM_NOT_CLEAN',
      `Room ${roomNumber} is ${hkStatus === 'DIRTY' ? 'dirty' : 'being cleaned'} — housekeeping must finish it first`,
      409
    );
  };
  await assertClean(stay.room_number, stay.room_hk_status);

  // Deposit: check-in is NOT gated on the deposit any more (owner decision
  // 2026-12-03: "لا دخول عادي مش شرط انه دافع" — plain check-in, no
  // deposit condition). The deposit stays visible on the booking/room
  // card and the collection reminder keeps tracking the real due; only
  // the door is open. The old deposit_block_checkin setting is now
  // inert (kept in the DB so no migration is needed).
  //
  // (Previously: if getBookingPolicy(db, propertyId).depositBlockCheckin
  // && depositRemaining > 0, check-in threw DEPOSIT_REQUIRED 409.)

  // Whole-suite booking: a WHOLE suite is one unit — checking in one
  // room checks in every CONFIRMED room of the suite together, so the
  // booking lands on CHECKED_IN (not PARTIAL_IN) and every room becomes
  // OCCUPIED. All-or-nothing: every sibling room is validated BEFORE
  // anything is mutated, so a blocked room rejects the whole check-in.
  const suiteSiblings: CheckInStayRow[] =
    stay.suite_mode === 'WHOLE' && stay.suite_id
      ? (await db
          .prepare(
            `SELECT s.*, r.room_number, r.status AS room_status, r.hk_status AS room_hk_status, b.primary_guest_id, b.booking_number, b.currency, b.suite_id, b.suite_mode, b.channel_id
             FROM stays s
             JOIN rooms r ON r.id = s.room_id
             JOIN bookings b ON b.id = s.booking_id
             WHERE s.booking_id = ? AND s.suite_id = ? AND s.id != ? AND s.status IN ('CONFIRMED','TENTATIVE')`
          )
          .all(stay.booking_id, stay.suite_id, stay.id) as CheckInStayRow[])
      : [];
  for (const sib of suiteSiblings) {
    if (sib.room_status === 'MAINTENANCE' || sib.room_status === 'OUT_OF_SERVICE' || sib.room_status === 'OCCUPIED') {
      throw new ReservationError('ROOM_NOT_READY', `غرفة ${sib.room_number} غير جاهزة حاليًا — راجع حالة الغرفة قبل تسجيل الدخول`, 409);
    }
    await assertClean(sib.room_number, sib.room_hk_status);
  }

  if (earlyOverrideReason) {
    await writeArabicAuditLog(db, {
      propertyId,
      userId: user.id,
      username: user.username,
      action: 'CHECKIN_EARLY_OVERRIDE',
      entityType: 'STAY',
      entityId: stay.id,
      entityLabel: stay.stay_number,
      messageAr: `تم تسجيل دخول مبكر بموافقة مدير قبل تاريخ الوصول ${stay.check_in_date} (اليوم ${todayCairo}) — غرفة ${stay.room_number} — السبب: ${earlyOverrideReason}`,
      reason: earlyOverrideReason,
      after: { roomNumber: stay.room_number, checkInDate: stay.check_in_date, today: todayCairo }
    });
  }
  const staysToCheckIn = [stay, ...suiteSiblings];
  for (const s of staysToCheckIn) {
    await checkInOneStay(db, propertyId, s, user);
  }

  // Sync booking status once, after all stays moved.
  await syncBookingStatus(db, stay.booking_id);

  broadcastEvent(propertyId, 'FRONTDESK_CHANGED', { stayId: stay.id, action: 'CHECK_IN', stayIds: staysToCheckIn.map((s) => s.id) });
  return { stayId: stay.id, status: 'CHECKED_IN', roomNumber: stay.room_number, checkedInStayIds: staysToCheckIn.map((s) => s.id) };
}

/**
 * One stay row as loaded for check-out. The target stay and the
 * whole-suite siblings share the shape.
 */
type CheckOutStayRow = {
  id: number;
  booking_id: number;
  booking_number: string;
  stay_number: string;
  room_id: number;
  room_number: string;
  room_status: string;
  status: string;
  suite_id: number | null;
  suite_mode: string;
};

/**
 * Check out ONE stay: stay CHECKED_OUT + room DIRTY + status history +
 * automatic housekeeping task + stay history + Arabic audit row +
 * housekeeping notification. Called by checkOutStay for the target
 * stay and, for a WHOLE-suite booking, for every CHECKED_IN sibling.
 */
async function checkOutOneStay(db: Db, propertyId: number, stay: CheckOutStayRow, user: AuthUser): Promise<void> {
  const coUpd = await db.prepare("UPDATE stays SET status = 'CHECKED_OUT', actual_check_out_at = ?, updated_at = ? WHERE id = ? AND status = 'CHECKED_IN'").run(nowSql(), nowSql(), stay.id);
  if (coUpd.changes !== 1) throw new ReservationError('INVALID_CHECKOUT', 'تم تسجيل مغادرة هذه الإقامة بالفعل من جهاز آخر — حدّث الصفحة وتأكد قبل إعادة المحاولة', 409);
  // An open out-of-order ticket holds the room past the departure:
  // check-out must not reopen (and re-sell) a room maintenance holds.
  const oooHold = await openOutOfOrderTicket(db, propertyId, stay.room_id);
  if (oooHold) {
    await db.prepare("UPDATE rooms SET status = 'MAINTENANCE', hk_status = 'DIRTY' WHERE id = ?").run(stay.room_id);
  } else {
    await db.prepare("UPDATE rooms SET status = 'DIRTY', hk_status = 'DIRTY' WHERE id = ?").run(stay.room_id);
  }
  await db.prepare(
    `INSERT INTO room_status_history (property_id, room_id, old_status, new_status, reason, changed_by)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(propertyId, stay.room_id, stay.room_status, oooHold ? 'MAINTENANCE' : 'DIRTY', `Check-out ${stay.stay_number}`, user.id);

  // Automatically create Housekeeping cleaning task on checkout
  // (shared with the room-move path — one open task per room).
  await ensureVacatedRoomHousekeepingTask(
    db,
    propertyId,
    stay.room_id,
    stay.id,
    `مهمة تنظيف تلقائية بعد مغادرة ${stay.stay_number}`
  );
  await db.prepare(
    `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
     VALUES (?, ?, ?, 'CHECKED_OUT', ?, ?)`
  ).run(propertyId, stay.booking_id, stay.id, `Checked out Room ${stay.room_number}`, user.id);

  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'STAY_CHECKED_OUT',
    entityType: 'STAY',
    entityId: stay.id,
    entityLabel: stay.stay_number,
    messageAr: `تم تسجيل خروج النزيل من الحجز ${stay.booking_number} — غرفة ${stay.room_number} — الغرفة بحاجة للتنظيف`,
    after: { roomNumber: stay.room_number, status: 'CHECKED_OUT' }
  });

  await emitNotification(db, {
    propertyId,
    type: 'ROOM_READY_CLEANING',
    audience: { roleCode: 'HOUSEKEEPING_STAFF' },
    titleAr: `غرفة ${stay.room_number} بحاجة للتنظيف`,
    titleEn: `Room ${stay.room_number} Needs Checkout Cleaning`,
    bodyAr: `تم تسجيل مغادرة ${stay.stay_number}`,
    bodyEn: `Checkout completed for ${stay.stay_number}`,
    linkRoute: '/housekeeping',
    entityType: 'ROOM',
    entityId: stay.room_id,
    data: { roomId: stay.room_id, roomNumber: stay.room_number, stayId: stay.id },
    dedupKey: `ROOM_READY:${stay.id}`
  });
}

export async function checkOutStay(
  db: Db,
  propertyId: number,
  stayId: number,
  user: AuthUser,
  opts?: { forceWithBalance?: boolean; overrideReason?: string }
) {
  // QA28: serialize check-out against a concurrent extend of the
  // same stay (updateStayCore locks the same row), so the balance
  // check below can never pass on a pre-extension folio.
  if (isPostgres()) {
    await db.prepare('SELECT id FROM stays WHERE id = ? AND property_id = ? FOR UPDATE').get(stayId, propertyId);
  }
  const stay = await db
    .prepare(
      `SELECT s.*, r.room_number, r.status AS room_status, b.booking_number, b.suite_id, b.suite_mode
       FROM stays s JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(stayId, propertyId) as CheckOutStayRow | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'الإقامة غير موجودة — حدّث الصفحة وحاول تاني', 404);
  if (stay.status !== 'CHECKED_IN') {
    throw new ReservationError('INVALID_CHECKOUT', 'لا يمكن تسجيل المغادرة — النزيل ليس مقيمًا الآن (ربما سُجّلت مغادرته)، حدّث الصفحة وتأكد', 409);
  }
  // Whole-suite: lock sibling stays too (id order) so a concurrent
  // extend of a sibling cannot slip past the balance check below.
  if (isPostgres() && stay.suite_mode === 'WHOLE' && stay.suite_id) {
    await db.prepare('SELECT id FROM stays WHERE booking_id = ? AND suite_id = ? ORDER BY id FOR UPDATE').all(stay.booking_id, stay.suite_id);
  }

  // P0 (Track 1): a guest must never leave with a REAL balance due.
  // The block is on the GUEST due (guestDue): a payment the receptionist
  // already recorded counts as paid on the guest's account even while it
  // waits for approval, so a pending-covered booking checks out WITHOUT
  // a manager override — the pending warning + manager notification
  // below still fire, so the unconfirmed money stays visible. Only a
  // manager may override a real (uncovered) due, explicitly, with a
  // reason, and the override is audit-logged (same pattern as the
  // dirty-room check-in override). The manager alert below still fires
  // on an override, so the balance stays visible after the guest leaves.
  const checkoutFinPre = await getBookingFinancialSummary(db, stay.booking_id);
  if (checkoutFinPre.guestDue > 0.01) {
    if (!opts?.forceWithBalance) {
      throw new ReservationError(
        'CHECKOUT_BALANCE_DUE',
        `لا يمكن تسجيل مغادرة الحجز ${stay.booking_number} (غرفة ${stay.room_number}) وعليه مستحق ${roundMoney(checkoutFinPre.guestDue)} ${checkoutFinPre.currency} من إجمالي ${roundMoney(checkoutFinPre.totalAmount || 0)} ${checkoutFinPre.currency} — حصّل المبلغ أولاً أو اطلب موافقة مدير`,
        409
      );
    }
    const managerRoles = new Set(['SYSTEM_ADMIN', 'HOTEL_MANAGER', 'FRONT_DESK_MANAGER']);
    if (!managerRoles.has(user.roleCode)) {
      throw new ReservationError(
        'CHECKOUT_OVERRIDE_DENIED',
        'المغادرة مع وجود مبلغ مستحق صلاحية مدير فقط — راجع المدير',
        403
      );
    }
    const overrideReason = (opts.overrideReason || '').trim();
    if (!overrideReason) {
      throw new ReservationError('CHECKOUT_OVERRIDE_REASON_REQUIRED', 'اكتب سبب المغادرة مع وجود مبلغ مستحق — السبب إجباري', 400);
    }
    await writeArabicAuditLog(db, {
      propertyId,
      userId: user.id,
      username: user.username,
      action: 'CHECKOUT_BALANCE_OVERRIDE',
      entityType: 'STAY',
      entityId: stay.id,
      entityLabel: stay.stay_number,
      messageAr: `تجاوز مدير: تم تسجيل مغادرة الحجز ${stay.booking_number} — غرفة ${stay.room_number} — رغم وجود رصيد مستحق ${roundMoney(checkoutFinPre.guestDue)} ${checkoutFinPre.currency} — السبب: ${overrideReason}`,
      reason: overrideReason,
      after: { roomNumber: stay.room_number, balanceDue: checkoutFinPre.guestDue, officialBalanceDue: checkoutFinPre.balanceDue, currency: checkoutFinPre.currency }
    });
  }

  // Whole-suite booking: checking out one room checks out every
  // CHECKED_IN room of the suite together, so the booking lands on
  // CHECKED_OUT (not PARTIAL_OUT). Siblings in another status (e.g. a
  // room checked out earlier, before this fix) are left alone — the
  // sync below still lands the booking on the right status.
  const suiteSiblings: CheckOutStayRow[] =
    stay.suite_mode === 'WHOLE' && stay.suite_id
      ? (await db
          .prepare(
            `SELECT s.*, r.room_number, r.status AS room_status, b.booking_number, b.suite_id, b.suite_mode
             FROM stays s JOIN rooms r ON r.id = s.room_id
             JOIN bookings b ON b.id = s.booking_id
             WHERE s.booking_id = ? AND s.suite_id = ? AND s.id != ? AND s.status = 'CHECKED_IN'`
          )
          .all(stay.booking_id, stay.suite_id, stay.id) as CheckOutStayRow[])
      : [];

  const staysToCheckOut = [stay, ...suiteSiblings];
  for (const s of staysToCheckOut) {
    await checkOutOneStay(db, propertyId, s, user);
  }

  // Sync booking status once, after all stays moved.
  await syncBookingStatus(db, stay.booking_id);

  // Checked out with a REAL balance due (error): the receipt-serial fraud
  // check from the shifts design — the booking still shows due, so the
  // manager/accountant must see it now, not at month-end. Amounts come
  // from getBookingFinancialSummary, the same source as the folio. This
  // fires ONLY on the guest due (guestDue): a booking whose official due
  // is covered by pending payments gets the pending warning below instead.
  const checkoutFin = await getBookingFinancialSummary(db, stay.booking_id);
  let pendingWarning: { amount: number; currency: string; count: number } | undefined;
  if (checkoutFin.guestDue > 0.01) {
    const currency = checkoutFin.currency;
    await emitNotification(db, {
      propertyId,
      type: 'CHECKED_OUT_WITH_BALANCE',
      severity: 'error',
      audience: { roleCodes: ['HOTEL_MANAGER', 'ACCOUNTANT', 'FRONT_DESK_MANAGER'] },
      titleAr: `مغادرة برصيد مستحق — ${stay.booking_number}`,
      titleEn: `Checked out with balance due — ${stay.booking_number}`,
      bodyAr: `تم تسجيل خروج الحجز ${stay.booking_number} (غرفة ${stay.room_number}) وما زال عليه رصيد مستحق ${roundMoney(checkoutFin.guestDue)} ${currency} من إجمالي ${roundMoney(checkoutFin.totalAmount || 0)} ${currency}`,
      bodyEn: `Booking ${stay.booking_number} (room ${stay.room_number}) checked out with balance due ${roundMoney(checkoutFin.guestDue)} ${currency} of total ${roundMoney(checkoutFin.totalAmount || 0)} ${currency}`,
      linkRoute: '/reservations',
      entityType: 'BOOKING',
      entityId: stay.booking_id,
      data: { bookingId: stay.booking_id, bookingNumber: stay.booking_number, roomNumber: stay.room_number, balanceDue: checkoutFin.guestDue, officialBalanceDue: checkoutFin.balanceDue, totalAmount: checkoutFin.totalAmount || 0, currency },
      dedupKey: `CHECKED_OUT_BALANCE:${stay.booking_id}`
    });
  } else if (checkoutFin.balanceDue > 0.01) {
    // Checked out with the official due covered ONLY by pending-approval
    // payments: the guest owed nothing on his account, so no override was
    // needed — but the money is still unconfirmed, so the manager is
    // warned (and the caller gets pendingWarning in the result).
    const currency = checkoutFin.currency;
    const pendingCount = Number(
      (
        await db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM payments WHERE booking_id = ? AND status = 'PENDING_APPROVAL' AND direction = 'INBOUND'`
          )
          .get(stay.booking_id) as { cnt: number }
      ).cnt || 0
    );
    pendingWarning = { amount: roundMoney(checkoutFin.pendingCoveredDue), currency, count: pendingCount };
    await emitNotification(db, {
      propertyId,
      type: 'CHECKED_OUT_WITH_PENDING',
      severity: 'warning',
      audience: { roleCodes: ['HOTEL_MANAGER', 'ACCOUNTANT', 'FRONT_DESK_MANAGER'] },
      titleAr: `مغادرة بمبالغ معلّقة بانتظار التأكيد — ${stay.booking_number}`,
      titleEn: `Checked out with pending amounts awaiting confirmation — ${stay.booking_number}`,
      bodyAr: `تم تسجيل خروج الحجز ${stay.booking_number} (غرفة ${stay.room_number}) وعليه مبلغ معلّق بانتظار التأكيد ${roundMoney(checkoutFin.pendingCoveredDue)} ${currency} — راجع الاعتماد قبل اعتباره محصَّلًا`,
      bodyEn: `Booking ${stay.booking_number} (room ${stay.room_number}) checked out with ${roundMoney(checkoutFin.pendingCoveredDue)} ${currency} pending approval — review the approval before counting it as collected`,
      linkRoute: '/reservations',
      entityType: 'BOOKING',
      entityId: stay.booking_id,
      data: { bookingId: stay.booking_id, bookingNumber: stay.booking_number, roomNumber: stay.room_number, pendingAmount: checkoutFin.pendingCoveredDue, pendingCount, officialBalanceDue: checkoutFin.balanceDue, currency },
      dedupKey: `CHECKED_OUT_PENDING:${stay.booking_id}`
    });
  }

  // Guest WhatsApp (migration 072): thank-you queues only once the
  // WHOLE booking is checked out — a multi-room booking's first room
  // leaving must not thank a guest who is still in house.
  const bookingAfterCheckout = await db
    .prepare('SELECT status FROM bookings WHERE id = ?')
    .get(stay.booking_id) as { status: string } | undefined;
  if (bookingAfterCheckout?.status === 'CHECKED_OUT') {
    await enqueueWhatsAppSafe(db, {
      propertyId,
      bookingId: stay.booking_id,
      templateCode: 'THANK_YOU',
      userId: user.id
    });
  }

  // Guest-review invite (migration 076): auto-created at departure,
  // best-effort — a review failure must never block or roll back a
  // check-out. Only the token HASH is stored and no token rides this
  // response (the check-out route is idempotency-wrapped and persists
  // its response; a token in it would sit in clear text). Reception
  // reveals the live link/QR/WhatsApp share from the reviews page,
  // which rotates the token.
  let reviewInviteStayIds: number[] = [];
  try {
    reviewInviteStayIds = await ensureReviewInvitesAfterCheckout(
      db,
      propertyId,
      staysToCheckOut.map((s) => s.id),
      user
    );
  } catch {
    reviewInviteStayIds = [];
  }

  broadcastEvent(propertyId, 'FRONTDESK_CHANGED', { stayId: stay.id, action: 'CHECK_OUT', stayIds: staysToCheckOut.map((s) => s.id) });
  return { stayId: stay.id, status: 'CHECKED_OUT', roomStatus: 'DIRTY', checkedOutStayIds: staysToCheckOut.map((s) => s.id), reviewInviteStayIds, ...(pendingWarning ? { pendingWarning } : {}) };
}

/**
 * The policy cancellation fee for a stay, from the hotel's Settings
 * (bookingPolicy): free if check-in is more than `cancelFreeDays` away,
 * else `cancelFeeNights` nights' rate. Defaults (1 free day, 1 night)
 * reproduce the old hardcoded rule exactly. Shared by `cancelStay` and
 * by the cancel route's waiver check, so the policy fee the manager
 * approves is exactly the fee the stay would have paid.
 */
async function policyCancellationFee(
  db: Db,
  propertyId: number,
  stay: { check_in_date: string } & SnapshotRow,
  suiteNightlyTotal: number
): Promise<number> {
  // Frozen at booking (082): softening/tightening cancel policy in
  // Settings never changes the fee of a booking already sold.
  const snap = policySnapshotFromStay(stay, await currentPolicySnapshot(db, propertyId));
  const daysUntilCheckIn = diffDaysISO(formatDateISO(), stay.check_in_date);
  return daysUntilCheckIn > snap.cancelFreeDays ? 0 : roundMoney(suiteNightlyTotal * snap.cancelFeeNights);
}

export type PolicyCancellationFee = {
  policyFee: number;
  currency: string;
  bookingId: number;
  bookingNumber: string;
  stayNumber: string;
  roomNumber: string;
  channelId: number | null;
  collectionMode: string;
};

/**
 * The policy fee for a stay WITHOUT cancelling it — the cancel route
 * uses it to detect a waiver (explicit fee below the policy fee) before
 * anything is mutated. Status guards mirror `cancelStay` exactly, so a
 * waiver request for an un-cancellable stay fails the same way a direct
 * cancel would.
 */
export async function getPolicyCancellationFee(db: Db, propertyId: number, stayId: number): Promise<PolicyCancellationFee> {
  const stay = await db
    .prepare(
      `SELECT s.*, r.room_number, b.booking_number, b.currency, b.suite_id, b.suite_mode,
              b.channel_id, b.collection_mode AS booking_collection_mode
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(stayId, propertyId) as
    | {
        id: number;
        booking_id: number;
        booking_number: string;
        currency: string;
        stay_number: string;
        room_number: string;
        check_in_date: string;
        nightly_rate: number;
        status: string;
        suite_id: number | null;
        suite_mode: string;
        channel_id: number | null;
        booking_collection_mode: string;
      }
    | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'الإقامة غير موجودة — حدّث الصفحة وحاول تاني', 404);
  if (isPostgres()) {
    await db.prepare('SELECT id FROM bookings WHERE id = ? AND property_id = ? FOR UPDATE').get(stay.booking_id, propertyId);
  }
  if (stay.status === 'CHECKED_IN' || stay.status === 'CHECKED_OUT') {
    throw new ReservationError('CANNOT_CANCEL', 'لا يمكن إلغاء إقامة بدأت أو انتهت — الإلغاء قبل تسجيل الدخول فقط', 409);
  }
  if (stay.status === 'CANCELLED') {
    throw new ReservationError('ALREADY_CANCELLED', 'الإقامة ملغاة بالفعل — لا حاجة لإلغائها مرة أخرى', 409);
  }

  const suiteSiblings =
    stay.suite_mode === 'WHOLE' && stay.suite_id
      ? (await db
          .prepare(
            `SELECT s.nightly_rate FROM stays s
             WHERE s.booking_id = ? AND s.suite_id = ? AND s.id != ? AND s.status = 'CONFIRMED'`
          )
          .all(stay.booking_id, stay.suite_id, stay.id) as Array<{ nightly_rate: number }>)
      : [];
  const suiteNightlyTotal = roundMoney(
    stay.nightly_rate + suiteSiblings.reduce((sum, s) => sum + (s.nightly_rate || 0), 0)
  );

  return {
    policyFee: await policyCancellationFee(db, propertyId, stay, suiteNightlyTotal),
    currency: stay.currency,
    bookingId: stay.booking_id,
    bookingNumber: stay.booking_number,
    stayNumber: stay.stay_number,
    roomNumber: stay.room_number,
    channelId: stay.channel_id,
    collectionMode: stay.booking_collection_mode
  };
}

export async function cancelStay(
  db: Db,
  propertyId: number,
  stayId: number,
  user: AuthUser,
  reason?: string,
  cancellationFeeOverride?: number,
  commissionTreatment?: 'WAIVED' | 'CHARGED' | 'CHARGED_PARTIAL',
  commissionAmount?: number
) {
  // QA28: serialize cancel against a concurrent collection on the
  // same booking (payment creation locks the booking row) and
  // against extend/check-in of this stay (stay row lock).
  if (isPostgres()) {
    await db.prepare('SELECT id FROM stays WHERE id = ? AND property_id = ? FOR UPDATE').get(stayId, propertyId);
  }
  const stay = await db
    .prepare(
      `SELECT s.*, r.room_number, b.primary_guest_id, b.booking_number, b.currency, b.suite_id, b.suite_mode,
              b.channel_id, b.collection_mode AS booking_collection_mode
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(stayId, propertyId) as
    | {
        id: number;
        booking_id: number;
        booking_number: string;
        currency: string;
        stay_number: string;
        room_id: number;
        room_number: string;
        check_in_date: string;
        check_out_date: string;
        nightly_rate: number;
        primary_guest_id: number;
        status: string;
        suite_id: number | null;
        suite_mode: string;
        channel_id: number | null;
        collection_mode: string;
        extension_of_stay_id: number | null;
        channel_commission_rate: number;
      }
    | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'الإقامة غير موجودة — حدّث الصفحة وحاول تاني', 404);
  if (stay.status === 'CHECKED_IN' || stay.status === 'CHECKED_OUT') {
    throw new ReservationError('CANNOT_CANCEL', 'لا يمكن إلغاء إقامة بدأت أو انتهت — الإلغاء قبل تسجيل الدخول فقط', 409);
  }
  if (stay.status === 'CANCELLED') {
    throw new ReservationError('ALREADY_CANCELLED', 'الإقامة ملغاة بالفعل — لا حاجة لإلغائها مرة أخرى', 409);
  }

  // Channel cancellation commission (design §7.4 rule 4): the treatment is
  // explicit and mandatory for a CHANNEL_COLLECTED stay — never assumed.
  // (A stay can only be cancelled while CONFIRMED, i.e. before check-in,
  // so no channel receivable JE exists yet to reverse; the choice is
  // recorded on the stay and, for CHARGED, the commission on the fee.)
  const isChannelCollected = Boolean(stay.channel_id) && stay.collection_mode === 'CHANNEL_COLLECTED' && !stay.extension_of_stay_id;
  if (isChannelCollected) {
    if (!commissionTreatment || !['WAIVED', 'CHARGED', 'CHARGED_PARTIAL'].includes(commissionTreatment)) {
      throw new ReservationError(
        'COMMISSION_TREATMENT_REQUIRED',
        'إلغاء حجز مدفوع من القناة يحتاج اختيار معاملة العمولة أولاً: معفاة من القناة أو تُحتسب على الرسوم',
        409
      );
    }
    if (commissionTreatment === 'CHARGED_PARTIAL' && parseStrictMoney(commissionAmount) === null) {
      throw new ReservationError('COMMISSION_AMOUNT_REQUIRED', 'اكتب مبلغ العمولة الجزئية أولاً', 400);
    }
  }

  // Whole-suite booking: cancelling one room cancels the whole suite
  // (the suite is one unit). The cancellation fee is one night of the
  // WHOLE suite rate — the split nightly rates summed — charged once.
  const suiteSiblings =
    stay.suite_mode === 'WHOLE' && stay.suite_id
      ? (await db
          .prepare(
            `SELECT s.id, s.stay_number, s.room_id, s.nightly_rate, r.room_number
             FROM stays s JOIN rooms r ON r.id = s.room_id
             WHERE s.booking_id = ? AND s.suite_id = ? AND s.id != ? AND s.status IN ('CONFIRMED','TENTATIVE')`
          )
          .all(stay.booking_id, stay.suite_id, stay.id) as Array<{
          id: number;
          stay_number: string;
          room_id: number;
          nightly_rate: number;
          room_number: string;
        }>)
      : [];
  const suiteNightlyTotal = roundMoney(
    stay.nightly_rate + suiteSiblings.reduce((sum, s) => sum + (s.nightly_rate || 0), 0)
  );

  // Cancellation-fee policy, from the hotel's Settings (bookingPolicy):
  // - An explicit fee in the request always wins, if >= 0.
  // - Otherwise the policy fee (see `policyCancellationFee`).
  // - No-show handling is the same rule applied at check-in date.
  // NOTE: waiving/reducing the fee below the policy fee is NOT decided
  // here — the cancel route intercepts it first and routes it to a
  // manager approval (BOOKING_CANCEL_FEE); an approved waiver arrives
  // back here through the approval executor with the approved fee.
  let cancellationFee = 0;
  if (cancellationFeeOverride !== undefined && cancellationFeeOverride !== null) {
    cancellationFee = assertSaneMoney(cancellationFeeOverride, 'رسوم الإلغاء');
  } else {
    cancellationFee = await policyCancellationFee(db, propertyId, stay, suiteNightlyTotal);
  }

  const cancelUpd = await db.prepare("UPDATE stays SET status = 'CANCELLED', updated_at = ? WHERE id = ? AND status IN ('CONFIRMED','TENTATIVE')").run(nowSql(), stay.id);
  if (cancelUpd.changes !== 1) throw new ReservationError('ALREADY_CANCELLED', 'تم إلغاء هذه الإقامة بالفعل من جهاز آخر — حدّث الصفحة وتأكد', 409);
  await db.prepare("UPDATE rooms SET status = 'AVAILABLE' WHERE id = ? AND status = 'RESERVED'").run(stay.room_id);
  // A cancelled arrival frees its room and cancels its open cleaning
  // task (no points — a cancelled task awards nothing).
  await db.prepare(
    `UPDATE housekeeping_tasks SET status = 'CANCELLED'
     WHERE property_id = ? AND stay_id = ? AND status IN ('PENDING','IN_PROGRESS','SUBMITTED','NEEDS_RECLEAN','ON_HOLD')`
  ).run(propertyId, stay.id);
  if (isChannelCollected && commissionTreatment) {
    const cancelCommission = commissionTreatment === 'CHARGED_PARTIAL'
      ? (parseStrictMoney(commissionAmount) as number)
      : commissionTreatment === 'CHARGED'
        ? roundMoney((cancellationFee * (((stay as unknown as { channel_commission_rate_snapshot?: number | null }).channel_commission_rate_snapshot) != null
            ? Number((stay as unknown as { channel_commission_rate_snapshot?: number }).channel_commission_rate_snapshot)
            : stay.channel_commission_rate > 0 ? stay.channel_commission_rate : ((await getChannelById(db, propertyId, stay.channel_id!))?.commission_rate ?? 0))) / 100)
        : 0;
    await db.prepare("UPDATE stays SET channel_cancel_treatment = ?, channel_cancel_amount = ? WHERE id = ?").run(
      commissionTreatment, cancelCommission, stay.id
    );
  }

  // Post the cancellation fee as a folio charge + balanced journal entry,
  // so it shows in the guest balance instead of disappearing.
  if (cancellationFee > 0) {
    const je = await postJournalEntry(db, {
      propertyId,
      sourceModule: 'FRONT_DESK',
      sourceId: stay.id,
      referenceNumber: stay.stay_number,
      description: `رسوم إلغاء إقامة غرفة ${stay.room_number} (${stay.booking_number})`,
      createdBy: user.id,
      lines: [
        {
          accountId: await getAccountIdByRole(db, propertyId, 'GUEST_AR'),
          debit: cancellationFee,
          credit: 0,
          description: `رسوم إلغاء ${stay.stay_number}`,
          partyType: 'GUEST',
          partyId: stay.primary_guest_id
        },
        {
          accountId: await getAccountIdByRole(db, propertyId, 'REV_OTHER'),
          debit: 0,
          credit: cancellationFee,
          description: 'رسوم إلغاء حجز',
          costCenterId: await getCostCenterIdByCode(db, propertyId, 'CC-ROOMS')
        }
      ]
    });

    await db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, ?, 'CANCELLATION_FEE', 'FRONT_DESK', ?, ?, 1, ?, 0, ?, ?, ?, ?)`
    ).run(
      propertyId,
      stay.booking_id,
      stay.id,
      stay.primary_guest_id,
      String(stay.id),
      `رسوم إلغاء إقامة غرفة ${stay.room_number}`,
      cancellationFee,
      cancellationFee,
      await propertyToday(db, propertyId),
      je.id,
      user.id
    );
  }

  await db.prepare(
    `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
     VALUES (?, ?, ?, 'CANCELLED', ?, ?)`
  ).run(
    propertyId,
    stay.booking_id,
    stay.id,
    `${reason || 'Cancelled'}${cancellationFee > 0 ? ` — cancellation fee ${cancellationFee}` : ' — no cancellation fee'}`,
    user.id
  );

  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'STAY_CANCELLED',
    entityType: 'STAY',
    entityId: stay.id,
    entityLabel: stay.stay_number,
    messageAr:
      cancellationFee > 0
        ? `تم إلغاء الحجز ${stay.booking_number} مع رسوم إلغاء ${cancellationFee} ${stay.currency} — غرفة ${stay.room_number}${reason ? ` — السبب: ${reason}` : ''}`
        : `تم إلغاء الحجز ${stay.booking_number} بدون رسوم إلغاء — غرفة ${stay.room_number}${reason ? ` — السبب: ${reason}` : ''}`,
    reason: reason || 'Cancelled',
    after: { cancellationFee, roomNumber: stay.room_number }
  });

  // Whole-suite booking: the sibling rooms are cancelled together, with
  // no additional fee (the fee above already covers the whole suite).
  for (const sib of suiteSiblings) {
    // CAS (QA28): a sibling checked in concurrently must not be
    // overwritten to CANCELLED — abort the whole suite cancel.
    const sibUpd = await db.prepare("UPDATE stays SET status = 'CANCELLED', updated_at = ? WHERE id = ? AND status IN ('CONFIRMED','TENTATIVE')").run(nowSql(), sib.id);
    if (sibUpd.changes !== 1) throw new ReservationError('STAY_CHANGED_CONCURRENTLY', 'تغيّرت حالة إحدى غرف السويت أثناء الإلغاء (ربما سُجّل دخولها من جهاز آخر) — حدّث الصفحة وتأكد قبل إعادة المحاولة', 409);
    await db.prepare("UPDATE rooms SET status = 'AVAILABLE' WHERE id = ? AND status = 'RESERVED'").run(sib.room_id);
    await db.prepare(
      `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
       VALUES (?, ?, ?, 'CANCELLED', ?, ?)`
    ).run(
      propertyId,
      stay.booking_id,
      sib.id,
      `تم إلغاء غرفة ${sib.room_number} مع إلغاء السويت الكامل — بدون رسوم إضافية`,
      user.id
    );
    await writeArabicAuditLog(db, {
      propertyId,
      userId: user.id,
      username: user.username,
      action: 'STAY_CANCELLED',
      entityType: 'STAY',
      entityId: sib.id,
      entityLabel: sib.stay_number,
      messageAr: `تم إلغاء غرفة ${sib.room_number} مع إلغاء السويت الكامل`,
      reason: reason || 'Cancelled',
      after: { cancellationFee: 0, roomNumber: sib.room_number }
    });
  }

  // Sync AFTER the siblings are cancelled: syncing before the loop saw
  // [CANCELLED, CONFIRMED, CONFIRMED] and left the booking CONFIRMED.
  await syncBookingStatus(db, stay.booking_id);

  broadcastEvent(propertyId, 'RESERVATION_CHANGED', { stayId: stay.id, status: 'CANCELLED', cancellationFee });
  return { stayId: stay.id, status: 'CANCELLED', cancellationFee };
}

/**
 * Mark a stay as no-show (migration 014 — the `no_show_fee_nights`
 * setting was dead until now: editable in Settings, never read by any
 * code, and no mark-no-show action existed at all).
 *
 * Only a CONFIRMED stay can be marked (the guest simply never arrived).
 * The fee is `no_show_fee_nights` × the nightly rate — default 1 night —
 * charged once as a folio charge with a balanced journal entry, exactly
 * like a cancellation fee (same charge type, so the financial summary
 * counts it as a fee, not as room revenue). The stay leaves the planned
 * room total (the summary excludes NO_SHOW stays), the room is freed,
 * and an Arabic audit row is written. A whole-suite booking marks all
 * siblings NO_SHOW together, fee charged once on the whole-suite rate.
 * An explicit fee in the call always wins, like the cancellation path.
 */
export async function markStayNoShow(
  db: Db,
  propertyId: number,
  stayId: number,
  user: AuthUser,
  reason?: string,
  feeOverride?: number | null
) {
  const stay = await db
    .prepare(
      `SELECT s.*, r.room_number, b.primary_guest_id, b.booking_number, b.currency, b.suite_id, b.suite_mode
       FROM stays s
       JOIN rooms r ON r.id = s.room_id
       JOIN bookings b ON b.id = s.booking_id
       WHERE s.id = ? AND s.property_id = ?`
    )
    .get(stayId, propertyId) as
    | {
        id: number;
        booking_id: number;
        booking_number: string;
        currency: string;
        stay_number: string;
        room_id: number;
        room_number: string;
        check_in_date: string;
        check_out_date: string;
        nightly_rate: number;
        primary_guest_id: number;
        status: string;
        suite_id: number | null;
        suite_mode: string;
      }
    | undefined;

  if (!stay) throw new ReservationError('STAY_NOT_FOUND', 'الإقامة غير موجودة — حدّث الصفحة وحاول تاني', 404);
  if (stay.status === 'NO_SHOW') {
    throw new ReservationError('ALREADY_NO_SHOW', 'الإقامة مسجلة «لم يحضر» بالفعل', 409);
  }
  // TENTATIVE no-shows exactly like CONFIRMED (same fee policy).
  if (stay.status !== 'CONFIRMED' && stay.status !== 'TENTATIVE') {
    throw new ReservationError('CANNOT_NO_SHOW', 'لا يمكن تسجيل «لم يحضر» — الإقامة ليست مؤكدة الآن، حدّث الصفحة وتأكد', 409);
  }

  const suiteSiblings =
    stay.suite_mode === 'WHOLE' && stay.suite_id
      ? (await db
          .prepare(
            `SELECT s.id, s.stay_number, s.room_id, s.nightly_rate, r.room_number
             FROM stays s JOIN rooms r ON r.id = s.room_id
             WHERE s.booking_id = ? AND s.suite_id = ? AND s.id != ? AND s.status = 'CONFIRMED'`
          )
          .all(stay.booking_id, stay.suite_id, stay.id) as Array<{
          id: number;
          stay_number: string;
          room_id: number;
          nightly_rate: number;
          room_number: string;
        }>)
      : [];
  const suiteNightlyTotal = roundMoney(
    stay.nightly_rate + suiteSiblings.reduce((sum, s) => sum + (s.nightly_rate || 0), 0)
  );

  let noShowFee = 0;
  if (feeOverride !== undefined && feeOverride !== null) {
    noShowFee = assertSaneMoney(feeOverride, 'رسوم عدم الحضور');
  } else {
    const snap = policySnapshotFromStay(stay as unknown as SnapshotRow, await currentPolicySnapshot(db, propertyId));
    noShowFee = roundMoney(suiteNightlyTotal * snap.noShowFeeNights);
  }

  const nsUpd = await db.prepare("UPDATE stays SET status = 'NO_SHOW', updated_at = ? WHERE id = ? AND status IN ('CONFIRMED','TENTATIVE')").run(nowSql(), stay.id);
  if (nsUpd.changes !== 1) throw new ReservationError('ALREADY_NO_SHOW', 'سُجّلت هذه الإقامة «لم يحضر» بالفعل من جهاز آخر — حدّث الصفحة وتأكد', 409);
  await db.prepare("UPDATE rooms SET status = 'AVAILABLE' WHERE id = ? AND status = 'RESERVED'").run(stay.room_id);

  if (noShowFee > 0) {
    const je = await postJournalEntry(db, {
      propertyId,
      sourceModule: 'FRONT_DESK',
      sourceId: stay.id,
      referenceNumber: stay.stay_number,
      description: `رسوم عدم حضور إقامة غرفة ${stay.room_number} (${stay.booking_number})`,
      createdBy: user.id,
      lines: [
        {
          accountId: await getAccountIdByRole(db, propertyId, 'GUEST_AR'),
          debit: noShowFee,
          credit: 0,
          description: `رسوم عدم حضور ${stay.stay_number}`,
          partyType: 'GUEST',
          partyId: stay.primary_guest_id
        },
        {
          accountId: await getAccountIdByRole(db, propertyId, 'REV_OTHER'),
          debit: 0,
          credit: noShowFee,
          description: 'رسوم عدم حضور حجز',
          costCenterId: await getCostCenterIdByCode(db, propertyId, 'CC-ROOMS')
        }
      ]
    });

    await db.prepare(
      `INSERT INTO folio_charges (
        property_id, booking_id, stay_id, guest_id, charge_type, source_module, source_id,
        description, quantity, unit_price, tax_amount, total_amount, charge_date, journal_entry_id, created_by
      ) VALUES (?, ?, ?, ?, 'CANCELLATION_FEE', 'FRONT_DESK', ?, ?, 1, ?, 0, ?, ?, ?, ?)`
    ).run(
      propertyId,
      stay.booking_id,
      stay.id,
      stay.primary_guest_id,
      String(stay.id),
      `رسوم عدم حضور إقامة غرفة ${stay.room_number}`,
      noShowFee,
      noShowFee,
      await propertyToday(db, propertyId),
      je.id,
      user.id
    );
  }

  await db.prepare(
    `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
     VALUES (?, ?, ?, 'NO_SHOW', ?, ?)`
  ).run(
    propertyId,
    stay.booking_id,
    stay.id,
    `${reason || 'No-show'}${noShowFee > 0 ? ` — no-show fee ${noShowFee}` : ' — no no-show fee'}`,
    user.id
  );

  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'STAY_NO_SHOW',
    entityType: 'STAY',
    entityId: stay.id,
    entityLabel: stay.stay_number,
    messageAr:
      noShowFee > 0
        ? `تم تسجيل عدم حضور النزيل في الحجز ${stay.booking_number} مع رسوم عدم حضور ${noShowFee} ${stay.currency} — غرفة ${stay.room_number}${reason ? ` — السبب: ${reason}` : ''}`
        : `تم تسجيل عدم حضور النزيل في الحجز ${stay.booking_number} بدون رسوم — غرفة ${stay.room_number}${reason ? ` — السبب: ${reason}` : ''}`,
    reason: reason || 'No-show',
    after: { noShowFee, roomNumber: stay.room_number }
  });

  for (const sib of suiteSiblings) {
    await db.prepare("UPDATE stays SET status = 'NO_SHOW', updated_at = ? WHERE id = ?").run(nowSql(), sib.id);
    await db.prepare("UPDATE rooms SET status = 'AVAILABLE' WHERE id = ? AND status = 'RESERVED'").run(sib.room_id);
    await writeArabicAuditLog(db, {
      propertyId,
      userId: user.id,
      username: user.username,
      action: 'STAY_NO_SHOW',
      entityType: 'STAY',
      entityId: sib.id,
      entityLabel: sib.stay_number,
      messageAr: `تم تسجيل عدم حضور غرفة ${sib.room_number} مع عدم حضور السويت الكامل`,
      reason: reason || 'No-show',
      after: { noShowFee: 0, roomNumber: sib.room_number }
    });
  }

  // Sync AFTER the siblings are marked: syncing before the loop saw
  // [NO_SHOW, CONFIRMED, CONFIRMED] and left the booking CONFIRMED.
  await syncBookingStatus(db, stay.booking_id);

  broadcastEvent(propertyId, 'RESERVATION_CHANGED', { stayId: stay.id, status: 'NO_SHOW', noShowFee });
  return { stayId: stay.id, status: 'NO_SHOW', noShowFee };
}

// NO_SHOW: a booking whose stays are all NO_SHOW (or NO_SHOW/CANCELLED
// mixed, nothing else) is itself NO_SHOW. It used to fall through to
// the CONFIRMED default — that is why all-no-show bookings such as
// BK-2026-0009 stayed CONFIRMED.
export async function syncBookingStatus(db: Db, bookingId: number): Promise<void> {
  const stays = await db.prepare('SELECT status FROM stays WHERE booking_id = ?').all(bookingId) as { status: string }[];
  if (stays.length === 0) return;

  const statuses = stays.map((s) => s.status);
  let nextStatus = 'CONFIRMED';
  if (statuses.every((s) => s === 'CANCELLED')) nextStatus = 'CANCELLED';
  else if (statuses.every((s) => s === 'NO_SHOW' || s === 'CANCELLED')) nextStatus = 'NO_SHOW';
  else if (statuses.every((s) => s === 'CHECKED_OUT' || s === 'CANCELLED')) nextStatus = 'CHECKED_OUT';
  else if (statuses.every((s) => s === 'CHECKED_IN')) nextStatus = 'CHECKED_IN';
  else if (statuses.some((s) => s === 'CHECKED_OUT') && statuses.some((s) => s === 'CHECKED_IN')) nextStatus = 'PARTIAL_OUT';
  else if (statuses.some((s) => s === 'CHECKED_IN')) nextStatus = 'PARTIAL_IN';
  // All tentative (or tentative + cancelled): the booking itself is
  // قيد الانتظار. A mix with CONFIRMED falls through to CONFIRMED —
  // part of the booking is confirmed (see BookingStatusInput note).
  else if (
    statuses.some((s) => s === 'TENTATIVE') &&
    statuses.every((s) => s === 'TENTATIVE' || s === 'CANCELLED')
  )
    nextStatus = 'TENTATIVE';

  await db.prepare("UPDATE bookings SET status = ?, updated_at = ? WHERE id = ?").run(nextStatus, nowSql(), bookingId);
}

/**
 * One-tap convert between TENTATIVE («قيد الانتظار») and CONFIRMED for
 * a whole booking (migration 053). Permission is enforced by the
 * route (reservations.edit — same as booking edit); every conversion
 * is audited in Arabic + stay_history, never silent.
 *
 * - TENTATIVE -> CONFIRMED: every tentative stay confirms. Refused
 *   when nothing is tentative (already confirmed / closed).
 * - CONFIRMED -> TENTATIVE: only while nothing has happened yet —
 *   every live stay still CONFIRMED, no payment recorded (approved or
 *   pending: money handed over means it is a real booking), and no
 *   posted folio charge. Anything else is refused with a clear
 *   Arabic reason instead of quietly un-confirming a live booking.
 */
export async function convertBookingStatus(
  db: Db,
  params: { propertyId: number; bookingId: number; status: BookingStatusInput | string; user: AuthUser }
) {
  const target = normalizeBookingStatusInput(params.status);
  const booking = await db
    .prepare('SELECT id, booking_number, status, tentative_deadline_at FROM bookings WHERE id = ? AND property_id = ?')
    .get(params.bookingId, params.propertyId) as
    | { id: number; booking_number: string; status: string; tentative_deadline_at: string | null }
    | undefined;
  if (!booking) throw new ReservationError('BOOKING_NOT_FOUND', 'الحجز غير موجود', 404);
  const stays = await db
    .prepare('SELECT id, stay_number, status, check_in_date FROM stays WHERE booking_id = ? ORDER BY id ASC')
    .all(params.bookingId) as Array<{ id: number; stay_number: string; status: string; check_in_date: string }>;
  if (stays.length === 0) throw new ReservationError('STAYS_REQUIRED', 'الحجز بلا إقامات', 409);

  let changed: Array<{ id: number; stay_number: string }> = [];
  if (target === 'CONFIRMED') {
    changed = stays.filter((st) => st.status === 'TENTATIVE');
    if (changed.length === 0) {
      throw new ReservationError(
        'NOT_TENTATIVE',
        'هذا الحجز ليس قيد الانتظار — لا توجد إقامة بانتظار التأكيد',
        409
      );
    }
    for (const st of changed) {
      await db.prepare("UPDATE stays SET status = 'CONFIRMED', updated_at = ? WHERE id = ?").run(nowSql(), st.id);
    }
  } else {
    const live = stays.filter((st) => st.status !== 'CANCELLED');
    if (live.length === 0 || live.some((st) => st.status !== 'CONFIRMED')) {
      throw new ReservationError(
        'CANNOT_MAKE_TENTATIVE',
        'لا يمكن إعادة الحجز إلى قيد الانتظار — توجد إقامة بدأت أو انتهت أو أُلغيت بالفعل',
        409
      );
    }
    const payments = await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM payments
         WHERE booking_id = ? AND status IN ('APPROVED','PENDING_APPROVAL') AND direction = 'INBOUND'`
      )
      .get(params.bookingId) as { cnt: number };
    if (payments.cnt > 0) {
      throw new ReservationError(
        'CANNOT_MAKE_TENTATIVE',
        'لا يمكن إعادة الحجز إلى قيد الانتظار — تم تسجيل دفعات عليه بالفعل',
        409
      );
    }
    const charges = await db
      .prepare("SELECT COUNT(*) AS cnt FROM folio_charges WHERE booking_id = ? AND status = 'POSTED'")
      .get(params.bookingId) as { cnt: number };
    if (charges.cnt > 0) {
      throw new ReservationError(
        'CANNOT_MAKE_TENTATIVE',
        'لا يمكن إعادة الحجز إلى قيد الانتظار — توجد رسوم مرحّلة على الفاتورة',
        409
      );
    }
    changed = live;
    for (const st of changed) {
      await db.prepare("UPDATE stays SET status = 'TENTATIVE', updated_at = ? WHERE id = ?").run(nowSql(), st.id);
    }
  }

  // Deadline (migration 054): confirming clears it — a confirmed
  // booking can never auto-expire; going back to tentative sets a
  // FRESH deadline from settings, capped at arrival-day 18:00 Cairo.
  let tentativeDeadlineAt: string | null = null;
  if (target === 'CONFIRMED') {
    await db
      .prepare('UPDATE bookings SET tentative_deadline_at = NULL, tentative_warned_at = NULL WHERE id = ?')
      .run(params.bookingId);
  } else {
    const arrival = changed
      .map((st) => stays.find((x) => x.id === st.id)?.check_in_date || '')
      .filter(Boolean)
      .sort()[0];
    const resolved = await resolveTentativeDeadline(db, params.propertyId, arrival);
    tentativeDeadlineAt = resolved.deadlineAt;
    await db
      .prepare('UPDATE bookings SET tentative_deadline_at = ?, tentative_warned_at = NULL WHERE id = ?')
      .run(tentativeDeadlineAt, params.bookingId);
  }

  await syncBookingStatus(db, params.bookingId);
  const after = await db.prepare('SELECT status FROM bookings WHERE id = ?').get(params.bookingId) as { status: string };
  for (const st of changed) {
    await db.prepare(
      `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, performed_by)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      params.propertyId,
      params.bookingId,
      st.id,
      target === 'CONFIRMED' ? 'CONFIRMED' : 'TENTATIVE',
      target === 'CONFIRMED'
        ? `تم تأكيد الحجز ${booking.booking_number} (كان قيد الانتظار)`
        : `أُعيد الحجز ${booking.booking_number} إلى قيد الانتظار`,
      params.user.id
    );
  }
  await writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: target === 'CONFIRMED' ? 'BOOKING_CONFIRMED' : 'BOOKING_TENTATIVE',
    entityType: 'BOOKING',
    entityId: params.bookingId,
    entityLabel: booking.booking_number,
    messageAr:
      target === 'CONFIRMED'
        ? `أكّد ${params.user.username} الحجز ${booking.booking_number} — كان قيد الانتظار وأصبح مؤكدًا (${changed.length} غرفة) — أُلغيت مهلة التأكيد`
        : `أعاد ${params.user.username} الحجز ${booking.booking_number} إلى قيد الانتظار (${changed.length} غرفة) — لم تكن عليه دفعات ولا رسوم مرحّلة — مهلة تأكيد جديدة تنتهي ${tentativeDeadlineAt ? formatDeadlineCairo(new Date(parseSqlTs(tentativeDeadlineAt))) : ''} بتوقيت القاهرة`,
    before: { status: booking.status, tentativeDeadlineAt: booking.tentative_deadline_at },
    after: { status: after.status, staysChanged: changed.length, tentativeDeadlineAt }
  });
  // Guest WhatsApp (migration 072): confirmation message queues when
  // a tentative booking becomes confirmed (dedup makes repeats safe).
  if (after.status === 'CONFIRMED' && booking.status !== 'CONFIRMED') {
    await enqueueWhatsAppSafe(db, {
      propertyId: params.propertyId,
      bookingId: params.bookingId,
      templateCode: 'BOOKING_CONFIRMATION',
      userId: params.user.id
    });
  }
  broadcastEvent(params.propertyId, 'RESERVATION_CHANGED', { bookingId: params.bookingId, bookingNumber: booking.booking_number, status: after.status });
  return { bookingId: params.bookingId, bookingNumber: booking.booking_number, status: after.status, staysChanged: changed.length, tentativeDeadlineAt };
}

// ===== GROUP OPERATIONS (Track 1 P1) =====
// A group used to be six separate everythings. These functions treat the
// group as one unit: one folio (the sum of its bookings' financial
// summaries, converted to base at the STORED rate — never 1:1), one
// balance, one bulk check-in/out, one cancel. Money rules are inherited
// from getBookingFinancialSummary, so approved-only paid / pending-never-
// reduces-due / FX-safe conversion hold at group level exactly as they do
// per booking.

export interface GroupBookingLine {
  bookingId: number;
  bookingNumber: string;
  guestName: string;
  currency: string;
  status: string;
  checkInDate: string;
  checkOutDate: string;
  rooms: Array<{ stayId: number; roomNumber: string; status: string; checkInDate: string; checkOutDate: string }>;
  totalAmount: number;
  netCollected: number;
  balanceDue: number;
  /** Guest view: balanceDue minus pending-approval payments (see getBookingFinancialSummary). */
  guestDue: number;
  pendingApprovalAmount: number;
  overpayment: number;
}

export interface GroupFinancialSummary {
  groupId: number;
  groupCode: string;
  groupName: string;
  status: string;
  derivedStatus: string;
  baseCurrency: string;
  bookings: GroupBookingLine[];
  counts: { bookings: number; stays: number; guests: number; confirmedStays: number; checkedInStays: number; checkedOutStays: number };
  totalsBase: { total: number; paid: number; due: number; guestDue: number; pending: number; overpayment: number };
  fxUnconvertedCurrencies: string[];
}

/** Derive the group lifecycle status from its bookings — the
 * `booking_groups.status` enum existed for years but nothing ever wrote
 * it. Same shape as syncBookingStatus, at group level. */
export function deriveGroupStatus(bookingStatuses: string[]): string {
  if (bookingStatuses.length === 0) return 'ACTIVE';
  if (bookingStatuses.every((s) => s === 'CANCELLED')) return 'CANCELLED';
  if (bookingStatuses.every((s) => s === 'NO_SHOW' || s === 'CANCELLED')) return 'CANCELLED';
  if (bookingStatuses.every((s) => s === 'CHECKED_OUT' || s === 'CANCELLED')) return 'CHECKED_OUT';
  if (bookingStatuses.some((s) => s === 'CHECKED_IN' || s === 'PARTIAL_IN')) return 'CHECKED_IN';
  if (bookingStatuses.some((s) => s === 'CHECKED_OUT')) return 'CHECKED_IN';
  // The group enum has no TENTATIVE: a group whose bookings are all
  // still قيد الانتظار (or cancelled) is merely ACTIVE, not CONFIRMED.
  if (
    bookingStatuses.some((s) => s === 'TENTATIVE') &&
    bookingStatuses.every((s) => s === 'TENTATIVE' || s === 'CANCELLED')
  )
    return 'ACTIVE';
  return 'CONFIRMED';
}

/** Write the derived status back to the master row (only when changed). */
export async function syncGroupStatus(db: Db, groupId: number): Promise<string> {
  const rows = await db
    .prepare('SELECT status FROM bookings WHERE booking_group_id = ?')
    .all(groupId) as Array<{ status: string }>;
  const derived = deriveGroupStatus(rows.map((r) => r.status));
  await db.prepare("UPDATE booking_groups SET status = ? WHERE id = ? AND status != ?").run(derived, groupId, derived);
  return derived;
}

export async function getGroupFinancialSummary(db: Db, propertyId: number, groupId: number): Promise<GroupFinancialSummary> {
  const group = await db
    .prepare('SELECT id, group_code, group_name, status FROM booking_groups WHERE id = ? AND property_id = ?')
    .get(groupId, propertyId) as { id: number; group_code: string; group_name: string; status: string } | undefined;
  if (!group) throw new ReservationError('GROUP_NOT_FOUND', 'المجموعة غير موجودة', 404);
  const base = await getBaseCurrency(db, propertyId);

  const bookingRows = await db
    .prepare(
      `SELECT bk.id, bk.booking_number, bk.currency, bk.status, g.full_name_ar, g.full_name,
              MIN(s.check_in_date) AS min_in, MAX(s.check_out_date) AS max_out
       FROM bookings bk
       JOIN guests g ON g.id = bk.primary_guest_id
       LEFT JOIN stays s ON s.booking_id = bk.id AND s.status != 'CANCELLED'
       WHERE bk.property_id = ? AND bk.booking_group_id = ?
       GROUP BY bk.id, g.full_name_ar, g.full_name ORDER BY min_in ASC, bk.id ASC`
    )
    .all(propertyId, groupId) as Array<Record<string, unknown>>;

  const bookings: GroupBookingLine[] = await Promise.all(bookingRows.map(async (b) => {
    const fin = await getBookingFinancialSummary(db, Number(b.id));
    const stays = await db
      .prepare(
        `SELECT s.id AS stay_id, r.room_number, s.status, s.check_in_date, s.check_out_date
         FROM stays s JOIN rooms r ON r.id = s.room_id
         WHERE s.booking_id = ? AND s.status != 'CANCELLED' ORDER BY s.id ASC`
      )
      .all(Number(b.id)) as Array<{ stay_id: number; room_number: string; status: string; check_in_date: string; check_out_date: string }>;
    return {
      bookingId: Number(b.id),
      bookingNumber: String(b.booking_number),
      guestName: String(b.full_name_ar || b.full_name || ''),
      currency: String(b.currency || base),
      status: String(b.status),
      checkInDate: String(b.min_in || ''),
      checkOutDate: String(b.max_out || ''),
      rooms: stays.map((s) => ({ stayId: s.stay_id, roomNumber: s.room_number, status: s.status, checkInDate: s.check_in_date, checkOutDate: s.check_out_date })),
      totalAmount: fin.totalAmount,
      netCollected: fin.netCollected,
      balanceDue: fin.balanceDue,
      guestDue: fin.guestDue,
      pendingApprovalAmount: fin.pendingApprovalAmount,
      overpayment: fin.overpayment
    };
  }));

  // Convert each booking's own-currency figures to base at the STORED
  // rate. A booking in a currency with no stored rate is EXCLUDED from
  // the totals (never 1:1) and its currency is flagged — the headline
  // due is then incomplete, and the UI says so next to the number.
  const toBase = async (pick: (l: GroupBookingLine) => number) =>
    await sumInBaseCurrency(db, propertyId, bookings.map((l) => ({ amount: pick(l), currency: l.currency })));
  const totalConv = await toBase((l) => l.totalAmount);
  const paidConv = await toBase((l) => l.netCollected);
  const dueConv = await toBase((l) => l.balanceDue);
  const guestDueConv = await toBase((l) => l.guestDue);
  const pendingConv = await toBase((l) => l.pendingApprovalAmount);
  const overConv = await toBase((l) => l.overpayment);
  const fxUnconvertedCurrencies = [...new Set([...totalConv.unconvertedCurrencies, ...paidConv.unconvertedCurrencies, ...dueConv.unconvertedCurrencies, ...pendingConv.unconvertedCurrencies, ...overConv.unconvertedCurrencies])].sort();

  const counts = {
    bookings: bookings.length,
    stays: bookings.reduce((s, l) => s + l.rooms.length, 0),
    guests: Number(
      (await db
        .prepare(
          `SELECT COALESCE(SUM(s.adults + s.children), 0) AS g FROM stays s JOIN bookings b ON b.id = s.booking_id
           WHERE b.booking_group_id = ? AND s.status != 'CANCELLED'`
        )
        .get(groupId) as { g: number }).g || 0
    ),
    confirmedStays: bookings.reduce((s, l) => s + l.rooms.filter((r) => r.status === 'CONFIRMED').length, 0),
    checkedInStays: bookings.reduce((s, l) => s + l.rooms.filter((r) => r.status === 'CHECKED_IN').length, 0),
    checkedOutStays: bookings.reduce((s, l) => s + l.rooms.filter((r) => r.status === 'CHECKED_OUT').length, 0)
  };

  return {
    groupId: group.id,
    groupCode: group.group_code,
    groupName: group.group_name,
    status: group.status,
    derivedStatus: deriveGroupStatus(bookings.map((l) => l.status)),
    baseCurrency: base,
    bookings,
    counts,
    totalsBase: {
      total: roundMoney(totalConv.total),
      paid: roundMoney(paidConv.total),
      due: roundMoney(dueConv.total),
      guestDue: roundMoney(guestDueConv.total),
      pending: roundMoney(pendingConv.total),
      overpayment: roundMoney(overConv.total)
    },
    fxUnconvertedCurrencies
  };
}

export interface BulkStayResult {
  stayId: number;
  bookingId: number;
  bookingNumber: string;
  roomNumber: string;
  ok: boolean;
  error?: string;
  errorCode?: string;
}

/**
 * Bulk check-in for a whole group: every CONFIRMED stay, one action.
 * Each stay runs in its own transaction inside checkInStay (dirty-room
 * gate, whole-suite cascade all still apply per stay), so one blocked
 * room never cancels the rest — the result lists what moved and what
 * failed, with the reason, per room. Stays already moved by a
 * whole-suite cascade are skipped, not re-attempted. (Check-in is not
 * gated on the deposit — owner decision 2026-12-03.)
 */
export async function bulkGroupCheckIn(db: Db, propertyId: number, groupId: number, user: AuthUser): Promise<{ results: BulkStayResult[]; checkedIn: number; failed: number }> {
  const group = await db.prepare('SELECT id FROM booking_groups WHERE id = ? AND property_id = ?').get(groupId, propertyId);
  if (!group) throw new ReservationError('GROUP_NOT_FOUND', 'المجموعة غير موجودة', 404);
  const stays = await db
    .prepare(
      `SELECT s.id AS stay_id, s.booking_id, bk.booking_number, r.room_number
       FROM stays s JOIN bookings bk ON bk.id = s.booking_id JOIN rooms r ON r.id = s.room_id
       WHERE bk.property_id = ? AND bk.booking_group_id = ? AND s.status = 'CONFIRMED'
       ORDER BY r.room_number`
    )
    .all(propertyId, groupId) as Array<{ stay_id: number; booking_id: number; booking_number: string; room_number: string }>;
  const results: BulkStayResult[] = [];
  for (const st of stays) {
    // A whole-suite cascade may already have checked this stay in.
    const current = await db.prepare('SELECT status FROM stays WHERE id = ?').get(st.stay_id) as { status: string } | undefined;
    if (current?.status !== 'CONFIRMED') {
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: current?.status === 'CHECKED_IN', error: current?.status === 'CHECKED_IN' ? undefined : `Stay is now ${current?.status}` });
      continue;
    }
    try {
      await withTransaction(async () => { const db = getDb(); return await checkInStay(db, propertyId, st.stay_id, user); });
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: true });
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string };
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: false, error: err.message || 'Check-in failed', errorCode: err.code });
    }
  }
  await syncGroupStatus(db, groupId);
  return { results, checkedIn: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
}

/**
 * Bulk check-out for a whole group: every CHECKED_IN stay, one action.
 * The per-booking balance block still applies (checkOutStay refuses a
 * stay whose booking still owes money) — a guest who has not paid stays
 * listed as failed with the exact due, and the receptionist pays then
 * retries. No manager override in bulk: an override is a per-guest
 * decision with a reason, made on the single-stay flow.
 */
export async function bulkGroupCheckOut(db: Db, propertyId: number, groupId: number, user: AuthUser): Promise<{ results: BulkStayResult[]; checkedOut: number; failed: number }> {
  const group = await db.prepare('SELECT id FROM booking_groups WHERE id = ? AND property_id = ?').get(groupId, propertyId);
  if (!group) throw new ReservationError('GROUP_NOT_FOUND', 'المجموعة غير موجودة', 404);
  const stays = await db
    .prepare(
      `SELECT s.id AS stay_id, s.booking_id, bk.booking_number, r.room_number
       FROM stays s JOIN bookings bk ON bk.id = s.booking_id JOIN rooms r ON r.id = s.room_id
       WHERE bk.property_id = ? AND bk.booking_group_id = ? AND s.status = 'CHECKED_IN'
       ORDER BY r.room_number`
    )
    .all(propertyId, groupId) as Array<{ stay_id: number; booking_id: number; booking_number: string; room_number: string }>;
  const results: BulkStayResult[] = [];
  for (const st of stays) {
    const current = await db.prepare('SELECT status FROM stays WHERE id = ?').get(st.stay_id) as { status: string } | undefined;
    if (current?.status !== 'CHECKED_IN') {
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: current?.status === 'CHECKED_OUT', error: current?.status === 'CHECKED_OUT' ? undefined : `Stay is now ${current?.status}` });
      continue;
    }
    try {
      await withTransaction(async () => { const db = getDb(); return await checkOutStay(db, propertyId, st.stay_id, user); });
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: true });
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string };
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: false, error: err.message || 'Check-out failed', errorCode: err.code });
    }
  }
  await syncGroupStatus(db, groupId);
  return { results, checkedOut: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length };
}

/**
 * Cancel a whole group: every CONFIRMED stay of every member booking is
 * cancelled with the policy fee (cancelStay — folio charge + balanced
 * journal, same as the single-stay flow). CHECKED_IN stays are NOT
 * cancelled here — a guest who is already in the hotel cannot be
 * "cancelled" by a group action; they are reported as skipped. The
 * group status lands on CANCELLED once every booking is cancelled.
 */
export async function cancelGroup(db: Db, propertyId: number, groupId: number, user: AuthUser, reason?: string): Promise<{ results: BulkStayResult[]; cancelled: number; skipped: number }> {
  const group = await db.prepare('SELECT id FROM booking_groups WHERE id = ? AND property_id = ?').get(groupId, propertyId);
  if (!group) throw new ReservationError('GROUP_NOT_FOUND', 'المجموعة غير موجودة', 404);
  const stays = await db
    .prepare(
      `SELECT s.id AS stay_id, s.booking_id, bk.booking_number, r.room_number, s.status
       FROM stays s JOIN bookings bk ON bk.id = s.booking_id JOIN rooms r ON r.id = s.room_id
       WHERE bk.property_id = ? AND bk.booking_group_id = ? AND s.status IN ('CONFIRMED','CHECKED_IN')
       ORDER BY r.room_number`
    )
    .all(propertyId, groupId) as Array<{ stay_id: number; booking_id: number; booking_number: string; room_number: string; status: string }>;
  const results: BulkStayResult[] = [];
  for (const st of stays) {
    if (st.status !== 'CONFIRMED') {
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: false, error: 'Guest is already checked in — check out instead of cancelling' });
      continue;
    }
    try {
      await withTransaction(async () => { const db = getDb(); return await cancelStay(db, propertyId, st.stay_id, user, reason || 'Group cancelled'); });
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: true });
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string };
      results.push({ stayId: st.stay_id, bookingId: st.booking_id, bookingNumber: st.booking_number, roomNumber: st.room_number, ok: false, error: err.message || 'Cancel failed', errorCode: err.code });
    }
  }
  await syncGroupStatus(db, groupId);
  await writeArabicAuditLog(db, {
    propertyId,
    userId: user.id,
    username: user.username,
    action: 'GROUP_CANCELLED',
    entityType: 'GROUP',
    entityId: groupId,
    entityLabel: `GRP-${groupId}`,
    messageAr: `تم إلغاء المجموعة — ${results.filter((r) => r.ok).length} غرفة أُلغيت، ${results.filter((r) => !r.ok).length} لم تُلغَ`,
    reason: reason || 'Group cancelled',
    after: { cancelled: results.filter((r) => r.ok).length, skipped: results.filter((r) => !r.ok).length }
  });
  return { results, cancelled: results.filter((r) => r.ok).length, skipped: results.filter((r) => !r.ok).length };
}

/**
 * Daily payment table (addendum 4 — display-only disclosure, no
 * collection-rule change): one row per night of every live stay —
 * date, amount due for the night, and status from the payment
 * schedule + the actual approved / pending payments, FIFO exactly
 * like the collection reminder (collectionService.computeCollections):
 * approved money covers the earliest nights first, pending-approval
 * money covers what approved money did not.
 *
 * - Amounts are AFTER the booking discount (the guest's real due per
 *   night): the discount is shared across the nights in proportion to
 *   their gross amounts, the same base the financial summary uses
 *   (gross − cancellation fee). Services and the cancellation fee are
 *   NOT nights — they stay out of the table (the financials carry them).
 * - The half-day is folded into its adjacent night (before → first
 *   night, after → last night), so the table sums to rooms + half-day.
 * - Status is COVERAGE only: PAID = approved money covers the night;
 *   PENDING = pending-approval money covers the rest (the guest already
 *   handed it over, it is not collected twice); DUE = still uncovered.
 *   `dueDate` is when the night's amount falls due per the schedule
 *   (PER_DAY: the night itself; FULL: arrival day; DEPOSIT_BALANCE:
 *   checkout day — the balance falls due at checkout, as in the
 *   reminder). A future night can therefore read DUE with a future
 *   dueDate — owed, not yet late.
 * - Channel-collected nights are the CHANNEL's bill, never the guest's:
 *   payer 'CHANNEL', covered only by money actually received from the
 *   channel (settlement lines), never by guest payments. A channel
 *   night is PAID or DUE only — channel money has no pending state.
 *   The night's amount is the NET of the channel commission (the
 *   channel only ever pays gross − commission: a 1500 night at 15%
 *   is 1275 due from the channel; the 225 is the hotel's commission
 *   expense, not an unpaid night). The table therefore sums to the
 *   channel net receivable, never to the gross.
 * - Guest-credit FOLIO spends count as paid (approved) / pending
 *   (pending) — the same definition the financial summary's balanceDue
 *   / guestDue use — so the table never contradicts the card.
 */
export type DailyNightStatus = 'PAID' | 'PENDING' | 'DUE';

export interface DailyNightRow {
  /** The night's date (YYYY-MM-DD). */
  date: string;
  /** When this night's amount falls due per the payment schedule. */
  dueDate: string;
  stayId: number;
  roomNumber: string;
  amount: number;
  paidAmount: number;
  pendingAmount: number;
  dueAmount: number;
  status: DailyNightStatus;
  payer: 'GUEST' | 'CHANNEL';
}

export interface BookingDailySchedule {
  schedule: PaymentSchedule;
  currency: string;
  nights: DailyNightRow[];
  totals: { amount: number; paid: number; pending: number; due: number };
}

/** Split a total across N nights: equal shares, remainder on the last
 * night. Same algorithm as collectionService.splitAcrossNights (kept
 * local to avoid a circular import — collectionService imports this
 * module for getBookingFinancialSummary). */
function splitTotalAcrossNights(total: number, nights: number): number[] {
  if (nights <= 0) return [];
  const per = Math.floor((Math.round(total * 100) / nights) * 1) / 100;
  const amounts = Array.from({ length: nights }, () => per);
  const remainder = roundMoney(total - per * nights);
  amounts[amounts.length - 1] = roundMoney(amounts[amounts.length - 1] + remainder);
  return amounts;
}

export function buildDailySchedule(args: {
  stays: Array<{
    stayId: number;
    roomNumber: string;
    checkInDate: string;
    checkOutDate: string;
    totalRoomAmount: number;
    halfDayAmount: number;
    /** Extra-bed total for the stay (migration 053); spread per night. */
    extraBedAmount?: number;
    halfDayBefore: boolean;
    halfDayAfter: boolean;
    collectionMode: string;
    extensionOfStayId?: number | null;
    channelId?: number | null;
    /** Snapshotted channel commission rate in PERCENT (15 = 15%). */
    channelCommissionRate?: number;
  }>;
  paymentSchedule: PaymentSchedule;
  /** Booking-level discount (financials rule) and its base (gross − cancellation fee). */
  discountAmount: number;
  discountBase: number;
  currency: string;
  /** Approved pool: net collected + approved guest-credit FOLIO spends. */
  approvedPaid: number;
  /** Pending pool: pending-approval payments + pending credit spends. */
  pendingPaid: number;
  /** Channel money actually received per stay (settlement lines). */
  channelReceivedByStay?: Map<number, number>;
}): BookingDailySchedule {
  const schedule = normalizePaymentSchedule(args.paymentSchedule);
  interface Night extends DailyNightRow {
    gross: number;
  }
  const nights: Night[] = [];
  for (const s of args.stays) {
    const n = diffDaysISO(s.checkInDate, s.checkOutDate);
    if (n <= 0) continue;
    const payer: 'GUEST' | 'CHANNEL' =
      s.collectionMode === 'CHANNEL_COLLECTED' && s.channelId && !s.extensionOfStayId ? 'CHANNEL' : 'GUEST';
    const roomAmounts = splitTotalAcrossNights(roundMoney(Number(s.totalRoomAmount || 0)), n);
    const extraBedAmounts = splitTotalAcrossNights(roundMoney(Number(s.extraBedAmount || 0)), n);
    const hd = roundMoney(Number(s.halfDayAmount || 0));
    // Half-day folds into its adjacent night: before → first night,
    // after → last night (both slots on a 1-night stay land together).
    const beforeAmt = s.halfDayBefore ? (s.halfDayAfter ? roundMoney(hd / 2) : hd) : 0;
    const afterAmt = s.halfDayAfter ? roundMoney(hd - beforeAmt) : 0;
    const stayNights: Night[] = [];
    for (let i = 0; i < n; i++) {
      const gross = roundMoney(roomAmounts[i] + extraBedAmounts[i] + (i === 0 ? beforeAmt : 0) + (i === n - 1 ? afterAmt : 0));
      const date = addDaysISO(s.checkInDate, i);
      const dueDate = schedule === 'PER_DAY' ? date : schedule === 'FULL' ? s.checkInDate : s.checkOutDate;
      stayNights.push({
        date,
        dueDate,
        stayId: s.stayId,
        roomNumber: s.roomNumber,
        amount: gross,
        paidAmount: 0,
        pendingAmount: 0,
        dueAmount: gross,
        status: 'DUE',
        payer,
        gross
      });
    }
    // Channel nights are NET of the commission (see the header): scale
    // the stay's nights by (1 − rate), remainder on the last night so
    // the stay sums exactly to its net receivable.
    const commissionRate =
      payer === 'CHANNEL' ? Math.min(1, Math.max(0, Number(s.channelCommissionRate || 0) / 100)) : 0;
    if (commissionRate > 0) {
      const stayGross = roundMoney(stayNights.reduce((sum, x) => sum + x.gross, 0));
      const stayNet = roundMoney(stayGross * (1 - commissionRate));
      let acc = 0;
      stayNights.forEach((x, i) => {
        if (i === stayNights.length - 1) {
          x.amount = roundMoney(stayNet - acc);
          x.gross = x.amount;
          x.dueAmount = x.amount;
        } else {
          x.amount = roundMoney(x.gross * (1 - commissionRate));
          x.gross = x.amount;
          x.dueAmount = x.amount;
          acc = roundMoney(acc + x.amount);
        }
      });
    }
    nights.push(...stayNights);
  }
  // Discount shared across the nights in proportion to their gross
  // amounts (PERCENT is exactly per-night × (1 − d%); FIXED lands the
  // same way). Rounding is fixed on the last night so the table sums
  // exactly to gross − the nights' share of the discount.
  const grossTotal = roundMoney(nights.reduce((sum, x) => sum + x.gross, 0));
  const discountForNights =
    args.discountBase > 0 && grossTotal > 0
      ? roundMoney(Math.min(args.discountAmount * (grossTotal / args.discountBase), grossTotal))
      : 0;
  const expectedTotal = roundMoney(grossTotal - discountForNights);
  if (nights.length > 0 && discountForNights > 0) {
    const factor = grossTotal > 0 ? 1 - discountForNights / grossTotal : 1;
    let acc = 0;
    nights.forEach((x, i) => {
      if (i === nights.length - 1) {
        x.amount = roundMoney(expectedTotal - acc);
      } else {
        x.amount = roundMoney(x.gross * factor);
        acc = roundMoney(acc + x.amount);
      }
      x.dueAmount = x.amount;
    });
  }
  // FIFO allocation, earliest night first (same order as the reminder).
  const ordered = [...nights].sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : a.stayId - b.stayId
  );
  let approvedPool = Math.max(0, roundMoney(args.approvedPaid));
  for (const x of ordered) {
    if (x.payer !== 'GUEST' || approvedPool <= 0) continue;
    x.paidAmount = Math.min(x.amount, approvedPool);
    approvedPool = roundMoney(approvedPool - x.paidAmount);
  }
  let pendingPool = Math.max(0, roundMoney(args.pendingPaid));
  for (const x of ordered) {
    if (x.payer !== 'GUEST' || pendingPool <= 0) continue;
    const unpaid = roundMoney(Math.max(0, x.amount - x.paidAmount));
    x.pendingAmount = Math.min(unpaid, pendingPool);
    pendingPool = roundMoney(pendingPool - x.pendingAmount);
  }
  // Channel nights: covered only by money actually received from the
  // channel for that stay, earliest night first.
  const channelStayIds = [...new Set(ordered.filter((y) => y.payer === 'CHANNEL').map((y) => y.stayId))];
  for (const stayId of channelStayIds) {
    let pool = Math.max(0, roundMoney(args.channelReceivedByStay?.get(stayId) || 0));
    for (const y of ordered.filter((z) => z.payer === 'CHANNEL' && z.stayId === stayId)) {
      if (pool <= 0) break;
      y.paidAmount = Math.min(y.amount, pool);
      pool = roundMoney(pool - y.paidAmount);
    }
  }
  for (const x of nights) {
    x.dueAmount = roundMoney(Math.max(0, x.amount - x.paidAmount - x.pendingAmount));
    // PAID = approved money covers the night in full. PENDING = the
    // night is fully covered but part of the cover is still awaiting
    // approval (the guest already handed it over — it is not
    // collected twice). DUE = paid + pending still fall short.
    // (A dueAmount of 0 alone does NOT mean PAID — a night covered
    // only by pending money is PENDING, not PAID.)
    x.status =
      x.paidAmount >= x.amount - 0.005
        ? 'PAID'
        : x.paidAmount + x.pendingAmount >= x.amount - 0.005
          ? 'PENDING'
          : 'DUE';
  }
  const totals = {
    amount: roundMoney(nights.reduce((s, x) => s + x.amount, 0)),
    paid: roundMoney(nights.reduce((s, x) => s + x.paidAmount, 0)),
    pending: roundMoney(nights.reduce((s, x) => s + x.pendingAmount, 0)),
    due: roundMoney(nights.reduce((s, x) => s + x.dueAmount, 0))
  };
  return {
    schedule,
    currency: args.currency,
    nights: nights.map(({ gross: _g, ...row }) => row),
    totals
  };
}

/** The daily table for a stored booking (list / detail / room page). */
export async function getBookingDailySchedule(db: Db, propertyId: number, bookingId: number): Promise<BookingDailySchedule | null> {
  const booking = await db
    .prepare('SELECT id, currency, payment_schedule FROM bookings WHERE id = ? AND property_id = ?')
    .get(bookingId, propertyId) as { id: number; currency: string; payment_schedule: string } | undefined;
  if (!booking) return null;
  const stays = await db
    .prepare(
      `SELECT s.id, s.check_in_date, s.check_out_date, s.total_room_amount, s.half_day_amount, s.extra_bed_amount,
              s.half_day_before, s.half_day_after, s.collection_mode, s.extension_of_stay_id,
              s.channel_commission_rate,
              b.channel_id, r.room_number
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN rooms r ON r.id = s.room_id
       WHERE s.booking_id = ? AND s.status NOT IN ('CANCELLED','NO_SHOW')
       ORDER BY s.check_in_date ASC, s.id ASC`
    )
    .all(bookingId) as Array<{
    id: number;
    check_in_date: string;
    check_out_date: string;
    total_room_amount: number;
    half_day_amount: number;
    extra_bed_amount: number;
    half_day_before: number;
    half_day_after: number;
    collection_mode: string;
    extension_of_stay_id: number | null;
    channel_commission_rate: number | null;
    channel_id: number | null;
    room_number: string;
  }>;
  const fin = await getBookingFinancialSummary(db, bookingId);
  const channelReceivedByStay = new Map<number, number>();
  if (stays.length > 0) {
    const placeholders = stays.map(() => '?').join(',');
    const rows = await db
      .prepare(
        `SELECT stay_id, COALESCE(SUM(received), 0) AS received
         FROM channel_settlement_lines WHERE stay_id IN (${placeholders}) GROUP BY stay_id`
      )
      .all(...stays.map((s) => s.id)) as Array<{ stay_id: number; received: number }>;
    for (const r of rows) channelReceivedByStay.set(r.stay_id, roundMoney(Number(r.received || 0)));
  }
  return buildDailySchedule({
    stays: stays.map((s) => ({
      stayId: s.id,
      roomNumber: s.room_number,
      checkInDate: s.check_in_date,
      checkOutDate: s.check_out_date,
      totalRoomAmount: Number(s.total_room_amount || 0),
      halfDayAmount: Number(s.half_day_amount || 0),
      extraBedAmount: Number(s.extra_bed_amount || 0),
      halfDayBefore: Boolean(s.half_day_before),
      halfDayAfter: Boolean(s.half_day_after),
      collectionMode: s.collection_mode,
      extensionOfStayId: s.extension_of_stay_id,
      channelId: s.channel_id,
      channelCommissionRate: Number(s.channel_commission_rate || 0)
    })),
    paymentSchedule: normalizePaymentSchedule(booking.payment_schedule),
    discountAmount: fin.discountAmount,
    discountBase: roundMoney(Math.max(fin.grossTotal - fin.cancellationFeeTotal, 0)),
    currency: booking.currency,
    approvedPaid: roundMoney(fin.netCollected + fin.creditSpendApproved),
    pendingPaid: roundMoney(fin.pendingApprovalAmount + fin.creditSpendPending),
    channelReceivedByStay
  });
}

export async function getBookingFinancialSummary(db: Db, bookingId: number) {
  const bookingRow = await db
    .prepare(
      'SELECT property_id, currency, discount_type, discount_value, deposit_expected, primary_guest_id FROM bookings WHERE id = ?'
    )
    .get(bookingId) as
    | {
        property_id: number;
        currency: string;
        discount_type: string;
        discount_value: number;
        deposit_expected: number;
        primary_guest_id: number;
      }
    | undefined;
  const depositExpected = roundMoney(bookingRow?.deposit_expected || 0);
  const currency = bookingRow?.currency || 'EGP';
  const baseCurrency = bookingRow ? await getBaseCurrency(db, bookingRow.property_id) : 'EGP';

  // Posted folio charges, broken down by type. Half-day charges are EXTRA
  // rows whose description starts with 'نصف يوم' — they belong to the
  // half-day total, not to services. Room/half-day ADJUSTMENT rows (from
  // stay edits, descriptions 'تعديل إقامة …' / 'تعديل نصف يوم…') belong
  // to the same totals — counting only the original ROOM charge left
  // roomTotal stuck at the pre-edit value after a stay was edited.
  const chargesRow = await db
    .prepare(
      `SELECT
         COALESCE(SUM(total_amount), 0) AS total_charges,
         COALESCE(SUM(CASE WHEN charge_type = 'ROOM'
                            OR (charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل إقامة %')
                           THEN total_amount ELSE 0 END), 0) AS room_posted,
         COALESCE(SUM(CASE WHEN charge_type IN ('BUFFET','POS','LAUNDRY','TOUR','EXTRA')
                            AND NOT (charge_type = 'EXTRA' AND description LIKE 'نصف يوم%')
                            AND NOT (charge_type = 'EXTRA' AND description LIKE 'سرير إضافي%')
                           THEN total_amount ELSE 0 END), 0) AS services_posted,
         COALESCE(SUM(CASE WHEN (charge_type = 'EXTRA' AND description LIKE 'نصف يوم%')
                            OR (charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل نصف يوم%')
                           THEN total_amount ELSE 0 END), 0) AS half_day_posted,
         COALESCE(SUM(CASE WHEN (charge_type = 'EXTRA' AND description LIKE 'سرير إضافي%')
                            OR (charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل سرير إضافي%')
                           THEN total_amount ELSE 0 END), 0) AS extra_bed_posted,
         COALESCE(SUM(CASE WHEN charge_type = 'CANCELLATION_FEE' THEN total_amount ELSE 0 END), 0) AS cancellation_fee
       FROM folio_charges WHERE booking_id = ? AND status = 'POSTED'`
    )
    .get(bookingId) as {
    total_charges: number;
    room_posted: number;
    services_posted: number;
    half_day_posted: number;
    extra_bed_posted: number;
    cancellation_fee: number;
  };

  // Planned (not yet posted) room + half-day + extra-bed amounts of
  // CONFIRMED and TENTATIVE stays. A tentative booking's own folio
  // shows its full total (the price once confirmed) — it is kept out
  // of confirmed revenue/receivables/reminders at THOSE queries, not
  // by zeroing its folio.
  // This is the fix for the zero-due bug: before check-in no ROOM charge
  // is posted, so the due balance must count the planned stay totals.
  // CHANNEL_COLLECTED stays are excluded: the guest owes 0 for the room
  // rate on those (the channel is the payer, design §7.4 rule 1) — their
  // money lives on the channel receivable, never in the guest due.
  const stayPlannedRow = await db
    .prepare(
      `SELECT COALESCE(SUM(total_room_amount), 0) AS planned_rooms,
              COALESCE(SUM(half_day_amount), 0) AS planned_half_day,
              COALESCE(SUM(extra_bed_amount), 0) AS planned_extra_bed
       FROM stays WHERE booking_id = ? AND status IN ('CONFIRMED','TENTATIVE') AND collection_mode != 'CHANNEL_COLLECTED'`
    )
    .get(bookingId) as { planned_rooms: number; planned_half_day: number; planned_extra_bed: number };

  // Approved & settled (non-pending-gateway) inbound payments, expressed
  // in the BOOKING currency. payments.amount is the base-currency
  // accounting amount and must NEVER be summed against a total in another
  // currency (that was the screenshot bug: 6045 EGP subtracted 1:1 from
  // a 6048 USD due). New payments carry amount_booking_currency, frozen
  // at payment time; legacy rows (pre-migration-007, no frozen amount)
  // fall back to original_amount when the payment currency matches the
  // booking currency, else the base amount converted at the latest
  // stored base→booking rate. When NO stored rate exists for that leg
  // the legacy row contributes NOTHING to the paid total (a null rate
  // makes round(amount * NULL) NULL, which SUM ignores) — the due is
  // overstated rather than understated, and `legacyFxUnknown` flags it
  // so the UI can warn instead of showing a wrong paid figure. Rate 1
  // is used ONLY when the booking currency IS the base currency.
  const baseCurrencyForLegacy = bookingRow ? await getBaseCurrency(db, bookingRow.property_id) : 'EGP';
  const legacyRate = await storedRateOrNull(db, bookingRow?.property_id || 0, baseCurrencyForLegacy, currency);
  const legacyFxUnknown =
    legacyRate === null &&
    (await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM payments
         WHERE booking_id = ? AND amount_booking_currency IS NULL AND UPPER(currency) != ?`
      )
      .get(bookingId, currency.toUpperCase()) as { cnt: number }).cnt > 0;
  // Which currencies could not be converted (for the card warning):
  // the unconverted amounts are NOT in the paid totals above — the due
  // may be overstated, never understated, and never converted 1:1.
  const legacyFxCurrencies = legacyFxUnknown
    ? (
        await db
          .prepare(
            `SELECT DISTINCT UPPER(currency) AS c FROM payments
             WHERE booking_id = ? AND amount_booking_currency IS NULL AND UPPER(currency) != ?`
          )
          .all(bookingId, currency.toUpperCase()) as Array<{ c: string }>
      ).map((r) => r.c)
    : [];
  const bookingAmtExpr = `COALESCE(amount_booking_currency, CASE WHEN currency = ? THEN COALESCE(original_amount, amount) ELSE round(amount * (? * 1.0), 2) END)`;
  const paidRow = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'INBOUND' AND gateway_status != 'PENDING_GATEWAY' THEN ${bookingAmtExpr} ELSE 0 END), 0) AS approved_paid,
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'INBOUND' AND gateway_status = 'PENDING_GATEWAY' THEN ${bookingAmtExpr} ELSE 0 END), 0) AS approved_awaiting_gateway,
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'REFUND' THEN ${bookingAmtExpr} ELSE 0 END), 0) AS approved_refunded,
         COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND direction = 'INBOUND' THEN ${bookingAmtExpr} ELSE 0 END), 0) AS pending_approval_paid,
         COALESCE(SUM(CASE WHEN status = 'REJECTED' AND direction = 'INBOUND' THEN ${bookingAmtExpr} ELSE 0 END), 0) AS rejected_paid,
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'INBOUND' AND gateway_status != 'PENDING_GATEWAY' THEN amount ELSE 0 END), 0) AS approved_paid_base,
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND direction = 'REFUND' THEN amount ELSE 0 END), 0) AS approved_refunded_base,
         COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND direction = 'INBOUND' THEN amount ELSE 0 END), 0) AS pending_approval_paid_base
       FROM payments WHERE booking_id = ?`
    )
    .get(
      currency,
      legacyRate,
      currency,
      legacyRate,
      currency,
      legacyRate,
      currency,
      legacyRate,
      currency,
      legacyRate,
      bookingId
    ) as {
    approved_paid: number;
    approved_awaiting_gateway: number;
    approved_refunded: number;
    pending_approval_paid: number;
    rejected_paid: number;
    approved_paid_base: number;
    approved_refunded_base: number;
    pending_approval_paid_base: number;
  };

  const totalCharges = roundMoney(chargesRow.total_charges);
  const plannedRoom = roundMoney(stayPlannedRow.planned_rooms);
  const plannedHalfDay = roundMoney(stayPlannedRow.planned_half_day);
  const plannedExtraBed = roundMoney(stayPlannedRow.planned_extra_bed);
  const plannedUnpostedRoomAmount = roundMoney(plannedRoom + plannedHalfDay + plannedExtraBed);
  const roomTotal = roundMoney(chargesRow.room_posted + plannedRoom);
  const halfDayTotal = roundMoney(chargesRow.half_day_posted + plannedHalfDay);
  const extraBedTotal = roundMoney(chargesRow.extra_bed_posted + plannedExtraBed);
  const servicesTotal = roundMoney(chargesRow.services_posted);

  // Room breakdown before tax/service, from the stays themselves (they keep
  // their priced amounts through check-in/check-out, so this stays correct
  // after posting — the folio ROOM charge equals the stay total). This is
  // what the wizard review, card and invoice show, so every view agrees:
  // roomsSubtotal + taxAmount + serviceChargeAmount (+ half-day, services)
  // = grossTotal before discount.
  const stayBreakdownRow = await db
    .prepare(
      `SELECT COALESCE(SUM(subtotal_room), 0) AS rooms_subtotal,
              COALESCE(SUM(tax_amount), 0) AS tax_total,
              COALESCE(SUM(service_charge_amount), 0) AS service_total,
              COALESCE(SUM(city_tax_amount), 0) AS city_tax_total
       FROM stays WHERE booking_id = ? AND status NOT IN ('CANCELLED','NO_SHOW')`
    )
    .get(bookingId) as { rooms_subtotal: number; tax_total: number; service_total: number; city_tax_total: number };
  const roomsSubtotal = roundMoney(stayBreakdownRow.rooms_subtotal);
  const taxAmount = roundMoney(stayBreakdownRow.tax_total);
  const serviceChargeAmount = roundMoney(stayBreakdownRow.service_total);
  const cityTaxAmount = roundMoney(stayBreakdownRow.city_tax_total);

  // grossTotal = everything posted + everything planned (rooms + half-day).
  const grossTotal = roundMoney(totalCharges + plannedUnpostedRoomAmount);
  // A cancellation fee is a penalty, not a sale: the booking discount
  // applies to everything EXCEPT the fee (a 10% discount used to cut a
  // 1,000 fee to 900). The fee itself is still fully due.
  const cancellationFeeTotal = roundMoney(chargesRow.cancellation_fee);
  const discountBase = roundMoney(Math.max(grossTotal - cancellationFeeTotal, 0));
  const discountType = bookingRow?.discount_type || 'NONE';
  const discountValue = Number(bookingRow?.discount_value || 0);
  const discountAmount =
    discountType === 'PERCENT'
      ? roundMoney((discountBase * Math.max(0, discountValue)) / 100)
      : discountType === 'FIXED'
        ? roundMoney(Math.min(Math.max(0, discountValue), discountBase))
        : 0;
  const totalAmount = roundMoney(Math.max(grossTotal - discountAmount, 0));

  const netCollected = roundMoney(paidRow.approved_paid - paidRow.approved_refunded);
  // Same approved total, but in the hotel base currency (accounting view).
  // Refunds reduce it, exactly like the booking-currency figure above —
  // the old code subtracted nothing here, so collections were overstated
  // after any refund.
  const netCollectedBase = roundMoney(paidRow.approved_paid_base - paidRow.approved_refunded_base);

  // Guest credit (migration 041): a FOLIO spend settles a charge that
  // is already in this folio (buffet / laundry / tour on the room card).
  // Its journal is Dr 2304 / Cr GUEST_AR, so the folio due must drop
  // by the same amount — otherwise the guest would be shown as owing
  // a charge he already paid from his credit. Amounts are stored in
  // base currency and converted to the booking currency at the stored
  // base→booking rate (the same direction the folio charge itself was
  // converted at creation); when no rate exists the spend is ignored
  // here (due overstated, never understated). Approved spends reduce
  // the official due; pending spends reduce only the guest view
  // (pending-as-paid, same as pending payments). DIRECT spends never
  // touch a folio — they are not in this query at all (service_kind).
  const creditSpendRow = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'APPROVED' AND type = 'SPEND' AND service_kind = 'FOLIO' THEN amount ELSE 0 END), 0) AS approved_spend_base,
         COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND type = 'SPEND' AND service_kind = 'FOLIO' THEN amount ELSE 0 END), 0) AS pending_spend_base
       FROM guest_credit_transactions WHERE booking_id = ? AND property_id = ?`
    )
    .get(bookingId, bookingRow?.property_id || 0) as { approved_spend_base: number; pending_spend_base: number };
  const creditRate =
    currency.toUpperCase() === baseCurrency.toUpperCase()
      ? 1
      : await storedRateOrNull(db, bookingRow?.property_id || 0, baseCurrency, currency);
  const creditSpendApproved = roundMoney(Number(creditSpendRow.approved_spend_base || 0) * (creditRate ?? 0));
  const creditSpendPending = roundMoney(Number(creditSpendRow.pending_spend_base || 0) * (creditRate ?? 0));
  const creditSpendApprovedBase = roundMoney(Number(creditSpendRow.approved_spend_base || 0));
  const creditSpendPendingBase = roundMoney(Number(creditSpendRow.pending_spend_base || 0));

  // Guest-credit balance of the booking's primary guest (migration
  // 041), in the booking currency — so the booking card can show it.
  // Same stored base→booking rate as the spends above; null when the
  // rate is missing (never guess a conversion). Computed inline here
  // (no import) because guestCreditService imports this module.
  const guestCreditRow = bookingRow?.primary_guest_id
    ? (await db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN status = 'APPROVED' AND type = 'TOP_UP' THEN amount ELSE 0 END), 0) AS top_up_base,
             COALESCE(SUM(CASE WHEN status = 'APPROVED' AND type = 'SPEND' THEN amount ELSE 0 END), 0) AS spend_base,
             COALESCE(SUM(CASE WHEN status = 'APPROVED' AND type = 'REFUND' THEN amount ELSE 0 END), 0) AS refund_base,
             COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND type = 'TOP_UP' THEN amount ELSE 0 END), 0) AS pending_top_up_base,
             COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND type = 'SPEND' THEN amount ELSE 0 END), 0) AS pending_spend_base,
             COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND type = 'REFUND' THEN amount ELSE 0 END), 0) AS pending_refund_base
           FROM guest_credit_transactions WHERE guest_id = ? AND property_id = ?`
        )
        .get(bookingRow.primary_guest_id, bookingRow.property_id) as { top_up_base: number; spend_base: number; refund_base: number; pending_top_up_base: number; pending_spend_base: number; pending_refund_base: number })
    : null;
  const guestCredit =
    guestCreditRow && creditRate !== null
      ? {
          currency,
          balance: roundMoney((Number(guestCreditRow.top_up_base || 0) - Number(guestCreditRow.spend_base || 0) - Number(guestCreditRow.refund_base || 0)) * creditRate),
          available: roundMoney((Number(guestCreditRow.top_up_base || 0) - Number(guestCreditRow.spend_base || 0) - Number(guestCreditRow.refund_base || 0) - Number(guestCreditRow.pending_spend_base || 0) - Number(guestCreditRow.pending_refund_base || 0)) * creditRate),
          pendingTopUp: roundMoney(Number(guestCreditRow.pending_top_up_base || 0) * creditRate)
        }
      : null;

  // Pending & rejected payments NEVER reduce the guest's OFFICIAL due balance!
  const balanceDue = roundMoney(Math.max(totalAmount - netCollected - creditSpendApproved, 0));
  // Guest view (pending-as-paid): a payment the receptionist already
  // recorded counts as paid ON THE GUEST'S ACCOUNT even while it waits
  // for internal approval — otherwise the guest is shown as owing money
  // he already handed over and may be charged twice. `balanceDue` above
  // stays the official, approved-only figure; `guestDue` is what the
  // guest still owes, and `pendingCoveredDue` is how much of the official
  // due is already covered by pending payments.
  const pendingApprovalAmount = roundMoney(paidRow.pending_approval_paid);
  const guestDue = roundMoney(Math.max(totalAmount - netCollected - pendingApprovalAmount - creditSpendApproved - creditSpendPending, 0));
  const pendingCoveredDue = roundMoney(Math.min(pendingApprovalAmount, balanceDue));
  const overpayment = roundMoney(Math.max(netCollected - totalAmount, 0));

  // Deposit: expected amount from the booking, paid from approved net collections.
  // Only approved, settled payments count toward the deposit — pending payments do not.
  const depositPaid = depositExpected > 0 ? roundMoney(Math.min(Math.max(netCollected, 0), depositExpected)) : 0;
  const depositRemaining = roundMoney(Math.max(depositExpected - netCollected, 0));
  const depositStatus =
    depositExpected <= 0 ? 'NONE' : depositRemaining <= 0.01 ? 'PAID' : depositPaid > 0 ? 'PARTIAL' : 'UNPAID';

  return {
    totalCharges,
    plannedUnpostedRoomAmount: roundMoney(plannedUnpostedRoomAmount),
    approvedCollected: roundMoney(paidRow.approved_paid),
    approvedAwaitingGateway: roundMoney(paidRow.approved_awaiting_gateway),
    approvedRefunded: roundMoney(paidRow.approved_refunded),
    pendingApprovalAmount: roundMoney(paidRow.pending_approval_paid),
    pendingApprovalAmountBase: roundMoney(paidRow.pending_approval_paid_base),
    rejectedAmount: roundMoney(paidRow.rejected_paid),
    netCollected,
    netCollectedBase,
    balanceDue,
    // Guest view: what the guest still owes after pending payments are
    // counted as paid on his account (see the note at `balanceDue`).
    guestDue,
    pendingCoveredDue,
    depositExpected,
    depositPaid,
    depositRemaining,
    depositStatus,
    // New fields (all existing field names above are unchanged).
    currency,
    baseCurrency,
    roomTotal,
    roomsSubtotal,
    taxAmount,
    serviceChargeAmount,
    cityTaxAmount,
    servicesTotal,
    halfDayTotal,
    extraBedTotal,
    grossTotal,
    cancellationFeeTotal,
    discountAmount,
    totalAmount,
    overpayment,
    // Guest credit settled against this folio (migration 041).
    creditSpendApproved,
    creditSpendPending,
    creditSpendApprovedBase,
    creditSpendPendingBase,
    // The primary guest's credit balance in the booking currency
    // (null when unconvertible) — shown on the booking card.
    guestCredit,
    // True when a legacy payment (no frozen booking-currency amount,
    // payment currency != booking currency) could not be valued because
    // no stored base→booking rate exists — its amount is NOT counted
    // in the paid totals above, so the due may be overstated. The UI
    // should warn "no exchange rate" instead of trusting the figure.
    // `legacyFxCurrencies` names the unconverted payment currencies.
    legacyFxUnknown,
    legacyFxCurrencies
  };
}


/* ------------------------------------------------------------------ */
/* Speed batch B (2026-12-22): batched financials / buffet / badges +  */
/* SQL receivables. Same money rules as getBookingFinancialSummary —  */
/* approved only, pending never collected, FX never 1:1 — computed    */
/* with a handful of GROUP BY queries for a whole page/board instead  */
/* of ~8 queries per booking (dashboard looped ALL 3,003 bookings).   */
/* ------------------------------------------------------------------ */

export type BookingFinancialSummary = Awaited<ReturnType<typeof getBookingFinancialSummary>>;

// QA 2026-12-26 (perf): 4,000-id chunks (was 900) — a 9k-booking
// summaries call drops from 10 chunk rounds (~90 statements) to 3.
// Bind params stay far below Postgres (65,535) and SQLite (32,766)
// limits: the widest query binds the id list once plus a few
// rate-case params per distinct currency.
function chunkIds(ids: number[], size = 4000): number[][] {
  const uniq = [...new Set(ids.map(Number).filter((n) => Number.isFinite(n) && n > 0))];
  const out: number[][] = [];
  for (let i = 0; i < uniq.length; i += size) out.push(uniq.slice(i, i + size));
  return out;
}
const placeholders = (ids: number[]) => ids.map(() => '?').join(',');

/** Batched twin of getBookingFinancialSummary: identical fields/values. */
export async function getBookingFinancialSummaries(
  db: Db,
  bookingIds: number[]
): Promise<Map<number, BookingFinancialSummary>> {
  const result = new Map<number, BookingFinancialSummary>();
  for (const ids of chunkIds(bookingIds)) {
    const ph = placeholders(ids);
    const bookingRows = await db
      .prepare(
        `SELECT id, property_id, currency, discount_type, discount_value, deposit_expected, primary_guest_id
         FROM bookings WHERE id IN (${ph})`
      )
      .all(...ids) as Array<Record<string, unknown>>;
    if (bookingRows.length === 0) continue;
    const propertyId = Number(bookingRows[0].property_id);
    const baseCurrency = await getBaseCurrency(db, propertyId);
    const currencies = [...new Set(bookingRows.map((b) => String(b.currency || 'EGP')))];
    // Stored base→booking rate per distinct currency (few), once.
    const rateByCurrency = new Map<string, number | null>();
    for (const cur of currencies) {
      rateByCurrency.set(cur, await storedRateOrNull(db, propertyId, baseCurrency, cur));
    }
    const rateCaseParams: Array<string | number | null> = [];
    // THEN (? * 1.0), never bare THEN ?: Postgres infers the THEN
    // param as text from the CASE operand (bk.currency), so
    // amount * rateCase died with 42883 numeric * text on every
    // board/bookings/dashboard read once a booking existed.
    const rateCase = currencies.length
      ? `(CASE bk.currency ${currencies.map((c) => { rateCaseParams.push(c, rateByCurrency.get(c) ?? null); return 'WHEN ? THEN (? * 1.0)'; }).join(' ')} ELSE NULL END)`
      : 'NULL';
    const bookingAmtExpr = `COALESCE(p.amount_booking_currency, CASE WHEN p.currency = bk.currency THEN COALESCE(p.original_amount, p.amount) ELSE round(p.amount * ${rateCase}, 2) END)`;

    const [chargesRows, plannedRows, breakdownRows, paidRows, legacyRows, creditRows] = await Promise.all([
      db.prepare(
        `SELECT booking_id,
           COALESCE(SUM(total_amount), 0) AS total_charges,
           COALESCE(SUM(CASE WHEN charge_type = 'ROOM'
                              OR (charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل إقامة %')
                             THEN total_amount ELSE 0 END), 0) AS room_posted,
           COALESCE(SUM(CASE WHEN charge_type IN ('BUFFET','POS','LAUNDRY','TOUR','EXTRA')
                              AND NOT (charge_type = 'EXTRA' AND description LIKE 'نصف يوم%')
                              AND NOT (charge_type = 'EXTRA' AND description LIKE 'سرير إضافي%')
                             THEN total_amount ELSE 0 END), 0) AS services_posted,
           COALESCE(SUM(CASE WHEN (charge_type = 'EXTRA' AND description LIKE 'نصف يوم%')
                              OR (charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل نصف يوم%')
                             THEN total_amount ELSE 0 END), 0) AS half_day_posted,
           COALESCE(SUM(CASE WHEN (charge_type = 'EXTRA' AND description LIKE 'سرير إضافي%')
                              OR (charge_type = 'ADJUSTMENT' AND description LIKE 'تعديل سرير إضافي%')
                             THEN total_amount ELSE 0 END), 0) AS extra_bed_posted,
           COALESCE(SUM(CASE WHEN charge_type = 'CANCELLATION_FEE' THEN total_amount ELSE 0 END), 0) AS cancellation_fee
         FROM folio_charges WHERE booking_id IN (${ph}) AND status = 'POSTED' GROUP BY booking_id`
      ).all(...ids),
      db.prepare(
        `SELECT booking_id, COALESCE(SUM(total_room_amount), 0) AS planned_rooms,
                COALESCE(SUM(half_day_amount), 0) AS planned_half_day,
                COALESCE(SUM(extra_bed_amount), 0) AS planned_extra_bed
         FROM stays WHERE booking_id IN (${ph}) AND status IN ('CONFIRMED','TENTATIVE') AND collection_mode != 'CHANNEL_COLLECTED'
         GROUP BY booking_id`
      ).all(...ids),
      db.prepare(
        `SELECT booking_id, COALESCE(SUM(subtotal_room), 0) AS rooms_subtotal,
                COALESCE(SUM(tax_amount), 0) AS tax_total,
                COALESCE(SUM(service_charge_amount), 0) AS service_total,
                COALESCE(SUM(city_tax_amount), 0) AS city_tax_total
         FROM stays WHERE booking_id IN (${ph}) AND status NOT IN ('CANCELLED','NO_SHOW') GROUP BY booking_id`
      ).all(...ids),
      db.prepare(
        `SELECT p.booking_id,
           COALESCE(SUM(CASE WHEN p.status = 'APPROVED' AND p.direction = 'INBOUND' AND p.gateway_status != 'PENDING_GATEWAY' THEN ${bookingAmtExpr} ELSE 0 END), 0) AS approved_paid,
           COALESCE(SUM(CASE WHEN p.status = 'APPROVED' AND p.direction = 'INBOUND' AND p.gateway_status = 'PENDING_GATEWAY' THEN ${bookingAmtExpr} ELSE 0 END), 0) AS approved_awaiting_gateway,
           COALESCE(SUM(CASE WHEN p.status = 'APPROVED' AND p.direction = 'REFUND' THEN ${bookingAmtExpr} ELSE 0 END), 0) AS approved_refunded,
           COALESCE(SUM(CASE WHEN p.status = 'PENDING_APPROVAL' AND p.direction = 'INBOUND' THEN ${bookingAmtExpr} ELSE 0 END), 0) AS pending_approval_paid,
           COALESCE(SUM(CASE WHEN p.status = 'REJECTED' AND p.direction = 'INBOUND' THEN ${bookingAmtExpr} ELSE 0 END), 0) AS rejected_paid,
           COALESCE(SUM(CASE WHEN p.status = 'APPROVED' AND p.direction = 'INBOUND' AND p.gateway_status != 'PENDING_GATEWAY' THEN p.amount ELSE 0 END), 0) AS approved_paid_base,
           COALESCE(SUM(CASE WHEN p.status = 'APPROVED' AND p.direction = 'REFUND' THEN p.amount ELSE 0 END), 0) AS approved_refunded_base,
           COALESCE(SUM(CASE WHEN p.status = 'PENDING_APPROVAL' AND p.direction = 'INBOUND' THEN p.amount ELSE 0 END), 0) AS pending_approval_paid_base
         FROM payments p JOIN bookings bk ON bk.id = p.booking_id
         WHERE p.booking_id IN (${ph}) GROUP BY p.booking_id`
      ).all(...rateCaseParams, ...rateCaseParams, ...rateCaseParams, ...rateCaseParams, ...rateCaseParams, ...ids),
      db.prepare(
        `SELECT p.booking_id, UPPER(p.currency) AS c FROM payments p JOIN bookings bk ON bk.id = p.booking_id
         WHERE p.booking_id IN (${ph}) AND p.amount_booking_currency IS NULL AND UPPER(p.currency) != UPPER(bk.currency)
         GROUP BY p.booking_id, UPPER(p.currency)`
      ).all(...ids),
      db.prepare(
        `SELECT booking_id,
           COALESCE(SUM(CASE WHEN status = 'APPROVED' AND type = 'SPEND' AND service_kind = 'FOLIO' THEN amount ELSE 0 END), 0) AS approved_spend_base,
           COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND type = 'SPEND' AND service_kind = 'FOLIO' THEN amount ELSE 0 END), 0) AS pending_spend_base
         FROM guest_credit_transactions WHERE booking_id IN (${ph}) AND property_id = ? GROUP BY booking_id`
      ).all(...ids, propertyId)
    ]) as Array<Array<Record<string, unknown>>>;

    const guestIds = [...new Set(bookingRows.map((b) => Number(b.primary_guest_id)).filter((n) => n > 0))];
    const guestCreditRows = guestIds.length
      ? await db.prepare(
          `SELECT guest_id,
             COALESCE(SUM(CASE WHEN status = 'APPROVED' AND type = 'TOP_UP' THEN amount ELSE 0 END), 0) AS top_up_base,
             COALESCE(SUM(CASE WHEN status = 'APPROVED' AND type = 'SPEND' THEN amount ELSE 0 END), 0) AS spend_base,
             COALESCE(SUM(CASE WHEN status = 'APPROVED' AND type = 'REFUND' THEN amount ELSE 0 END), 0) AS refund_base,
             COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND type = 'TOP_UP' THEN amount ELSE 0 END), 0) AS pending_top_up_base,
             COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND type = 'SPEND' THEN amount ELSE 0 END), 0) AS pending_spend_base,
             COALESCE(SUM(CASE WHEN status = 'PENDING_APPROVAL' AND type = 'REFUND' THEN amount ELSE 0 END), 0) AS pending_refund_base
           FROM guest_credit_transactions WHERE guest_id IN (${placeholders(guestIds)}) AND property_id = ? GROUP BY guest_id`
        ).all(...guestIds, propertyId) as Array<Record<string, unknown>>
      : [];

    const byBooking = (rows: Array<Record<string, unknown>>) =>
      new Map(rows.map((r) => [Number(r.booking_id), r]));
    const chargesBy = byBooking(chargesRows);
    const plannedBy = byBooking(plannedRows);
    const breakdownBy = byBooking(breakdownRows);
    const paidBy = byBooking(paidRows);
    const creditBy = byBooking(creditRows);
    const guestCreditBy = new Map(guestCreditRows.map((r) => [Number(r.guest_id), r]));
    const legacyBy = new Map<number, string[]>();
    for (const r of legacyRows) {
      const list = legacyBy.get(Number(r.booking_id)) || [];
      list.push(String(r.c));
      legacyBy.set(Number(r.booking_id), list);
    }
    const num = (r: Record<string, unknown> | undefined, k: string) => Number(r?.[k] || 0);

    for (const bookingRow of bookingRows) {
      const bookingId = Number(bookingRow.id);
      const currency = String(bookingRow.currency || 'EGP');
      const depositExpected = roundMoney(Number(bookingRow.deposit_expected || 0));
      const chargesRow = chargesBy.get(bookingId);
      const plannedRow = plannedBy.get(bookingId);
      const breakdownRow = breakdownBy.get(bookingId);
      const paidRow = paidBy.get(bookingId);
      const creditRow = creditBy.get(bookingId);
      const legacyRate = rateByCurrency.get(currency) ?? null;
      const legacyFxCurrencies = legacyRate === null ? (legacyBy.get(bookingId) || []) : [];
      const legacyFxUnknown = legacyFxCurrencies.length > 0;

      const totalCharges = roundMoney(num(chargesRow, 'total_charges'));
      const plannedRoom = roundMoney(num(plannedRow, 'planned_rooms'));
      const plannedHalfDay = roundMoney(num(plannedRow, 'planned_half_day'));
      const plannedExtraBed = roundMoney(num(plannedRow, 'planned_extra_bed'));
      const plannedUnpostedRoomAmount = roundMoney(plannedRoom + plannedHalfDay + plannedExtraBed);
      const roomTotal = roundMoney(num(chargesRow, 'room_posted') + plannedRoom);
      const halfDayTotal = roundMoney(num(chargesRow, 'half_day_posted') + plannedHalfDay);
      const extraBedTotal = roundMoney(num(chargesRow, 'extra_bed_posted') + plannedExtraBed);
      const servicesTotal = roundMoney(num(chargesRow, 'services_posted'));
      const grossTotal = roundMoney(totalCharges + plannedUnpostedRoomAmount);
      const cancellationFeeTotal = roundMoney(num(chargesRow, 'cancellation_fee'));
      const discountBase = roundMoney(Math.max(grossTotal - cancellationFeeTotal, 0));
      const discountType = String(bookingRow.discount_type || 'NONE');
      const discountValue = Number(bookingRow.discount_value || 0);
      const discountAmount =
        discountType === 'PERCENT'
          ? roundMoney((discountBase * Math.max(0, discountValue)) / 100)
          : discountType === 'FIXED'
            ? roundMoney(Math.min(Math.max(0, discountValue), discountBase))
            : 0;
      const totalAmount = roundMoney(Math.max(grossTotal - discountAmount, 0));
      const netCollected = roundMoney(num(paidRow, 'approved_paid') - num(paidRow, 'approved_refunded'));
      const netCollectedBase = roundMoney(num(paidRow, 'approved_paid_base') - num(paidRow, 'approved_refunded_base'));
      const creditRate = currency.toUpperCase() === baseCurrency.toUpperCase() ? 1 : legacyRate;
      const creditSpendApproved = roundMoney(num(creditRow, 'approved_spend_base') * (creditRate ?? 0));
      const creditSpendPending = roundMoney(num(creditRow, 'pending_spend_base') * (creditRate ?? 0));
      const gcRow = guestCreditBy.get(Number(bookingRow.primary_guest_id));
      const guestCredit =
        gcRow && creditRate !== null
          ? {
              currency,
              balance: roundMoney((num(gcRow, 'top_up_base') - num(gcRow, 'spend_base') - num(gcRow, 'refund_base')) * creditRate),
              available: roundMoney((num(gcRow, 'top_up_base') - num(gcRow, 'spend_base') - num(gcRow, 'refund_base') - num(gcRow, 'pending_spend_base') - num(gcRow, 'pending_refund_base')) * creditRate),
              pendingTopUp: roundMoney(num(gcRow, 'pending_top_up_base') * creditRate)
            }
          : null;
      const balanceDue = roundMoney(Math.max(totalAmount - netCollected - creditSpendApproved, 0));
      const pendingApprovalAmount = roundMoney(num(paidRow, 'pending_approval_paid'));
      const guestDue = roundMoney(Math.max(totalAmount - netCollected - pendingApprovalAmount - creditSpendApproved - creditSpendPending, 0));
      const pendingCoveredDue = roundMoney(Math.min(pendingApprovalAmount, balanceDue));
      const overpayment = roundMoney(Math.max(netCollected - totalAmount, 0));
      const depositPaid = depositExpected > 0 ? roundMoney(Math.min(Math.max(netCollected, 0), depositExpected)) : 0;
      const depositRemaining = roundMoney(Math.max(depositExpected - netCollected, 0));
      const depositStatus =
        depositExpected <= 0 ? 'NONE' : depositRemaining <= 0.01 ? 'PAID' : depositPaid > 0 ? 'PARTIAL' : 'UNPAID';

      result.set(bookingId, {
        totalCharges,
        plannedUnpostedRoomAmount,
        approvedCollected: roundMoney(num(paidRow, 'approved_paid')),
        approvedAwaitingGateway: roundMoney(num(paidRow, 'approved_awaiting_gateway')),
        approvedRefunded: roundMoney(num(paidRow, 'approved_refunded')),
        pendingApprovalAmount,
        pendingApprovalAmountBase: roundMoney(num(paidRow, 'pending_approval_paid_base')),
        rejectedAmount: roundMoney(num(paidRow, 'rejected_paid')),
        netCollected,
        netCollectedBase,
        balanceDue,
        guestDue,
        pendingCoveredDue,
        depositExpected,
        depositPaid,
        depositRemaining,
        depositStatus,
        currency,
        baseCurrency,
        roomTotal,
        roomsSubtotal: roundMoney(num(breakdownRow, 'rooms_subtotal')),
        taxAmount: roundMoney(num(breakdownRow, 'tax_total')),
        serviceChargeAmount: roundMoney(num(breakdownRow, 'service_total')),
        cityTaxAmount: roundMoney(num(breakdownRow, 'city_tax_total')),
        servicesTotal,
        halfDayTotal,
        extraBedTotal,
        grossTotal,
        cancellationFeeTotal,
        discountAmount,
        totalAmount,
        overpayment,
        creditSpendApproved,
        creditSpendPending,
        creditSpendApprovedBase: roundMoney(num(creditRow, 'approved_spend_base')),
        creditSpendPendingBase: roundMoney(num(creditRow, 'pending_spend_base')),
        guestCredit,
        legacyFxUnknown,
        legacyFxCurrencies
      } as BookingFinancialSummary);
    }
  }
  return result;
}

/** Batched twin of getBookingBuffetSummary. */
export async function getBookingBuffetSummaries(
  db: Db,
  bookingIds: number[]
): Promise<Map<number, { total: number; paid: number; remaining: number; ordersCount: number }>> {
  const result = new Map<number, { total: number; paid: number; remaining: number; ordersCount: number }>();
  for (const id of bookingIds) result.set(Number(id), { total: 0, paid: 0, remaining: 0, ordersCount: 0 });
  for (const ids of chunkIds(bookingIds)) {
    const rows = await db
      .prepare(
        `SELECT po.booking_id, po.id, po.total_amount,
           COALESCE(SUM(CASE WHEN p.direction = 'REFUND' THEN -p.amount ELSE p.amount END), 0) AS paid_amount
         FROM pos_orders po
         LEFT JOIN payments p ON p.pos_order_id = po.id
           AND p.status = 'APPROVED' AND p.direction IN ('INBOUND', 'REFUND') AND p.gateway_status != 'PENDING_GATEWAY'
         WHERE po.booking_id IN (${placeholders(ids)}) AND po.order_type = 'ROOM_CHARGE' AND po.payment_status != 'VOIDED'
         GROUP BY po.booking_id, po.id, po.total_amount`
      )
      .all(...ids) as Array<{ booking_id: number; total_amount: number; paid_amount: number }>;
    for (const r of rows) {
      const cur = result.get(Number(r.booking_id)) || { total: 0, paid: 0, remaining: 0, ordersCount: 0 };
      cur.total = roundMoney(cur.total + Number(r.total_amount || 0));
      cur.paid = roundMoney(cur.paid + Number(r.paid_amount || 0));
      cur.ordersCount += 1;
      cur.remaining = roundMoney(Math.max(0, cur.total - cur.paid));
      result.set(Number(r.booking_id), cur);
    }
  }
  return result;
}

/**
 * Receivables (what guests still owe, base currency) as ONE SQL
 * aggregate over bookings that still owe money — settled history is
 * filtered inside SQL (balance > 0), tentative excluded, pending
 * never reduces the official due, unconvertible currencies excluded
 * and reported (never 1:1). Replaces the per-booking loop that made
 * /dashboard and /frontdesk/board scan every booking ever made.
 */
export async function getReceivablesBase(
  db: Db,
  propertyId: number
): Promise<{ total: number; unconvertedCurrencies: string[] }> {
  const base = await getBaseCurrency(db, propertyId);
  const currencyRows = await db
    .prepare("SELECT DISTINCT currency FROM bookings WHERE property_id = ? AND status != 'TENTATIVE'")
    .all(propertyId) as Array<{ currency: string }>;
  const currencies = [...new Set(currencyRows.map((r) => String(r.currency || base)))];
  if (currencies.length === 0) return { total: 0, unconvertedCurrencies: [] };
  const rateByCurrency = new Map<string, number | null>();
  for (const cur of currencies) {
    rateByCurrency.set(cur, await storedRateOrNull(db, propertyId, base, cur));
  }
  const rateParams: Array<string | number | null> = [];
  const rateCase = `(CASE bk.currency ${currencies.map((c) => { rateParams.push(c, rateByCurrency.get(c) ?? null); return 'WHEN ? THEN (? * 1.0)'; }).join(' ')} ELSE NULL END)`;
  const bookingAmtExpr = `COALESCE(p.amount_booking_currency, CASE WHEN p.currency = bk.currency THEN COALESCE(p.original_amount, p.amount) ELSE round(p.amount * ${rateCase}, 2) END)`;

  const rows = await db
    .prepare(
      `SELECT currency, COALESCE(SUM(balance_due), 0) AS due FROM (
         SELECT owed.currency AS currency,
           round(CASE WHEN total_amount - net_collected - credit_approved > 0
                      THEN total_amount - net_collected - credit_approved ELSE 0 END, 2) AS balance_due
         FROM (
           SELECT bk.id, bk.currency,
             (CASE WHEN gross - discount_amount > 0 THEN gross - discount_amount ELSE 0 END) AS total_amount,
             net_collected,
             round(credit_base * COALESCE(${rateCase}, 0), 2) AS credit_approved
           FROM (
             SELECT bk.id, bk.currency, bk.discount_type, bk.discount_value,
               COALESCE(ch.total_charges, 0) + COALESCE(pl.planned, 0) AS gross,
               COALESCE(ch.cancellation_fee, 0) AS cancellation_fee,
               COALESCE(pay.net_collected, 0) AS net_collected,
               COALESCE(cr.credit_base, 0) AS credit_base,
               (CASE
                  WHEN bk.discount_type = 'PERCENT' THEN round(
                    (CASE WHEN COALESCE(ch.total_charges, 0) + COALESCE(pl.planned, 0) - COALESCE(ch.cancellation_fee, 0) > 0
                          THEN COALESCE(ch.total_charges, 0) + COALESCE(pl.planned, 0) - COALESCE(ch.cancellation_fee, 0) ELSE 0 END)
                    * (CASE WHEN bk.discount_value > 0 THEN bk.discount_value ELSE 0 END) / 100, 2)
                  WHEN bk.discount_type = 'FIXED' THEN
                    (CASE WHEN bk.discount_value < (CASE WHEN COALESCE(ch.total_charges, 0) + COALESCE(pl.planned, 0) - COALESCE(ch.cancellation_fee, 0) > 0
                          THEN COALESCE(ch.total_charges, 0) + COALESCE(pl.planned, 0) - COALESCE(ch.cancellation_fee, 0) ELSE 0 END)
                     THEN (CASE WHEN bk.discount_value > 0 THEN bk.discount_value ELSE 0 END)
                     ELSE (CASE WHEN COALESCE(ch.total_charges, 0) + COALESCE(pl.planned, 0) - COALESCE(ch.cancellation_fee, 0) > 0
                          THEN COALESCE(ch.total_charges, 0) + COALESCE(pl.planned, 0) - COALESCE(ch.cancellation_fee, 0) ELSE 0 END) END)
                  ELSE 0 END) AS discount_amount
             FROM bookings bk
             LEFT JOIN (
               SELECT booking_id, SUM(total_amount) AS total_charges,
                      SUM(CASE WHEN charge_type = 'CANCELLATION_FEE' THEN total_amount ELSE 0 END) AS cancellation_fee
               FROM folio_charges WHERE property_id = ? AND status = 'POSTED' GROUP BY booking_id
             ) ch ON ch.booking_id = bk.id
             LEFT JOIN (
               SELECT booking_id, SUM(total_room_amount + half_day_amount + extra_bed_amount) AS planned
               FROM stays WHERE property_id = ? AND status IN ('CONFIRMED','TENTATIVE') AND collection_mode != 'CHANNEL_COLLECTED'
               GROUP BY booking_id
             ) pl ON pl.booking_id = bk.id
             LEFT JOIN (
               SELECT p.booking_id,
                 SUM(CASE WHEN p.status = 'APPROVED' AND p.direction = 'INBOUND' AND p.gateway_status != 'PENDING_GATEWAY' THEN ${bookingAmtExpr} ELSE 0 END)
                 - SUM(CASE WHEN p.status = 'APPROVED' AND p.direction = 'REFUND' THEN ${bookingAmtExpr} ELSE 0 END) AS net_collected
               FROM payments p JOIN bookings bk ON bk.id = p.booking_id
               WHERE p.property_id = ? GROUP BY p.booking_id
             ) pay ON pay.booking_id = bk.id
             LEFT JOIN (
               SELECT booking_id, SUM(amount) AS credit_base
               FROM guest_credit_transactions
               WHERE property_id = ? AND status = 'APPROVED' AND type = 'SPEND' AND service_kind = 'FOLIO'
               GROUP BY booking_id
             ) cr ON cr.booking_id = bk.id
             WHERE bk.property_id = ? AND bk.status != 'TENTATIVE'
           ) bk
         ) owed
       ) per_booking
       WHERE balance_due > 0
       GROUP BY currency`
    )
    .all(...rateParams, propertyId, propertyId, ...rateParams, ...rateParams, propertyId, propertyId, propertyId) as Array<{ currency: string; due: number }>;

  return await sumInBaseCurrency(
    db,
    propertyId,
    rows.map((r) => ({ amount: roundMoney(Number(r.due || 0)), currency: String(r.currency || base) }))
  );
}

/** Batched twin of getBookingChannelBadge for a page/board of bookings. */
export async function getBookingChannelBadges(
  db: Db,
  propertyId: number,
  bookingIds: number[]
): Promise<Map<number, Awaited<ReturnType<typeof getBookingChannelBadge>>>> {
  const result = new Map<number, Awaited<ReturnType<typeof getBookingChannelBadge>>>();
  const baseCurrency = await getBaseCurrency(db, propertyId);
  // Direct-rate cache shared across the batch: same room/plan/dates/
  // suite/currency => same standard rate, computed once.
  const directRateCache = new Map<string, Promise<number | null>>();
  for (const ids of chunkIds(bookingIds)) {
    const ph = placeholders(ids);
    const [bookingRows, stayRows] = await Promise.all([
      db.prepare(
        `SELECT bk.id, bk.channel_id, bk.booking_source_id, bk.collection_mode, bk.currency, bk.tax_exempt, bk.suite_mode,
                c.code AS channel_code, c.name_ar AS channel_name_ar, c.name_en AS channel_name_en,
                c.settlement_mode AS channel_settlement_mode,
                bs.code AS source_code, bs.name_ar AS source_name_ar, bs.name_en AS source_name_en
         FROM bookings bk
         LEFT JOIN channels c ON c.id = bk.channel_id
         LEFT JOIN booking_sources bs ON bs.id = bk.booking_source_id
         WHERE bk.id IN (${ph}) AND bk.property_id = ?`
      ).all(...ids, propertyId),
      db.prepare(
        `SELECT id, booking_id, room_id, room_type_id, rate_plan_id, check_in_date, check_out_date,
                nightly_rate, base_nightly_rate, status, suite_id, collection_mode,
                extension_of_stay_id, channel_gross, channel_commission, channel_net_receivable
         FROM stays WHERE booking_id IN (${ph}) AND property_id = ? ORDER BY id ASC`
      ).all(...ids, propertyId)
    ]) as Array<Array<Record<string, unknown>>>;
    const stayIds = stayRows.map((s) => Number(s.id));
    const receivedByStay = new Map<number, number>();
    for (const chunk of chunkIds(stayIds)) {
      const rows = await db
        .prepare(
          `SELECT stay_id, COALESCE(SUM(received), 0) AS received FROM channel_settlement_lines
           WHERE property_id = ? AND stay_id IN (${placeholders(chunk)}) GROUP BY stay_id`
        )
        .all(propertyId, ...chunk) as Array<{ stay_id: number; received: number }>;
      for (const r of rows) receivedByStay.set(Number(r.stay_id), roundMoney(Number(r.received || 0)));
    }
    const staysByBooking = new Map<number, Array<Record<string, unknown>>>();
    for (const s of stayRows) {
      const list = staysByBooking.get(Number(s.booking_id)) || [];
      list.push(s);
      staysByBooking.set(Number(s.booking_id), list);
    }
    const fxByCurrency = new Map<string, number | null>();
    for (const b of bookingRows) {
      const cur = String(b.currency || baseCurrency).toUpperCase();
      if (!fxByCurrency.has(cur)) {
        fxByCurrency.set(cur, cur === baseCurrency ? 1 : await storedRateOrNull(db, propertyId, baseCurrency, cur));
      }
    }

    // QA29 perf: preload the pricing inputs ONCE for the whole batch.
    // Before this, computeStandardNightlyRate re-read tax policy
    // (properties + settings), the room row, the rate plan and the
    // seasonal rules for EVERY stay — 5 statements x stays on the
    // frontdesk board and the bookings list (164/150 SQL measured
    // with 6,000 bookings). All active seasonal rules are loaded
    // unfiltered by date: priceSeasonalNights picks per-night winners
    // by date itself, so results are identical to the per-stay
    // overlapping query. A room missing from the map passes no
    // roomRow, preserving the original query/ROOM_NOT_FOUND path.
    const pricingCtxBase = stayRows.length > 0
      ? {
          taxPolicy: await getTaxPolicy(db, propertyId),
          seasonalRules: await listSeasonalRules(db, propertyId, { activeOnly: true })
        }
      : null;
    const roomRowById = new Map<number, { base_rate_override: number | null; room_type_id: number; base_rate: number }>();
    const ratePlanById = new Map<number, { meal_plan: string; multiplier: number; fixed_rate: number | null }>();
    if (pricingCtxBase) {
      const roomIds = [...new Set(stayRows.map((s) => Number(s.room_id)).filter((n) => n > 0))];
      for (const chunk of chunkIds(roomIds)) {
        const rows = await db
          .prepare(
            `SELECT r.id, r.base_rate_override, r.room_type_id, rt.base_rate
             FROM rooms r JOIN room_types rt ON rt.id = r.room_type_id
             WHERE r.id IN (${placeholders(chunk)}) AND r.property_id = ?`
          )
          .all(...chunk, propertyId) as Array<{ id: number; base_rate_override: number | null; room_type_id: number; base_rate: number }>;
        for (const r of rows) roomRowById.set(Number(r.id), r);
      }
      const planRows = await db
        .prepare('SELECT id, meal_plan, multiplier, fixed_rate FROM rate_plans WHERE property_id = ?')
        .all(propertyId) as Array<{ id: number; meal_plan: string; multiplier: number; fixed_rate: number | null }>;
      for (const p of planRows) ratePlanById.set(Number(p.id), p);
    }

    for (const booking of bookingRows) {
      const bookingId = Number(booking.id);
      const currency = String(booking.currency || baseCurrency).toUpperCase();
      const fxRate = fxByCurrency.get(currency) ?? null;
      const isChannelBooking = booking.channel_id !== null && booking.channel_id !== undefined;
      const stays = staysByBooking.get(bookingId) || [];
      const badges: Record<number, StayChannelBadge> = {};
      for (const s of stays) {
        const isChannelStay = isChannelBooking && s.collection_mode === 'CHANNEL_COLLECTED' && !s.extension_of_stay_id;
        const channelNightlyRate = isChannelStay ? Number(s.base_nightly_rate ?? s.nightly_rate) : null;
        let directNightlyRate: number | null = null;
        if (fxRate !== null) {
          const key = [s.room_id, s.rate_plan_id ?? '', s.check_in_date, s.check_out_date, booking.tax_exempt ? 1 : 0, fxRate, s.room_type_id, s.suite_id ?? '', booking.suite_mode].join('|');
          let cached = directRateCache.get(key);
          if (!cached) {
            cached = computeStandardNightlyRate(db, propertyId, {
              roomId: Number(s.room_id),
              ratePlanId: (s.rate_plan_id as number | null) ?? null,
              checkInDate: String(s.check_in_date),
              checkOutDate: String(s.check_out_date),
              taxExempt: Boolean(booking.tax_exempt),
              fxRate,
              channelId: null,
              roomTypeId: Number(s.room_type_id),
              suiteId: (s.suite_id as number | null) ?? null,
              suiteMode: String(booking.suite_mode || ''),
              ctx: pricingCtxBase
                ? {
                    ...pricingCtxBase,
                    roomRow: roomRowById.get(Number(s.room_id)),
                    ratePlan: s.rate_plan_id ? ratePlanById.get(Number(s.rate_plan_id)) ?? null : null
                  }
                : undefined
            }).catch(() => null);
            directRateCache.set(key, cached);
          }
          directNightlyRate = await cached;
        }
        const net = roundMoney(Number(s.channel_net_receivable || 0));
        const received = roundMoney(receivedByStay.get(Number(s.id)) || 0);
        const outstanding = roundMoney(Math.max(0, net - received));
        let settlementStatus: ChannelSettlementStatus | null = null;
        if (isChannelStay && s.status !== 'CANCELLED' && s.status !== 'NO_SHOW' && net > 0) {
          settlementStatus = received <= 0.005 ? 'RECEIVABLE' : received < net - 0.005 ? 'PARTIALLY_RECEIVED' : 'RECEIVED';
        }
        badges[Number(s.id)] = { channelNightlyRate, directNightlyRate, settlementStatus, channelReceived: received, channelOutstanding: outstanding };
      }
      if (!isChannelBooking && (booking.booking_source_id === null || booking.booking_source_id === undefined)) {
        result.set(bookingId, { channel: null, stays: badges });
        continue;
      }
      let channelGross = 0, channelCommission = 0, channelNetReceivable = 0, channelReceived = 0, channelOutstanding = 0;
      for (const s of stays) {
        if (!isChannelBooking || s.collection_mode !== 'CHANNEL_COLLECTED' || s.extension_of_stay_id || s.status === 'CANCELLED' || s.status === 'NO_SHOW') continue;
        channelGross = roundMoney(channelGross + Number(s.channel_gross || 0));
        channelCommission = roundMoney(channelCommission + Number(s.channel_commission || 0));
        channelNetReceivable = roundMoney(channelNetReceivable + Number(s.channel_net_receivable || 0));
        channelReceived = roundMoney(channelReceived + badges[Number(s.id)].channelReceived);
        channelOutstanding = roundMoney(channelOutstanding + badges[Number(s.id)].channelOutstanding);
      }
      let settlementStatus: ChannelSettlementStatus | null = null;
      if (isChannelBooking && channelNetReceivable > 0) {
        settlementStatus =
          channelReceived <= 0.005 ? 'RECEIVABLE' : channelReceived < channelNetReceivable - 0.005 ? 'PARTIALLY_RECEIVED' : 'RECEIVED';
      }
      result.set(bookingId, {
        channel: {
          id: isChannelBooking ? Number(booking.channel_id) : null,
          code: (isChannelBooking ? booking.channel_code : booking.source_code) as string | null,
          nameAr: (isChannelBooking ? booking.channel_name_ar : booking.source_name_ar) as string | null,
          nameEn: (isChannelBooking ? booking.channel_name_en : booking.source_name_en) as string | null,
          sourceCode: booking.source_code as string | null,
          sourceNameAr: booking.source_name_ar as string | null,
          sourceNameEn: booking.source_name_en as string | null,
          isChannel: isChannelBooking,
          collectionMode: isChannelBooking
            ? (booking.collection_mode === 'PROPERTY_COLLECTED' ? 'PROPERTY_COLLECTED' : 'CHANNEL_COLLECTED')
            : 'PROPERTY_COLLECTED',
          settlementMode: isChannelBooking ? ((booking.channel_settlement_mode as 'MONTHLY' | 'PER_RESERVATION' | null) ?? null) : null,
          settlementStatus,
          channelGross,
          channelCommission,
          channelNetReceivable,
          channelReceived,
          channelOutstanding,
          currency
        },
        stays: badges
      });
    }
  }
  return result;
}

/**
 * Guest credit (migration 041): how much of a NEWLY approved inbound
 * payment (base currency) is overpayment — i.e. how much of it must
 * become the guest's credit (2304) instead of shrinking the guest
 * receivable. Computed BEFORE the payment is counted as collected:
 * over = max(approved net collected (base) + this payment − total
 * (base), 0), capped at the payment itself. When the total cannot be
 * converted to base (no stored rate) it returns 0 — the payment stays
 * a plain receivable credit, exactly as before (never a 1:1 guess).
 */
export async function computeNewOverpaymentBase(db: Db, bookingId: number, extraBaseAmount: number): Promise<number> {
  const fin = await getBookingFinancialSummary(db, bookingId);
  const pid = (
    await db.prepare('SELECT property_id FROM bookings WHERE id = ?').get(bookingId) as { property_id: number } | undefined
  )?.property_id;
  if (!pid) return 0;
  const totalConv = await sumInBaseCurrency(db, pid, [{ amount: fin.totalAmount, currency: fin.currency }]);
  if (totalConv.unconvertedCurrencies.length > 0) return 0;
  const over = roundMoney(Math.max(fin.netCollectedBase + roundMoney(extraBaseAmount) - roundMoney(totalConv.total), 0));
  return roundMoney(Math.min(over, roundMoney(extraBaseAmount)));
}

/**
 * Services attached to a booking, aggregated from POSTED folio charges.
 *
 * POS / laundry / tour orders with ROOM_CHARGE billing already post a
 * folio charge (BUFFET / LAUNDRY / TOUR) in operationsRoutes, so the folio
 * is the single source of truth here — aggregating the source tables as
 * well would double-count them. Direct-paid orders never post a folio
 * charge, so they are intentionally not part of the guest folio total.
 */
/**
 * Buffet summary for ONE booking (base currency, buffet only — never the
 * room or the whole folio). total = all non-voided ROOM_CHARGE buffet
 * orders; paid = APPROVED per-order payments linked to those orders
 * (pending-approval payments do NOT reduce it, same rule as the buffet
 * card); remaining = total − paid. Used by the bookings list so the
 * booking card can say "طلبات بوفيه: X — متبقي Y" and link to the
 * buffet card, while the buffet card itself stays buffet-only.
 */
export async function getBookingBuffetSummary(db: Db, bookingId: number) {
  const orders = await db
    .prepare(
      `SELECT po.id, po.total_amount,
         COALESCE((SELECT SUM(CASE WHEN p.direction = 'REFUND' THEN -p.amount ELSE p.amount END) FROM payments p WHERE p.pos_order_id = po.id
           AND p.status = 'APPROVED' AND p.direction IN ('INBOUND', 'REFUND') AND p.gateway_status != 'PENDING_GATEWAY'), 0) AS paid_amount
       FROM pos_orders po
       WHERE po.booking_id = ? AND po.order_type = 'ROOM_CHARGE' AND po.payment_status != 'VOIDED'`
    )
    .all(bookingId) as Array<{ id: number; total_amount: number; paid_amount: number }>;
  const total = roundMoney(orders.reduce((s, o) => s + Number(o.total_amount || 0), 0));
  const paid = roundMoney(orders.reduce((s, o) => s + Number(o.paid_amount || 0), 0));
  return {
    total,
    paid,
    remaining: roundMoney(Math.max(0, total - paid)),
    ordersCount: orders.length
  };
}

export async function getBookingServicesSummary(db: Db, bookingId: number) {
  const rows = await db
    .prepare(
      `SELECT charge_type, description, quantity, unit_price, total_amount, charge_date, status
       FROM folio_charges
       WHERE booking_id = ? AND status = 'POSTED'
         AND charge_type IN ('BUFFET','POS','LAUNDRY','TOUR','EXTRA')
         AND NOT (charge_type = 'EXTRA' AND description LIKE 'نصف يوم%')
         AND NOT (charge_type = 'EXTRA' AND description LIKE 'سرير إضافي%')
       ORDER BY charge_date ASC, id ASC`
    )
    .all(bookingId) as Array<{
    charge_type: string;
    description: string;
    quantity: number;
    unit_price: number;
    total_amount: number;
    charge_date: string;
    status: string;
  }>;

  const defs: Array<{ key: string; labelAr: string; labelEn: string; unitAr: string; unitEn: string; types: string[] }> = [
    { key: 'buffet', labelAr: 'بوفيه ومطعم', labelEn: 'Buffet & Restaurant', unitAr: 'طلب', unitEn: 'order', types: ['BUFFET', 'POS'] },
    { key: 'laundry', labelAr: 'لاندري', labelEn: 'Laundry', unitAr: 'طلب', unitEn: 'order', types: ['LAUNDRY'] },
    { key: 'tours', labelAr: 'رحلات', labelEn: 'Tours', unitAr: 'حجز', unitEn: 'booking', types: ['TOUR'] },
    { key: 'transfers', labelAr: 'نقل', labelEn: 'Transfers', unitAr: 'رحلة', unitEn: 'trip', types: [] },
    { key: 'extras', labelAr: 'خدمات إضافية', labelEn: 'Extra Services', unitAr: 'خدمة', unitEn: 'service', types: ['EXTRA'] }
  ];

  const items = defs.map((d) => {
    const mine = rows.filter((r) => d.types.includes(r.charge_type));
    return {
      key: d.key,
      labelAr: d.labelAr,
      labelEn: d.labelEn,
      count: mine.length,
      unitAr: d.unitAr,
      unitEn: d.unitEn,
      total: roundMoney(mine.reduce((s, r) => s + r.total_amount, 0))
    };
  });

  const details = rows.map((r) => ({
    source:
      r.charge_type === 'LAUNDRY' ? 'laundry' : r.charge_type === 'TOUR' ? 'tours' : r.charge_type === 'EXTRA' ? 'extras' : 'buffet',
    nameAr: r.description,
    quantity: r.quantity,
    unitPrice: r.unit_price,
    total: r.total_amount,
    serviceDate: r.charge_date,
    billingStatusAr: r.status === 'POSTED' ? 'مضافة إلى الفاتورة' : 'بانتظار الموافقة',
    billingStatusEn: r.status === 'POSTED' ? 'Added to folio' : 'Pending approval'
  }));

  return {
    items,
    total: roundMoney(items.reduce((s, i) => s + i.total, 0)),
    details
  };
}

export type BookingGuestPatch = {
  fullName?: string;
  fullNameAr?: string;
  phone?: string;
  email?: string;
  idNumber?: string;
  nationality?: string;
  dateOfBirth?: string;
  address?: string;
  vipLevel?: string;
};

export type BookingStayPatch = Partial<StayInput> & { id?: number };

/**
 * Full booking edit. Never touches the payments table. Every material
 * change writes an Arabic audit entry (message_ar) plus an Arabic
 * stay_history row. A reason is required when dates, room or price change.
 * Callers must run this inside a transaction (the route does).
 */
export async function updateBooking(
  db: Db,
  params: {
    propertyId: number;
    bookingId: number;
    user: AuthUser;
    reason?: string;
    guest?: BookingGuestPatch;
    currency?: string;
    discountType?: 'NONE' | 'PERCENT' | 'FIXED';
    discountValue?: number;
    depositExpected?: number;
    taxExempt?: boolean;
    notes?: string;
    bookingSourceId?: number | null;
    corporateAccountId?: number | null;
    bookingGroupId?: number | null;
    ratePlanId?: number | null;
    halfDayMode?: HalfDayMode;
    /** Daily collection reminders (migration 034). */
    paymentSchedule?: PaymentSchedule;
    reminderIntervalDays?: number;
    payLater?: boolean;
    payLaterNote?: string;
    stays?: BookingStayPatch[];
    /** Base→booking FX rate resolved by the route (1 = booking in base currency). */
    fxRate?: number;
    /** Channel cancellation commission treatment, forwarded when an edit removes a channel stay. */
    commissionTreatment?: 'WAIVED' | 'CHARGED' | 'CHARGED_PARTIAL';
    commissionAmount?: number;
  }
) {
  const pid = params.propertyId;
  const booking = await db
    .prepare('SELECT * FROM bookings WHERE id = ? AND property_id = ?')
    .get(params.bookingId, pid) as
    | {
        id: number;
        booking_number: string;
        primary_guest_id: number;
        currency: string;
        discount_type: string;
        discount_value: number;
        deposit_expected: number;
        tax_exempt: number;
        notes: string;
        half_day_mode: string;
        booking_source_id: number | null;
        corporate_account_id: number | null;
        booking_group_id: number | null;
        rate_plan_id: number | null;
        suite_id: number | null;
        suite_mode: string;
        payment_schedule: string;
        reminder_interval_days: number;
        pay_later: number;
        pay_later_note: string;
      }
    | undefined;
  if (!booking) throw new ReservationError('BOOKING_NOT_FOUND', 'الحجز غير موجود — حدّث الصفحة', 404);
  // Same 2000-char cap as creation (QA 2026-12-27): edit had none,
  // and notes are copied into audit before/after.
  if (params.notes !== undefined && (typeof params.notes !== 'string' || params.notes.length > 2000)) {
    throw new ReservationError('VALIDATION_ERROR', 'ملاحظات الحجز طويلة جدًا — اختصرها في 2000 حرف كحد أقصى');
  }

  const currency = params.currency ? params.currency.toUpperCase() : booking.currency;
  // A currency change re-prices every stay from base rates at the new
  // rate (forceReprice): stored nightly rates are in the OLD currency
  // and would otherwise be kept as-is under the new label. Note the
  // payments already recorded stay in the old booking currency — the
  // summary converts legacy payment amounts via the stored base rate —
  // so changing currency after payments exist is approximate by design.
  const currencyChanged = currency !== booking.currency;

  const existingStays = await db
    .prepare(
      `SELECT s.*, r.room_number FROM stays s JOIN rooms r ON r.id = s.room_id
       WHERE s.booking_id = ? ORDER BY s.id ASC`
    )
    .all(params.bookingId) as Array<StayRow & { room_number: string }>;
  const staysById = new Map(existingStays.map((s) => [s.id, s]));
  const modeFlags = params.halfDayMode ? halfDayFlagsFromMode(params.halfDayMode) : null;

  // --- Reason is mandatory for date / room / price changes. ---
  let needsReason = false;
  if (params.stays) {
    for (const entry of params.stays) {
      if (entry.id) {
        const old = staysById.get(entry.id);
        if (!old) throw new ReservationError('STAY_NOT_FOUND', 'الإقامة غير موجودة — حدّث الصفحة وحاول تاني', 404);
        const hdBefore = entry.halfDayBefore ?? modeFlags?.before;
        const hdAfter = entry.halfDayAfter ?? modeFlags?.after;
        if (
          (entry.roomId && entry.roomId !== old.room_id) ||
          (entry.checkInDate && entry.checkInDate !== old.check_in_date) ||
          (entry.checkOutDate && entry.checkOutDate !== old.check_out_date) ||
          (entry.nightlyRateOverride !== undefined && entry.nightlyRateOverride !== old.nightly_rate) ||
          (entry.ratePlanId !== undefined && entry.ratePlanId !== old.rate_plan_id) ||
          (hdBefore !== undefined && hdBefore !== Boolean(old.half_day_before)) ||
          (hdAfter !== undefined && hdAfter !== Boolean(old.half_day_after)) ||
          // An explicit half-day amount is a price change.
          entry.halfDayAmount !== undefined ||
          entry.halfDayBeforeAmount !== undefined ||
          entry.halfDayAfterAmount !== undefined ||
          (entry.extraBeds !== undefined && normalizeExtraBeds(entry.extraBeds) !== normalizeExtraBeds(old.extra_beds ?? 0))
        ) {
          needsReason = true;
        }
      } else {
        // A new stay adds a room and a price.
        needsReason = true;
      }
    }
    const listedIds = new Set(params.stays.filter((s) => s.id).map((s) => s.id as number));
    for (const old of existingStays) {
      if ((old.status === 'CONFIRMED' || old.status === 'TENTATIVE') && !listedIds.has(old.id)) needsReason = true;
    }
  }
  if (needsReason && !params.reason?.trim()) {
    throw new ReservationError(
      'REASON_REQUIRED',
      'سبب التعديل مطلوب عند تغيير التواريخ أو الغرفة أو السعر',
      400
    );
  }

  // --- Validation. ---
  if (params.currency) {
    const active = await getActiveCurrencies(db, pid);
    if (!active.includes(currency)) {
      throw new ReservationError('INVALID_CURRENCY', `العملة ${currency} غير مدعومة`, 400);
    }
  }

  // Discount permission (design §5.3 — same rule as createBooking): a
  // change to the booking discount needs `reservations.discount`. The
  // receptionist does not hold it, so a discount edit is refused with
  // 403 — it is NOT routed to an approval request.
  const discountChanged =
    (params.discountType !== undefined && params.discountType !== booking.discount_type) ||
    (params.discountValue !== undefined && roundMoney(params.discountValue) !== roundMoney(booking.discount_value));
  if (discountChanged && !params.user.permissions.includes('reservations.discount')) {
    throw new ReservationError(
      'DISCOUNT_PERMISSION_REQUIRED',
      'تغيير الخصم من صلاحيات المدير — لا تملك صلاحية reservations.discount',
      403
    );
  }
  // Same discount/deposit guards as createBooking (QA 2026-12-25):
  // the edit path used to accept PERCENT 150 (discountAmount larger
  // than the gross), NaN (stored as NULL) and sub-piastre values.
  if (params.discountType !== undefined && !['NONE', 'PERCENT', 'FIXED'].includes(params.discountType)) {
    throw new ReservationError('INVALID_DISCOUNT', 'نوع الخصم غير صحيح', 400);
  }
  if (params.discountValue !== undefined) {
    const dv = assertSaneMoney(params.discountValue, 'قيمة الخصم');
    const effectiveType = params.discountType ?? booking.discount_type;
    if (effectiveType === 'PERCENT' && dv > 100) {
      throw new ReservationError('INVALID_DISCOUNT', 'نسبة الخصم لا يمكن أن تتجاوز 100%', 400);
    }
    params = { ...params, discountValue: dv };
  } else if (params.discountType === 'PERCENT' && Number(booking.discount_value || 0) > 100) {
    throw new ReservationError('INVALID_DISCOUNT', 'نسبة الخصم لا يمكن أن تتجاوز 100%', 400);
  }
  // QA28 roles: FIXED discount above the booking gross was stored
  // verbatim on edit too — reject against live stays + posted charges.
  {
    const effType = params.discountType ?? booking.discount_type;
    const effValue = params.discountValue !== undefined ? Number(params.discountValue) : Number(booking.discount_value || 0);
    if (effType === 'FIXED' && effValue > 0) {
      const grossRow = await db.prepare(
        `SELECT COALESCE(SUM(total_room_amount + COALESCE(half_day_amount,0) + COALESCE(extra_bed_amount,0)), 0) AS g
         FROM stays WHERE booking_id = ? AND property_id = ? AND status NOT IN ('CANCELLED','NO_SHOW')`
      ).get(params.bookingId, pid) as { g: number };
      const chargesRow = await db.prepare(
        `SELECT COALESCE(SUM(total_amount), 0) AS t FROM folio_charges
         WHERE booking_id = ? AND property_id = ? AND status = 'POSTED' AND charge_type NOT IN ('ROOM','ADJUSTMENT','DISCOUNT')`
      ).get(params.bookingId, pid) as { t: number };
      const gross = roundMoney(Number(grossRow?.g || 0) + Math.max(0, Number(chargesRow?.t || 0)));
      if (roundMoney(effValue) > gross + 0.01) {
        throw new ReservationError(
          'DISCOUNT_EXCEEDS_TOTAL',
          `الخصم الثابت (${roundMoney(effValue)}) أكبر من إجمالي الحجز (${gross}) — الخصم لا يمكن أن يتجاوز الإجمالي، راجع قيمة الخصم`,
          400
        );
      }
    }
  }
  // QA28 role-tampering: shortening / discounting / removing a stay
  // AFTER approved collection silently created an overpayment the
  // receptionist could pocket (collect 3 nights, shorten to 1).
  // A reduction that drops the booking total below the approved net
  // collected is a money correction — hotel manager / system admin
  // only; everyone else refunds through the approved refund path.
  if (!['HOTEL_MANAGER', 'SYSTEM_ADMIN'].includes(params.user.roleCode)) {
    const collRow = await db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN direction = 'INBOUND' THEN COALESCE(amount_booking_currency, amount)
                                 WHEN direction = 'REFUND' THEN -COALESCE(amount_booking_currency, amount)
                                 ELSE 0 END), 0) AS collected
       FROM payments WHERE booking_id = ? AND property_id = ? AND status = 'APPROVED'`
    ).get(params.bookingId, pid) as { collected: number };
    const collected = roundMoney(Number(collRow?.collected || 0));
    if (collected > 0.005) {
      const nightsOf = (ci?: string, co?: string) =>
        ci && co ? Math.max(0, Math.round((Date.parse(co) - Date.parse(ci)) / 86400000)) : 0;
      const effDiscountType = params.discountType ?? booking.discount_type;
      const effDiscountValue = params.discountValue !== undefined ? Number(params.discountValue) : Number(booking.discount_value || 0);
      let reduction = false;
      const oldDiscAmt = booking.discount_type === 'PERCENT'
        ? Number(booking.discount_value || 0) : booking.discount_type === 'FIXED' ? Number(booking.discount_value || 0) : 0;
      if (discountChanged && effDiscountType !== 'NONE' && effDiscountValue > oldDiscAmt) reduction = true;
      let approxGross = 0;
      if (params.stays) {
        const listed = new Set(params.stays.filter((s) => s.id).map((s) => s.id as number));
        for (const old of existingStays) {
          if ((old.status === 'CONFIRMED' || old.status === 'TENTATIVE') && !listed.has(old.id)) reduction = true;
        }
        for (const entry of params.stays) {
          const old = entry.id ? staysById.get(entry.id) : undefined;
          const ci = entry.checkInDate || old?.check_in_date;
          const co = entry.checkOutDate || old?.check_out_date;
          const rate = entry.nightlyRateOverride !== undefined && entry.nightlyRateOverride !== null
            ? Number(entry.nightlyRateOverride) : Number(old?.nightly_rate || 0);
          if (old && nightsOf(ci, co) < nightsOf(old.check_in_date, old.check_out_date)) reduction = true;
          if (old && rate < Number(old.nightly_rate || 0) - 0.005) reduction = true;
          const entryTotal = (entry as { totalRoomAmount?: unknown }).totalRoomAmount;
          approxGross += entryTotal !== undefined && entryTotal !== null
            ? Number(entryTotal) : nightsOf(ci, co) * rate;
        }
      } else {
        approxGross = existingStays
          .filter((s) => s.status === 'CONFIRMED' || s.status === 'TENTATIVE' || s.status === 'CHECKED_IN')
          .reduce((sum, s) => sum + Number(s.total_room_amount || 0), 0);
      }
      const chargesRow = await db.prepare(
        `SELECT COALESCE(SUM(total_amount), 0) AS t FROM folio_charges
         WHERE booking_id = ? AND property_id = ? AND status = 'POSTED'`
      ).get(params.bookingId, pid) as { t: number };
      let approxTotal = approxGross + Number(chargesRow?.t || 0);
      if (effDiscountType === 'PERCENT') approxTotal -= (approxGross * effDiscountValue) / 100;
      else if (effDiscountType === 'FIXED') approxTotal -= effDiscountValue;
      if (reduction && roundMoney(approxTotal) < collected - 0.005) {
        throw new ReservationError(
          'COLLECTED_EXCEEDS_NEW_TOTAL',
          `تم تحصيل ${collected} ${booking.currency} معتمدًا على هذا الحجز — تقصير الإقامة أو زيادة الخصم بما ينزل الإجمالي (${roundMoney(approxTotal)}) عن المحصّل تصحيح مالي يحتاج مدير الفندق، أو استردادًا معتمدًا أولًا`,
          409
        );
      }
    }
  }
  if (params.depositExpected !== undefined) {
    params = { ...params, depositExpected: assertSaneMoney(params.depositExpected, 'العربون المتوقع') };
  }

  const auditAr = async (
    action: string,
    entityType: string,
    entityId: number,
    entityLabel: string,
    messageAr: string,
    before?: unknown,
    after?: unknown
  ) => {
    await writeArabicAuditLog(db, {
      propertyId: pid,
      userId: params.user.id,
      username: params.user.username,
      action,
      entityType,
      entityId,
      entityLabel,
      messageAr,
      reason: params.reason || '',
      before,
      after
    });
  };
  const stayHistoryAr = async (stayId: number, details: string, oldData?: unknown, newData?: unknown) => {
    await db.prepare(
      `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, old_data_json, new_data_json, performed_by)
       VALUES (?, ?, ?, 'MODIFIED', ?, ?, ?, ?)`
    ).run(
      pid,
      params.bookingId,
      stayId,
      details,
      oldData !== undefined ? JSON.stringify(oldData) : null,
      newData !== undefined ? JSON.stringify(newData) : null,
      params.user.id
    );
  };

  // --- Primary guest. ---
  if (params.guest) {
    const g = params.guest;
    const guestCols: Array<[string, string | number]> = [];
    if (g.fullName !== undefined) guestCols.push(['full_name', g.fullName]);
    if (g.fullNameAr !== undefined) guestCols.push(['full_name_ar', g.fullNameAr]);
    if (g.phone !== undefined) guestCols.push(['phone', g.phone]);
    if (g.email !== undefined) guestCols.push(['email', g.email]);
    if (g.idNumber !== undefined) guestCols.push(['id_number', g.idNumber]);
    if (g.nationality !== undefined) guestCols.push(['nationality', g.nationality]);
    if (g.dateOfBirth !== undefined) guestCols.push(['date_of_birth', g.dateOfBirth]);
    if (g.address !== undefined) guestCols.push(['address', g.address]);
    if (g.vipLevel !== undefined) {
      // Guest flags are manager-only (migration 049): a receptionist
      // editing a booking cannot promote the guest to VIP — the edit
      // modal never sends vipLevel, so reception is unaffected.
      if (!params.user.permissions.includes('approvals.view')) {
        throw new ReservationError('FORBIDDEN', 'تعيين مستوى VIP صلاحية مدير فقط', 403);
      }
      guestCols.push(['vip_level', g.vipLevel]);
    }
    if (guestCols.length > 0) {
      await db.prepare(
        `UPDATE guests SET ${guestCols.map(([c]) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`
      ).run(...guestCols.map(([, v]) => v), nowSql(), booking.primary_guest_id);
      await auditAr(
        'GUEST_UPDATED',
        'BOOKING',
        params.bookingId,
        booking.booking_number,
        `تم تحديث بيانات النزيل الأساسي للحجز ${booking.booking_number}`
      );
    }
  }

  // --- Booking-level fields, with an Arabic audit line per change. ---
  const bookingSets: string[] = [];
  const bookingVals: Array<string | number | boolean | null> = [];
  const setField = (col: string, val: string | number | boolean | null) => {
    bookingSets.push(`${col} = ?`);
    bookingVals.push(val);
  };
  if (params.currency && params.currency.toUpperCase() !== booking.currency) {
    setField('currency', currency);
    await auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تغيير عملة الحجز من ${booking.currency} إلى ${currency}`,
      { currency: booking.currency },
      { currency }
    );
  }
  if (params.discountType !== undefined && params.discountType !== booking.discount_type) {
    setField('discount_type', params.discountType);
  }
  if (params.discountValue !== undefined && roundMoney(params.discountValue) !== roundMoney(booking.discount_value)) {
    setField('discount_value', roundMoney(params.discountValue));
  }
  if (
    (params.discountType !== undefined && params.discountType !== booking.discount_type) ||
    (params.discountValue !== undefined && roundMoney(params.discountValue) !== roundMoney(booking.discount_value))
  ) {
    const dt = params.discountType ?? booking.discount_type;
    const dv = params.discountValue ?? booking.discount_value;
    const desc = dt === 'PERCENT' ? `خصم ${dv}%` : dt === 'FIXED' ? `خصم ${dv} ${currency}` : 'بدون خصم';
    await auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تعديل الخصم إلى: ${desc}`,
      { discountType: booking.discount_type, discountValue: booking.discount_value },
      { discountType: dt, discountValue: dv }
    );
  }
  if (params.depositExpected !== undefined && roundMoney(params.depositExpected) !== roundMoney(booking.deposit_expected)) {
    setField('deposit_expected', roundMoney(params.depositExpected));
    await auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تعديل العربون المتوقع من ${booking.deposit_expected} إلى ${roundMoney(params.depositExpected)} ${currency}`,
      { depositExpected: booking.deposit_expected },
      { depositExpected: roundMoney(params.depositExpected) }
    );
  }
  if (params.taxExempt !== undefined && (params.taxExempt ? true : false) !== Boolean(booking.tax_exempt)) {
    setField('tax_exempt', params.taxExempt ? true : false);
    await auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      params.taxExempt ? 'تم إيقاف الضريبة ورسوم الخدمة للحجز' : 'تمت إضافة الضريبة ورسوم الخدمة للحجز'
    );
  }
  if (params.notes !== undefined && params.notes !== booking.notes) {
    setField('notes', params.notes);
    await auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تعديل ملاحظات الحجز ${booking.booking_number}`,
      { notes: booking.notes },
      { notes: params.notes }
    );
  }
  if (params.bookingSourceId !== undefined && params.bookingSourceId !== booking.booking_source_id) {
    setField('booking_source_id', params.bookingSourceId);
    const src = params.bookingSourceId
      ? (await db.prepare('SELECT name_ar FROM booking_sources WHERE id = ?').get(params.bookingSourceId) as
          | { name_ar: string }
          | undefined)
      : undefined;
    await auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تغيير مصدر الحجز ${booking.booking_number} إلى ${src?.name_ar || '—'}`,
      { bookingSourceId: booking.booking_source_id },
      { bookingSourceId: params.bookingSourceId }
    );
  }
  if (params.corporateAccountId !== undefined && params.corporateAccountId !== booking.corporate_account_id) {
    setField('corporate_account_id', params.corporateAccountId);
    const corp = params.corporateAccountId
      ? (await db.prepare('SELECT name FROM corporate_accounts WHERE id = ?').get(params.corporateAccountId) as
          | { name: string }
          | undefined)
      : undefined;
    await auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تغيير الحساب الشركي للحجز ${booking.booking_number} إلى ${corp?.name || '—'}`,
      { corporateAccountId: booking.corporate_account_id },
      { corporateAccountId: params.corporateAccountId }
    );
  }
  if (params.bookingGroupId !== undefined && params.bookingGroupId !== booking.booking_group_id) {
    setField('booking_group_id', params.bookingGroupId);
    const grp = params.bookingGroupId
      ? (await db.prepare('SELECT group_name FROM booking_groups WHERE id = ?').get(params.bookingGroupId) as
          | { group_name: string }
          | undefined)
      : undefined;
    await auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تغيير مجموعة الحجز ${booking.booking_number} إلى ${grp?.group_name || '—'}`,
      { bookingGroupId: booking.booking_group_id },
      { bookingGroupId: params.bookingGroupId }
    );
  }
  if (params.ratePlanId !== undefined && params.ratePlanId !== booking.rate_plan_id) {
    setField('rate_plan_id', params.ratePlanId);
    const rp = params.ratePlanId
      ? (await db.prepare('SELECT name_ar FROM rate_plans WHERE id = ?').get(params.ratePlanId) as
          | { name_ar: string }
          | undefined)
      : undefined;
    await auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تغيير خطة الأسعار للحجز ${booking.booking_number} إلى ${rp?.name_ar || '—'}`,
      { ratePlanId: booking.rate_plan_id },
      { ratePlanId: params.ratePlanId }
    );
  }
  if (params.halfDayMode && params.halfDayMode !== booking.half_day_mode) {
    setField('half_day_mode', params.halfDayMode);
    await auditAr(
      'BOOKING_UPDATED',
      'BOOKING',
      params.bookingId,
      booking.booking_number,
      `تم تغيير نصف اليوم إلى: ${halfDayModeLabel(params.halfDayMode)}`,
      { halfDayMode: booking.half_day_mode },
      { halfDayMode: params.halfDayMode }
    );
  }
  // --- Payment schedule + reminder rhythm + trusted pay-later (migration 034). ---
  if (params.paymentSchedule !== undefined) {
    const schedule = normalizePaymentSchedule(params.paymentSchedule);
    if (schedule !== booking.payment_schedule) {
      setField('payment_schedule', schedule);
      await auditAr(
        'BOOKING_UPDATED',
        'BOOKING',
        params.bookingId,
        booking.booking_number,
        `تم تغيير طريقة الدفع إلى: ${schedule === 'PER_DAY' ? 'دفع يومي' : schedule === 'DEPOSIT_BALANCE' ? 'عربون + باقي' : 'دفع كامل'}`,
        { paymentSchedule: booking.payment_schedule },
        { paymentSchedule: schedule }
      );
    }
  }
  if (params.reminderIntervalDays !== undefined) {
    const interval = clampReminderInterval(params.reminderIntervalDays);
    if (interval !== Number(booking.reminder_interval_days ?? 1)) {
      setField('reminder_interval_days', interval);
      await auditAr(
        'BOOKING_UPDATED',
        'BOOKING',
        params.bookingId,
        booking.booking_number,
        `تم تغيير التذكير بالتحصيل إلى كل ${interval} يوم`,
        { reminderIntervalDays: booking.reminder_interval_days },
        { reminderIntervalDays: interval }
      );
    }
  }
  if (params.payLater !== undefined) {
    const payLater = params.payLater ? true : false;
    const note = params.payLater && params.payLaterNote ? params.payLaterNote.trim() : '';
    if (payLater !== Boolean(booking.pay_later ?? false) || note !== String(booking.pay_later_note ?? '')) {
      setField('pay_later', payLater);
      setField('pay_later_note', note);
      await auditAr(
        'BOOKING_UPDATED',
        'BOOKING',
        params.bookingId,
        booking.booking_number,
        payLater ? `تم تمييز الحجز كدفع آجل: ${note || 'بدون ملاحظة'}` : 'تم إلغاء تمييز الحجز كدفع آجل',
        { payLater: booking.pay_later },
        { payLater }
      );
    }
  }
  if (bookingSets.length > 0) {
    await db.prepare(`UPDATE bookings SET ${bookingSets.join(', ')}, updated_at = ? WHERE id = ?`).run(
      ...bookingVals,
      nowSql(),
      params.bookingId
    );
  }

  // --- Stays: update existing, add new, cancel removed CONFIRMED stays. ---
  const addedStayIds = new Set<number>();
  if (params.stays) {
    for (const entry of params.stays) {
      if (entry.id) {
        const old = staysById.get(entry.id)!;
        // Whole-suite integrity: the suite's rooms are fixed as a unit.
        // A single room cannot be swapped out, and the dates of one stay
        // move the whole suite (propagated below, after this stay is saved).
        if (booking.suite_mode === 'WHOLE' && entry.roomId !== undefined && entry.roomId !== old.room_id) {
          throw new ReservationError(
            'SUITE_ROOM_CHANGE_NOT_ALLOWED',
            'لا يمكن تبديل غرفة من حجز سويت كامل — ألغِ الحجز وأنشئ حجزاً جديداً',
            409
          );
        }
        const hdBefore = entry.halfDayBefore ?? modeFlags?.before;
        const hdAfter = entry.halfDayAfter ?? modeFlags?.after;
        // Tax toggle: a tax-only edit must reprice the stay — the booking
        // tax_exempt flag was already written above, so updateStayCore
        // reprices with the new flag. Only stays updateStayCore can
        // handle (CONFIRMED / CHECKED_IN); CANCELLED / CHECKED_OUT stays
        // are never repriced here.
        const taxChanged =
          params.taxExempt !== undefined &&
          (params.taxExempt ? true : false) !== Boolean(booking.tax_exempt) &&
          (old.status === 'CONFIRMED' || old.status === 'TENTATIVE' || old.status === 'CHECKED_IN');
        const hasChange =
          (entry.roomId !== undefined && entry.roomId !== old.room_id) ||
          (entry.checkInDate !== undefined && entry.checkInDate !== old.check_in_date) ||
          (entry.checkOutDate !== undefined && entry.checkOutDate !== old.check_out_date) ||
          (entry.nightlyRateOverride !== undefined && entry.nightlyRateOverride !== old.nightly_rate) ||
          (entry.ratePlanId !== undefined && entry.ratePlanId !== old.rate_plan_id) ||
          (entry.adults !== undefined && entry.adults !== old.adults) ||
          (entry.children !== undefined && entry.children !== old.children) ||
          (hdBefore !== undefined && hdBefore !== Boolean(old.half_day_before)) ||
          (hdAfter !== undefined && hdAfter !== Boolean(old.half_day_after)) ||
          // An explicit half-day amount is a price change (the gate
          // strips below-default amounts for non-admins; a raise or an
          // equal amount flows through here).
          entry.halfDayAmount !== undefined ||
          entry.halfDayBeforeAmount !== undefined ||
          entry.halfDayAfterAmount !== undefined ||
          (entry.extraBeds !== undefined && normalizeExtraBeds(entry.extraBeds) !== normalizeExtraBeds(old.extra_beds ?? 0)) ||
          taxChanged ||
          // Currency change: every stay must be re-priced in the new
          // currency (see currencyChanged above).
          currencyChanged;
        if (!hasChange) continue;

        const res = await updateStayCore(db, {
          propertyId: pid,
          stayId: entry.id,
          newRoomId: entry.roomId,
          newCheckInDate: entry.checkInDate,
          newCheckOutDate: entry.checkOutDate,
          newAdults: entry.adults,
          newChildren: entry.children,
          newNightlyRateOverride: entry.nightlyRateOverride,
          newRatePlanId: entry.ratePlanId,
          halfDayBefore: hdBefore,
          halfDayAfter: hdAfter,
          halfDayAmount: entry.halfDayAmount,
          halfDayBeforeAmount: entry.halfDayBeforeAmount,
          halfDayAfterAmount: entry.halfDayAfterAmount,
          extraBeds: entry.extraBeds,
          reason: params.reason,
          user: params.user,
          fxRate: params.fxRate ?? 1,
          forceReprice: currencyChanged,
          refreshTaxPolicy: taxChanged
        });

        const messages: string[] = [];
        if (res.targetRoomId !== old.room_id) {
          messages.push(`تم تغيير الغرفة من ${old.room_number} إلى ${res.newRoom.room_number}`);
        }
        if (res.targetIn !== old.check_in_date) {
          messages.push(`تم تعديل تاريخ الوصول من ${old.check_in_date} إلى ${res.targetIn}`);
        }
        if (res.targetOut !== old.check_out_date) {
          messages.push(`تم تعديل تاريخ المغادرة من ${old.check_out_date} إلى ${res.targetOut}`);
        }
        if (res.pricing.nightlyRate !== old.nightly_rate) {
          messages.push(`تم تعديل سعر الليلة من ${old.nightly_rate} إلى ${res.pricing.nightlyRate} ${currency}`);
        }
        if (res.targetHdBefore !== Boolean(old.half_day_before) || res.targetHdAfter !== Boolean(old.half_day_after)) {
          const mode: HalfDayMode =
            res.targetHdBefore && res.targetHdAfter ? 'BOTH' : res.targetHdBefore ? 'BEFORE' : res.targetHdAfter ? 'AFTER' : 'NONE';
          messages.push(`تم تغيير نصف اليوم إلى: ${halfDayModeLabel(mode)}`);
        }
        if (res.targetExtraBeds !== normalizeExtraBeds(old.extra_beds ?? 0)) {
          messages.push(
            res.targetExtraBeds > 0
              ? `تم تعديل الأسرّة الإضافية إلى ${res.targetExtraBeds} سرير بقيمة ${res.extraBedAmount} ${currency}`
              : 'تم إلغاء الأسرّة الإضافية'
          );
        }
        if (res.targetAdults !== old.adults || res.targetChildren !== old.children) {
          messages.push(`تم تعديل عدد النزلاء إلى ${res.targetAdults} بالغ و ${res.targetChildren} طفل`);
        }
        for (const msg of messages) {
          await auditAr('STAY_MODIFIED', 'STAY', entry.id, old.stay_number, msg, {
            room: old.room_number,
            in: old.check_in_date,
            out: old.check_out_date,
            nightlyRate: old.nightly_rate
          });
          await stayHistoryAr(entry.id, msg, {
            roomId: old.room_id,
            checkInDate: old.check_in_date,
            checkOutDate: old.check_out_date,
            total: old.total_room_amount
          });
        }

        // Whole-suite booking: a date change moves the ENTIRE suite, so
        // every sibling suite stay is moved to the same dates (and
        // repriced with its frozen suite split rate). A suite is one unit.
        if (
          booking.suite_mode === 'WHOLE' &&
          booking.suite_id &&
          (res.targetIn !== old.check_in_date || res.targetOut !== old.check_out_date)
        ) {
          const siblings = await db
            .prepare(
              `SELECT s.*, r.room_number FROM stays s JOIN rooms r ON r.id = s.room_id
               WHERE s.booking_id = ? AND s.suite_id = ? AND s.id != ? AND s.status IN ('CONFIRMED','TENTATIVE')`
            )
            .all(params.bookingId, booking.suite_id, entry.id) as Array<StayRow & { room_number: string }>;
          for (const sib of siblings) {
            const sibRes = await updateStayCore(db, {
              propertyId: pid,
              stayId: sib.id,
              newCheckInDate: res.targetIn,
              newCheckOutDate: res.targetOut,
              halfDayBefore: res.targetHdBefore,
              halfDayAfter: res.targetHdAfter,
              reason: params.reason,
              user: params.user,
              fxRate: params.fxRate ?? 1,
              forceReprice: currencyChanged,
              refreshTaxPolicy: taxChanged
            });
            const sibMsg = `تم تعديل تواريخ إقامة السويت الكامل (غرفة ${sib.room_number}) من ${sib.check_in_date} → ${sib.check_out_date} إلى ${sibRes.targetIn} → ${sibRes.targetOut}`;
            await auditAr('STAY_MODIFIED', 'STAY', sib.id, sib.stay_number, sibMsg, {
              room: sib.room_number,
              in: sib.check_in_date,
              out: sib.check_out_date
            });
            await stayHistoryAr(sib.id, sibMsg, { checkInDate: sib.check_in_date, checkOutDate: sib.check_out_date });
          }
        }
      } else {
        // New stay, created like createBooking.
        if (booking.suite_mode === 'WHOLE') {
          throw new ReservationError(
            'SUITE_ADD_ROOM_NOT_ALLOWED',
            'لا يمكن إضافة غرفة إلى حجز سويت كامل — غرف السويت ثابتة',
            409
          );
        }
        if (!entry.roomId || !entry.checkInDate || !entry.checkOutDate) {
          throw new ReservationError('STAYS_REQUIRED', 'الغرفة وتاريخ الوصول والمغادرة مطلوبة للإقامة الجديدة', 400);
        }
        const hdBefore = entry.halfDayBefore ?? modeFlags?.before ?? false;
        const hdAfter = entry.halfDayAfter ?? modeFlags?.after ?? false;
        validateDateRange(entry.checkInDate, entry.checkOutDate);
        const newOcc = normalizeOccupancy(entry.adults, entry.children);
        await assertRoomCapacity(db, pid, entry.roomId, newOcc.adults, newOcc.children, entry.extraBeds ?? 0);
        for (const gid of entry.guestIds || []) await assertGuestExists(db, pid, gid);
        await checkRoomOverlap(db, pid, entry.roomId, entry.checkInDate, entry.checkOutDate, undefined, hdBefore, hdAfter);
        const room = await db
          .prepare('SELECT id, room_type_id, room_number, status FROM rooms WHERE id = ?')
          .get(entry.roomId) as { id: number; room_type_id: number; room_number: string; status: string };
        const pricing = await calculateStayPricing(
          db,
          pid,
          entry.roomId,
          entry.ratePlanId ?? params.ratePlanId ?? booking.rate_plan_id,
          entry.checkInDate,
          entry.checkOutDate,
          entry.nightlyRateOverride,
          Boolean(params.taxExempt ?? booking.tax_exempt),
          params.fxRate ?? 1
        );
        // Explicit half-day amounts (reference edit model) win over the
        // derived default — resolved against the stay's priced nightly
        // rate, exactly like createBooking.
        const stayHalfDayAmount = resolveExplicitHalfDayAmount({
          nightlyRate: pricing.nightlyRate,
          percent: await getHalfDayPercent(db, pid),
          before: hdBefore,
          after: hdAfter,
          halfDayAmount: entry.halfDayAmount,
          halfDayBeforeAmount: entry.halfDayBeforeAmount,
          halfDayAfterAmount: entry.halfDayAfterAmount
        });
        const newExtraBed = await resolveExtraBed(db, pid, {
          beds: normalizeExtraBeds(entry.extraBeds),
          nights: pricing.nights,
          fxRate: params.fxRate ?? 1
        });
        const stayNumber = `${booking.booking_number.replace('BK', 'ST')}-${existingStays.length + 1}`;
        // Extension nights (design §7.8): an added stay may be DIRECT
        // (channelId null, PROPERTY_COLLECTED, extension_of_stay_id set)
        // on a channel booking — its nights never enter the channel
        // statement and carry no commission.
        const newStayChannelId = entry.channelId !== undefined ? entry.channelId : (booking as { channel_id?: number | null }).channel_id ?? null;
        if (entry.extensionOfStayId) {
          const parent = await db.prepare('SELECT id FROM stays WHERE id=? AND booking_id=? AND property_id=?').get(Number(entry.extensionOfStayId), params.bookingId, pid);
          if (!parent) throw new ReservationError('EXTENSION_PARENT_MISMATCH', 'إقامة التمديد الأصلية لا تخص هذا الحجز', 409);
        }
        const newStayMode: 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED' = entry.extensionOfStayId ? 'PROPERTY_COLLECTED' : (entry.collectionMode
          || (newStayChannelId ? ((booking as { collection_mode?: string }).collection_mode as 'CHANNEL_COLLECTED' | 'PROPERTY_COLLECTED' || 'CHANNEL_COLLECTED') : 'PROPERTY_COLLECTED'));
        const newStayIsChannel = Boolean(newStayChannelId) && newStayMode === 'CHANNEL_COLLECTED' && !entry.extensionOfStayId;
        const newStayChannel = newStayChannelId ? await getChannelById(db, pid, newStayChannelId) : undefined;
        const newStayMoney = newStayIsChannel && newStayChannel
          ? computeChannelMoney(pricing.subtotalRoom + stayHalfDayAmount + newExtraBed.amount, newStayChannel.commission_rate)
          : { gross: 0, commission: 0, net: 0 };
        // Frozen standard rate (migration 042): same rule as createBooking
        // (channel rate for a channel stay, direct standard otherwise —
        // never the explicit override).
        const newStayBaseRate = await computeStandardNightlyRate(db, pid, {
          roomId: entry.roomId,
          ratePlanId: entry.ratePlanId ?? params.ratePlanId ?? booking.rate_plan_id,
          checkInDate: entry.checkInDate,
          checkOutDate: entry.checkOutDate,
          taxExempt: Boolean(params.taxExempt ?? booking.tax_exempt),
          fxRate: params.fxRate ?? 1,
          channelId: newStayIsChannel && newStayChannel ? newStayChannel.id : null,
          roomTypeId: room.room_type_id
        });
        const stayRes = await db
          .prepare(
            `INSERT INTO stays (
              property_id, booking_id, stay_number, room_id, room_type_id, rate_plan_id, meal_plan,
              check_in_date, check_out_date, adults, children, nightly_rate, base_nightly_rate, subtotal_room,
              tax_amount, service_charge_amount, city_tax_amount, total_room_amount, half_day_before, half_day_after,
              half_day_amount, extra_beds, extra_bed_price, extra_bed_amount, status, notes, collection_mode, extension_of_stay_id,
              channel_gross, channel_commission, channel_commission_rate, channel_net_receivable,
              seasonal_breakdown_json, seasonal_adjustment_amount,
              tax_rate_snapshot, service_rate_snapshot, city_tax_rate_snapshot, half_day_percent_snapshot,
              cancel_free_days_snapshot, cancel_fee_nights_snapshot, no_show_fee_nights_snapshot,
              channel_commission_rate_snapshot
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            pid,
            params.bookingId,
            stayNumber,
            entry.roomId,
            room.room_type_id,
            entry.ratePlanId ?? params.ratePlanId ?? booking.rate_plan_id,
            pricing.mealPlan,
            entry.checkInDate,
            entry.checkOutDate,
            normalizeOccupancy(entry.adults, entry.children).adults,
            normalizeOccupancy(entry.adults, entry.children).children,
            pricing.nightlyRate,
            newStayBaseRate,
            pricing.subtotalRoom,
            pricing.taxAmount,
            pricing.serviceCharge,
            pricing.cityTaxAmount ?? 0,
            pricing.totalRoomAmount,
            hdBefore ? true : false,
            hdAfter ? true : false,
            stayHalfDayAmount,
            normalizeExtraBeds(entry.extraBeds),
            newExtraBed.price,
            newExtraBed.amount,
            // A stay added to a tentative booking is tentative too;
            // syncBookingStatus at the end re-derives the booking.
            (booking as { status?: string }).status === 'TENTATIVE' ? 'TENTATIVE' : 'CONFIRMED',
            entry.notes || '',
            newStayMode,
            entry.extensionOfStayId ? Number(entry.extensionOfStayId) : null,
            newStayMoney.gross,
            newStayMoney.commission,
            newStayIsChannel && newStayChannel ? newStayChannel.commission_rate : 0,
            newStayMoney.net,
            seasonalFreezeValues(pricing).breakdownJson,
            seasonalFreezeValues(pricing).adjustmentAmount,
            ...(await (async () => {
              const snap = await currentPolicySnapshot(db, pid);
              return [snap.taxRate, snap.serviceRate, snap.cityTaxRate, snap.halfDayPercent,
                snap.cancelFreeDays, snap.cancelFeeNights, snap.noShowFeeNights,
                newStayIsChannel && newStayChannel ? newStayChannel.commission_rate : null];
            })())
          );
        const newStayId = Number(stayRes.lastInsertRowid);
        const assignedGuests = entry.guestIds && entry.guestIds.length > 0 ? entry.guestIds : [booking.primary_guest_id];
        for (const [gIdx, gid] of assignedGuests.entries()) {
          await db.prepare('INSERT INTO stay_guests (stay_id, guest_id, is_primary) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(
            newStayId,
            gid,
            gIdx === 0
          );
        }
        if (room.status === 'AVAILABLE' && entry.checkInDate <= formatDateISO()) {
          await db.prepare("UPDATE rooms SET status = 'RESERVED' WHERE id = ?").run(room.id);
        }
        const msg = `تم إضافة مرافق جديد إلى الحجز (غرفة ${room.room_number})`;
        await db.prepare(
          `INSERT INTO stay_history (property_id, booking_id, stay_id, action, details, new_data_json, performed_by)
           VALUES (?, ?, ?, 'CREATED', ?, ?, ?)`
        ).run(
          pid,
          params.bookingId,
          newStayId,
          msg,
          JSON.stringify({ roomId: entry.roomId, checkInDate: entry.checkInDate, checkOutDate: entry.checkOutDate, total: pricing.totalRoomAmount }),
          params.user.id
        );
        await auditAr('STAY_CREATED', 'STAY', newStayId, stayNumber, msg);
        addedStayIds.add(newStayId);
        existingStays.push({
          ...(await db.prepare('SELECT * FROM stays WHERE id = ?').get(newStayId) as StayRow),
          room_number: room.room_number
        });
      }
    }

    // Stays present in the DB but absent from the list, still CONFIRMED
    // or TENTATIVE: cancel them (never delete).
    const listedIds = new Set(params.stays.filter((s) => s.id).map((s) => s.id as number));
    for (const old of existingStays) {
      if (addedStayIds.has(old.id)) continue;
      if ((old.status === 'CONFIRMED' || old.status === 'TENTATIVE') && !listedIds.has(old.id)) {
        // A whole-suite booking cannot lose a single room: the suite is
        // one unit — cancel the whole booking instead.
        if (booking.suite_mode === 'WHOLE' && (old as unknown as { suite_id?: number | null }).suite_id) {
          throw new ReservationError(
            'SUITE_REMOVE_ROOM_NOT_ALLOWED',
            'لا يمكن حذف غرفة واحدة من حجز سويت كامل — ألغِ الحجز كاملاً',
            409
          );
        }
        // cancelStay already writes the Arabic STAY_CANCELLED audit row
        // for this stay — a second row here would log the same action twice.
        // A channel-collected stay removed by edit needs the commission
        // treatment too (passed by the caller; cancelStay refuses without it).
        await cancelStay(db, pid, old.id, params.user, params.reason || 'تم حذف الإقامة من الحجز', undefined, params.commissionTreatment, params.commissionAmount);
      }
    }
  }

  // Whole-suite save: re-apply the suite-level pricing to every CONFIRMED
  // suite stay, so the saved amounts match the preview exactly. Tax and
  // service are computed once on the whole-suite total and distributed
  // across the child stays — never priced per room. (updateStayCore prices
  // per stay; for a suite that would drift by cents from the suite total.)
  // QA27: this suite-level reprice reads TODAY's whole_rate + tax
  // policy — running it on every edit (even notes-only) silently
  // repriced existing suite bookings after a settings change. Only a
  // currency change (deliberate reprice in the new currency) runs it;
  // other edits keep each child's frozen split + policy snapshot via
  // updateStayCore.
  if (currencyChanged && booking.suite_mode === 'WHOLE' && booking.suite_id) {
    const liveStays = await db
      .prepare(
        `SELECT id, room_id, check_in_date, check_out_date FROM stays
         WHERE booking_id = ? AND suite_id = ? AND status IN ('CONFIRMED','TENTATIVE') ORDER BY id ASC`
      )
      .all(params.bookingId, booking.suite_id) as Array<{ id: number; room_id: number; check_in_date: string; check_out_date: string }>;
    if (liveStays.length > 0) {
      const suitePricing = await calculateWholeSuitePricing(
        db,
        pid,
        booking.suite_id,
        liveStays[0].check_in_date,
        liveStays[0].check_out_date,
        Boolean(params.taxExempt ?? booking.tax_exempt),
        params.fxRate ?? 1
      );
      for (const ls of liveStays) {
        const per = suitePricing.perRoom.find((p) => p.roomId === ls.room_id);
        if (!per) continue;
        await db.prepare(
          `UPDATE stays SET nightly_rate = ?, subtotal_room = ?, tax_amount = ?,
           service_charge_amount = ?, total_room_amount = ?, updated_at = ? WHERE id = ?`
        ).run(per.nightlyRate, per.subtotalRoom, per.taxAmount, per.serviceChargeAmount, per.totalRoomAmount, nowSql(), ls.id);
      }
    }
  }

  // Deposit must fit the recomputed total after all stay changes.
  const financials = await getBookingFinancialSummary(db, params.bookingId);
  const depositExpected = params.depositExpected !== undefined ? roundMoney(params.depositExpected) : roundMoney(booking.deposit_expected);
  if (depositExpected > financials.totalAmount + 0.01) {
    throw new ReservationError(
      'DEPOSIT_EXCEEDS_TOTAL',
      `العربون المتوقع (${depositExpected}) يتجاوز إجمالي الحجز (${financials.totalAmount})`,
      400
    );
  }

  await syncBookingStatus(db, params.bookingId);
  broadcastEvent(pid, 'RESERVATION_CHANGED', { bookingId: params.bookingId, bookingNumber: booking.booking_number });
  return {
    bookingId: params.bookingId,
    financials: await getBookingFinancialSummary(db, params.bookingId),
    services: await getBookingServicesSummary(db, params.bookingId)
  };
}

/**
 * Live edit preview: the exact same pricing math as updateBooking, but
 * read-only — nothing is written. The frontend calls this while the user
 * edits so it can show old total vs new total and the difference BEFORE
 * saving. Availability is checked the same way (effective ranges), so a
 * conflicting room/date shows up in the preview as an error.
 */
export async function previewBookingEdit(
  db: Db,
  params: {
    propertyId: number;
    bookingId: number;
    currency?: string;
    discountType?: 'NONE' | 'PERCENT' | 'FIXED';
    discountValue?: number;
    depositExpected?: number;
    taxExempt?: boolean;
    ratePlanId?: number | null;
    halfDayMode?: HalfDayMode;
    stays?: BookingStayPatch[];
    /** Base→booking FX rate resolved by the route (1 = booking in base currency). */
    fxRate?: number;
  }
) {
  const pid = params.propertyId;
  const booking = await db
    .prepare('SELECT * FROM bookings WHERE id = ? AND property_id = ?')
    .get(params.bookingId, pid) as
    | {
        id: number;
        booking_number: string;
        currency: string;
        discount_type: string;
        discount_value: number;
        deposit_expected: number;
        tax_exempt: number;
        rate_plan_id: number | null;
        half_day_mode: string;
      }
    | undefined;
  if (!booking) throw new ReservationError('BOOKING_NOT_FOUND', 'الحجز غير موجود — حدّث الصفحة', 404);

  const oldFinancials = await getBookingFinancialSummary(db, params.bookingId);
  const currency = params.currency ? params.currency.toUpperCase() : booking.currency;
  // A currency change re-prices stays from base rates at the new rate;
  // the stored nightly rates are in the old currency (see forceReprice
  // in updateStayCore — the preview mirrors the save exactly).
  const currencyChanged = currency !== booking.currency;
  const discountType = params.discountType ?? (booking.discount_type as 'NONE' | 'PERCENT' | 'FIXED');
  const discountValue = params.discountValue ?? booking.discount_value;
  const taxExempt = params.taxExempt ?? Boolean(booking.tax_exempt);
  const taxToggled = params.taxExempt !== undefined && taxExempt !== Boolean(booking.tax_exempt);
  const currentSnap = await currentPolicySnapshot(db, pid);
  const modeFlags = params.halfDayMode ? halfDayFlagsFromMode(params.halfDayMode) : null;

  const existingStays = await db
    .prepare('SELECT * FROM stays WHERE booking_id = ? ORDER BY id ASC')
    .all(params.bookingId) as StayRow[];
  const staysById = new Map(existingStays.map((s) => [s.id, s]));

  // Which stays survive the edit? Listed ones (updated) + new ones.
  // Unlisted CONFIRMED stays would be cancelled, so they drop out.
  const targetEntries: BookingStayPatch[] =
    params.stays ??
    existingStays.map((s) => ({
      id: s.id,
      roomId: s.room_id,
      checkInDate: s.check_in_date,
      checkOutDate: s.check_out_date,
      ratePlanId: s.rate_plan_id,
      adults: s.adults,
      children: s.children,
      nightlyRateOverride: s.nightly_rate,
      halfDayBefore: Boolean(s.half_day_before),
      halfDayAfter: Boolean(s.half_day_after)
    }));

  // Whole-suite booking: a date change moves the ENTIRE suite, so the
  // preview applies the same dates to every sibling suite stay.
  const previewSuiteId = (booking as { suite_id?: number | null; suite_mode?: string }).suite_id;
  if (previewSuiteId && (booking as { suite_mode?: string }).suite_mode === 'WHOLE') {
    const changed = targetEntries.find((e) => {
      const o = e.id ? staysById.get(e.id) : undefined;
      return (
        o &&
        ((e.checkInDate !== undefined && e.checkInDate !== o.check_in_date) ||
          (e.checkOutDate !== undefined && e.checkOutDate !== o.check_out_date))
      );
    });
    if (changed) {
      for (const e of targetEntries) {
        const o = e.id ? staysById.get(e.id) : undefined;
        if (o && (o as unknown as { suite_id?: number | null }).suite_id === previewSuiteId && e.id !== changed.id) {
          if (changed.checkInDate !== undefined) e.checkInDate = changed.checkInDate;
          if (changed.checkOutDate !== undefined) e.checkOutDate = changed.checkOutDate;
        }
      }
    }
  }

  let roomsSubtotal = 0;
  let taxTotal = 0;
  let serviceTotal = 0;
  let cityTaxTotal = 0;
  let halfDayTotal = 0;
  let extraBedTotal = 0;
  let nightsTotal = 0;
  const stayPreviews: Array<{
    stayId?: number;
    roomId: number;
    roomNumber: string;
    nights: number;
    nightlyRate: number;
    /** Frozen standard rate (migration 042) or the live catalogue rate for pre-042 stays. */
    baseNightlyRate: number;
    /** True when the requested rate is below the standard — needs a RATE_OVERRIDE approval (non-admin). */
    requiresApproval: boolean;
    /** |Δ total incl. half-day| after the booking discount — the approval amount. */
    approvalAmount: number;
    subtotal: number;
    halfDayAmount: number;
    extraBeds: number;
    extraBedAmount: number;
    total: number;
  }> = [];
  const previewHdBefores: boolean[] = [];
  const previewHdAfters: boolean[] = [];

  // Whole-suite edit preview: price the suite ONCE on its whole rate
  // (same as createBooking) so the preview matches the save exactly.
  // All suite stays share dates after the propagation above.
  const previewSuitePricing =
    previewSuiteId && (booking as { suite_mode?: string }).suite_mode === 'WHOLE' && targetEntries.length > 0
      ? await calculateWholeSuitePricing(
          db,
          pid,
          previewSuiteId,
          targetEntries[0].checkInDate ?? existingStays[0]?.check_in_date ?? '',
          targetEntries[0].checkOutDate ?? existingStays[0]?.check_out_date ?? '',
          taxExempt,
          params.fxRate ?? 1
        )
      : null;

  for (const entry of targetEntries) {
    const old = entry.id ? staysById.get(entry.id) : undefined;
    if (entry.id && !old) throw new ReservationError('STAY_NOT_FOUND', 'الإقامة غير موجودة — حدّث الصفحة وحاول تاني', 404);
    const roomId = entry.roomId ?? old?.room_id;
    const checkIn = entry.checkInDate ?? old?.check_in_date;
    const checkOut = entry.checkOutDate ?? old?.check_out_date;
    if (!roomId || !checkIn || !checkOut) {
      throw new ReservationError('STAYS_REQUIRED', 'الغرفة وتاريخ الوصول والمغادرة مطلوبة لكل إقامة', 400);
    }
    const hdBefore = entry.halfDayBefore ?? modeFlags?.before ?? (old ? Boolean(old.half_day_before) : false);
    const hdAfter = entry.halfDayAfter ?? modeFlags?.after ?? (old ? Boolean(old.half_day_after) : false);
    validateDateRange(checkIn, checkOut);
    await checkRoomOverlap(db, pid, roomId, checkIn, checkOut, entry.id, hdBefore, hdAfter);
    const room = await db.prepare('SELECT room_number FROM rooms WHERE id = ?').get(roomId) as
      | { room_number: string }
      | undefined;
    if (!room) throw new ReservationError('ROOM_NOT_FOUND', 'الغرفة غير موجودة — حدّث القائمة واختر غرفة تانية.', 404);
    // Whole-suite stays take their amounts from the suite-level pricing
    // (computed once above); every other stay is priced per room.
    const suitePerRoom = previewSuitePricing?.perRoom.find((p) => p.roomId === roomId);
    // QA27: an existing suite stay previews at its FROZEN split rate
    // (today's whole_rate only reprices on a currency change, exactly
    // like the save) and its frozen tax policy.
    const frozenSnap = old && !taxToggled
      ? policySnapshotFromStay(old as unknown as SnapshotRow, currentSnap)
      : currentSnap;
    const suiteNights = validateDateRange(checkIn, checkOut);
    const rawPricing = suitePerRoom
      ? (old && !currencyChanged
        ? {
            nights: suiteNights,
            nightlyRate: old.nightly_rate,
            subtotalRoom: roundMoney(old.nightly_rate * suiteNights),
            taxAmount: 0, serviceCharge: 0, cityTaxAmount: 0, totalRoomAmount: 0,
            seasonal: { applied: false, reason: 'OVERRIDE' as const, nights: [], subtotal: 0, baseSubtotal: 0, adjustmentTotal: 0, appliedRules: [] }
          }
        : {
            nights: previewSuitePricing!.nights,
            nightlyRate: suitePerRoom.nightlyRate,
            subtotalRoom: suitePerRoom.subtotalRoom,
            taxAmount: suitePerRoom.taxAmount,
            serviceCharge: suitePerRoom.serviceChargeAmount,
            cityTaxAmount: suitePerRoom.cityTaxAmount,
            totalRoomAmount: suitePerRoom.totalRoomAmount,
            // Whole-suite price is deliberate — never seasonally adjusted.
            seasonal: { applied: false, reason: 'OVERRIDE' as const, nights: [], subtotal: 0, baseSubtotal: 0, adjustmentTotal: 0, appliedRules: [] }
          })
      : // Same override rule as updateStayCore: unchanged room + no override
        // keeps the stored nightly rate; a changed room reprices from the
        // room type / rate plan. On a currency change the stored rate is
        // in the old currency, so it is NOT reused (see forceReprice).
        await calculateStayPricing(
          db,
          pid,
          roomId,
          entry.ratePlanId !== undefined ? entry.ratePlanId : (params.ratePlanId ?? booking.rate_plan_id ?? old?.rate_plan_id ?? null),
          checkIn,
          checkOut,
          entry.nightlyRateOverride !== undefined
            ? entry.nightlyRateOverride
            : !currencyChanged && old && roomId === old.room_id
              ? old.nightly_rate
              : undefined,
          taxExempt,
          params.fxRate ?? 1
        );
    const pricing = old ? applyPolicySnapshot(rawPricing, frozenSnap, taxExempt) : rawPricing;
    const hdCount = (hdBefore ? 1 : 0) + (hdAfter ? 1 : 0);
    // Explicit half-day amounts (reference edit model) win over the
    // derived default — resolved against the priced nightly rate, exactly
    // like the save; whole-suite children keep the derived amount (the
    // suite reconciliation below overwrites it, same as the save).
    const hdAmount = suitePerRoom
      ? halfDayAmount(pricing.nightlyRate, frozenSnap.halfDayPercent, hdCount)
      : resolveExplicitHalfDayAmount({
          nightlyRate: pricing.nightlyRate,
          percent: frozenSnap.halfDayPercent,
          before: hdBefore,
          after: hdAfter,
          halfDayAmount: entry.halfDayAmount,
          halfDayBeforeAmount: entry.halfDayBeforeAmount,
          halfDayAfterAmount: entry.halfDayAfterAmount
        });
    // Rate-override gate data (design §5.1): the standard for this stay
    // is the frozen base when known, else the live catalogue standard.
    // A requested rate below it needs a manager approval (non-admin);
    // the approval amount is |Δ total incl. half-day| after the booking
    // discount (PERCENT discounts shrink the impact; FIXED does not).
    const previewBookingChannelId = (booking as { channel_id?: number | null }).channel_id ?? null;
    const previewIsChannelStay =
      Boolean(previewBookingChannelId) &&
      (old ? (old as unknown as { collection_mode?: string }).collection_mode === 'CHANNEL_COLLECTED' : true) &&
      !(old ? (old as unknown as { extension_of_stay_id?: number | null }).extension_of_stay_id : null);
    const baseNightlyRate =
      old && (old as unknown as { base_nightly_rate?: number | null }).base_nightly_rate != null
        ? Number((old as unknown as { base_nightly_rate: number }).base_nightly_rate)
        : await computeStandardNightlyRate(db, pid, {
            roomId,
            ratePlanId: entry.ratePlanId !== undefined ? entry.ratePlanId : (params.ratePlanId ?? booking.rate_plan_id ?? old?.rate_plan_id ?? null),
            checkInDate: checkIn,
            checkOutDate: checkOut,
            taxExempt,
            fxRate: params.fxRate ?? 1,
            channelId: previewIsChannelStay ? previewBookingChannelId : null,
            roomTypeId: old?.room_type_id,
            suiteId: previewSuiteId && (booking as { suite_mode?: string }).suite_mode === 'WHOLE' ? previewSuiteId : null,
            suiteMode: (booking as { suite_mode?: string }).suite_mode
          });
    const requestedRate = entry.nightlyRateOverride;
    // A half-day cut is a cut too: an explicit amount below the default
    // for the TARGET nightly (the rate being asked for) needs approval
    // even when the nightly rate itself does not move. A derived
    // half-day at a cut rate is NOT a separate cut — it is the rate
    // cut's own effect (hdAmount == default at the target nightly).
    const previewExtraBed = await resolveExtraBed(db, pid, {
      beds: normalizeExtraBeds(entry.extraBeds ?? old?.extra_beds ?? 0),
      nights: pricing.nights,
      fxRate: params.fxRate ?? 1,
      snapshotPrice: Number(old?.extra_bed_price || 0),
      keepSnapshot:
        !currencyChanged &&
        (entry.extraBeds === undefined ||
          normalizeExtraBeds(entry.extraBeds) === normalizeExtraBeds(old?.extra_beds ?? 0))
    });
    const defaultHdAmount = halfDayAmount(pricing.nightlyRate, frozenSnap.halfDayPercent, hdCount);
    const halfDayCut = old !== undefined && roundMoney(hdAmount) < roundMoney(defaultHdAmount) - 0.01;
    const requiresApproval =
      old !== undefined &&
      ((requestedRate !== undefined &&
        roundMoney(requestedRate) < roundMoney(baseNightlyRate) &&
        roundMoney(requestedRate) !== roundMoney(old.nightly_rate)) ||
        halfDayCut);
    const discountFactor = discountType === 'PERCENT' ? Math.max(0, 1 - Math.max(0, discountValue) / 100) : 1;
    const approvalAmount = requiresApproval
      ? roundMoney(
          Math.abs(
            roundMoney(pricing.totalRoomAmount + hdAmount) -
              roundMoney(Number(old.total_room_amount || 0) + Number(old.half_day_amount || 0))
          ) * discountFactor
        )
      : 0;
    previewHdBefores.push(hdBefore);
    previewHdAfters.push(hdAfter);
    roomsSubtotal = roundMoney(roomsSubtotal + pricing.subtotalRoom);
    taxTotal = roundMoney(taxTotal + pricing.taxAmount);
    serviceTotal = roundMoney(serviceTotal + pricing.serviceCharge);
    cityTaxTotal = roundMoney(cityTaxTotal + (pricing.cityTaxAmount ?? 0));
    halfDayTotal = roundMoney(halfDayTotal + hdAmount);
    extraBedTotal = roundMoney(extraBedTotal + previewExtraBed.amount);
    nightsTotal += pricing.nights;
    stayPreviews.push({
      stayId: entry.id,
      roomId,
      roomNumber: room.room_number,
      nights: pricing.nights,
      nightlyRate: pricing.nightlyRate,
      baseNightlyRate,
      requiresApproval,
      approvalAmount,
      subtotal: pricing.subtotalRoom,
      halfDayAmount: hdAmount,
      extraBeds: normalizeExtraBeds(entry.extraBeds ?? old?.extra_beds ?? 0),
      extraBedAmount: previewExtraBed.amount,
      total: roundMoney(pricing.totalRoomAmount + hdAmount + previewExtraBed.amount)
    });
  }

  // Whole-suite half-day: reconcile the per-child amounts so they sum
  // exactly to the suite-level half-day (see suiteHalfDayAmounts) — the
  // preview must match the save, which applies the same fix.
  if (currencyChanged && previewSuitePricing && stayPreviews.length > 0) {
    const splitRates = stayPreviews.map((sp) => {
      const per = previewSuitePricing.perRoom.find((p) => p.roomId === sp.roomId);
      return per ? per.nightlyRate : 0;
    });
    const fixed = suiteHalfDayAmounts(
      previewSuitePricing.suiteRate,
      await getHalfDayPercent(db, pid),
      previewHdBefores,
      previewHdAfters,
      splitRates
    );
    stayPreviews.forEach((sp, i) => {
      const fixedAmount = roundMoney(fixed[i] || 0);
      if (fixedAmount !== sp.halfDayAmount) {
        halfDayTotal = roundMoney(halfDayTotal - sp.halfDayAmount + fixedAmount);
        sp.total = roundMoney(sp.total - sp.halfDayAmount + fixedAmount);
        sp.halfDayAmount = fixedAmount;
      }
    });
  }

  const servicesTotal = oldFinancials.servicesTotal;
  // The cancellation fee is fully due and never discounted (same rule as
  // the financial summary) — but it IS part of the gross total.
  const cancellationFeeTotal = roundMoney(oldFinancials.cancellationFeeTotal || 0);
  const grossTotal = roundMoney(
    roomsSubtotal + taxTotal + serviceTotal + cityTaxTotal + halfDayTotal + extraBedTotal + servicesTotal + cancellationFeeTotal
  );
  const discountBase = roundMoney(Math.max(grossTotal - cancellationFeeTotal, 0));
  const discountAmount =
    discountType === 'PERCENT'
      ? roundMoney((discountBase * Math.max(0, discountValue)) / 100)
      : discountType === 'FIXED'
        ? roundMoney(Math.min(Math.max(0, discountValue), discountBase))
        : 0;
  const totalAmount = roundMoney(Math.max(grossTotal - discountAmount, 0));
  // Daily table for the PREVIEWED prices (addendum 4): the same table
  // the booking will show once saved, recomputed live from the new
  // nightly rates / half-day amounts. New stays (no id yet) get a
  // synthetic negative stayId — they have no channel receipts yet.
  const previewChannelReceived = new Map<number, number>();
  {
    const existingIds = stayPreviews.filter((sp) => sp.stayId !== undefined).map((sp) => sp.stayId as number);
    if (existingIds.length > 0) {
      const placeholders = existingIds.map(() => '?').join(',');
      const rows = await db
        .prepare(
          `SELECT stay_id, COALESCE(SUM(received), 0) AS received
           FROM channel_settlement_lines WHERE stay_id IN (${placeholders}) GROUP BY stay_id`
        )
        .all(...existingIds) as Array<{ stay_id: number; received: number }>;
      for (const r of rows) previewChannelReceived.set(r.stay_id, roundMoney(Number(r.received || 0)));
    }
  }
  const previewBookingChannelId = (booking as { channel_id?: number | null }).channel_id ?? null;
  const previewBookingCollectionMode = (booking as { collection_mode?: string }).collection_mode ?? 'PROPERTY_COLLECTED';
  const dailySchedule = buildDailySchedule({
    stays: await Promise.all(stayPreviews.map(async (sp, i) => {
      const entry = targetEntries[i];
      const old = entry.id ? staysById.get(entry.id) : undefined;
      const oldMode = old ? (old as unknown as { collection_mode?: string }).collection_mode : undefined;
      const oldChannel = old ? (old as unknown as { channel_id?: number | null }).channel_id : undefined;
      const channelId = entry.channelId !== undefined ? entry.channelId : (oldChannel !== undefined ? oldChannel : previewBookingChannelId);
      const oldCommission = old ? (old as unknown as { channel_commission_rate?: number }).channel_commission_rate : undefined;
      const channelCommissionRate =
        oldCommission !== undefined && oldCommission !== null
          ? Number(oldCommission)
          : channelId
            ? Number((await getChannelById(db, pid, channelId))?.commission_rate || 0)
            : 0;
      return {
        stayId: entry.id ?? -(i + 1),
        roomNumber: sp.roomNumber,
        checkInDate: entry.checkInDate ?? old?.check_in_date ?? '',
        checkOutDate: entry.checkOutDate ?? old?.check_out_date ?? '',
        totalRoomAmount: roundMoney(sp.total - sp.halfDayAmount - sp.extraBedAmount),
        halfDayAmount: sp.halfDayAmount,
        extraBedAmount: sp.extraBedAmount,
        halfDayBefore: previewHdBefores[i],
        halfDayAfter: previewHdAfters[i],
        collectionMode: entry.collectionMode ?? oldMode ?? previewBookingCollectionMode,
        extensionOfStayId: entry.extensionOfStayId ?? (old ? (old as unknown as { extension_of_stay_id?: number | null }).extension_of_stay_id : null),
        channelId,
        channelCommissionRate
      };
    })),
    paymentSchedule: normalizePaymentSchedule((booking as { payment_schedule?: string }).payment_schedule),
    discountAmount,
    discountBase,
    currency,
    approvedPaid: roundMoney(oldFinancials.netCollected + oldFinancials.creditSpendApproved),
    pendingPaid: roundMoney(oldFinancials.pendingApprovalAmount + oldFinancials.creditSpendPending),
    channelReceivedByStay: previewChannelReceived
  });
  const netCollected = oldFinancials.netCollected;
  const balanceDue = roundMoney(Math.max(totalAmount - netCollected, 0));
  const pendingApprovalAmount = roundMoney(oldFinancials.pendingApprovalAmount || 0);
  const guestDue = roundMoney(Math.max(totalAmount - netCollected - pendingApprovalAmount, 0));
  const overpayment = roundMoney(Math.max(netCollected - totalAmount, 0));
  const depositExpected = params.depositExpected ?? booking.deposit_expected;
  const diff = roundMoney(totalAmount - oldFinancials.totalAmount);

  return {
    currency,
    old: {
      totalAmount: oldFinancials.totalAmount,
      balanceDue: oldFinancials.balanceDue,
      guestDue: oldFinancials.guestDue,
      grossTotal: oldFinancials.grossTotal,
      discountAmount: oldFinancials.discountAmount
    },
    new: {
      nights: nightsTotal,
      roomsSubtotal,
      taxAmount: taxTotal,
      serviceChargeAmount: serviceTotal,
      cityTaxAmount: cityTaxTotal,
      halfDayTotal,
      extraBedTotal,
      servicesTotal,
      grossTotal,
      cancellationFeeTotal,
      discountAmount,
      totalAmount,
      netCollected,
      balanceDue,
      guestDue,
      overpayment,
      depositExpected: roundMoney(depositExpected),
      depositExceedsTotal: depositExpected > totalAmount + 0.01
    },
    diff,
    stays: stayPreviews,
    dailySchedule
  };
}
