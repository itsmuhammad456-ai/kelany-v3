/**
 * Partner profit shares — AI assistant (wave-3 item 5).
 *
 * READ-ONLY. The assistant never distributes, approves, withdraws or
 * moves money and never changes a share: it reads the same live
 * sources as the Profit Distribution page
 * (`getOverview` / `listDistributions` / `getDistributionDetail` /
 * `getPartnerStatement` / `listWithdrawals` / `getPartnerBalance`
 * from profitDistributionService.ts) and answers how much a
 * partner's share is, how the current distribution stands, and how
 * much a partner withdrew in a period.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `partners` (migration 043): name_ar / share_percent / is_active;
 *   active shares must sum to exactly 100.00 when a distribution is
 *   created. A share change is history + audit, never a silent edit
 *   of a share a distribution was already computed from; every
 *   distribution line carries a SNAPSHOT of the share at creation.
 * - `profit_distributions` (PD-YYYY-NNNN) + `profit_distribution_lines`:
 *   created ONLY from a CLOSED fiscal period; the profit is the
 *   period's NET INCOME from the closing journal's 3102 line — the
 *   live ledger. Approval posts Dr 3102 / Cr 2305 (one credit line
 *   per partner, partyType='PARTNER'). A distribution moves NO cash.
 * - `partner_withdrawals` (PW-YYYY-NNNN) + `partner_withdrawal_allocations`
 *   (FIFO): cash only, base currency only, out of the container's
 *   CB-MAIN portion, capped by the partner's available payable
 *   balance; a pending withdrawal RESERVES its amount at once.
 *   Approval posts Dr 2305 / Cr container + the portion move.
 * - GL 2305 «أرباح مستحقة للشركاء» is the single control account;
 *   a partner's balance comes from the LEDGER itself
 *   (`getPartnerBalance`: distributed = Σ credit 2305 for the
 *   partner, withdrawn = Σ debit 2305, pending = PENDING_APPROVAL
 *   withdrawals, available = distributed − withdrawn − pending).
 * - The page exists (ProfitDistributionPage, route
 *   /profit_distribution, gate `profit_distribution.manage`).
 * - The deeper-money intent `money_profit_distribution` already
 *   answers «توزيعات الأرباح وصلت لفين؟» (latest distribution +
 *   status + 2305 payable). This track does NOT steal it: a
 *   «وصلت لفين» question stays deeper-money; the new status intent
 *   needs a status word («عامل إزاي؟» / «حالته؟» / «أخبار» /
 *   «قائمة») or a period word («الشهر ده» / «الشهر اللي فات»)
 *   with «توزيع» + «أرباح», or a PD-… number.
 *
 * Rules (from the user's standing decisions):
 * - Gate `profit_distribution.manage` (SYSTEM_ADMIN, HOTEL_MANAGER,
 *   ACCOUNTING_MANAGER, ACCOUNTANT hold it). RECEPTIONIST,
 *   FRONT_DESK_MANAGER and housekeeping do NOT (verified from the
 *   seed roles) — they get the standard refusal with NO figures,
 *   exactly as the Profit Distribution page refuses them.
 * - All amounts are the hotel BASE currency by design (distributions
 *   and withdrawals are base-only) — there is no FX conversion here
 *   and never a 1:1 assumption.
 * - Pending money is never counted as confirmed/collected: a pending
 *   distribution has posted NOTHING (no journal yet), and a pending
 *   withdrawal is a reservation only — both are shown on their own
 *   line, never inside the withdrawn total.
 * - No salaries ever: nothing in this service reads a salary column.
 * - «سحب كام في فترة؟» counts money that LEFT in the period:
 *   APPROVED withdrawals by `COALESCE(approved_at, created_at)`
 *   property date. A REVERSED withdrawal is money that came back —
 *   shown on its own line, never inside the withdrawn total.
 *
 * Detection lives here too (detectShareIntent): the assistant's
 * detectIntent calls it from block 0c17, AFTER corporate (0c16) and
 * BEFORE availability (0d) — and the same result is computed early
 * as `shareWord` so the deeper-money profit-distribution branch
 * (0c8), the folio block (0c9) and the natural-search block (0c11)
 * never steal a partner question: «نصيب الشريك الأول كام؟» is a
 * partner question, not a folio explanation, and «دوّر على الشريك
 * الأول» is a partner question, not a guest search.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getBaseCurrency } from './fxService.ts';
import {
  propertyTimezone,
  todayInPropertyTimezone,
  utcTimestampToTimezoneDate
} from './collectionService.ts';
import {
  getDistributionDetail,
  getOverview,
  getPartnerBalance,
  getPartnerStatement,
  listDistributions,
  listPartners,
  listWithdrawals
} from './profitDistributionService.ts';
import { roundMoney } from '../utils/crypto.ts';

/* ------------------------------------------------------------------ */
/* types                                                               */
/* ------------------------------------------------------------------ */

export type SharePeriod = 'today' | 'month' | 'last_month' | 'all';
export type ShareStatusFilter = 'pending' | 'approved' | 'rejected' | 'reversed' | 'all';

export type ShareSection = 'partner' | 'status' | 'withdrawals';

export interface ShareDetected {
  intent: 'share_partner' | 'share_status' | 'share_withdrawals';
  /** Extracted partner name (partner/withdrawals only). */
  query?: string;
  /** Withdrawals: which period the question means. Status: the
   * period the distributions must overlap (when the question names
   * one); 'all' means no period filter. */
  period?: SharePeriod;
  /** Status only: which distribution state the question means. */
  statusFilter?: ShareStatusFilter;
  /** Status only: a PD-YYYY-NNNN number named in the question. */
  distributionNumber?: string;
}

export interface SharePartnerRow {
  id: number;
  nameAr: string;
  nameEn: string;
  sharePercent: number;
  isActive: boolean;
  /** Σ credit 2305 for the partner (approved distributions). */
  distributed: number;
  /** Σ debit 2305 for the partner (approved withdrawals). */
  withdrawn: number;
  /** PENDING_APPROVAL withdrawals — reserved, never counted as withdrawn. */
  pendingWithdrawal: number;
  /** What the partner can withdraw now. */
  available: number;
  /** distributed − withdrawn (the payable still standing). */
  remaining: number;
}

export interface ShareDistributionLineRow {
  partnerId: number;
  partnerNameAr: string;
  sharePercent: number;
  amount: number;
  withdrawn: number;
  remaining: number;
}

export interface ShareDistributionRow {
  id: number;
  distributionNumber: string;
  periodName: string;
  periodStart: string;
  periodEnd: string;
  totalProfit: number;
  totalDistributed: number;
  status: string;
  statusAr: string;
  journalEntryNumber: string | null;
  createdByName: string | null;
  approvedByName: string | null;
  createdAt: string;
  approvedAt: string | null;
  rejectionReason: string;
  lines: ShareDistributionLineRow[];
}

export interface ShareWithdrawalRow {
  id: number;
  withdrawalNumber: string;
  partnerId: number;
  partnerNameAr: string;
  amount: number;
  currency: string;
  containerNameAr: string;
  status: string;
  statusAr: string;
  journalEntryNumber: string | null;
  rejectionReason: string;
  /** Property date the money left (or the request was recorded). */
  date: string;
}

export interface ShareRich {
  kind: 'share';
  section: ShareSection;
  baseCurrency: string;
  partner: SharePartnerRow | null;
  partners: SharePartnerRow[];
  distributions: ShareDistributionRow[];
  withdrawals: ShareWithdrawalRow[];
  /** Payable to partners (2305) from the trial balance — the page's own figure. */
  payable2305: number;
  /** Retained earnings still standing (3102) from the trial balance. */
  retained3102Credit: number;
  sharesSum: number;
  sharesOk: boolean;
  /** Σ remaining across partners — must equal payable2305. */
  remainingSum: number;
  checksOk: boolean;
  withdrawnApprovedTotal: number;
  withdrawnPendingTotal: number;
  withdrawnRejectedTotal: number;
  withdrawnReversedTotal: number;
  periodLabel: string;
  periodStart: string;
  periodEnd: string;
  statusFilter: ShareStatusFilter;
  notFound: string | null;
  candidates: Array<{ id: number; name: string }>;
  knownPartners: Array<{ id: number; name: string }>;
  notes: string[];
}

export interface ShareAnswer {
  answer: string;
  sources: string[];
  refused: boolean;
  rich: ShareRich;
}

/* ------------------------------------------------------------------ */
/* gate                                                                */
/* ------------------------------------------------------------------ */

/** Partner profit shares — same gate as the Profit Distribution
 * page (`profit_distribution.manage`): SYSTEM_ADMIN, HOTEL_MANAGER,
 * ACCOUNTING_MANAGER and ACCOUNTANT hold it. RECEPTIONIST,
 * FRONT_DESK_MANAGER and housekeeping do NOT (verified from the
 * seed roles) — they get the standard refusal with no figures,
 * exactly as the page refuses them. */
export function canSeeShares(user: AuthUser): boolean {
  return user.permissions.includes('profit_distribution.manage');
}

/* ------------------------------------------------------------------ */
/* Arabic normalisation + name extraction (local copy — this service
 * must not import assistantService.ts, which imports this file).    */
/* ------------------------------------------------------------------ */

function normAr(s: string): string {
  return String(s || '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function tokensOf(normalized: string): string[] {
  return normalized.split(/[^a-z0-9\u0600-\u06FF]+/).filter(Boolean);
}

const SHARE_STOP_WORDS = new Set([
  'شريك', 'الشريك', 'شركاء', 'الشركاء', 'شريكه', 'شريكته', 'partner', 'partners',
  'نصيب', 'نصيبه', 'نصيبها', 'نصيبهم', 'حصه', 'حصته', 'حصتها', 'حصص',
  'عليه', 'عليها', 'عليهم', 'ليه', 'ليها', 'ليه', 'كام', 'كم', 'رصيد', 'الرصيد',
  'مستحق', 'المستحق', 'مديون', 'المديون', 'سحب', 'سحبوا', 'سحبنا', 'سحوبات',
  'سحبته', 'سحبها', 'سحبه', 'بيسحب', 'يسحب', 'ساحب', 'سحب', 'السحب',
  'توزيع', 'توزيعات', 'التوزيع', 'التوزيعات', 'ارباح', 'الارباح', 'ربح', 'الربح',
  'عامل', 'ازاي', 'ايه', 'إيه', 'اخبار', 'حال', 'حاله', 'حالة', 'قايمه', 'قائمه',
  'قايمة', 'كل', 'معلقه', 'معتمده', 'مرفوضه', 'معكوسه', 'الشهر', 'شهر', 'ده',
  'دي', 'دا', 'اللي', 'فات', 'الماضي', 'السابق', 'النهارده', 'النهاردة', 'اليوم',
  'في', 'فى', 'عن', 'من', 'الي', 'إلى', 'على', 'بقى', 'بقي', 'لسه', 'هل', 'مين',
  'فين', 'هو', 'هي', 'كان', 'كانت', 'فيه', 'اسمه', 'اسم', 'بتاع', 'بتاعت',
  'ل', 'لل', 'و', 'يا', 'لو', 'سمحت', 'ممكن', 'عايز', 'اعرف', 'قولي', 'قول',
  'دور', 'ابحث', 'بحث', 'لاقي', 'اوجد', 'فتش', 'فاتوره', 'الفاتوره', 'كشف',
  'حساب', 'الحساب', 'دفعت', 'دفع', 'وصلت', 'وصل', 'لفين'
]);

/** Partner name out of the question — the partner word, the share /
 * withdrawal / period words are stripped, the rest is the name
 * («نصيب الشريك الأول كام؟» → «الاول»). A PD-… number is kept
 * whole by the caller. */
export function extractShareQuery(rawQuestion: string): string | undefined {
  const words = tokensOf(normAr(rawQuestion).replace(/[؟?]/g, ' '))
    .filter((t) => t.length > 0)
    .filter((t) => {
      if (SHARE_STOP_WORDS.has(t)) return false;
      const stripped = t.replace(/^[لب]/, '');
      if (stripped !== t && SHARE_STOP_WORDS.has(stripped)) return false;
      if (/^\d+$/.test(t) && t.length < 7) return false;
      return true;
    });
  return words.length > 0 ? words.join(' ') : undefined;
}

/* ------------------------------------------------------------------ */
/* detection                                                           */
/* ------------------------------------------------------------------ */

export function detectShareIntent(q: string, rawQuestion: string): ShareDetected | null {
  // NOTE: «؟» (U+061F) sits inside \u0600-\u06FF — strip it before
  // tokenising, same as detectAuditIntent / detectCorpIntent.
  const tokens = q
    .replace(/[؟?]/g, ' ')
    .split(/[^a-z0-9\u0600-\u06FF]+/)
    .filter(Boolean);
  const hasTok = (...ws: string[]) => ws.some((w) => tokens.includes(w));

  const partnerWord =
    q.includes('شريك') || q.includes('شركاء') || q.includes('partner');
  const distWord = q.includes('توزيع') || q.includes('توزيعات');
  const profitWord =
    q.includes('ربح') || q.includes('ارباح') || q.includes('كسبنا') || q.includes('صافي');
  // A who-approved-it question («مين اعتمد توزيع الأرباح النهاردة؟»)
  // belongs to the audit log, not to shares — and a «وصلت لفين»
  // question belongs to the deeper-money distribution answer. Both
  // are left for their owners (this returns null for them).
  const whoWord = tokens.includes('مين') || tokens.includes('من');
  const approveRejectVerb =
    hasTok('اعتمد', 'اعتمدت', 'اعتمدوا', 'رفض', 'رفضت', 'رفضوا', 'وافق', 'وافقت', 'وافقوا');
  if (whoWord && approveRejectVerb && (distWord || profitWord)) return null;
  if ((q.includes('وصلت') || q.includes('وصل')) && (q.includes('فين') || q.includes('لفين'))) return null;
  // Housekeeping owns «توزيع المهام».
  if (distWord && q.includes('مهام')) return null;
  // A PD-… number names a distribution even with no partner word
  // and no «أرباح» word («توزيع PD-2026-0001 عامل إزاي؟»). The
  // plural «التوزيعات» alone (outside «توزيع المهام», excluded
  // above) also means profit distributions — «إيه التوزيعات
  // المعلقة؟» has no «أرباح» word either.
  const distNumberEarly = rawQuestion.match(/PD-\d{4}-\d{4}/i)?.[0].toUpperCase();
  if (!partnerWord && !(distWord && profitWord) && !distNumberEarly && !q.includes('توزيعات')) return null;

  // Withdrawal — TOKEN-matched: «سحب» as a substring would also
  // match «مسحوبات»-style words, and «سحبنا» (we withdrew) is not
  // the partner withdrawing.
  const withdrawWord = hasTok(
    'سحب', 'سحبوا', 'سحوبات', 'سحبته', 'سحبها', 'سحبه', 'بيسحب', 'يسحب', 'ساحب'
  );
  const shareWord =
    hasTok('نصيب', 'نصيبه', 'نصيبها', 'نصيبهم', 'حصه', 'حصته', 'حصتها', 'حصص') ||
    q.includes('نصيب') || q.includes('حصه');
  const moneyWord =
    hasTok('كام', 'كم') ||
    q.includes('عليه') || q.includes('عليها') || q.includes('مستحق') ||
    q.includes('رصيد') || q.includes('ارصده') || q.includes('ليه') ||
    q.includes('فاتوره') || shareWord;
  const statusWord =
    hasTok('عامل', 'ازاي', 'ايه', 'اخبار', 'حال', 'حاله', 'قايمه', 'كل') ||
    q.includes('عامل') || q.includes('ازاي') || q.includes('اخبار') || q.includes('حال');
  const todayWord = q.includes('النهارده') || q.includes('اليوم');
  const lastMonthWord =
    q.includes('الشهر اللي فات') || q.includes('الشهر الماضي') ||
    q.includes('الشهر الفائت') || q.includes('الشهر اللى فات') || q.includes('الشهر السابق');
  const thisMonthWord = q.includes('الشهر ده') || q.includes('الشهر هذا');
  const periodWord = todayWord || lastMonthWord || thisMonthWord;
  const period: SharePeriod = lastMonthWord
    ? 'last_month'
    : todayWord
      ? 'today'
      : thisMonthWord
        ? 'month'
        : 'all';
  const statusFilter: ShareStatusFilter =
    hasTok('معلقه', 'المعلقه', 'معلق', 'المعلق', 'معلقات', 'المعلقات') ? 'pending'
    : hasTok('معتمده', 'المعتمده', 'معتمد', 'المعتمد') ? 'approved'
    : hasTok('مرفوضه', 'المرفوضه', 'مرفوض', 'المرفوض') ? 'rejected'
    : hasTok('معكوسه', 'المعكوسه', 'معكوس', 'المعكوس') ? 'reversed'
    : 'all';
  const distNumber = distNumberEarly;
  const query = extractShareQuery(rawQuestion);

  // 1. WITHDRAWALS — «الشريك الأول سحب كام الشهر ده؟» / «الشريك
  //    الثاني سحب كام؟» (no period → all time). A withdrawal verb
  //    wins over the balance reading: «سحب كام» asks what left,
  //    not what is due.
  if (withdrawWord && partnerWord) {
    return { intent: 'share_withdrawals', query, period };
  }
  // 2. PARTNER — «نصيب الشريك الأول كام؟» / «الشريك الأول عليه
  //    كام؟» / «إيه رصيد الشريك الأول؟». No name → the handler
  //    asks which partner, with the known list. The plural
  //    «شركاء» without a singular name is a list question (branch
  //    3 owns it): «إيه أرصدة الشركاء؟» must not land here with
  //    the query «ارصده».
  if (partnerWord && !q.includes('شركاء') && (shareWord || moneyWord)) {
    return { intent: 'share_partner', query };
  }
  // 2b. LOOKUP — «دوّر على الشريك الأول»: a search verb naming a
  //    partner is a partner question, not a guest search — the
  //    partner card the assistant can show IS his share (there is
  //    no other partner view in the chat).
  const searchVerb =
    /(?:^|[\s؟?و])(?:ت|ي)?(دور|ابحث|بحث|لاقي|اوجد|فتش)(?:\s+(علي|عن|لي|لل|ضيف|نزيل|عميل|الشريك|شريك|الضيف|النزيل|العميل))/.test(q);
  if (searchVerb && partnerWord) {
    return { intent: 'share_partner', query };
  }
  // 3. STATUS — «توزيع الأرباح الشهر ده عامل إزاي؟» / «إيه
  //    التوزيعات المعلقة؟» / «توزيع PD-2026-0001 عامل إزاي؟» /
  //    «إيه أرصدة الشركاء؟». «آخر توزيع أرباح؟» is deliberately
  //    NOT caught here — it stays the deeper-money
  //    `money_profit_distribution` answer. The plural «التوزيعات»
  //    with a status/period word needs no «أرباح» word.
  if (distNumber) {
    return { intent: 'share_status', distributionNumber: distNumber, statusFilter };
  }
  if (
    (distWord && profitWord && (statusWord || periodWord || statusFilter !== 'all')) ||
    (q.includes('توزيعات') && (statusWord || periodWord || statusFilter !== 'all'))
  ) {
    return { intent: 'share_status', statusFilter, period: periodWord ? period : 'all' };
  }
  if (q.includes('شركاء') && moneyWord) {
    return { intent: 'share_status', statusFilter };
  }
  // A bare «مين الشركاء؟» / «إيه الشركاء؟» lists the partners.
  if (partnerWord && hasTok('ايه', 'مين')) {
    return { intent: 'share_status', statusFilter };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* live data — same sources as the Profit Distribution page            */
/* ------------------------------------------------------------------ */

const STATUS_AR: Record<string, string> = {
  DRAFT: 'مسودة',
  PENDING_APPROVAL: 'بانتظار الاعتماد',
  APPROVED: 'معتمدة ومرحّلة',
  REJECTED: 'مرفوضة',
  REVERSED: 'معكوسة'
};

function statusAr(status: string): string {
  return STATUS_AR[status] || status;
}

function fmt(n: number): string {
  return Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function sourcesFor(db: Db, propertyId: number): Promise<string[]> {
  return [`توزيع الأرباح • ${await todayInPropertyTimezone(db, propertyId)}`];
}

async function baseRich(
  db: Db,
  propertyId: number,
  section: ShareSection
): Promise<ShareRich> {
  return {
    kind: 'share',
    section,
    baseCurrency: await getBaseCurrency(db, propertyId),
    partner: null,
    partners: [],
    distributions: [],
    withdrawals: [],
    payable2305: 0,
    retained3102Credit: 0,
    sharesSum: 0,
    sharesOk: false,
    remainingSum: 0,
    checksOk: false,
    withdrawnApprovedTotal: 0,
    withdrawnPendingTotal: 0,
    withdrawnRejectedTotal: 0,
    withdrawnReversedTotal: 0,
    periodLabel: '',
    periodStart: '',
    periodEnd: '',
    statusFilter: 'all',
    notFound: null,
    candidates: [],
    knownPartners: [],
    notes: []
  };
}

/** All partners (few rows — resolved in JS so a partial name
 * («الأول») matches the stored full name). */
async function listAllPartners(db: Db, propertyId: number) {
  return (await listPartners(db, propertyId)).map((p) => ({
    id: Number(p.id),
    nameAr: String(p.name_ar),
    nameEn: String(p.name_en || ''),
    sharePercent: Number(p.share_percent),
    isActive: Boolean(p.is_active)
  }));
}

/** Resolve the partner the question names: exact name → name
 * contains the whole query → any query token (≥ 2 chars) in the
 * name. Exactly one match wins; several → candidates; none →
 * notFound. No match is ever invented. */
async function resolvePartner(
  db: Db,
  propertyId: number,
  query?: string
): Promise<{
  partner?: { id: number; nameAr: string; nameEn: string; sharePercent: number; isActive: boolean };
  candidates: Array<{ id: number; nameAr: string; nameEn: string; sharePercent: number; isActive: boolean }>;
  notFound: string | null;
  known: Array<{ id: number; nameAr: string; nameEn: string; sharePercent: number; isActive: boolean }>;
}> {
  const known = await listAllPartners(db, propertyId);
  if (!query) return { candidates: [], notFound: null, known };
  const qNorm = normAr(query);
  const exact = known.find((a) => normAr(a.nameAr) === qNorm || (a.nameEn && a.nameEn.toLowerCase() === String(query).toLowerCase()));
  if (exact) return { partner: exact, candidates: [], notFound: null, known };
  const contains = known.filter((a) => normAr(a.nameAr).includes(qNorm));
  if (contains.length === 1) return { partner: contains[0], candidates: [], notFound: null, known };
  if (contains.length > 1) return { candidates: contains, notFound: null, known };
  const qTokens = tokensOf(qNorm).filter((t) => t.length >= 2);
  const tokenHits = known.filter((a) => {
    const nameNorm = normAr(a.nameAr);
    return qTokens.some((t) => nameNorm.includes(t));
  });
  if (tokenHits.length === 1) return { partner: tokenHits[0], candidates: [], notFound: null, known };
  if (tokenHits.length > 1) return { candidates: tokenHits, notFound: null, known };
  return { candidates: [], notFound: query, known };
}

async function partnerRow(
  db: Db,
  propertyId: number,
  p: { id: number; nameAr: string; nameEn: string; sharePercent: number; isActive: boolean }
): Promise<SharePartnerRow> {
  const bal = await getPartnerBalance(db, propertyId, p.id);
  const remaining = roundMoney(bal.distributed - bal.withdrawn);
  return {
    id: p.id,
    nameAr: p.nameAr,
    nameEn: p.nameEn,
    sharePercent: p.sharePercent,
    isActive: p.isActive,
    distributed: bal.distributed,
    withdrawn: bal.withdrawn,
    pendingWithdrawal: bal.pendingWithdrawal,
    available: bal.available,
    remaining
  };
}

/** One distribution with its per-partner lines — the same detail
 * the page shows (lines carry withdrawn/remaining from the FIFO
 * allocations, so the per-distribution report stays exact). */
async function distributionRow(db: Db, propertyId: number, distId: number): Promise<ShareDistributionRow> {
  const { distribution, lines } = await getDistributionDetail(db, propertyId, distId);
  return {
    id: Number(distribution.id),
    distributionNumber: String(distribution.distribution_number),
    periodName: String(distribution.period_name),
    periodStart: String(distribution.period_start),
    periodEnd: String(distribution.period_end),
    totalProfit: roundMoney(Number(distribution.total_profit || 0)),
    totalDistributed: roundMoney(Number(distribution.total_distributed || 0)),
    status: String(distribution.status),
    statusAr: statusAr(String(distribution.status)),
    journalEntryNumber: distribution.journal_entry_number ? String(distribution.journal_entry_number) : null,
    createdByName: distribution.created_by_name ? String(distribution.created_by_name) : null,
    approvedByName: distribution.approved_by_name ? String(distribution.approved_by_name) : null,
    createdAt: String(distribution.created_at),
    approvedAt: distribution.approved_at ? String(distribution.approved_at) : null,
    rejectionReason: String(distribution.rejection_reason || ''),
    lines: lines.map((l) => ({
      partnerId: Number(l.partner_id),
      partnerNameAr: String(l.partner_name_ar || ''),
      sharePercent: roundMoney(Number(l.share_percent || 0)),
      amount: roundMoney(Number(l.amount || 0)),
      withdrawn: roundMoney(Number(l.withdrawn || 0)),
      remaining: roundMoney(Number(l.remaining || 0))
    }))
  };
}

/** First day / last day of a property month, as ISO dates. */
function monthRange(year: number, month0: number): { start: string; end: string } {
  const start = `${year}-${String(month0 + 1).padStart(2, '0')}-01`;
  const lastDay = new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
  const end = `${year}-${String(month0 + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
  return { start, end };
}

async function periodRange(
  period: SharePeriod,
  db: Db,
  propertyId: number
): Promise<{ start: string; end: string; label: string } | null> {
  const today = await todayInPropertyTimezone(db, propertyId);
  const [y, m] = today.split('-').map(Number);
  if (period === 'today') {
    return { start: today, end: today, label: `النهاردة (${today})` };
  }
  if (period === 'last_month') {
    const prev = m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 };
    const r = monthRange(prev.y, prev.m - 1);
    return { start: r.start, end: r.end, label: `الشهر اللي فات (${r.start} إلى ${r.end})` };
  }
  if (period === 'month') {
    const r = monthRange(y, m - 1);
    return { start: r.start, end: r.end, label: `الشهر ده (${r.start} إلى ${r.end})` };
  }
  return null;
}

function periodLabelFor(period: SharePeriod): string {
  return period === 'today' ? 'النهاردة' : period === 'last_month' ? 'الشهر اللي فات' : period === 'month' ? 'الشهر ده' : 'كل الفترات';
}

async function overviewIntoRich(
  db: Db,
  propertyId: number,
  rich: ShareRich
): Promise<void> {
  const ov = await getOverview(db, propertyId);
  rich.payable2305 = roundMoney(Number(ov.payable2305 || 0));
  rich.retained3102Credit = roundMoney(Number(ov.retained3102Credit || 0));
  rich.sharesSum = roundMoney(Number(ov.sharesSum || 0));
  rich.sharesOk = Math.abs(rich.sharesSum - 100) < 0.005;
  rich.partners = await Promise.all(ov.partners.map(async (p) =>
    await partnerRow(db, propertyId, {
      id: Number(p.id),
      nameAr: String(p.name_ar),
      nameEn: String(p.name_en || ''),
      sharePercent: Number(p.share_percent),
      isActive: Boolean(p.is_active)
    })
  ));
  rich.remainingSum = roundMoney(rich.partners.reduce((s, p) => s + p.remaining, 0));
  // The page's own check: 2305 balance == Σ remaining across partners.
  rich.checksOk = Math.abs(rich.payable2305 - rich.remainingSum) < 0.005;
  rich.knownPartners = rich.partners.map((p) => ({ id: p.id, name: p.nameAr }));
}

const READONLY_NOTE =
  'قراءة فقط من صفحة توزيع الأرباح — المساعد ما بيوزّعش ولا بيسحب ولا بيعتمد حاجة؛ التوزيع والسحب بيتمّوا من صفحة توزيع الأرباح ومركز الموافقات.';

function partnerListText(partners: Array<{ name: string }>): string {
  return partners.map((p) => `• ${p.name}`).join('\n');
}

/* ------------------------------------------------------------------ */
/* 1. «نصيب الشريك الأول كام؟» — one partner's share + balance      */
/* ------------------------------------------------------------------ */

export async function getSharePartnerAnswer(
  db: Db,
  user: AuthUser,
  query?: string
): Promise<ShareAnswer> {
  const pid = user.propertyId;
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = await baseRich(db, pid, 'partner');
  await overviewIntoRich(db, pid, common);
  const resolved = await resolvePartner(db, pid, query);
  common.knownPartners = resolved.known.map((a) => ({ id: a.id, name: a.nameAr }));

  if (resolved.known.length === 0) {
    return {
      answer: 'مفيش شركاء مسجلين في النظام — أضف الشركاء ونسبهم (مجموع النشطين = 100٪) من صفحة توزيع الأرباح وبعدين اسألني عن نصيب أي شريك.',
      sources,
      refused: false,
      rich: { ...common, notFound: 'no-partners' }
    };
  }
  if (!query) {
    if (resolved.known.length === 1) {
      return await getSharePartnerAnswer(db, user, resolved.known[0].nameAr);
    }
    return {
      answer: `أنهي شريك؟ الشركاء المسجلون:\n${partnerListText(resolved.known.map((a) => ({ name: a.nameAr })))}\nقولي اسمه — مثال: «نصيب الشريك الأول كام؟».`,
      sources,
      refused: false,
      rich: { ...common, notFound: 'no-name' }
    };
  }
  if (resolved.candidates.length > 1) {
    return {
      answer: `الاسم «${query}» بيشاور على أكتر من شريك — أنهِي واحد؟\n${partnerListText(resolved.candidates.map((a) => ({ name: a.nameAr })))}`,
      sources,
      refused: false,
      rich: { ...common, candidates: resolved.candidates.map((a) => ({ id: a.id, name: a.nameAr })), notFound: query }
    };
  }
  if (!resolved.partner) {
    return {
      answer: `مفيش شريك بالاسم «${query}» في النظام. الشركاء المسجلون:\n${partnerListText(resolved.known.map((a) => ({ name: a.nameAr })))}`,
      sources,
      refused: false,
      rich: { ...common, notFound: query }
    };
  }

  const p = resolved.partner;
  const row = await partnerRow(db, pid, p);
  common.partner = row;
  common.partners = [row];
  const stmt = await getPartnerStatement(db, pid, p.id);
  const distLines = stmt.distributions.map((d) => ({
    distributionNumber: String(d.distribution_number),
    period: `${String(d.period_start)} إلى ${String(d.period_end)}`,
    status: String(d.status),
    statusAr: statusAr(String(d.status)),
    sharePercent: roundMoney(Number(d.share_percent || 0)),
    amount: roundMoney(Number(d.amount || 0)),
    withdrawn: roundMoney(Number(d.withdrawn || 0)),
    remaining: roundMoney(Number(d.remaining || 0))
  }));
  const withdrawals = stmt.withdrawals.map((w) => ({
    id: Number(w.id),
    withdrawalNumber: String(w.withdrawal_number),
    partnerId: Number(w.partner_id),
    partnerNameAr: String(w.partner_name_ar || ''),
    amount: roundMoney(Number(w.amount || 0)),
    currency: String(w.currency || base),
    containerNameAr: String(w.container_name_ar || ''),
    status: String(w.status),
    statusAr: statusAr(String(w.status)),
    journalEntryNumber: w.journal_entry_number ? String(w.journal_entry_number) : null,
    rejectionReason: String(w.rejection_reason || ''),
    date: String(w.approved_at || w.created_at || '')
  }));
  common.withdrawals = withdrawals;
  const notes: string[] = [READONLY_NOTE];
  if (!row.isActive) {
    notes.push('الشريك ده موقوف — الإيقاف بيمنع توزيعات جديدة عليه بس، ومستحقه القائم زي ما هو.');
  }
  common.notes = notes;

  const lines = [
    `${row.nameAr} — نسبته ${row.sharePercent}٪${row.isActive ? '' : ' (موقوف)'}`,
    `• الموزَّع له (إجمالي): ${fmt(row.distributed)} ${base}`,
    `• المسحوب (نقدًا — معتمد ومرحَّل): ${fmt(row.withdrawn)} ${base}`,
    row.pendingWithdrawal > 0
      ? `• سحوبات معلّقة (محجوزة من المتاح — مش محسوبة مسحوبة): ${fmt(row.pendingWithdrawal)} ${base}`
      : null,
    `• المتبقي المستحق له: ${fmt(row.remaining)} ${base}`,
    `• المتاح يسحبه دلوقتي (بعد حجز المعلّق): ${fmt(row.available)} ${base}`,
    distLines.length > 0 ? 'توزيعاته:' : 'لسه ما اتوزّعش عليه حاجة.',
    ...distLines.map(
      (d) =>
        `• ${d.distributionNumber} — فترة ${d.period} (${d.statusAr}) — نصيبه ${fmt(d.amount)} ${base} (${d.sharePercent}٪) — مسحوب منها ${fmt(d.withdrawn)} ${base} — متبقٍّ منها ${fmt(d.remaining)} ${base}`
    ),
    withdrawals.length > 0 ? 'سحوباته:' : null,
    ...withdrawals.map(
      (w) =>
        `• ${w.withdrawalNumber} — ${fmt(w.amount)} ${base} — ${w.statusAr}${w.containerNameAr ? ` — من حاوية ${w.containerNameAr}` : ''}${w.journalEntryNumber ? ` — قيد ${w.journalEntryNumber}` : ''}${w.status === 'REJECTED' && w.rejectionReason ? ` — سبب الرفض: ${w.rejectionReason}` : ''}`
    ),
    `كل رقم من الدفتر نفسه (حساب 2305 — مستحقات شركاء) لا من جدول موازٍ.`,
    ...notes
  ].filter((l): l is string => l !== null);
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 2. «توزيع الأرباح الشهر ده عامل إزاي؟» — distribution status      */
/* ------------------------------------------------------------------ */

export async function getShareStatusAnswer(
  db: Db,
  user: AuthUser,
  period: SharePeriod = 'all',
  statusFilter: ShareStatusFilter = 'all',
  distributionNumber?: string
): Promise<ShareAnswer> {
  const pid = user.propertyId;
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = await baseRich(db, pid, 'status');
  common.statusFilter = statusFilter;
  await overviewIntoRich(db, pid, common);
  const range = await periodRange(period, db, pid);
  if (range) {
    common.periodLabel = range.label;
    common.periodStart = range.start;
    common.periodEnd = range.end;
  } else {
    common.periodLabel = 'كل الفترات';
  }

  const all = await listDistributions(db, pid);
  const matchesStatus = (status: string): boolean => {
    if (statusFilter === 'all') return true;
    if (statusFilter === 'pending') return status === 'DRAFT' || status === 'PENDING_APPROVAL';
    if (statusFilter === 'approved') return status === 'APPROVED';
    if (statusFilter === 'rejected') return status === 'REJECTED';
    return status === 'REVERSED';
  };
  // NOTE: the question's period word («الشهر ده») does NOT filter
  // by the distribution's period range — a distribution of
  // November's profit approved in December IS "this month's"
  // distribution operationally, and filtering by period range
  // would hide it. The answer always shows the latest
  // distributions and NAMES each one's period, so the user can
  // see which month each belongs to.

  let rows = all;
  if (distributionNumber) {
    rows = all.filter((d) => String(d.distribution_number).toUpperCase() === distributionNumber.toUpperCase());
    if (rows.length === 0) {
      return {
        answer: `مفيش توزيع بالرقم ${distributionNumber} في النظام.${all.length > 0 ? ` آخر توزيع مسجل هو ${String(all[0].distribution_number)} — فترة ${String(all[0].period_name)} (${statusAr(String(all[0].status))}).` : ''}`,
        sources,
        refused: false,
        rich: { ...common, notFound: distributionNumber }
      };
    }
  } else {
    rows = all.filter((d) => matchesStatus(String(d.status)));
  }
  // Latest first, at most 5 in the card (the answer names the total).
  const shown = await Promise.all(rows.slice(0, 5).map(async (d) => await distributionRow(db, pid, Number(d.id))));
  common.distributions = shown;
  const notes: string[] = [READONLY_NOTE];
  if (!common.sharesOk && common.partners.length > 0) {
    notes.push(`⚠ مجموع نسب الشركاء النشطين ${common.sharesSum}٪ — لازم يساوي 100٪ بالظبط قبل أي توزيع جديد.`);
  }
  if (common.checksOk) {
    notes.push(`✓ التقرير مطابق للدفتر — رصيد 2305 (${fmt(common.payable2305)} ${base}) = مجموع المتبقي لكل الشركاء (${fmt(common.remainingSum)} ${base}).`);
  } else {
    notes.push(`⚠ فرق بين التقرير والدفتر — رصيد 2305 ${fmt(common.payable2305)} ${base} مقابل مجموع المتبقي ${fmt(common.remainingSum)} ${base} — راجع القيود قبل أي توزيع جديد.`);
  }
  common.notes = notes;

  const filterLabel =
    statusFilter === 'pending' ? ' المعلقة'
    : statusFilter === 'approved' ? ' المعتمدة'
    : statusFilter === 'rejected' ? ' المرفوضة'
    : statusFilter === 'reversed' ? ' المعكوسة'
    : '';

  if (rows.length === 0) {
    return {
      answer:
        `لا توجد توزيعات أرباح${filterLabel} مسجلة بعد — التوزيع بيتم من صفحة توزيع الأرباح بعد إغلاق الفترة الشهرية واعتمادها من المدير.` +
        `\n• مستحق للشركاء (2305): ${fmt(common.payable2305)} ${base}` +
        `\n• أرباح محتجزة متبقية (3102): ${fmt(common.retained3102Credit)} ${base}` +
        (common.partners.length > 0
          ? `\n• الشركاء: ${common.partners.map((p) => `${p.nameAr} ${p.sharePercent}٪`).join('، ')} — مجموع النسب ${common.sharesSum}٪${common.sharesOk ? ' ✓' : ' — ⚠ لازم يساوي 100٪'}`
          : '\n• مفيش شركاء مسجلين بعد.') +
        `\n${READONLY_NOTE}`,
      sources,
      refused: false,
      rich: common
    };
  }

  const lines = [
    `توزيعات الأرباح${filterLabel} — ${rows.length === 1 ? 'توزيع واحد' : rows.length === 2 ? 'توزيعين' : `${rows.length} توزيعات`}${rows.length > shown.length ? ` (أحدث ${shown.length} معروضين)` : ''} — أحدث التوزيعات أولًا`,
    `• مستحق للشركاء (2305): ${fmt(common.payable2305)} ${base} — أرباح محتجزة متبقية (3102): ${fmt(common.retained3102Credit)} ${base}`,
    ...shown.flatMap((d) => {
      const head =
        `• ${d.distributionNumber} — فترة ${d.periodName} (${d.periodStart} إلى ${d.periodEnd}) — ${d.statusAr}` +
        ` — ربح الفترة ${fmt(d.totalProfit)} ${base} — الموزَّع ${fmt(d.totalDistributed)} ${base}` +
        (d.journalEntryNumber ? ` — قيد ${d.journalEntryNumber}` : '') +
        (d.status === 'REJECTED' && d.rejectionReason ? ` — سبب الرفض: ${d.rejectionReason}` : '') +
        (d.status === 'PENDING_APPROVAL' ? ' — بانتظار قرار مدير الفندق في مركز الموافقات' : '') +
        (d.status === 'DRAFT' ? ' — مسودة، لسه ما اتبعتتش للاعتماد' : '');
      const perLine = d.lines.map(
        (l) =>
          `   ◦ ${l.partnerNameAr} ${l.sharePercent}٪ — نصيبه ${fmt(l.amount)} ${base} — مسحوب منها ${fmt(l.withdrawn)} ${base} — متبقٍّ منها ${fmt(l.remaining)} ${base}`
      );
      return [head, ...perLine];
    }),
    'الشركاء:',
    ...common.partners.map(
      (p) =>
        `• ${p.nameAr} ${p.sharePercent}٪${p.isActive ? '' : ' (موقوف)'} — موزَّع ${fmt(p.distributed)} ${base} — مسحوب ${fmt(p.withdrawn)} ${base}${p.pendingWithdrawal > 0 ? ` — معلّق ${fmt(p.pendingWithdrawal)} ${base}` : ''} — متبقٍّ ${fmt(p.remaining)} ${base} — متاح ${fmt(p.available)} ${base}`
    ),
    ...notes
  ];
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}

/* ------------------------------------------------------------------ */
/* 3. «الشريك الأول سحب كام الشهر ده؟» — withdrawals in a period     */
/* ------------------------------------------------------------------ */

export async function getShareWithdrawalsAnswer(
  db: Db,
  user: AuthUser,
  query?: string,
  period: SharePeriod = 'all'
): Promise<ShareAnswer> {
  const pid = user.propertyId;
  const base = await getBaseCurrency(db, pid);
  const sources = await sourcesFor(db, pid);
  const common = await baseRich(db, pid, 'withdrawals');
  await overviewIntoRich(db, pid, common);
  const range = await periodRange(period, db, pid);
  if (range) {
    common.periodLabel = range.label;
    common.periodStart = range.start;
    common.periodEnd = range.end;
  } else {
    common.periodLabel = 'كل الفترات';
  }
  const resolved = await resolvePartner(db, pid, query);
  common.knownPartners = resolved.known.map((a) => ({ id: a.id, name: a.nameAr }));

  if (resolved.known.length === 0) {
    return {
      answer: 'مفيش شركاء مسجلين في النظام — أضف الشركاء ونسبهم من صفحة توزيع الأرباح وبعدين اسألني عن سحوبات أي شريك.',
      sources,
      refused: false,
      rich: { ...common, notFound: 'no-partners' }
    };
  }
  if (!query) {
    if (resolved.known.length === 1) {
      return await getShareWithdrawalsAnswer(db, user, resolved.known[0].nameAr, period);
    }
    return {
      answer: `أنهي شريك؟ الشركاء المسجلون:\n${partnerListText(resolved.known.map((a) => ({ name: a.nameAr })))}\nقولي اسمه — مثال: «الشريك الأول سحب كام الشهر ده؟».`,
      sources,
      refused: false,
      rich: { ...common, notFound: 'no-name' }
    };
  }
  if (resolved.candidates.length > 1) {
    return {
      answer: `الاسم «${query}» بيشاور على أكتر من شريك — أنهِي واحد؟\n${partnerListText(resolved.candidates.map((a) => ({ name: a.nameAr })))}`,
      sources,
      refused: false,
      rich: { ...common, candidates: resolved.candidates.map((a) => ({ id: a.id, name: a.nameAr })), notFound: query }
    };
  }
  if (!resolved.partner) {
    return {
      answer: `مفيش شريك بالاسم «${query}» في النظام. الشركاء المسجلون:\n${partnerListText(resolved.known.map((a) => ({ name: a.nameAr })))}`,
      sources,
      refused: false,
      rich: { ...common, notFound: query }
    };
  }

  const p = resolved.partner;
  const row = await partnerRow(db, pid, p);
  common.partner = row;
  common.partners = [row];
  const tz = await propertyTimezone(db, pid);
  const inRange = (ts: string | null): boolean => {
    if (!range) return true;
    if (!ts) return false;
    const d = utcTimestampToTimezoneDate(ts, tz);
    return d >= range.start && d <= range.end;
  };
  const allW = await listWithdrawals(db, pid, p.id);
  const rows: ShareWithdrawalRow[] = [];
  let approved = 0;
  let pending = 0;
  let rejected = 0;
  let reversed = 0;
  for (const w of allW) {
    // The date the money LEFT (approval) — or the request date while pending.
    const ts = String(w.approved_at || w.created_at || '');
    if (!inRange(ts)) continue;
    const amount = roundMoney(Number(w.amount || 0));
    const r: ShareWithdrawalRow = {
      id: Number(w.id),
      withdrawalNumber: String(w.withdrawal_number),
      partnerId: Number(w.partner_id),
      partnerNameAr: String(w.partner_name_ar || ''),
      amount,
      currency: String(w.currency || base),
      containerNameAr: String(w.container_name_ar || ''),
      status: String(w.status),
      statusAr: statusAr(String(w.status)),
      journalEntryNumber: w.journal_entry_number ? String(w.journal_entry_number) : null,
      rejectionReason: String(w.rejection_reason || ''),
      date: ts ? utcTimestampToTimezoneDate(ts, tz) : ''
    };
    rows.push(r);
    if (r.status === 'APPROVED') approved = roundMoney(approved + amount);
    else if (r.status === 'PENDING_APPROVAL') pending = roundMoney(pending + amount);
    else if (r.status === 'REJECTED') rejected = roundMoney(rejected + amount);
    else if (r.status === 'REVERSED') reversed = roundMoney(reversed + amount);
  }
  common.withdrawals = rows;
  common.withdrawnApprovedTotal = approved;
  common.withdrawnPendingTotal = pending;
  common.withdrawnRejectedTotal = rejected;
  common.withdrawnReversedTotal = reversed;
  const notes: string[] = [READONLY_NOTE];
  common.notes = notes;

  const periodText = range ? ` في ${common.periodLabel} (${range.start} إلى ${range.end})` : '';
  const lines = [
    `${row.nameAr} — سحب${periodText}: ${fmt(approved)} ${base} (معتمد ومرحَّل — النقد خرج فعلًا)`,
    rows.filter((r) => r.status === 'APPROVED').length > 0
      ? rows
          .filter((r) => r.status === 'APPROVED')
          .map((r) => `• ${r.date} — ${r.withdrawalNumber} — ${fmt(r.amount)} ${base}${r.containerNameAr ? ` — من حاوية ${r.containerNameAr}` : ''}${r.journalEntryNumber ? ` — قيد ${r.journalEntryNumber}` : ''}`)
          .join('\n')
      : '• مفيش سحوبات معتمدة في الفترة دي.',
    pending > 0
      ? `• وسحوبات معلّقة في نفس الفترة (محجوزة من المتاح — مش محسوبة مسحوبة): ${fmt(pending)} ${base} — ${rows.filter((r) => r.status === 'PENDING_APPROVAL').map((r) => `${r.withdrawalNumber} ${fmt(r.amount)} ${base}`).join('، ')}.`
      : null,
    rejected > 0
      ? `• وسحوبات مرفوضة في نفس الفترة (الفلوس ما خرجتش): ${fmt(rejected)} ${base}.`
      : null,
    reversed > 0
      ? `• وسحوبات معكوسة في نفس الفترة (النقد رجع للحاوية): ${fmt(reversed)} ${base} — مش محسوبة في المسحوب.`
      : null,
    `رصيده دلوقتي: موزَّع ${fmt(row.distributed)} ${base} — مسحوب ${fmt(row.withdrawn)} ${base} — متبقٍّ ${fmt(row.remaining)} ${base} — متاح يسحبه ${fmt(row.available)} ${base}.`,
    ...notes
  ].filter((l): l is string => l !== null);
  return { answer: lines.join('\n'), sources, refused: false, rich: common };
}
