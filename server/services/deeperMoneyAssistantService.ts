import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getBaseCurrency, storedRateOrNull } from './fxService.ts';
import { getFinancialStatements, getMonthlyPnL } from './accountingService.ts';
import { formatDateAr } from './availabilityAssistantService.ts';
import { addDaysISO, formatDateISO, roundMoney } from '../utils/crypto.ts';


/** Local money formatter — same shape as assistantService.fmtMoney (kept local to avoid a circular import). */
function fmtMoney(n: number, currency: string): string {
  const v = Number(n || 0);
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

/**
 * Deeper money (wave-2 item 1) — read-only answers from the SAME live
 * sources as the GL page (`/api/accounting/statements`,
 * `/api/accounting/monthly-pnl`, `/api/accounting/trial-balance`),
 * with numbers matching the GL page exactly:
 * - Monthly P&L detail: revenue/expense by GL account
 *   (`getMonthlyPnL` — the monthly-pnl endpoint's own source).
 * - Cash flow in/out: `(await getFinancialStatements(...)).cashFlow` — the
 *   statements endpoint's own cash-flow summary (cash_box_transactions,
 *   transfers between boxes excluded, FX at the latest stored rate,
 *   never 1:1) — plus a per-box breakdown from the same table.
 * - Top expense: biggest GL expense account of the month + biggest
 *   single POSTED expense journal line.
 * - Supplier payables: account 2101 balance by supplier party
 *   (journal_lines party_type = 'SUPPLIER'), plus 2110 channel
 *   commission payable as a separate, clearly labelled line.
 * - Profit distribution: the latest `profit_distributions` row with
 *   its lines, status and journal state, plus the 2305 partner
 *   payable balance from the trial balance (the overview's own
 *   source).
 *
 * Rules (same as the rest of the system):
 * - POSTED journals only; pending never counts as money.
 * - Base currency always read from settings, never assumed to be EGP.
 * - Mixed currencies convert at the latest STORED rate only; a
 *   currency with no stored rate is EXCLUDED from totals (never 1:1)
 *   and named in the answer.
 * - Salaries NEVER appear: account 5301 (payroll expense) is excluded
 *   from every itemised breakdown and from every ranking. Its amount
 *   sits inside the «مصروفات أخرى» bucket, which also holds every
 *   unlisted expense account — so no payroll figure can be derived
 *   by subtraction. The 2302 salaries-payable account is never read.
 */

export function canSeeDeeperMoney(user: AuthUser): boolean {
  return user.permissions.includes('accounting.view');
}

/** GL payroll expense account — never itemised, never ranked. */
export const PAYROLL_ACCOUNT_CODE = '5301';

const AR_MONTHS = [
  '', 'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
  'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'
];

/** '2026-12' → 'ديسمبر 2026'. */
export function monthLabelAr(month: string): string {
  const [y, m] = month.split('-');
  const name = AR_MONTHS[Number(m)] || '';
  return `${name} ${y}`.trim();
}

/** '2026-12' → '2026-11' (year boundary safe). */
export function prevMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** First and last day of a YYYY-MM month. */
export function monthRange(month: string): { start: string; end: string } {
  const start = `${month}-01`;
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start, end: `${month}-${String(last).padStart(2, '0')}` };
}

export interface MoneyAccountRow {
  code: string;
  nameAr: string;
  amount: number;
}

export interface MoneyBoxRow {
  boxName: string;
  currency: string;
  inflow: number;
  outflow: number;
}

export interface MoneyPayableRow {
  partyName: string;
  amount: number;
}

export interface MoneyDistributionLine {
  partnerName: string;
  sharePercent: number;
  amount: number;
}

export interface MoneyRich {
  kind: 'money';
  section: 'pnl_detail' | 'cash_flow' | 'top_expense' | 'payables' | 'profit_distribution';
  periodLabel: string;
  baseCurrency: string;
  totalRevenue: number | null;
  totalExpense: number | null;
  netIncome: number | null;
  revenueRows: MoneyAccountRow[];
  expenseRows: MoneyAccountRow[];
  /** Everything not itemised above, payroll included — never a payroll figure on its own. */
  otherExpense: number;
  cashIn: number | null;
  cashOut: number | null;
  netCash: number | null;
  boxRows: MoneyBoxRow[];
  topAccount: MoneyAccountRow | null;
  topLine: {
    entryNumber: string;
    entryDate: string;
    description: string;
    accountNameAr: string;
    amount: number;
  } | null;
  payableRows: MoneyPayableRow[];
  payableTotal: number | null;
  commissionPayable: number | null;
  commissionRows: MoneyPayableRow[];
  distribution: {
    number: string;
    periodName: string;
    status: string;
    statusAr: string;
    totalProfit: number;
    totalDistributed: number;
    journalEntryNumber: string | null;
    rejectionReason: string;
    lines: MoneyDistributionLine[];
  } | null;
  partnerPayable: number | null;
  notes: string[];
  unconvertedCurrencies: string[];
}

export interface MoneyAnswer {
  answer: string;
  sources: string[];
  rich: MoneyRich;
}

const DISTRIBUTION_STATUS_AR: Record<string, string> = {
  DRAFT: 'مسودة',
  PENDING_APPROVAL: 'بانتظار الاعتماد',
  APPROVED: 'معتمدة',
  REJECTED: 'مرفوضة',
  REVERSED: 'معكوسة'
};

function emptyRich(
  section: MoneyRich['section'],
  periodLabel: string,
  base: string
): MoneyRich {
  return {
    kind: 'money',
    section,
    periodLabel,
    baseCurrency: base,
    totalRevenue: null,
    totalExpense: null,
    netIncome: null,
    revenueRows: [],
    expenseRows: [],
    otherExpense: 0,
    cashIn: null,
    cashOut: null,
    netCash: null,
    boxRows: [],
    topAccount: null,
    topLine: null,
    payableRows: [],
    payableTotal: null,
    commissionPayable: null,
    commissionRows: [],
    distribution: null,
    partnerPayable: null,
    notes: [],
    unconvertedCurrencies: []
  };
}

/** «إيرادات الشهر ده كام؟ ومصروفاته؟» / «كسبنا كام الشهر ده بالتفصيل؟» — monthly P&L by GL account. */
export async function getPnlDetailAnswer(
  db: Db,
  pid: number,
  _user: AuthUser,
  opts: { month: string }
): Promise<MoneyAnswer> {
  const base = await getBaseCurrency(db, pid);
  const month = opts.month;
  const label = monthLabelAr(month);
  const sources = [`تقرير الربح/الخسارة الشهري • ${month}`];
  const pnl = await getMonthlyPnL(db, pid, 2);
  const row = pnl.months.find((m) => m.month === month) || { month, revenue: 0, expense: 0, netIncome: 0 };
  const revenueRows: MoneyAccountRow[] = pnl.accounts
    .filter((a) => a.account_type === 'REVENUE')
    .map((a) => ({ code: a.code, nameAr: a.name_ar, amount: roundMoney(Number(a.monthly[month] || 0)) }))
    .filter((a) => a.amount > 0.005)
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 5);
  const expenseRows: MoneyAccountRow[] = pnl.accounts
    .filter((a) => a.account_type === 'EXPENSE' && a.code !== PAYROLL_ACCOUNT_CODE)
    .map((a) => ({ code: a.code, nameAr: a.name_ar, amount: roundMoney(Number(a.monthly[month] || 0)) }))
    .filter((a) => a.amount > 0.005)
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 5);
  const otherExpense = roundMoney(
    row.expense - expenseRows.reduce((s, r) => s + r.amount, 0)
  );
  const rich = emptyRich('pnl_detail', label, base);
  rich.totalRevenue = roundMoney(row.revenue);
  rich.totalExpense = roundMoney(row.expense);
  rich.netIncome = roundMoney(row.netIncome);
  rich.revenueRows = revenueRows;
  rich.expenseRows = expenseRows;
  rich.otherExpense = otherExpense;
  rich.notes = ['التفصيل من غير الرواتب — الرواتب لا تظهر مفصّلة في إجابات المساعد، وهي داخلة ضمن «مصروفات أخرى».'];

  const lines: string[] = [];
  lines.push(`تفصيل شهر ${label} (قيود معتمدة POSTED فقط — المعلق لا يدخل لا إيرادًا ولا مصروفًا):`);
  lines.push(
    `الإيرادات ${fmtMoney(row.revenue, base)}` +
      (revenueRows.length > 0
        ? ' — ' + revenueRows.map((r) => `«${r.nameAr}» ${fmtMoney(r.amount, base)}`).join('، ')
        : ' — لا توجد إيرادات معتمدة هذا الشهر.')
  );
  lines.push(
    `المصروفات ${fmtMoney(row.expense, base)}` +
      (expenseRows.length > 0
        ? ' — ' + expenseRows.map((r) => `«${r.nameAr}» ${fmtMoney(r.amount, base)}`).join('، ')
        : ' — لا توجد مصروفات معتمدة هذا الشهر.') +
      (otherExpense > 0.005 ? ` — ومصروفات أخرى ${fmtMoney(otherExpense, base)} (منها الرواتب — لا تظهر مفصّلة).` : '')
  );
  lines.push(`صافي الربح ${fmtMoney(row.netIncome, base)}.`);
  return { answer: lines.join('\n'), sources, rich };
}

/** «الفلوس الداخلة والخارجة النهاردة/الشهر ده؟» — cash flow in/out, totals + per box. */
export async function getCashFlowAnswer(
  db: Db,
  pid: number,
  _user: AuthUser,
  opts: { start: string; end: string; periodLabel: string }
): Promise<MoneyAnswer> {
  const base = await getBaseCurrency(db, pid);
  const { start, end, periodLabel } = opts;
  const sources = [`قائمة التدفق النقدي • ${periodLabel}`];
  // Headline totals: the statements endpoint's own cash-flow summary —
  // the GL page shows these exact figures.
  const st = await getFinancialStatements(db, pid, start, end);
  const cashIn = roundMoney(st.cashFlow.cashInflows);
  const cashOut = roundMoney(st.cashFlow.cashOutflows);
  const netCash = roundMoney(st.cashFlow.netCashFlow);
  const unconverted = new Set<string>(st.cashFlow.fxUnconvertedCurrencies || []);
  // Per-box breakdown from the same table (transfers between boxes
  // excluded, exactly like the statements query).
  const boxRowsRaw = await db
    .prepare(
      `SELECT cb.id AS box_id, cb.name_ar AS box_name, COALESCE(cb.currency, ?) AS currency,
              COALESCE(SUM(CASE WHEN cbt.signed_amount > 0 AND cbt.tx_type != 'TRANSFER_IN' THEN cbt.signed_amount ELSE 0 END), 0) AS inflow,
              COALESCE(SUM(CASE WHEN cbt.signed_amount < 0 AND cbt.tx_type != 'TRANSFER_OUT' THEN ABS(cbt.signed_amount) ELSE 0 END), 0) AS outflow
       FROM cash_box_transactions cbt
       JOIN cash_boxes cb ON cb.id = cbt.cash_box_id
       WHERE cbt.property_id = ? AND cbt.created_at >= ? AND cbt.created_at < ?
       GROUP BY cb.id, cb.name_ar, COALESCE(cb.currency, ?)
       ORDER BY cb.name_ar ASC`
    )
    .all(base, pid, start, addDaysISO(end, 1), base) as Array<{
    box_id: number;
    box_name: string;
    currency: string;
    inflow: number;
    outflow: number;
  }>;
  const boxRows: MoneyBoxRow[] = [];
  // Local per-amount converter — same rule as sumInBaseCurrency
  // (amount × stored rate cur → base; no rate → excluded + named).
  const toBaseAmount = async (amount: number, cur: string): Promise<number> => {
    if (!(amount > 0)) return 0;
    const rate = await storedRateOrNull(db, pid, cur, base);
    if (rate === null || !(rate > 0)) {
      unconverted.add(cur);
      return 0;
    }
    return roundMoney(amount * rate);
  };
  for (const r of boxRowsRaw) {
    const cur = String(r.currency || base).toUpperCase();
    const rawIn = Number(r.inflow || 0);
    const rawOut = Number(r.outflow || 0);
    if (rawIn === 0 && rawOut === 0) continue;
    const inflow = await toBaseAmount(rawIn, cur);
    const outflow = await toBaseAmount(rawOut, cur);
    // A box whose whole movement could not convert (no stored rate)
    // contributes nothing to the converted totals — it is excluded
    // here exactly like the statements totals exclude it, and the
    // currency is named in the warning instead.
    if (inflow === 0 && outflow === 0) continue;
    boxRows.push({
      boxName: String(r.box_name || ''),
      currency: cur,
      inflow,
      outflow
    });
  }
  const rich = emptyRich('cash_flow', periodLabel, base);
  rich.cashIn = cashIn;
  rich.cashOut = cashOut;
  rich.netCash = netCash;
  rich.boxRows = boxRows;
  rich.unconvertedCurrencies = [...unconverted];

  const lines: string[] = [];
  lines.push(
    `الفلوس الداخلة ${periodLabel} ${fmtMoney(cashIn, base)}، والخارجة ${fmtMoney(cashOut, base)} — الصافي ${fmtMoney(netCash, base)} (من حركة الخزن الفعلية — التحويلات بين الخزن مستبعدة، فهي لا تُحسب دخلًا ولا خرجًا).`
  );
  if (boxRows.length > 0) {
    lines.push(
      'حسب الصندوق: ' +
        boxRows
          .map((b) => `${b.boxName}: داخل ${fmtMoney(b.inflow, base)} — خارج ${fmtMoney(b.outflow, base)}`)
          .join('، ') +
        '.'
    );
  } else {
    lines.push('لا توجد حركة خزنة في هذه الفترة.');
  }
  if (unconverted.size > 0) {
    lines.push(`ملحوظة: فيه حركة بعملة ${[...unconverted].join('، ')} بلا سعر تحويل محفوظ — ما دخلتش في الإجمالي، وما حوّلناش 1:1.`);
  }
  return { answer: lines.join('\n'), sources, rich };
}

/** «أكبر مصروف الشهر ده إيه؟» — biggest GL expense account + biggest single POSTED expense line (payroll excluded). */
export async function getTopExpenseAnswer(
  db: Db,
  pid: number,
  _user: AuthUser,
  opts: { month: string }
): Promise<MoneyAnswer> {
  const base = await getBaseCurrency(db, pid);
  const month = opts.month;
  const label = monthLabelAr(month);
  const { start, end } = monthRange(month);
  const sources = [`تقرير الربح/الخسارة الشهري • ${month}`];
  const pnl = await getMonthlyPnL(db, pid, 2);
  const row = pnl.months.find((m) => m.month === month) || { month, revenue: 0, expense: 0, netIncome: 0 };
  const ranked: MoneyAccountRow[] = pnl.accounts
    .filter((a) => a.account_type === 'EXPENSE' && a.code !== PAYROLL_ACCOUNT_CODE)
    .map((a) => ({ code: a.code, nameAr: a.name_ar, amount: roundMoney(Number(a.monthly[month] || 0)) }))
    .filter((a) => a.amount > 0.005)
    .sort((a, b) => b.amount - a.amount);
  const topAccount = ranked.length > 0 ? ranked[0] : null;
  const topLineRow = await db
    .prepare(
      `SELECT je.entry_number, je.entry_date, je.description, jl.debit, coa.name_ar AS account_name
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.status = 'POSTED' AND coa.account_type = 'EXPENSE' AND coa.code != ?
         AND je.entry_date >= ? AND je.entry_date <= ?
       ORDER BY jl.debit DESC LIMIT 1`
    )
    .get(pid, PAYROLL_ACCOUNT_CODE, start, end) as
    | { entry_number: string; entry_date: string; description: string; debit: number; account_name: string }
    | undefined;
  const topLine = topLineRow
    ? {
        entryNumber: String(topLineRow.entry_number || ''),
        entryDate: String(topLineRow.entry_date || ''),
        description: String(topLineRow.description || ''),
        accountNameAr: String(topLineRow.account_name || ''),
        amount: roundMoney(Number(topLineRow.debit || 0))
      }
    : null;
  const rich = emptyRich('top_expense', label, base);
  rich.totalExpense = roundMoney(row.expense);
  rich.topAccount = topAccount;
  rich.topLine = topLine;
  rich.notes = ['الترتيب من غير الرواتب — الرواتب لا تدخل هذا الترتيب ولا تظهر في إجابات المساعد.'];

  const lines: string[] = [];
  if (!topAccount && !topLine) {
    lines.push(`لا توجد مصروفات معتمدة في شهر ${label}.`);
    return { answer: lines.join('\n'), sources, rich };
  }
  if (topAccount) {
    lines.push(
      `أكبر مصروف في شهر ${label} (من غير الرواتب): حساب «${topAccount.nameAr}» بإجمالي ${fmtMoney(topAccount.amount, base)}.`
    );
  }
  if (topLine) {
    lines.push(
      `وأكبر قيد مصروف واحد: ${fmtMoney(topLine.amount, base)} — «${topLine.description || topLine.accountNameAr}» بتاريخ ${formatDateAr(topLine.entryDate)} (القيد ${topLine.entryNumber} — حساب «${topLine.accountNameAr}»).`
    );
  }
  lines.push(`إجمالي مصروفات الشهر ${fmtMoney(row.expense, base)} — والرواتب لا تدخل هذا الترتيب ولا تظهر هنا.`);
  return { answer: lines.join('\n'), sources, rich };
}

/** «علينا كام للموردين؟» — 2101 by supplier party + 2110 channel commission payable. */
export async function getPayablesAnswer(
  db: Db,
  pid: number,
  _user: AuthUser
): Promise<MoneyAnswer> {
  const base = await getBaseCurrency(db, pid);
  const today = formatDateISO();
  const sources = [`ذمم الموردين • ${formatDateAr(today)}`];
  const rows = await db
    .prepare(
      `SELECT coa.code AS code, jl.party_type AS party_type, jl.party_id AS party_id,
              COALESCE(SUM(jl.credit - jl.debit), 0) AS bal
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.status IN ('POSTED','REVERSED') AND coa.code IN ('2101','2110')
       GROUP BY coa.code, jl.party_type, jl.party_id`
    )
    .all(pid) as Array<{ code: string; party_type: string | null; party_id: number | null; bal: number }>;
  const supplierNames = new Map<number, string>();
  for (const s of await db
    .prepare('SELECT id, name FROM suppliers WHERE property_id = ?')
    .all(pid) as Array<{ id: number; name: string }>) {
    supplierNames.set(Number(s.id), String(s.name));
  }
  const channelNames = new Map<number, string>();
  for (const c of await db
    .prepare('SELECT id, name_ar FROM channels WHERE property_id = ?')
    .all(pid) as Array<{ id: number; name_ar: string }>) {
    channelNames.set(Number(c.id), String(c.name_ar));
  }
  const labelParty = (partyType: string | null, partyId: number | null): string => {
    if (partyType === 'SUPPLIER' && partyId !== null && supplierNames.has(Number(partyId))) {
      return supplierNames.get(Number(partyId))!;
    }
    if (partyType === 'CHANNEL' && partyId !== null && channelNames.has(Number(partyId))) {
      return channelNames.get(Number(partyId))!;
    }
    return 'بدون طرف محدد';
  };
  const payableRows: MoneyPayableRow[] = [];
  const commissionRows: MoneyPayableRow[] = [];
  let payableTotal = 0;
  let commissionPayable = 0;
  for (const r of rows) {
    const bal = roundMoney(Number(r.bal || 0));
    if (!(bal > 0.005)) continue;
    const label = labelParty(r.party_type, r.party_id);
    if (r.code === '2101') {
      payableRows.push({ partyName: label, amount: bal });
      payableTotal = roundMoney(payableTotal + bal);
    } else {
      commissionRows.push({ partyName: label, amount: bal });
      commissionPayable = roundMoney(commissionPayable + bal);
    }
  }
  payableRows.sort((a, b) => b.amount - a.amount);
  commissionRows.sort((a, b) => b.amount - a.amount);
  const rich = emptyRich('payables', formatDateAr(today), base);
  rich.payableRows = payableRows;
  rich.payableTotal = payableTotal;
  rich.commissionPayable = commissionPayable;
  rich.commissionRows = commissionRows;

  const lines: string[] = [];
  if (payableTotal > 0.005) {
    lines.push(
      `علينا للموردين ${fmtMoney(payableTotal, base)} (حساب 2101 — ذمم الموردين) — ` +
        payableRows.map((r) => `${r.partyName} ${fmtMoney(r.amount, base)}`).join('، ') +
        '.'
    );
  } else {
    lines.push('لا توجد ذمم مستحقة للموردين حاليًا (حساب 2101 صفر).');
  }
  if (commissionPayable > 0.005) {
    lines.push(
      `وعمولات قنوات مستحقة ${fmtMoney(commissionPayable, base)} (حساب 2110) — ` +
        commissionRows.map((r) => `${r.partyName} ${fmtMoney(r.amount, base)}`).join('، ') +
        ' — دي عمولة مستحقة للقناة، مش دين على ضيف.'
    );
  } else {
    lines.push('ولا توجد عمولات قنوات مستحقة (حساب 2110 صفر).');
  }
  return { answer: lines.join('\n'), sources, rich };
}

/** «توزيعات الأرباح وصلت لفين؟» — latest distribution + status + 2305 partner payable. */
export async function getProfitDistributionAnswer(
  db: Db,
  pid: number,
  _user: AuthUser
): Promise<MoneyAnswer> {
  const base = await getBaseCurrency(db, pid);
  const today = formatDateISO();
  const sources = [`توزيع الأرباح • ${formatDateAr(today)}`];
  const dist = await db
    .prepare(
      `SELECT pd.*, fp.period_name, je.entry_number AS journal_entry_number,
              u1.full_name AS created_by_name, u2.full_name AS approved_by_name
       FROM profit_distributions pd
       JOIN fiscal_periods fp ON fp.id = pd.fiscal_period_id
       LEFT JOIN users u1 ON u1.id = pd.created_by
       LEFT JOIN users u2 ON u2.id = pd.approved_by
       LEFT JOIN journal_entries je ON je.id = pd.journal_entry_id
       WHERE pd.property_id = ? ORDER BY pd.id DESC LIMIT 1`
    )
    .get(pid) as
    | {
        id: number;
        distribution_number: string;
        period_name: string;
        period_start: string;
        period_end: string;
        total_profit: number;
        total_distributed: number;
        status: string;
        journal_entry_number: string | null;
        rejection_reason: string;
        reversal_reason: string;
        created_by_name: string | null;
        approved_by_name: string | null;
      }
    | undefined;
  // Partner payable (2305) from the trial balance — the overview's own source.
  const tb = await db
    .prepare(
      `SELECT COALESCE(SUM(jl.credit - jl.debit), 0) AS bal
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.status IN ('POSTED','REVERSED') AND coa.code = '2305'`
    )
    .get(pid) as { bal: number };
  const partnerPayable = roundMoney(Math.abs(Number(tb?.bal || 0)));
  const rich = emptyRich('profit_distribution', formatDateAr(today), base);
  rich.partnerPayable = partnerPayable;

  if (!dist) {
    const lines = ['لا توجد توزيعات أرباح مسجلة بعد — التوزيع بيتم من صفحة توزيع الأرباح بعد إغلاق الفترة واعتمادها من المدير.'];
    if (partnerPayable > 0.005) {
      lines.push(`وفيه مستحق للشركاء ${fmtMoney(partnerPayable, base)} (حساب 2305) من توزيعات سابقة.`);
    }
    return { answer: lines.join('\n'), sources, rich };
  }
  const distLines = await db
    .prepare(
      `SELECT pdl.share_percent, pdl.amount, p.name_ar AS partner_name
       FROM profit_distribution_lines pdl JOIN partners p ON p.id = pdl.partner_id
       WHERE pdl.distribution_id = ? ORDER BY pdl.amount DESC`
    )
    .all(Number(dist.id)) as Array<{ share_percent: number; amount: number; partner_name: string }>;
  const linesOut: MoneyDistributionLine[] = distLines.map((l) => ({
    partnerName: String(l.partner_name || ''),
    sharePercent: Number(l.share_percent || 0),
    amount: roundMoney(Number(l.amount || 0))
  }));
  const statusAr = DISTRIBUTION_STATUS_AR[String(dist.status)] || String(dist.status);
  rich.distribution = {
    number: String(dist.distribution_number || ''),
    periodName: String(dist.period_name || ''),
    status: String(dist.status || ''),
    statusAr,
    totalProfit: roundMoney(Number(dist.total_profit || 0)),
    totalDistributed: roundMoney(Number(dist.total_distributed || 0)),
    journalEntryNumber: dist.journal_entry_number ? String(dist.journal_entry_number) : null,
    rejectionReason: String(dist.rejection_reason || ''),
    lines: linesOut
  };
  const lines: string[] = [];
  lines.push(
    `آخر توزيع أرباح: ${String(dist.distribution_number)} — فترة ${String(dist.period_name)} — الحالة: ${statusAr} — ربح الفترة ${fmtMoney(Number(dist.total_profit || 0), base)}، والموزع ${fmtMoney(Number(dist.total_distributed || 0), base)}.`
  );
  if (linesOut.length > 0) {
    lines.push(
      'الحصص: ' +
        linesOut.map((l) => `${l.partnerName} ${l.sharePercent}% — ${fmtMoney(l.amount, base)}`).join('، ') +
        '.'
    );
  }
  if (dist.status === 'APPROVED') {
    lines.push(
      dist.journal_entry_number
        ? `معتمدة ومقيَّدة بالقيد ${String(dist.journal_entry_number)} — المبلغ بقى مستحقًا للشركاء في حساب 2305.`
        : 'معتمدة — لكن لم تُقيَّد بعد في الدفتر.'
    );
  } else if (dist.status === 'PENDING_APPROVAL') {
    lines.push('بانتظار اعتماد المدير من مركز الموافقات — لم تُقيَّد بعد، فلا تُحسب مالًا موزعًا.');
  } else if (dist.status === 'DRAFT') {
    lines.push('لسه مسودة — لم تُرسل للاعتماد بعد، فلا تُحسب مالًا موزعًا.');
  } else if (dist.status === 'REJECTED') {
    lines.push(
      `مرفوضة${dist.rejection_reason ? ` — السبب: ${String(dist.rejection_reason)}` : ''} — لا تُحسب مالًا موزعًا.`
    );
  } else if (dist.status === 'REVERSED') {
    lines.push(
      `معكوسة${dist.reversal_reason ? ` — السبب: ${String(dist.reversal_reason)}` : ''} — أُعيدت الأرباح للدفتر.`
    );
  }
  lines.push(`والمستحق للشركاء حتى الآن (حساب 2305): ${fmtMoney(partnerPayable, base)}.`);
  return { answer: lines.join('\n'), sources, rich };
}
