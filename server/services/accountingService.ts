import type { DatabaseSync } from 'node:sqlite';
import { formatDateISO, roundMoney, toMinorUnits } from '../utils/crypto.ts';
import { writeAuditLog } from '../middleware/auth.ts';
import { getBaseCurrency, sumInBaseCurrency } from './fxService.ts';

export class AccountingError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface JournalLineInput {
  accountId: number;
  costCenterId?: number | null;
  debit: number;
  credit: number;
  description?: string;
  partyType?: string;
  partyId?: number | null;
}

export function getAccountIdByRole(db: DatabaseSync, propertyId: number, systemRole: string): number {
  const row = db
    .prepare('SELECT id FROM chart_of_accounts WHERE property_id = ? AND system_role = ? AND is_active = 1 LIMIT 1')
    .get(propertyId, systemRole) as { id: number } | undefined;
  if (!row) {
    throw new AccountingError('ACCOUNT_MISSING', `Missing chart of accounts system role: ${systemRole}`, 500);
  }
  return row.id;
}

export function assertOpenFiscalPeriod(db: DatabaseSync, propertyId: number, entryDate: string): void {
  const closed = db
    .prepare(
      `SELECT id, period_name FROM fiscal_periods
       WHERE property_id = ? AND start_date <= ? AND end_date >= ? AND status = 'CLOSED' LIMIT 1`
    )
    .get(propertyId, entryDate, entryDate) as { id: number; period_name: string } | undefined;

  if (closed) {
    throw new AccountingError(
      'PERIOD_CLOSED',
      `Fiscal period "${closed.period_name}" is closed for date ${entryDate}`,
      409
    );
  }
}

export function nextSequenceNumber(db: DatabaseSync, table: string, col: string, prefix: string, propertyId: number): string {
  const row = db
    .prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE property_id = ?`)
    .get(propertyId) as { cnt: number };
  const seq = (row?.cnt || 0) + 1;
  const year = new Date().getFullYear();
  return `${prefix}-${year}-${String(seq).padStart(4, '0')}`;
}

export function postJournalEntry(
  db: DatabaseSync,
  params: {
    propertyId: number;
    entryDate?: string;
    sourceModule: string;
    sourceId?: string | number;
    referenceNumber?: string;
    description: string;
    isManual?: boolean;
    reversalOfEntryId?: number | null;
    createdBy: number;
    approvedBy?: number | null;
    lines: JournalLineInput[];
  }
): { id: number; entryNumber: string; totalDebit: number; totalCredit: number } {
  const entryDate = params.entryDate || formatDateISO();
  assertOpenFiscalPeriod(db, params.propertyId, entryDate);

  if (!params.lines || params.lines.length < 2) {
    throw new AccountingError('INVALID_JOURNAL', 'Journal entry must contain at least 2 lines');
  }

  let debitMinor = 0;
  let creditMinor = 0;

  for (const line of params.lines) {
    const d = roundMoney(Number(line.debit || 0));
    const c = roundMoney(Number(line.credit || 0));
    if (d < 0 || c < 0) {
      throw new AccountingError('NEGATIVE_AMOUNT', 'Journal line debit/credit cannot be negative');
    }
    if ((d > 0 && c > 0) || (d === 0 && c === 0)) {
      throw new AccountingError('INVALID_LINE', 'Each journal line must have either debit > 0 or credit > 0');
    }
    const acc = db
      .prepare('SELECT id, is_postable, is_active FROM chart_of_accounts WHERE id = ? AND property_id = ?')
      .get(line.accountId, params.propertyId) as { id: number; is_postable: number; is_active: number } | undefined;
    if (!acc || !acc.is_active) {
      throw new AccountingError('INVALID_ACCOUNT', `Account ID ${line.accountId} not found or inactive`);
    }
    if (!acc.is_postable) {
      throw new AccountingError('NON_POSTABLE_ACCOUNT', `Account ID ${line.accountId} is a header account and cannot be posted directly`);
    }
    debitMinor += toMinorUnits(d);
    creditMinor += toMinorUnits(c);
  }

  if (debitMinor === 0 || debitMinor !== creditMinor) {
    throw new AccountingError(
      'UNBALANCED_JOURNAL',
      `Journal entry is unbalanced: debit=${debitMinor / 100}, credit=${creditMinor / 100}`
    );
  }

  const totalDebit = roundMoney(debitMinor / 100);
  const totalCredit = roundMoney(creditMinor / 100);
  const entryNumber = nextSequenceNumber(db, 'journal_entries', 'entry_number', 'JE', params.propertyId);

  const res = db
    .prepare(
      `INSERT INTO journal_entries (
        property_id, entry_number, entry_date, source_module, source_id, reference_number,
        description, status, is_manual, reversal_of_entry_id, total_debit, total_credit, created_by, approved_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'POSTED', ?, ?, ?, ?, ?, ?)`
    )
    .run(
      params.propertyId,
      entryNumber,
      entryDate,
      params.sourceModule,
      params.sourceId !== undefined ? String(params.sourceId) : '',
      params.referenceNumber || '',
      params.description,
      params.isManual ? 1 : 0,
      params.reversalOfEntryId ?? null,
      totalDebit,
      totalCredit,
      params.createdBy,
      params.approvedBy ?? params.createdBy
    );

  const entryId = Number(res.lastInsertRowid);
  const insertLine = db.prepare(
    `INSERT INTO journal_lines (journal_entry_id, account_id, cost_center_id, debit, credit, description, party_type, party_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const l of params.lines) {
    insertLine.run(
      entryId,
      l.accountId,
      l.costCenterId ?? null,
      roundMoney(Number(l.debit || 0)),
      roundMoney(Number(l.credit || 0)),
      l.description || params.description,
      l.partyType || '',
      l.partyId ?? null
    );
  }

  return { id: entryId, entryNumber, totalDebit, totalCredit };
}

export function reverseJournalEntry(
  db: DatabaseSync,
  propertyId: number,
  entryId: number,
  userId: number,
  username: string,
  reason: string
) {
  if (!reason || reason.trim().length < 3) {
    throw new AccountingError('REASON_REQUIRED', 'Reversal reason is required');
  }
  const orig = db
    .prepare('SELECT * FROM journal_entries WHERE id = ? AND property_id = ?')
    .get(entryId, propertyId) as
    | {
        id: number;
        entry_number: string;
        entry_date: string;
        source_module: string;
        source_id: string;
        description: string;
        status: string;
        reversed_by_entry_id: number | null;
      }
    | undefined;

  if (!orig) throw new AccountingError('NOT_FOUND', 'Journal entry not found', 404);
  if (orig.status === 'REVERSED' || orig.reversed_by_entry_id) {
    throw new AccountingError('ALREADY_REVERSED', 'Journal entry has already been reversed', 409);
  }

  const lines = db
    .prepare('SELECT * FROM journal_lines WHERE journal_entry_id = ?')
    .all(entryId) as Array<{
    account_id: number;
    cost_center_id: number | null;
    debit: number;
    credit: number;
    description: string;
    party_type: string;
    party_id: number | null;
  }>;

  const rev = postJournalEntry(db, {
    propertyId,
    entryDate: formatDateISO(),
    sourceModule: orig.source_module,
    sourceId: orig.source_id,
    referenceNumber: `REV-${orig.entry_number}`,
    description: `عكس قيد ${orig.entry_number}: ${reason}`,
    isManual: true,
    reversalOfEntryId: orig.id,
    createdBy: userId,
    approvedBy: userId,
    lines: lines.map((l) => ({
      accountId: l.account_id,
      costCenterId: l.cost_center_id,
      debit: l.credit,
      credit: l.debit,
      description: `عكس: ${l.description}`,
      partyType: l.party_type,
      partyId: l.party_id
    }))
  });

  db.prepare(`UPDATE journal_entries SET status = 'REVERSED', reversed_by_entry_id = ? WHERE id = ?`).run(
    rev.id,
    orig.id
  );

  writeAuditLog(db, {
    propertyId,
    userId,
    username,
    action: 'JOURNAL_REVERSED',
    entityType: 'JOURNAL_ENTRY',
    entityId: orig.id,
    reason,
    after: { reversedByEntryId: rev.id, reversalEntryNumber: rev.entryNumber }
  });

  return rev;
}

/**
 * Guard for cash postings whose amount is in the hotel base currency
 * (POS sales, laundry/tours direct pay, staff/credit collections,
 * external purchases, gateway settlements, payroll): the receiving box
 * must be a base-currency box. Crediting a USD box with an EGP figure
 * (or vice versa) silently misstates the box balance 1:1 — the same
 * bug class as the FX screenshot bug. A cross-currency receipt is a
 * payment + FX conversion, not a plain posting, so refuse it loudly.
 */
export function assertCashBoxBaseCurrency(
  db: DatabaseSync,
  propertyId: number,
  box: { currency?: string | null; name_ar?: string | null }
): void {
  const base = getBaseCurrency(db, propertyId);
  const cur = String(box.currency || base).toUpperCase();
  if (cur !== base.toUpperCase()) {
    throw new AccountingError(
      'CURRENCY_MISMATCH',
      `لا يمكن تحصيل/دفع مبلغ بالعملة الأساسية (${base}) من/إلى خزينة بعملة مختلفة (${box.currency}) — ${box.name_ar || ''} — اختر خزينة بنفس عملة المبلغ`,
      409
    );
  }
}

export function getTrialBalance(db: DatabaseSync, propertyId: number, startDate?: string, endDate?: string) {
  const filters: string[] = ['coa.property_id = ?', 'coa.is_postable = 1'];
  const dateFilter: string[] = ["je.status IN ('POSTED','REVERSED')"];
  const dateParams: (string | number)[] = [];

  if (startDate) {
    dateFilter.push('je.entry_date >= ?');
    dateParams.push(startDate);
  }
  if (endDate) {
    dateFilter.push('je.entry_date <= ?');
    dateParams.push(endDate);
  }
  // The date filter is interpolated TWICE in the query below (once for
  // the debit sum, once for the credit sum), so the date parameters
  // must be supplied twice — pushing them once silently bound the
  // property id into the second CASE and every date-filtered trial
  // balance came back 0.
  const params: (string | number)[] = [...dateParams, ...dateParams, propertyId];

  const rows = db
    .prepare(
      `SELECT coa.id, coa.code, coa.name_ar, coa.name_en, coa.account_type,
              COALESCE(SUM(CASE WHEN ${dateFilter.join(' AND ')} THEN jl.debit ELSE 0 END), 0) AS total_debit,
              COALESCE(SUM(CASE WHEN ${dateFilter.join(' AND ')} THEN jl.credit ELSE 0 END), 0) AS total_credit
       FROM chart_of_accounts coa
       LEFT JOIN journal_lines jl ON jl.account_id = coa.id
       LEFT JOIN journal_entries je ON je.id = jl.journal_entry_id
       WHERE ${filters.join(' AND ')}
       GROUP BY coa.id
       ORDER BY coa.code ASC`
    )
    .all(...params) as Array<{
    id: number;
    code: string;
    name_ar: string;
    name_en: string;
    account_type: string;
    total_debit: number;
    total_credit: number;
  }>;

  let grandDebit = 0;
  let grandCredit = 0;
  const accounts = rows.map((r) => {
    const td = roundMoney(r.total_debit);
    const tc = roundMoney(r.total_credit);
    grandDebit = roundMoney(grandDebit + td);
    grandCredit = roundMoney(grandCredit + tc);
    const net = roundMoney(td - tc);
    return {
      ...r,
      total_debit: td,
      total_credit: tc,
      net_balance: net,
      debit_balance: net > 0 ? net : 0,
      credit_balance: net < 0 ? Math.abs(net) : 0
    };
  });

  return {
    accounts,
    totals: {
      total_debit: grandDebit,
      total_credit: grandCredit,
      is_balanced: toMinorUnits(grandDebit) === toMinorUnits(grandCredit)
    }
  };
}

export function getFinancialStatements(db: DatabaseSync, propertyId: number, startDate?: string, endDate?: string) {
  const tb = getTrialBalance(db, propertyId, startDate, endDate);
  const revenues = tb.accounts.filter((a) => a.account_type === 'REVENUE');
  const expenses = tb.accounts.filter((a) => a.account_type === 'EXPENSE');
  // The balance sheet is a POINT-IN-TIME statement, not a period
  // movement report: with a date range it must include everything up
  // to endDate (the Jan-1 opening JE included), otherwise e.g. a
  // February-only balance sheet silently drops the 503,000 opening
  // cash. The income statement stays period-based. The cumulative net
  // income (all revenue/expense up to endDate) is what makes
  // Assets = Liabilities + Equity hold as of that date.
  const tbAsOf = startDate || endDate ? getTrialBalance(db, propertyId, undefined, endDate) : tb;
  const revenuesAsOf = tbAsOf.accounts.filter((a) => a.account_type === 'REVENUE');
  const expensesAsOf = tbAsOf.accounts.filter((a) => a.account_type === 'EXPENSE');
  const assets = tbAsOf.accounts.filter((a) => a.account_type === 'ASSET');
  const liabilities = tbAsOf.accounts.filter((a) => a.account_type === 'LIABILITY');
  const equity = tbAsOf.accounts.filter((a) => a.account_type === 'EQUITY');
  const netIncomeAsOf = roundMoney(
    revenuesAsOf.reduce((s, a) => s + (a.total_credit - a.total_debit), 0) -
      expensesAsOf.reduce((s, a) => s + (a.total_debit - a.total_credit), 0)
  );

  const totalRevenue = roundMoney(revenues.reduce((s, a) => s + (a.total_credit - a.total_debit), 0));
  const totalExpense = roundMoney(expenses.reduce((s, a) => s + (a.total_debit - a.total_credit), 0));
  const netIncome = roundMoney(totalRevenue - totalExpense);

  const totalAssets = roundMoney(assets.reduce((s, a) => s + (a.total_debit - a.total_credit), 0));
  const totalLiabilities = roundMoney(liabilities.reduce((s, a) => s + (a.total_credit - a.total_debit), 0));
  const totalEquityBase = roundMoney(equity.reduce((s, a) => s + (a.total_credit - a.total_debit), 0));
  // Identity uses the CUMULATIVE net income (as of endDate), not the
  // period one — otherwise a ranged balance sheet never balances.
  const totalEquityWithNet = roundMoney(totalEquityBase + netIncomeAsOf);

  // Cash flow summary from cash_box_transactions — converted to the
  // base currency per box (a USD box's transactions are USD, an EGP
  // box's are EGP; summing the raw figures 1:1 mixes currencies).
  const cfFilters = ['cbt.property_id = ?'];
  const cfParams: (string | number)[] = [propertyId];
  if (startDate) {
    cfFilters.push("date(cbt.created_at) >= ?");
    cfParams.push(startDate);
  }
  if (endDate) {
    cfFilters.push("date(cbt.created_at) <= ?");
    cfParams.push(endDate);
  }
  const baseCurrency = getBaseCurrency(db, propertyId);
  const cfRows = db
    .prepare(
      `SELECT COALESCE(cb.currency, ?) AS currency,
         COALESCE(SUM(CASE WHEN cbt.signed_amount > 0 AND cbt.tx_type != 'TRANSFER_IN' THEN cbt.signed_amount ELSE 0 END), 0) AS cash_inflows,
         COALESCE(SUM(CASE WHEN cbt.signed_amount < 0 AND cbt.tx_type != 'TRANSFER_OUT' THEN ABS(cbt.signed_amount) ELSE 0 END), 0) AS cash_outflows
       FROM cash_box_transactions cbt
       LEFT JOIN cash_boxes cb ON cb.id = cbt.cash_box_id
       WHERE ${cfFilters.join(' AND ')}
       GROUP BY COALESCE(cb.currency, ?)`
    )
    .all(baseCurrency, ...cfParams, baseCurrency) as Array<{ currency: string; cash_inflows: number; cash_outflows: number }>;
  // Cash-flow totals are in the base currency, converted at the latest
  // stored rate per box currency. A currency with NO stored rate is
  // EXCLUDED from the totals (never added 1:1) and listed in
  // fxUnconvertedCurrencies, so the report warns instead of showing a
  // wrong total. Rate 1 applies only to the base currency itself.
  const { total: cashInflows, unconvertedCurrencies: cfUnconverted } = sumInBaseCurrency(
    db,
    propertyId,
    cfRows.map((row) => ({ amount: Number(row.cash_inflows || 0), currency: String(row.currency) }))
  );
  const { total: cashOutflows } = sumInBaseCurrency(
    db,
    propertyId,
    cfRows.map((row) => ({ amount: Number(row.cash_outflows || 0), currency: String(row.currency) }))
  );

  return {
    incomeStatement: {
      revenues,
      expenses,
      totalRevenue,
      totalExpense,
      netIncome
    },
    balanceSheet: {
      assets,
      liabilities,
      equity,
      totalAssets,
      totalLiabilities,
      totalEquityBase,
      netIncome,
      netIncomeCumulative: netIncomeAsOf,
      totalLiabilitiesAndEquity: roundMoney(totalLiabilities + totalEquityWithNet)
    },
    cashFlow: {
      cashInflows: roundMoney(cashInflows),
      cashOutflows: roundMoney(cashOutflows),
      netCashFlow: roundMoney(cashInflows - cashOutflows),
      // Currencies whose cash flows were left OUT of the totals above
      // because no stored FX rate exists for them — show a "no rate"
      // warning in the UI, never a silently wrong total.
      fxUnconvertedCurrencies: cfUnconverted
    }
  };
}
