/**
 * Audit-log questions — AI assistant (wave-3 item 3).
 *
 * READ-ONLY. The assistant never creates, edits or deletes an audit
 * row: it reads the same live source as the Audit Log page
 * (`audit_logs`, GET /api/admin/audit-logs) and answers who did what,
 * when, and what changed. Every decision still happens in the system
 * itself; the audit log records every action against whoever did it —
 * no role is exempt from being logged, and this service never hides
 * a row from a user who holds the gate.
 *
 * Rules (from the user's standing decisions):
 * - Gate `admin.audit`: the same gate as the Audit Log page
 *   (SYSTEM_ADMIN, HOTEL_MANAGER and ACCOUNTING_MANAGER hold it;
 *   FRONT_DESK_MANAGER, RECEPTIONIST and ACCOUNTANT do not —
 *   verified from the seed roles). Anyone without it gets the
 *   standard permission refusal with NO rows, names or numbers.
 * - No salaries ever: a PAYROLL_RUN row is shown by run number and
 *   period ONLY — its message_ar carries run totals and its
 *   before/after JSON carries per-employee gross/net salary lines
 *   (PAYROLL_LINE_CORRECTED), so both are never rendered for
 *   payroll rows. No other intent renders before/after JSON except
 *   the price-change intent, whose before/after carry nightly rates
 *   (booking money, never salaries).
 * - Pending money is never counted as confirmed/collected: the
 *   answers describe actions only; a pending payment row is shown
 *   as pending, and no totals are computed from pending rows.
 * - FX via STORED rate only, never 1:1: no conversion happens in
 *   this service at all — rates are shown exactly as the audit row
 *   recorded them, with the currency as recorded.
 * - Dates are property dates: "today" / "yesterday" come from
 *   `todayInPropertyTimezone` and each row's date from
 *   `utcTimestampToTimezoneDate` (created_at is UTC). Rows are
 *   fetched in a 3-day UTC window and filtered in JS, so a
 *   00:00–02:00 EET boundary never misplaces a row.
 *
 * Detection lives here too (detectAuditIntent): the assistant's
 * detectIntent calls it from block 0c15, AFTER the approvals-triage
 * block (0c14) and BEFORE availability (0d) — and the same result
 * is computed early as `auditWord` so the price-suggestion block
 * (0c7) and the natural-search block (0c11) never steal an audit
 * question: «مين غيّر سعر غرفة 101؟» is a who-changed-it question,
 * not a price suggestion, and «إيه اللي اتغير في الحجز
 * BK-2026-0001؟» is a what-changed question, not a search card.
 * The generic «إيه الموافقات؟» still falls through to the existing
 * `approvals_pending` intent (rule 9) unchanged, and «التدقيق
 * الليلي جاهز يتقفل؟» still reaches `ops_night_audit` (0c12)
 * unchanged — this service never matches «تدقيق ليلي».
 */

import type { Db } from '../db/database.ts';
import { escapeLike } from '../../src/lib/guestSearch.ts';
import type { AuthUser } from '../middleware/auth.ts';
import {
  propertyTimezone,
  todayInPropertyTimezone,
  utcTimestampToTimezoneDate
} from './collectionService.ts';
import { pendingOperationLabel } from './pendingAgingService.ts';
import { addDaysISO } from '../utils/crypto.ts';


/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

export type AuditSection =
  | 'today'
  | 'booking_history'
  | 'price_change'
  | 'logins'
  | 'approval_decisions';

export interface AuditDetected {
  intent:
    | 'audit_today'
    | 'audit_booking_history'
    | 'audit_price_change'
    | 'audit_logins'
    | 'audit_approval_decisions';
  /** 0 = today, -1 = yesterday (today/logins/decisions only). */
  dateOffset?: number;
  bookingNumber?: string;
  roomNumber?: string;
  decisionFilter?: 'approved' | 'rejected' | 'all';
}

export interface AuditRow {
  id: number;
  username: string;
  action: string;
  actionLabel: string;
  entityType: string;
  entityId: number;
  entityLabel: string | null;
  /** message_ar — null for payroll rows (salary-safe: totals live in it). */
  message: string | null;
  reason: string | null;
  /** Property date (YYYY-MM-DD) and time (HH:MM) of the row. */
  date: string;
  time: string;
  /** Payroll rows are shown by run number + period only. */
  isPayroll: boolean;
  payrollPeriod: string | null;
}

export interface AuditPriceRow {
  id: number;
  username: string;
  action: string;
  actionLabel: string;
  bookingNumber: string | null;
  roomNumber: string;
  oldRate: number | null;
  newRate: number | null;
  currency: string | null;
  oldHalfDay: number | null;
  newHalfDay: number | null;
  approvalNumber: string | null;
  reason: string | null;
  date: string;
  time: string;
}

export interface AuditLoginGroup {
  username: string;
  count: number;
  firstAt: string;
  lastAt: string;
}

export interface AuditDecisionRow {
  id: number;
  username: string;
  decision: 'approved' | 'rejected';
  requestNumber: string | null;
  operationType: string | null;
  typeLabel: string;
  reason: string | null;
  date: string;
  time: string;
  /** SYSTEM_ADMIN decided his own request — always flagged, as the log does. */
  selfDecision: boolean;
}

export interface AuditRich {
  kind: 'audit';
  section: AuditSection;
  /** «النهاردة» / «امبارح» (date intents) or '' (all-time intents). */
  dateLabel: string;
  date: string;
  rows: AuditRow[];
  totalCount: number;
  bookingNumber: string | null;
  roomNumber: string | null;
  /** Booking header (history only): guest + room + dates. */
  bookingHeader: string | null;
  priceRows: AuditPriceRow[];
  loginGroups: AuditLoginGroup[];
  totalLogins: number;
  decisions: AuditDecisionRow[];
  decisionFilter: 'approved' | 'rejected' | 'all';
  notFound: string | null;
}

export interface AuditAnswer {
  answer: string;
  sources: string[];
  refused: boolean;
  rich: AuditRich;
}

/* ------------------------------------------------------------------ */
/* gate                                                                */
/* ------------------------------------------------------------------ */

/** Audit questions — same gate as the Audit Log page
 * (`GET /api/admin/audit-logs` requires `admin.audit`):
 * SYSTEM_ADMIN, HOTEL_MANAGER and ACCOUNTING_MANAGER hold it.
 * FRONT_DESK_MANAGER, RECEPTIONIST and ACCOUNTANT do NOT (verified
 * from the seed roles) — so a receptionist gets the standard refusal
 * with no rows, exactly as the Audit Log page refuses her. */
export function canSeeAudit(user: AuthUser): boolean {
  return user.permissions.includes('admin.audit');
}

/* ------------------------------------------------------------------ */
/* Arabic action labels — the Audit Log page shows raw action codes;   */
/* the assistant shows a plain-Arabic label and falls back to the raw  */
/* code for any action not listed here, so nothing is ever hidden.     */
/* ------------------------------------------------------------------ */

export const AUDIT_ACTION_LABELS: Record<string, string> = {
  LOGIN: 'دخل على النظام',
  LOGOUT: 'خرج من النظام',
  USER_CREATED: 'أنشأ مستخدم',
  USER_UPDATED: 'عدّل مستخدم',
  ROLE_CREATED: 'أنشأ دور',
  ROLE_UPDATED: 'عدّل دور',
  ROLE_PERMISSIONS_UPDATED: 'عدّل صلاحيات دور',
  ROLE_DELETED: 'حذف دور',
  SETTINGS_UPDATED: 'عدّل الإعدادات',
  BOOKING_CREATED: 'أنشأ حجز',
  BOOKING_CANCELLED: 'ألغى حجز',
  STAY_MODIFIED: 'عدّل إقامة',
  STAY_CHECKED_IN: 'سكّن نزيل',
  STAY_CHECKED_OUT: 'خرّج نزيل',
  STAY_CANCELLED: 'ألغى إقامة',
  STAY_NO_SHOW: 'سجّل عدم حضور',
  STAY_ROOM_SWAPPED: 'بدّل غرفة نزيل',
  STAY_GUEST_CHANGED: 'غيّر نزيل الإقامة',
  RATE_CHANGE_REQUESTED: 'طلب خفض سعر الليلة',
  RATE_CHANGE_BY_SYSTEM_ADMIN: 'غيّر سعر الليلة مباشرة',
  RATE_CHANGE_APPROVED: 'اعتمد خفض سعر الليلة',
  RATE_CHANGE_REJECTED: 'رفض خفض سعر الليلة',
  PAYMENT_RECORDED_PENDING: 'سجّل دفعة معلّقة',
  PAYMENT_APPROVED: 'اعتمد دفعة',
  PAYMENT_REJECTED: 'رفض دفعة',
  PAYMENT_METHOD_CORRECTED: 'صحّح طريقة دفع',
  METHOD_CORRECTED: 'صحّح طريقة دفع',
  PAYMENT_GATEWAY_SETTLED: 'سوّى دفعة إلكترونية',
  FOLIO_CHARGE_ADDED: 'أضاف تكلفة على الفاتورة',
  GUEST_CREDIT_TOP_UP: 'شحن رصيد نزيل',
  GUEST_CREDIT_TOP_UP_RECORDED: 'سجّل شحن رصيد نزيل',
  GUEST_CREDIT_SPEND_RECORDED: 'سجّل صرف من رصيد نزيل',
  GUEST_MERGED: 'دمج ملفّي ضيف',
  APPROVAL_APPROVED: 'وافق على موافقة',
  APPROVAL_REJECTED: 'رفض موافقة',
  APPROVAL_REVERSED: 'عكس قرار موافقة',
  SELF_APPROVAL_BY_SYSTEM_ADMIN: 'اعتمد موافقة بنفسه (مدير النظام)',
  SELF_REJECTION_BY_SYSTEM_ADMIN: 'رفض موافقة بنفسه (مدير النظام)',
  EXPENSE_RECORDED: 'سجّل مصروف',
  EXPENSE_APPROVED: 'اعتمد مصروف',
  EXPENSE_REJECTED: 'رفض مصروف',
  CURRENCY_EXCHANGE_APPROVED: 'اعتمد تحويل عملة',
  MANUAL_JOURNAL_CREATED: 'أنشأ قيد يدوي',
  MANUAL_JOURNAL_POSTED: 'رحّل قيد يدوي',
  MANUAL_JOURNAL_APPROVED: 'اعتمد قيد يدوي',
  MANUAL_JOURNAL_REJECTED: 'رفض قيد يدوي',
  JOURNAL_REVERSED: 'عكس قيد محاسبي',
  PAYROLL_RUN_CREATED: 'أنشأ مسير رواتب',
  PAYROLL_RUN_APPROVED: 'اعتمد مسير رواتب',
  PAYROLL_RUN_REJECTED: 'رفض مسير رواتب',
  PAYROLL_RUN_PAID: 'صرف مسير رواتب',
  PAYROLL_RUN_REVERSED: 'عكس مسير رواتب',
  PAYROLL_LINE_CORRECTED: 'صحّح سطر في مسير رواتب',
  ADVANCE_APPROVED: 'اعتمد سلفة',
  ADVANCE_REJECTED: 'رفض سلفة',
  LEAVE_REQUESTED: 'طلب إجازة',
  LEAVE_APPROVED: 'اعتمد إجازة',
  LEAVE_REJECTED: 'رفض إجازة',
  SHIFT_OPENED: 'فتح وردية',
  SHIFT_CLOSED: 'قفل وردية',
  SHIFT_RECEIVED: 'استلم وردية',
  STAFF_CARD_AUTO_CLOSED: 'أغلق بطاقة موظف تلقائيًا',
  STAFF_BUFFET_ORDER: 'سجّل طلب بوفيه لموظف',
  STAFF_BUFFET_PAYMENT: 'سجّل دفع بوفيه لموظف',
  STAFF_BUFFET_SETTLEMENT: 'سوّى حساب بوفيه موظف',
  TOUR_SUPPLIER_SETTLEMENT: 'سوّى حساب مورّد رحلات',
  PARTNER_CREATED: 'أنشأ شريك',
  PARTNER_SHARE_CHANGED: 'غيّر حصة شريك',
  PARTNER_WITHDRAWAL_RECORDED: 'سجّل سحب شريك',
  PARTNER_WITHDRAWAL_APPROVED: 'اعتمد سحب شريك',
  PARTNER_WITHDRAWAL_REJECTED: 'رفض سحب شريك',
  PARTNER_WITHDRAWAL_REVERSED: 'عكس سحب شريك',
  PROFIT_DISTRIBUTION_CREATED: 'أنشأ توزيع أرباح',
  PROFIT_DISTRIBUTION_SUBMITTED: 'أرسل توزيع أرباح للاعتماد',
  PROFIT_DISTRIBUTION_APPROVED: 'اعتمد توزيع أرباح',
  PROFIT_DISTRIBUTION_REJECTED: 'رفض توزيع أرباح',
  PROFIT_DISTRIBUTION_REVERSED: 'عكس توزيع أرباح',
  PROFIT_DISTRIBUTION_DELETED: 'حذف توزيع أرباح',
  OCR_SCANNED: 'مسح بطاقة ضيف',
  OCR_APPROVED: 'اعتمد بطاقة ضيف',
  OCR_DOCUMENT_DELETED: 'حذف مستند ضيف',
  OCR_IMAGE_VIEWED: 'عرض صورة بطاقة',
  LAUNDRY_SERVICE_CREATED: 'أنشأ خدمة لاندري',
  LAUNDRY_SERVICE_UPDATED: 'عدّل خدمة لاندري',
  LAUNDRY_SERVICE_DELETED: 'حذف خدمة لاندري',
  ROOM_TYPE_CREATED: 'أنشأ نوع غرفة',
  HR_MONTH_CLOSED: 'قفل شهر موارد بشرية',
  HR_MONTH_REOPENED: 'أعاد فتح شهر موارد بشرية'
};

export function auditActionLabel(action: string): string {
  return AUDIT_ACTION_LABELS[action] || action;
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

export function detectAuditIntent(q: string, rawQuestion: string): AuditDetected | null {
  // NOTE: «؟» (U+061F) sits inside \u0600-\u06FF, so a trailing «؟»
  // glues onto the last token («امبارح؟» ≠ «امبارح») — strip it
  // before tokenising, or yesterday/decision words at the end of a
  // question never match.
  const tokens = q
    .replace(/[؟?]/g, ' ')
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean);
  const whoWord = tokens.includes('مين') || tokens.includes('من');
  const roomMatch =
    q.match(/غرف[ةه]?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
  const bkMatch = rawQuestion.match(/BK-\d{4}-\d{4}/i);
  const todayWord = q.includes('النهارده') || q.includes('اليوم');
  const yesterdayWord =
    tokens.includes('امبارح') || tokens.includes('امس') || tokens.includes('البارح');
  const dateOffset = yesterdayWord ? -1 : 0;

  // 1. PRICE CHANGE — «مين غيّر سعر غرفة 101؟» — who + a change verb
  //    + سعر + a room (or «الليلة»). The room/«الليلة» requirement
  //    keeps «مين غيّر سعر الدولار؟» an FX question (0c0d owns it).
  const changeVerb =
    q.includes('غير') || q.includes('عدل') || q.includes('بدل') || q.includes('خفض') || q.includes('رفع');
  const priceWord = q.includes('سعر') || q.includes('اسعار');
  if (whoWord && changeVerb && priceWord && (roomMatch || q.includes('الليله'))) {
    return { intent: 'audit_price_change', roomNumber: roomMatch?.[1] };
  }

  // 2. BOOKING HISTORY — «إيه اللي اتغير في الحجز BK-2026-0001؟» /
  //    «إيه اللي اتغير في حجز غرفة 101؟».
  const changedWord =
    q.includes('اتغير') || q.includes('تغير') || q.includes('اتغيرت') || q.includes('تغيرت');
  const bookingWord = q.includes('حجز') || q.includes('حجوزات');
  if (changedWord && bookingWord) {
    return {
      intent: 'audit_booking_history',
      bookingNumber: bkMatch ? bkMatch[0].toUpperCase() : undefined,
      roomNumber: roomMatch?.[1]
    };
  }

  // 3. LOGINS — «مين دخل على النظام امبارح؟» / «مين دخل النهاردة؟».
  if (
    (q.includes('دخل') || q.includes('دخلوا') || q.includes('دخلت')) &&
    (q.includes('النظام') || q.includes('السيستم'))
  ) {
    return { intent: 'audit_logins', dateOffset };
  }

  // 4. APPROVAL DECISIONS — «فيه حد رفض موافقة النهاردة؟» /
  //    «مين وافق على موافقة امبارح؟». A date word is required so a
  //    bare «رفض موافقة» (an imperative) never lands here — rule 0
  //    refuses imperatives as money_action before this block runs.
  //    The reject/approve words are TOKEN-matched: «موافقه» contains
  //    «وافق» as a substring, so a plain substring check would call
  //    every «موافقة» question an approval.
  const rejectWord =
    tokens.includes('رفض') || tokens.includes('رفضت') || tokens.includes('رفضوا') ||
    tokens.includes('اترفض') || tokens.includes('اترفضت') || tokens.includes('اترفضوا') ||
    tokens.includes('مرفوض') || tokens.includes('مرفوضه');
  const approveWord =
    tokens.includes('وافق') || tokens.includes('وافقت') || tokens.includes('وافقوا') ||
    tokens.includes('اتوافق') || tokens.includes('اعتمد') || tokens.includes('اعتمدت') ||
    tokens.includes('اعتمدوا');
  const approvalWord = q.includes('موافقه') || q.includes('موافقات') || q.includes('اعتماد');
  if ((rejectWord || approveWord) && approvalWord && (todayWord || yesterdayWord)) {
    const decisionFilter: 'approved' | 'rejected' | 'all' =
      rejectWord && !approveWord ? 'rejected' : approveWord && !rejectWord ? 'approved' : 'all';
    return { intent: 'audit_approval_decisions', dateOffset, decisionFilter };
  }

  // 5. TODAY ACTIVITY — «مين عمل إيه النهاردة؟» / «سجل التدقيق
  //    النهاردة». The «مين عمل إيه» phrase is matched whole, so
  //    «مين عمل الوردية النهاردة؟» (a shifts question) never lands
  //    here. A dateless «مين عمل إيه؟» means today.
  const auditLogWord =
    q.includes('سجل التدقيق') || q.includes('سجل الاوديت') || q.includes('الاوديت');
  const didWhat =
    q.includes('مين عمل ايه') ||
    q.includes('مين اللي عمل ايه') ||
    q.includes('ايه اللي حصل') ||
    q.includes('ايه اللي جرى');
  if ((auditLogWord || didWhat) && (todayWord || yesterdayWord || !q.includes('بكره'))) {
    return { intent: 'audit_today', dateOffset };
  }
  if (auditLogWord) return { intent: 'audit_today', dateOffset: 0 };

  return null;
}

/* ------------------------------------------------------------------ */
/* live rows — same source as GET /api/admin/audit-logs                */
/* ------------------------------------------------------------------ */

interface AuditLogRow {
  id: number;
  user_id: number | null;
  username: string;
  action: string;
  entity_type: string;
  /** TEXT column in the schema — values are numeric strings. */
  entity_id: string | number;
  entity_label: string | null;
  message_ar: string | null;
  reason: string | null;
  created_at: string;
  before_json: string | null;
  after_json: string | null;
}

/** UTC 'YYYY-MM-DD HH:MM:SS' -> HH:MM in the given timezone. */
function utcTimestampToTimezoneTime(utcTs: string, timezone: string): string {
  const d = new Date(`${utcTs.replace(' ', 'T')}Z`);
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('hour')}:${get('minute')}`;
}

function parseJson(s: string | null): Record<string, unknown> | null {
  if (!s) return null;
  try {
    const v = JSON.parse(s) as unknown;
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Payroll run id -> period month, for the salary-safe payroll label. */
async function payrollPeriods(db: Db, propertyId: number): Promise<Map<number, string>> {
  const rows = await db
    .prepare('SELECT id, period_month FROM payroll_runs WHERE property_id = ?')
    .all(propertyId) as Array<{ id: number; period_month: string }>;
  return new Map(rows.map((r) => [r.id, r.period_month]));
}

function toAuditRow(
  row: AuditLogRow,
  tz: string,
  periods: Map<number, string>
): AuditRow {
  const isPayroll = row.entity_type === 'PAYROLL_RUN' || row.action.startsWith('PAYROLL');
  return {
    id: row.id,
    username: row.username,
    action: row.action,
    actionLabel: auditActionLabel(row.action),
    entityType: row.entity_type,
    // entity_id is a TEXT column — coerce for the numeric id / map keys.
    entityId: Number(row.entity_id) || 0,
    entityLabel: row.entity_label,
    // Payroll rows: message_ar carries run totals — never shown.
    message: isPayroll ? null : row.message_ar,
    reason: row.reason,
    date: utcTimestampToTimezoneDate(row.created_at, tz),
    time: utcTimestampToTimezoneTime(row.created_at, tz),
    isPayroll,
    payrollPeriod: isPayroll ? periods.get(Number(row.entity_id)) || null : null
  };
}

async function sourcesFor(db: Db, propertyId: number): Promise<string[]> {
  return [`سجل التدقيق • ${await todayInPropertyTimezone(db, propertyId)}`];
}

function baseRich(
  db: Db,
  propertyId: number,
  section: AuditSection,
  dateLabel: string,
  date: string
): AuditRich {
  return {
    kind: 'audit',
    section,
    dateLabel,
    date,
    rows: [],
    totalCount: 0,
    bookingNumber: null,
    roomNumber: null,
    bookingHeader: null,
    priceRows: [],
    loginGroups: [],
    totalLogins: 0,
    decisions: [],
    decisionFilter: 'all',
    notFound: null
  };
}

function dateLabelFor(dateOffset: number): string {
  return dateOffset === -1 ? 'امبارح' : 'النهاردة';
}

/** One row as a text line: the message when the writer supplied one
 * (it already says who did what), otherwise label + entity. Payroll
 * rows are always label + run number + period — never a message. */
function rowLine(r: AuditRow): string {
  if (r.isPayroll) {
    const period = r.payrollPeriod ? ` (شهر ${r.payrollPeriod})` : '';
    return `${r.time} — ${r.username}: ${r.actionLabel} — مسير ${r.entityLabel || ''}${period}`;
  }
  if (r.message) return `${r.time} — ${r.message}`;
  const entity = r.entityLabel
    ? ` ${r.entityLabel}`
    : r.entityType === 'USER'
      ? ''
      : ` (${r.entityType} #${r.entityId})`;
  return `${r.time} — ${r.username}: ${r.actionLabel}${entity}`;
}

/** Rows of one property date, newest first — fetched in a 3-day UTC
 * window and filtered in JS on the property date, so the 00:00–02:00
 * EET boundary never misplaces a row. */
async function rowsOnDate(
  db: Db,
  propertyId: number,
  targetDate: string,
  whereExtra: string,
  params: Array<string | number>
): Promise<AuditRow[]> {
  const tz = await propertyTimezone(db, propertyId);
  const periods = await payrollPeriods(db, propertyId);
  const rows = await db
    .prepare(
      `SELECT id, user_id, username, action, entity_type, entity_id, entity_label,
              message_ar, reason, created_at, before_json, after_json
       FROM audit_logs
       WHERE property_id = ? AND created_at >= ? ${whereExtra}
       ORDER BY id DESC LIMIT 500`
    )
    .all(propertyId, addDaysISO(targetDate, -3), ...params) as unknown as AuditLogRow[];
  return rows
    .filter((r) => utcTimestampToTimezoneDate(r.created_at, tz) === targetDate)
    .map((r) => toAuditRow(r, tz, periods));
}

/* ------------------------------------------------------------------ */
/* 1. «مين عمل إيه النهاردة؟» — latest actions of the day             */
/* ------------------------------------------------------------------ */

export async function getAuditTodayAnswer(
  db: Db,
  user: AuthUser,
  dateOffset = 0
): Promise<AuditAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const targetDate = addDaysISO(today, dateOffset);
  const label = dateLabelFor(dateOffset);
  const sources = await sourcesFor(db, pid);
  const common = baseRich(db, pid, 'today', label, targetDate);

  const rows = await rowsOnDate(db, pid, targetDate, '', []);
  if (rows.length === 0) {
    return {
      answer: `${label === 'امبارح' ? 'امبارح' : 'النهاردة'} (${targetDate}) مفيش أي إجراء مسجَّل في سجل التدقيق.`,
      sources,
      refused: false,
      rich: { ...common, rows: [], totalCount: 0 }
    };
  }
  const shown = rows.slice(0, 10);
  const more =
    rows.length > shown.length
      ? `\n…و${rows.length - shown.length} إجراء تاني ${label} — شوفهم كلهم من صفحة سجل التدقيق.`
      : '';
  const countText =
    rows.length === 1
      ? 'إجراء واحد'
      : rows.length === 2
        ? 'إجراءين'
        : `${rows.length} إجراء`;
  return {
    answer:
      `${label === 'امبارح' ? 'امبارح' : 'النهاردة'} (${targetDate}) اتسجّل ${countText} في سجل التدقيق (الأحدث أولًا):\n${shown.map((r) => `• ${rowLine(r)}`).join('\n')}${more}`,
    sources,
    refused: false,
    rich: { ...common, rows: shown, totalCount: rows.length }
  };
}

/* ------------------------------------------------------------------ */
/* 2. «إيه اللي اتغير في الحجز BK-2026-0001؟» — one booking's history */
/* ------------------------------------------------------------------ */

export async function getAuditBookingHistoryAnswer(
  db: Db,
  user: AuthUser,
  bookingNumber?: string,
  roomNumber?: string
): Promise<AuditAnswer> {
  const pid = user.propertyId;
  const sources = await sourcesFor(db, pid);
  const common = baseRich(db, pid, 'booking_history', '', await todayInPropertyTimezone(db, pid));

  // Resolve the booking: by number, or the latest booking of a room.
  let booking: { id: number; booking_number: string } | undefined;
  if (bookingNumber) {
    booking = await db
      .prepare('SELECT id, booking_number FROM bookings WHERE property_id = ? AND booking_number = ?')
      .get(pid, bookingNumber) as { id: number; booking_number: string } | undefined;
  } else if (roomNumber) {
    booking = await db
      .prepare(
        `SELECT b.id, b.booking_number FROM bookings b
         JOIN stays s ON s.booking_id = b.id
         WHERE b.property_id = ? AND s.room_id = (SELECT id FROM rooms WHERE property_id = ? AND room_number = ?)
         ORDER BY s.check_in_date DESC LIMIT 1`
      )
      .get(pid, pid, roomNumber) as { id: number; booking_number: string } | undefined;
  }
  if (!bookingNumber && !roomNumber) {
    return {
      answer:
        'قولي رقم الحجز — مثال BK-2026-0001 — أو رقم الغرفة، وأجيبلك كل اللي اتغير فيه من سجل التدقيق.',
      sources,
      refused: false,
      rich: { ...common, notFound: 'no-target' }
    };
  }
  if (!booking) {
    const asked = bookingNumber || `غرفة ${roomNumber}`;
    return {
      answer: `مفيش حجز برقم ${asked} في النظام — اتأكد من الرقم وحاول تاني.`,
      sources,
      refused: false,
      rich: { ...common, bookingNumber: bookingNumber || null, roomNumber: roomNumber || null, notFound: asked }
    };
  }

  const tz = await propertyTimezone(db, pid);
  const periods = await payrollPeriods(db, pid);
  const rows = await db
    .prepare(
      `SELECT id, user_id, username, action, entity_type, entity_id, entity_label,
              message_ar, reason, created_at, before_json, after_json
       FROM audit_logs
       WHERE property_id = ?
         AND ((entity_type = 'BOOKING' AND (entity_label = ? OR entity_id = ?))
           OR (entity_type = 'STAY' AND entity_id IN (SELECT id FROM stays WHERE booking_id = ?)))
       ORDER BY id DESC LIMIT 15`
    )
    .all(pid, booking.booking_number, booking.id, booking.id) as unknown as AuditLogRow[];

  // Header: guest + room + dates of the booking, from the live booking.
  const head = await db
    .prepare(
      `SELECT g.full_name AS guestName, rm.room_number AS roomNumber, s.check_in_date AS checkIn, s.check_out_date AS checkOut
       FROM bookings b
       LEFT JOIN guests g ON g.id = b.primary_guest_id
       LEFT JOIN stays s ON s.booking_id = b.id
       LEFT JOIN rooms rm ON rm.id = s.room_id
       WHERE b.id = ? ORDER BY s.check_in_date LIMIT 1`
    )
    .get(booking.id) as
    | { guestName: string | null; roomNumber: string | null; checkIn: string | null; checkOut: string | null }
    | undefined;
  const bookingHeader = head
    ? `${head.guestName || 'ضيف'} — غرفة ${head.roomNumber || '؟'} — ${head.checkIn || '؟'} إلى ${head.checkOut || '؟'}`
    : null;

  const auditRows = rows.map((r) => toAuditRow(r, tz, periods));
  if (auditRows.length === 0) {
    return {
      answer: `الحجز ${booking.booking_number} مفيش عليه أي إجراء مسجَّل في سجل التدقيق.`,
      sources,
      refused: false,
      rich: {
        ...common,
        bookingNumber: booking.booking_number,
        bookingHeader,
        rows: [],
        totalCount: 0
      }
    };
  }
  return {
    answer:
      `اللي اتغير في الحجز ${booking.booking_number}${bookingHeader ? ` (${bookingHeader})` : ''} — ${auditRows.length === 1 ? 'إجراء واحد' : `${auditRows.length} إجراء`} (الأحدث أولًا):\n${auditRows.map((r) => `• ${r.date} ${rowLine(r)}`).join('\n')}`,
    sources,
    refused: false,
    rich: {
      ...common,
      bookingNumber: booking.booking_number,
      roomNumber: roomNumber || null,
      bookingHeader,
      rows: auditRows,
      totalCount: auditRows.length
    }
  };
}

/* ------------------------------------------------------------------ */
/* 3. «مين غيّر سعر غرفة 101؟» — who changed a room price, before/after */
/* ------------------------------------------------------------------ */

export async function getAuditPriceChangeAnswer(
  db: Db,
  user: AuthUser,
  roomNumber?: string
): Promise<AuditAnswer> {
  const pid = user.propertyId;
  const sources = await sourcesFor(db, pid);
  const common = baseRich(db, pid, 'price_change', '', await todayInPropertyTimezone(db, pid));

  if (!roomNumber) {
    return {
      answer: 'قولي رقم الغرفة — مثال 101 — وأجيبلك مين غيّر سعرها وإمتى وبكام كان وبكام بقى.',
      sources,
      refused: false,
      rich: { ...common, notFound: 'no-room' }
    };
  }
  const tz = await propertyTimezone(db, pid);
  const rows = await db
    .prepare(
      `SELECT id, user_id, username, action, entity_type, entity_id, entity_label,
              message_ar, reason, created_at, before_json, after_json
       FROM audit_logs
       WHERE property_id = ?
         AND action IN ('RATE_CHANGE_REQUESTED', 'RATE_CHANGE_BY_SYSTEM_ADMIN', 'RATE_CHANGE_APPROVED', 'RATE_CHANGE_REJECTED')
         AND message_ar LIKE ? ESCAPE '\\'
       ORDER BY id DESC LIMIT 10`
    )
    .all(pid, `%للغرفة ${escapeLike(String(roomNumber))} %`) as unknown as AuditLogRow[];

  const priceRows: AuditPriceRow[] = rows.map((r) => {
    const before = parseJson(r.before_json);
    const after = parseJson(r.after_json);
    // REQUESTED / REJECTED rows carry the asked-for rate in
    // after.requestedNightlyRate — after.nightlyRate there is the OLD
    // (unchanged) rate. APPROVED / direct rows carry the new rate in
    // after.nightlyRate.
    const isRequest =
      r.action === 'RATE_CHANGE_REQUESTED' || r.action === 'RATE_CHANGE_REJECTED';
    const newRate = isRequest
      ? numOrNull(after?.requestedNightlyRate) ?? numOrNull(after?.nightlyRate)
      : numOrNull(after?.nightlyRate) ?? numOrNull(after?.requestedNightlyRate);
    const currency =
      (typeof after?.currency === 'string' ? (after.currency as string) : null) ||
      (typeof before?.currency === 'string' ? (before.currency as string) : null) ||
      r.message_ar?.match(/إلى [\d,.]+ ([A-Z]{3})/)?.[1] ||
      null;
    return {
      id: r.id,
      username: r.username,
      action: r.action,
      actionLabel: auditActionLabel(r.action),
      bookingNumber: r.entity_label,
      roomNumber,
      oldRate: numOrNull(before?.nightlyRate),
      newRate,
      currency,
      oldHalfDay: numOrNull(before?.halfDayAmount),
      newHalfDay: numOrNull(after?.halfDayAmount),
      approvalNumber:
        (typeof after?.approvalRequestNumber === 'string'
          ? (after.approvalRequestNumber as string)
          : null) || r.message_ar?.match(/APR-\d{4}-\d{4}/)?.[0] || null,
      reason: r.reason,
      date: utcTimestampToTimezoneDate(r.created_at, tz),
      time: utcTimestampToTimezoneTime(r.created_at, tz)
    };
  });

  if (priceRows.length === 0) {
    return {
      answer: `مفيش أي تغيير سعر مسجَّل لغرفة ${roomNumber} في سجل التدقيق.`,
      sources,
      refused: false,
      rich: { ...common, roomNumber, priceRows: [], totalCount: 0 }
    };
  }
  const fmt = (n: number | null) =>
    n === null ? '؟' : n.toLocaleString('en-US', { maximumFractionDigits: 2 });
  const lines = priceRows.map((p) => {
    const verb =
      p.action === 'RATE_CHANGE_REQUESTED'
        ? 'طلب خفض'
        : p.action === 'RATE_CHANGE_APPROVED'
          ? 'اعتمد خفض'
          : p.action === 'RATE_CHANGE_REJECTED'
            ? 'رفض خفض'
            : 'غيّر مباشرة';
    const hd =
      p.oldHalfDay !== null && p.newHalfDay !== null && p.oldHalfDay !== p.newHalfDay
        ? ` ونصف اليوم من ${fmt(p.oldHalfDay)} إلى ${fmt(p.newHalfDay)}`
        : '';
    const apr = p.approvalNumber ? ` — الطلب ${p.approvalNumber}` : '';
    const bk = p.bookingNumber ? ` على الحجز ${p.bookingNumber}` : '';
    return `• ${p.date} ${p.time} — ${p.username} ${verb} سعر الليلة للغرفة ${p.roomNumber} من ${fmt(p.oldRate)} إلى ${fmt(p.newRate)}${p.currency ? ` ${p.currency}` : ''}${hd}${bk}${apr}`;
  });
  return {
    answer:
      `تغييرات سعر غرفة ${roomNumber} المسجَّلة في سجل التدقيق (الأحدث أولًا):\n${lines.join('\n')}`,
    sources,
    refused: false,
    rich: { ...common, roomNumber, priceRows, totalCount: priceRows.length }
  };
}

/* ------------------------------------------------------------------ */
/* 4. «مين دخل على النظام امبارح؟» — logins by day, grouped by user  */
/* ------------------------------------------------------------------ */

export async function getAuditLoginsAnswer(
  db: Db,
  user: AuthUser,
  dateOffset = 0
): Promise<AuditAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const targetDate = addDaysISO(today, dateOffset);
  const label = dateLabelFor(dateOffset);
  const sources = await sourcesFor(db, pid);
  const common = baseRich(db, pid, 'logins', label, targetDate);

  const rows = await rowsOnDate(db, pid, targetDate, `AND action = 'LOGIN' AND entity_type = 'USER'`, []);
  if (rows.length === 0) {
    return {
      answer: `${label === 'امبارح' ? 'امبارح' : 'النهاردة'} (${targetDate}) محدش دخل على النظام.`,
      sources,
      refused: false,
      rich: { ...common, totalLogins: 0 }
    };
  }
  const groupsMap = new Map<string, { count: number; firstAt: string; lastAt: string }>();
  for (const r of rows) {
    const g = groupsMap.get(r.username) || { count: 0, firstAt: r.time, lastAt: r.time };
    g.count += 1;
    if (r.time < g.firstAt) g.firstAt = r.time;
    if (r.time > g.lastAt) g.lastAt = r.time;
    groupsMap.set(r.username, g);
  }
  const groups: AuditLoginGroup[] = [...groupsMap.entries()]
    .map(([username, g]) => ({ username, ...g }))
    .sort((a, b) => b.count - a.count || a.username.localeCompare(b.username, 'ar'));
  const lines = groups.map((g) =>
    g.count === 1
      ? `• ${g.username}: مرة واحدة (${g.firstAt})`
      : `• ${g.username}: ${g.count} مرات (أول دخول ${g.firstAt} — آخر دخول ${g.lastAt})`
  );
  const userText = groups.length === 1 ? 'مستخدم واحد' : `${groups.length} مستخدمين`;
  return {
    answer:
      `${label === 'امبارح' ? 'امبارح' : 'النهاردة'} (${targetDate}) دخل على النظام ${userText} — ${rows.length === 1 ? 'دخول واحد' : `${rows.length} دخول`}:\n${lines.join('\n')}`,
    sources,
    refused: false,
    rich: { ...common, loginGroups: groups, totalLogins: rows.length }
  };
}

/* ------------------------------------------------------------------ */
/* 5. «فيه حد رفض موافقة النهاردة؟» — approval decisions of the day  */
/* ------------------------------------------------------------------ */

export async function getAuditApprovalDecisionsAnswer(
  db: Db,
  user: AuthUser,
  dateOffset = 0,
  decisionFilter: 'approved' | 'rejected' | 'all' = 'all'
): Promise<AuditAnswer> {
  const pid = user.propertyId;
  const today = await todayInPropertyTimezone(db, pid);
  const targetDate = addDaysISO(today, dateOffset);
  const label = dateLabelFor(dateOffset);
  const sources = await sourcesFor(db, pid);
  const common = baseRich(db, pid, 'approval_decisions', label, targetDate);
  common.decisionFilter = decisionFilter;

  const tz = await propertyTimezone(db, pid);
  const rows = await db
    .prepare(
      `SELECT al.id, al.user_id, al.username, al.action, al.entity_type, al.entity_id, al.entity_label,
              al.message_ar, al.reason, al.created_at, al.before_json, al.after_json,
              ar.request_number AS request_number, ar.operation_type AS operation_type
       FROM audit_logs al
       LEFT JOIN approval_requests ar ON ar.id = al.entity_id
       WHERE al.property_id = ?
         AND al.action IN ('APPROVAL_APPROVED', 'APPROVAL_REJECTED', 'SELF_APPROVAL_BY_SYSTEM_ADMIN', 'SELF_REJECTION_BY_SYSTEM_ADMIN')
         AND al.created_at >= ?
       ORDER BY al.id DESC LIMIT 100`
    )
    .all(pid, addDaysISO(targetDate, -3)) as unknown as Array<AuditLogRow & { request_number: string | null; operation_type: string | null }>;

  const decisions: AuditDecisionRow[] = rows
    .filter((r) => utcTimestampToTimezoneDate(r.created_at, tz) === targetDate)
    .map((r) => {
      const after = parseJson(r.after_json);
      const opType =
        r.operation_type ||
        (typeof after?.operationType === 'string' ? (after.operationType as string) : null);
      const rejected = r.action.includes('REJECT');
      return {
        id: r.id,
        username: r.username,
        decision: rejected ? ('rejected' as const) : ('approved' as const),
        requestNumber: r.request_number,
        operationType: opType,
        typeLabel: opType ? pendingOperationLabel(opType) : 'موافقة',
        reason: r.reason,
        date: utcTimestampToTimezoneDate(r.created_at, tz),
        time: utcTimestampToTimezoneTime(r.created_at, tz),
        selfDecision: r.action.startsWith('SELF_')
      };
    })
    .filter((d) => decisionFilter === 'all' || d.decision === decisionFilter);

  if (decisions.length === 0) {
    const noneText =
      decisionFilter === 'rejected'
        ? `محدش رفض أي موافقة ${label} (${targetDate}).`
        : decisionFilter === 'approved'
          ? `محدش وافق على أي موافقة ${label} (${targetDate}).`
          : `مفيش أي قرار موافقات ${label} (${targetDate}).`;
    return {
      answer: noneText,
      sources,
      refused: false,
      rich: { ...common, decisions: [], totalCount: 0 }
    };
  }
  const lines = decisions.map((d) => {
    const verb = d.decision === 'rejected' ? 'رفض' : 'وافق على';
    const req = d.requestNumber ? ` ${d.requestNumber}` : '';
    const self = d.selfDecision ? ' (قرار بنفسه — مدير النظام، مسجَّل في التدقيق)' : '';
    const reason = d.reason ? ` — السبب: ${d.reason}` : '';
    return `• ${d.time} — ${d.username} ${verb}${req} (${d.typeLabel})${self}${reason}`;
  });
  const head =
    decisionFilter === 'rejected'
      ? `الموافقات اللي اترفضت ${label} (${targetDate})`
      : decisionFilter === 'approved'
        ? `الموافقات اللي اتوافق عليها ${label} (${targetDate})`
        : `قرارات الموافقات ${label} (${targetDate})`;
  return {
    answer: `${head} — ${decisions.length === 1 ? 'قرار واحد' : `${decisions.length} قرار`}:\n${lines.join('\n')}`,
    sources,
    refused: false,
    rich: { ...common, decisions, totalCount: decisions.length }
  };
}
