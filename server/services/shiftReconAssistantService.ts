/**
 * Shift reconciliation — AI assistant (wave-3 item 15).
 *
 * Read-only answers about front-desk shift reconciliation from the LIVE
 * fd_shifts data — the same sources as the Shifts page and the digital
 * envelope (migration 033). The assistant never opens, closes,
 * receives or changes a shift; closing/receiving stay in the Shifts
 * page under shifts.open / shifts.receive.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `fd_shifts`: one row per front-desk shift. status OPEN / CLOSED /
 *   RECEIVED / PARTIALLY_RECEIVED / RECEIVED_WITH_SHORTAGE /
 *   RECEIVED_WITH_OVERAGE. At close the shift stores counted_cash,
 *   expected_cash and variance (cash only — the variance journal is
 *   cash-container only, shiftService closeShift D3), the per-method
 *   breakdown JSON, closed_by/at and received_by/at.
 * - `fd_shift_operations`: the frozen snapshot of the shift's pending
 *   operations at close (PAYMENT / EXPENSE, each with its own status
 *   PENDING / APPROVED / REJECTED / SKIPPED / FAILED).
 * - Shift numbers are SH-YYYY-NNNN via nextSequenceNumber.
 *
 * Intents:
 * - shift_recon_last     — last closed shift: expected vs counted
 *   (cash), variance, per-method breakdown, who closed/received.
 * - shift_recon_variance — money shortage/overage scan (yesterday /
 *   last 7 days / this month / last 10 closed shifts).
 * - shift_recon_open     — shifts still open + closed-but-not-received.
 * - shift_recon_one      — one shift by number (SH-YYYY-NNNN or
 *   «وردية رقم N»).
 * - A money question about the CURRENT open shift («الوردية الحالية
 *   المتوقع فيها كام؟») answers from the LIVE envelope
 *   (buildEnvelope): per-method in/out/net + operations so far, with
 *   a plain note that the final expected/counted are computed at
 *   close — never a stored close figure for an open shift.
 *
 * What is NOT built here (already answered elsewhere):
 * - «مين استلم الوردية؟» — 0c4 shift_handover answers the last
 *   shift's receiver (+ time). detectReconIntent returns null for
 *   استلم/تسليم questions.
 * - «فيه نقص في الورديات؟» (bare, no date/money word) — 0c4
 *   shift_shortage answers the STAFFING shortage. A past date
 *   («امبارح») or a money word («الظرف»، «العد»، «الجرد»،
 *   «المتوقع»، «فلوس»…) makes it a money reconciliation instead,
 *   guarded out of 0c4 by reconWord.
 * - «الوردية الحالية فيها كام موظف؟» — 0c4 shift_now (staffing).
 *   Only money words («المتوقع»، «الظرف»، «الجرد»…) route a
 *   current-shift question to recon.
 *
 * PRIVACY (binding):
 * - NO salaries ever — the service never selects a salary column (nor
 *   payroll_runs). Shift money is envelope cash only.
 * - NO national IDs — the service never selects id_number; no free
 *   text is shown at all (variance_reason is shown — it is a
 *   manager-written money note, truncated to 200 chars).
 * - Dates are day + month labels only («9 ديسمبر»); shift numbers
 *   (SH-2026-0001) are operational numbers, shown like ticket
 *   numbers (MNT-2026-002 precedent).
 * - Gate: shifts.view — the same gate as GET /api/shifts (the Shifts
 *   page). The page shows every shift's envelope to anyone with
 *   shifts.view, so the assistant mirrors it (no per-shift scoping).
 *
 * Money honesty: every figure is the STORED close-time figure
 * (expected_cash / counted_cash / variance / method_breakdown_json)
 * for closed shifts — never recomputed, never rounded beyond the
 * stored 2 decimals. The per-method breakdown is the stored JSON;
 * an empty stored breakdown falls back to the live envelope
 * (buildEnvelope) and says so.
 */

import type { Db } from '../db/database.ts';
import { escapeLike } from '../../src/lib/guestSearch.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { todayInPropertyTimezone } from './collectionService.ts';
import { getBaseCurrency } from './fxService.ts';
import { addDaysISO } from '../utils/crypto.ts';
import { buildEnvelope, getCurrentShift, type MethodBreakdown, type ShiftRow } from './shiftService.ts';

// ---------------------------------------------------------------- types

export type ReconSection = 'last' | 'variance' | 'open' | 'one';
export type ReconScope = 'yesterday' | 'week' | 'this_month' | 'all';

export interface ReconMethodRow {
  key: string;
  labelAr: string;
  currency: string;
  in: number;
  out: number;
  net: number;
  count: number;
  pending: number;
  approved: number;
}

export interface ReconShiftRow {
  shiftNumber: string;
  shiftAr: string;
  shiftDate: string; // YYYY-MM-DD
  dateLabel: string; // e.g. «9 ديسمبر» — day + month only
  status: string;
  statusAr: string;
  openedBy: string;
  openedAt: string | null;
  closedBy: string | null;
  closedAt: string | null;
  receivedBy: string | null;
  receivedAt: string | null;
  expected: number | null; // stored close-time expected CASH (null = open shift)
  counted: number | null; // stored close-time counted CASH (null = open shift)
  variance: number | null; // stored close-time variance (null = open shift)
  varianceReason: string;
  methodRows: ReconMethodRow[];
  opsTotal: number;
  opsPending: number;
  opsApproved: number;
  opsRejected: number;
  ledgerUnmatched: number;
  /** The stored breakdown was empty — these method rows are live. */
  liveBreakdown: boolean;
}

export interface ShiftReconRich {
  kind: 'shift_recon';
  section: ReconSection;
  rows: ReconShiftRow[];
  totalShortage: number;
  totalOverage: number;
  checkedCount: number;
  baseCurrency: string;
  periodLabel: string | null;
  notFound: string | null;
  notes: string[];
}

export interface ReconDetected {
  intent: 'shift_recon_last' | 'shift_recon_variance' | 'shift_recon_open' | 'shift_recon_one';
  scope: ReconScope;
  shiftNumber?: string;
  /** Money question about the CURRENT open shift (live envelope). */
  current?: boolean;
}

// ---------------------------------------------------------------- helpers

const MONTH_NAMES_AR = [
  'يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو',
  'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر',
];

const SHIFT_AR: Record<string, string> = {
  MORNING: 'صباحية',
  EVENING: 'مسائية',
  NIGHT: 'ليلية',
};

const SHIFT_STATUS_AR: Record<string, string> = {
  OPEN: 'مفتوحة',
  CLOSED: 'مغلقة — بانتظار الاستلام',
  RECEIVED: 'مستلَمة',
  PARTIALLY_RECEIVED: 'مستلَمة جزئيًا',
  RECEIVED_WITH_SHORTAGE: 'مستلَمة بعجز',
  RECEIVED_WITH_OVERAGE: 'مستلَمة بزيادة',
};

/** Local normaliser — the service must NOT import assistantService.ts. */
function normAr(s: string): string {
  return s
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ـ/g, '')
    .replace(/[ًٌٍَُِّْ~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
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

function dayMonthLabel(iso: string): string {
  const d = Number(iso.slice(8, 10));
  const m = Number(iso.slice(5, 7));
  return `${d} ${MONTH_NAMES_AR[m - 1] || ''}`.trim();
}

function timeLabel(ts: string | null): string {
  return (ts || '').slice(11, 16);
}

function shiftLabel(name: string): string {
  return SHIFT_AR[String(name || '').toUpperCase()] || String(name || '');
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Parse the stored close-time method breakdown JSON (defensive). */
function parseStoredBreakdown(json: string): MethodBreakdown | null {
  const raw = String(json || '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<MethodBreakdown>;
    if (!parsed || !Array.isArray(parsed.buckets)) return null;
    return {
      buckets: parsed.buckets.map((b) => ({
        key: String(b.key || ''),
        labelAr: String(b.labelAr || ''),
        labelEn: String(b.labelEn || ''),
        currency: String(b.currency || ''),
        rate: b.rate ?? null,
        in: num(b.in),
        out: num(b.out),
        net: num(b.net),
        count: num(b.count),
        pending: num(b.pending),
        approved: num(b.approved),
      })),
      baseCurrency: String(parsed.baseCurrency || ''),
    };
  } catch {
    return null;
  }
}

function toMethodRows(bd: MethodBreakdown | null): ReconMethodRow[] {
  if (!bd) return [];
  return bd.buckets
    .filter((b) => b.count > 0 || b.net !== 0 || b.in !== 0 || b.out !== 0)
    .map((b) => ({
      key: b.key,
      labelAr: b.labelAr,
      currency: b.currency,
      in: b.in,
      out: b.out,
      net: b.net,
      count: b.count,
      pending: b.pending,
      approved: b.approved,
    }));
}

async function opsCounts(db: Db, shiftId: number): Promise<{
  total: number;
  pending: number;
  approved: number;
  rejected: number;
}> {
  const rows = await db
    .prepare(
      `SELECT status, COUNT(*) AS c FROM fd_shift_operations WHERE shift_id = ? GROUP BY status`
    )
    .all(shiftId) as Array<{ status: string; c: number }>;
  let total = 0;
  let pending = 0;
  let approved = 0;
  let rejected = 0;
  for (const r of rows) {
    const c = num(r.c);
    total += c;
    if (r.status === 'PENDING') pending += c;
    else if (r.status === 'APPROVED') approved += c;
    else if (r.status === 'REJECTED') rejected += c;
  }
  return { total, pending, approved, rejected };
}

/** One recon row for a shift — stored close-time figures, never recomputed. */
async function toReconRow(db: Db, shift: ShiftRow, base: string): Promise<ReconShiftRow> {
  // fd_shifts stores user IDs (opened_by / closed_by / received_by) —
  // resolve the display names here; there is no joined name column.
  const nameOf = async (id: unknown): Promise<string | null> => {
    if (id === null || id === undefined) return null;
    const u = await db.prepare('SELECT full_name FROM users WHERE id = ?').get(Number(id)) as
      | { full_name: string }
      | undefined;
    return u ? String(u.full_name) : null;
  };
  const stored = parseStoredBreakdown(shift.method_breakdown_json);
  let methodRows = toMethodRows(stored);
  let liveBreakdown = false;
  if (shift.status !== 'OPEN' && methodRows.length === 0) {
    // Legacy closed shift without a stored breakdown: fall back to the
    // live envelope and say so — never invent a breakdown.
    try {
      const env = await buildEnvelope(db, shift.property_id, shift);
      methodRows = toMethodRows(env.breakdown);
      liveBreakdown = methodRows.length > 0;
    } catch {
      liveBreakdown = false;
    }
  }
  const ops = await opsCounts(db, shift.id);
  const closed = shift.status !== 'OPEN';
  return {
    shiftNumber: shift.shift_number,
    shiftAr: shiftLabel(shift.shift_name),
    shiftDate: shift.shift_date,
    dateLabel: dayMonthLabel(shift.shift_date),
    status: shift.status,
    statusAr: SHIFT_STATUS_AR[shift.status] || shift.status,
    openedBy: await nameOf(shift.opened_by) || '—',
    openedAt: shift.opened_at,
    closedBy: await nameOf(shift.closed_by),
    closedAt: shift.closed_at,
    receivedBy: await nameOf(shift.received_by),
    receivedAt: shift.received_at,
    expected: closed ? num(shift.expected_cash) : null,
    counted: closed ? num(shift.counted_cash) : null,
    variance: closed ? num(shift.variance) : null,
    varianceReason: String(shift.variance_reason || '').slice(0, 200),
    methodRows,
    opsTotal: ops.total,
    opsPending: ops.pending,
    opsApproved: ops.approved,
    opsRejected: ops.rejected,
    ledgerUnmatched: num(shift.ledger_unmatched_count),
    liveBreakdown,
  };
}

/** Verdict line for one closed shift's cash count. */
function verdictLine(r: ReconShiftRow, base: string): string {
  if (r.variance === null) return 'الوردية لسه مفتوحة.';
  if (r.variance === 0) {
    return `اتقفلت مظبوط — المتوقع (نقدي) ${fmtMoney(r.expected ?? 0, base)} = المعدود ${fmtMoney(r.counted ?? 0, base)}.`;
  }
  const dir = r.variance < 0 ? 'عجز' : 'زيادة';
  return `فيها ${dir} ${fmtMoney(Math.abs(r.variance), base)} — المتوقع (نقدي) ${fmtMoney(r.expected ?? 0, base)}، والمعدود ${fmtMoney(r.counted ?? 0, base)}.`;
}

function methodLines(r: ReconShiftRow, base: string): string[] {
  return r.methodRows.map(
    (m) =>
      `${m.labelAr}: داخل ${fmtMoney(m.in, m.currency || base)} — خارج ${fmtMoney(m.out, m.currency || base)} — صافي ${fmtMoney(m.net, m.currency || base)} (${m.count} ${m.count === 1 ? 'عملية' : 'عمليات'})`
  );
}

function opsLine(r: ReconShiftRow): string {
  if (r.opsTotal === 0) return 'مفيش عمليات في الظرف.';
  const parts = [`${r.opsTotal} ${r.opsTotal === 1 ? 'عملية' : 'عمليات'} في الظرف`];
  if (r.opsApproved > 0) parts.push(`معتمدة ${r.opsApproved}`);
  if (r.opsPending > 0) parts.push(`معلقة ${r.opsPending}`);
  if (r.opsRejected > 0) parts.push(`مرفوضة ${r.opsRejected}`);
  if (r.ledgerUnmatched > 0) parts.push(`غير مطابقة للدفتر ${r.ledgerUnmatched}`);
  return `العمليات: ${parts.join('، ')}.`;
}

function receiveLine(r: ReconShiftRow): string {
  if (r.receivedBy) {
    return `واستلمها ${r.receivedBy}${r.receivedAt ? ` الساعة ${timeLabel(r.receivedAt)}` : ''}.`;
  }
  if (r.status === 'OPEN') return '';
  return 'ولسه ما اتسلمتش — بانتظار الاستلام.';
}

function detailLines(r: ReconShiftRow, base: string): string[] {
  const lines: string[] = [];
  lines.push(`وردية ${r.shiftAr} (${r.shiftNumber}) — ${r.dateLabel}.`);
  lines.push(`فتحها ${r.openedBy}${r.openedAt ? ` الساعة ${timeLabel(r.openedAt)}` : ''}${r.closedBy ? `، وقفلها ${r.closedBy}${r.closedAt ? ` الساعة ${timeLabel(r.closedAt)}` : ''}` : ''}.`);
  lines.push(verdictLine(r, base));
  const recv = receiveLine(r);
  if (recv) lines.push(recv);
  if (r.varianceReason) lines.push(`سبب الفرق: ${r.varianceReason}.`);
  const ml = methodLines(r, base);
  if (ml.length > 0) {
    lines.push('تفصيل الطرق حسب الظرف:');
    for (const m of ml) lines.push(`• ${m}`);
    if (r.liveBreakdown) lines.push('(التفصيل ده محسوب لحظيًا — الوردية دي اتقفلت قبل ما يتخزن تفصيلها.)');
  }
  lines.push(opsLine(r));
  return lines;
}

function sourcesFor(today: string): string[] {
  return [`مطابقة الورديات • ${dayMonthLabel(today)}`];
}

function emptyRich(section: ReconSection, base: string): ShiftReconRich {
  return {
    kind: 'shift_recon',
    section,
    rows: [],
    totalShortage: 0,
    totalOverage: 0,
    checkedCount: 0,
    baseCurrency: base,
    periodLabel: null,
    notFound: null,
    notes: [],
  };
}

// ---------------------------------------------------------------- last

export async function getReconLastAnswer(
  db: Db,
  pid: number,
  _user: AuthUser
): Promise<{ answer: string; rich: ShiftReconRich; sources: string[] }> {
  const base = await getBaseCurrency(db, pid);
  const today = await todayInPropertyTimezone(db, pid);
  const last = await db
    .prepare(
      `SELECT * FROM fd_shifts WHERE property_id = ? AND status != 'OPEN'
       ORDER BY closed_at DESC, opened_at DESC, id DESC LIMIT 1`
    )
    .get(pid) as ShiftRow | undefined;
  const rich = emptyRich('last', base);
  if (!last) {
    return {
      answer: 'مفيش ورديات مقفولة لسه — مفيش وردية اتقفلت عشان أطابقها.',
      sources: sourcesFor(today),
      rich,
    };
  }
  const row = await toReconRow(db, last, base);
  rich.rows = [row];
  rich.checkedCount = 1;
  const lines = [`آخر وردية مقفولة:`, ...detailLines(row, base)];
  lines.push('الفتح والإغلاق والاستلام بيتم من صفحة الورديات فقط.');
  return { answer: lines.join('\n'), sources: sourcesFor(today), rich };
}

// ------------------------------------------------------- current (live)

export async function getReconCurrentAnswer(
  db: Db,
  pid: number,
  _user: AuthUser
): Promise<{ answer: string; rich: ShiftReconRich; sources: string[] }> {
  const base = await getBaseCurrency(db, pid);
  const today = await todayInPropertyTimezone(db, pid);
  const rich = emptyRich('last', base);
  const current = await getCurrentShift(db, pid);
  if (!current || current.status !== 'OPEN') {
    return {
      answer: 'مفيش وردية مفتوحة دلوقتي — آخر وردية اتقفلت، اسألني «الوردية اللي فاتت اتقفلت صح؟» وأنا أطابقها لك.',
      sources: sourcesFor(today),
      rich,
    };
  }
  const env = await buildEnvelope(db, pid, current);
  const row = await toReconRow(db, current, base);
  // Live breakdown for the open shift (toReconRow leaves methodRows
  // empty for OPEN — the stored JSON is only written at close).
  row.methodRows = toMethodRows(env.breakdown);
  row.liveBreakdown = true;
  row.opsTotal = env.operations.length;
  row.opsPending = env.operations.filter((o) => o.status === 'PENDING').length;
  row.opsApproved = env.operations.filter((o) => o.status === 'APPROVED').length;
  row.opsRejected = env.operations.filter((o) => o.status === 'REJECTED').length;
  row.ledgerUnmatched = env.ledgerUnmatched;
  rich.rows = [row];
  rich.checkedCount = 1;
  rich.notes.push('أرقام لحظية — الوردية لسه مفتوحة، والمتوقع والمعدود النهائيين بيتحسبوا عند الإغلاق.');
  const lines: string[] = [
    `الوردية الحالية: ${row.shiftAr} (${row.shiftNumber}) — ${row.dateLabel}، فتحها ${row.openedBy}${row.openedAt ? ` الساعة ${timeLabel(row.openedAt)}` : ''}.`,
    'دي الأرقام لحد دلوقتي — المتوقع والمعدود النهائيين بيتحسبوا عند الإغلاق.',
  ];
  const ml = methodLines(row, base);
  if (ml.length > 0) {
    lines.push('تفصيل الطرق لحد دلوقتي:');
    for (const m of ml) lines.push(`• ${m}`);
  } else {
    lines.push('مفيش عمليات مسجلة في الوردية دي لحد دلوقتي.');
  }
  lines.push(opsLine(row));
  return { answer: lines.join('\n'), sources: sourcesFor(today), rich };
}

// ---------------------------------------------------------------- variance

async function scopeWindow(db: Db, pid: number, scope: ReconScope): Promise<{ from: string; to: string; label: string }> {
  const today = await todayInPropertyTimezone(db, pid);
  if (scope === 'yesterday') {
    const y = addDaysISO(today, -1);
    return { from: y, to: y, label: `امبارح (${dayMonthLabel(y)})` };
  }
  if (scope === 'week') {
    const from = addDaysISO(today, -7);
    return { from, to: today, label: 'آخر 7 أيام' };
  }
  if (scope === 'this_month') {
    const from = `${today.slice(0, 7)}-01`;
    return { from, to: today, label: `الشهر ده (${MONTH_NAMES_AR[Number(today.slice(5, 7)) - 1] || ''})` };
  }
  return { from: '', to: '', label: 'آخر 10 ورديات مقفولة' };
}

export async function getReconVarianceAnswer(
  db: Db,
  pid: number,
  _user: AuthUser,
  opts: { scope: ReconScope }
): Promise<{ answer: string; rich: ShiftReconRich; sources: string[] }> {
  const base = await getBaseCurrency(db, pid);
  const today = await todayInPropertyTimezone(db, pid);
  const win = await scopeWindow(db, pid, opts.scope);
  const rich = emptyRich('variance', base);
  rich.periodLabel = win.label;
  let rows: ShiftRow[];
  if (opts.scope === 'all') {
    rows = await db
      .prepare(
        `SELECT * FROM fd_shifts WHERE property_id = ? AND status != 'OPEN'
         ORDER BY closed_at DESC, opened_at DESC, id DESC LIMIT 10`
      )
      .all(pid) as unknown as ShiftRow[];
  } else {
    rows = await db
      .prepare(
        `SELECT * FROM fd_shifts WHERE property_id = ? AND status != 'OPEN'
         AND shift_date >= ? AND shift_date <= ?
         ORDER BY closed_at DESC, opened_at DESC, id DESC`
      )
      .all(pid, win.from, win.to) as unknown as ShiftRow[];
  }
  const reconRows = await Promise.all(rows.map(async (s) => await toReconRow(db, s, base)));
  rich.checkedCount = reconRows.length;
  const withVariance = reconRows.filter((r) => (r.variance ?? 0) !== 0);
  const shortages = withVariance.filter((r) => (r.variance ?? 0) < 0);
  const overages = withVariance.filter((r) => (r.variance ?? 0) > 0);
  rich.totalShortage = shortages.reduce((a, r) => a + Math.abs(r.variance ?? 0), 0);
  rich.totalOverage = overages.reduce((a, r) => a + (r.variance ?? 0), 0);
  rich.rows = withVariance;
  if (reconRows.length === 0) {
    return {
      answer: `مفيش ورديات مقفولة ${win.label} — مفيش حاجة أطابقها.`,
      sources: sourcesFor(today),
      rich,
    };
  }
  if (withVariance.length === 0) {
    return {
      answer: `مفيش عجز في الورديات ${win.label} — ${reconRows.length} ${reconRows.length === 1 ? 'وردية مقفولة' : 'ورديات مقفولة'} كلها اتقفلت مظبوط (المتوقع = المعدود).`,
      sources: sourcesFor(today),
      rich,
    };
  }
  const lines: string[] = [`العجز والزيادة في الورديات ${win.label}:`];
  for (const r of withVariance) {
    const dir = (r.variance ?? 0) < 0 ? 'عجز' : 'زيادة';
    lines.push(`• ${r.dateLabel} — وردية ${r.shiftAr} (${r.shiftNumber}): ${dir} ${fmtMoney(Math.abs(r.variance ?? 0), base)} — ${r.statusAr}.`);
  }
  if (rich.totalShortage > 0) lines.push(`إجمالي العجز: ${fmtMoney(rich.totalShortage, base)}.`);
  if (rich.totalOverage > 0) lines.push(`إجمالي الزيادة: ${fmtMoney(rich.totalOverage, base)}.`);
  lines.push(`اتقفلت ${reconRows.length} ${reconRows.length === 1 ? 'وردية' : 'ورديات'} في الفترة دي.`);
  return { answer: lines.join('\n'), sources: sourcesFor(today), rich };
}

// ---------------------------------------------------------------- open

export async function getReconOpenAnswer(
  db: Db,
  pid: number,
  _user: AuthUser
): Promise<{ answer: string; rich: ShiftReconRich; sources: string[] }> {
  const base = await getBaseCurrency(db, pid);
  const today = await todayInPropertyTimezone(db, pid);
  const rich = emptyRich('open', base);
  const open = await db
    .prepare(
      `SELECT * FROM fd_shifts WHERE property_id = ? AND status = 'OPEN'
       ORDER BY opened_at DESC, id DESC`
    )
    .all(pid) as unknown as ShiftRow[];
  const awaiting = await db
    .prepare(
      `SELECT * FROM fd_shifts WHERE property_id = ? AND status = 'CLOSED'
       ORDER BY closed_at DESC, opened_at DESC, id DESC LIMIT 10`
    )
    .all(pid) as unknown as ShiftRow[];
  const openRows = await Promise.all(open.map(async (s) => await toReconRow(db, s, base)));
  const awaitingRows = await Promise.all(awaiting.map(async (s) => await toReconRow(db, s, base)));
  rich.rows = [...openRows, ...awaitingRows];
  rich.checkedCount = rich.rows.length;
  if (openRows.length === 0 && awaitingRows.length === 0) {
    return {
      answer: 'مفيش وردية مفتوحة دلوقتي، وكل الورديات المقفولة اتسلمت.',
      sources: sourcesFor(today),
      rich,
    };
  }
  const lines: string[] = [];
  if (openRows.length > 0) {
    lines.push(`الورديات اللي لسه متقفلتش (${openRows.length}):`);
    for (const r of openRows) {
      lines.push(`• وردية ${r.shiftAr} (${r.shiftNumber}) — ${r.dateLabel} — مفتوحة، فتحها ${r.openedBy}${r.openedAt ? ` الساعة ${timeLabel(r.openedAt)}` : ''}.`);
    }
  }
  if (awaitingRows.length > 0) {
    lines.push(`ورديات مقفولة ولسه ما اتسلمتش (${awaitingRows.length}):`);
    for (const r of awaitingRows) {
      const varPart = (r.variance ?? 0) !== 0 ? ` — فيها ${(r.variance ?? 0) < 0 ? 'عجز' : 'زيادة'} ${fmtMoney(Math.abs(r.variance ?? 0), base)}` : ' — اتقفلت مظبوط';
      lines.push(`• وردية ${r.shiftAr} (${r.shiftNumber}) — ${r.dateLabel} — اتقفلت${r.closedAt ? ` الساعة ${timeLabel(r.closedAt)}` : ''}${varPart}.`);
    }
  }
  return { answer: lines.join('\n'), sources: sourcesFor(today), rich };
}

// ---------------------------------------------------------------- one

export async function getReconOneAnswer(
  db: Db,
  pid: number,
  _user: AuthUser,
  shiftNumber: string
): Promise<{ answer: string; rich: ShiftReconRich; sources: string[] }> {
  const base = await getBaseCurrency(db, pid);
  const today = await todayInPropertyTimezone(db, pid);
  const rich = emptyRich('one', base);
  const wanted = String(shiftNumber || '').trim().toUpperCase();
  let shift: ShiftRow | undefined;
  if (wanted.startsWith('__BY_SUFFIX__:')) {
    // «وردية رقم N» without a year: the latest shift whose number
    // ends with -NNNN (padded to 4 digits, like the sequence helper).
    const suffix = `-${wanted.slice('__BY_SUFFIX__:'.length).padStart(4, '0')}`;
    shift = await db
      .prepare(
        `SELECT * FROM fd_shifts WHERE property_id = ? AND lower(shift_number) LIKE lower(?) ESCAPE '\\'
         ORDER BY opened_at DESC, id DESC LIMIT 1`
      )
      .get(pid, `%${escapeLike(suffix)}`) as ShiftRow | undefined;
  } else {
    shift = await db
      .prepare(`SELECT * FROM fd_shifts WHERE property_id = ? AND UPPER(shift_number) = ? LIMIT 1`)
      .get(pid, wanted) as ShiftRow | undefined;
  }
  if (!shift) {
    rich.notFound = wanted;
    const shown = wanted.startsWith('__BY_SUFFIX__')
      ? `رقم ${Number(wanted.slice('__BY_SUFFIX__:'.length))}`
      : wanted;
    return {
      answer: `مفيش وردية بالرقم ${shown} — اتأكد من الرقم (مثال: SH-2026-0003).`,
      sources: sourcesFor(today),
      rich,
    };
  }
  const row = await toReconRow(db, shift, base);
  rich.rows = [row];
  rich.checkedCount = 1;
  const lines = [...detailLines(row, base)];
  lines.push('الفتح والإغلاق والاستلام بيتم من صفحة الورديات فقط.');
  return { answer: lines.join('\n'), sources: sourcesFor(today), rich };
}

// ---------------------------------------------------------------- detection

const REPLY_WORD_RE = /(?:^|[\s؟?و])(رد|الرد|ردود|أجب|اجب)(?:[\s؟?]|$)/;
const CREATE_VERB_RE = /(?:^|[\s؟?و])(اعمل|اعملي|سجل|سجلي|سجّل|صحح|صحّح|عدل|عدّل|احذف|اضف|أضف|أضيفي|عين|عيّن|انهي|أنهي)(?:[\s؟?]|$)/;

const SH_RE = /SH-\d{4}-\d{3,4}/i;

/**
 * Detect a shift-reconciliation question. `q` is the normalised question
 * (normalizeArabic already applied by detectIntent); `rawQuestion` is
 * the original text (used for the SH-YYYY-NNNN number).
 *
 * Returns null for everything this track does NOT own — notably:
 * - «مين استلم الوردية؟» / any استلم/تسليم question (0c4 handover).
 * - «فيه نقص في الورديات؟» bare (0c4 staffing shortage).
 * - Money-action imperatives («اقفل الوردية») (0c4 shift_action).
 * - Who-did-it questions about a shift («مين قفل وردية SH-…؟» — audit).
 */
export function detectReconIntent(q: string, rawQuestion: string): ReconDetected | null {
  const nq = normAr(q);
  const tokens = tokenize(nq);
  const has = (...ws: string[]) => ws.some((w) => nq.includes(normAr(w)));
  const hasTok = (...ws: string[]) => ws.some((w) => tokens.includes(normAr(w)));
  const endsWithQuestion = /[؟?]\s*$/.test(nq);
  const anyQuestionWord = hasTok('مين', 'كام', 'كم', 'ايه', 'ازاي', 'امتي', 'فين', 'ليه', 'هل', 'ايه');

  // Never steal: draft/review replies, WhatsApp drafts, documents, approvals.
  if (REPLY_WORD_RE.test(nq)) return null;
  if (has('تقييم', 'تقييمات', 'ريفيو', 'review', 'وداع', 'توديع')) return null;
  if (has('مستند', 'مستندات', 'وثيقه', 'وثائق', 'جواز', 'باسبور')) return null;
  if (has('موافقه', 'موافقات')) return null;
  if (has('عيد ميلاد')) return null;
  if (has('ملاحظات', 'ملاحظه')) return null;
  // Money questions about a booking/guest stay with folio/CRM.
  if (has('حجز', 'فاتوره', 'فاتورة', 'ضيف', 'نزيل')) return null;
  // Receive/handover questions stay with 0c4 shift_handover — unless
  // the question is explicitly about the envelope figures.
  if (has('استلم', 'استلام', 'تسليم', 'تسلم') && !has('الظرف', 'المتوقع', 'المعدود', 'مطابقه')) return null;
  // Imperative verbs are actions, not questions (0c4 shift_action).
  if (!endsWithQuestion && !anyQuestionWord && CREATE_VERB_RE.test(nq)) return null;
  if (hasTok('اقفل', 'اقفلي', 'افتح', 'افتحي', 'اغلق', 'سلم', 'سلمي') && !anyQuestionWord) return null;

  const shiftWord = has('ورديه', 'ورديات', 'شيفت', 'شيفتات');
  if (!shiftWord) return null;

  const moneyWord = has('الظرف', 'العد', 'الجرد', 'المتوقع', 'المعدود', 'مطابقه', 'فلوس', 'مبلغ', 'جنيه');
  const closeWord = has('اتقفلت', 'اتقفل', 'تقفلت', 'تقفل');
  const openWord = has('متقفلتش', 'متقفل', 'مفتوحه', 'مستلمتش', 'بانتظار الاستلام');
  const yesterdayWord = has('امبارح', 'البارح', 'امس');
  const weekWord = has('الاسبوع', 'الأسبوع', 'اسبوع');
  const monthWord = has('الشهر', 'شهر');
  const currentWord = has('الحاليه', 'الحالي', 'دلوقتي');
  const lastPhrase = has('الورديه اللي فاتت', 'اخر ورديه', 'الورديه الاخيره', 'اخر شيفت', 'الشيفت اللي فات');
  const whoWord = hasTok('مين', 'من');

  // One shift by number: SH-YYYY-NNNN, or «وردية رقم N».
  const shMatch = rawQuestion.match(SH_RE)?.[0]?.toUpperCase() || null;
  const numMatch = nq.match(/ورديه رقم\s*(\d{1,4})/)?.[1] || null;
  if ((shMatch || numMatch) && !whoWord) {
    if (shMatch) {
      return { intent: 'shift_recon_one', scope: 'all', shiftNumber: shMatch };
    }
    // «وردية رقم 3» without a year: the latest shift ending -0003.
    return { intent: 'shift_recon_one', scope: 'all', shiftNumber: `__BY_SUFFIX__:${numMatch}` };
  }

  // Open / unreceived: «إيه الورديات اللي لسه متقفلتش؟» /
  // «فيه وردية مفتوحة؟» / «الوردية اللي فاتت مستلمتش؟».
  if (openWord) {
    return { intent: 'shift_recon_open', scope: 'all' };
  }

  // Money shortage/overage scan: needs a past window or a money word —
  // bare «فيه نقص في الورديات؟» stays the staffing shortage (0c4).
  // Exception: عجز + زيادة together can only mean the envelope —
  // staffing never has an "overage" — so no window is needed there.
  const bothShortageAndOverage = has('عجز', 'نقص', 'ناقص') && has('زياده');
  if (
    (has('عجز', 'نقص', 'ناقص', 'زياده', 'فرق') &&
      (yesterdayWord || weekWord || monthWord || moneyWord)) ||
    bothShortageAndOverage
  ) {
    const scope: ReconScope = yesterdayWord ? 'yesterday' : weekWord ? 'week' : monthWord ? 'this_month' : 'all';
    return { intent: 'shift_recon_variance', scope };
  }

  // Last closed shift (or the current open one, live): a money word, a
  // close word, or «الوردية اللي فاتت». Who-questions are excluded.
  if ((moneyWord || closeWord || lastPhrase) && !whoWord) {
    if (currentWord && moneyWord) {
      return { intent: 'shift_recon_last', scope: 'all', current: true };
    }
    return { intent: 'shift_recon_last', scope: 'all' };
  }

  return null;
}
