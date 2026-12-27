/**
 * Month-over-month comparison — AI assistant (wave-3 item 18).
 *
 * Read-only answers comparing two months (or ranking months) from the
 * LIVE data — the SAME sources and the SAME computation as the Reports
 * and GL pages, never a parallel definition that could drift:
 * - Revenue / expenses / net profit: getFinancialStatements (the
 *   monthly P&L — incomeStatement.totalRevenue / totalExpense /
 *   netIncome), POSTED/REVERSED journals only, entry_date in the
 *   month. The same totals getReportsData puts in `financial`.
 * - Occupancy: the same overlap rule as reportsService.getReportsData
 *   (overlap nights in JS, statuses CONFIRMED/CHECKED_IN/CHECKED_OUT,
 *   roomNights / (totalRooms x days)).
 * - Collections: APPROVED + INBOUND payments in the month, converted
 *   to the base currency with sumInBaseCurrency (latest stored rate
 *   only; currencies with no known rate are EXCLUDED and named, never
 *   added 1:1). PENDING payments never count.
 * - Buffet sales: pos_orders SUM(total_amount) where payment_status
 *   != 'VOIDED' — exactly the fbRange SQL in reportsService.
 *   pos_orders has no currency column; amounts are base currency by
 *   construction, no FX needed.
 *
 * The assistant never posts, approves or moves money; never changes
 * a price or a booking. A month "has data" when any of revenue /
 * expense / collections / buffet / roomNights is nonzero; an empty
 * month answers honestly with «مفيش بيانات» and no invented figure.
 * Percentage change = (cur - prev) / prev x 100; when the previous
 * month is zero (or negative) there IS no percentage — the answer
 * says so plainly instead of dividing by zero. Occupancy deltas are
 * always in percentage POINTS, never a relative %.
 *
 * Intents:
 * - month_compare — «الشهر ده مقابل الشهر اللي فات؟» / «نوفمبر
 *   مقابل أكتوبر؟» / «قارن إيرادات الشهر ده بالشهر اللي فات» —
 *   two figures, absolute difference and percentage change per
 *   metric (or one metric only when the question names it).
 * - month_best / month_worst — «أحسن شهر في الإيرادات؟» / «أسوأ
 *   شهر في آخر 6 شهور؟» — the best/worst month in a range (last 12
 *   months by default), ranked by the named metric (revenue by
 *   default; expenses rank inverted — the lowest expense month is
 *   the best). Months with no data never enter the ranking.
 *
 * PRIVACY (binding):
 * - NO salaries ever — the service touches journals / stays /
 *   payments / pos_orders only (never employees / payroll_runs).
 *   Expense figures are TOTALS only, never itemised per account,
 *   so no payroll figure can appear (same rule as the deeper-money
 *   answers, which exclude GL account 5301 from every breakdown).
 * - NO national IDs — the service never selects id_number.
 * - Dates are month labels only («ديسمبر 2026») — no day dates at
 *   all, so no day+month rule can be broken.
 * - Gate: accounting.view — the same gate as the monthly-P&L
 *   endpoint (GET /accounting/monthly-pnl) and the deeper-money
 *   answers. Roles holding it in the seed: SYSTEM_ADMIN,
 *   HOTEL_MANAGER, ACCOUNTING_MANAGER, ACCOUNTANT. A receptionist
 *   or storekeeper (reports.view only) is refused with no figures.
 *
 * What is NOT built here (already answered elsewhere):
 * - «إيرادات الشهر ده كام؟» (one month, no comparison word) —
 *   0c8 money_pnl_detail. The detector deliberately returns null
 *   for a single month with no compare/change word.
 * - «إيرادات نوفمبر كام؟» (named month, no comparison) — nobody
 *   answers named-month single figures yet (0c8 deliberately does
 *   not route named months); a known follow-up, not a comparison.
 * - «مبيعات البوفيه النهاردة كام؟» — 0c6 fb_sales_today. The
 *   0c6 branch is guarded with !monthCompareWord so only the
 *   comparison phrasings route here.
 * - «قارن إيرادات الشهر ده بالشهر اللي فات» — would have been
 *   stolen by 0c8's P&L trigger (revenueWord && monthWord); the
 *   0c8 block is guarded with !monthCompareWord.
 * - «توقع إيرادات الشهر الجاي؟» — 0c10 forecasting. The detector
 *   excludes توقع/متوقع/تنبؤ and never treats a future month as a
 *   comparison month.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getFinancialStatements } from './accountingService.ts';
import { monthLabelAr, monthRange, prevMonth } from './deeperMoneyAssistantService.ts';
import { getBaseCurrency, sumInBaseCurrency } from './fxService.ts';
import { addDaysISO, roundMoney } from '../utils/crypto.ts';
import { cairoDayWindowUtc, cairoToday } from './hrService.ts';

// ---------------------------------------------------------------- types

export type MonthMetric =
  | 'revenue'
  | 'expenses'
  | 'profit'
  | 'occupancy'
  | 'collections'
  | 'buffet'
  | 'all';

export interface MonthCompareDetected {
  intent: 'month_compare' | 'month_best' | 'month_worst';
  /** month_compare only: first month (YYYY-MM). */
  monthA?: string;
  /** month_compare only: second month (YYYY-MM). */
  monthB?: string;
  /** Which metric to show ('all' = every metric). */
  metric?: MonthMetric;
  /** month_best / month_worst only: months to rank (YYYY-MM list). */
  rangeMonths?: string[];
  /** month_best / month_worst only: range label for the answer. */
  rangeLabel?: string;
}

/** One month's figures, from the same sources as Reports/GL. */
export interface MonthFigures {
  month: string;
  label: string;
  hasData: boolean;
  revenue: number;
  expense: number;
  netIncome: number;
  occupancyPct: number;
  roomNights: number;
  collections: number;
  buffetSales: number;
  unconvertedCurrencies: string[];
}

export interface MonthDelta {
  key: Exclude<MonthMetric, 'all'>;
  labelAr: string;
  /** Month A figure (money, or occupancy %). */
  a: number;
  /** Month B figure (money, or occupancy %). */
  b: number;
  /** a - b (money, or percentage points for occupancy). */
  delta: number;
  /** Percentage change, null when it cannot be computed. */
  pct: number | null;
  /** Why pct is null, in the answer's words (null when pct exists). */
  pctNote: string | null;
  /** True for occupancy — delta is in percentage points. */
  points: boolean;
}

export interface MonthComparisonRich {
  kind: 'month_comparison';
  section: 'compare' | 'best' | 'worst';
  baseCurrency: string;
  metric: MonthMetric;
  /** Compare only: month A (the first month named). */
  a: MonthFigures | null;
  /** Compare only: month B (the month compared against). */
  b: MonthFigures | null;
  /** Compare only: one delta per shown metric. */
  deltas: MonthDelta[];
  /** Best/worst only: ranked months, best first, with no-data months excluded. */
  ranked: MonthFigures[];
  /** Best/worst only: the range label («آخر 12 شهر» / «سنة 2026»). */
  rangeLabel: string | null;
  unconvertedCurrencies: string[];
  notes: string[];
}

export interface MonthCompareAnswer {
  answer: string;
  sources: string[];
  rich: MonthComparisonRich;
}

/** Same gate as the monthly-P&L endpoint and the deeper-money answers. */
export function canSeeMonthComparison(user: AuthUser): boolean {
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

const AR_MONTH_NAMES: Record<string, number> = {
  يناير: 1,
  فبراير: 2,
  مارس: 3,
  ابريل: 4,
  مايو: 5,
  يونيو: 6,
  يوليو: 7,
  اغسطس: 8,
  سبتمبر: 9,
  اكتوبر: 10,
  نوفمبر: 11,
  ديسمبر: 12
};

/** '2026-12' shifted by delta months (year boundary safe). */
function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

interface MonthRef {
  index: number;
  month: string;
  kind: 'absolute' | 'relative';
  rel?: 'current' | 'prev' | 'prev2';
}

/**
 * Every month the question names, in question order. Rules (same as
 * parseChannelMonth): a named month with no year means this year,
 * unless it is later than the current month — then last year;
 * «الشهر ده» = current, «الشهر اللي فات/الماضي» = previous,
 * «الشهر اللي قبله» = month before last; YYYY-MM; «شهر N».
 */
function extractMonthRefs(q: string, todayMonth: string): MonthRef[] {
  const refs: MonthRef[] = [];
  const curYear = Number(todayMonth.slice(0, 4));
  const curMonth = Number(todayMonth.slice(5, 7));

  const namedRe =
    /(يناير|فبراير|مارس|ابريل|مايو|يونيو|يوليو|اغسطس|سبتمبر|اكتوبر|نوفمبر|ديسمبر)(?:\s+(\d{4}))?/g;
  let m: RegExpExecArray | null;
  while ((m = namedRe.exec(q)) !== null) {
    const monthNum = AR_MONTH_NAMES[m[1]];
    let year = m[2] ? Number(m[2]) : curYear;
    if (!m[2] && monthNum > curMonth) year -= 1;
    refs.push({ index: m.index, month: `${year}-${String(monthNum).padStart(2, '0')}`, kind: 'absolute' });
  }

  const isoRe = /(\d{4})[-/](\d{1,2})/g;
  while ((m = isoRe.exec(q)) !== null) {
    const mm = Number(m[2]);
    if (mm >= 1 && mm <= 12) {
      refs.push({ index: m.index, month: `${m[1]}-${String(mm).padStart(2, '0')}`, kind: 'absolute' });
    }
  }

  const numRe = /شهر\s+(\d{1,2})(?!\d)/g;
  while ((m = numRe.exec(q)) !== null) {
    const mm = Number(m[1]);
    if (mm < 1 || mm > 12) continue;
    let year = curYear;
    if (mm > curMonth) year -= 1;
    refs.push({ index: m.index, month: `${year}-${String(mm).padStart(2, '0')}`, kind: 'absolute' });
  }

  const pushRel = (phrase: string, rel: 'current' | 'prev' | 'prev2') => {
    const idx = q.indexOf(phrase);
    if (idx < 0) return;
    const month = rel === 'current' ? todayMonth : rel === 'prev' ? prevMonth(todayMonth) : prevMonth(prevMonth(todayMonth));
    refs.push({ index: idx, month, kind: 'relative', rel });
  };
  // «قبله» first: «الشهر اللي قبله» must not be swallowed by «اللي فات».
  pushRel('الشهر اللي قبله', 'prev2');
  pushRel('الشهر اللي فات', 'prev');
  pushRel('الشهر الماضي', 'prev');
  pushRel('الشهر السابق', 'prev');
  pushRel('الشهر اللي مضي', 'prev');
  pushRel('الشهر ده', 'current');
  pushRel('الشهر الحالي', 'current');
  pushRel('الشهر الجاري', 'current');
  pushRel('هذا الشهر', 'current');
  pushRel('هالشهر', 'current');
  // «الشهرين» = this month + last month, as one pair.
  const pairIdx = q.indexOf('الشهرين');
  if (pairIdx >= 0) {
    refs.push({ index: pairIdx, month: todayMonth, kind: 'relative', rel: 'current' });
    refs.push({ index: pairIdx + 1, month: prevMonth(todayMonth), kind: 'relative', rel: 'prev' });
  }

  refs.sort((x, y) => x.index - y.index);
  return refs;
}

/** One metric only when the question names exactly one; 'all' otherwise. */
function detectMetric(toks: Set<string>): MonthMetric {
  const hasTok = (...words: string[]): boolean =>
    words.some((w) => toks.has(w) || toks.has(`ال${w}`));
  const found: MonthMetric[] = [];
  if (hasTok('ايراد', 'ايرادات', 'دخل')) found.push('revenue');
  if (hasTok('مصروف', 'مصروفات', 'مصاريف')) found.push('expenses');
  if (hasTok('صافي', 'ربح', 'ارباح', 'كسبنا', 'كسب', 'مكسب', 'مكاسب')) found.push('profit');
  if (hasTok('اشغال')) found.push('occupancy');
  if (hasTok('تحصيل', 'تحصيلات', 'محصل', 'تحصلنا')) found.push('collections');
  if (hasTok('بوفيه')) found.push('buffet');
  if (found.length === 1) return found[0];
  return 'all';
}

const METRIC_LABEL_AR: Record<Exclude<MonthMetric, 'all'>, string> = {
  revenue: 'الإيرادات',
  expenses: 'المصروفات',
  profit: 'صافي الربح',
  occupancy: 'الإشغال',
  collections: 'التحصيلات',
  buffet: 'مبيعات البوفيه'
};

/**
 * Range for a best/worst question: «آخر N شهور» / «في 2026» /
 * «السنة دي» / «آخر سنة» — default: last 12 months ending at the
 * current month (capped at 24).
 */
function parseBestWorstRange(q: string, todayMonth: string): { months: string[]; label: string } {
  const lastN = q.match(/اخر\s+(\d{1,2})\s*شهور?/);
  if (lastN) {
    const n = Math.min(24, Math.max(1, Number(lastN[1])));
    const months: string[] = [];
    for (let i = n - 1; i >= 0; i--) months.push(shiftMonth(todayMonth, -i));
    return { months, label: `آخر ${n} شهور` };
  }
  const yearM = q.match(/(?:في|سنه)\s+(\d{4})/);
  if (yearM) {
    const y = yearM[1];
    const months = Array.from({ length: 12 }, (_, i) => `${y}-${String(i + 1).padStart(2, '0')}`);
    return { months, label: `سنة ${y}` };
  }
  if (q.includes('السنه دي') || q.includes('هذه السنه') || q.includes('السنه الحاليه')) {
    const y = todayMonth.slice(0, 4);
    const cur = Number(todayMonth.slice(5, 7));
    const months = Array.from({ length: cur }, (_, i) => `${y}-${String(i + 1).padStart(2, '0')}`);
    return { months, label: `سنة ${y} (حتى ${monthLabelAr(todayMonth)})` };
  }
  if (q.includes('اخر سنه') || q.includes('اخر عام')) {
    const months: string[] = [];
    for (let i = 11; i >= 0; i--) months.push(shiftMonth(todayMonth, -i));
    return { months, label: 'آخر 12 شهر' };
  }
  const months: string[] = [];
  for (let i = 11; i >= 0; i--) months.push(shiftMonth(todayMonth, -i));
  return { months, label: 'آخر 12 شهر' };
}

// ---------------------------------------------------------------- detection

export function detectMonthComparisonIntent(rawQuestion: string): MonthCompareDetected | null {
  const q = normAr(rawQuestion);
  const toks = new Set(tokenize(q));
  const hasTok = (...words: string[]): boolean =>
    words.some((w) => toks.has(w) || toks.has(`ال${w}`));
  const has = (...words: string[]): boolean => words.some((w) => q.includes(w));

  // --- hard exclusions: another intent's family. Substring checks
  // (like detectDishIntent's `has`): token checks miss the definite
  // article and plural forms («الحجوزات», «المصروفات»).
  // NOTE: «صرف» is deliberately NOT excluded — «صرفنا كام؟» is an
  // expenses question, not FX (FX is caught by دولار/يورو/سعر/عمله).
  if (
    has(
      'تقييم', 'ريفيو', 'مراجعه', 'نجمه', 'مستند', 'موافقه', 'اعتماد',
      'عيد ميلاد', 'شكوي', 'شرطه', 'غسيل', 'رحله', 'جوله', 'صيانه',
      'حجز', 'ضيف', 'نزيل', 'عميل', 'بوكينج', 'قناه', 'سعر', 'اسعار',
      'فاتوره', 'ورديه', 'شيفت', 'مناوبه', 'غياب', 'تاخير', 'حضور',
      'مورد', 'مشتريات', 'اشترينا', 'وصفه', 'طبق', 'هامش', 'دولار',
      'يورو', 'عمله', 'موظف', 'توقع', 'متوقع', 'تنبو', 'رساله',
      'واتساب', 'راتب', 'مرتب', 'اجازه', 'مخزون', 'مستودع'
    )
  ) {
    return null;
  }

  const todayMonth = cairoToday().slice(0, 7);
  const monthWord = hasTok('شهر', 'شهور');
  const singleMonthMarker =
    q.includes('الشهر ده') ||
    q.includes('الشهر الحالي') ||
    q.includes('الشهر الجاري') ||
    q.includes('هذا الشهر') ||
    q.includes('الشهر اللي فات') ||
    q.includes('الشهر الماضي') ||
    q.includes('الشهر السابق');
  const metric = detectMetric(toks);

  // --- best / worst month. The superlative must rank the MONTH
  // itself («احسن شهر», «اسوا شهر», «اي شهر كان احسن») or a
  // revenue/occupancy/collections/buffet metric over a range — NOT
  // «اكبر مصروف الشهر ده» (0c8 top_expense: biggest expense
  // account within ONE month) and NOT «اكبر مصروف في اخر 6 شهور»
  // (same, over a range).
  const superlativeAdjacent =
    has(
      'احسن شهر', 'افضل شهر', 'اعلي شهر', 'اكبر شهر', 'اكثر شهر',
      'اسوا شهر', 'اقل شهر', 'ادني شهر', 'اضعف شهر', 'اوحش شهر',
      'احسن الشهور', 'افضل الشهور', 'اعلي الشهور', 'اسوا الشهور',
      'اقل الشهور', 'اي شهر كان احسن', 'اي شهر كان افضل',
      'اي شهر كان اعلي', 'اي شهر كان اسوا', 'اي شهر كان اقل',
      'انهي شهر كان احسن', 'انهي شهر كان افضل', 'انهي شهر كان اعلي',
      'انهي شهر كان اسوا', 'انهي شهر كان اقل'
    );
  const bestWord = hasTok('احسن', 'افضل', 'اعلي', 'اكبر', 'اكثر', 'اعظم');
  const worstWord = hasTok('اسوا', 'اقل', 'ادني', 'اضعف', 'اوحش');
  const rankableMetric =
    metric === 'revenue' ||
    metric === 'profit' ||
    metric === 'occupancy' ||
    metric === 'collections' ||
    metric === 'buffet';
  if (
    monthWord &&
    (superlativeAdjacent || (rankableMetric && (bestWord || worstWord) && !singleMonthMarker))
  ) {
    const { months, label } = parseBestWorstRange(q, todayMonth);
    return {
      intent: worstWord && !bestWord ? 'month_worst' : 'month_best',
      rangeMonths: months,
      rangeLabel: label,
      metric
    };
  }

  // --- compare two months.
  const refs = extractMonthRefs(q, todayMonth);
  // Dedupe by month (keep first mention); resolve a relative second
  // month against an absolute first month («قارن نوفمبر بالشهر اللي
  // قبله» = نوفمبر vs أكتوبر, not vs the month before last).
  const seen = new Set<string>();
  const uniq: MonthRef[] = [];
  for (const r of refs) {
    if (seen.has(r.month)) continue;
    seen.add(r.month);
    uniq.push(r);
  }
  if (uniq.length >= 2) {
    let a = uniq[0].month;
    let b = uniq[1].month;
    if (uniq[0].kind === 'absolute' && uniq[1].kind === 'relative' && uniq[1].rel !== 'current') {
      b = prevMonth(a);
    }
    if (a === b) return null;
    return { intent: 'month_compare', monthA: a, monthB: b, metric };
  }

  const compareWord = has('مقابل', 'قارن', 'مقارنه', 'فرق');
  const changeWord = has('زادت', 'نقصت', 'اتغير', 'زياده', 'نقصان', 'اكتر', 'اقل');
  if (uniq.length === 1 && (compareWord || changeWord)) {
    const ref = uniq[0].month;
    return { intent: 'month_compare', monthA: ref, monthB: prevMonth(ref), metric };
  }
  if (uniq.length === 0 && compareWord && monthWord) {
    // «قارن الشهرين» / «قارن الشهور» — current vs last month.
    return { intent: 'month_compare', monthA: todayMonth, monthB: prevMonth(todayMonth), metric };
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
 * One month's figures, from the same sources as Reports/GL.
 * Money: getFinancialStatements (monthly P&L totals). Occupancy:
 * the reportsService overlap rule. Collections: APPROVED INBOUND
 * payments converted with sumInBaseCurrency. Buffet: the fbRange SQL.
 */
export async function getMonthFigures(db: Db, propertyId: number, month: string): Promise<MonthFigures> {
  const { start, end } = monthRange(month);
  const days = Number(end.slice(8, 10));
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

  // Cairo-day window (QA 2026-12-27): created_at is UTC, so the raw
  // date bounds counted Jan 1 00:30 Cairo collections in December.
  const win = cairoDayWindowUtc(start, end);
  const payRows = await db
    .prepare(
      `SELECT currency, SUM(amount) AS total FROM payments
       WHERE property_id = ? AND status = 'APPROVED' AND direction = 'INBOUND'
         AND created_at >= ? AND created_at < ?
       GROUP BY currency`
    )
    .all(propertyId, win.startSql, win.endSql) as { currency: string; total: number }[];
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
    .get(propertyId, win.startSql, win.endSql) as { total: number };
  const buffetSales = roundMoney(Number(buffet?.total ?? 0));

  const hasData =
    revenue !== 0 || expense !== 0 || collections !== 0 || buffetSales !== 0 || roomNights > 0;
  return {
    month,
    label: monthLabelAr(month),
    hasData,
    revenue,
    expense,
    netIncome,
    occupancyPct,
    roomNights,
    collections,
    buffetSales,
    unconvertedCurrencies: converted.unconvertedCurrencies
  };
}

// ---------------------------------------------------------------- answers

function metricValue(f: MonthFigures, key: Exclude<MonthMetric, 'all'>): number {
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
  }
}

/**
 * Percentage change. null when there is no honest percentage:
 * previous month zero (never divide by zero) or negative (a loss —
 * the percentage is not meaningful). Both zero = 0% (no change).
 */
function pctFor(cur: number, prev: number, prevLabel: string): { pct: number | null; note: string | null } {
  if (prev > 0) return { pct: roundMoney(((cur - prev) / prev) * 100), note: null };
  if (prev === 0 && cur === 0) return { pct: 0, note: null };
  if (prev === 0) return { pct: null, note: `مفيش نسبة — ${prevLabel} كان صفر` };
  return { pct: null, note: `النسبة مش معبّرة — ${prevLabel} كان بالسالب` };
}

function emptyMonthNote(f: MonthFigures): string {
  return `مفيش بيانات عن ${f.label} — لا قيود ولا إقامات ولا مدفوعات ولا مبيعات بوفيه.`;
}

function buildDeltas(
  a: MonthFigures,
  b: MonthFigures,
  metric: MonthMetric
): MonthDelta[] {
  const keys: Exclude<MonthMetric, 'all'>[] =
    metric === 'all'
      ? ['revenue', 'expenses', 'profit', 'occupancy', 'collections', 'buffet']
      : [metric];
  // A delta exists only when BOTH months have data — otherwise there
  // is nothing to compare against, and a computed "+10,000" in the
  // payload would misread as a real difference. The a/b figures stay
  // (the answer shows the month that has them); delta/pct are zeroed.
  const comparable = a.hasData && b.hasData;
  return keys.map((key) => {
    const av = metricValue(a, key);
    const bv = metricValue(b, key);
    if (key === 'occupancy') {
      return {
        key,
        labelAr: METRIC_LABEL_AR[key],
        a: av,
        b: bv,
        delta: comparable ? roundMoney(av - bv) : 0,
        pct: null,
        pctNote: null,
        points: true
      };
    }
    const { pct, note } = comparable ? pctFor(av, bv, b.label) : { pct: null, note: null };
    return {
      key,
      labelAr: METRIC_LABEL_AR[key],
      a: av,
      b: bv,
      delta: comparable ? roundMoney(av - bv) : 0,
      pct,
      pctNote: note,
      points: false
    };
  });
}

function deltaLine(d: MonthDelta, a: MonthFigures, b: MonthFigures, base: string): string {
  const bothHaveData = a.hasData && b.hasData;
  if (d.points) {
    if (!bothHaveData) {
      const side = !a.hasData ? `${a.label}: مفيش بيانات` : `${b.label}: مفيش بيانات`;
      const other = !a.hasData ? b : a;
      return `${d.labelAr}: ${other.label} ${fmtPoints(other.occupancyPct)}% (${other.roomNights} ليلة) — ${side}.`;
    }
    return `${d.labelAr}: ${a.label} ${fmtPoints(a.occupancyPct)}% (${a.roomNights} ليلة)، ${b.label} ${fmtPoints(b.occupancyPct)}% (${b.roomNights} ليلة) — الفرق ${fmtSignedPoints(d.delta)} نقطة مئوية.`;
  }
  if (!bothHaveData) {
    const missing = !a.hasData ? a : b;
    const other = !a.hasData ? b : a;
    return `${d.labelAr}: ${other.label} ${fmtMoney(metricValue(other, d.key), base)} — ${missing.label}: مفيش بيانات.`;
  }
  const pctPart = d.pct !== null ? `(${fmtPct(d.pct)})` : `(${d.pctNote})`;
  return `${d.labelAr}: ${a.label} ${fmtMoney(d.a, base)}، ${b.label} ${fmtMoney(d.b, base)} — الفرق ${fmtSigned(d.delta, base)} ${pctPart}.`;
}

export async function getMonthCompareAnswer(
  db: Db,
  propertyId: number,
  opts: { monthA: string; monthB: string; metric: MonthMetric }
): Promise<MonthCompareAnswer> {
  const a = await getMonthFigures(db, propertyId, opts.monthA);
  const b = await getMonthFigures(db, propertyId, opts.monthB);
  const base = await getBaseCurrency(db, propertyId);
  const deltas = buildDeltas(a, b, opts.metric);
  const notes: string[] = [];
  const unconverted = [...new Set([...a.unconvertedCurrencies, ...b.unconvertedCurrencies])].sort();
  if (a.unconvertedCurrencies.length > 0) {
    notes.push(
      `تحصيلات بعملة ${a.unconvertedCurrencies.join('، ')} في ${a.label} لم تُحوَّل لعدم وجود سعر صرف معروف — مش محسوبة في المجموع.`
    );
  }
  if (b.unconvertedCurrencies.length > 0) {
    notes.push(
      `تحصيلات بعملة ${b.unconvertedCurrencies.join('، ')} في ${b.label} لم تُحوَّل لعدم وجود سعر صرف معروف — مش محسوبة في المجموع.`
    );
  }

  const header = `مقارنة ${a.label} مع ${b.label}:`;
  let answer: string;
  if (!a.hasData && !b.hasData) {
    answer = `${header}\nمفيش بيانات عن ${a.label} ولا عن ${b.label} — لا قيود ولا إقامات ولا مدفوعات ولا مبيعات بوفيه في الشهرين.`;
  } else {
    const lines: string[] = [];
    if (!a.hasData) lines.push(emptyMonthNote(a));
    if (!b.hasData) lines.push(emptyMonthNote(b));
    for (const d of deltas) lines.push(deltaLine(d, a, b, base));
    answer = [header, ...lines].join('\n');
  }
  if (notes.length > 0) answer += `\n${notes.join('\n')}`;
  return {
    answer,
    sources: [`مقارنة شهرية • ${a.label} مقابل ${b.label}`],
    rich: {
      kind: 'month_comparison',
      section: 'compare',
      baseCurrency: base,
      metric: opts.metric,
      a,
      b,
      deltas,
      ranked: [],
      rangeLabel: null,
      unconvertedCurrencies: unconverted,
      notes
    }
  };
}

/** Ranking value: the metric the question ranks by. */
function rankValue(f: MonthFigures, metric: MonthMetric): number {
  return metric === 'all' ? f.revenue : metricValue(f, metric);
}

function rankValueText(f: MonthFigures, metric: MonthMetric, base: string): string {
  return metric === 'occupancy'
    ? `${fmtPoints(f.occupancyPct)}%`
    : fmtMoney(rankValue(f, metric), base);
}

export async function getMonthBestWorstAnswer(
  db: Db,
  propertyId: number,
  opts: { direction: 'best' | 'worst'; months: string[]; rangeLabel: string; metric: MonthMetric }
): Promise<MonthCompareAnswer> {
  const base = await getBaseCurrency(db, propertyId);
  const figs: MonthFigures[] = [];
  for (const m of opts.months) {
    figs.push(await getMonthFigures(db, propertyId, m));
  }
  const metric = opts.metric === 'all' ? 'revenue' : opts.metric;
  const higherIsBetter = metric !== 'expenses';
  // Best first by "goodness" (expenses invert: lowest expense is best).
  const ranked = figs
    .filter((f) => f.hasData)
    .sort((x, y) => {
      const gx = higherIsBetter ? rankValue(x, metric) : -rankValue(x, metric);
      const gy = higherIsBetter ? rankValue(y, metric) : -rankValue(y, metric);
      return gy - gx;
    });
  const notes: string[] = [];
  const unconverted = [...new Set(figs.flatMap((f) => f.unconvertedCurrencies))].sort();
  if (unconverted.length > 0) {
    notes.push(
      `تحصيلات بعملة ${unconverted.join('، ')} لم تُحوَّل لعدم وجود سعر صرف معروف — مش محسوبة في المجموع.`
    );
  }

  const section = opts.direction === 'best' ? 'best' : 'worst';
  if (ranked.length === 0) {
    return {
      answer: `مفيش بيانات عن أي شهر ${opts.rangeLabel} — لا قيود ولا إقامات ولا مدفوعات ولا مبيعات بوفيه.`,
      sources: [`${opts.direction === 'best' ? 'أحسن' : 'أسوأ'} شهر • ${opts.rangeLabel}`],
      rich: {
        kind: 'month_comparison',
        section,
        baseCurrency: base,
        metric,
        a: null,
        b: null,
        deltas: [],
        ranked: [],
        rangeLabel: opts.rangeLabel,
        unconvertedCurrencies: unconverted,
        notes
      }
    };
  }

  const winner = opts.direction === 'best' ? ranked[0] : ranked[ranked.length - 1];
  const order = opts.direction === 'best' ? ranked : [...ranked].reverse();
  const lines: string[] = [
    `${opts.direction === 'best' ? 'أحسن' : 'أسوأ'} شهر ${opts.rangeLabel} من ناحية ${METRIC_LABEL_AR[metric]}: ${winner.label} — ${rankValueText(winner, metric, base)}.`,
    `الترتيب: ${order.map((f) => `${f.label} ${rankValueText(f, metric, base)}`).join(' — ')}.`
  ];
  if (figs.length > ranked.length) {
    lines.push('(الشهور اللي مفيهاش بيانات ما دخلتش الترتيب.)');
  }
  let answer = lines.join('\n');
  if (notes.length > 0) answer += `\n${notes.join('\n')}`;
  return {
    answer,
    sources: [`${opts.direction === 'best' ? 'أحسن' : 'أسوأ'} شهر • ${opts.rangeLabel}`],
    rich: {
      kind: 'month_comparison',
      section,
      baseCurrency: base,
      metric,
      a: null,
      b: null,
      deltas: [],
      ranked,
      rangeLabel: opts.rangeLabel,
      unconvertedCurrencies: unconverted,
      notes
    }
  };
}
