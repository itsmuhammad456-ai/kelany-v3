/**
 * Pending-approvals triage — AI assistant (wave-3 item 2).
 *
 * READ-ONLY. The assistant never approves, rejects, corrects or
 * reverses anything: it reads the same live sources as the Approvals
 * Center (approval_requests + getApprovalDetail) and helps the
 * manager triage what is pending. Every decision happens in the
 * Approvals Center itself.
 *
 * Rules (from the user's standing decisions):
 * - Gate `approvals.view`: anyone without it gets the standard
 *   permission refusal with NO numbers. Scoping mirrors the
 *   Approvals Center (§7.5): a manager (SYSTEM_ADMIN /
 *   HOTEL_MANAGER) sees every pending request; anyone else sees
 *   only their own (`requested_by = self`).
 * - A pending amount is NEVER counted as confirmed/collected money:
 *   every answer says so, and the totals here are pending totals
 *   only — they never enter cash, GL or trial-balance figures.
 * - No salaries ever: a PAYROLL_RUN detail shows the run number,
 *   period, employee COUNT and run total only — never per-employee
 *   salary lines (getApprovalDetail returns them; this service
 *   deliberately drops them).
 * - FX via STORED rate only, never 1:1: the "largest amount" flag
 *   and the base-currency total convert each amount through the
 *   stored rate; a row whose currency has no stored rate is left
 *   out of the comparison and the base total becomes null (the
 *   per-currency subtotals are always exact).
 * - Age is whole days from `requested_at` (UTC), the same semantics
 *   as the Approvals page (ownerTasksService ageDaysOf). The
 *   5+ days flag uses the settings-driven tier-2 threshold
 *   (`pending_aging_tier2_days`, default 5) from
 *   pendingAgingService — never a hard-coded 5.
 * - "Blocks checkout" means: the approval is linked to a booking
 *   that is currently CHECKED_IN and whose latest stay checks out
 *   today or tomorrow — the checkout decision needs this approval
 *   looked at first (checkout with pending-only coverage is allowed
 *   with an amber warning + manager notification, so this flag is
 *   a triage signal, not a hard block).
 * - Urgency order for "most urgent": blocks-checkout first, then
 *   oldest (age desc), then largest amount (base-converted).
 *
 * Detection lives here too (detectApprovalsTriageIntent): the
 * assistant's detectIntent calls it from block 0c14, AFTER the
 * review-reply block (0c13) and BEFORE availability (0d) — and
 * after rule 0, so «اعتمد الموافقة دي» is already refused as a
 * money action before it can reach the detail intent. The generic
 * «إيه الموافقات؟» (no «معلقة» / «أهم» / «من مين» / APR number)
 * still falls through to the existing `approvals_pending` intent
 * (rule 9) unchanged.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { ApprovalError } from './approvalService.ts';
import {
  displayKeyFor,
  getApprovalDetail,
  isManagerRole
} from './approvalDetailService.ts';
import { getBaseCurrency } from './fxService.ts';
import { resolveFxRate } from './fxCurrencyAssistantService.ts';
import { todayInPropertyTimezone } from './collectionService.ts';
import { daysAr, getPendingAgingSettings, pendingOperationLabel } from './pendingAgingService.ts';
import { addDaysISO, roundMoney } from '../utils/crypto.ts';


/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

export type ApprSection = 'list' | 'urgent' | 'by_requester' | 'detail';

export type ApprFlag = 'old' | 'blocks_checkout' | 'largest';

export interface ApprRow {
  requestNumber: string;
  operationType: string;
  typeLabel: string;
  amount: number;
  currency: string;
  /** Amount converted to the base currency at the STORED rate, or null when the currency has no stored rate. */
  amountBase: number | null;
  requesterName: string;
  requestedAt: string;
  ageDays: number;
  /** Pre-formatted age label («منذ يوم واحد» / «منذ 7 أيام») — the client shows it as-is. */
  ageLabel: string;
  bookingNumber: string | null;
  guestName: string | null;
  paymentMethod: string | null;
  /** Display method key (CASH / INSTAPAY / …) or null. */
  methodDisplay: string | null;
  flags: ApprFlag[];
  blocksCheckout: boolean;
  checkoutDate: string | null;
  tier2Days: number;
}

export interface ApprRequesterGroup {
  requesterName: string;
  count: number;
  /** Per-currency subtotals (exact, no conversion). */
  totalsByCurrency: Array<{ currency: string; amount: number }>;
  /** Total converted to base, or null when any row lacks a stored rate. */
  totalBase: number | null;
  oldestAgeDays: number;
  oldestRequestNumber: string;
}

export interface ApprBuffetOrder {
  orderNumber: string;
  guestName: string;
  roomNumber?: string;
  items: Array<{ name: string; qty: number; unitPrice: number; total: number }>;
  orderTotal: number;
}

/** Salary-safe detail: mirrors getApprovalDetail but NEVER carries
 * per-employee payroll lines (PAYROLL_RUN shows run number, period,
 * employee COUNT and run total only). */
export interface ApprDetail {
  requestNumber: string;
  operationType: string;
  typeLabel: string;
  kind: string;
  amount: number;
  currency: string;
  paymentMethod: string | null;
  methodDisplay: string | null;
  cashBoxName: string | null;
  status: string;
  statusAr: string;
  reason: string;
  requesterName: string;
  requestedAt: string;
  ageDays: number;
  ageLabel: string;
  booking?: {
    number: string;
    guestName: string;
    roomNumber?: string;
    checkIn?: string;
    checkOut?: string;
    total: number;
    approvedPaid: number;
    pending: number;
    due: number;
  };
  payment?: {
    number: string;
    method: string;
    methodDisplay: string;
    containerName?: string;
    currency: string;
    amount: number;
    fxRate?: number;
    fxSource?: string;
    fxAt?: string;
    reference?: string;
    direction: string;
  };
  buffet?: {
    collectionNumber: string;
    orders: ApprBuffetOrder[];
    ordersTotal: number;
    ordersCount: number;
  };
  expense?: { category: string; payee: string; recordedBy: string };
  exchange?: {
    direction: string;
    fromAmount: number;
    fromCurrency: string;
    toAmount: number;
    toCurrency: string;
    rate: number;
    rateSource?: string;
    rateAt?: string;
    voucherNumber: string;
  };
  advance?: {
    employeeName: string;
    amount: number;
    installments: number;
    remaining: number;
    voucherNumber: string;
  };
  payroll?: { runNumber: string; period: string; employeeCount: number; totalNet: number };
  profitDistribution?: {
    distributionNumber: string;
    periodName: string;
    totalProfit: number;
    totalDistributed: number;
    lines: Array<{ partnerName: string; sharePercent: number; amount: number; withdrawn: number; remaining: number }>;
  };
  partnerWithdrawal?: {
    withdrawalNumber: string;
    partnerName: string;
    amount: number;
    currency: string;
    containerName?: string;
    status: string;
    notes?: string;
  };
  shift?: {
    shiftName: string;
    lines: Array<{ method: string; expected: number; counted: number; difference: number }>;
    totalExpected: number;
    totalCounted: number;
    totalDifference: number;
  };
  discount?: {
    bookingNumber?: string;
    guestName?: string;
    original?: number;
    discount: number;
    final?: number;
  };
  rateChange?: {
    bookingNumber?: string;
    guestName?: string;
    roomNumber: string;
    baseNightlyRate: number;
    oldNightlyRate: number;
    requestedNightlyRate: number;
    nightlyDifference: number;
    nights: number;
    halfDayOld: number;
    halfDayNew: number;
    halfDayImpact: number;
    totalImpact: number;
    currency: string;
    reason: string;
  };
  cancelFee?: { bookingNumber?: string; guestName?: string; fee: number };
  journal?: {
    lines: Array<{ accountCode: string; accountName: string; debit: number; credit: number }>;
  };
  decisions: Array<{ level: number; decision: string; reason: string; deciderName: string; decidedAt: string }>;
  lastCorrection?: {
    fromMethod: string;
    toMethod: string;
    correctedByName: string;
    correctedAt: string;
    reason?: string;
  };
  unresolvedNote?: string;
}

export interface ApprRich {
  kind: 'appr';
  section: ApprSection;
  baseCurrency: string;
  /** 'all' = manager sees every pending request; 'own' = employee sees only their own. */
  scope: 'all' | 'own';
  tier1Days: number;
  tier2Days: number;
  rows: ApprRow[];
  totalCount: number;
  /** Sum of amounts converted to base at stored rates, or null when any row lacks a stored rate. */
  totalBase: number | null;
  totalsByCurrency: Array<{ currency: string; amount: number }>;
  groups: ApprRequesterGroup[];
  urgent: ApprRow | null;
  urgentReason: string;
  detail: ApprDetail | null;
  notFoundNumber: string | null;
}

export interface ApprAnswer {
  answer: string;
  rich: ApprRich | null;
  sources: string[];
  refused: boolean;
}

/** What detectApprovalsTriageIntent parsed from the question. */
export interface ApprDetected {
  intent: 'appr_list' | 'appr_urgent' | 'appr_by_requester' | 'appr_detail';
  approvalNumber?: string;
}

/* ------------------------------------------------------------------ */
/* gates                                                               */
/* ------------------------------------------------------------------ */

/** Approvals triage — same gate as the Approvals Center list
 * (`GET /api/approvals` requires `approvals.view`): SYSTEM_ADMIN,
 * HOTEL_MANAGER, FRONT_DESK_MANAGER, ACCOUNTING_MANAGER, ACCOUNTANT,
 * TREASURER and RESTAURANT_MANAGER hold it. RECEPTIONIST does NOT
 * (verified from the seed roles) — so a receptionist gets the
 * standard refusal with no numbers, exactly as the Center refuses
 * her; her own pending requests stay visible through the existing
 * generic `approvals_pending` answer (getMyPending), unchanged. */
export function canSeeApprovals(user: AuthUser): boolean {
  return user.permissions.includes('approvals.view');
}

/** §7.5 visibility: only a manager sees every request. */
export function seesAllApprovals(user: AuthUser): boolean {
  return isManagerRole(user);
}

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
/* ------------------------------------------------------------------ */

/** Same shape as assistantService fmtMoney («2,000.00 EGP»). */
function fmtApprMoney(n: number, currency: string): string {
  const v = Number(n || 0);
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

/** SQLite "YYYY-MM-DD HH:MM:SS" (UTC) → ms, same as the Approvals page. */
function parseTs(s?: string | null): number {
  if (!s) return 0;
  const t = Date.parse(String(s).replace(' ', 'T') + 'Z');
  return Number.isNaN(t) ? Date.parse(String(s)) : t;
}

/** Whole days since `requested_at` (UTC) — same as ownerTasksService ageDaysOf. */
function ageDaysOf(ts: string | null | undefined): number {
  const t = parseTs(ts);
  if (!t) return 0;
  return Math.max(0, Math.floor((Date.now() - t) / 86400000));
}

const APPROVAL_STATUS_AR: Record<string, string> = {
  PENDING_APPROVAL: 'معلق — بانتظار القرار',
  APPROVED: 'تمت الموافقة',
  REJECTED: 'مرفوض',
  REVERSED: 'تم عكسه',
  CANCELLED: 'ملغي'
};

const SERVER_METHOD_AR: Record<string, string> = {
  CASH: 'نقدي',
  CARD: 'بطاقة',
  BANK_TRANSFER: 'تحويل بنكي',
  CHEQUE: 'شيك',
  WALLET: 'محفظة',
  CORPORATE_AR: 'آجل — حساب شركة'
};

function serverMethodAr(method: string | null | undefined): string {
  if (!method) return '';
  return SERVER_METHOD_AR[String(method)] || String(method);
}

/**
 * Convert an amount to the base currency at the STORED rate only —
 * never 1:1. Returns null when the currency has no stored rate.
 */
export async function amountToBase(
  db: Db,
  propertyId: number,
  amount: number,
  currency: string,
  base: string
): Promise<number | null> {
  if (String(currency || '').toUpperCase() === base.toUpperCase()) {
    return roundMoney(Number(amount || 0));
  }
  const resolved = await resolveFxRate(db, propertyId, String(currency || ''), base);
  if (resolved.rate === null) return null;
  return roundMoney(Number(amount || 0) * resolved.rate);
}

async function sourcesFor(db: Db, propertyId: number): Promise<string[]> {
  return [`مركز الموافقات • ${await todayInPropertyTimezone(db, propertyId)}`];
}

async function baseRich(
  db: Db,
  propertyId: number,
  section: ApprSection,
  scope: 'all' | 'own',
  tier1Days: number,
  tier2Days: number
): Promise<Omit<ApprRich, 'rows' | 'totalCount' | 'totalBase' | 'totalsByCurrency' | 'groups' | 'urgent' | 'urgentReason' | 'detail' | 'notFoundNumber'>> {
  return { kind: 'appr', section, baseCurrency: await getBaseCurrency(db, propertyId), scope, tier1Days, tier2Days };
}

/* ------------------------------------------------------------------ */
/* detection (pure — no DB)                                            */
/* ------------------------------------------------------------------ */

/**
 * Detect a pending-approvals triage question in the normalised
 * question `q`. Returns null when it is not a triage question — the
 * generic «إيه الموافقات؟» (no «معلقة» / «أهم» / «من مين» / APR
 * number) falls through to the existing `approvals_pending` intent
 * (rule 9). Order inside: detail (APR number) → urgent → by
 * requester → list.
 */
export function detectApprovalsTriageIntent(q: string, rawQuestion: string): ApprDetected | null {
  void rawQuestion;
  // DETAIL first — the APR prefix is unique to approvals, so a bare
  // «APR-2026-0001» is unambiguous even with no «موافقة» word.
  // Action verbs («اعتمد…») never reach here — rule 0 already
  // refused them as money_action.
  const aprMatch = q.match(/apr-\d{4}-\d{4}/);
  if (aprMatch) {
    return { intent: 'appr_detail', approvalNumber: aprMatch[0].toUpperCase() };
  }

  const approvalWord = q.includes('موافقات') || q.includes('موافقه') || q.includes('اعتماد');
  if (!approvalWord) return null;

  // URGENT — «إيه أهم موافقة معلقة؟» / «أول موافقة لازم تخلص؟» /
  // «أخطر موافقة معلقة؟».
  const urgentWord =
    q.includes('اهم') || q.includes('اول') || q.includes('عاجل') || q.includes('اخطر') ||
    q.includes('مستعجل') || q.includes('يلحق') || q.includes('اسرع');
  if (urgentWord) {
    return { intent: 'appr_urgent' };
  }

  // BY REQUESTER — «الموافقات المعلقة من مين؟» / «مين اللي سجل
  // الموافقات؟» / «مين طالب الموافقات؟».
  const tokens = q.split(/[^a-z0-9\u0600-\u06FF]+/).filter(Boolean);
  const whoWord = tokens.includes('مين') || tokens.includes('من');
  const recorderWord =
    q.includes('سجل') || q.includes('طلب') || q.includes('عمل') || q.includes('بعت') ||
    q.includes('قدم') || q.includes('مسجل') || q.includes('معلق');
  if (whoWord && recorderWord) {
    return { intent: 'appr_by_requester' };
  }

  // LIST — «إيه الموافقات المعلقة؟» / «عندنا موافقات معلقة؟» /
  // «كم موافقة معلقة؟».
  const pendingWord =
    q.includes('معلق') || q.includes('منتظر') || q.includes('مستني') ||
    q.includes('لسه') || q.includes('متبقي');
  if (pendingWord) {
    return { intent: 'appr_list' };
  }

  return null;
}

/* ------------------------------------------------------------------ */
/* live pending list (shared by list / urgent / by-requester)         */
/* ------------------------------------------------------------------ */

interface PendingListResult {
  rows: ApprRow[];
  totalCount: number;
  totalBase: number | null;
  totalsByCurrency: Array<{ currency: string; amount: number }>;
  tier1Days: number;
  tier2Days: number;
  today: string;
}

/**
 * The visible pending approvals, oldest first — the same query shape
 * as GET /api/approvals (same columns, same §7.5 scoping), plus the
 * latest stay's checkout date and booking status for the
 * blocks-checkout flag, plus the linked payment's container kind for
 * the display method. Amounts are NOT converted here except for the
 * `amountBase` comparison field (stored rate only).
 */
export async function getVisiblePending(db: Db, user: AuthUser): Promise<PendingListResult> {
  const pid = user.propertyId;
  const base = await getBaseCurrency(db, pid);
  const settings = await getPendingAgingSettings(db, pid);
  const today = await todayInPropertyTimezone(db, pid);
  const scopeAll = seesAllApprovals(user);

  const rows = await db
    .prepare(
      `SELECT ar.*, u1.full_name AS requester_name, bk.booking_number,
              bk.status AS booking_status,
              g.full_name_ar AS guest_name_ar, g.full_name AS guest_name_en,
              (SELECT s.check_out_date FROM stays s WHERE s.booking_id = ar.booking_id ORDER BY s.id DESC LIMIT 1) AS checkout_date,
              cc.kind AS container_kind
       FROM approval_requests ar
       JOIN users u1 ON u1.id = ar.requested_by
       LEFT JOIN bookings bk ON bk.id = ar.booking_id
       LEFT JOIN guests g ON g.id = ar.guest_id
       LEFT JOIN payments pay ON pay.id = CASE WHEN ar.entity_type = 'PAYMENT' THEN CAST(ar.entity_id AS INTEGER) END
       LEFT JOIN cash_containers cc ON cc.id = pay.container_id
       WHERE ar.property_id = ? AND ar.status = 'PENDING_APPROVAL'
       ${scopeAll ? '' : 'AND ar.requested_by = ?'}
       ORDER BY ar.requested_at ASC`
    )
    .all(pid, ...(scopeAll ? [] : [user.id])) as Array<Record<string, unknown>>;

  const enriched: ApprRow[] = await Promise.all(rows.map(async (r) => {
    const currency = String(r.currency || base);
    const amount = roundMoney(Number(r.amount || 0));
    const ageDays = ageDaysOf(String(r.requested_at || ''));
    const checkoutDate = r.checkout_date ? String(r.checkout_date) : null;
    const blocksCheckout =
      String(r.booking_status || '') === 'CHECKED_IN' &&
      checkoutDate !== null &&
      checkoutDate <= addDaysISO(today, 1);
    return {
      requestNumber: String(r.request_number || ''),
      operationType: String(r.operation_type || ''),
      typeLabel: pendingOperationLabel(String(r.operation_type || '')),
      amount,
      currency,
      amountBase: await amountToBase(db, pid, amount, currency, base),
      requesterName: String(r.requester_name || ''),
      requestedAt: String(r.requested_at || ''),
      ageDays,
      ageLabel: `منذ ${daysAr(ageDays)}`,
      bookingNumber: r.booking_number ? String(r.booking_number) : null,
      guestName: r.guest_name_ar ? String(r.guest_name_ar) : r.guest_name_en ? String(r.guest_name_en) : null,
      paymentMethod: r.payment_method ? String(r.payment_method) : null,
      methodDisplay: displayKeyFor(String(r.payment_method || ''), r.container_kind ? String(r.container_kind) : null),
      flags: [] as ApprFlag[],
      blocksCheckout,
      checkoutDate,
      tier2Days: settings.tier2Days
    };
  }));

  // Flags: old (age >= settings tier-2) and largest (max base-
  // converted amount among the rows that convert).
  const convertible = enriched.filter((r) => r.amountBase !== null);
  const maxBase = convertible.length > 0 ? Math.max(...convertible.map((r) => r.amountBase as number)) : null;
  for (const r of enriched) {
    if (r.ageDays >= settings.tier2Days) r.flags.push('old');
    if (r.blocksCheckout) r.flags.push('blocks_checkout');
    if (maxBase !== null && r.amountBase !== null && r.amountBase === maxBase) r.flags.push('largest');
  }

  const totalsByCurrency: Array<{ currency: string; amount: number }> = [];
  for (const r of enriched) {
    const found = totalsByCurrency.find((t) => t.currency === r.currency);
    if (found) found.amount = roundMoney(found.amount + r.amount);
    else totalsByCurrency.push({ currency: r.currency, amount: r.amount });
  }
  const totalBase =
    enriched.length > 0 && enriched.every((r) => r.amountBase !== null)
      ? roundMoney(enriched.reduce((s, r) => s + (r.amountBase as number), 0))
      : null;

  return {
    rows: enriched,
    totalCount: enriched.length,
    totalBase,
    totalsByCurrency,
    tier1Days: settings.tier1Days,
    tier2Days: settings.tier2Days,
    today
  };
}

/** Urgency order: blocks-checkout first, then oldest, then largest (base-converted). */
export function sortByUrgency(rows: ApprRow[]): ApprRow[] {
  return [...rows].sort((a, b) => {
    if (a.blocksCheckout !== b.blocksCheckout) return a.blocksCheckout ? -1 : 1;
    if (a.ageDays !== b.ageDays) return b.ageDays - a.ageDays;
    const ab = a.amountBase ?? -1;
    const bb = b.amountBase ?? -1;
    if (ab !== bb) return bb - ab;
    return a.requestedAt < b.requestedAt ? -1 : a.requestedAt > b.requestedAt ? 1 : 0;
  });
}

function flagLabels(r: ApprRow): string[] {
  const out: string[] = [];
  if (r.flags.includes('blocks_checkout')) out.push('⚠️ تحجب مغادرة');
  if (r.flags.includes('old')) out.push(`⚠️ معلقة ${r.ageDays} أيام (أكتر من ${r.tier2Days} أيام)`);
  if (r.flags.includes('largest')) out.push('أكبر مبلغ معلق');
  return out;
}

function rowLine(r: ApprRow): string {
  const flags = flagLabels(r);
  const where = r.bookingNumber ? ` — ${r.bookingNumber}${r.guestName ? ` (${r.guestName})` : ''}` : '';
  return `${r.typeLabel} ${fmtApprMoney(r.amount, r.currency)} (${r.requestNumber}) — ${r.requesterName} — ${r.ageLabel}${where}${flags.length > 0 ? ` — ${flags.join('، ')}` : ''}`;
}

function pendingNote(scope: 'all' | 'own'): string {
  return (
    '\nالمبلغ المعلق ده مش مال مؤكد ولا محصَّل — ما يدخلش الخزنة ولا الدفتر لحد ما المدير يقرر من مركز الموافقات.' +
    (scope === 'own' ? '\nدي معلقاتك أنت بس — تفاصيل معلقات الآخرين من صلاحيات المدير.' : '')
  );
}

function emptyAnswer(scope: 'all' | 'own'): string {
  return scope === 'own'
    ? 'لا توجد موافقات معلقة باسمك حاليًا.'
    : 'لا توجد موافقات معلقة حاليًا — كل الطلبات اتقررت.';
}

/* ------------------------------------------------------------------ */
/* answers                                                             */
/* ------------------------------------------------------------------ */

/** «إيه الموافقات المعلقة؟» — oldest first, flags on each row. */
export async function getApprListAnswer(db: Db, user: AuthUser): Promise<ApprAnswer> {
  const pid = user.propertyId;
  const scope = seesAllApprovals(user) ? 'all' : 'own';
  const sources = await sourcesFor(db, pid);
  const list = await getVisiblePending(db, user);
  const common = await baseRich(db, pid, 'list', scope, list.tier1Days, list.tier2Days);

  if (list.totalCount === 0) {
    return {
      answer: emptyAnswer(scope),
      sources,
      refused: false,
      rich: { ...common, rows: [], totalCount: 0, totalBase: null, totalsByCurrency: [], groups: [], urgent: null, urgentReason: '', detail: null, notFoundNumber: null }
    };
  }

  const totalText =
    list.totalBase !== null
      ? `بإجمالي ${fmtApprMoney(list.totalBase, common.baseCurrency)} (بالعملة الأساسية)`
      : `بإجمالي ${list.totalsByCurrency.map((t) => fmtApprMoney(t.amount, t.currency)).join(' + ')}`;
  const shown = list.rows.slice(0, 10);
  const more = list.totalCount > shown.length ? `\n…و${list.totalCount - shown.length} طلبات تانية معلقة — شوفهم كلهم من مركز الموافقات.` : '';
  const answer =
    `عندنا ${list.totalCount === 1 ? 'موافقة واحدة معلقة' : list.totalCount === 2 ? 'موافقتين معلقتين' : `${list.totalCount} موافقات معلقة`} ${totalText} (الأقدم أولًا):\n${shown.map((r) => `• ${rowLine(r)}`).join('\n')}${more}${pendingNote(scope)}`;
  return {
    answer,
    sources,
    refused: false,
    rich: { ...common, rows: shown, totalCount: list.totalCount, totalBase: list.totalBase, totalsByCurrency: list.totalsByCurrency, groups: [], urgent: null, urgentReason: '', detail: null, notFoundNumber: null }
  };
}

/** «إيه أهم موافقة معلقة؟» — the single most urgent, with its reason. */
export async function getApprUrgentAnswer(db: Db, user: AuthUser): Promise<ApprAnswer> {
  const pid = user.propertyId;
  const scope = seesAllApprovals(user) ? 'all' : 'own';
  const sources = await sourcesFor(db, pid);
  const list = await getVisiblePending(db, user);
  const common = await baseRich(db, pid, 'urgent', scope, list.tier1Days, list.tier2Days);

  if (list.totalCount === 0) {
    return {
      answer: emptyAnswer(scope),
      sources,
      refused: false,
      rich: { ...common, rows: [], totalCount: 0, totalBase: null, totalsByCurrency: [], groups: [], urgent: null, urgentReason: '', detail: null, notFoundNumber: null }
    };
  }

  const top = sortByUrgency(list.rows)[0];
  const reasons: string[] = [];
  if (top.blocksCheckout) {
    reasons.push(
      `تحجب مغادرة — الضيف مغادر ${top.checkoutDate === list.today ? 'النهاردة' : 'بكره'} (${top.checkoutDate}) والموافقة دي على حجزه، فلازم تتقرر قبل المغادرة`
    );
  }
  if (top.flags.includes('old')) {
    reasons.push(`معلقة ${top.ageDays} أيام — أكتر من حد التصعيد (${top.tier2Days} أيام)`);
  }
  if (top.flags.includes('largest')) {
    reasons.push(`دي أكبر مبلغ معلق دلوقتي (${fmtApprMoney(top.amount, top.currency)})`);
  }
  if (reasons.length === 0) {
    reasons.push(`دي أقدم موافقة معلقة (${top.ageLabel})`);
  }
  const reasonText = reasons.join('؛ ');
  const answer =
    `أهم موافقة معلقة دلوقتي:\n• ${rowLine(top)}\nليه دي الأول؟ ${reasonText}.` +
    (list.totalCount > 1 ? `\nوفيه كمان ${list.totalCount - 1} موافقات معلقة غيرها.` : '') +
    pendingNote(scope);
  return {
    answer,
    sources,
    refused: false,
    rich: { ...common, rows: [top], totalCount: list.totalCount, totalBase: list.totalBase, totalsByCurrency: list.totalsByCurrency, groups: [], urgent: top, urgentReason: reasonText, detail: null, notFoundNumber: null }
  };
}

/** «الموافقات المعلقة من مين؟» — grouped by requester. */
export async function getApprByRequesterAnswer(db: Db, user: AuthUser): Promise<ApprAnswer> {
  const pid = user.propertyId;
  const scope = seesAllApprovals(user) ? 'all' : 'own';
  const sources = await sourcesFor(db, pid);
  const list = await getVisiblePending(db, user);
  const common = await baseRich(db, pid, 'by_requester', scope, list.tier1Days, list.tier2Days);

  if (list.totalCount === 0) {
    return {
      answer: emptyAnswer(scope),
      sources,
      refused: false,
      rich: { ...common, rows: [], totalCount: 0, totalBase: null, totalsByCurrency: [], groups: [], urgent: null, urgentReason: '', detail: null, notFoundNumber: null }
    };
  }

  const byName = new Map<string, ApprRow[]>();
  for (const r of list.rows) {
    const arr = byName.get(r.requesterName) || [];
    arr.push(r);
    byName.set(r.requesterName, arr);
  }
  const groups: ApprRequesterGroup[] = [...byName.entries()].map(([requesterName, rs]) => {
    const totalsByCurrency: Array<{ currency: string; amount: number }> = [];
    for (const r of rs) {
      const found = totalsByCurrency.find((t) => t.currency === r.currency);
      if (found) found.amount = roundMoney(found.amount + r.amount);
      else totalsByCurrency.push({ currency: r.currency, amount: r.amount });
    }
    const oldest = [...rs].sort((a, b) => b.ageDays - a.ageDays)[0];
    return {
      requesterName,
      count: rs.length,
      totalsByCurrency,
      totalBase: rs.every((r) => r.amountBase !== null) ? roundMoney(rs.reduce((s, r) => s + (r.amountBase as number), 0)) : null,
      oldestAgeDays: oldest.ageDays,
      oldestRequestNumber: oldest.requestNumber
    };
  });
  groups.sort((a, b) => b.count - a.count || (b.totalBase ?? -1) - (a.totalBase ?? -1));

  const lines = groups.map((g) => {
    const totalText =
      g.totalBase !== null
        ? fmtApprMoney(g.totalBase, common.baseCurrency)
        : g.totalsByCurrency.map((t) => fmtApprMoney(t.amount, t.currency)).join(' + ');
    const countText = g.count === 1 ? 'طلب واحد' : g.count === 2 ? 'طلبين' : `${g.count} طلبات`;
    return `• ${g.requesterName}: ${countText} بإجمالي ${totalText} — أقدم واحد ${g.oldestRequestNumber} (منذ ${daysAr(g.oldestAgeDays)})`;
  });
  const answer =
    `الموافقات المعلقة حسب اللي سجّلها:\n${lines.join('\n')}${pendingNote(scope)}`;
  return {
    answer,
    sources,
    refused: false,
    rich: { ...common, rows: list.rows.slice(0, 10), totalCount: list.totalCount, totalBase: list.totalBase, totalsByCurrency: list.totalsByCurrency, groups, urgent: null, urgentReason: '', detail: null, notFoundNumber: null }
  };
}

/* ------------------------------------------------------------------ */
/* detail — one approval, full detail before decision                  */
/* ------------------------------------------------------------------ */

async function buildApprDetail(
  db: Db,
  pid: number,
  row: Record<string, unknown>,
  resolved: Awaited<ReturnType<typeof getApprovalDetail>>
): Promise<ApprDetail> {
  const { request, detail } = resolved as {
    request: Record<string, unknown>;
    detail: Record<string, unknown>;
  };
  const ageDays = ageDaysOf(String(row.requested_at || ''));
  const d: ApprDetail = {
    requestNumber: String(row.request_number || ''),
    operationType: String(row.operation_type || ''),
    typeLabel: pendingOperationLabel(String(row.operation_type || '')),
    kind: String(detail.kind || 'GENERIC'),
    amount: roundMoney(Number(row.amount || 0)),
    currency: String(row.currency || await getBaseCurrency(db, pid)),
    paymentMethod: request.payment_method ? String(request.payment_method) : null,
    methodDisplay: null,
    cashBoxName: request.cash_box_name ? String(request.cash_box_name) : null,
    status: String(row.status || ''),
    statusAr: APPROVAL_STATUS_AR[String(row.status || '')] || String(row.status || ''),
    reason: String(row.reason || ''),
    requesterName: String(request.requested_by_name || ''),
    requestedAt: String(row.requested_at || ''),
    ageDays,
    ageLabel: `منذ ${daysAr(ageDays)}`,
    decisions: Array.isArray(request.decisions)
      ? (request.decisions as Array<Record<string, unknown>>).map((x) => ({
          level: Number(x.level || 0),
          decision: String(x.decision || ''),
          reason: String(x.reason || ''),
          deciderName: String(x.decider_name || ''),
          decidedAt: String(x.decided_at || '')
        }))
      : [],
    unresolvedNote: detail.unresolved_note ? String(detail.unresolved_note) : undefined
  };

  const booking = detail.booking as Record<string, unknown> | undefined;
  if (booking) {
    d.booking = {
      number: String(booking.number || ''),
      guestName: String(booking.guest_name || ''),
      roomNumber: booking.room_number ? String(booking.room_number) : undefined,
      checkIn: booking.check_in ? String(booking.check_in) : undefined,
      checkOut: booking.check_out ? String(booking.check_out) : undefined,
      total: roundMoney(Number(booking.total || 0)),
      approvedPaid: roundMoney(Number(booking.approved_paid || 0)),
      pending: roundMoney(Number(booking.pending || 0)),
      due: roundMoney(Number(booking.due || 0))
    };
  }
  const payment = detail.payment as Record<string, unknown> | undefined;
  if (payment) {
    d.payment = {
      number: String(payment.number || ''),
      method: String(payment.method || ''),
      methodDisplay: String(payment.method_display || payment.method || ''),
      containerName: payment.container_name ? String(payment.container_name) : undefined,
      currency: String(payment.currency || ''),
      amount: roundMoney(Number(payment.amount || 0)),
      fxRate: payment.fx_rate !== undefined ? Number(payment.fx_rate) : undefined,
      fxSource: payment.fx_source ? String(payment.fx_source) : undefined,
      fxAt: payment.fx_at ? String(payment.fx_at) : undefined,
      reference: payment.reference ? String(payment.reference) : undefined,
      direction: String(payment.direction || '')
    };
    d.methodDisplay = d.payment.methodDisplay;
  }
  const buffet = detail.buffet as
    | {
        collection_number: string;
        orders: Array<{
          order_number: string;
          guest_name: string;
          room_number?: string;
          items: Array<{ name: string; qty: number; unit_price: number; total: number }>;
          order_total: number;
        }>;
        orders_total: number;
        orders_count: number;
      }
    | undefined;
  if (buffet) {
    d.buffet = {
      collectionNumber: String(buffet.collection_number || ''),
      orders: buffet.orders.map((o) => ({
        orderNumber: String(o.order_number || ''),
        guestName: String(o.guest_name || ''),
        roomNumber: o.room_number ? String(o.room_number) : undefined,
        items: (o.items || []).map((it) => ({
          name: String(it.name || ''),
          qty: Number(it.qty || 0),
          unitPrice: roundMoney(Number(it.unit_price || 0)),
          total: roundMoney(Number(it.total || 0))
        })),
        orderTotal: roundMoney(Number(o.order_total || 0))
      })),
      ordersTotal: roundMoney(Number(buffet.orders_total || 0)),
      ordersCount: Number(buffet.orders_count || 0)
    };
  }
  const expense = detail.expense as Record<string, unknown> | undefined;
  if (expense) {
    d.expense = {
      category: String(expense.category || ''),
      payee: String(expense.payee || ''),
      recordedBy: String(expense.recorded_by || '')
    };
  }
  const exchange = detail.exchange as Record<string, unknown> | undefined;
  if (exchange) {
    d.exchange = {
      direction: String(exchange.direction || ''),
      fromAmount: roundMoney(Number(exchange.from_amount || 0)),
      fromCurrency: String(exchange.from_currency || ''),
      toAmount: roundMoney(Number(exchange.to_amount || 0)),
      toCurrency: String(exchange.to_currency || ''),
      rate: Number(exchange.rate || 0),
      rateSource: exchange.rate_source ? String(exchange.rate_source) : undefined,
      rateAt: exchange.rate_at ? String(exchange.rate_at) : undefined,
      voucherNumber: String(exchange.voucher_number || '')
    };
  }
  const advance = detail.advance as Record<string, unknown> | undefined;
  if (advance) {
    d.advance = {
      employeeName: String(advance.employee_name || ''),
      amount: roundMoney(Number(advance.amount || 0)),
      installments: Number(advance.installments || 0),
      remaining: roundMoney(Number(advance.remaining || 0)),
      voucherNumber: String(advance.voucher_number || '')
    };
  }
  // PAYROLL_RUN — salary-safe: run number, period, employee COUNT
  // and run total only. The per-employee salary lines that
  // getApprovalDetail returns are deliberately dropped here.
  const payroll = detail.payroll as
    | { run_number: string; period: string; employees: unknown[]; total_net: number }
    | undefined;
  if (payroll) {
    d.payroll = {
      runNumber: String(payroll.run_number || ''),
      period: String(payroll.period || ''),
      employeeCount: Array.isArray(payroll.employees) ? payroll.employees.length : 0,
      totalNet: roundMoney(Number(payroll.total_net || 0))
    };
  }
  const profitDistribution = detail.profitDistribution as Record<string, unknown> | undefined;
  if (profitDistribution) {
    d.profitDistribution = {
      distributionNumber: String(profitDistribution.distribution_number || ''),
      periodName: String(profitDistribution.period_name || ''),
      totalProfit: roundMoney(Number(profitDistribution.total_profit || 0)),
      totalDistributed: roundMoney(Number(profitDistribution.total_distributed || 0)),
      lines: Array.isArray(profitDistribution.lines)
        ? (profitDistribution.lines as Array<Record<string, unknown>>).map((l) => ({
            partnerName: String(l.partner_name || ''),
            sharePercent: Number(l.share_percent || 0),
            amount: roundMoney(Number(l.amount || 0)),
            withdrawn: roundMoney(Number(l.withdrawn || 0)),
            remaining: roundMoney(Number(l.remaining || 0))
          }))
        : []
    };
  }
  const partnerWithdrawal = detail.partnerWithdrawal as Record<string, unknown> | undefined;
  if (partnerWithdrawal) {
    d.partnerWithdrawal = {
      withdrawalNumber: String(partnerWithdrawal.withdrawal_number || ''),
      partnerName: String(partnerWithdrawal.partner_name || ''),
      amount: roundMoney(Number(partnerWithdrawal.amount || 0)),
      currency: String(partnerWithdrawal.currency || ''),
      containerName: partnerWithdrawal.container_name ? String(partnerWithdrawal.container_name) : undefined,
      status: String(partnerWithdrawal.status || ''),
      notes: partnerWithdrawal.notes ? String(partnerWithdrawal.notes) : undefined
    };
  }
  const shift = detail.shift as Record<string, unknown> | undefined;
  if (shift) {
    d.shift = {
      shiftName: String(shift.shift_name || ''),
      lines: Array.isArray(shift.lines)
        ? (shift.lines as Array<Record<string, unknown>>).map((l) => ({
            method: String(l.method || ''),
            expected: roundMoney(Number(l.expected || 0)),
            counted: roundMoney(Number(l.counted || 0)),
            difference: roundMoney(Number(l.difference || 0))
          }))
        : [],
      totalExpected: roundMoney(Number(shift.total_expected || 0)),
      totalCounted: roundMoney(Number(shift.total_counted || 0)),
      totalDifference: roundMoney(Number(shift.total_difference || 0))
    };
  }
  const discount = detail.discount as Record<string, unknown> | undefined;
  if (discount) {
    d.discount = {
      bookingNumber: discount.booking_number ? String(discount.booking_number) : undefined,
      guestName: discount.guest_name ? String(discount.guest_name) : undefined,
      original: discount.original !== undefined ? roundMoney(Number(discount.original)) : undefined,
      discount: roundMoney(Number(discount.discount || 0)),
      final: discount.final !== undefined ? roundMoney(Number(discount.final)) : undefined
    };
  }
  const rateChange = detail.rateChange as Record<string, unknown> | undefined;
  if (rateChange) {
    d.rateChange = {
      bookingNumber: rateChange.booking_number ? String(rateChange.booking_number) : undefined,
      guestName: rateChange.guest_name ? String(rateChange.guest_name) : undefined,
      roomNumber: String(rateChange.room_number || ''),
      baseNightlyRate: roundMoney(Number(rateChange.base_nightly_rate || 0)),
      oldNightlyRate: roundMoney(Number(rateChange.old_nightly_rate || 0)),
      requestedNightlyRate: roundMoney(Number(rateChange.requested_nightly_rate || 0)),
      nightlyDifference: roundMoney(Number(rateChange.nightly_difference || 0)),
      nights: Number(rateChange.nights || 0),
      halfDayOld: roundMoney(Number(rateChange.half_day_old || 0)),
      halfDayNew: roundMoney(Number(rateChange.half_day_new || 0)),
      halfDayImpact: roundMoney(Number(rateChange.half_day_impact || 0)),
      totalImpact: roundMoney(Number(rateChange.total_impact || 0)),
      currency: String(rateChange.currency || ''),
      reason: String(rateChange.reason || '')
    };
  }
  const cancelFee = detail.cancelFee as Record<string, unknown> | undefined;
  if (cancelFee) {
    d.cancelFee = {
      bookingNumber: cancelFee.booking_number ? String(cancelFee.booking_number) : undefined,
      guestName: cancelFee.guest_name ? String(cancelFee.guest_name) : undefined,
      fee: roundMoney(Number(cancelFee.fee || 0))
    };
  }
  const journal = detail.journal as Record<string, unknown> | undefined;
  if (journal) {
    d.journal = {
      lines: Array.isArray(journal.lines)
        ? (journal.lines as Array<Record<string, unknown>>).map((l) => ({
            accountCode: String(l.account_code || ''),
            accountName: String(l.account_name || ''),
            debit: roundMoney(Number(l.debit || 0)),
            credit: roundMoney(Number(l.credit || 0))
          }))
        : []
    };
  }
  const lastCorrection = request.last_correction as Record<string, unknown> | undefined;
  if (lastCorrection) {
    d.lastCorrection = {
      fromMethod: String(lastCorrection.from_method || ''),
      toMethod: String(lastCorrection.to_method || ''),
      correctedByName: String(lastCorrection.corrected_by_name || ''),
      correctedAt: String(lastCorrection.corrected_at || ''),
      reason: lastCorrection.reason ? String(lastCorrection.reason) : undefined
    };
  }
  return d;
}

/** «الموافقة APR-2026-0001 دي بتاعت إيه؟» — full detail before decision. */
export async function getApprDetailAnswer(db: Db, user: AuthUser, approvalNumber: string): Promise<ApprAnswer> {
  const pid = user.propertyId;
  const scope = seesAllApprovals(user) ? 'all' : 'own';
  const sources = await sourcesFor(db, pid);
  const number = String(approvalNumber || '').toUpperCase();
  const settings = await getPendingAgingSettings(db, pid);
  const common = await baseRich(db, pid, 'detail', scope, settings.tier1Days, settings.tier2Days);

  const row = await db
    .prepare(`SELECT * FROM approval_requests WHERE property_id = ? AND request_number = ?`)
    .get(pid, number) as Record<string, unknown> | undefined;
  if (!row) {
    return {
      answer: `لم أجد موافقة برقم ${number} — تأكد من الرقم (مثال APR-2026-0001) أو اسألني «إيه الموافقات المعلقة؟» عشان تشوف الأرقام الموجودة.`,
      sources,
      refused: false,
      rich: { ...common, rows: [], totalCount: 0, totalBase: null, totalsByCurrency: [], groups: [], urgent: null, urgentReason: '', detail: null, notFoundNumber: number }
    };
  }

  // §7.5 visibility — a non-manager may only see their own requests.
  // No numbers at all in this refusal.
  if (!seesAllApprovals(user) && Number(row.requested_by) !== user.id) {
    return {
      answer: 'دي موافقة مسجلة باسم موظف تاني — تفاصيل موافقات الآخرين من صلاحيات المدير.',
      sources,
      refused: true,
      rich: null
    };
  }

  let resolved: Awaited<ReturnType<typeof getApprovalDetail>>;
  try {
    resolved = await getApprovalDetail(db, pid, Number(row.id), user);
  } catch (e) {
    if (e instanceof ApprovalError) {
      return {
        answer: 'دي موافقة مسجلة باسم موظف تاني — تفاصيل موافقات الآخرين من صلاحيات المدير.',
        sources,
        refused: true,
        rich: null
      };
    }
    throw e;
  }
  const detail = await buildApprDetail(db, pid, row, resolved);

  const lines: string[] = [];
  const statusLine =
    detail.status === 'PENDING_APPROVAL'
      ? `الموافقة ${detail.requestNumber} (${detail.typeLabel}) — ${detail.statusAr} ${detail.ageLabel}:`
      : `الموافقة ${detail.requestNumber} (${detail.typeLabel}) — ${detail.statusAr}:`;
  lines.push(statusLine);
  lines.push(`المبلغ: ${fmtApprMoney(detail.amount, detail.currency)}${detail.methodDisplay ? ` — طريقة الدفع: ${detail.methodDisplay}` : detail.paymentMethod ? ` — طريقة الدفع: ${serverMethodAr(detail.paymentMethod)}` : ''}${detail.cashBoxName ? ` — الخزنة: ${detail.cashBoxName}` : ''}.`);
  lines.push(`سجّلها: ${detail.requesterName} — ${detail.reason || 'بلا سبب مكتوب'}.`);
  if (detail.booking) {
    const b = detail.booking;
    lines.push(
      `الحجز: ${b.number}${b.guestName ? ` — الضيف ${b.guestName}` : ''}${b.roomNumber ? ` — غرفة ${b.roomNumber}` : ''}${b.checkIn ? ` — من ${b.checkIn} إلى ${b.checkOut || ''}` : ''} — إجمالي الحجز ${fmtApprMoney(b.total, detail.currency)}، المحصَّل المعتمد ${fmtApprMoney(b.approvedPaid, detail.currency)}، المعلق ${fmtApprMoney(b.pending, detail.currency)}، المتبقي على الضيف ${fmtApprMoney(b.due, detail.currency)}.`
    );
  }
  if (detail.payment) {
    const p = detail.payment;
    lines.push(
      `الدفعة: ${p.number} — ${p.methodDisplay}${p.containerName ? ` (${p.containerName})` : ''} — ${fmtApprMoney(p.amount, p.currency)}${p.fxRate !== undefined ? ` — بسعر صرف ${p.fxRate}${p.fxSource ? ` (${p.fxSource})` : ''}` : ''}${p.reference ? ` — مرجع: ${p.reference}` : ''}.`
    );
  }
  if (detail.buffet) {
    const bf = detail.buffet;
    lines.push(`تحصيل بوفيه (${bf.collectionNumber}) — ${bf.ordersCount === 1 ? 'طلب واحد' : `${bf.ordersCount} طلبات`} بإجمالي ${fmtApprMoney(bf.ordersTotal, detail.currency)}:`);
    for (const o of bf.orders) {
      lines.push(`  • طلب ${o.orderNumber}${o.guestName ? ` — ${o.guestName}` : ''}${o.roomNumber ? ` — غرفة ${o.roomNumber}` : ''} — إجمالي الطلب ${fmtApprMoney(o.orderTotal, detail.currency)}:`);
      for (const it of o.items) {
        lines.push(`      ${it.name} × ${it.qty} بسعر ${fmtApprMoney(it.unitPrice, detail.currency)} = ${fmtApprMoney(it.total, detail.currency)}`);
      }
    }
  }
  if (detail.expense) {
    lines.push(`المصروف: فئة ${detail.expense.category} — المستلم ${detail.expense.payee} — سجّله ${detail.expense.recordedBy}.`);
  }
  if (detail.exchange) {
    const ex = detail.exchange;
    lines.push(
      `الصرافة: ${ex.direction === 'FOREIGN_TO_BASE' ? 'ضيف يبدّل عملة أجنبية لجنيه' : 'ضيف يبدّل جنيه لعملة أجنبية'} — ${fmtApprMoney(ex.fromAmount, ex.fromCurrency)} ← ${fmtApprMoney(ex.toAmount, ex.toCurrency)} — بسعر ${ex.rate}${ex.rateSource ? ` (${ex.rateSource})` : ''} — قسيمة ${ex.voucherNumber}.`
    );
  }
  if (detail.advance) {
    const ad = detail.advance;
    lines.push(`السلفة: ${ad.employeeName} — ${fmtApprMoney(ad.amount, detail.currency)} على ${ad.installments} قسط — المتبقي ${fmtApprMoney(ad.remaining, detail.currency)} — قسيمة ${ad.voucherNumber}.`);
  }
  if (detail.payroll) {
    const pr = detail.payroll;
    lines.push(`مسير رواتب: ${pr.runNumber} — شهر ${pr.period} — ${pr.employeeCount} موظف — إجمالي الصافي ${fmtApprMoney(pr.totalNet, detail.currency)} (تفاصيل الرواتب الفردية لا تظهر هنا).`);
  }
  if (detail.profitDistribution) {
    const pd = detail.profitDistribution;
    lines.push(`توزيع أرباح: ${pd.distributionNumber} — ${pd.periodName} — ربح ${fmtApprMoney(pd.totalProfit, detail.currency)}، الموزَّع ${fmtApprMoney(pd.totalDistributed, detail.currency)}:`);
    for (const l of pd.lines) {
      lines.push(`  • ${l.partnerName}: ${l.sharePercent}% = ${fmtApprMoney(l.amount, detail.currency)} (سحب ${fmtApprMoney(l.withdrawn, detail.currency)}، متبقي ${fmtApprMoney(l.remaining, detail.currency)})`);
    }
  }
  if (detail.partnerWithdrawal) {
    const w = detail.partnerWithdrawal;
    lines.push(`سحب أرباح شريك: ${w.partnerName} — ${fmtApprMoney(w.amount, w.currency)}${w.containerName ? ` — من ${w.containerName}` : ''} — ${w.withdrawalNumber}.`);
  }
  if (detail.shift) {
    const s = detail.shift;
    lines.push(`استلام وردية: ${s.shiftName} — المتوقع ${fmtApprMoney(s.totalExpected, detail.currency)}، المعدود ${fmtApprMoney(s.totalCounted, detail.currency)}، الفرق ${fmtApprMoney(s.totalDifference, detail.currency)}.`);
  }
  if (detail.discount) {
    const dc = detail.discount;
    lines.push(
      `الخصم: ${fmtApprMoney(dc.discount, detail.currency)}${dc.bookingNumber ? ` على حجز ${dc.bookingNumber}` : ''}${dc.guestName ? ` (${dc.guestName})` : ''}${dc.original !== undefined ? ` — الأصل ${fmtApprMoney(dc.original, detail.currency)} والنهائي ${fmtApprMoney(dc.final ?? 0, detail.currency)}` : ''}.`
    );
  }
  if (detail.rateChange) {
    const rc = detail.rateChange;
    lines.push(
      `تجاوز سعر الغرفة: ${rc.roomNumber ? `غرفة ${rc.roomNumber}` : ''}${rc.bookingNumber ? ` — حجز ${rc.bookingNumber}` : ''}${rc.guestName ? ` (${rc.guestName})` : ''} — السعر الأساسي ${fmtApprMoney(rc.baseNightlyRate, rc.currency)} لليلة، القديم ${fmtApprMoney(rc.oldNightlyRate, rc.currency)}، المطلوب ${fmtApprMoney(rc.requestedNightlyRate, rc.currency)} (فرق ${fmtApprMoney(rc.nightlyDifference, rc.currency)} لليلة × ${rc.nights} ليالي) — الأثر الكلي ${fmtApprMoney(rc.totalImpact, rc.currency)}.`
    );
  }
  if (detail.cancelFee) {
    lines.push(`رسوم إلغاء حجز: ${fmtApprMoney(detail.cancelFee.fee, detail.currency)}${detail.cancelFee.bookingNumber ? ` — حجز ${detail.cancelFee.bookingNumber}` : ''}${detail.cancelFee.guestName ? ` (${detail.cancelFee.guestName})` : ''}.`);
  }
  if (detail.journal) {
    lines.push('القيد اليدوي:');
    for (const l of detail.journal.lines) {
      lines.push(`  • ${l.accountCode} ${l.accountName} — مدين ${fmtApprMoney(l.debit, detail.currency)} / دائن ${fmtApprMoney(l.credit, detail.currency)}`);
    }
  }
  if (detail.unresolvedNote) {
    lines.push(detail.unresolvedNote);
  }
  if (detail.lastCorrection) {
    const lc = detail.lastCorrection;
    lines.push(`تصحيح طريقة الدفع: من ${lc.fromMethod} إلى ${lc.toMethod} — صحّحها ${lc.correctedByName} (${lc.correctedAt})${lc.reason ? ` — ${lc.reason}` : ''}.`);
  }
  if (detail.decisions.length > 0) {
    for (const dec of detail.decisions) {
      lines.push(`قرار سابق: ${dec.decision === 'APPROVED' ? 'موافقة' : 'رفض'} من ${dec.deciderName} (${dec.decidedAt})${dec.reason ? ` — ${dec.reason}` : ''}.`);
    }
  }
  lines.push('القرار (موافقة / رفض / تصحيح) من مركز الموافقات فقط — أنا بقرأ التفاصيل بس، ما بوافقش ولا برفضش ولا بصحّحش أي معاملة.');
  if (detail.status === 'PENDING_APPROVAL') {
    lines.push('والمبلغ المعلق ده مش مال مؤكد ولا محصَّل لحد ما المدير يقرر.');
  }

  return {
    answer: lines.join('\n'),
    sources,
    refused: false,
    rich: { ...common, rows: [], totalCount: 0, totalBase: null, totalsByCurrency: [], groups: [], urgent: null, urgentReason: '', detail, notFoundNumber: null }
  };
}
