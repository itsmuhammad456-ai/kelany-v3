import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getDailyBriefing } from './briefingAssistantService.ts';
import { fmtMoney, getHousekeepingData } from './assistantService.ts';
import { emitNotification } from './notificationService.ts';

/**
 * Proactive 8am morning briefing (wave 2, item 7, part 1).
 *
 * The briefing intent («إيه أخبار النهاردة؟») already answers from the
 * live sources; this module DELIVERS the same briefing automatically
 * every day at 08:00 in the property timezone, as an in-app bell
 * notification (never a phone push — the MORNING_BRIEFING type is
 * 'bell' for every role in the routing matrix, and the push drain
 * skips bell-only types).
 *
 * Delivery has two triggers, both calling the same idempotent
 * runMorningBriefing (date-scoped dedup key
 * `MORNING_BRIEFING:<date>`, one row per role, refreshed in place
 * while unread):
 * - a 60s server timer (startMorningBriefingScheduler, main block
 *   only — never started by createApp, so tests stay deterministic),
 *   which fires in the 08:00–08:04 window;
 * - a catch-up inside runNotificationDigests (login / Front Desk
 *   open): a server that was off or restarted at 08:00 still delivers
 *   the briefing on the first login after 08:00.
 *
 * Scoping mirrors the briefing intent exactly: the briefing is built
 * per role with a synthetic user carrying that role's real
 * permissions (role_permissions), so a role sees exactly what its
 * members would see when they ask the assistant — except approvals:
 * a role without approvals.view has no single "own" set of requests
 * (the notification targets the role, not a person), so the approvals
 * section is omitted for it rather than showing a misleading count.
 * Bodies carry counts and totals only — no guest names, no salary
 * figures (the briefing has none), and pending money is named as
 * pending, never counted as collected.
 */

export const MORNING_BRIEFING_HOUR = 8;
export const MORNING_BRIEFING_TYPE = 'MORNING_BRIEFING';
/** Roles the morning briefing is delivered to (bell only). */
export const MORNING_BRIEFING_ROLES: string[] = ['HOTEL_MANAGER', 'FRONT_DESK_MANAGER', 'RECEPTIONIST'];

function dateInTimezone(timezone: string, now: Date): string {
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

async function propertyTimezone(db: Db, propertyId: number): Promise<string> {
  const row = await db.prepare('SELECT timezone FROM properties WHERE id = ?').get(propertyId) as
    | { timezone: string }
    | undefined;
  return row?.timezone || 'Africa/Cairo';
}

function expiresIn48h(now: Date): string {
  return new Date(now.getTime() + 48 * 3600 * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Synthetic user carrying a role's REAL permissions (role_permissions),
 * so getDailyBriefing scopes exactly like the assistant does for a
 * member of that role. id 0: no real user — the approvals section is
 * never read from this user (see buildMorningBriefingSummary).
 */
export async function roleUser(db: Db, propertyId: number, roleCode: string): Promise<AuthUser | null> {
  const role = await db.prepare('SELECT id, code, name_ar, name_en FROM roles WHERE code = ?').get(roleCode) as
    | { id: number; code: string; name_ar: string; name_en: string }
    | undefined;
  if (!role) return null;
  const permRows = await db
    .prepare(
      `SELECT p.code FROM role_permissions rp
       JOIN permissions p ON p.id = rp.permission_id
       WHERE rp.role_id = ?`
    )
    .all(role.id) as Array<{ code: string }>;
  return {
    id: 0,
    propertyId,
    username: `system:${roleCode}`,
    fullName: role.name_ar,
    roleId: role.id,
    roleCode: role.code,
    roleNameAr: role.name_ar,
    roleNameEn: role.name_en,
    department: '',
    preferredLang: 'ar',
    permissions: permRows.map((p) => p.code)
  };
}

export interface MorningBriefingSummary {
  titleAr: string;
  titleEn: string;
  bodyAr: string;
  bodyEn: string;
  data: Record<string, unknown>;
}

/**
 * Compact counts-and-totals summary of the same briefing the assistant
 * would answer for a member of this role. Returns null when the role
 * has no user row (unknown role code).
 */
export async function buildMorningBriefingSummary(
  db: Db,
  propertyId: number,
  dateISO: string,
  roleCode: string
): Promise<MorningBriefingSummary | null> {
  const user = await roleUser(db, propertyId, roleCode);
  if (!user) return null;
  const briefing = await getDailyBriefing(db, user, dateISO);
  const canHk = user.permissions.includes('housekeeping.view');
  const canSeeAllApprovals = user.permissions.includes('approvals.view');
  const hk = canHk ? await getHousekeepingData(db, propertyId) : null;
  const base = briefing.baseCurrency;
  const dateLabel = briefing.dateLabel;

  const partsAr: string[] = [];
  const partsEn: string[] = [];
  if (briefing.arrivals) {
    const a = briefing.arrivals;
    partsAr.push(`الوصول: ${a.count} (تم ${a.done})`);
    partsEn.push(`Arrivals: ${a.count} (${a.done} done)`);
  }
  if (briefing.departures) {
    const d = briefing.departures;
    partsAr.push(`المغادرة: ${d.count} (تم ${d.done})`);
    partsEn.push(`Departures: ${d.count} (${d.done} done)`);
  }
  if (briefing.occupancy) {
    const o = briefing.occupancy;
    const maintAr = o.maintenanceRooms > 0 ? `، و${o.maintenanceRooms} خارج الخدمة` : '';
    const maintEn = o.maintenanceRooms > 0 ? `, ${o.maintenanceRooms} out of service` : '';
    partsAr.push(`إشغال الليلة: ${o.occupancyPct}% — ${o.occupiedRooms} مشغولة من ${o.totalRooms}، و${o.freeRooms} فاضية${maintAr}`);
    partsEn.push(
      `Tonight's occupancy: ${o.occupancyPct}% — ${o.occupiedRooms} of ${o.totalRooms} occupied, ${o.freeRooms} free${maintEn}`
    );
  }
  if (briefing.collections) {
    const c = briefing.collections;
    const warnAr =
      c.unconvertedCurrencies.length > 0
        ? ` تنبيه: مبالغ بعملة ${c.unconvertedCurrencies.join('، ')} لم تدخل الإجمالي لعدم وجود سعر صرف محفوظ.`
        : '';
    const warnEn =
      c.unconvertedCurrencies.length > 0
        ? ` Note: amounts in ${c.unconvertedCurrencies.join(', ')} are excluded (no stored FX rate).`
        : '';
    if (c.dueTodayCount === 0 && c.overdueCount === 0) {
      partsAr.push(`التحصيلات: لا توجد مستحقات اليوم — المتبقي الإجمالي ${fmtMoney(c.remaining, base)}.${warnAr}`);
      partsEn.push(`Collections: nothing due today — total remaining ${fmtMoney(c.remaining, base)}.${warnEn}`);
    } else {
      const followAr = c.followUpCount > 0 ? `، و${c.followUpCount} متابعة مدير (ادفع لاحقًا)` : '';
      const followEn = c.followUpCount > 0 ? `, ${c.followUpCount} manager follow-ups (pay later)` : '';
      const pendAr =
        c.pendingAwaitingConfirmation > 0.01
          ? `، و${fmtMoney(c.pendingAwaitingConfirmation, base)} بانتظار التأكيد (لا تُحسب محصَّلة)`
          : '';
      const pendEn =
        c.pendingAwaitingConfirmation > 0.01
          ? `, ${fmtMoney(c.pendingAwaitingConfirmation, base)} awaiting confirmation (not counted as collected)`
          : '';
      partsAr.push(
        `التحصيلات المتوقعة: ${fmtMoney(c.expectedToday, base)} على ${c.dueTodayCount} حجوزات — تم تحصيل ${fmtMoney(c.collectedToday, base)}، والمتبقي ${fmtMoney(c.remaining, base)}، والمتأخر ${fmtMoney(c.overdueTotal, base)} على ${c.overdueCount} حجوزات${followAr}${pendAr}.${warnAr}`
      );
      partsEn.push(
        `Expected collections: ${fmtMoney(c.expectedToday, base)} across ${c.dueTodayCount} bookings — collected ${fmtMoney(c.collectedToday, base)}, remaining ${fmtMoney(c.remaining, base)}, overdue ${fmtMoney(c.overdueTotal, base)} across ${c.overdueCount}${followEn}${pendEn}.${warnEn}`
      );
    }
  }
  // Approvals: only for roles that see ALL approvals. A role without
  // approvals.view has no "own" requests at role level, so the section
  // is omitted rather than showing a misleading zero.
  if (canSeeAllApprovals) {
    const ap = briefing.approvals;
    partsAr.push(ap.count === 0 ? 'الموافقات المعلقة: لا توجد موافقات معلقة.' : `الموافقات المعلقة: ${ap.count}.`);
    partsEn.push(ap.count === 0 ? 'Pending approvals: none.' : `Pending approvals: ${ap.count}.`);
  }
  if (hk) {
    const cleanAr = hk.cleaningCount > 0 ? `، و${hk.cleaningCount} قيد التنظيف` : '';
    const cleanEn = hk.cleaningCount > 0 ? `, ${hk.cleaningCount} being cleaned` : '';
    partsAr.push(`الغرف المتسخة حاليًا: ${hk.dirtyCount}${cleanAr}.`);
    partsEn.push(`Dirty rooms now: ${hk.dirtyCount}${cleanEn}.`);
  }

  return {
    titleAr: `إحاطة الصباح — ${dateLabel}`,
    titleEn: `Morning briefing — ${dateLabel}`,
    bodyAr: partsAr.join(' • '),
    bodyEn: partsEn.join(' • '),
    data: {
      date: dateISO,
      arrivals: briefing.arrivals ? briefing.arrivals.count : null,
      departures: briefing.departures ? briefing.departures.count : null,
      occupancyPct: briefing.occupancy ? briefing.occupancy.occupancyPct : null,
      expectedToday: briefing.collections ? briefing.collections.expectedToday : null,
      remaining: briefing.collections ? briefing.collections.remaining : null,
      overdueTotal: briefing.collections ? briefing.collections.overdueTotal : null,
      pendingAwaitingConfirmation: briefing.collections ? briefing.collections.pendingAwaitingConfirmation : null,
      approvalsCount: canSeeAllApprovals ? briefing.approvals.count : null,
      dirtyCount: hk ? hk.dirtyCount : null
    }
  };
}

export interface MorningBriefingResult {
  date: string;
  /** True when a row was emitted (or refreshed) for at least one role. */
  created: boolean;
  roles: string[];
  skippedReason?: string;
}

/**
 * Emit today's morning briefing (bell only) for every audience role.
 * Idempotent: the date-scoped dedup key refreshes the same rows in
 * place while unread, so a second call on the same day never
 * duplicates. No-op before 08:00 in the property timezone.
 */
export async function runMorningBriefing(
  db: Db,
  propertyId: number,
  now: Date = new Date()
): Promise<MorningBriefingResult> {
  const timezone = await propertyTimezone(db, propertyId);
  const today = dateInTimezone(timezone, now);
  const time = timeInTimezone(timezone, now);
  if (time < '08:00') {
    return { date: today, created: false, roles: [], skippedReason: 'too-early' };
  }
  const roles: string[] = [];
  for (const roleCode of MORNING_BRIEFING_ROLES) {
    const summary = await buildMorningBriefingSummary(db, propertyId, today, roleCode);
    if (!summary) continue;
    const ids = await emitNotification(db, {
      propertyId,
      type: 'MORNING_BRIEFING',
      audience: { roleCode },
      titleAr: summary.titleAr,
      titleEn: summary.titleEn,
      bodyAr: summary.bodyAr,
      bodyEn: summary.bodyEn,
      linkRoute: '/assistant',
      entityType: 'BRIEFING',
      entityId: today,
      data: summary.data,
      dedupKey: `MORNING_BRIEFING:${today}`,
      expiresAt: expiresIn48h(now)
    });
    if (ids.length > 0) roles.push(roleCode);
  }
  return { date: today, created: roles.length > 0, roles };
}

/** Pure: is `now` inside the 08:00–08:04 firing window (property tz)? */
export function shouldRunBriefingAt(timezone: string, now: Date): boolean {
  const time = timeInTimezone(timezone, now);
  return time >= '08:00' && time < '08:05';
}

/**
 * 60s timer that delivers the briefing in the 08:00–08:04 window.
 * Once per day per property (in-memory guard + the dedup key). The
 * timer is unref'd so it never keeps a process alive on its own.
 * Started ONLY from the server's main block — never by createApp.
 */
export async function startMorningBriefingScheduler(db: Db): Promise<ReturnType<typeof setInterval>> {
  const lastRun = new Map<number, string>();
  const tick = async () => {
    try {
      const props = await db.prepare('SELECT id FROM properties WHERE is_active = ?').all(true) as Array<{ id: number }>;
      for (const p of props) {
        const tz = await propertyTimezone(db, p.id);
        const now = new Date();
        if (!shouldRunBriefingAt(tz, now)) continue;
        const today = dateInTimezone(tz, now);
        if (lastRun.get(p.id) === today) continue;
        const res = await runMorningBriefing(db, p.id, now);
        if (res.created) lastRun.set(p.id, today);
      }
    } catch (err) {
      console.error('[morning-briefing] scheduler tick failed:', err instanceof Error ? err.message : err);
    }
  };
  await tick();
  const timer = setInterval(tick, 60_000);
  if (typeof (timer as unknown as { unref?: unknown }).unref === 'function') {
    (timer as unknown as { unref: () => void }).unref();
  }
  return timer;
}
