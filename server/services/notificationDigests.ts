import { getBookingFinancialSummary } from './reservationService.ts';
import type { Db } from '../db/database.ts';
import { computeCollections, getWindowState } from './collectionService.ts';
import { getActiveCurrencies, getBaseCurrency, getFxStaleHours, getStoredRate, rateAgeHours } from './fxService.ts';
import { emitNotification } from './notificationService.ts';
import { runMorningBriefing } from './proactiveBriefingService.ts';
import { runPendingAgingEscalations } from './pendingAgingService.ts';
import { roundMoney } from '../utils/crypto.ts';

/**
 * Notification digests — idempotent on-open / login-time checks.
 *
 * DIGEST DECISION (no scheduler exists in the server and the user is
 * away): time-based events (arrivals/departures today, overdue
 * checkout, deposit unpaid, FX stale, no-show) are computed by this
 * module when the client calls POST /api/notifications/digests — on
 * login and when the Front Desk opens — instead of by a server cron.
 * Every digest row carries a date-scoped dedup key, so repeated calls
 * are no-ops: one row per day per type, refreshed in place while
 * unread. No scheduler, no background job, no business writes.
 */

function todayInTimezone(timezone: string, now: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function timeInTimezone(timezone: string, now: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('hour')}:${get('minute')}`;
}

function addDaysISO(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function expiresIn48h(now: Date): string {
  return new Date(now.getTime() + 48 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

export interface DigestResult {
  created: string[];
  checkedAt: string;
}

/**
 * Run every digest check for one property. Idempotent: a second call
 * on the same day refreshes (never duplicates) the same rows.
 * Returns the type codes of rows created or refreshed this call.
 */
export async function runNotificationDigests(
  db: Db,
  propertyId: number,
  now: Date = new Date()
): Promise<DigestResult> {
  const created: string[] = [];
  const prop = await db.prepare('SELECT timezone, check_out_time FROM properties WHERE id = ?').get(propertyId) as
    | { timezone: string; check_out_time: string }
    | undefined;
  const timezone = prop?.timezone || 'Africa/Cairo';
  const checkOutTime = prop?.check_out_time || '12:00';
  const today = todayInTimezone(timezone, now);
  const tomorrow = addDaysISO(today, 1);
  const expiresAt = expiresIn48h(now);
  const baseCurrency = await getBaseCurrency(db, propertyId);

  const note = (type: string, ids: number[]) => {
    if (ids.length > 0) created.push(type);
  };

  // --- Arrivals today (one row: count + first room) ---
  const arrivals = await db
    .prepare(
      `SELECT s.id, s.room_id, r.room_number, b.booking_number
       FROM stays s JOIN rooms r ON r.id = s.room_id JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ? AND s.status = 'CONFIRMED' AND s.check_in_date = ?
       ORDER BY r.room_number LIMIT 1`
    )
    .get(propertyId, today) as { room_number: string; booking_number: string } | undefined;
  const arrivalsCount = (
    await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM stays WHERE property_id = ? AND status = 'CONFIRMED' AND check_in_date = ?`
      )
      .get(propertyId, today) as { cnt: number }
  ).cnt;
  if (arrivalsCount > 0 && arrivals) {
    note(
      'ARRIVALS_TODAY',
      await emitNotification(db, {
        propertyId,
        type: 'ARRIVALS_TODAY',
        audience: { roleCodes: ['RECEPTIONIST', 'FRONT_DESK_MANAGER'] },
        titleAr: `وصول اليوم — ${arrivalsCount} حجز`,
        titleEn: `Arrivals today — ${arrivalsCount} booking(s)`,
        bodyAr: `${arrivalsCount} وصول اليوم — أول غرفة ${arrivals.room_number} (${arrivals.booking_number})`,
        bodyEn: `${arrivalsCount} arrival(s) today — first room ${arrivals.room_number} (${arrivals.booking_number})`,
        linkRoute: '/frontdesk',
        entityType: 'DIGEST',
        entityId: today,
        data: { date: today, count: arrivalsCount },
        dedupKey: `ARRIVALS:${today}`,
        expiresAt
      })
    );
  }

  // --- Departures today (count + how many still owe money) ---
  const depRows = await db
    .prepare(
      `SELECT DISTINCT s.booking_id, r.room_number, b.booking_number
       FROM stays s JOIN rooms r ON r.id = s.room_id JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ? AND s.status = 'CHECKED_IN' AND s.check_out_date = ?`
    )
    .all(propertyId, today) as Array<{ booking_id: number; room_number: string; booking_number: string }>;
  if (depRows.length > 0) {
    let withBalance = 0;
    let withPendingOnly = 0;
    for (const row of depRows) {
      const fin = await getBookingFinancialSummary(db, row.booking_id);
      // Guest view: a departure counts as "owing" only when the guest
      // still owes real money (guestDue). A booking covered only by
      // pending payments is counted separately — the guest is not
      // chased for money he already handed over.
      if (fin.guestDue > 0.01) withBalance++;
      else if (fin.balanceDue > 0.01) withPendingOnly++;
    }
    const first = depRows[0];
    note(
      'DEPARTURES_TODAY',
      await emitNotification(db, {
        propertyId,
        type: 'DEPARTURES_TODAY',
        severity: withBalance > 0 ? 'warning' : 'info',
        audience: { roleCodes: ['RECEPTIONIST', 'FRONT_DESK_MANAGER'] },
        titleAr: `مغادرة اليوم — ${depRows.length} حجز`,
        titleEn: `Departures today — ${depRows.length} booking(s)`,
        bodyAr:
          withBalance > 0
            ? `${depRows.length} مغادرة اليوم — ${withBalance} منها عليها رصيد مستحق${withPendingOnly > 0 ? `، و${withPendingOnly} معلّقة بانتظار التأكيد` : ''} — أول غرفة ${first.room_number}`
            : withPendingOnly > 0
              ? `${depRows.length} مغادرة اليوم — ${withPendingOnly} منها معلّقة بانتظار التأكيد — أول غرفة ${first.room_number}`
              : `${depRows.length} مغادرة اليوم — أول غرفة ${first.room_number} (${first.booking_number})`,
        bodyEn:
          withBalance > 0
            ? `${depRows.length} departure(s) today — ${withBalance} with balance due${withPendingOnly > 0 ? `, ${withPendingOnly} pending confirmation` : ''} — first room ${first.room_number}`
            : withPendingOnly > 0
              ? `${depRows.length} departure(s) today — ${withPendingOnly} pending confirmation — first room ${first.room_number}`
              : `${depRows.length} departure(s) today — first room ${first.room_number} (${first.booking_number})`,
        linkRoute: '/frontdesk',
        entityType: 'DIGEST',
        entityId: today,
        data: { date: today, count: depRows.length, withBalance, withPendingOnly },
        dedupKey: `DEPARTURES:${today}`,
        expiresAt
      })
    );
  }

  // --- Overdue checkout: still CHECKED_IN past checkout time ---
  const nowTime = timeInTimezone(timezone, now);
  const overdue = await db
    .prepare(
      `SELECT s.id, s.check_out_date, r.room_number, b.booking_number
       FROM stays s JOIN rooms r ON r.id = s.room_id JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ? AND s.status = 'CHECKED_IN'
         AND (s.check_out_date < ? OR (s.check_out_date = ? AND ? > ?))
       ORDER BY s.check_out_date, r.room_number`
    )
    .all(propertyId, today, today, nowTime, checkOutTime) as Array<{
    check_out_date: string;
    room_number: string;
    booking_number: string;
  }>;
  if (overdue.length > 0) {
    const first = overdue[0];
    note(
      'OVERDUE_CHECKOUT',
      await emitNotification(db, {
        propertyId,
        type: 'OVERDUE_CHECKOUT',
        audience: { roleCodes: ['RECEPTIONIST', 'FRONT_DESK_MANAGER'] },
        titleAr: `مغادرة متأخرة — ${overdue.length} غرفة`,
        titleEn: `Overdue checkout — ${overdue.length} room(s)`,
        bodyAr: `${overdue.length} غرفة تجاوزت وقت المغادرة (${checkOutTime}) — أول غرفة ${first.room_number} (${first.booking_number})`,
        bodyEn: `${overdue.length} room(s) past checkout time (${checkOutTime}) — first room ${first.room_number} (${first.booking_number})`,
        linkRoute: '/frontdesk',
        entityType: 'DIGEST',
        entityId: today,
        data: { date: today, count: overdue.length },
        dedupKey: `OVERDUE_CHECKOUT:${today}`,
        expiresAt
      })
    );
  }

  // --- Deposit unpaid: check-in today/tomorrow, deposit not fully paid ---
  // Check-in is NOT gated on the deposit any more (owner decision
  // 2026-12-03), so this is a collection heads-up, not a "will block"
  // warning. Amounts come from getBookingFinancialSummary — the same
  // source the booking card uses.
  const depBookings = await db
    .prepare(
      `SELECT DISTINCT b.id, b.booking_number, b.currency
       FROM bookings b JOIN stays s ON s.booking_id = b.id
       WHERE b.property_id = ? AND b.deposit_expected > 0
         AND s.status IN ('CONFIRMED', 'CHECKED_IN')
         AND s.check_in_date >= ? AND s.check_in_date <= ?`
    )
    .all(propertyId, today, tomorrow) as Array<{ id: number; booking_number: string; currency: string }>;
  const unpaid: Array<{ booking_number: string; remaining: number; currency: string; bookingId: number }> = [];
  for (const b of depBookings) {
    const fin = await getBookingFinancialSummary(db, b.id);
    if (fin.depositExpected > 0 && fin.depositRemaining > 0.01) {
      unpaid.push({ booking_number: b.booking_number, remaining: fin.depositRemaining, currency: fin.currency, bookingId: b.id });
    }
  }
  if (unpaid.length > 0) {
    const worst = unpaid.sort((a, b) => b.remaining - a.remaining)[0];
    note(
      'DEPOSIT_UNPAID',
      await emitNotification(db, {
        propertyId,
        type: 'DEPOSIT_UNPAID',
        audience: { roleCodes: ['RECEPTIONIST', 'FRONT_DESK_MANAGER'] },
        titleAr: `عربون غير مكتمل — ${unpaid.length} حجز`,
        titleEn: `Deposit unpaid — ${unpaid.length} booking(s)`,
        bodyAr: `${unpaid.length} حجز وصوله اليوم/غداً وعربونه غير مكتمل — أكبر مبلغ متبقٍ ${roundMoney(worst.remaining)} ${worst.currency} (${worst.booking_number}) — الدخول مسموح، والمبلغ مستحق ويُتابَع في التذكير`,
        bodyEn: `${unpaid.length} booking(s) arriving today/tomorrow with deposit unpaid — largest remaining ${roundMoney(worst.remaining)} ${worst.currency} (${worst.booking_number}) — check-in is allowed; the amount is still due and tracked in the reminder`,
        linkRoute: '/reservations',
        entityType: 'DIGEST',
        entityId: today,
        data: { date: today, count: unpaid.length, worstBookingId: worst.bookingId, worstRemaining: worst.remaining, currency: worst.currency },
        dedupKey: `DEPOSIT_UNPAID:${today}`,
        expiresAt
      })
    );
  }

  // --- No-show: CONFIRMED, check-in date passed, never checked in ---
  const noShows = await db
    .prepare(
      `SELECT s.id, r.room_number, b.booking_number
       FROM stays s JOIN rooms r ON r.id = s.room_id JOIN bookings b ON b.id = s.booking_id
       WHERE s.property_id = ? AND s.status = 'CONFIRMED' AND s.check_in_date < ?
       ORDER BY s.check_in_date, r.room_number LIMIT 1`
    )
    .get(propertyId, today) as { room_number: string; booking_number: string } | undefined;
  const noShowCount = (
    await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM stays WHERE property_id = ? AND status = 'CONFIRMED' AND check_in_date < ?`
      )
      .get(propertyId, today) as { cnt: number }
  ).cnt;
  if (noShowCount > 0 && noShows) {
    note(
      'NO_SHOW',
      await emitNotification(db, {
        propertyId,
        type: 'NO_SHOW',
        audience: { roleCodes: ['RECEPTIONIST', 'FRONT_DESK_MANAGER'] },
        titleAr: `عدم حضور — ${noShowCount} حجز`,
        titleEn: `No-show — ${noShowCount} booking(s)`,
        bodyAr: `${noShowCount} حجز لم يحضر في موعد وصوله — أول غرفة ${noShows.room_number} (${noShows.booking_number})`,
        bodyEn: `${noShowCount} booking(s) never arrived on their check-in date — first room ${noShows.room_number} (${noShows.booking_number})`,
        linkRoute: '/frontdesk',
        entityType: 'DIGEST',
        entityId: today,
        data: { date: today, count: noShowCount },
        dedupKey: `NO_SHOW:${today}`,
        expiresAt
      })
    );
  }

  // --- FX stale / missing: reuse the fxService stale computation ---
  // One row per currency per day. Sync only (getStoredRate +
  // rateAgeHours + getFxStaleHours): the digest only judges the stored
  // rate, never the network — no live fetch here.
  const active = (await getActiveCurrencies(db, propertyId)).filter((c) => c !== baseCurrency);
  const staleThreshold = await getFxStaleHours(db, propertyId);
  for (const cur of active) {
    const stored = await getStoredRate(db, propertyId, cur, baseCurrency);
    const missing = stored === null;
    const staleHours = stored ? rateAgeHours(stored.fetchedAt) : null;
    const stale = missing || (staleHours !== null && staleHours > staleThreshold);
    if (!stale) continue;
    note(
      'FX_STALE',
      await emitNotification(db, {
        propertyId,
        type: 'FX_STALE',
        severity: missing ? 'error' : 'warning',
        audience: { roleCodes: ['HOTEL_MANAGER', 'ACCOUNTANT', 'RECEPTIONIST'] },
        titleAr: missing ? `لا يوجد سعر صرف ${cur}` : `سعر صرف قديم ${cur}`,
        titleEn: missing ? `No exchange rate for ${cur}` : `Stale exchange rate ${cur}`,
        bodyAr: missing
          ? `لا يوجد سعر صرف محفوظ ${cur}/${baseCurrency} — الدفع بهذه العملة سيرفض حتى تحديث السعر`
          : `سعر صرف ${cur}/${baseCurrency} قديم منذ ${Math.round(staleHours || 0)} ساعة — الحد المسموح ${staleThreshold} ساعة`,
        bodyEn: missing
          ? `No stored rate ${cur}/${baseCurrency} — payments in this currency will be refused until the rate is updated`
          : `Rate ${cur}/${baseCurrency} is stale (${Math.round(staleHours || 0)}h old)`,
        linkRoute: '/cash',
        entityType: 'CURRENCY',
        entityId: cur,
        data: { currency: cur, baseCurrency, staleHours: staleHours ?? null, missing },
        dedupKey: `FX_STALE:${today}:${cur}`,
        expiresAt
      })
    );
  }

  // --- Collections overdue (manager alert, once per day) + due today
  // (receptionist bell, only while the management-set window count for
  // the period is not yet reached). Both read the same computation as
  // the window/monitor — one source of truth, approved payments only.
  // The digest NEVER stamps last_reminder_at: only a shown window does
  // (recordWindowShown), so the bell and the window stay one event.
  const collections = await computeCollections(db, propertyId, today);
  if (collections.overdueRows.length > 0) {
    const worst = collections.overdueRows.sort((a, b) => b.daysLate - a.daysLate || b.overdue - a.overdue)[0];
    note(
      'COLLECTION_OVERDUE',
      await emitNotification(db, {
        propertyId,
        type: 'COLLECTION_OVERDUE',
        audience: { roleCodes: ['HOTEL_MANAGER', 'FRONT_DESK_MANAGER'] },
        titleAr: `تحصيل متأخر — ${collections.overdueRows.length} غرفة`,
        titleEn: `Overdue collections — ${collections.overdueRows.length} room(s)`,
        bodyAr: `${collections.overdueRows.length} غرفة عليها تحصيل متأخر بإجمالي ${roundMoney(collections.monitor.overdueTotal)} ${baseCurrency} — أقدمها غرفة ${worst.roomNumber} متأخرة ${worst.daysLate} ${worst.daysLate === 1 ? 'يوم' : 'أيام'}`,
        bodyEn: `${collections.overdueRows.length} room(s) with overdue collections totalling ${roundMoney(collections.monitor.overdueTotal)} ${baseCurrency} — oldest is room ${worst.roomNumber}, ${worst.daysLate} day(s) late`,
        linkRoute: '/frontdesk',
        entityType: 'COLLECTION',
        entityId: today,
        data: { date: today, count: collections.overdueRows.length, totalBase: collections.monitor.overdueTotal, currency: baseCurrency },
        dedupKey: `COLLECTION_OVERDUE:${today}`,
        expiresAt
      })
    );
  }
  const dueTodayRows = collections.rows.filter((r) => r.dueToday > 0.005);
  const windowState = await getWindowState(db, propertyId, dueTodayRows.length, today);
  if (dueTodayRows.length > 0 && windowState.show) {
    const first = dueTodayRows[0];
    note(
      'COLLECTION_DUE_TODAY',
      await emitNotification(db, {
        propertyId,
        type: 'COLLECTION_DUE_TODAY',
        audience: { roleCodes: ['RECEPTIONIST', 'FRONT_DESK_MANAGER'] },
        titleAr: `غرف عليها تحصيل النهاردة — ${dueTodayRows.length} غرفة`,
        titleEn: `Rooms with collection due today — ${dueTodayRows.length} room(s)`,
        bodyAr: `${dueTodayRows.length} غرفة عليها تحصيل النهاردة بإجمالي ${roundMoney(collections.monitor.expectedToday)} ${baseCurrency} — أول غرفة ${first.roomNumber} (${first.guestNameAr || first.guestName})`,
        bodyEn: `${dueTodayRows.length} room(s) with collection due today totalling ${roundMoney(collections.monitor.expectedToday)} ${baseCurrency} — first room ${first.roomNumber} (${first.guestName || first.guestNameAr})`,
        linkRoute: '/frontdesk',
        entityType: 'COLLECTION',
        entityId: today,
        data: { date: today, count: dueTodayRows.length, totalBase: collections.monitor.expectedToday, currency: baseCurrency },
        dedupKey: `COLLECTION_DUE:${windowState.periodKey}`,
        expiresAt
      })
    );
  }

  // --- Pending-aging escalation (program item 17, GAP §17 — V2's
  // "pending alerts after 2 days and 5 days"). Two tiers on the
  // approval requests that simply sit undecided: tier 1 (default 2
  // days) reminds the employee who recorded the transaction; tier 2
  // (default 5 days) escalates to the manager. Age is whole days from
  // requested_at in the property timezone; each tier fires ONCE per
  // request (pending_aging_escalations, migration 048), so repeated
  // digest runs never re-send. Thresholds / master switch are
  // management settings (pending_aging_*); the digest never stamps
  // anything else here.
  const aging = await runPendingAgingEscalations(db, propertyId, today);
  for (const t of aging.created) created.push(t);

  // --- Proactive morning briefing (wave 2, item 7): bell-only, 08:00+.
  // Same idempotent function the 8am timer calls; here it is the
  // catch-up for a server that was off (or restarted) at 08:00 — the
  // first login after 08:00 delivers the briefing instead of losing
  // it. Before 08:00 it is a no-op; after 08:00 the dedup key keeps
  // it to one row per role per day.
  const briefing = await runMorningBriefing(db, propertyId, now);
  if (briefing.created) created.push('MORNING_BRIEFING');

  return { created, checkedAt: now.toISOString() };
}
