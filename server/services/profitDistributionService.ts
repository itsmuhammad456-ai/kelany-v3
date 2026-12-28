import { parseStrictDecimal, parseStrictMoney, roundMoney, roundMoneyDecimals, toMinorUnits } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { type AuthUser, writeArabicAuditLog } from '../middleware/auth.ts';
import {
  AccountingError,
  getAccountIdByRole,
  getTrialBalance,
  ensureCurrentFiscalYears,
  nextSequenceNumber,
  postJournalEntry,
  propertyToday,
  reverseJournalEntry
} from './accountingService.ts';
import { applyContainerDelta, getBoxIdByCode, getContainerOrThrow, getPortionBalance } from './cashContainerService.ts';
import { getBaseCurrency } from './fxService.ts';
import { assertBaseCurrencyContainer } from './hrService.ts';
import { emitNotification } from './notificationService.ts';

/**
 * Professional profit distribution (migration 043, البند 21).
 * Design: ~/workspace/profit-distribution/DESIGN.md
 *
 * - Profit distributed = NET INCOME of a CLOSED period, taken from
 *   retained earnings 3102 — never from revenue/expense accounts
 *   directly, never from an open period.
 * - Distribution journal: Dr 3102 / Cr 2305 (one credit line per
 *   partner, partyType='PARTNER'). Distribution moves NO cash.
 * - Withdrawal journal: Dr 2305 / Cr container account + a container
 *   portion move out of CB-MAIN (partner withdrawals are a main-
 *   treasury operation; the container's primary box is NOT used —
 *   the shared cash container's primary is CB-FB).
 * - Both go through the approvals gate (PROFIT_DISTRIBUTION /
 *   PARTNER_WITHDRAWAL, HOTEL_MANAGER, one level, SoD=1); approval
 *   and posting are atomic in the same transaction (payroll pattern).
 * - Two hard caps, checked at creation AND re-checked at execution:
 *   (a) distributed from a period <= its net income;
 *   (b) a partner's withdrawal <= his available payable balance.
 *
 * Net income of a CLOSED period — why the closing journal, not
 * getFinancialStatements: after closeFiscalPeriod runs, the period's
 * revenue/expense accounts net to ZERO inside the period (the closing
 * entry itself debits revenues / credits expenses), so a ranged
 * income statement reads 0 after close. The closing journal's 3102
 * line IS the period's net income — same live ledger, same source as
 * the GL page — and it stays correct if the period is reopened,
 * re-posted and re-closed (a second closing journal adds the delta).
 */
export class ProfitDistributionError extends Error {
  statusCode: number;
  code: string;
  constructor(code: string, message: string, statusCode = 409) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}

function pdError(code: string, message: string, statusCode = 409): ProfitDistributionError {
  return new ProfitDistributionError(code, message, statusCode);
}

export interface PartnerRow {
  id: number;
  property_id: number;
  name_ar: string;
  name_en: string;
  share_percent: number;
  linked_user_id: number | null;
  is_active: number;
  created_by: number;
  created_at: string;
  updated_at: string | null;
}

export interface DistributionRow {
  id: number;
  property_id: number;
  distribution_number: string;
  fiscal_period_id: number;
  period_start: string;
  period_end: string;
  total_profit: number;
  total_distributed: number;
  status: string;
  approval_request_id: number | null;
  journal_entry_id: number | null;
  rejection_reason: string;
  reversal_journal_entry_id: number | null;
  reversal_reason: string;
  created_by: number;
  approved_by: number | null;
  created_at: string;
  approved_at: string | null;
  period_name?: string;
  created_by_name?: string;
  approved_by_name?: string;
  journal_entry_number?: string | null;
}

export interface DistributionLineRow {
  id: number;
  distribution_id: number;
  partner_id: number;
  share_percent: number;
  amount: number;
  notes: string;
  partner_name_ar?: string;
  partner_name_en?: string;
  withdrawn?: number;
  remaining?: number;
}

export interface WithdrawalRow {
  id: number;
  property_id: number;
  withdrawal_number: string;
  partner_id: number;
  amount: number;
  currency: string;
  container_id: number;
  status: string;
  approval_request_id: number | null;
  journal_entry_id: number | null;
  rejection_reason: string;
  reversal_journal_entry_id: number | null;
  reversal_reason: string;
  notes: string;
  created_by: number;
  approved_by: number | null;
  created_at: string;
  approved_at: string | null;
  partner_name_ar?: string;
  partner_name_en?: string;
  container_name_ar?: string;
  journal_entry_number?: string | null;
}

export interface PartnerBalance {
  currency: string;
  /** Σ credit 2305 for the partner (approved distributions). */
  distributed: number;
  /** Σ debit 2305 for the partner (approved withdrawals). */
  withdrawn: number;
  /** Pending withdrawals reserving part of the balance. */
  pendingWithdrawal: number;
  /** What the partner can withdraw now. */
  available: number;
}

// ---------- partners ----------

export async function getPartnerOrThrow(db: Db, propertyId: number, partnerId: number): Promise<PartnerRow> {
  const row = await db.prepare('SELECT * FROM partners WHERE id = ? AND property_id = ?').get(partnerId, propertyId) as
    | PartnerRow
    | undefined;
  if (!row) throw pdError('PARTNER_NOT_FOUND', 'الشريك غير موجود', 404);
  return row;
}


/**
 * Partner share percent, exact to 4 decimals (QA 2026-12-28). The PG
 * column is NUMERIC(19,4): 33.333% thirds and a 0.001% partner are
 * real shares. The old roundMoney(share) silently stored 33.33
 * (thirds then summed to 99.99 and distribution was refused) and
 * 0.00 for 0.001% (DB CHECK share>0 -> 500). Beyond 4 decimals is
 * refused in Arabic, never rounded into a different share.
 */
function parseSharePercent(raw: unknown): number | null {
  const n = parseStrictDecimal(raw, { max: 100 });
  if (n === null) return null;
  if (Math.abs(n * 10000 - Math.round(n * 10000)) > 1e-6) return null;
  return roundMoneyDecimals(n, 4);
}

export async function listPartners(db: Db, propertyId: number): Promise<PartnerRow[]> {
  return await db.prepare('SELECT * FROM partners WHERE property_id = ? ORDER BY id ASC').all(propertyId) as unknown as PartnerRow[];
}

export async function getActivePartners(db: Db, propertyId: number): Promise<PartnerRow[]> {
  return await db.prepare('SELECT * FROM partners WHERE property_id = ? AND is_active = true ORDER BY id ASC').all(propertyId) as unknown as PartnerRow[];
}

export async function getActiveSharesSum(db: Db, propertyId: number): Promise<number> {
  const row = await db.prepare('SELECT COALESCE(SUM(share_percent), 0) AS s FROM partners WHERE property_id = ? AND is_active = true').get(propertyId) as { s: number };
  return roundMoneyDecimals(Number(row.s || 0), 4);
}

export async function createPartner(
  db: Db,
  params: { propertyId: number; user: AuthUser; nameAr: string; nameEn?: string; sharePercent: unknown; linkedUserId?: number | null }
): Promise<PartnerRow> {
  const nameAr = String(params.nameAr || '').trim();
  if (!nameAr) throw pdError('VALIDATION_ERROR', 'اسم الشريك مطلوب', 400);
  const share = parseSharePercent(params.sharePercent);
  if (share === null) throw pdError('VALIDATION_ERROR', 'نسبة الشريك يجب أن تكون رقمًا عاديًا أكبر من صفر وألا تتجاوز 100٪ وبأربع خانات عشرية كحد أقصى (مثال: 33.333)', 400);
  if (params.linkedUserId) {
    const u = await db.prepare('SELECT id FROM users WHERE id = ? AND property_id = ?').get(params.linkedUserId, params.propertyId) as { id: number } | undefined;
    if (!u) throw pdError('USER_NOT_FOUND', 'حساب الدخول المرتبط غير موجود', 404);
  }
  const ins = await db
    .prepare(
      `INSERT INTO partners (property_id, name_ar, name_en, share_percent, linked_user_id, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(params.propertyId, nameAr, String(params.nameEn || '').trim(), share, params.linkedUserId ?? null, params.user.id);
  const partner = await getPartnerOrThrow(db, params.propertyId, Number(ins.lastInsertRowid));
  await db.prepare(
    `INSERT INTO partner_share_history (property_id, partner_id, old_share_percent, new_share_percent, changed_by, reason)
     VALUES (?, ?, NULL, ?, ?, 'إنشاء الشريك')`
  ).run(params.propertyId, partner.id, share, params.user.id);
  await writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'PARTNER_CREATED',
    entityType: 'PARTNER',
    entityId: partner.id,
    entityLabel: nameAr,
    messageAr: `تمت إضافة الشريك ${nameAr} بنسبة ${share}٪`,
    after: { partnerId: partner.id, sharePercent: share }
  });
  return partner;
}

export async function updatePartner(
  db: Db,
  params: {
    propertyId: number;
    user: AuthUser;
    partnerId: number;
    nameAr?: string;
    nameEn?: string;
    sharePercent?: unknown;
    isActive?: number;
    reason?: string;
  }
): Promise<PartnerRow> {
  const partner = await getPartnerOrThrow(db, params.propertyId, params.partnerId);
  const sets: string[] = [];
  const values: unknown[] = [];
  if (params.nameAr !== undefined) {
    const n = String(params.nameAr).trim();
    if (!n) throw pdError('VALIDATION_ERROR', 'اسم الشريك مطلوب', 400);
    sets.push('name_ar = ?');
    values.push(n);
  }
  if (params.nameEn !== undefined) {
    sets.push('name_en = ?');
    values.push(String(params.nameEn).trim());
  }
  if (params.isActive !== undefined) {
    sets.push('is_active = ?');
    values.push(params.isActive ? true : false);
  }
  if (params.sharePercent !== undefined) {
    const share = parseSharePercent(params.sharePercent);
    if (share === null) throw pdError('VALIDATION_ERROR', 'نسبة الشريك يجب أن تكون رقمًا عاديًا أكبر من صفر وألا تتجاوز 100٪ وبأربع خانات عشرية كحد أقصى (مثال: 33.333)', 400);
    if (Math.abs(share - partner.share_percent) > 0.0001) {
      // A share change is history + audit, never a silent edit: a
      // distribution already computed from the old share keeps its
      // snapshot, and the change itself is traceable.
      await db.prepare(
        `INSERT INTO partner_share_history (property_id, partner_id, old_share_percent, new_share_percent, changed_by, reason)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run(params.propertyId, partner.id, partner.share_percent, share, params.user.id, String(params.reason || 'تغيير النسبة'));
      await writeArabicAuditLog(db, {
        propertyId: params.propertyId,
        userId: params.user.id,
        username: params.user.username,
        action: 'PARTNER_SHARE_CHANGED',
        entityType: 'PARTNER',
        entityId: partner.id,
        entityLabel: partner.name_ar,
        messageAr: `تم تغيير نسبة الشريك ${partner.name_ar} من ${partner.share_percent}٪ إلى ${share}٪${params.reason ? ` — ${params.reason}` : ''} — التوزيعات السابقة تحتفظ بنسبها الملتقطة`,
        reason: params.reason || '',
        before: { sharePercent: partner.share_percent },
        after: { sharePercent: share }
      });
    }
    sets.push('share_percent = ?');
    values.push(share);
  }
  if (sets.length > 0) {
    sets.push('updated_at = ?');
    values.push(new Date().toISOString());
    await db.prepare(`UPDATE partners SET ${sets.join(', ')} WHERE id = ? AND property_id = ?`).run(...values, partner.id, params.propertyId);
  }
  return await getPartnerOrThrow(db, params.propertyId, params.partnerId);
}

// ---------- fiscal periods ----------

export interface FiscalPeriodRow {
  id: number;
  period_name: string;
  start_date: string;
  end_date: string;
  status: string;
}

export async function getFiscalPeriodOrThrow(db: Db, propertyId: number, periodId: number): Promise<FiscalPeriodRow> {
  const row = await db.prepare('SELECT * FROM fiscal_periods WHERE id = ? AND property_id = ?').get(periodId, propertyId) as
    | FiscalPeriodRow
    | undefined;
  if (!row) throw pdError('PERIOD_NOT_FOUND', 'الفترة المحاسبية غير موجودة', 404);
  return row;
}

/**
 * Net income of a CLOSED period, from the live ledger: the sum of the
 * closing journal(s)' 3102 lines for this period. See the module
 * header for why getFinancialStatements cannot be used after close.
 */
export async function getClosedPeriodNetIncome(db: Db, propertyId: number, periodId: number): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(jl.credit - jl.debit), 0) AS ni
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.source_module = 'CLOSING' AND je.source_id = ?
         AND coa.code = '3102' AND je.status IN ('POSTED', 'REVERSED')`
    )
    .get(propertyId, String(periodId)) as { ni: number };
  return roundMoney(Number(row.ni || 0));
}

/** Sum of APPROVED distributions already taken from a period. */
export async function getPeriodDistributed(db: Db, propertyId: number, periodId: number): Promise<number> {
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(total_distributed), 0) AS s FROM profit_distributions
       WHERE property_id = ? AND fiscal_period_id = ? AND status = 'APPROVED'`
    )
    .get(propertyId, periodId) as { s: number };
  return roundMoney(Number(row.s || 0));
}

async function getActiveDistributionOnPeriod(db: Db, propertyId: number, periodId: number): Promise<DistributionRow | undefined> {
  return await db
    .prepare(
      `SELECT * FROM profit_distributions
       WHERE property_id = ? AND fiscal_period_id = ? AND status IN ('DRAFT', 'PENDING_APPROVAL')
       ORDER BY id DESC LIMIT 1`
    )
    .get(propertyId, periodId) as DistributionRow | undefined;
}

export async function listPeriodsWithDistribution(db: Db, propertyId: number) {
  // QA 2026-12-27: January of the new year must be listable/closable
  // before its first journal (see ensureFiscalYearPeriods).
  await ensureCurrentFiscalYears(db, propertyId);
  const periods = await db.prepare('SELECT * FROM fiscal_periods WHERE property_id = ? ORDER BY start_date DESC').all(propertyId) as unknown as FiscalPeriodRow[];
  if (periods.length === 0) return [];
  // QA 2026-12-27 (perf): was 3 queries PER period (98 SQL at 32
  // periods — each a Postgres round-trip live). Same three figures,
  // grouped once: closing-journal net income by source_id, approved
  // distributed by period, latest active distribution by period.
  const [niRows, distRows, activeRows] = await Promise.all([
    db.prepare(
      `SELECT je.source_id AS pid, COALESCE(SUM(jl.credit - jl.debit), 0) AS ni
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE je.property_id = ? AND je.source_module = 'CLOSING'
         AND coa.code = '3102' AND je.status IN ('POSTED', 'REVERSED')
       GROUP BY je.source_id`
    ).all(propertyId) as Promise<Array<{ pid: string; ni: number }>>,
    db.prepare(
      `SELECT fiscal_period_id AS pid, COALESCE(SUM(total_distributed), 0) AS s
       FROM profit_distributions
       WHERE property_id = ? AND status = 'APPROVED' GROUP BY fiscal_period_id`
    ).all(propertyId) as Promise<Array<{ pid: number; s: number }>>,
    db.prepare(
      `SELECT id, fiscal_period_id AS pid, distribution_number, status
       FROM profit_distributions
       WHERE property_id = ? AND status IN ('DRAFT', 'PENDING_APPROVAL')
       ORDER BY id DESC`
    ).all(propertyId) as Promise<Array<{ id: number; pid: number; distribution_number: string; status: string }>>
  ]);
  const niBy = new Map(niRows.map((r) => [String(r.pid), roundMoney(Number(r.ni || 0))]));
  const distBy = new Map(distRows.map((r) => [Number(r.pid), roundMoney(Number(r.s || 0))]));
  const activeBy = new Map<number, { id: number; distribution_number: string; status: string }>();
  for (const r of activeRows) if (!activeBy.has(Number(r.pid))) activeBy.set(Number(r.pid), r);
  return periods.map((p) => {
    const netIncome = p.status === 'CLOSED' ? (niBy.get(String(p.id)) ?? 0) : 0;
    const distributed = distBy.get(Number(p.id)) ?? 0;
    const active = activeBy.get(Number(p.id));
    return {
      id: p.id,
      period_name: p.period_name,
      start_date: p.start_date,
      end_date: p.end_date,
      status: p.status,
      netIncome,
      distributed,
      remaining: roundMoney(netIncome - distributed),
      activeDistributionId: active?.id ?? null,
      activeDistributionNumber: active?.distribution_number ?? null,
      activeDistributionStatus: active?.status ?? null
    };
  });
}

// ---------- rounding (§5.4) ----------

/**
 * Split `total` across partners by share: each line is
 * roundMoney(total × share%), and the leftover diff (usually 0 or
 * ±0.01) goes to the LARGEST line — amount ties break to the largest
 * share, then the smallest partner_id — so Σ(lines) == total to the
 * piastre, deterministically.
 */
export function computeDistributionLines(
  total: number,
  partners: Array<{ id: number; share_percent: number }>
): Array<{ partnerId: number; sharePercent: number; amount: number }> {
  const lines = partners.map((p) => ({
    partnerId: p.id,
    sharePercent: roundMoneyDecimals(p.share_percent, 4),
    amount: roundMoney(total * (p.share_percent / 100))
  }));
  const sumMinor = lines.reduce((s, l) => s + toMinorUnits(l.amount), 0);
  const diffMinor = toMinorUnits(total) - sumMinor;
  if (diffMinor !== 0 && lines.length > 0) {
    let target = 0;
    for (let i = 1; i < lines.length; i++) {
      // Largest amount wins; on an amount tie (e.g. a single piastre
      // total where every line rounds to 0) the LARGEST SHARE wins —
      // the piastre must not land on a 10% partner over the 90% one
      // just because his id is smaller (QA 2026-12-28).
      if (
        lines[i].amount > lines[target].amount ||
        (lines[i].amount === lines[target].amount && lines[i].sharePercent > lines[target].sharePercent) ||
        (lines[i].amount === lines[target].amount &&
          lines[i].sharePercent === lines[target].sharePercent &&
          lines[i].partnerId < lines[target].partnerId)
      ) {
        target = i;
      }
    }
    lines[target].amount = roundMoney(lines[target].amount + diffMinor / 100);
  }
  return lines;
}

// ---------- distributions ----------

export interface DistributionPreview {
  period: FiscalPeriodRow;
  netIncome: number;
  distributed: number;
  remaining: number;
  partners: PartnerRow[];
  sharesSum: number;
  lines: Array<{ partnerId: number; partnerNameAr: string; sharePercent: number; amount: number }>;
  total: number;
}

export async function previewDistribution(db: Db, propertyId: number, periodId: number): Promise<DistributionPreview> {
  const period = await getFiscalPeriodOrThrow(db, propertyId, periodId);
  if (period.status !== 'CLOSED') {
    throw pdError('PERIOD_NOT_CLOSED', `الفترة ${period.period_name} ليست مقفلة — أَقفلها أولًا قبل إنشاء توزيع منها`, 409);
  }
  const netIncome = await getClosedPeriodNetIncome(db, propertyId, periodId);
  if (!(netIncome > 0)) {
    throw pdError('NO_DISTRIBUTABLE_PROFIT', `لا ربح قابل للتوزيع في فترة ${period.period_name} (صافي الدخل: ${netIncome})`, 409);
  }
  const partners = await getActivePartners(db, propertyId);
  const sharesSum = roundMoneyDecimals(partners.reduce((s, p) => s + p.share_percent, 0), 4);
  if (Math.abs(sharesSum - 100) > 0.00005) {
    throw pdError('PARTNER_SHARES_NOT_100', `مجموع نسب الشركاء النشطين ${sharesSum}٪ — يجب أن يساوي 100٪ قبل إنشاء التوزيع`, 409);
  }
  const distributed = await getPeriodDistributed(db, propertyId, periodId);
  const remaining = roundMoney(netIncome - distributed);
  if (!(remaining > 0)) {
    throw pdError(
      'PERIOD_ALREADY_DISTRIBUTED',
      `وُزّع ربح فترة ${period.period_name} بالكامل من قبل — المتبقي القابل للتوزيع ${remaining}`,
      409
    );
  }
  const active = await getActiveDistributionOnPeriod(db, propertyId, periodId);
  if (active) {
    throw pdError(
      'PERIOD_ALREADY_DISTRIBUTED',
      `يوجد توزيع نشط على فترة ${period.period_name} (${active.distribution_number} — ${active.status}) — لا يمكن إنشاء توزيع ثانٍ قبل البت فيه`,
      409
    );
  }
  const rawLines = computeDistributionLines(remaining, partners);
  const lines = rawLines.map((l) => {
    const p = partners.find((x) => x.id === l.partnerId)!;
    return { partnerId: l.partnerId, partnerNameAr: p.name_ar, sharePercent: l.sharePercent, amount: l.amount };
  });
  return { period, netIncome, distributed, remaining, partners, sharesSum, lines, total: remaining };
}

export async function createDistribution(db: Db, params: { propertyId: number; user: AuthUser; periodId: number }): Promise<DistributionRow> {
  const preview = await previewDistribution(db, params.propertyId, params.periodId);
  const number = await nextSequenceNumber(db, 'profit_distributions', 'distribution_number', 'PD', params.propertyId);
  const ins = await db
    .prepare(
      `INSERT INTO profit_distributions
         (property_id, distribution_number, fiscal_period_id, period_start, period_end,
          total_profit, total_distributed, status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?)`
    )
    .run(
      params.propertyId,
      number,
      preview.period.id,
      preview.period.start_date,
      preview.period.end_date,
      preview.netIncome,
      preview.total,
      params.user.id
    );
  const distId = Number(ins.lastInsertRowid);
  const insLine = db.prepare(
    `INSERT INTO profit_distribution_lines (distribution_id, partner_id, share_percent, amount) VALUES (?, ?, ?, ?)`
  );
  for (const l of preview.lines) {
    await insLine.run(distId, l.partnerId, l.sharePercent, l.amount);
  }
  await writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'PROFIT_DISTRIBUTION_CREATED',
    entityType: 'PROFIT_DISTRIBUTION',
    entityId: distId,
    entityLabel: number,
    messageAr: `تم إنشاء توزيع أرباح ${number} من فترة ${preview.period.period_name} — الربح ${preview.netIncome}، الموزَّع ${preview.total} على ${preview.lines.length} شركاء — مسودة بانتظار الإرسال للاعتماد`,
    after: { distributionNumber: number, periodId: preview.period.id, totalProfit: preview.netIncome, totalDistributed: preview.total, lines: preview.lines }
  });
  return await getDistributionOrThrow(db, params.propertyId, distId);
}

export async function getDistributionOrThrow(db: Db, propertyId: number, distributionId: number): Promise<DistributionRow> {
  const row = await db
    .prepare(
      `SELECT pd.*, fp.period_name, u1.full_name AS created_by_name, u2.full_name AS approved_by_name,
              je.entry_number AS journal_entry_number
       FROM profit_distributions pd
       JOIN fiscal_periods fp ON fp.id = pd.fiscal_period_id
       LEFT JOIN users u1 ON u1.id = pd.created_by
       LEFT JOIN users u2 ON u2.id = pd.approved_by
       LEFT JOIN journal_entries je ON je.id = pd.journal_entry_id
       WHERE pd.id = ? AND pd.property_id = ?`
    )
    .get(distributionId, propertyId) as DistributionRow | undefined;
  if (!row) throw pdError('DISTRIBUTION_NOT_FOUND', 'التوزيع غير موجود', 404);
  return row;
}

export async function getDistributionLines(db: Db, distributionId: number): Promise<DistributionLineRow[]> {
  const rows = await db
    .prepare(
      `SELECT l.*, p.name_ar AS partner_name_ar, p.name_en AS partner_name_en,
              COALESCE((SELECT SUM(a.amount) FROM partner_withdrawal_allocations a WHERE a.distribution_line_id = l.id), 0) AS withdrawn
       FROM profit_distribution_lines l
       JOIN partners p ON p.id = l.partner_id
       WHERE l.distribution_id = ? ORDER BY l.id ASC`
    )
    .all(distributionId) as unknown as Array<DistributionLineRow & { withdrawn: number }>;
  return rows.map((r) => ({ ...r, withdrawn: roundMoney(r.withdrawn || 0), remaining: roundMoney(r.amount - (r.withdrawn || 0)) }));
}

export async function listDistributions(db: Db, propertyId: number): Promise<DistributionRow[]> {
  return await db
    .prepare(
      `SELECT pd.*, fp.period_name, u1.full_name AS created_by_name, u2.full_name AS approved_by_name,
              je.entry_number AS journal_entry_number
       FROM profit_distributions pd
       JOIN fiscal_periods fp ON fp.id = pd.fiscal_period_id
       LEFT JOIN users u1 ON u1.id = pd.created_by
       LEFT JOIN users u2 ON u2.id = pd.approved_by
       LEFT JOIN journal_entries je ON je.id = pd.journal_entry_id
       WHERE pd.property_id = ? ORDER BY pd.id DESC LIMIT 200`
    )
    .all(propertyId) as unknown as DistributionRow[];
}

export async function getDistributionDetail(db: Db, propertyId: number, distributionId: number) {
  const distribution = await getDistributionOrThrow(db, propertyId, distributionId);
  const lines = await getDistributionLines(db, distributionId);
  return { distribution, lines };
}

/** DRAFT → PENDING_APPROVAL. The route creates the approval request next (guest-credit pattern). */
export async function submitDistribution(db: Db, params: { propertyId: number; user: AuthUser; distributionId: number }): Promise<DistributionRow> {
  const dist = await getDistributionOrThrow(db, params.propertyId, params.distributionId);
  if (dist.status !== 'DRAFT') {
    throw pdError('INVALID_DISTRIBUTION_STATE', `التوزيع ${dist.distribution_number} ليس مسودة (${dist.status}) — لا يمكن إرساله للاعتماد`, 409);
  }
  await db.prepare(`UPDATE profit_distributions SET status = 'PENDING_APPROVAL' WHERE id = ? AND status = 'DRAFT'`).run(dist.id);
  await writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'PROFIT_DISTRIBUTION_SUBMITTED',
    entityType: 'PROFIT_DISTRIBUTION',
    entityId: dist.id,
    entityLabel: dist.distribution_number,
    messageAr: `تم إرسال توزيع الأرباح ${dist.distribution_number} (${dist.total_distributed}) للاعتماد — بانتظار مدير الفندق`,
    after: { distributionNumber: dist.distribution_number, totalDistributed: dist.total_distributed }
  });
  return await getDistributionOrThrow(db, params.propertyId, dist.id);
}

export async function linkDistributionApproval(db: Db, propertyId: number, distributionId: number, approvalRequestId: number): Promise<void> {
  await db.prepare(
    `UPDATE profit_distributions SET approval_request_id = ? WHERE id = ? AND property_id = ?`
  ).run(approvalRequestId, distributionId, propertyId);
}

/** DRAFT only — the one deletable state: no money moved, nothing approved. */
export async function deleteDistribution(db: Db, params: { propertyId: number; user: AuthUser; distributionId: number }): Promise<void> {
  const dist = await getDistributionOrThrow(db, params.propertyId, params.distributionId);
  if (dist.status !== 'DRAFT') {
    throw pdError('INVALID_DISTRIBUTION_STATE', `التوزيع ${dist.distribution_number} في حالة ${dist.status} — الحذف مسموح للمسودة فقط`, 409);
  }
  await db.prepare('DELETE FROM profit_distribution_lines WHERE distribution_id = ?').run(dist.id);
  await db.prepare('DELETE FROM profit_distributions WHERE id = ? AND property_id = ?').run(dist.id, params.propertyId);
  await writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'PROFIT_DISTRIBUTION_DELETED',
    entityType: 'PROFIT_DISTRIBUTION',
    entityId: dist.id,
    entityLabel: dist.distribution_number,
    messageAr: `تم حذف مسودة توزيع الأرباح ${dist.distribution_number} — لم يتحرك مال ولم يُعتمد شيء`,
    after: { distributionNumber: dist.distribution_number }
  });
}

/**
 * Execute an approved distribution (called ONLY from the approval
 * executor, inside the same transaction as the request's APPROVED
 * flip — payroll pattern). Re-validates everything fresh: the period
 * is still CLOSED, its net income is unchanged since creation, the
 * period cap and the retained-earnings balance still hold, and the
 * lines still sum to the total — then posts Dr 3102 / Cr 2305.
 */
export async function executeProfitDistributionApproval(
  db: Db,
  params: { propertyId: number; distributionId: number; approver: AuthUser; requestedBy: number }
): Promise<{ distributionId: number; distributionNumber: string; journalEntryId: number; journalNumber: string; totalDistributed: number }> {
  const { propertyId, approver } = params;
  const dist = await getDistributionOrThrow(db, propertyId, params.distributionId);
  if (dist.status !== 'PENDING_APPROVAL') {
    throw pdError('INVALID_DISTRIBUTION_STATE', `التوزيع ${dist.distribution_number} ليس في حالة انتظار الاعتماد (${dist.status})`, 409);
  }
  const period = await getFiscalPeriodOrThrow(db, propertyId, dist.fiscal_period_id);
  if (period.status !== 'CLOSED') {
    throw pdError('PERIOD_NOT_CLOSED', `الفترة ${period.period_name} لم تعد مقفلة — أُعيد فتحها بعد إنشاء التوزيع، أعد إنشاء التوزيع`, 409);
  }
  // Recompute the base from the ledger: if the period was reopened,
  // re-posted and re-closed, the closing journal(s) changed.
  const netIncomeNow = await getClosedPeriodNetIncome(db, propertyId, period.id);
  if (toMinorUnits(netIncomeNow) !== toMinorUnits(dist.total_profit)) {
    throw pdError(
      'DISTRIBUTION_BASE_CHANGED',
      `تغيّر ربح الفترة ${period.period_name} (من ${dist.total_profit} إلى ${netIncomeNow}) — أعد إنشاء التوزيع`,
      409
    );
  }
  const distributedSoFar = await getPeriodDistributed(db, propertyId, period.id);
  if (toMinorUnits(roundMoney(distributedSoFar + dist.total_distributed)) > toMinorUnits(netIncomeNow)) {
    throw pdError(
      'PERIOD_ALREADY_DISTRIBUTED',
      `موزَّع الفترة ${period.period_name} الحالي ${distributedSoFar} + هذا التوزيع ${dist.total_distributed} يتجاوز ربحها ${netIncomeNow}`,
      409
    );
  }
  const lines = await getDistributionLines(db, dist.id);
  const linesSum = roundMoney(lines.reduce((s, l) => s + l.amount, 0));
  if (toMinorUnits(linesSum) !== toMinorUnits(dist.total_distributed)) {
    throw pdError('UNBALANCED_DISTRIBUTION', `التوزيع ${dist.distribution_number} غير متوازن — مجموع السطور ${linesSum} ≠ الإجمالي ${dist.total_distributed}`, 409);
  }
  // Retained earnings must actually hold the profit being allocated.
  const reId = await getAccountIdByRole(db, propertyId, 'RETAINED_EARNINGS');
  const reRow = await db
    .prepare(
      `SELECT COALESCE(SUM(jl.credit - jl.debit), 0) AS bal
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id
       WHERE jl.account_id = ? AND je.status IN ('POSTED', 'REVERSED')`
    )
    .get(reId) as { bal: number };
  if (roundMoney(reRow.bal || 0) < dist.total_distributed) {
    throw pdError(
      'INSUFFICIENT_RETAINED_EARNINGS',
      `رصيد الأرباح المحتجزة ${roundMoney(reRow.bal || 0)} أقل من التوزيع ${dist.total_distributed}`,
      409
    );
  }
  const payableId = await getAccountIdByRole(db, propertyId, 'PARTNER_PAYABLE');
  const today = await propertyToday(db, propertyId);
  const je = await postJournalEntry(db, {
    propertyId,
    entryDate: today,
    sourceModule: 'PROFIT_DISTRIBUTION',
    sourceId: dist.id,
    referenceNumber: dist.distribution_number,
    description: `توزيع أرباح فترة ${period.period_name} — ${dist.distribution_number}`,
    createdBy: dist.created_by,
    approvedBy: approver.id,
    lines: [
      { accountId: reId, debit: dist.total_distributed, credit: 0, description: `توزيع أرباح فترة ${period.period_name} — ${dist.distribution_number}` },
      ...lines.map((l) => ({
        accountId: payableId,
        debit: 0,
        credit: l.amount,
        description: `نصيب ${l.partner_name_ar || ''} ${l.share_percent}٪ — ${dist.distribution_number}`,
        partyType: 'PARTNER',
        partyId: l.partner_id
      }))
    ]
  });
  const upd = await db
    .prepare(
      `UPDATE profit_distributions
       SET status = 'APPROVED', journal_entry_id = ?, approved_by = ?, approved_at = ?
       WHERE id = ? AND status = 'PENDING_APPROVAL'`
    )
    .run(je.id, approver.id, new Date().toISOString(), dist.id);
  if (upd.changes !== 1) throw pdError('CONCURRENT_APPROVAL', 'تغيّرت حالة التوزيع أثناء الاعتماد', 409);
  await writeArabicAuditLog(db, {
    propertyId,
    userId: approver.id,
    username: approver.username,
    action: 'PROFIT_DISTRIBUTION_APPROVED',
    entityType: 'PROFIT_DISTRIBUTION',
    entityId: dist.id,
    entityLabel: dist.distribution_number,
    messageAr: `تم اعتماد توزيع الأرباح ${dist.distribution_number} من فترة ${period.period_name} — ${dist.total_distributed} (مدين 3102 / دائن 2305) — قيد ${je.entryNumber}`,
    after: { distributionNumber: dist.distribution_number, totalDistributed: dist.total_distributed, journalEntryId: je.id, journalNumber: je.entryNumber }
  });
  await emitNotification(db, {
    propertyId,
    type: 'PROFIT_DISTRIBUTION_DECIDED',
    severity: 'success',
    audience: { userId: params.requestedBy },
    titleAr: `تم اعتماد توزيع الأرباح (${dist.distribution_number})`,
    titleEn: `Profit Distribution Approved (${dist.distribution_number})`,
    bodyAr: `تم ترحيل قيد التوزيع ${je.entryNumber} — ${dist.total_distributed}`,
    bodyEn: `Distribution journal ${je.entryNumber} posted — ${dist.total_distributed}`,
    linkRoute: '/profit_distribution',
    entityType: 'PROFIT_DISTRIBUTION',
    entityId: dist.id,
    data: { distributionId: dist.id, distributionNumber: dist.distribution_number, amount: dist.total_distributed },
    dedupKey: `PROFIT_DISTRIBUTION_DECIDED:${dist.distribution_number}`
  });
  return { distributionId: dist.id, distributionNumber: dist.distribution_number, journalEntryId: je.id, journalNumber: je.entryNumber, totalDistributed: dist.total_distributed };
}

/** Rejection side effect (from handleRejectionSideEffects): no journal exists — the row just stays REJECTED. */
export async function rejectDistribution(db: Db, propertyId: number, distributionId: number, reason: string, userId: number): Promise<void> {
  await db.prepare(
    `UPDATE profit_distributions
     SET status = 'REJECTED', rejection_reason = ?, approved_by = ?, approved_at = ?
     WHERE id = ? AND property_id = ? AND status = 'PENDING_APPROVAL'`
  ).run(reason, userId, new Date().toISOString(), distributionId, propertyId);
}

/**
 * Reverse an APPROVED distribution (manager only, via the Approvals
 * Center reversal path). Only when NOTHING was withdrawn from any of
 * its lines — a full reversal after a partial withdrawal would leave
 * the partner with a negative payable balance. Correction then is a
 * new distribution for the difference.
 */
export async function reverseProfitDistribution(
  db: Db,
  params: { propertyId: number; distributionId: number; user: AuthUser; reason: string }
): Promise<{ reversalJournalEntryId: number; reversalJournalNumber: string }> {
  const dist = await getDistributionOrThrow(db, params.propertyId, params.distributionId);
  if (dist.status !== 'APPROVED') {
    throw pdError('INVALID_DISTRIBUTION_STATE', `التوزيع ${dist.distribution_number} ليس معتمدًا (${dist.status}) — لا يمكن عكسه`, 409);
  }
  if (!dist.journal_entry_id) {
    throw pdError('NO_JOURNAL', `التوزيع المعتمد ${dist.distribution_number} بلا قيد محاسبي — لا يمكن عكسه`, 400);
  }
  const lines = await getDistributionLines(db, dist.id);
  const withdrawn = roundMoney(lines.reduce((s, l) => s + (l.withdrawn || 0), 0));
  if (withdrawn > 0) {
    throw pdError(
      'DISTRIBUTION_HAS_WITHDRAWALS',
      `لا يمكن عكس التوزيع ${dist.distribution_number} — سُحب منه ${withdrawn} بالفعل؛ صحّح بتوزيع جديد للفرق`,
      409
    );
  }
  const rev = await reverseJournalEntry(db, params.propertyId, dist.journal_entry_id, params.user.id, params.user.username, params.reason);
  await db.prepare(
    `UPDATE profit_distributions
     SET status = 'REVERSED', reversal_journal_entry_id = ?, reversal_reason = ?
     WHERE id = ? AND status = 'APPROVED'`
  ).run(rev.id, params.reason, dist.id);
  await writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'PROFIT_DISTRIBUTION_REVERSED',
    entityType: 'PROFIT_DISTRIBUTION',
    entityId: dist.id,
    entityLabel: dist.distribution_number,
    messageAr: `تم عكس توزيع الأرباح ${dist.distribution_number} بقيد عكسي ${rev.entryNumber} — عاد المبلغ للأرباح المحتجزة وأُلغي المستحق — السبب: ${params.reason}`,
    reason: params.reason,
    after: { distributionNumber: dist.distribution_number, reversalJournalEntryId: rev.id, reversalJournalNumber: rev.entryNumber }
  });
  return { reversalJournalEntryId: rev.id, reversalJournalNumber: rev.entryNumber };
}

// ---------- partner balances ----------

/**
 * A partner's payable balance, from the LEDGER itself (not from
 * stored totals): distributed = Σ credit 2305 (party PARTNER),
 * withdrawn = Σ debit 2305. Pending withdrawals RESERVE their amount
 * immediately (computed, never stored — rejection releases them).
 */
export async function getPartnerBalance(db: Db, propertyId: number, partnerId: number): Promise<PartnerBalance> {
  const currency = await getBaseCurrency(db, propertyId);
  await getPartnerOrThrow(db, propertyId, partnerId);
  const row = await db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN jl.credit > 0 THEN jl.credit ELSE 0 END), 0) AS distributed,
         COALESCE(SUM(CASE WHEN jl.debit > 0 THEN jl.debit ELSE 0 END), 0) AS withdrawn
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.journal_entry_id
       JOIN chart_of_accounts coa ON coa.id = jl.account_id
       WHERE coa.property_id = ? AND coa.code = '2305'
         AND jl.party_type = 'PARTNER' AND jl.party_id = ?
         AND je.status IN ('POSTED', 'REVERSED')`
    )
    .get(propertyId, partnerId) as { distributed: number; withdrawn: number };
  const pending = await db
    .prepare(
      `SELECT COALESCE(SUM(amount), 0) AS s FROM partner_withdrawals
       WHERE property_id = ? AND partner_id = ? AND status = 'PENDING_APPROVAL'`
    )
    .get(propertyId, partnerId) as { s: number };
  const distributed = roundMoney(Number(row.distributed || 0));
  const withdrawn = roundMoney(Number(row.withdrawn || 0));
  const pendingWithdrawal = roundMoney(Number(pending.s || 0));
  return {
    currency,
    distributed,
    withdrawn,
    pendingWithdrawal,
    available: roundMoney(Math.max(0, distributed - withdrawn - pendingWithdrawal))
  };
}

/** Partner withdrawals are a MAIN-treasury operation: the portion box is always CB-MAIN. */
export async function getMainBoxId(db: Db, propertyId: number): Promise<number> {
  const id = await getBoxIdByCode(db, propertyId, 'CB-MAIN');
  if (!id) throw pdError('CASH_BOX_NOT_FOUND', 'خزينة CB-MAIN غير موجودة', 404);
  return id;
}

export async function getContainerPortionInMainBox(db: Db, propertyId: number, containerId: number): Promise<number> {
  return await getPortionBalance(db, propertyId, containerId, await getMainBoxId(db, propertyId));
}

// ---------- withdrawals ----------

export async function getWithdrawalOrThrow(db: Db, propertyId: number, withdrawalId: number): Promise<WithdrawalRow> {
  const row = await db
    .prepare(
      `SELECT w.*, p.name_ar AS partner_name_ar, p.name_en AS partner_name_en,
              c.name_ar AS container_name_ar, je.entry_number AS journal_entry_number
       FROM partner_withdrawals w
       JOIN partners p ON p.id = w.partner_id
       JOIN cash_containers c ON c.id = w.container_id
       LEFT JOIN journal_entries je ON je.id = w.journal_entry_id
       WHERE w.id = ? AND w.property_id = ?`
    )
    .get(withdrawalId, propertyId) as WithdrawalRow | undefined;
  if (!row) throw pdError('WITHDRAWAL_NOT_FOUND', 'السحب غير موجود', 404);
  return row;
}

export async function listWithdrawals(db: Db, propertyId: number, partnerId?: number): Promise<WithdrawalRow[]> {
  const where = partnerId ? 'w.property_id = ? AND w.partner_id = ?' : 'w.property_id = ?';
  const params = partnerId ? [propertyId, partnerId] : [propertyId];
  return await db
    .prepare(
      `SELECT w.*, p.name_ar AS partner_name_ar, p.name_en AS partner_name_en,
              c.name_ar AS container_name_ar, je.entry_number AS journal_entry_number
       FROM partner_withdrawals w
       JOIN partners p ON p.id = w.partner_id
       JOIN cash_containers c ON c.id = w.container_id
       LEFT JOIN journal_entries je ON je.id = w.journal_entry_id
       WHERE ${where} ORDER BY w.id DESC LIMIT 200`
    )
    .all(...params) as unknown as WithdrawalRow[];
}

export async function createPartnerWithdrawal(
  db: Db,
  params: { propertyId: number; user: AuthUser; partnerId: number; amount: unknown; containerId: number; notes?: string }
): Promise<WithdrawalRow> {
  const partner = await getPartnerOrThrow(db, params.propertyId, params.partnerId);
  const amount = parseStrictMoney(params.amount);
  if (amount === null) throw pdError('INVALID_AMOUNT', 'مبلغ السحب يجب أن يكون رقمًا عاديًا أكبر من صفر وبالقرش بالضبط', 400);
  const container = await getContainerOrThrow(db, params.propertyId, params.containerId);
  // Base currency only (advance / guest-credit pattern): a withdrawal
  // in another currency would need a stored FX rate + a gain/loss
  // line — out of scope by design.
  await assertBaseCurrencyContainer(db, params.propertyId, container);
  const bal = await getPartnerBalance(db, params.propertyId, partner.id);
  if (amount > bal.available + 0.005) {
    throw pdError(
      'INSUFFICIENT_PARTNER_BALANCE',
      `رصيد الشريك ${partner.name_ar} المستحق المتاح ${bal.available} ${bal.currency} — والمبلغ المطلوب ${amount} ${bal.currency}`,
      409
    );
  }
  const mainBoxId = await getMainBoxId(db, params.propertyId);
  const box = await db.prepare('SELECT name_ar FROM cash_boxes WHERE id = ? AND property_id = ?').get(mainBoxId, params.propertyId) as
    | { name_ar: string }
    | undefined;
  const portion = await getPortionBalance(db, params.propertyId, container.id, mainBoxId);
  if (portion < amount) {
    throw pdError(
      'INSUFFICIENT_CASH',
      `الحصة المتاحة من حاوية ${container.name_ar} في خزنة ${box?.name_ar || 'CB-MAIN'} هي ${portion} ${container.currency} والمبلغ المطلوب ${amount} ${container.currency}`,
      409
    );
  }
  const currency = await getBaseCurrency(db, params.propertyId);
  const number = await nextSequenceNumber(db, 'partner_withdrawals', 'withdrawal_number', 'PW', params.propertyId);
  const ins = await db
    .prepare(
      `INSERT INTO partner_withdrawals
         (property_id, withdrawal_number, partner_id, amount, currency, container_id, status, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, ?)`
    )
    .run(params.propertyId, number, partner.id, amount, currency, container.id, String(params.notes || ''), params.user.id);
  const withdrawal = await getWithdrawalOrThrow(db, params.propertyId, Number(ins.lastInsertRowid));
  await writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'PARTNER_WITHDRAWAL_RECORDED',
    entityType: 'PARTNER_WITHDRAWAL',
    entityId: withdrawal.id,
    entityLabel: number,
    messageAr: `تم تسجيل طلب سحب أرباح ${number} للشريك ${partner.name_ar} بقيمة ${amount} ${currency} نقدًا من حاوية ${container.name_ar} (خزنة ${box?.name_ar || 'CB-MAIN'}) — بانتظار اعتماد المدير، الرصيد المتاح بعد الحجز ${roundMoney(bal.available - amount)} ${currency}`,
    after: { withdrawalNumber: number, partnerId: partner.id, amount, containerId: container.id, availableAfter: roundMoney(bal.available - amount), pendingApproval: true }
  });
  return withdrawal;
}

export async function linkWithdrawalApproval(db: Db, propertyId: number, withdrawalId: number, approvalRequestId: number): Promise<void> {
  await db.prepare(`UPDATE partner_withdrawals SET approval_request_id = ? WHERE id = ? AND property_id = ?`).run(
    approvalRequestId,
    withdrawalId,
    propertyId
  );
}

/**
 * Execute an approved withdrawal (called ONLY from the approval
 * executor). Re-checks the partner balance EXCLUDING this very
 * withdrawal (the double-approval backstop — a second pending
 * withdrawal may have been approved first) and the CB-MAIN portion,
 * then posts Dr 2305 / Cr container + the portion move + FIFO
 * allocations onto the partner's distribution lines.
 */
export async function executePartnerWithdrawalApproval(
  db: Db,
  params: { propertyId: number; withdrawalId: number; approver: AuthUser; requestedBy: number }
): Promise<{ withdrawalId: number; withdrawalNumber: string; journalEntryId: number; journalNumber: string; amount: number }> {
  const { propertyId, approver } = params;
  const w = await getWithdrawalOrThrow(db, propertyId, params.withdrawalId);
  if (w.status !== 'PENDING_APPROVAL') {
    throw pdError('INVALID_WITHDRAWAL_STATE', `السحب ${w.withdrawal_number} ليس في حالة انتظار الاعتماد (${w.status})`, 409);
  }
  const partner = await getPartnerOrThrow(db, propertyId, w.partner_id);
  const bal = await getPartnerBalance(db, propertyId, partner.id);
  // This withdrawal is still pending, so `available` already excludes
  // it — availability here means balance minus OTHER reservations.
  const availableExclSelf = roundMoney(bal.available + w.amount);
  if (w.amount > availableExclSelf + 0.005) {
    throw pdError(
      'INSUFFICIENT_PARTNER_BALANCE',
      `رصيد الشريك ${partner.name_ar} المستحق المتاح ${availableExclSelf} ${bal.currency} لا يكفي لسحب ${w.amount} ${bal.currency} — صُرف جزء منه في عملية أخرى`,
      409
    );
  }
  const container = await getContainerOrThrow(db, propertyId, w.container_id);
  const mainBoxId = await getMainBoxId(db, propertyId);
  const box = await db.prepare('SELECT name_ar FROM cash_boxes WHERE id = ? AND property_id = ?').get(mainBoxId, propertyId) as
    | { name_ar: string }
    | undefined;
  const portion = await getPortionBalance(db, propertyId, container.id, mainBoxId);
  if (portion < w.amount) {
    throw pdError(
      'INSUFFICIENT_CASH',
      `الحصة المتاحة من حاوية ${container.name_ar} في خزنة ${box?.name_ar || 'CB-MAIN'} هي ${portion} ${container.currency} والمبلغ المطلوب ${w.amount} ${container.currency}`,
      409
    );
  }
  const payableId = await getAccountIdByRole(db, propertyId, 'PARTNER_PAYABLE');
  const je = await postJournalEntry(db, {
    propertyId,
    entryDate: await propertyToday(db, propertyId),
    sourceModule: 'PARTNER_WITHDRAWAL',
    sourceId: w.id,
    referenceNumber: w.withdrawal_number,
    description: `سحب أرباح — ${partner.name_ar} — ${w.withdrawal_number}`,
    createdBy: w.created_by,
    approvedBy: approver.id,
    lines: [
      { accountId: payableId, debit: w.amount, credit: 0, description: `سحب أرباح — ${partner.name_ar} — ${w.withdrawal_number}`, partyType: 'PARTNER', partyId: partner.id },
      { accountId: container.account_id, debit: 0, credit: w.amount, description: `سحب نقدي من حاوية ${container.name_ar}`, partyType: 'PARTNER', partyId: partner.id }
    ]
  });
  await applyContainerDelta(db, propertyId, container, -w.amount, {
    txType: 'WITHDRAWAL',
    boxTxType: 'PAYMENT',
    description: `سحب أرباح ${w.withdrawal_number} — ${partner.name_ar}`,
    journalEntryId: je.id,
    boxId: mainBoxId,
    referenceType: 'PARTNER_WITHDRAWAL',
    referenceId: String(w.id),
    userId: approver.id
  });
  // FIFO allocation onto the partner's APPROVED distribution lines
  // (oldest first), so the per-distribution withdrawn/remaining
  // report stays exact even with many partial withdrawals.
  const openLines = await db
    .prepare(
      `SELECT l.id, l.amount,
              COALESCE((SELECT SUM(a.amount) FROM partner_withdrawal_allocations a WHERE a.distribution_line_id = l.id), 0) AS allocated
       FROM profit_distribution_lines l
       JOIN profit_distributions d ON d.id = l.distribution_id
       WHERE d.property_id = ? AND d.status = 'APPROVED' AND l.partner_id = ?
       ORDER BY d.id ASC, l.id ASC`
    )
    .all(propertyId, partner.id) as Array<{ id: number; amount: number; allocated: number }>;
  let left = w.amount;
  const insAlloc = db.prepare(
    `INSERT INTO partner_withdrawal_allocations (withdrawal_id, distribution_line_id, amount) VALUES (?, ?, ?)`
  );
  for (const line of openLines) {
    if (left <= 0) break;
    const remaining = roundMoney(line.amount - (line.allocated || 0));
    if (remaining <= 0) continue;
    const take = Math.min(remaining, left);
    await insAlloc.run(w.id, line.id, take);
    left = roundMoney(left - take);
  }
  if (left > 0.005) {
    // Cannot happen when the ledger balance check above passed (the
    // allocations cover exactly the approved distributions), but a
    // silent shortfall would corrupt the report — refuse loudly.
    throw new AccountingError('ALLOCATION_SHORTFALL', `تعذّر تخصيص ${left} من سحب ${w.withdrawal_number} على توزيعات الشريك`, 500);
  }
  const upd = await db
    .prepare(
      `UPDATE partner_withdrawals
       SET status = 'APPROVED', journal_entry_id = ?, approved_by = ?, approved_at = ?
       WHERE id = ? AND status = 'PENDING_APPROVAL'`
    )
    .run(je.id, approver.id, new Date().toISOString(), w.id);
  if (upd.changes !== 1) throw pdError('CONCURRENT_APPROVAL', 'تغيّرت حالة السحب أثناء الاعتماد', 409);
  await writeArabicAuditLog(db, {
    propertyId,
    userId: approver.id,
    username: approver.username,
    action: 'PARTNER_WITHDRAWAL_APPROVED',
    entityType: 'PARTNER_WITHDRAWAL',
    entityId: w.id,
    entityLabel: w.withdrawal_number,
    messageAr: `تم اعتماد سحب أرباح ${w.withdrawal_number} للشريك ${partner.name_ar} بقيمة ${w.amount} ${w.currency} نقدًا من حاوية ${container.name_ar} — قيد ${je.entryNumber}`,
    after: { withdrawalNumber: w.withdrawal_number, partnerId: partner.id, amount: w.amount, journalEntryId: je.id, journalNumber: je.entryNumber }
  });
  await emitNotification(db, {
    propertyId,
    type: 'PARTNER_WITHDRAWAL_DECIDED',
    severity: 'success',
    audience: { userId: params.requestedBy },
    titleAr: `تم اعتماد سحب الأرباح (${w.withdrawal_number})`,
    titleEn: `Partner Withdrawal Approved (${w.withdrawal_number})`,
    bodyAr: `تم صرف ${w.amount} ${w.currency} للشريك ${partner.name_ar} — قيد ${je.entryNumber}`,
    bodyEn: `${w.amount} ${w.currency} paid to ${partner.name_ar} — journal ${je.entryNumber}`,
    linkRoute: '/profit_distribution',
    entityType: 'PARTNER_WITHDRAWAL',
    entityId: w.id,
    data: { withdrawalId: w.id, withdrawalNumber: w.withdrawal_number, amount: w.amount },
    dedupKey: `PARTNER_WITHDRAWAL_DECIDED:${w.withdrawal_number}`
  });
  return { withdrawalId: w.id, withdrawalNumber: w.withdrawal_number, journalEntryId: je.id, journalNumber: je.entryNumber, amount: w.amount };
}

/** Rejection side effect: the reservation releases automatically (computed balance). */
export async function rejectWithdrawal(db: Db, propertyId: number, withdrawalId: number, reason: string, userId: number): Promise<void> {
  await db.prepare(
    `UPDATE partner_withdrawals
     SET status = 'REJECTED', rejection_reason = ?, approved_by = ?, approved_at = ?
     WHERE id = ? AND property_id = ? AND status = 'PENDING_APPROVAL'`
  ).run(reason, userId, new Date().toISOString(), withdrawalId, propertyId);
}

/**
 * Reverse an APPROVED withdrawal (manager only, via the Approvals
 * Center reversal path): mirror journal, cash back into the CB-MAIN
 * portion, allocations removed, withdrawal REVERSED.
 */
export async function reversePartnerWithdrawal(
  db: Db,
  params: { propertyId: number; withdrawalId: number; user: AuthUser; reason: string }
): Promise<{ reversalJournalEntryId: number; reversalJournalNumber: string }> {
  const w = await getWithdrawalOrThrow(db, params.propertyId, params.withdrawalId);
  if (w.status !== 'APPROVED') {
    throw pdError('INVALID_WITHDRAWAL_STATE', `السحب ${w.withdrawal_number} ليس معتمدًا (${w.status}) — لا يمكن عكسه`, 409);
  }
  if (!w.journal_entry_id) {
    throw pdError('NO_JOURNAL', `السحب المعتمد ${w.withdrawal_number} بلا قيد محاسبي — لا يمكن عكسه`, 400);
  }
  const rev = await reverseJournalEntry(db, params.propertyId, w.journal_entry_id, params.user.id, params.user.username, params.reason);
  const container = await getContainerOrThrow(db, params.propertyId, w.container_id);
  const mainBoxId = await getMainBoxId(db, params.propertyId);
  await applyContainerDelta(db, params.propertyId, container, roundMoney(w.amount), {
    txType: 'DEPOSIT',
    boxTxType: 'RECEIPT',
    description: `عكس سحب أرباح ${w.withdrawal_number}`,
    journalEntryId: rev.id,
    boxId: mainBoxId,
    referenceType: 'PARTNER_WITHDRAWAL',
    referenceId: String(w.id),
    userId: params.user.id
  });
  await db.prepare('DELETE FROM partner_withdrawal_allocations WHERE withdrawal_id = ?').run(w.id);
  await db.prepare(
    `UPDATE partner_withdrawals
     SET status = 'REVERSED', reversal_journal_entry_id = ?, reversal_reason = ?
     WHERE id = ? AND status = 'APPROVED'`
  ).run(rev.id, params.reason, w.id);
  const partner = await getPartnerOrThrow(db, params.propertyId, w.partner_id);
  await writeArabicAuditLog(db, {
    propertyId: params.propertyId,
    userId: params.user.id,
    username: params.user.username,
    action: 'PARTNER_WITHDRAWAL_REVERSED',
    entityType: 'PARTNER_WITHDRAWAL',
    entityId: w.id,
    entityLabel: w.withdrawal_number,
    messageAr: `تم عكس سحب الأرباح ${w.withdrawal_number} للشريك ${partner.name_ar} بقيد عكسي ${rev.entryNumber} — عاد النقد للحاوية وعاد المستحق — السبب: ${params.reason}`,
    reason: params.reason,
    after: { withdrawalNumber: w.withdrawal_number, reversalJournalEntryId: rev.id, reversalJournalNumber: rev.entryNumber }
  });
  return { reversalJournalEntryId: rev.id, reversalJournalNumber: rev.entryNumber };
}

// ---------- report (§8) ----------

export async function getDistributionReport(db: Db, propertyId: number, distributionId: number) {
  const { distribution, lines } = await getDistributionDetail(db, propertyId, distributionId);
  const tb = await getTrialBalance(db, propertyId);
  const payable2305 = tb.accounts.find((a) => a.code === '2305');
  const retained3102 = tb.accounts.find((a) => a.code === '3102');
  // Per-partner ledger totals (the ONLY source for the report's
  // distributed / withdrawn / remaining columns).
  const partners = await listPartners(db, propertyId);
  const partnerRows = await Promise.all(partners.map(async (p) => {
    const bal = await getPartnerBalance(db, propertyId, p.id);
    const lineForThis = lines.find((l) => l.partner_id === p.id);
    return {
      partnerId: p.id,
      nameAr: p.name_ar,
      nameEn: p.name_en,
      sharePercent: lineForThis?.share_percent ?? p.share_percent,
      amount: lineForThis?.amount ?? 0,
      withdrawnFromThis: lineForThis?.withdrawn ?? 0,
      remainingFromThis: lineForThis?.remaining ?? 0,
      distributedTotal: bal.distributed,
      withdrawnTotal: bal.withdrawn,
      remainingTotal: roundMoney(bal.distributed - bal.withdrawn)
    };
  }));
  const remainingSum = roundMoney(partnerRows.reduce((s, r) => s + r.remainingTotal, 0));
  const payableBalance = roundMoney(Math.abs(payable2305?.net_balance || 0));
  const checks = {
    payable2305EqualsRemainingSum: toMinorUnits(payableBalance) === toMinorUnits(remainingSum),
    payable2305: payableBalance,
    remainingSum,
    distributedEqualsJournalCredits: true,
    retained3102Credit: roundMoney(Math.abs(retained3102?.net_balance || 0))
  };
  // Check 2: Σ approved distributions == Σ credit 2305 from
  // distribution journals. Only POSTED journals count: a reversed
  // distribution's original entry is REVERSED (excluded) and its
  // reversal entry is POSTED but carries a DEBIT on 2305, so it adds
  // no credit — the two sides stay equal after a reversal.
  const approvedSum = roundMoney(
    (await db.prepare(`SELECT COALESCE(SUM(total_distributed), 0) AS s FROM profit_distributions WHERE property_id = ? AND status = 'APPROVED'`).get(propertyId) as { s: number }).s || 0
  );
  const distCredits = roundMoney(
    (await db
      .prepare(
        `SELECT COALESCE(SUM(jl.credit), 0) AS s
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.journal_entry_id
         JOIN chart_of_accounts coa ON coa.id = jl.account_id
         WHERE je.property_id = ? AND je.source_module = 'PROFIT_DISTRIBUTION' AND coa.code = '2305'
           AND je.status = 'POSTED'`
      )
      .get(propertyId) as { s: number }).s || 0
  );
  checks.distributedEqualsJournalCredits = toMinorUnits(approvedSum) === toMinorUnits(distCredits);
  return { distribution, lines, partners: partnerRows, checks, approvedDistributionsTotal: approvedSum, distributionJournalCredits2305: distCredits };
}

export async function getPartnerStatement(db: Db, propertyId: number, partnerId: number) {
  const partner = await getPartnerOrThrow(db, propertyId, partnerId);
  const balance = await getPartnerBalance(db, propertyId, partnerId);
  const distributions = await db
    .prepare(
      `SELECT d.distribution_number, d.period_start, d.period_end, d.status, d.total_profit,
              l.share_percent, l.amount,
              COALESCE((SELECT SUM(a.amount) FROM partner_withdrawal_allocations a WHERE a.distribution_line_id = l.id), 0) AS withdrawn
       FROM profit_distribution_lines l
       JOIN profit_distributions d ON d.id = l.distribution_id
       WHERE d.property_id = ? AND l.partner_id = ? ORDER BY d.id DESC`
    )
    .all(propertyId, partnerId) as Array<{
    distribution_number: string;
    period_start: string;
    period_end: string;
    status: string;
    total_profit: number;
    share_percent: number;
    amount: number;
    withdrawn: number;
  }>;
  const withdrawals = await listWithdrawals(db, propertyId, partnerId);
  return {
    partner,
    balance,
    distributions: distributions.map((d) => ({
      ...d,
      withdrawn: roundMoney(d.withdrawn || 0),
      remaining: roundMoney(d.amount - (d.withdrawn || 0))
    })),
    withdrawals
  };
}

export async function getOverview(db: Db, propertyId: number) {
  const tb = await getTrialBalance(db, propertyId);
  const payable2305 = tb.accounts.find((a) => a.code === '2305');
  const retained3102 = tb.accounts.find((a) => a.code === '3102');
  const partners = await Promise.all((await listPartners(db, propertyId)).map(async (p) => {
    const bal = await getPartnerBalance(db, propertyId, p.id);
    return { ...p, balance: bal };
  }));
  return {
    partners,
    sharesSum: roundMoneyDecimals(partners.filter((p) => Boolean(p.is_active)).reduce((s, p) => s + p.share_percent, 0), 4),
    payable2305: roundMoney(Math.abs(payable2305?.net_balance || 0)),
    retained3102Credit: roundMoney(Math.abs(retained3102?.net_balance || 0)),
    currency: await getBaseCurrency(db, propertyId)
  };
}
