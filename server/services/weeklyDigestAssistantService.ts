/**
 * Weekly owner digest — AI assistant (wave-3 item 20).
 *
 * Read-only answers summarising ONE week (or comparing two weeks) from
 * the LIVE data — the SAME sources and the SAME computation as the
 * Reports and GL pages, never a parallel definition that could drift:
 * - Revenue / expenses / net profit: getFinancialStatements (the P&L
 *   totals — incomeStatement.totalRevenue / totalExpense / netIncome),
 *   POSTED/REVERSED journals only, entry_date in the week. The same
 *   totals getReportsData puts in `financial`.
 * - Occupancy: the same overlap rule as reportsService.getReportsData
 *   (overlap nights in JS, statuses CONFIRMED/CHECKED_IN/CHECKED_OUT,
 *   roomNights / (totalRooms x 7 days)).
 * - Collections: APPROVED + INBOUND payments in the week, converted
 *   to the base currency with sumInBaseCurrency (latest stored rate
 *   only; currencies with no known rate are EXCLUDED and named, never
 *   added 1:1). PENDING payments never count.
 * - Buffet sales: pos_orders SUM(total_amount) where payment_status
 *   != 'VOIDED' — exactly the fbRange SQL in reportsService.
 *   pos_orders has no currency column; amounts are base currency by
 *   construction, no FX needed.
 * - Laundry: laundry_orders SUM(total_amount) where status !=
 *   'CANCELLED', by received_date in the week. Money settles at
 *   creation (the folio charge posts then), so the received date is
 *   the honest attribution.
 * - Tours: tour_bookings SUM(total_amount) where status !=
 *   'CANCELLED', by tour_date in the week (the date of the tour).
 * - Overdue collections: computeCollections (the collections page's
 *   own monitor) — overdueTotal / overdueCount as of today.
 * - Biggest booking: the booking with the largest SUM of
 *   stays.total_room_amount among stays checking in during the week
 *   (room total only — labelled «إجمالي الغرف», never the folio
 *   total, so the figure is exactly week-scoped and verifiable).
 * - Biggest expense: the largest EXPENSE account total in the week
 *   plus the largest single POSTED journal line — both excluding
 *   GL 5301 (payroll), exactly like the deeper-money top-expense
 *   answer. The ranking never itemises salaries.
 * - VIP arrivals: stays checking in during the week whose guest has
 *   vip_level != 'STANDARD' (the pre-arrival service's own rule).
 * - Anomalies: the anomaly-alerts service (getAlertsAnswer) — the
 *   same live alerts, most severe first, capped at 10.
 *
 * WEEK (Egyptian week, same rule as src/lib/weeklyCalendar.ts
 * weekStartISO): Saturday–Friday. The current week contains the
 * property date (todayInPropertyTimezone); the previous week is the
 * 7 days before it. Week labels are day + month only
 * («5 – 11 ديسمبر», «28 نوفمبر – 4 ديسمبر»).
 *
 * Intents:
 * - week_digest — «ملخص الأسبوع؟» / «الأسبوع ده عامل إزاي؟» /
 *   «تقرير الأسبوع» / «ملخص الأسبوع اللي فات» — the week's figures
 *   plus the notable items (biggest booking, biggest expense,
 *   overdue collections, VIP arrivals, anomalies). A single named
 *   metric («إيرادات الأسبوع ده كام؟») shows that metric only.
 * - week_compare — «مقارنة بالأسبوع اللي فات» — the current week
 *   vs the previous week, each metric with both figures, absolute
 *   difference and percentage change.
 *
 * A week "has data" when any of revenue / expense / collections /
 * buffet / laundry / tours is nonzero or roomNights > 0; an empty
 * week answers honestly with «مفيش بيانات» and no invented figure.
 * Percentage change = (cur - prev) / prev x 100; when the previous
 * week is zero (or negative) there IS no percentage — the answer
 * says so plainly instead of dividing by zero. Occupancy deltas are
 * always in percentage POINTS, never a relative %.
 *
 * PRIVACY (binding):
 * - NO salaries ever — the service never reads employees /
 *   payroll_runs; expense figures are TOTALS only, never itemised
 *   per account except the biggest-expense ranking, which excludes
 *   GL 5301 exactly like the deeper-money answers.
 * - NO national IDs — the service never selects id_number.
 * - Dates are day + month labels only («9 ديسمبر») — no years, no
 *   timestamps, no dates of birth.
 * - Gate: accounting.view — the same gate as the monthly-P&L
 *   endpoint (GET /accounting/monthly-pnl), the deeper-money
 *   answers, the month comparison and the cash-flow forecast. Seed
 *   holders: SYSTEM_ADMIN, HOTEL_MANAGER, ACCOUNTING_MANAGER,
 *   ACCOUNTANT. A receptionist or storekeeper (reports.view only)
 *   is refused with no figures.
 *
 * What is NOT built here (already answered elsewhere):
 * - «الأسبوع الجاي» (next week) — a FORECAST, owned by 0c10 /
 *   0c31. The detector returns null for any future marker
 *   (الجاي/القادم/المقبل) and never treats a future week as the
 *   digest week.
 * - «إشغال الأسبوع الجاي» — 0c10 forecast_occupancy. The 0c10
 *   occupancy line is guarded with !weekDigestWord so only the
 *   CURRENT week routes here.
 * - «مبيعات البوفيه الأسبوع ده» — would have been stolen by 0c6
 *   fb_sales_today; that line is guarded with !weekDigestWord.
 * - «إيرادات ومصروفات الأسبوع ده» — would have been stolen by 0c8
 *   money_pnl_detail (revenueWord && expenseWord, period 'month'
 *   — wrong month numbers); the whole 0c8 block is guarded with
 *   !weekDigestWord.
 * - «ملخص الصباح» — the morning briefing (no week word; the
 *   digest detector requires «أسبوع»).
 * - «فيه ليالي فاضية الأسبوع ده؟» — 0c10 empty nights (no digest
 *   trigger word); the detector deliberately does not fire on
 *   «فاضية».
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getFinancialStatements } from './accountingService.ts';
import { getBaseCurrency, sumInBaseCurrency } from './fxService.ts';
import { computeCollections, todayInPropertyTimezone } from './collectionService.ts';
import { getAlertsAnswer, type AlertItem } from './alertsAssistantService.ts';
import { PAYROLL_ACCOUNT_CODE } from './deeperMoneyAssistantService.ts';
import { addDaysISO, roundMoney } from '../utils/crypto.ts';

// ---------------------------------------------------------------- types

export type WeekMetric =
  | 'revenue'
  | 'expenses'
  | 'profit'
  | 'occupancy'
  | 'collections'
  | 'buffet'
  | 'laundry'
  | 'tours'
  | 'all';

export interface WeeklyDigestDetected {
  intent: 'week_digest' | 'week_compare';
  /** Digest only: 0 = current week, -1 = previous week. The handler
      resolves it against the property date (currentWeekStart) — the
      detector itself stays a pure function of the question, so the
      digest and the compare can never disagree about which week is
      "current" in the UTC/Cairo rollover window. */
  weekOffset?: 0 | -1;
  /** Which metric to show ('all' = every metric). */
  metric?: WeekMetric;
}

/** One week's figures, from the same sources as Reports/GL. */
export interface WeekFigures {
  /** First day of the week (Saturday, YYYY-MM-DD). */
  weekStart: string;
  /** Last day of the week (Friday, YYYY-MM-DD). */
  weekEnd: string;
  /** Day + month label only («5 – 11 ديسمبر»). */
  label: string;
  hasData: boolean;
  revenue: number;
  expense: number;
  netIncome: number;
  occupancyPct: number;
  roomNights: number;
  collections: number;
  buffetSales: number;
  laundrySales: number;
  toursSales: number;
  unconvertedCurrencies: string[];
}

export interface WeekDelta {
  key: Exclude<WeekMetric, 'all'>;
  labelAr: string;
  /** Current-week figure (money, or occupancy %). */
  cur: number;
  /** Previous-week figure (money, or occupancy %). */
  prev: number;
  /** cur - prev (money, or percentage points for occupancy). */
  delta: number;
  /** Percentage change, null when it cannot be computed. */
  pct: number | null;
  /** Why pct is null, in the answer's words (null when pct exists). */
  pctNote: string | null;
  /** True for occupancy — delta is in percentage points. */
  points: boolean;
}

export interface WeeklyDigestBiggestBooking {
  bookingNumber: string;
  guestName: string;
  roomNumbers: string[];
  nights: number;
  /** Room total only (SUM of stays.total_room_amount). */
  total: number;
  currency: string;
}

export interface WeeklyDigestBiggestExpense {
  accountName: string;
  accountCode: string;
  accountTotal: number;
  topLine: {
    entryNumber: string;
    entryDate: string;
    entryLabel: string;
    description: string;
    accountName: string;
    amount: number;
  } | null;
}

export interface WeeklyDigestVipArrival {
  guestName: string;
  vipLevel: string;
  roomNumber: string;
  checkInDate: string;
  /** Day + month label only («9 ديسمبر»). */
  checkInLabel: string;
  bookingNumber: string;
}

export interface WeeklyDigestAlert {
  rule: string;
  severity: 'high' | 'medium' | 'low';
  title: string;
  text: string;
  ref: string;
  linkRoute: string;
  linkLabel: string;
}

export interface WeeklyDigestRich {
  kind: 'weekly_digest';
  section: 'digest' | 'compare';
  baseCurrency: string;
  metric: WeekMetric;
  /** Digest: the week. Compare: the current week. */
  week: WeekFigures;
  /** Compare only: the previous week. */
  prevWeek: WeekFigures | null;
  /** Compare only: one delta per shown metric. */
  deltas: WeekDelta[];
  biggestBooking: WeeklyDigestBiggestBooking | null;
  biggestExpense: WeeklyDigestBiggestExpense | null;
  /** Overdue collections as of today (collections monitor). */
  overdueTotal: number;
  overdueCount: number;
  vipArrivals: WeeklyDigestVipArrival[];
  /** Live anomalies from the alerts service (capped at 10). */
  alerts: WeeklyDigestAlert[];
  alertsTotal: number;
  alertsHighCount: number;
  unconvertedCurrencies: string[];
  notes: string[];
}

export interface WeeklyDigestAnswer {
  answer: string;
  sources: string[];
  rich: WeeklyDigestRich;
}

/** Same gate as the monthly-P&L endpoint and the deeper-money answers. */
export function canSeeWeeklyDigest(user: AuthUser): boolean {
  return user.permissions.includes('accounting.view');
}

// ---------------------------------------------------------------- helpers

function normAr(s: string): string {
  return westernDigits(s)
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ـ/g, '')
    .replace(/[ًٌٍَُِّْ~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Arabic-Indic digits → Western digits for number parsing. */
function westernDigits(s: string): string {
  return s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
}

function tokenize(q: string): string[] {
  return q
    .replace(/[؟?]/g, ' ')
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean);
}

/**
 * A token matches a word when it is the word itself, the word with
 * the definite article, or the word with a preposition/conjunction
 * prefix (ب/و/ل/ف) and optionally the article — Arabic attaches these
 * («بالأسبوع», «ومصروفات», «للأسبوع»), so a plain token equality
 * check misses them. The raw token is always tried first, so a word
 * that genuinely starts with ف/ب/و/ل still matches itself, and no
 * target word below starts with one of those letters, so stripping
 * cannot create a false positive.
 */
function tokenMatches(tok: string, word: string): boolean {
  if (tok === word || tok === `ال${word}`) return true;
  const stripped = tok.replace(/^[بوفل]+/, '').replace(/^ال/, '');
  return stripped === word;
}

function hasWord(toks: Set<string>, ...words: string[]): boolean {
  for (const t of toks) {
    for (const w of words) {
      if (tokenMatches(t, w)) return true;
    }
  }
  return false;
}

/** Same output format as assistantService fmtMoney (2 decimals + currency). */
function fmtMoney(n: number, currency: string): string {
  const v = Number(n || 0);
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

function fmtSigned(n: number, currency: string): string {
  return `${n > 0 ? '+' : ''}${fmtMoney(n, currency)}`;
}

function fmtPct(n: number): string {
  return `${n > 0 ? '+' : ''}${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;
}

function fmtSignedPoints(n: number): string {
  return `${n > 0 ? '+' : ''}${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** Absolute percentage points — never signed (a sign belongs on deltas only). */
function fmtPoints(n: number): string {
  return `${Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const AR_MONTHS = [
  'يناير',
  'فبراير',
  'مارس',
  'ابريل',
  'مايو',
  'يونيو',
  'يوليو',
  'اغسطس',
  'سبتمبر',
  'اكتوبر',
  'نوفمبر',
  'ديسمبر'
];

/** Day + month label only («9 ديسمبر») — no year, no weekday. */
function dayMonthLabel(iso: string): string {
  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  return `${d} ${AR_MONTHS[m - 1] || ''}`;
}

/** Week label («5 – 11 ديسمبر» / «28 نوفمبر – 4 ديسمبر»). */
export function weekLabel(start: string, end: string): string {
  if (start.slice(0, 7) === end.slice(0, 7)) {
    return `${Number(start.slice(8, 10))} – ${dayMonthLabel(end)}`;
  }
  return `${dayMonthLabel(start)} – ${dayMonthLabel(end)}`;
}

/**
 * Saturday start of the week containing `dateISO` (Egyptian week) —
 * the same rule as src/lib/weeklyCalendar.ts weekStartISO.
 */
export function weekStartISO(dateISO: string): string {
  const d = new Date(`${dateISO}T00:00:00Z`);
  const daysSinceSaturday = (d.getUTCDay() + 1) % 7;
  return addDaysISO(dateISO, -daysSinceSaturday);
}

/** First day (Saturday) of the current week, from the property date. */
export async function currentWeekStart(db: Db, propertyId: number): Promise<string> {
  return weekStartISO(await todayInPropertyTimezone(db, propertyId));
}

const METRIC_LABEL_AR: Record<Exclude<WeekMetric, 'all'>, string> = {
  revenue: 'الإيرادات',
  expenses: 'المصروفات',
  profit: 'صافي الربح',
  occupancy: 'الإشغال',
  collections: 'التحصيلات',
  buffet: 'مبيعات البوفيه',
  laundry: 'الغسيل',
  tours: 'الرحلات'
};

/**
 * One metric only when the question names exactly one; 'all' otherwise
 * (none named, or two+ named — «إيرادات ومصروفات الأسبوع ده» is a
 * digest of all metrics). `named` says whether ANY metric word was
 * present — the digest fires on a named metric even when it shows all.
 */
function detectMetric(toks: Set<string>): { metric: WeekMetric; named: boolean } {
  const hasTok = (...words: string[]): boolean => hasWord(toks, ...words);
  const found: WeekMetric[] = [];
  if (hasTok('ايراد', 'ايرادات', 'دخل')) found.push('revenue');
  if (hasTok('مصروف', 'مصروفات', 'مصاريف')) found.push('expenses');
  if (hasTok('صافي', 'ربح', 'ارباح', 'كسبنا', 'كسب', 'مكسب', 'مكاسب')) found.push('profit');
  if (hasTok('اشغال')) found.push('occupancy');
  if (hasTok('تحصيل', 'تحصيلات', 'محصل', 'تحصلنا')) found.push('collections');
  if (hasTok('بوفيه')) found.push('buffet');
  if (hasTok('غسيل')) found.push('laundry');
  if (hasTok('رحله', 'رحلات', 'جوله', 'جولات')) found.push('tours');
  if (found.length === 1) return { metric: found[0], named: true };
  return { metric: 'all', named: found.length > 0 };
}

// ---------------------------------------------------------------- detection

export function detectWeeklyDigestIntent(rawQuestion: string): WeeklyDigestDetected | null {
  const q = normAr(rawQuestion);
  const toks = new Set(tokenize(q));
  const hasTok = (...words: string[]): boolean => hasWord(toks, ...words);
  const has = (...words: string[]): boolean => words.some((w) => q.includes(w));

  // --- hard exclusions: another intent's family. Substring checks
  // (like detectMonthComparisonIntent): token checks miss the definite
  // article and plural forms. NOTE: laundry / tours / buffet are NOT
  // excluded — they are digest metrics («غسيل الأسبوع ده كام؟»).
  // NOTE: «صرف» is deliberately NOT excluded — «صرفنا كام؟» is an
  // expenses question, not FX (FX is caught by دولار/يورو/سعر/عمله).
  // NOTE: forecast words (توقع/متوقع/تنبو) are excluded — «التحصيلات
  // المتوقعة الأسبوع ده؟» is a cash-flow forecast (0c31), not a
  // digest of the week so far.
  if (
    has(
      'توقع', 'متوقع', 'توقعات', 'تنبو', 'تنبؤ',
      'تقييم', 'ريفيو', 'مراجعه', 'نجمه', 'مستند', 'موافقه', 'اعتماد',
      'عيد ميلاد', 'شكوي', 'شرطه', 'صيانه',
      'حجز', 'ضيف', 'نزيل', 'عميل', 'بوكينج', 'قناه', 'سعر', 'اسعار',
      'فاتوره', 'ورديه', 'شيفت', 'مناوبه', 'غياب', 'تاخير', 'حضور',
      'مورد', 'مشتريات', 'اشترينا', 'وصفه', 'طبق', 'هامش', 'دولار',
      'يورو', 'عمله', 'موظف', 'راتب', 'مرتب', 'اجازه', 'مخزون', 'مستودع',
      'رساله', 'واتساب'
    )
  ) {
    return null;
  }

  // --- future week: a FORECAST, owned by 0c10 / 0c31 — never a digest.
  // (All forms are already normalized: أ → ا.)
  if (has('الاسبوع الجاي', 'الاسبوع القادم', 'الاسبوع المقبل', 'الاسبوع اللي جاي', 'الاسبوع اللي بعد الجاي')) {
    return null;
  }

  // A week word is required — «ملخص الصباح» (no week) stays the
  // morning briefing; «ملخص» alone is not a digest.
  const weekWord = hasTok('اسبوع', 'اسابيع');
  if (!weekWord) return null;

  const prevMarker =
    has('الاسبوع اللي فات', 'الاسبوع الماضي', 'الاسبوع السابق', 'الاسبوع اللي مضي');
  const { metric, named: metricWord } = detectMetric(toks);
  const topExpense = hasTok('اكبر', 'اعلي') && hasTok('مصروف', 'مصروفات', 'مصاريف');

  // --- compare with the previous week. «مقارنة بالأسبوع اللي فات» /
  // «الأسبوع ده مقابل الأسبوع اللي فات» / «الأسبوع ده زاد عن اللي فات؟».
  const compareWord = has('مقابل', 'قارن', 'مقارنه', 'فرق');
  const changeWord = has('زاد', 'زادت', 'زياده', 'نقص', 'نقصت', 'نقصان', 'اتغير', 'اتغيرت', 'تغير', 'اكتر', 'اقل', 'احسن', 'افضل', 'اسوء', 'تحسن', 'تراجع');
  const thisWeekMarker = has('الاسبوع ده', 'الاسبوع دا', 'الاسبوع الحالي', 'هذا الاسبوع');
  if ((compareWord || changeWord) && (prevMarker || thisWeekMarker)) {
    return { intent: 'week_compare', metric };
  }
  if (compareWord && weekWord && !prevMarker && !thisWeekMarker) {
    // «قارن الأسبوعين» — current vs last week.
    return { intent: 'week_compare', metric };
  }

  // --- digest of the current week, or of the previous week when the
  // question names it («ملخص الأسبوع اللي فات»).
  const digestWord =
    has('ملخص', 'تقرير', 'حصاد', 'عامل ازاي', 'عامل ايه', 'اخبار', 'ايه اللي حصل', 'ازاي كان', 'الاخبار') ||
    hasTok('ملخص', 'تقرير', 'حصاد');
  if (digestWord || metricWord || topExpense) {
    return { intent: 'week_digest', weekOffset: prevMarker ? -1 : 0, metric: topExpense ? 'expenses' : metric };
  }
  return null;
}

// ---------------------------------------------------------------- figures

/** Whole days from `from` to `to` (YYYY-MM-DD), negative if to < from. */
function daysBetweenISO(from: string, to: string): number {
  return Math.round(
    (new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) / 86400000
  );
}

/**
 * Nights of a stay overlapping [start, end] (inclusive) — the
 * reportsService overlap rule, computed in JS (the old date SQL was
 * SQLite-only): days between max(check_in, start) and
 * min(check_out, end + 1 day) — identical to the old SQLite
 * overlap expression it replaces.
 */
function overlapNights(checkIn: string, checkOut: string, start: string, end: string): number {
  const from = checkIn > start ? checkIn : start;
  const endPlus1 = addDaysISO(end, 1);
  const to = checkOut < endPlus1 ? checkOut : endPlus1;
  return daysBetweenISO(from, to);
}

/**
 * One week's figures, from the same sources as Reports/GL.
 * Money: getFinancialStatements (P&L totals). Occupancy: the
 * reportsService overlap rule. Collections: APPROVED INBOUND
 * payments converted with sumInBaseCurrency. Buffet: the fbRange
 * SQL. Laundry: laundry_orders by received_date (money settles at
 * creation). Tours: tour_bookings by tour_date.
 */
export async function getWeekFigures(db: Db, propertyId: number, weekStart: string): Promise<WeekFigures> {
  const start = weekStart;
  const end = addDaysISO(weekStart, 6);
  const days = 7;
  const statements = await getFinancialStatements(db, propertyId, start, end);
  const revenue = roundMoney(statements.incomeStatement.totalRevenue);
  const expense = roundMoney(statements.incomeStatement.totalExpense);
  const netIncome = roundMoney(statements.incomeStatement.netIncome);

  const totalRooms = (
    await db.prepare('SELECT COUNT(*) AS cnt FROM rooms WHERE property_id = ? AND is_active = true').get(propertyId) as { cnt: number }
  ).cnt || 0;
  const stayRows = await db
    .prepare(
      `SELECT s.check_in_date, s.check_out_date
       FROM stays s
       WHERE s.property_id = ? AND s.status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT')
         AND s.check_in_date <= ? AND s.check_out_date >= ?`
    )
    .all(propertyId, end, start) as { check_in_date: string; check_out_date: string }[];
  const roomNights = stayRows.reduce(
    (sum, x) => sum + Math.max(0, overlapNights(String(x.check_in_date).slice(0, 10), String(x.check_out_date).slice(0, 10), start, end)),
    0
  );
  const occupancyPct =
    totalRooms > 0 && days > 0 ? roundMoney((roomNights / (totalRooms * days)) * 100) : 0;

  const payRows = await db
    .prepare(
      `SELECT currency, SUM(amount) AS total FROM payments
       WHERE property_id = ? AND status = 'APPROVED' AND direction = 'INBOUND'
         AND created_at >= ? AND created_at < ?
       GROUP BY currency`
    )
    .all(propertyId, start, addDaysISO(end, 1)) as { currency: string; total: number }[];
  const converted = await sumInBaseCurrency(
    db,
    propertyId,
    payRows.map((r) => ({ currency: r.currency, amount: Number(r.total) }))
  );
  const collections = roundMoney(converted.total);

  const buffet = await db
    .prepare(
      `SELECT COALESCE(SUM(total_amount), 0) AS total FROM pos_orders
       WHERE property_id = ? AND payment_status != 'VOIDED'
         AND created_at >= ? AND created_at < ?`
    )
    .get(propertyId, start, addDaysISO(end, 1)) as { total: number };
  const buffetSales = roundMoney(Number(buffet?.total ?? 0));

  const laundry = await db
    .prepare(
      `SELECT COALESCE(SUM(total_amount), 0) AS total FROM laundry_orders
       WHERE property_id = ? AND status != 'CANCELLED'
         AND received_date >= ? AND received_date <= ?`
    )
    .get(propertyId, start, end) as { total: number };
  const laundrySales = roundMoney(Number(laundry?.total ?? 0));

  const tours = await db
    .prepare(
      `SELECT COALESCE(SUM(total_amount), 0) AS total FROM tour_bookings
       WHERE property_id = ? AND status != 'CANCELLED'
         AND tour_date >= ? AND tour_date <= ?`
    )
    .get(propertyId, start, end) as { total: number };
  const toursSales = roundMoney(Number(tours?.total ?? 0));

  const hasData =
    revenue !== 0 ||
    expense !== 0 ||
    collections !== 0 ||
    buffetSales !== 0 ||
    laundrySales !== 0 ||
    toursSales !== 0 ||
    roomNights > 0;
  return {
    weekStart: start,
    weekEnd: end,
    label: weekLabel(start, end),
    hasData,
    revenue,
    expense,
    netIncome,
    occupancyPct,
    roomNights,
    collections,
    buffetSales,
    laundrySales,
    toursSales,
    unconvertedCurrencies: converted.unconvertedCurrencies
  };
}

// ---------------------------------------------------------------- notables

interface BiggestBookingStayRow {
  booking_id: number;
  booking_number: string;
  guest_name: string;
  room_number: string;
  check_in_date: string;
  check_out_date: string;
  total_room_amount: number | null;
}

/**
 * Biggest booking of the week, by room total (see header). Grouped
 * in JS — the old grouping/date SQL was SQLite-only; nights are
 * SUM(check_out - check_in) in whole days, exactly as before.
 */
async function biggestBooking(db: Db, propertyId: number, weekStart: string, weekEnd: string): Promise<WeeklyDigestBiggestBooking | null> {
  const rows = await db
    .prepare(
      `SELECT b.id AS booking_id, b.booking_number AS booking_number,
              COALESCE(g.full_name_ar, g.full_name, '') AS guest_name,
              r.room_number AS room_number,
              s.check_in_date, s.check_out_date, s.total_room_amount
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN rooms r ON r.id = s.room_id
       JOIN guests g ON g.id = b.primary_guest_id
       WHERE s.property_id = ? AND s.status IN ('CONFIRMED','CHECKED_IN','CHECKED_OUT')
         AND b.status NOT IN ('CANCELLED','NO_SHOW')
         AND s.check_in_date >= ? AND s.check_in_date <= ?
       ORDER BY b.id ASC, s.id ASC`
    )
    .all(propertyId, weekStart, weekEnd) as BiggestBookingStayRow[];
  const byBooking = new Map<number, { bookingNumber: string; guestName: string; roomNumbers: string[]; nights: number; total: number }>();
  for (const r of rows) {
    const cur =
      byBooking.get(r.booking_id) ||
      { bookingNumber: String(r.booking_number || ''), guestName: String(r.guest_name || ''), roomNumbers: [], nights: 0, total: 0 };
    if (r.room_number) cur.roomNumbers.push(String(r.room_number));
    cur.nights += daysBetweenISO(String(r.check_in_date).slice(0, 10), String(r.check_out_date).slice(0, 10));
    cur.total += Number(r.total_room_amount || 0);
    byBooking.set(r.booking_id, cur);
  }
  let best: { bookingNumber: string; guestName: string; roomNumbers: string[]; nights: number; total: number } | null = null;
  for (const cur of byBooking.values()) {
    if (!best || cur.total > best.total) best = cur;
  }
  if (!best || !(best.total > 0)) return null;
  return {
    bookingNumber: best.bookingNumber,
    guestName: best.guestName,
    roomNumbers: best.roomNumbers,
    nights: Math.max(0, best.nights),
    total: roundMoney(best.total),
    currency: ''
  };
}

interface ExpenseAccountRow {
  code: string;
  name_ar: string;
  amount: number;
}

/** Biggest expense account + biggest single POSTED line, week range, no 5301. */
async function biggestExpense(
  db: Db,
  propertyId: number,
  weekStart: string,
  weekEnd: string
): Promise<WeeklyDigestBiggestExpense | null> {
  const accountRow = await db
    .prepare(
      `SELECT coa.code AS code, coa.name_ar AS name_ar,
              COALESCE(SUM(jl.debit - jl.credit), 0) AS amount
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.status = 'POSTED' AND coa.account_type = 'EXPENSE' AND coa.code != ?
         AND je.entry_date >= ? AND je.entry_date <= ?
       GROUP BY coa.id, coa.code, coa.name_ar
       HAVING COALESCE(SUM(jl.debit - jl.credit), 0) > 0.005
       ORDER BY amount DESC LIMIT 1`
    )
    .get(propertyId, PAYROLL_ACCOUNT_CODE, weekStart, weekEnd) as ExpenseAccountRow | undefined;
  const lineRow = await db
    .prepare(
      `SELECT je.entry_number, je.entry_date, je.description, jl.debit, coa.name_ar AS account_name
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.status = 'POSTED' AND coa.account_type = 'EXPENSE' AND coa.code != ?
         AND je.entry_date >= ? AND je.entry_date <= ?
       ORDER BY jl.debit DESC LIMIT 1`
    )
    .get(propertyId, PAYROLL_ACCOUNT_CODE, weekStart, weekEnd) as
    | { entry_number: string; entry_date: string; description: string; debit: number; account_name: string }
    | undefined;
  if (!accountRow && !lineRow) return null;
  return {
    accountName: accountRow ? String(accountRow.name_ar || '') : '',
    accountCode: accountRow ? String(accountRow.code || '') : '',
    accountTotal: accountRow ? roundMoney(Number(accountRow.amount || 0)) : 0,
    topLine: lineRow
      ? {
          entryNumber: String(lineRow.entry_number || ''),
          entryDate: String(lineRow.entry_date || ''),
          entryLabel: dayMonthLabel(String(lineRow.entry_date || '')),
          description: String(lineRow.description || ''),
          accountName: String(lineRow.account_name || ''),
          amount: roundMoney(Number(lineRow.debit || 0))
        }
      : null
  };
}

/** VIP arrivals in the week (pre-arrival service's own rule). */
async function vipArrivals(db: Db, propertyId: number, weekStart: string, weekEnd: string): Promise<WeeklyDigestVipArrival[]> {
  const rows = await db
    .prepare(
      `SELECT COALESCE(g.full_name_ar, g.full_name, '') AS guest_name, g.vip_level,
              r.room_number, s.check_in_date, b.booking_number
       FROM stays s
       JOIN bookings b ON b.id = s.booking_id
       JOIN rooms r ON r.id = s.room_id
       JOIN guests g ON g.id = b.primary_guest_id
       WHERE s.property_id = ? AND s.status IN ('CONFIRMED','CHECKED_IN')
         AND b.status NOT IN ('CANCELLED','NO_SHOW')
         AND s.check_in_date >= ? AND s.check_in_date <= ?
         AND g.vip_level IS NOT NULL AND g.vip_level != 'STANDARD'
       ORDER BY s.check_in_date ASC, r.room_number ASC LIMIT 5`
    )
    .all(propertyId, weekStart, weekEnd) as Array<{
    guest_name: string;
    vip_level: string;
    room_number: string;
    check_in_date: string;
    booking_number: string;
  }>;
  return rows.map((r) => ({
    guestName: String(r.guest_name || ''),
    vipLevel: String(r.vip_level || ''),
    roomNumber: String(r.room_number || ''),
    checkInDate: String(r.check_in_date || ''),
    checkInLabel: dayMonthLabel(String(r.check_in_date || '')),
    bookingNumber: String(r.booking_number || '')
  }));
}

async function alertsForDigest(db: Db, user: AuthUser): Promise<{
  alerts: WeeklyDigestAlert[];
  total: number;
  highCount: number;
}> {
  const rich = await getAlertsAnswer(db, user);
  if (!rich) return { alerts: [], total: 0, highCount: 0 };
  const items: WeeklyDigestAlert[] = rich.items.map((it: AlertItem) => ({
    rule: String(it.rule),
    severity: it.severity,
    title: String(it.title),
    text: String(it.text),
    ref: String(it.ref),
    linkRoute: String(it.linkRoute),
    linkLabel: String(it.linkLabel)
  }));
  return { alerts: items, total: rich.total, highCount: rich.highCount };
}

// ---------------------------------------------------------------- answers

function metricValue(f: WeekFigures, key: Exclude<WeekMetric, 'all'>): number {
  switch (key) {
    case 'revenue':
      return f.revenue;
    case 'expenses':
      return f.expense;
    case 'profit':
      return f.netIncome;
    case 'occupancy':
      return f.occupancyPct;
    case 'collections':
      return f.collections;
    case 'buffet':
      return f.buffetSales;
    case 'laundry':
      return f.laundrySales;
    case 'tours':
      return f.toursSales;
  }
}

/**
 * Percentage change. null when there is no honest percentage:
 * previous week zero (never divide by zero) or negative (a loss —
 * the percentage is not meaningful). Both zero = 0% (no change).
 */
function pctFor(cur: number, prev: number, prevLabel: string): { pct: number | null; note: string | null } {
  if (prev > 0) return { pct: roundMoney(((cur - prev) / prev) * 100), note: null };
  if (prev === 0 && cur === 0) return { pct: 0, note: null };
  if (prev === 0) return { pct: null, note: `مفيش نسبة — ${prevLabel} كان صفر` };
  return { pct: null, note: `النسبة مش معبّرة — ${prevLabel} كان بالسالب` };
}

function emptyWeekNote(f: WeekFigures): string {
  return `مفيش بيانات عن أسبوع ${f.label} — لا قيود ولا إقامات ولا مدفوعات ولا مبيعات بوفيه ولا غسيل ولا رحلات.`;
}

function figureLines(f: WeekFigures, base: string, metric: WeekMetric, overdue?: { total: number; count: number }): string[] {
  const lines: string[] = [];
  const show = (key: Exclude<WeekMetric, 'all'>): boolean => metric === 'all' || metric === key;
  if (show('revenue')) lines.push(`الإيرادات: ${fmtMoney(f.revenue, base)}`);
  if (show('expenses')) lines.push(`المصروفات: ${fmtMoney(f.expense, base)}`);
  if (show('profit')) lines.push(`صافي الربح: ${fmtMoney(f.netIncome, base)}`);
  if (show('occupancy')) {
    lines.push(`الإشغال: ${fmtPoints(f.occupancyPct)}% (${f.roomNights} ${f.roomNights === 1 ? 'ليلة' : 'ليالٍ'})`);
  }
  if (show('collections')) {
    let line = `التحصيلات: ${fmtMoney(f.collections, base)}`;
    if (overdue) {
      line +=
        overdue.total > 0
          ? ` — والمتأخر حتى الآن: ${fmtMoney(overdue.total, base)} على ${overdue.count} ${overdue.count === 1 ? 'حجز' : 'حجوزات'}`
          : ' — مفيش متأخرات حتى الآن';
    }
    lines.push(line);
  }
  if (show('buffet')) lines.push(`مبيعات البوفيه: ${fmtMoney(f.buffetSales, base)}`);
  if (show('laundry')) lines.push(`الغسيل: ${fmtMoney(f.laundrySales, base)}`);
  if (show('tours')) lines.push(`الرحلات: ${fmtMoney(f.toursSales, base)}`);
  return lines;
}

function notableLines(rich: WeeklyDigestRich, base: string): string[] {
  const lines: string[] = [];
  const bb = rich.biggestBooking;
  if (bb) {
    const rooms = bb.roomNumbers.length > 0 ? ` — غرفة ${bb.roomNumbers.join('، ')}` : '';
    const nights = bb.nights > 0 ? ` — ${bb.nights} ${bb.nights === 1 ? 'ليلة' : 'ليالٍ'}` : '';
    lines.push(
      `أكبر حجز: ${bb.bookingNumber}${bb.guestName ? ` — الضيف ${bb.guestName}` : ''}${rooms}${nights} — إجمالي الغرف ${fmtMoney(bb.total, base)}.`
    );
  }
  const be = rich.biggestExpense;
  if (be) {
    if (be.accountName) {
      lines.push(`أكبر مصروف: حساب «${be.accountName}» بإجمالي ${fmtMoney(be.accountTotal, base)} (الترتيب من غير الرواتب — الرواتب لا تظهر في إجابات المساعد).`);
    }
    if (be.topLine) {
      lines.push(
        `وأكبر قيد مصروف واحد: ${fmtMoney(be.topLine.amount, base)} — «${be.topLine.description || be.topLine.accountName}» بتاريخ ${be.topLine.entryLabel} (القيد ${be.topLine.entryNumber} — حساب «${be.topLine.accountName}»).`
      );
    }
  }
  if (rich.vipArrivals.length > 0) {
    const parts = rich.vipArrivals.map(
      (v) => `${v.guestName} (${v.vipLevel}) — غرفة ${v.roomNumber} — ${v.checkInLabel}`
    );
    lines.push(`وصول VIP: ${parts.join('؛ ')}.`);
  }
  if (rich.alerts.length > 0) {
    const titles = rich.alerts.map((a) => a.title).join('، ');
    lines.push(`تنبيهات تستحق انتباهك (${rich.alertsTotal}): ${titles}.`);
  } else {
    lines.push('مفيش تنبيهات تستحق انتباهك — كل حاجة تمام.');
  }
  return lines;
}

function buildRich(
  section: 'digest' | 'compare',
  base: string,
  metric: WeekMetric,
  week: WeekFigures,
  prevWeek: WeekFigures | null,
  deltas: WeekDelta[],
  biggestBooking: WeeklyDigestBiggestBooking | null,
  biggestExpense: WeeklyDigestBiggestExpense | null,
  overdueTotal: number,
  overdueCount: number,
  vipArrivals: WeeklyDigestVipArrival[],
  alerts: WeeklyDigestAlert[],
  alertsTotal: number,
  alertsHighCount: number,
  unconverted: string[],
  notes: string[]
): WeeklyDigestRich {
  return {
    kind: 'weekly_digest',
    section,
    baseCurrency: base,
    metric,
    week,
    prevWeek,
    deltas,
    biggestBooking,
    biggestExpense,
    overdueTotal,
    overdueCount,
    vipArrivals,
    alerts,
    alertsTotal,
    alertsHighCount,
    unconvertedCurrencies: unconverted,
    notes
  };
}

export async function getWeekDigestAnswer(
  db: Db,
  propertyId: number,
  user: AuthUser,
  opts: { weekStart: string; metric: WeekMetric }
): Promise<WeeklyDigestAnswer> {
  const week = await getWeekFigures(db, propertyId, opts.weekStart);
  const base = await getBaseCurrency(db, propertyId);
  const metric = opts.metric || 'all';
  const notes: string[] = [];
  if (week.unconvertedCurrencies.length > 0) {
    notes.push(
      `تحصيلات بعملة ${week.unconvertedCurrencies.join('، ')} في أسبوع ${week.label} لم تُحوَّل لعدم وجود سعر صرف معروف — مش محسوبة في المجموع.`
    );
  }

  const overdue = (await computeCollections(db, propertyId)).monitor;
  const overdueTotal = roundMoney(overdue.overdueTotal || 0);
  const overdueCount = Number(overdue.overdueCount || 0);
  const bb = week.hasData ? await biggestBooking(db, propertyId, week.weekStart, week.weekEnd) : null;
  const be = week.hasData ? await biggestExpense(db, propertyId, week.weekStart, week.weekEnd) : null;
  const vip = week.hasData ? await vipArrivals(db, propertyId, week.weekStart, week.weekEnd) : null;
  const al = await alertsForDigest(db, user);
  const rich = buildRich(
    'digest',
    base,
    metric,
    week,
    null,
    [],
    bb,
    be,
    overdueTotal,
    overdueCount,
    vip || [],
    al.alerts,
    al.total,
    al.highCount,
    [...week.unconvertedCurrencies].sort(),
    notes
  );

  const header = `ملخص الأسبوع (${week.label}):`;
  let answer: string;
  if (!week.hasData) {
    answer = `${header}\n${emptyWeekNote(week)}`;
  } else if (metric !== 'all') {
    answer = [header, ...figureLines(week, base, metric, { total: overdueTotal, count: overdueCount })].join('\n');
  } else {
    const lines = figureLines(week, base, metric, { total: overdueTotal, count: overdueCount });
    const notables = notableLines(rich, base);
    answer = [header, ...lines, '', 'أبرز ما في الأسبوع:', ...notables].join('\n');
  }
  if (notes.length > 0) answer += `\n${notes.join('\n')}`;
  return {
    answer,
    sources: [`ملخص أسبوع • ${week.label}`],
    rich
  };
}

function buildDeltas(cur: WeekFigures, prev: WeekFigures, metric: WeekMetric): WeekDelta[] {
  const keys: Exclude<WeekMetric, 'all'>[] =
    metric === 'all'
      ? ['revenue', 'expenses', 'profit', 'occupancy', 'collections', 'buffet', 'laundry', 'tours']
      : [metric];
  // A delta exists only when BOTH weeks have data — otherwise there
  // is nothing to compare against, and a computed "+10,000" in the
  // payload would misread as a real difference. The figures stay;
  // delta/pct are zeroed.
  const comparable = cur.hasData && prev.hasData;
  return keys.map((key) => {
    const cv = metricValue(cur, key);
    const pv = metricValue(prev, key);
    if (key === 'occupancy') {
      return {
        key,
        labelAr: METRIC_LABEL_AR[key],
        cur: cv,
        prev: pv,
        delta: comparable ? roundMoney(cv - pv) : 0,
        pct: null,
        pctNote: null,
        points: true
      };
    }
    const { pct, note } = comparable ? pctFor(cv, pv, `أسبوع ${prev.label}`) : { pct: null, note: null };
    return {
      key,
      labelAr: METRIC_LABEL_AR[key],
      cur: cv,
      prev: pv,
      delta: comparable ? roundMoney(cv - pv) : 0,
      pct,
      pctNote: note,
      points: false
    };
  });
}

function deltaLine(d: WeekDelta, cur: WeekFigures, prev: WeekFigures, base: string): string {
  const bothHaveData = cur.hasData && prev.hasData;
  if (d.points) {
    if (!bothHaveData) {
      const side = !cur.hasData ? `أسبوع ${cur.label}: مفيش بيانات` : `أسبوع ${prev.label}: مفيش بيانات`;
      const other = !cur.hasData ? prev : cur;
      return `${d.labelAr}: أسبوع ${other.label} ${fmtPoints(other.occupancyPct)}% (${other.roomNights} ${other.roomNights === 1 ? 'ليلة' : 'ليالٍ'}) — ${side}.`;
    }
    return `${d.labelAr}: الأسبوع ده ${fmtPoints(cur.occupancyPct)}% (${cur.roomNights} ${cur.roomNights === 1 ? 'ليلة' : 'ليالٍ'})، الأسبوع اللي فات ${fmtPoints(prev.occupancyPct)}% (${prev.roomNights} ${prev.roomNights === 1 ? 'ليلة' : 'ليالٍ'}) — الفرق ${fmtSignedPoints(d.delta)} نقطة مئوية.`;
  }
  if (!bothHaveData) {
    const missing = !cur.hasData ? cur : prev;
    const other = !cur.hasData ? prev : cur;
    return `${d.labelAr}: أسبوع ${other.label} ${fmtMoney(metricValue(other, d.key), base)} — أسبوع ${missing.label}: مفيش بيانات.`;
  }
  const pctPart = d.pct !== null ? `(${fmtPct(d.pct)})` : `(${d.pctNote})`;
  return `${d.labelAr}: الأسبوع ده ${fmtMoney(d.cur, base)}، الأسبوع اللي فات ${fmtMoney(d.prev, base)} — الفرق ${fmtSigned(d.delta, base)} ${pctPart}.`;
}

export async function getWeekCompareAnswer(
  db: Db,
  propertyId: number,
  user: AuthUser,
  metric: WeekMetric = 'all',
  /** First day of the current week (Saturday). Defaults to the week
      containing the property date — the handler passes the same value
      the digest uses, so the two can never disagree. */
  weekStart?: string
): Promise<WeeklyDigestAnswer> {
  const curStart = weekStart || (await currentWeekStart(db, propertyId));
  const prevStart = addDaysISO(curStart, -7);
  const cur = await getWeekFigures(db, propertyId, curStart);
  const prev = await getWeekFigures(db, propertyId, prevStart);
  const base = await getBaseCurrency(db, propertyId);
  const deltas = buildDeltas(cur, prev, metric);
  const notes: string[] = [];
  const unconverted = [...new Set([...cur.unconvertedCurrencies, ...prev.unconvertedCurrencies])].sort();
  if (cur.unconvertedCurrencies.length > 0) {
    notes.push(
      `تحصيلات بعملة ${cur.unconvertedCurrencies.join('، ')} في أسبوع ${cur.label} لم تُحوَّل لعدم وجود سعر صرف معروف — مش محسوبة في المجموع.`
    );
  }
  if (prev.unconvertedCurrencies.length > 0) {
    notes.push(
      `تحصيلات بعملة ${prev.unconvertedCurrencies.join('، ')} في أسبوع ${prev.label} لم تُحوَّل لعدم وجود سعر صرف معروف — مش محسوبة في المجموع.`
    );
  }

  const overdue = (await computeCollections(db, propertyId)).monitor;
  const overdueTotal = roundMoney(overdue.overdueTotal || 0);
  const overdueCount = Number(overdue.overdueCount || 0);
  const bb = cur.hasData ? await biggestBooking(db, propertyId, cur.weekStart, cur.weekEnd) : null;
  const be = cur.hasData ? await biggestExpense(db, propertyId, cur.weekStart, cur.weekEnd) : null;
  const vip = cur.hasData ? await vipArrivals(db, propertyId, cur.weekStart, cur.weekEnd) : null;
  const al = await alertsForDigest(db, user);
  const rich = buildRich(
    'compare',
    base,
    metric,
    cur,
    prev,
    deltas,
    bb,
    be,
    overdueTotal,
    overdueCount,
    vip || [],
    al.alerts,
    al.total,
    al.highCount,
    unconverted,
    notes
  );

  const header = `مقارنة الأسبوع ده (${cur.label}) مع الأسبوع اللي فات (${prev.label}):`;
  let answer: string;
  if (!cur.hasData && !prev.hasData) {
    answer = `${header}\nمفيش بيانات عن أسبوع ${cur.label} ولا عن أسبوع ${prev.label} — لا قيود ولا إقامات ولا مدفوعات ولا مبيعات بوفيه ولا غسيل ولا رحلات في الأسبوعين.`;
  } else {
    const lines: string[] = [];
    if (!cur.hasData) lines.push(emptyWeekNote(cur));
    if (!prev.hasData) lines.push(emptyWeekNote(prev));
    for (const d of deltas) lines.push(deltaLine(d, cur, prev, base));
    answer = [header, ...lines].join('\n');
  }
  if (notes.length > 0) answer += `\n${notes.join('\n')}`;
  return {
    answer,
    sources: [`مقارنة أسبوعية • ${cur.label} مقابل ${prev.label}`],
    rich
  };
}
