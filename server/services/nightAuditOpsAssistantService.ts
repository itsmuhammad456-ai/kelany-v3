import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { leaderboard } from './housekeepingService.ts';
import { todayInPropertyTimezone } from './collectionService.ts';
import { formatDateAr } from './availabilityAssistantService.ts';
import { formatDateISO } from '../utils/crypto.ts';

/**
 * Smart operations (wave-2 item 5) — read-only answers from the SAME live
 * sources as the pages they report on. The assistant never closes
 * anything, never creates maintenance or lost-found records, never
 * changes a record and never moves money — it only REPORTS:
 *
 * - Night-audit readiness («التدقيق الليلي جاهز يتقفل؟») — a checklist
 *   from live data: open FD shifts (`fd_shifts` OPEN), pending
 *   approvals (`approval_requests` PENDING_APPROVAL), closed-but-
 *   unreceived shifts, shifts with a nonzero envelope variance, folio
 *   charges awaiting approval (`folio_charges` PENDING_APPROVAL),
 *   today's arrivals not yet checked in and today's departures not
 *   yet checked out. There is NO night-audit page or close endpoint
 *   in the system, so the close itself is refused and pointed at the
 *   Shifts page + Approvals Center.
 * - Repeated (preventive) maintenance («إيه الصيانة المتكررة
 *   المستحقة؟») — `maintenance_requests` with `is_preventive = 1`,
 *   same source as the Housekeeping page «الصيانة» tab
 *   (`GET /api/maintenance/tickets`): due (scheduled_date <= today)
 *   and overdue (scheduled_date < today), plus upcoming preventive
 *   work in the next 7 days and open non-preventive tickets.
 * - Housekeeping leaderboard («مين الأول في النظافة؟» / «لوحة صدارة
 *   النظافة») — `leaderboard()` from housekeepingService, the SAME
 *   source as GET /api/housekeeping/leaderboard and the existing
 *   `hk_points_leader` answer, but period-aware (day/week/month):
 *   the existing intent only ever shows today.
 * - Lost & found («فيه مفقودات؟») — `lost_found_items`, same source
 *   as GET /api/housekeeping/lost-found: HELD items first, with
 *   claimed/handed/disposed counts.
 *
 * Rules (same as the rest of the system):
 * - Permissions mirror the page that owns the data: night audit →
 *   `shifts.view`, maintenance → `maintenance.view`, leaderboard and
 *   lost & found → `housekeeping.view`. A user without the gate gets
 *   the standard permission refusal — no names, no numbers.
 * - The leaderboard is scoped exactly like the existing points
 *   answer: full board only for `housekeeping.view_team` or
 *   `housekeeping.assign`; everyone else sees only their own row
 *   (and their rank), never colleagues' points.
 * - Pending never counts as confirmed/collected money. Pending
 *   approvals and pending charges are reported as blockers / attention
 *   items, never as money that arrived.
 * - Base currency from settings; FX at the latest STORED rate only,
 *   never 1:1. (This track carries no converted money — variance and
 *   charge totals are shown in their own currency.)
 * - Salaries NEVER appear (no salary column is read at all — asserted
 *   in tests; seed salaries 9500/7800/8500/7500 must never surface).
 */

export function canSeeNightAudit(user: AuthUser): boolean {
  return user.permissions.includes('shifts.view');
}

export function canSeeMaintenance(user: AuthUser): boolean {
  return user.permissions.includes('maintenance.view');
}

export function canSeeOpsHousekeeping(user: AuthUser): boolean {
  return user.permissions.includes('housekeeping.view');
}

/** Same predicate as `hkCanSeeFullLeaderboard` (assistantService.ts). */
export function canSeeFullOpsLeaderboard(user: AuthUser): boolean {
  return user.permissions.includes('housekeeping.view_team') || user.permissions.includes('housekeeping.assign');
}

export type OpsPeriod = 'day' | 'week' | 'month';
export type OpsLostFilter = 'HELD' | 'RETURNED' | 'DISPOSED' | null;

export interface OpsCheck {
  label: string;
  ok: boolean;
  detail: string;
  blocker: boolean;
}

export interface OpsTicket {
  ticketNumber: string;
  roomNumber: string | null;
  category: string;
  priority: string;
  priorityLabel: string;
  title: string;
  status: string;
  statusLabel: string;
  scheduledDate: string | null;
  overdue: boolean;
  isPreventive: boolean;
  stopSale: boolean;
  assignedName: string | null;
}

export interface OpsLeaderRow {
  rank: number;
  name: string;
  points: number;
  roomsCompleted: number;
}

export interface OpsLostItem {
  itemName: string;
  roomNumber: string | null;
  status: string;
  statusLabel: string;
  foundAt: string;
  foundByName: string | null;
  claimedByName: string;
}

export interface OpsRich {
  kind: 'ops';
  section: 'night_audit' | 'maintenance' | 'leaderboard' | 'lost_found';
  date: string;
  dateLabel: string;
  ready?: boolean;
  checks?: OpsCheck[];
  tickets?: OpsTicket[];
  preventiveDue?: number;
  preventiveOverdue?: number;
  preventiveUpcoming?: number;
  openTickets?: number;
  period?: OpsPeriod;
  periodLabel?: string;
  rows?: OpsLeaderRow[];
  myRank?: number | null;
  ownOnly?: boolean;
  items?: OpsLostItem[];
  heldCount?: number;
  totalCount?: number;
}

const SHIFT_NAME_AR: Record<string, string> = {
  MORNING: 'صباحية',
  EVENING: 'مسائية',
  NIGHT: 'ليلية'
};

const OPERATION_TYPE_AR: Record<string, string> = {
  PAYMENT_RECEIPT: 'دفعة',
  REFUND: 'استرداد',
  EXPENSE: 'مصروف',
  EXPENSE_PAYMENT: 'صرف مصروف',
  CASH_ADJUSTMENT: 'تسوية خزنة',
  CURRENCY_EXCHANGE: 'تحويل عملة',
  MANUAL_JOURNAL: 'قيد يدوي',
  INVOICE_VOID: 'إلغاء فاتورة',
  BOOKING_CANCEL_FEE: 'رسوم إلغاء حجز',
  EXCEPTIONAL_DISCOUNT: 'خصم استثنائي',
  RATE_OVERRIDE: 'تجاوز سعر الغرفة',
  FB_ORDER_DISCOUNT: 'خصم بوفيه'
};

const MAINT_PRIORITY_AR: Record<string, string> = {
  LOW: 'منخفضة',
  MEDIUM: 'متوسطة',
  HIGH: 'عالية',
  URGENT: 'عاجلة'
};

const MAINT_STATUS_AR: Record<string, string> = {
  OPEN: 'مفتوح',
  IN_PROGRESS: 'قيد التنفيذ',
  COMPLETED: 'مكتمل',
  CANCELLED: 'ملغي'
};

export const LOST_STATUS_AR: Record<string, string> = {
  HELD: 'محفوظة',
  CLAIMED: 'مُستلمة',
  HANDED_TO_GUEST: 'سُلّمت للضيف',
  DISPOSED: 'أُتلفت'
};

const PERIOD_AR: Record<OpsPeriod, string> = {
  day: 'اليوم',
  week: 'الأسبوع ده',
  month: 'الشهر ده'
};

/** Local money formatter — same shape as assistantService.fmtMoney. */
function fmtMoney(n: number, currency: string): string {
  const v = Number(n || 0);
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

function addDaysISO(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function ageDays(fromISO: string, toISO: string): number {
  const a = new Date(`${fromISO.slice(0, 10)}T00:00:00Z`).getTime();
  const b = new Date(`${toISO}T00:00:00Z`).getTime();
  return Math.max(0, Math.round((b - a) / 86400000));
}

/* ------------------------- night audit ------------------------- */

export interface NightAuditData {
  date: string;
  dateLabel: string;
  ready: boolean;
  checks: OpsCheck[];
}

function oldestRequestedAt(rows: Array<{ oldest: string }>): string {
  // Oldest requested_at across the grouped rows (each group's MIN).
  let oldest = '';
  for (const r of rows) {
    const v = String(r.oldest || '').slice(0, 10);
    if (v && (!oldest || v < oldest)) oldest = v;
  }
  return oldest || formatDateISO();
}

export async function getNightAuditData(db: Db, pid: number): Promise<NightAuditData> {
  const today = await todayInPropertyTimezone(db, pid);
  const checks: OpsCheck[] = [];

  // 1. Open FD shifts — a shift left OPEN blocks the day close.
  const openShifts = await db
    .prepare(
      `SELECT s.shift_number, s.shift_name, s.opened_at, u.full_name AS opened_by_name
       FROM fd_shifts s LEFT JOIN users u ON u.id = s.opened_by
       WHERE s.property_id = ? AND s.status = 'OPEN' ORDER BY s.opened_at ASC`
    )
    .all(pid) as Array<{ shift_number: string; shift_name: string; opened_at: string; opened_by_name: string | null }>;
  checks.push({
    label: 'ورديات مفتوحة',
    ok: openShifts.length === 0,
    detail:
      openShifts.length === 0
        ? 'لا توجد ورديات مفتوحة — كل الورديات مغلقة.'
        : openShifts
            .map(
              (s) =>
                `وردية ${SHIFT_NAME_AR[s.shift_name] || s.shift_name} ${s.shift_number} فتحها ${s.opened_by_name || '—'}`
            )
            .join('، '),
    blocker: true
  });

  // 2. Pending approvals — money decisions still waiting on a manager.
  const pendingRows = await db
    .prepare(
      `SELECT operation_type, COUNT(*) AS c, MIN(requested_at) AS oldest
       FROM approval_requests WHERE property_id = ? AND status = 'PENDING_APPROVAL'
       GROUP BY operation_type ORDER BY c DESC`
    )
    .all(pid) as Array<{ operation_type: string; c: number; oldest: string }>;
  const pendingTotal = pendingRows.reduce((n, r) => n + Number(r.c || 0), 0);
  checks.push({
    label: 'موافقات معلقة',
    ok: pendingTotal === 0,
    detail:
      pendingTotal === 0
        ? 'لا توجد موافقات معلقة.'
        : `${pendingTotal} موافقة معلقة: ${pendingRows
            .map((r) => `${OPERATION_TYPE_AR[r.operation_type] || r.operation_type} ×${r.c}`)
            .join('، ')} — أقدمها منذ ${ageDays(oldestRequestedAt(pendingRows), today)} يوم.`,
    blocker: true
  });

  // 3. Closed shifts never received by the manager (envelope not handed over).
  const unreceived = await db
    .prepare(
      `SELECT shift_number, shift_name FROM fd_shifts
       WHERE property_id = ? AND status = 'CLOSED' AND received_by IS NULL ORDER BY closed_at ASC`
    )
    .all(pid) as Array<{ shift_number: string; shift_name: string }>;
  checks.push({
    label: 'ورديات مغلقة بانتظار الاستلام',
    ok: unreceived.length === 0,
    detail:
      unreceived.length === 0
        ? 'كل الورديات المغلقة تم استلامها.'
        : unreceived.map((s) => `وردية ${SHIFT_NAME_AR[s.shift_name] || s.shift_name} ${s.shift_number}`).join('، '),
    blocker: true
  });

  // 4. Shifts whose counted cash differed from expected (shortage/overage).
  const variance = await db
    .prepare(
      `SELECT shift_number, shift_name, status, variance FROM fd_shifts
       WHERE property_id = ? AND status != 'OPEN' AND variance IS NOT NULL AND ABS(variance) > 0.005
       ORDER BY closed_at DESC LIMIT 5`
    )
    .all(pid) as Array<{ shift_number: string; shift_name: string; status: string; variance: number }>;
  checks.push({
    label: 'فروقات في الورديات',
    ok: variance.length === 0,
    detail:
      variance.length === 0
        ? 'لا توجد فروقات بين المتوقع والمعدود في الورديات.'
        : variance
            .map(
              (s) =>
                `وردية ${SHIFT_NAME_AR[s.shift_name] || s.shift_name} ${s.shift_number}: فرق ${fmtMoney(
                  Number(s.variance),
                  'EGP'
                )}`
            )
            .join('، '),
    blocker: true
  });

  // 5. Folio charges awaiting approval — informational (each maps to an
  // approval request, so they are NOT a second blocker).
  const pendingCharges = await db
    .prepare(
      `SELECT b.currency AS currency, COUNT(*) AS c, COALESCE(SUM(fc.total_amount), 0) AS total
       FROM folio_charges fc JOIN bookings b ON b.id = fc.booking_id
       WHERE fc.property_id = ? AND fc.status = 'PENDING_APPROVAL' GROUP BY b.currency`
    )
    .all(pid) as Array<{ currency: string; c: number; total: number }>;
  const pendingChargeCount = pendingCharges.reduce((n, r) => n + Number(r.c || 0), 0);
  checks.push({
    label: 'رسوم بانتظار الاعتماد',
    ok: pendingChargeCount === 0,
    detail:
      pendingChargeCount === 0
        ? 'لا توجد رسوم بانتظار الاعتماد.'
        : `${pendingChargeCount} رسم بانتظار الاعتماد: ${pendingCharges
            .map((r) => `${fmtMoney(Number(r.total), String(r.currency))}`)
            .join('، ')} — تُعتمد من مركز الموافقات.`,
    blocker: false
  });

  // 6. Today's arrivals not yet checked in (attention, not a blocker —
  // they may still arrive, or be marked no-show).
  const arrivals = await db
    .prepare(
      `SELECT s.check_in_date AS d, r.room_number, g.full_name_ar AS guest_name
       FROM stays s JOIN rooms r ON r.id = s.room_id
       LEFT JOIN stay_guests sg ON sg.stay_id = s.id AND sg.is_primary = ?
       LEFT JOIN guests g ON g.id = sg.guest_id
       WHERE s.property_id = ? AND s.check_in_date <= ? AND s.status = 'CONFIRMED'
       ORDER BY s.check_in_date ASC, r.room_number ASC`
    )
    .all(true, pid, today) as Array<{ d: string; room_number: string; guest_name: string | null }>;
  checks.push({
    label: 'وصول متوقع لم يسجّل دخول بعد',
    ok: arrivals.length === 0,
    detail:
      arrivals.length === 0
        ? 'كل وصول اليوم سجّل دخوله.'
        : arrivals
            .map((a) => `غرفة ${a.room_number} (${a.guest_name || 'ضيف'} — وصول ${a.d === today ? 'اليوم' : a.d})`)
            .join('، '),
    blocker: false
  });

  // 7. Today's departures not yet checked out (attention — late checkout).
  const departures = await db
    .prepare(
      `SELECT s.check_out_date AS d, r.room_number, g.full_name_ar AS guest_name
       FROM stays s JOIN rooms r ON r.id = s.room_id
       LEFT JOIN stay_guests sg ON sg.stay_id = s.id AND sg.is_primary = ?
       LEFT JOIN guests g ON g.id = sg.guest_id
       WHERE s.property_id = ? AND s.check_out_date <= ? AND s.status = 'CHECKED_IN'
       ORDER BY s.check_out_date ASC, r.room_number ASC`
    )
    .all(true, pid, today) as Array<{ d: string; room_number: string; guest_name: string | null }>;
  checks.push({
    label: 'مغادرة متوقعة لم تسجّل خروج بعد',
    ok: departures.length === 0,
    detail:
      departures.length === 0
        ? 'كل مغادرة اليوم سجّلت خروجها.'
        : departures
            .map((a) => `غرفة ${a.room_number} (${a.guest_name || 'ضيف'} — مغادرة ${a.d === today ? 'اليوم' : a.d})`)
            .join('، '),
    blocker: false
  });

  const ready = checks.filter((c) => c.blocker).every((c) => c.ok);
  return { date: today, dateLabel: formatDateAr(today), ready, checks };
}

export async function getNightAuditAnswer(
  db: Db,
  pid: number,
  user: AuthUser
): Promise<{ answer: string; rich: OpsRich; sources: string[] }> {
  const d = await getNightAuditData(db, pid);
  const rich: OpsRich = {
    kind: 'ops',
    section: 'night_audit',
    date: d.date,
    dateLabel: d.dateLabel,
    ready: d.ready,
    checks: d.checks
  };
  const blockers = d.checks.filter((c) => c.blocker && !c.ok);
  const attention = d.checks.filter((c) => !c.blocker && !c.ok);
  const lines: string[] = [];
  lines.push(
    d.ready
      ? 'اليوم جاهز للإغلاق ✅ — لا ورديات مفتوحة، ولا موافقات معلقة، ولا ورديات بانتظار الاستلام، ولا فروقات.'
      : `لسه مش جاهز للإغلاق — اللي ناقص (${blockers.length}):`
  );
  for (const c of d.checks.filter((x) => x.blocker)) {
    lines.push(`${c.ok ? '✅' : '❌'} ${c.label}: ${c.detail}`);
  }
  if (attention.length > 0) {
    lines.push('يحتاج انتباه (لا يمنع الإغلاق):');
    for (const c of attention) {
      lines.push(`⚠️ ${c.label}: ${c.detail}`);
    }
  }
  lines.push('الإغلاق نفسه بيتم من صفحة الورديات (إغلاق الورديات) ومركز الموافقات — المساعد تقرير فقط، ما بيقفلش حاجة.');
  return {
    answer: lines.join('\n'),
    rich,
    sources: [`التدقيق الليلي • ${d.date}`]
  };
}

/* ------------------------- maintenance ------------------------- */

export interface MaintenanceData {
  date: string;
  dateLabel: string;
  tickets: OpsTicket[];
  preventiveDue: number;
  preventiveOverdue: number;
  preventiveUpcoming: number;
  openTickets: number;
}

function toOpsTicket(r: Record<string, unknown>, today: string): OpsTicket {
  const scheduled = r.scheduled_date ? String(r.scheduled_date).slice(0, 10) : null;
  return {
    ticketNumber: String(r.ticket_number || ''),
    roomNumber: r.room_number != null ? String(r.room_number) : null,
    category: String(r.category || ''),
    priority: String(r.priority || 'MEDIUM'),
    priorityLabel: MAINT_PRIORITY_AR[String(r.priority || 'MEDIUM')] || String(r.priority || ''),
    title: String(r.title || ''),
    status: String(r.status || ''),
    statusLabel: MAINT_STATUS_AR[String(r.status || '')] || String(r.status || ''),
    scheduledDate: scheduled,
    overdue: scheduled !== null && scheduled < today,
    isPreventive: Boolean(r.is_preventive),
    stopSale: Boolean(r.stop_sale_room),
    assignedName: r.assigned_name ? String(r.assigned_name) : null
  };
}

export async function getMaintenanceData(
  db: Db,
  pid: number,
  roomNumber?: string | null
): Promise<MaintenanceData> {
  const today = await todayInPropertyTimezone(db, pid);
  const roomId =
    roomNumber != null
      ? (
          await db.prepare(`SELECT id FROM rooms WHERE property_id = ? AND room_number = ?`).get(pid, roomNumber) as
            | { id: number }
            | undefined
        )?.id ?? null
      : null;
  const roomFilter = roomId !== null ? 'AND mr.room_id = ?' : '';
  const params: Array<string | number> = [pid, ...(roomId !== null ? [roomId] : [])];
  const rows = await db
    .prepare(
      `SELECT mr.*, r.room_number, u.full_name AS assigned_name
       FROM maintenance_requests mr
       LEFT JOIN rooms r ON r.id = mr.room_id
       LEFT JOIN users u ON u.id = mr.assigned_to
       WHERE mr.property_id = ? AND mr.status IN ('OPEN','IN_PROGRESS') ${roomFilter}
       ORDER BY mr.is_preventive DESC, mr.scheduled_date ASC, mr.id ASC LIMIT 50`
    )
    .all(...params) as Array<Record<string, unknown>>;
  const tickets = rows.map((r) => toOpsTicket(r, today));
  const preventiveDue = tickets.filter((t) => t.isPreventive && t.scheduledDate !== null && t.scheduledDate <= today).length;
  const preventiveOverdue = tickets.filter((t) => t.isPreventive && t.overdue).length;
  const preventiveUpcoming = tickets.filter(
    (t) => t.isPreventive && t.scheduledDate !== null && t.scheduledDate > today && t.scheduledDate <= addDaysISO(today, 7)
  ).length;
  const openTickets = tickets.filter((t) => !t.isPreventive).length;
  return { date: today, dateLabel: formatDateAr(today), tickets, preventiveDue, preventiveOverdue, preventiveUpcoming, openTickets };
}

export async function getMaintenanceAnswer(
  db: Db,
  pid: number,
  user: AuthUser,
  roomNumber?: string | null
): Promise<{ answer: string; rich: OpsRich; sources: string[] }> {
  const d = await getMaintenanceData(db, pid, roomNumber);
  const rich: OpsRich = {
    kind: 'ops',
    section: 'maintenance',
    date: d.date,
    dateLabel: d.dateLabel,
    tickets: d.tickets,
    preventiveDue: d.preventiveDue,
    preventiveOverdue: d.preventiveOverdue,
    preventiveUpcoming: d.preventiveUpcoming,
    openTickets: d.openTickets
  };
  const roomPart = roomNumber ? ` في غرفة ${roomNumber}` : '';
  const due = d.tickets.filter((t) => t.isPreventive && t.scheduledDate !== null && t.scheduledDate <= d.date);
  const lines: string[] = [];
  if (due.length === 0 && d.openTickets === 0) {
    lines.push(`لا توجد صيانة دورية مستحقة${roomPart} — ولا طلبات صيانة مفتوحة.`);
  } else {
    if (due.length > 0) {
      lines.push(
        `الصيانة الدورية المستحقة${roomPart} (${due.length} — منها ${d.preventiveOverdue} متأخرة): ${due
          .map((t) => `${t.ticketNumber} غرفة ${t.roomNumber || '—'} — ${t.title} (${t.priorityLabel}${t.overdue ? '، متأخرة' : ''})`)
          .join('، ')}.`
      );
    } else {
      lines.push(`لا توجد صيانة دورية مستحقة${roomPart}.`);
    }
    if (d.openTickets > 0) {
      const open = d.tickets.filter((t) => !t.isPreventive);
      lines.push(
        `طلبات صيانة مفتوحة (${d.openTickets}): ${open
          .slice(0, 5)
          .map((t) => `${t.ticketNumber} غرفة ${t.roomNumber || '—'} — ${t.title} (${t.statusLabel})`)
          .join('، ')}${d.openTickets > 5 ? ` — و${d.openTickets - 5} طلبات أخرى` : ''}.`
      );
    }
  }
  if (d.preventiveUpcoming > 0) {
    lines.push(`صيانة دورية قادمة خلال أسبوع: ${d.preventiveUpcoming}.`);
  }
  lines.push('تسجيل الصيانة وتغيير حالتها بيتم من صفحة النظافة وتجهيز الغرف (تبويب «الصيانة») — المساعد تقرير فقط.');
  return {
    answer: lines.join('\n'),
    rich,
    sources: [`الصيانة • ${d.date}`]
  };
}

/* ------------------------- leaderboard ------------------------- */

export interface LeaderboardData {
  date: string;
  dateLabel: string;
  period: OpsPeriod;
  periodLabel: string;
  rows: OpsLeaderRow[];
  myRank: number | null;
  ownOnly: boolean;
}

export async function getLeaderboardData(
  db: Db,
  pid: number,
  user: AuthUser,
  period: OpsPeriod
): Promise<LeaderboardData> {
  const today = await todayInPropertyTimezone(db, pid);
  const board = await leaderboard(db, pid, period, today);
  const rows: OpsLeaderRow[] = board.map((r, i) => ({
    rank: i + 1,
    name: r.full_name,
    points: r.points,
    roomsCompleted: r.rooms_completed
  }));
  const seeFull = canSeeFullOpsLeaderboard(user);
  const myIdx = board.findIndex((r) => r.user_id === user.id);
  const mine = myIdx >= 0 ? rows[myIdx] : null;
  const myRank = mine ? mine.rank : null;
  if (seeFull) {
    return { date: today, dateLabel: formatDateAr(today), period, periodLabel: PERIOD_AR[period], rows, myRank, ownOnly: false };
  }
  return {
    date: today,
    dateLabel: formatDateAr(today),
    period,
    periodLabel: PERIOD_AR[period],
    rows: mine ? [mine] : [],
    myRank,
    ownOnly: true
  };
}

export async function getLeaderboardAnswer(
  db: Db,
  pid: number,
  user: AuthUser,
  period: OpsPeriod
): Promise<{ answer: string; rich: OpsRich; sources: string[] }> {
  const d = await getLeaderboardData(db, pid, user, period);
  const rich: OpsRich = {
    kind: 'ops',
    section: 'leaderboard',
    date: d.date,
    dateLabel: d.dateLabel,
    period: d.period,
    periodLabel: d.periodLabel,
    rows: d.rows,
    myRank: d.myRank,
    ownOnly: d.ownOnly
  };
  if (d.rows.length === 0) {
    return {
      answer: d.ownOnly
        ? `لا توجد نقاط مسجلة باسمك ${d.periodLabel === 'اليوم' ? 'اليوم' : `في ${d.periodLabel}`} بعد — النقاط تُحتسب عند اعتماد غرفة جاهزة بعد فحص ناجح.`
        : `لا توجد نقاط مسجلة ${d.periodLabel === 'اليوم' ? 'اليوم' : `في ${d.periodLabel}`} بعد — النقاط تُحتسب عند اعتماد غرفة جاهزة بعد فحص ناجح.`,
      rich,
      sources: [`النظافة وتجهيز الغرف • ${d.date}`]
    };
  }
  const top = d.rows[0];
  const rest = d.rows
    .slice(1, 4)
    .map((r) => `${r.rank}. ${r.name} — ${r.points} نقطة (أكمل ${r.roomsCompleted} غرفة)`)
    .join('، ');
  const answer = d.ownOnly
    ? `نقاطك ${d.periodLabel === 'اليوم' ? 'اليوم' : `في ${d.periodLabel}`}: ${top.points} نقطة (أكملت ${top.roomsCompleted} غرفة) — ترتيبك ${d.myRank ?? '—'} من ${d.rows.length}.`
    : `الأول في النظافة ${d.periodLabel === 'اليوم' ? 'اليوم' : `في ${d.periodLabel}`}: ${top.name} — ${top.points} نقطة (أكمل ${top.roomsCompleted} غرفة).${rest ? ` يليه: ${rest}.` : ''}`;
  return { answer, rich, sources: [`النظافة وتجهيز الغرف • ${d.date}`] };
}

/* ------------------------- lost & found ------------------------- */

export interface LostFoundData {
  date: string;
  dateLabel: string;
  items: OpsLostItem[];
  heldCount: number;
  totalCount: number;
}

export async function getLostFoundData(
  db: Db,
  pid: number,
  filter: OpsLostFilter
): Promise<LostFoundData> {
  const today = await todayInPropertyTimezone(db, pid);
  const where =
    filter === 'HELD'
      ? `AND lf.status = 'HELD'`
      : filter === 'RETURNED'
        ? `AND lf.status IN ('CLAIMED','HANDED_TO_GUEST')`
        : filter === 'DISPOSED'
          ? `AND lf.status = 'DISPOSED'`
          : '';
  const rows = await db
    .prepare(
      `SELECT lf.*, r.room_number, u.full_name AS found_by_name
       FROM lost_found_items lf
       LEFT JOIN rooms r ON r.id = lf.room_id
       LEFT JOIN users u ON u.id = lf.found_by
       WHERE lf.property_id = ? ${where}
       ORDER BY CASE WHEN lf.status = 'HELD' THEN 0 ELSE 1 END, lf.id DESC LIMIT 20`
    )
    .all(pid) as Array<Record<string, unknown>>;
  const heldCount = Number(
    (
      await db
        .prepare(`SELECT COUNT(*) AS c FROM lost_found_items WHERE property_id = ? AND status = 'HELD'`)
        .get(pid) as { c: number }
    ).c || 0
  );
  const totalCount = Number(
    (await db.prepare(`SELECT COUNT(*) AS c FROM lost_found_items WHERE property_id = ?`).get(pid) as { c: number }).c || 0
  );
  const items: OpsLostItem[] = rows.map((r) => ({
    itemName: String(r.item_name || ''),
    roomNumber: r.room_number != null ? String(r.room_number) : null,
    status: String(r.status || ''),
    statusLabel: LOST_STATUS_AR[String(r.status || '')] || String(r.status || ''),
    foundAt: String(r.found_at || '').slice(0, 10),
    foundByName: r.found_by_name ? String(r.found_by_name) : null,
    claimedByName: String(r.claimed_by_name || '')
  }));
  return { date: today, dateLabel: formatDateAr(today), items, heldCount, totalCount };
}

export async function getLostFoundAnswer(
  db: Db,
  pid: number,
  user: AuthUser,
  filter: OpsLostFilter
): Promise<{ answer: string; rich: OpsRich; sources: string[] }> {
  const d = await getLostFoundData(db, pid, filter);
  const rich: OpsRich = {
    kind: 'ops',
    section: 'lost_found',
    date: d.date,
    dateLabel: d.dateLabel,
    items: d.items,
    heldCount: d.heldCount,
    totalCount: d.totalCount
  };
  if (d.items.length === 0) {
    const msg =
      filter === 'HELD'
        ? 'لا توجد مفقودات محفوظة حاليًا.'
        : filter === 'RETURNED'
          ? 'لا توجد مفقودات مُستلمة/مُسلَّمة بعد.'
          : filter === 'DISPOSED'
            ? 'لا توجد مفقودات أُتلفت بعد.'
            : 'لا توجد مفقودات مسجلة.';
    return { answer: msg, rich, sources: [`المفقودات • ${d.date}`] };
  }
  const held = d.items.filter((i) => i.status === 'HELD');
  const lines: string[] = [];
  if (filter === null || filter === 'HELD') {
    lines.push(
      `المفقودات المحفوظة (${d.heldCount}): ${held
        .map((i) => `${i.itemName}${i.roomNumber ? ` — غرفة ${i.roomNumber}` : ''} (وجدها ${i.foundByName || '—'} ${i.foundAt})`)
        .join('، ') || '—'}.`
    );
    const returned = d.totalCount - d.heldCount;
    if (returned > 0) {
      lines.push(`ومُستلمة/مُسلَّمة أو مُتلَفة: ${returned}.`);
    }
  } else {
    const label = filter === 'RETURNED' ? 'المُستلمة/المُسلَّمة' : 'المُتلَفة';
    lines.push(
      `المفقودات ${label} (${d.items.length}): ${d.items
        .map((i) => `${i.itemName}${i.roomNumber ? ` — غرفة ${i.roomNumber}` : ''}${i.claimedByName ? ` (استلمها ${i.claimedByName})` : ''}`)
        .join('، ')}.`
    );
  }
  lines.push('تسجيل المفقودات وتسليمها بيتم من صفحة النظافة وتجهيز الغرف (تبويب «المفقودات») — المساعد تقرير فقط.');
  return { answer: lines.join('\n'), rich, sources: [`المفقودات • ${d.date}`] };
}
