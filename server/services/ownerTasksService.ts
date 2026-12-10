import { roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';
import { getCashDrift } from './accountingService.ts';
import { getBaseCurrency, getStoredRate } from './fxService.ts';
import { isManagerRole } from './approvalDetailService.ts';

/**
 * Owner tasks + liquidity distribution (program item 10, GAP §10 —
 * Kelany 1 "النظام المحاسبي الذكي": توزيع السيولة + قائمة مهام مالية).
 *
 * Both halves read ONLY data that already exists in v3 — no migration:
 *
 * - Liquidity: the same single source as every cash figure in v3 —
 *   the container portions (cash_box_containers). The type groups are
 *   built from getCashDrift rows (same conversion rule: a foreign
 *   container with no stored rate is EXCLUDED from the base total,
 *   never added 1:1), so the groups always sum to the drift grand
 *   total. The per-box section is the same portions summed the other
 *   way (by box instead of by kind) — two views of one total.
 * - Tasks: pending approvals (approval_requests), closed shifts with
 *   an unsettled variance (fd_shifts status CLOSED + variance != 0),
 *   channel settlements still owed to us (channel_settlements
 *   variance > 0, not SETTLED). Each task links to the page that
 *   already owns it; there is NO manual close button — a task
 *   disappears the moment its origin is resolved, because the list
 *   is derived from live state at read time, never stored.
 */

export type LiquidityGroupKey = 'cash' | 'wallets' | 'banks' | 'other';

export type LiquidityContainer = {
  id: number;
  code: string;
  nameAr: string;
  currency: string;
  totalNative: number;
  /** Base-currency total; null when no stored FX rate exists (never 1:1). */
  totalBase: number | null;
  fxUnconverted: boolean;
};

export type LiquidityGroup = {
  key: LiquidityGroupKey;
  labelAr: string;
  labelEn: string;
  totalBase: number;
  containers: LiquidityContainer[];
};

export type LiquidityBox = { id: number; code: string; nameAr: string; nameEn: string; totalBase: number };

export type LiquidityDistribution = {
  currency: string;
  grandTotalBase: number;
  groups: LiquidityGroup[];
  boxes: LiquidityBox[];
  fxUnconvertedCurrencies: string[];
};

const GROUP_LABELS: Record<LiquidityGroupKey, { ar: string; en: string }> = {
  cash: { ar: 'نقدي', en: 'Cash' },
  wallets: { ar: 'محافظ', en: 'Wallets' },
  banks: { ar: 'بنوك', en: 'Banks' },
  other: { ar: 'تسوية بطاقات', en: 'Card settlement' }
};

const GROUP_ORDER: LiquidityGroupKey[] = ['cash', 'wallets', 'banks', 'other'];

/** Container kind → liquidity group (same buckets as the Cash page strip). */
function bucketForKind(kind: string): LiquidityGroupKey {
  const k = String(kind || '').toUpperCase();
  if (k === 'CASH') return 'cash';
  if (k === 'BANK') return 'banks';
  if (k === 'INSTAPAY' || k === 'WALLET' || k === 'FAWRY') return 'wallets';
  return 'other';
}

export async function getLiquidityDistribution(db: Db, propertyId: number): Promise<LiquidityDistribution> {
  const base = await getBaseCurrency(db, propertyId);
  const drift = await getCashDrift(db, propertyId);
  const groups = new Map<LiquidityGroupKey, LiquidityGroup>(
    GROUP_ORDER.map((key) => [key, { key, labelAr: GROUP_LABELS[key].ar, labelEn: GROUP_LABELS[key].en, totalBase: 0, containers: [] }])
  );
  for (const row of drift.rows) {
    const g = groups.get(bucketForKind(row.kind))!;
    g.containers.push({
      id: row.containerId,
      code: row.containerCode,
      nameAr: row.containerNameAr,
      currency: row.currency,
      totalNative: row.containerTotalNative,
      totalBase: row.fxUnconverted ? null : row.containerTotalBase,
      fxUnconverted: row.fxUnconverted
    });
    // Same rule as the drift grand total: an unconverted foreign
    // container contributes nothing to the base total.
    if (!row.fxUnconverted) g.totalBase = roundMoney(g.totalBase + row.containerTotalBase);
  }

  // Per-box view: the same portions summed by box. A foreign portion
  // converts at the stored rate; with no rate it is excluded, exactly
  // like the drift grand total, so the box section reconciles with it
  // whenever every container is linked to a box (the post-023 model).
  const portionRows = await db
    .prepare(
      `SELECT cb.id AS box_id, cb.code AS box_code, cb.name_ar AS box_name_ar, cb.name_en AS box_name_en,
              cc.currency AS currency, COALESCE(SUM(cbc.balance), 0) AS total_native
       FROM cash_boxes cb
       JOIN cash_box_containers cbc ON cbc.cash_box_id = cb.id
       JOIN cash_containers cc ON cc.id = cbc.container_id
       WHERE cb.property_id = ? AND cb.is_active = true AND cc.is_active = true
       GROUP BY cb.id, cc.currency ORDER BY cb.id ASC`
    )
    .all(propertyId) as Array<{ box_id: number; box_code: string; box_name_ar: string; box_name_en: string; currency: string; total_native: number }>;
  const boxTotals = new Map<number, LiquidityBox>();
  for (const r of portionRows) {
    let totalBase = roundMoney(r.total_native);
    if (String(r.currency).toUpperCase() !== base.toUpperCase()) {
      const stored = await getStoredRate(db, propertyId, r.currency, base);
      if (!stored) continue; // no rate: excluded, never 1:1
      totalBase = roundMoney(r.total_native * stored.rate);
    }
    const prev = boxTotals.get(r.box_id);
    if (prev) prev.totalBase = roundMoney(prev.totalBase + totalBase);
    else boxTotals.set(r.box_id, { id: r.box_id, code: r.box_code, nameAr: r.box_name_ar, nameEn: r.box_name_en, totalBase });
  }
  // Boxes with no linked containers still show (total 0).
  const allBoxes = await db
    .prepare('SELECT id, code, name_ar, name_en FROM cash_boxes WHERE property_id = ? AND is_active = true ORDER BY id ASC')
    .all(propertyId) as Array<{ id: number; code: string; name_ar: string; name_en: string }>;
  const boxes = allBoxes.map((b) => boxTotals.get(b.id) ?? { id: b.id, code: b.code, nameAr: b.name_ar, nameEn: b.name_en, totalBase: 0 });

  return {
    currency: base,
    grandTotalBase: drift.grandContainerTotalBase,
    groups: GROUP_ORDER.map((k) => groups.get(k)!),
    boxes,
    fxUnconvertedCurrencies: [...new Set(drift.fxUnconvertedCurrencies)]
  };
}

/* ------------------------- financial tasks ------------------------- */

export type OwnerTaskKind = 'APPROVAL' | 'SHIFT_VARIANCE' | 'CHANNEL_SETTLEMENT';

export type OwnerTask = {
  kind: OwnerTaskKind;
  id: number;
  ref: string;
  titleAr: string;
  titleEn: string;
  detailAr: string;
  detailEn: string;
  /** Base currency for shifts/settlements; the request currency for approvals. */
  amount: number;
  currency: string;
  ageDays: number;
  createdAt: string;
  route: 'approvals' | 'shifts' | 'channels';
};

export type OwnerTasks = {
  counts: { approvals: number; shifts: number; settlements: number; total: number };
  items: OwnerTask[];
};

// Same plain labels as the Approvals page (TYPE_LABEL there).
const APPROVAL_TYPE_LABEL: Record<string, { ar: string; en: string }> = {
  PAYMENT_RECEIPT: { ar: 'سند قبض', en: 'Payment receipt' },
  EXPENSE_PAYMENT: { ar: 'سند صرف', en: 'Expense payment' },
  CURRENCY_EXCHANGE: { ar: 'تحويل عملة (صرافة)', en: 'Currency exchange' },
  GUEST_CREDIT_SPEND: { ar: 'صرف من رصيد ضيف', en: 'Guest credit spend' },
  GUEST_CREDIT_REFUND: { ar: 'استرداد رصيد ضيف', en: 'Guest credit refund' },
  REFUND: { ar: 'رد مبلغ للنزيل', en: 'Guest refund' },
  EXCEPTIONAL_DISCOUNT: { ar: 'خصم استثنائي', en: 'Exceptional discount' },
  INVOICE_VOID: { ar: 'إلغاء فاتورة', en: 'Invoice void' },
  RATE_OVERRIDE: { ar: 'تجاوز سعر الغرفة', en: 'Room rate override' },
  CASH_ADJUSTMENT: { ar: 'تسوية خزنة', en: 'Cash box adjustment' },
  INVENTORY_ADJUSTMENT: { ar: 'تسوية مخزون', en: 'Inventory adjustment' },
  BOOKING_CANCEL_FEE: { ar: 'رسوم إلغاء حجز', en: 'Booking cancellation fee' },
  MANUAL_JOURNAL: { ar: 'قيد يومية يدوي', en: 'Manual journal' }
};

const SHIFT_NAME_AR: Record<string, string> = { MORNING: 'صباحية', EVENING: 'مسائية', NIGHT: 'ليلية' };
const SHIFT_NAME_EN: Record<string, string> = { MORNING: 'Morning', EVENING: 'Evening', NIGHT: 'Night' };

/** SQLite "YYYY-MM-DD HH:MM:SS" (UTC) → ms, same as the Approvals page. */
function parseTs(s?: string | null): number {
  if (!s) return 0;
  const t = Date.parse(String(s).replace(' ', 'T') + 'Z');
  return Number.isNaN(t) ? Date.parse(String(s)) : t;
}

function ageDaysOf(ts: string | null | undefined): number {
  const t = parseTs(ts);
  if (!t) return 0;
  return Math.max(0, Math.floor((Date.now() - t) / 86400000));
}

const TASK_LIMIT = 20;

export async function getOwnerTasks(
  db: Db,
  propertyId: number,
  user: { id: number; roleCode: string }
): Promise<OwnerTasks> {
  const base = await getBaseCurrency(db, propertyId);
  const isManager = isManagerRole(user);
  const items: OwnerTask[] = [];

  // (1) Pending approvals — same visibility rule as GET /api/approvals:
  // managers see every pending request, anyone else only their own.
  const approvalCount = (
    await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM approval_requests
         WHERE property_id = ? AND status = 'PENDING_APPROVAL' ${isManager ? '' : 'AND requested_by = ?'}`
      )
      .get(propertyId, ...(isManager ? [] : [user.id])) as { cnt: number }
  ).cnt;
  const approvalRows = await db
    .prepare(
      `SELECT ar.id, ar.request_number, ar.operation_type, ar.amount, ar.currency, ar.requested_at,
              u.full_name AS requester_name
       FROM approval_requests ar JOIN users u ON u.id = ar.requested_by
       WHERE ar.property_id = ? AND ar.status = 'PENDING_APPROVAL' ${isManager ? '' : 'AND ar.requested_by = ?'}
       ORDER BY ar.requested_at ASC LIMIT ?`
    )
    .all(propertyId, ...(isManager ? [] : [user.id]), TASK_LIMIT) as Array<{
    id: number;
    request_number: string;
    operation_type: string;
    amount: number;
    currency: string;
    requested_at: string;
    requester_name: string;
  }>;
  for (const r of approvalRows) {
    const label = APPROVAL_TYPE_LABEL[r.operation_type];
    items.push({
      kind: 'APPROVAL',
      id: r.id,
      ref: r.request_number,
      titleAr: `${label?.ar ?? r.operation_type} ينتظر الاعتماد`,
      titleEn: `${label?.en ?? r.operation_type} awaiting approval`,
      detailAr: `${r.requester_name} • ${r.request_number}`,
      detailEn: `${r.requester_name} • ${r.request_number}`,
      amount: roundMoney(r.amount),
      currency: r.currency || base,
      ageDays: ageDaysOf(r.requested_at),
      createdAt: r.requested_at,
      route: 'approvals'
    });
  }

  // (2) Closed shifts with an unsettled variance. A shift leaves this
  // list the moment it is received (status leaves CLOSED) — the
  // variance journal is posted at receive time, so "received" means
  // the difference is settled/acknowledged.
  const shiftCount = (
    await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM fd_shifts
         WHERE property_id = ? AND status = 'CLOSED' AND variance IS NOT NULL AND ABS(variance) > 0.005`
      )
      .get(propertyId) as { cnt: number }
  ).cnt;
  const shiftRows = await db
    .prepare(
      `SELECT id, shift_number, shift_name, shift_date, variance, closed_at FROM fd_shifts
       WHERE property_id = ? AND status = 'CLOSED' AND variance IS NOT NULL AND ABS(variance) > 0.005
       ORDER BY closed_at ASC LIMIT ?`
    )
    .all(propertyId, TASK_LIMIT) as Array<{
    id: number;
    shift_number: string;
    shift_name: string;
    shift_date: string;
    variance: number;
    closed_at: string | null;
  }>;
  for (const r of shiftRows) {
    const nameAr = SHIFT_NAME_AR[r.shift_name] ?? r.shift_name;
    const nameEn = SHIFT_NAME_EN[r.shift_name] ?? r.shift_name;
    const shortage = r.variance < 0;
    items.push({
      kind: 'SHIFT_VARIANCE',
      id: r.id,
      ref: r.shift_number,
      titleAr: `فرق وردية ${r.shift_number} — ${shortage ? 'عجز' : 'زيادة'} ${Math.abs(roundMoney(r.variance))} ${base}`,
      titleEn: `Shift ${r.shift_number} variance — ${shortage ? 'shortage' : 'overage'} ${Math.abs(roundMoney(r.variance))} ${base}`,
      detailAr: `وردية ${nameAr} — ${r.shift_date} • لم تُستلم بعد`,
      detailEn: `${nameEn} shift — ${r.shift_date} • not received yet`,
      amount: roundMoney(r.variance),
      currency: base,
      ageDays: ageDaysOf(r.closed_at),
      createdAt: r.closed_at ?? '',
      route: 'shifts'
    });
  }

  // (3) Channel settlements still owed to us (money the channel has
  // not paid yet). Over-received settlements (variance < 0) are not
  // "due" — they are handled by the write-off flow, not this list.
  const settlementCount = (
    await db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM channel_settlements
         WHERE property_id = ? AND status <> 'SETTLED' AND variance > 0.005`
      )
      .get(propertyId) as { cnt: number }
  ).cnt;
  const settlementRows = await db
    .prepare(
      `SELECT s.id, c.name_ar AS channel_name, c.name_en AS channel_name_en, s.period_month,
              s.net_expected, s.received_total, s.variance, s.issued_at, s.created_at
       FROM channel_settlements s JOIN channels c ON c.id = s.channel_id
       WHERE s.property_id = ? AND s.status <> 'SETTLED' AND s.variance > 0.005
       ORDER BY COALESCE(s.issued_at, s.created_at) ASC LIMIT ?`
    )
    .all(propertyId, TASK_LIMIT) as Array<{
    id: number;
    channel_name: string;
    channel_name_en: string | null;
    period_month: string;
    net_expected: number;
    received_total: number;
    variance: number;
    issued_at: string | null;
    created_at: string;
  }>;
  for (const r of settlementRows) {
    const since = r.issued_at ?? r.created_at;
    items.push({
      kind: 'CHANNEL_SETTLEMENT',
      id: r.id,
      ref: `${r.channel_name} ${r.period_month}`,
      titleAr: `تسوية ${r.channel_name} (${r.period_month}) — متبقٍّ ${roundMoney(r.variance)} ${base}`,
      titleEn: `${r.channel_name_en || r.channel_name} settlement (${r.period_month}) — ${roundMoney(r.variance)} ${base} outstanding`,
      detailAr: `المتوقع ${roundMoney(r.net_expected)} • وصل ${roundMoney(r.received_total)}`,
      detailEn: `Expected ${roundMoney(r.net_expected)} • received ${roundMoney(r.received_total)}`,
      amount: roundMoney(r.variance),
      currency: base,
      ageDays: ageDaysOf(since),
      createdAt: since,
      route: 'channels'
    });
  }

  // Oldest first — the longest-waiting decision is the most urgent.
  items.sort((a, b) => b.ageDays - a.ageDays || a.createdAt.localeCompare(b.createdAt));
  return {
    counts: { approvals: approvalCount, shifts: shiftCount, settlements: settlementCount, total: approvalCount + shiftCount + settlementCount },
    items: items.slice(0, TASK_LIMIT)
  };
}

export async function getOwnerOverview(
  db: Db,
  propertyId: number,
  user: { id: number; roleCode: string }
): Promise<{ liquidity: LiquidityDistribution; tasks: OwnerTasks }> {
  return { liquidity: await getLiquidityDistribution(db, propertyId), tasks: await getOwnerTasks(db, propertyId, user) };
}
