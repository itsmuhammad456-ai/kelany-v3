import { formatDateISO, roundMoney, toMinorUnits } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { getBaseCurrency } from './fxService.ts';
import {
  computeDistributionLines,
  getClosedPeriodNetIncome,
  listPartners
} from './profitDistributionService.ts';
import { cairoToday } from './hrService.ts';

/**
 * Owner/partner periodic report (تقارير مالك/شريك أرباح وتوزيع,
 * migration 065). READ-ONLY over money: it never posts, approves or
 * moves a piastre — the only write is storing a snapshot of itself.
 *
 * Every money figure comes from the GL (journal_lines on POSTED /
 * REVERSED entries), the same ledger the GL page and the profit
 * distribution read:
 * - Revenue/expense breakdown EXCLUDES closing journals
 *   (source_module='CLOSING'): closing debits revenues and credits
 *   expenses, so including it would zero a closed month. Excluding
 *   it, a closed month still shows its real revenue/expense and its
 *   net equals the closing journal's 3102 line — checked explicitly
 *   in `reconciliation.closedPeriodNet` whenever the range is
 *   exactly tiled by CLOSED fiscal periods.
 * - Partner remaining payable is the 2305 ledger balance per partner
 *   as of period end (credit − debit, party PARTNER), and the sum
 *   across partners is checked against the whole 2305 balance.
 * - Occupancy nights come from stays (same overlap rule as
 *   reportsService); ADR/RevPAR use GL room revenue (4101) so
 *   RevPAR = ADR × occupancy with one money source.
 * - Partner entitlement from THIS period's profit is shown only
 *   when active shares sum to exactly 100% (same gate as creating a
 *   distribution); otherwise it is blocked (null) with an Arabic
 *   warning — never silently normalised.
 */

export type OwnerPeriodKind = 'month' | 'quarter' | 'custom';

export interface OwnerPeriod {
  kind: OwnerPeriodKind;
  startDate: string;
  endDate: string;
  days: number;
  labelAr: string;
}

export class OwnerReportError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function isValidDate(s: string): boolean {
  if (!ISO_DATE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function daysBetween(start: string, end: string): number {
  return Math.round(
    (new Date(`${end}T00:00:00Z`).getTime() - new Date(`${start}T00:00:00Z`).getTime()) / 86400000
  ) + 1;
}

function monthRange(year: number, month1: number): { startDate: string; endDate: string } {
  const mm = String(month1).padStart(2, '0');
  const last = new Date(Date.UTC(year, month1, 0)).getUTCDate();
  return { startDate: `${year}-${mm}-01`, endDate: `${year}-${mm}-${String(last).padStart(2, '0')}` };
}

const MONTHS_AR = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];

function labelFor(kind: OwnerPeriodKind, startDate: string, endDate: string): string {
  const y = Number(startDate.slice(0, 4));
  const m = Number(startDate.slice(5, 7));
  if (kind === 'month') return `${MONTHS_AR[m - 1]} ${y}`;
  if (kind === 'quarter') return `الربع ${Math.floor((m - 1) / 3) + 1} — ${y}`;
  return `من ${startDate} إلى ${endDate}`;
}

/**
 * Resolve the requested period. Accepts kind=month|quarter|custom with
 * either start/end, or month=YYYY-MM, or quarter=YYYY-Qn. Defaults to
 * the current calendar month. Max span 366 days.
 */
export function parseOwnerPeriod(query: Record<string, unknown>, todayIso?: string): OwnerPeriod {
  const kindRaw = typeof query.kind === 'string' ? query.kind : 'month';
  if (!['month', 'quarter', 'custom'].includes(kindRaw)) {
    throw new OwnerReportError('INVALID_PERIOD', 'نوع الفترة يجب أن يكون: شهر أو ربع سنة أو فترة مخصصة');
  }
  const kind = kindRaw as OwnerPeriodKind;
  let startDate = typeof query.start === 'string' ? query.start : (typeof query.startDate === 'string' ? query.startDate : '');
  let endDate = typeof query.end === 'string' ? query.end : (typeof query.endDate === 'string' ? query.endDate : '');

  const monthParam = typeof query.month === 'string' ? query.month : '';
  const quarterParam = typeof query.quarter === 'string' ? query.quarter : '';
  if (monthParam) {
    const mm = /^(\d{4})-(\d{2})$/.exec(monthParam);
    if (!mm || Number(mm[2]) < 1 || Number(mm[2]) > 12) {
      throw new OwnerReportError('INVALID_PERIOD', 'الشهر يجب أن يكون بصيغة YYYY-MM');
    }
    ({ startDate, endDate } = monthRange(Number(mm[1]), Number(mm[2])));
  } else if (quarterParam) {
    const qm = /^(\d{4})-Q([1-4])$/.exec(quarterParam);
    if (!qm) throw new OwnerReportError('INVALID_PERIOD', 'الربع يجب أن يكون بصيغة YYYY-Q1 إلى YYYY-Q4');
    const firstMonth = (Number(qm[2]) - 1) * 3 + 1;
    startDate = monthRange(Number(qm[1]), firstMonth).startDate;
    endDate = monthRange(Number(qm[1]), firstMonth + 2).endDate;
  }

  if (!startDate && !endDate) {
    // Cairo today (QA 2026-12-27): Jan 1 00:30 Cairo defaulted to
    // December's report on the UTC clock.
    const today = todayIso || cairoToday();
    ({ startDate, endDate } = monthRange(Number(today.slice(0, 4)), Number(today.slice(5, 7))));
  }
  if (!isValidDate(startDate) || !isValidDate(endDate)) {
    throw new OwnerReportError('INVALID_PERIOD', 'تاريخا بداية الفترة ونهايتها مطلوبان بصيغة YYYY-MM-DD');
  }
  if (startDate > endDate) {
    throw new OwnerReportError('INVALID_PERIOD', 'تاريخ بداية الفترة بعد تاريخ نهايتها — راجع التواريخ');
  }
  // QA 2026-12-24: year 0000/9999 produced NaN previous periods and
  // absurd KPI spans. Hotel reports live in a sane calendar window.
  const startYear = Number(startDate.slice(0, 4));
  const endYear = Number(endDate.slice(0, 4));
  if (startYear < 2000 || endYear > 2100) {
    throw new OwnerReportError('INVALID_PERIOD', 'سنة الفترة يجب أن تكون بين 2000 و 2100');
  }
  const days = daysBetween(startDate, endDate);
  if (days > 366) {
    throw new OwnerReportError('INVALID_PERIOD', 'الفترة لا تتجاوز سنة واحدة (366 يومًا)');
  }
  return { kind, startDate, endDate, days, labelAr: labelFor(kind, startDate, endDate) };
}

/** The period immediately before: previous month/quarter, or the same-length span. */
export function previousOwnerPeriod(period: OwnerPeriod): OwnerPeriod {
  const { kind, startDate, endDate, days } = period;
  const y = Number(startDate.slice(0, 4));
  const m = Number(startDate.slice(5, 7));
  const isWholeMonth = startDate === monthRange(y, m).startDate && endDate === monthRange(y, m).endDate;
  if (kind === 'month' && isWholeMonth) {
    const py = m === 1 ? y - 1 : y;
    const pm = m === 1 ? 12 : m - 1;
    const r = monthRange(py, pm);
    return { kind, ...r, days: daysBetween(r.startDate, r.endDate), labelAr: labelFor(kind, r.startDate, r.endDate) };
  }
  const qFirst = Math.floor((m - 1) / 3) * 3 + 1;
  const isWholeQuarter =
    startDate === monthRange(y, qFirst).startDate && endDate === monthRange(y, qFirst + 2).endDate;
  if (kind === 'quarter' && isWholeQuarter) {
    const py = qFirst === 1 ? y - 1 : y;
    const pm = qFirst === 1 ? 10 : qFirst - 3;
    const r = { startDate: monthRange(py, pm).startDate, endDate: monthRange(py, pm + 2).endDate };
    return { kind, ...r, days: daysBetween(r.startDate, r.endDate), labelAr: labelFor(kind, r.startDate, r.endDate) };
  }
  const prevEnd = addDays(startDate, -1);
  const prevStart = addDays(prevEnd, -(days - 1));
  return {
    kind: 'custom',
    startDate: prevStart,
    endDate: prevEnd,
    days,
    labelAr: labelFor('custom', prevStart, prevEnd)
  };
}

export interface GlAccountRow {
  code: string;
  nameAr: string;
  debit: number;
  credit: number;
  /** Revenue: credit − debit. Expense: debit − credit. */
  amount: number;
  pctOfTotal: number;
}

export interface RevenueSourceRow {
  key: 'rooms' | 'buffet' | 'tours' | 'other';
  labelAr: string;
  amount: number;
  pctOfTotal: number;
  accounts: GlAccountRow[];
}

const REVENUE_SOURCES: Array<{ key: RevenueSourceRow['key']; labelAr: string; codes: string[] }> = [
  { key: 'rooms', labelAr: 'الغرف والإقامة', codes: ['4101'] },
  { key: 'buffet', labelAr: 'البوفيه والمطعم', codes: ['4201'] },
  { key: 'tours', labelAr: 'الرحلات والأنشطة', codes: ['4401'] },
  { key: 'other', labelAr: 'إيرادات أخرى (لاندري وإلغاء وفروق صرف…)', codes: [] }
];

interface PeriodFigures {
  revenueAccounts: GlAccountRow[];
  expenseAccounts: GlAccountRow[];
  revenueBySource: RevenueSourceRow[];
  totalRevenue: number;
  totalExpense: number;
  netProfit: number;
  roomRevenue: number;
  kpis: {
    totalRooms: number;
    roomNightsSold: number;
    roomNightsAvailable: number;
    occupancyPct: number;
    adr: number;
    revPar: number;
  };
}

async function periodFigures(db: Db, pid: number, period: OwnerPeriod): Promise<PeriodFigures> {
  const rows = await db
    .prepare(
      `SELECT coa.code, coa.name_ar, coa.account_type,
              COALESCE(SUM(jl.debit), 0) AS d, COALESCE(SUM(jl.credit), 0) AS c
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.status IN ('POSTED', 'REVERSED')
         AND je.source_module != 'CLOSING'
         AND je.entry_date >= ? AND je.entry_date <= ?
         AND coa.account_type IN ('REVENUE', 'EXPENSE')
       GROUP BY coa.id
       ORDER BY coa.code ASC`
    )
    .all(pid, period.startDate, period.endDate) as Array<{
    code: string; name_ar: string; account_type: string; d: number; c: number;
  }>;

  const toRow = (r: (typeof rows)[number]): GlAccountRow => ({
    code: r.code,
    nameAr: r.name_ar,
    debit: roundMoney(Number(r.d || 0)),
    credit: roundMoney(Number(r.c || 0)),
    amount: r.account_type === 'REVENUE'
      ? roundMoney(Number(r.c || 0) - Number(r.d || 0))
      : roundMoney(Number(r.d || 0) - Number(r.c || 0)),
    pctOfTotal: 0
  });
  const revenueAccounts = rows.filter((r) => r.account_type === 'REVENUE').map(toRow);
  const expenseAccounts = rows.filter((r) => r.account_type === 'EXPENSE').map(toRow);
  const totalRevenue = roundMoney(revenueAccounts.reduce((s, a) => s + a.amount, 0));
  const totalExpense = roundMoney(expenseAccounts.reduce((s, a) => s + a.amount, 0));
  for (const a of revenueAccounts) a.pctOfTotal = totalRevenue !== 0 ? roundMoney((a.amount / totalRevenue) * 100) : 0;
  for (const a of expenseAccounts) a.pctOfTotal = totalExpense !== 0 ? roundMoney((a.amount / totalExpense) * 100) : 0;
  expenseAccounts.sort((a, b) => b.amount - a.amount);

  const claimed = new Set(REVENUE_SOURCES.flatMap((s) => s.codes));
  const revenueBySource: RevenueSourceRow[] = REVENUE_SOURCES.map((src) => {
    const accounts = src.key === 'other'
      ? revenueAccounts.filter((a) => !claimed.has(a.code))
      : revenueAccounts.filter((a) => src.codes.includes(a.code));
    const amount = roundMoney(accounts.reduce((s, a) => s + a.amount, 0));
    return {
      key: src.key,
      labelAr: src.labelAr,
      amount,
      pctOfTotal: totalRevenue !== 0 ? roundMoney((amount / totalRevenue) * 100) : 0,
      accounts
    };
  });
  const roomRevenue = revenueBySource.find((s) => s.key === 'rooms')?.amount || 0;

  // Occupancy nights from stays — same overlap rule as reportsService.
  const totalRooms = Number(
    ((await db.prepare('SELECT COUNT(*) AS cnt FROM rooms WHERE property_id = ? AND is_active = true').get(pid)) as { cnt: number }).cnt || 0
  );
  const stays = await db
    .prepare(
      `SELECT check_in_date, check_out_date FROM stays
       WHERE property_id = ? AND status IN ('CONFIRMED', 'CHECKED_IN', 'CHECKED_OUT')
         AND check_in_date <= ? AND check_out_date >= ?`
    )
    .all(pid, period.endDate, period.startDate) as Array<{ check_in_date: string; check_out_date: string }>;
  const endPlus1 = addDays(period.endDate, 1);
  let roomNightsSold = 0;
  for (const s of stays) {
    const from = s.check_in_date > period.startDate ? s.check_in_date : period.startDate;
    const to = s.check_out_date < endPlus1 ? s.check_out_date : endPlus1;
    roomNightsSold += Math.max(0, daysBetween(from, to) - 1);
  }
  const roomNightsAvailable = totalRooms * period.days;

  return {
    revenueAccounts,
    expenseAccounts,
    revenueBySource,
    totalRevenue,
    totalExpense,
    netProfit: roundMoney(totalRevenue - totalExpense),
    roomRevenue,
    kpis: {
      totalRooms,
      roomNightsSold,
      roomNightsAvailable,
      occupancyPct: roomNightsAvailable > 0 ? roundMoney((roomNightsSold / roomNightsAvailable) * 100) : 0,
      adr: roomNightsSold > 0 ? roundMoney(roomRevenue / roomNightsSold) : 0,
      revPar: roomNightsAvailable > 0 ? roundMoney(roomRevenue / roomNightsAvailable) : 0
    }
  };
}

function delta(current: number, previous: number): { amount: number; pct: number | null } {
  return {
    amount: roundMoney(current - previous),
    pct: previous !== 0 ? roundMoney(((current - previous) / Math.abs(previous)) * 100) : null
  };
}

export async function getOwnerReport(db: Db, pid: number, period: OwnerPeriod) {
  const currency = await getBaseCurrency(db, pid);
  const cur = await periodFigures(db, pid, period);
  const prevPeriod = previousOwnerPeriod(period);
  const prev = await periodFigures(db, pid, prevPeriod);

  // ---- partners: shares, this-period entitlement, 2305 movement ----
  const partners = await listPartners(db, pid);
  const activePartners = partners.filter((p) => Boolean(p.is_active));
  const sharesSum = roundMoney(activePartners.reduce((s, p) => s + p.share_percent, 0));
  const sharesOk = activePartners.length > 0 && Math.abs(sharesSum - 100) <= 0.005;
  const sharesWarning = activePartners.length === 0
    ? 'لا يوجد شركاء نشطون — أضف الشركاء ونسبهم من تبويب «الشركاء» قبل حساب حصة كل شريك.'
    : sharesOk
      ? ''
      : `مجموع نسب الشركاء النشطين ${sharesSum}٪ وليس 100٪ — حصة كل شريك من ربح الفترة محجوبة حتى تُصحَّح النسب لتساوي 100٪ بالضبط (نفس شرط إنشاء التوزيع).`;

  // Entitlement from this period's net (signed: a loss shows each
  // partner's share of the loss, but nothing is distributable).
  let entitlementByPartner = new Map<number, number>();
  if (sharesOk && cur.netProfit !== 0) {
    const lines = computeDistributionLines(Math.abs(cur.netProfit), activePartners);
    entitlementByPartner = new Map(
      lines.map((l) => [l.partnerId, cur.netProfit < 0 ? -l.amount : l.amount])
    );
  } else if (sharesOk) {
    entitlementByPartner = new Map(activePartners.map((p) => [p.id, 0]));
  }

  const partnerRows = await Promise.all(partners.map(async (p) => {
    const row = await db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN je.entry_date >= ? AND je.entry_date <= ? AND jl.credit > 0 THEN jl.credit ELSE 0 END), 0) AS distributed_period,
           COALESCE(SUM(CASE WHEN je.entry_date >= ? AND je.entry_date <= ? AND jl.debit > 0 THEN jl.debit ELSE 0 END), 0) AS withdrawn_period,
           COALESCE(SUM(CASE WHEN je.entry_date <= ? THEN jl.credit - jl.debit ELSE 0 END), 0) AS remaining_as_of_end
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.journal_entry_id
         JOIN chart_of_accounts coa ON coa.id = jl.account_id
         WHERE coa.property_id = ? AND coa.code = '2305'
           AND jl.party_type = 'PARTNER' AND jl.party_id = ?
           AND je.status IN ('POSTED', 'REVERSED')`
      )
      .get(period.startDate, period.endDate, period.startDate, period.endDate, period.endDate, pid, p.id) as {
      distributed_period: number; withdrawn_period: number; remaining_as_of_end: number;
    };
    const pending = await db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) AS s FROM partner_withdrawals
         WHERE property_id = ? AND partner_id = ? AND status = 'PENDING_APPROVAL'`
      )
      .get(pid, p.id) as { s: number };
    return {
      partnerId: p.id,
      nameAr: p.name_ar,
      sharePercent: roundMoney(p.share_percent),
      isActive: Boolean(p.is_active),
      entitlementFromPeriod: entitlementByPartner.has(p.id) ? entitlementByPartner.get(p.id)! : null,
      distributedInPeriod: roundMoney(Number(row.distributed_period || 0)),
      withdrawnInPeriod: roundMoney(Number(row.withdrawn_period || 0)),
      remainingPayable: roundMoney(Number(row.remaining_as_of_end || 0)),
      pendingWithdrawalNow: roundMoney(Number(pending.s || 0))
    };
  }));

  // ---- reconciliation to the GL ----
  // QA0102 (perf): the report only needs the period trial-balance
  // TOTALS, but getTrialBalance also computes all-time cumulative
  // balances for every postable account — a full journal scan
  // (~95ms of a ~124ms month report at 72k lines). Aggregate the
  // period only, grouped by account so the per-account rounding
  // below is byte-identical to getTrialBalance's period totals
  // (it rounds each account, then sums the rounded values).
  // je.property_id matches periodFigures' scope above and lets the
  // (property_id, entry_date, status) index seek the period.
  const tbRows = await db
    .prepare(
      `SELECT jl.account_id,
              COALESCE(SUM(jl.debit), 0) AS period_debit,
              COALESCE(SUM(jl.credit), 0) AS period_credit
       FROM journal_entries je
       JOIN journal_lines jl ON jl.journal_entry_id = je.id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND coa.property_id = ? AND coa.is_postable = true
         AND je.status IN ('POSTED', 'REVERSED')
         AND je.entry_date >= ? AND je.entry_date <= ?
       GROUP BY jl.account_id`
    )
    .all(pid, pid, period.startDate, period.endDate) as Array<{
    account_id: number; period_debit: number; period_credit: number;
  }>;
  let periodDebit = 0;
  let periodCredit = 0;
  for (const r of tbRows) {
    periodDebit = roundMoney(periodDebit + roundMoney(Number(r.period_debit || 0)));
    periodCredit = roundMoney(periodCredit + roundMoney(Number(r.period_credit || 0)));
  }
  const tb = {
    totals: {
      period_debit: periodDebit,
      period_credit: periodCredit,
      period_is_balanced: toMinorUnits(periodDebit) === toMinorUnits(periodCredit)
    }
  };
  const payableRow = await db
    .prepare(
      `SELECT COALESCE(SUM(jl.credit - jl.debit), 0) AS bal
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE coa.property_id = ? AND coa.code = '2305'
         AND je.entry_date <= ? AND je.status IN ('POSTED', 'REVERSED')`
    )
    .get(pid, period.endDate) as { bal: number };
  const payable2305AsOfEnd = roundMoney(Number(payableRow.bal || 0));
  const remainingSum = roundMoney(partnerRows.reduce((s, r) => s + r.remainingPayable, 0));

  // Closed-period check: only when CLOSED fiscal periods exactly tile
  // the range (e.g. one closed month, or a quarter of closed months).
  const fiscalPeriods = await db
    .prepare(
      `SELECT id, period_name, start_date, end_date, status FROM fiscal_periods
       WHERE property_id = ? AND start_date >= ? AND end_date <= ? AND status = 'CLOSED'
       ORDER BY start_date ASC`
    )
    .all(pid, period.startDate, period.endDate) as Array<{
    id: number; period_name: string; start_date: string; end_date: string; status: string;
  }>;
  let closedPeriodNet: number | null = null;
  let closedPeriodNames: string[] = [];
  {
    let cursor = period.startDate;
    let tiles = fiscalPeriods.length > 0;
    for (const fp of fiscalPeriods) {
      if (fp.start_date !== cursor) { tiles = false; break; }
      cursor = addDays(fp.end_date, 1);
    }
    if (tiles && cursor === addDays(period.endDate, 1)) {
      closedPeriodNet = 0;
      for (const fp of fiscalPeriods) {
        closedPeriodNet = roundMoney(closedPeriodNet + (await getClosedPeriodNetIncome(db, pid, fp.id)));
      }
      closedPeriodNames = fiscalPeriods.map((fp) => fp.period_name);
    }
  }

  const revenueRowsSum = roundMoney(cur.revenueAccounts.reduce((s, a) => s + a.amount, 0));
  const sourceRowsSum = roundMoney(cur.revenueBySource.reduce((s, a) => s + a.amount, 0));
  const expenseRowsSum = roundMoney(cur.expenseAccounts.reduce((s, a) => s + a.amount, 0));
  const entitlementSum = sharesOk
    ? roundMoney(partnerRows.reduce((s, r) => s + (r.entitlementFromPeriod || 0), 0))
    : null;

  const reconciliation = {
    revenueBreakdownEqualsTotal: toMinorUnits(revenueRowsSum) === toMinorUnits(cur.totalRevenue)
      && toMinorUnits(sourceRowsSum) === toMinorUnits(cur.totalRevenue),
    expenseBreakdownEqualsTotal: toMinorUnits(expenseRowsSum) === toMinorUnits(cur.totalExpense),
    netEqualsRevenueMinusExpense: toMinorUnits(cur.netProfit) === toMinorUnits(roundMoney(cur.totalRevenue - cur.totalExpense)),
    trialBalancePeriodBalanced: tb.totals.period_is_balanced,
    trialBalancePeriodDebit: tb.totals.period_debit,
    trialBalancePeriodCredit: tb.totals.period_credit,
    closedPeriodNet,
    closedPeriodNames,
    netEqualsClosedPeriodNet: closedPeriodNet === null
      ? null
      : toMinorUnits(cur.netProfit) === toMinorUnits(closedPeriodNet),
    payable2305AsOfEnd,
    partnerRemainingSum: remainingSum,
    partnerRemainingEquals2305: toMinorUnits(remainingSum) === toMinorUnits(payable2305AsOfEnd),
    entitlementSum,
    entitlementEqualsNet: entitlementSum === null
      ? null
      : toMinorUnits(entitlementSum) === toMinorUnits(cur.netProfit)
  };
  const allChecksPass = [
    reconciliation.revenueBreakdownEqualsTotal,
    reconciliation.expenseBreakdownEqualsTotal,
    reconciliation.netEqualsRevenueMinusExpense,
    reconciliation.trialBalancePeriodBalanced,
    reconciliation.partnerRemainingEquals2305,
    reconciliation.netEqualsClosedPeriodNet !== false,
    reconciliation.entitlementEqualsNet !== false
  ].every(Boolean);

  return {
    period,
    currency,
    totalRevenue: cur.totalRevenue,
    totalExpense: cur.totalExpense,
    netProfit: cur.netProfit,
    isLoss: cur.netProfit < 0,
    isZero: cur.totalRevenue === 0 && cur.totalExpense === 0,
    revenueBySource: cur.revenueBySource,
    revenueAccounts: cur.revenueAccounts,
    expenseAccounts: cur.expenseAccounts,
    kpis: cur.kpis,
    partners: partnerRows,
    sharesSum,
    sharesOk,
    sharesWarning,
    partnerTotals: {
      distributedInPeriod: roundMoney(partnerRows.reduce((s, r) => s + r.distributedInPeriod, 0)),
      withdrawnInPeriod: roundMoney(partnerRows.reduce((s, r) => s + r.withdrawnInPeriod, 0)),
      remainingPayable: remainingSum,
      pendingWithdrawalNow: roundMoney(partnerRows.reduce((s, r) => s + r.pendingWithdrawalNow, 0))
    },
    previous: {
      period: prevPeriod,
      totalRevenue: prev.totalRevenue,
      totalExpense: prev.totalExpense,
      netProfit: prev.netProfit,
      revenueBySource: prev.revenueBySource.map((s) => ({ key: s.key, labelAr: s.labelAr, amount: s.amount })),
      kpis: prev.kpis,
      deltas: {
        totalRevenue: delta(cur.totalRevenue, prev.totalRevenue),
        totalExpense: delta(cur.totalExpense, prev.totalExpense),
        netProfit: delta(cur.netProfit, prev.netProfit),
        occupancyPct: delta(cur.kpis.occupancyPct, prev.kpis.occupancyPct),
        adr: delta(cur.kpis.adr, prev.kpis.adr),
        revPar: delta(cur.kpis.revPar, prev.kpis.revPar),
        revenueBySource: cur.revenueBySource.map((s) => ({
          key: s.key,
          labelAr: s.labelAr,
          ...delta(s.amount, prev.revenueBySource.find((x) => x.key === s.key)?.amount || 0)
        }))
      }
    },
    reconciliation,
    allChecksPass,
    generatedAt: new Date().toISOString()
  };
}

export type OwnerReport = Awaited<ReturnType<typeof getOwnerReport>>;

/* ---------------- stored snapshots ---------------- */

export interface OwnerSnapshotRow {
  id: number;
  period_kind: string;
  period_start: string;
  period_end: string;
  label_ar: string;
  source: string;
  currency: string;
  total_revenue: number;
  total_expense: number;
  net_profit: number;
  generated_by: number | null;
  created_at: string;
}

export async function saveOwnerSnapshot(
  db: Db,
  pid: number,
  period: OwnerPeriod,
  source: 'MANUAL' | 'SCHEDULED',
  generatedBy: number | null
): Promise<{ snapshot: OwnerSnapshotRow; report: OwnerReport; alreadyExisted: boolean }> {
  const existing = await db
    .prepare(
      `SELECT * FROM owner_report_snapshots
       WHERE property_id = ? AND period_kind = ? AND period_start = ? AND period_end = ? AND source = ?`
    )
    .get(pid, period.kind, period.startDate, period.endDate, source) as OwnerSnapshotRow | undefined;
  if (existing && source === 'SCHEDULED') {
    const payload = await db
      .prepare('SELECT payload_json FROM owner_report_snapshots WHERE id = ?')
      .get(existing.id) as { payload_json: string };
    return { snapshot: existing, report: JSON.parse(payload.payload_json) as OwnerReport, alreadyExisted: true };
  }

  const report = await getOwnerReport(db, pid, period);
  const payloadJson = JSON.stringify(report);
  if (existing) {
    // Manual re-save refreshes the stored copy with today's numbers.
    await db
      .prepare(
        `UPDATE owner_report_snapshots
         SET label_ar = ?, currency = ?, total_revenue = ?, total_expense = ?, net_profit = ?,
             payload_json = ?, generated_by = ?
         WHERE id = ?`
      )
      .run(period.labelAr, report.currency, report.totalRevenue, report.totalExpense, report.netProfit, payloadJson, generatedBy, existing.id);
    const row = await db.prepare('SELECT * FROM owner_report_snapshots WHERE id = ?').get(existing.id) as OwnerSnapshotRow;
    return { snapshot: row, report, alreadyExisted: true };
  }

  const ins = await db
    .prepare(
      `INSERT INTO owner_report_snapshots
         (property_id, period_kind, period_start, period_end, label_ar, source, currency,
          total_revenue, total_expense, net_profit, payload_json, generated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      pid, period.kind, period.startDate, period.endDate, period.labelAr, source, report.currency,
      report.totalRevenue, report.totalExpense, report.netProfit, payloadJson, generatedBy
    );
  const row = await db
    .prepare('SELECT * FROM owner_report_snapshots WHERE id = ?')
    .get(Number(ins.lastInsertRowid)) as OwnerSnapshotRow;
  return { snapshot: row, report, alreadyExisted: false };
}

export async function listOwnerSnapshots(db: Db, pid: number): Promise<OwnerSnapshotRow[]> {
  return await db
    .prepare(
      `SELECT id, period_kind, period_start, period_end, label_ar, source, currency,
              total_revenue, total_expense, net_profit, generated_by, created_at
       FROM owner_report_snapshots WHERE property_id = ?
       ORDER BY period_end DESC, id DESC LIMIT 60`
    )
    .all(pid) as unknown as OwnerSnapshotRow[];
}

export async function getOwnerSnapshot(db: Db, pid: number, id: number) {
  const row = await db
    .prepare('SELECT * FROM owner_report_snapshots WHERE id = ? AND property_id = ?')
    .get(id, pid) as (OwnerSnapshotRow & { payload_json: string }) | undefined;
  if (!row) throw new OwnerReportError('SNAPSHOT_NOT_FOUND', 'الملخص المحفوظ غير موجود', 404);
  const { payload_json, ...snapshot } = row;
  return { snapshot, report: JSON.parse(payload_json) as OwnerReport };
}

/**
 * Scheduled monthly summary: ensure the PREVIOUS calendar month's
 * snapshot exists (catch-up style — the cron tick may fire any day;
 * the unique key makes repeats no-ops). Returns the month ensured
 * and whether this call created it.
 */
export async function ensureScheduledMonthlyOwnerReport(
  db: Db,
  pid: number,
  cairoDateIso: string
): Promise<{ month: string; created: boolean }> {
  const y = Number(cairoDateIso.slice(0, 4));
  const m = Number(cairoDateIso.slice(5, 7));
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  const period = parseOwnerPeriod({ kind: 'month', month: `${py}-${String(pm).padStart(2, '0')}` });
  const { alreadyExisted } = await saveOwnerSnapshot(db, pid, period, 'SCHEDULED', null);
  return { month: `${py}-${String(pm).padStart(2, '0')}`, created: !alreadyExisted };
}
