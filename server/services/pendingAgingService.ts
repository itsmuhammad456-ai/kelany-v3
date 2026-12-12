import { getSetting } from './fxService.ts';
import type { Db } from '../db/database.ts';
import { daysBetween, propertyTimezone, todayInPropertyTimezone, utcTimestampToTimezoneDate } from './collectionService.ts';
import { emitNotification, type NotificationType } from './notificationService.ts';
import { roundMoney } from '../utils/crypto.ts';

/**
 * Pending-aging escalation (program item 17, GAP §17 — V2's "pending
 * alerts after 2 days and 5 days").
 *
 * v3 already ages COLLECTIONS (migration 034: per-day installments,
 * overdue rows, manager alert) and already notifies on a NEW pending
 * approval (approvalService emits APPROVAL_PENDING at creation) — but
 * a pending request that simply sits undecided had NO time-graded
 * follow-up. These two tiers close that gap, on top of the existing
 * notification machinery (emitNotification + the digest hook, no new
 * mechanism, no scheduler — the server has none; the digest runs on
 * login / Front Desk open, see notificationDigests):
 *
 * - Tier 1 — after `tier1Days` (default 2): a reminder to the person
 *   responsible for the transaction — the employee who recorded it
 *   (requested_by). He is the one who can chase it or withdraw it.
 * - Tier 2 — after `tier2Days` (default 5): a higher alert to the
 *   hotel manager / system admin (error severity, phone push via the
 *   routing matrix), because a request undecided for 5 days needs a
 *   manager's eyes, not another nudge to the recorder.
 *
 * AGE: whole calendar days from the request's creation date
 * (requested_at, UTC) converted into the PROPERTY timezone, to
 * "today" in the property timezone — the same "today" the digests
 * use. A request created today is age 0; created yesterday, age 1.
 *
 * ONCE-ONLY: each tier fires at most once per request. The claim is
 * recorded in pending_aging_escalations (migration 048) BEFORE the
 * emit (INSERT ... ON CONFLICT DO NOTHING on the UNIQUE key) so two concurrent digest
 * runs cannot double-send; if the emit itself fails the claim row is
 * removed so a later run retries. A decided request leaves
 * PENDING_APPROVAL and is never picked up again, and a tier whose
 * threshold was already passed when first checked still fires — age
 * is judged at check time, so a 6-day-old request fires tier 1 AND
 * tier 2 on the same run (each recorded separately).
 *
 * SETTINGS (KV, management-owned, defaults 2 / 5):
 * - pending_aging_enabled '1'|'0' — master switch (off = no tier fires).
 * - pending_aging_tier1_days / pending_aging_tier2_days — whole days,
 *   0 = that tier off. Validated in settingsService (0..30, and
 *   tier2 > tier1 when both are on).
 */

export interface PendingAgingSettings {
  enabled: boolean;
  tier1Days: number;
  tier2Days: number;
}

export const PENDING_AGING_DEFAULTS = { enabled: true, tier1Days: 2, tier2Days: 5 } as const;

function clampDays(raw: string, fallback: number): number {
  const n = Math.round(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(30, Math.max(0, n));
}

export async function getPendingAgingSettings(db: Db, propertyId: number): Promise<PendingAgingSettings> {
  const enabled = await getSetting(db, propertyId, 'pending_aging_enabled', '1') !== '0';
  return {
    enabled,
    tier1Days: clampDays(await getSetting(db, propertyId, 'pending_aging_tier1_days', '2'), 2),
    tier2Days: clampDays(await getSetting(db, propertyId, 'pending_aging_tier2_days', '5'), 5)
  };
}

/** Arabic day-count after «منذ»: 1 يوم واحد / يومين / 3 أيام / 11 يومًا. */
export function daysAr(n: number): string {
  if (n === 1) return 'يوم واحد';
  if (n === 2) return 'يومين';
  if (n >= 3 && n <= 10) return `${n} أيام`;
  return `${n} يومًا`;
}

const OPERATION_TYPE_LABELS: Record<string, string> = {
  PAYMENT_RECEIPT: 'دفعة',
  REFUND: 'استرداد',
  EXPENSE: 'مصروف',
  EXPENSE_PAYMENT: 'صرف مصروف',
  CASH_ADJUSTMENT: 'تسوية خزنة',
  CURRENCY_EXCHANGE: 'تحويل عملة',
  MANUAL_JOURNAL: 'قيد يدوي',
  INVOICE_VOID: 'إلغاء فاتورة',
  BOOKING_CANCEL_FEE: 'رسوم إلغاء حجز',
  EXCEPTIONAL_DISCOUNT: 'خصم استثنائي',
  RATE_OVERRIDE: 'تجاوز سعر الغرفة',
  FB_ORDER_DISCOUNT: 'خصم بوفيه',
  SALARY_ADVANCE: 'سلفة راتب',
  PAYROLL_RUN: 'مسير رواتب',
  LEAVE_REQUEST: 'طلب إجازة',
  PROFIT_DISTRIBUTION: 'توزيع أرباح',
  PARTNER_WITHDRAWAL: 'سحب أرباح شريك'
};

export function pendingOperationLabel(op: string): string {
  return OPERATION_TYPE_LABELS[op] || op || 'طلب';
}

interface PendingRequestRow {
  id: number;
  request_number: string;
  operation_type: string;
  amount: number;
  currency: string;
  reason: string;
  requested_by: number;
  requested_at: string;
  requester_name: string;
}

export interface PendingAgingResult {
  /** Notification types that fired on this run (for the digest's `created`). */
  created: string[];
  tier1Count: number;
  tier2Count: number;
}

/**
 * Run both tiers for one property. Idempotent and once-only per
 * (request, tier) — safe to call from every digest run.
 */
export async function runPendingAgingEscalations(
  db: Db,
  propertyId: number,
  todayOverride?: string
): Promise<PendingAgingResult> {
  const result: PendingAgingResult = { created: [], tier1Count: 0, tier2Count: 0 };
  const settings = await getPendingAgingSettings(db, propertyId);
  if (!settings.enabled) return result;
  if (settings.tier1Days <= 0 && settings.tier2Days <= 0) return result;

  const today = todayOverride || await todayInPropertyTimezone(db, propertyId);
  const timezone = await propertyTimezone(db, propertyId);

  const rows = await db
    .prepare(
      `SELECT ar.id, ar.request_number, ar.operation_type, ar.amount, ar.currency,
              ar.reason, ar.requested_by, ar.requested_at,
              COALESCE(u.full_name, '') AS requester_name
       FROM approval_requests ar
       LEFT JOIN users u ON u.id = ar.requested_by
       WHERE ar.property_id = ? AND ar.status = 'PENDING_APPROVAL'
       ORDER BY ar.requested_at ASC`
    )
    .all(propertyId) as unknown as PendingRequestRow[];

  for (const r of rows) {
    const requestedDate = utcTimestampToTimezoneDate(r.requested_at, timezone);
    if (!requestedDate) continue;
    const ageDays = daysBetween(requestedDate, today);
    if (ageDays < 0) continue;

    const tiers: Array<{ tier: 1 | 2; threshold: number }> = [];
    if (settings.tier1Days > 0 && ageDays >= settings.tier1Days) tiers.push({ tier: 1, threshold: settings.tier1Days });
    if (settings.tier2Days > 0 && ageDays >= settings.tier2Days) tiers.push({ tier: 2, threshold: settings.tier2Days });

    for (const { tier } of tiers) {
      // Claim first (UNIQUE key): only the caller whose INSERT lands
      // owns this (request, tier). A concurrent digest run's INSERT is
      // ignored and it skips the emit — no double-send, ever.
      const claim = await db
        .prepare(
          `INSERT INTO pending_aging_escalations (property_id, approval_request_id, tier)
           VALUES (?, ?, ?) ON CONFLICT DO NOTHING`
        )
        .run(propertyId, r.id, tier);
      if (claim.changes === 0) continue;

      const type: NotificationType = tier === 1 ? 'PENDING_AGING_TIER1' : 'PENDING_AGING_TIER2';
      const label = pendingOperationLabel(r.operation_type);
      const amount = `${roundMoney(Number(r.amount || 0))} ${r.currency || 'EGP'}`;
      const who = r.requester_name ? ` — سجّلها ${r.requester_name}` : '';
      try {
        const ids = await emitNotification(db, {
          propertyId,
          type,
          severity: tier === 1 ? 'warning' : 'error',
          audience:
            tier === 1
              ? { userId: r.requested_by }
              : // Tier 2 targets HOTEL_MANAGER only — never
                // ['HOTEL_MANAGER', 'SYSTEM_ADMIN']: the visibility
                // bridge (notificationVisibilityClause) already shows
                // a HOTEL_MANAGER-targeted row to SYSTEM_ADMIN
                // viewers too, so two role rows would render as TWO
                // bell rows for the same escalation. No existing
                // notification targets both roles together, for
                // exactly this reason. Phone push goes to the hotel
                // manager's devices ('both' in the routing matrix);
                // the system admin sees the same single row in the bell.
                { roleCode: 'HOTEL_MANAGER' },
          titleAr:
            tier === 1
              ? `معاملة معلّقة منذ ${daysAr(ageDays)} (${r.request_number})`
              : `تصعيد: معاملة معلّقة منذ ${daysAr(ageDays)} (${r.request_number})`,
          titleEn:
            tier === 1
              ? `Pending transaction for ${ageDays} day(s) (${r.request_number})`
              : `Escalation: transaction pending ${ageDays} day(s) (${r.request_number})`,
          bodyAr:
            tier === 1
              ? `${label} بقيمة ${amount} ما زالت بانتظار الاعتماد منذ ${daysAr(ageDays)}${who} — تابعها أو اسحبها من مركز الاعتمادات.`
              : `${label} بقيمة ${amount} بلا قرار منذ ${daysAr(ageDays)}${who} — تحتاج قرار مدير في مركز الاعتمادات.`,
          bodyEn:
            tier === 1
              ? `${label} of ${amount} still awaiting approval for ${ageDays} day(s)${who} — follow it up or withdraw it from the Approvals Center.`
              : `${label} of ${amount} undecided for ${ageDays} day(s)${who} — needs a manager decision in the Approvals Center.`,
          linkRoute: '/approvals',
          entityType: 'APPROVAL_REQUEST',
          entityId: r.id,
          data: {
            approvalId: r.id,
            requestNumber: r.request_number,
            operationType: r.operation_type,
            amount: roundMoney(Number(r.amount || 0)),
            currency: r.currency || 'EGP',
            tier,
            ageDays,
            requestedAt: r.requested_at
          },
          dedupKey: `PENDING_AGING_T${tier}:${r.request_number}`
        });
        const notificationId = ids.length > 0 ? ids[0] : null;
        await db.prepare(
          'UPDATE pending_aging_escalations SET notification_id = ? WHERE property_id = ? AND approval_request_id = ? AND tier = ?'
        ).run(notificationId, propertyId, r.id, tier);
        if (tier === 1) {
          result.tier1Count += 1;
          if (!result.created.includes('PENDING_AGING_TIER1')) result.created.push('PENDING_AGING_TIER1');
        } else {
          result.tier2Count += 1;
          if (!result.created.includes('PENDING_AGING_TIER2')) result.created.push('PENDING_AGING_TIER2');
        }
      } catch (err) {
        // Emit failed: release the claim so a later digest run retries
        // instead of silently losing this tier for this request.
        await db.prepare(
          'DELETE FROM pending_aging_escalations WHERE property_id = ? AND approval_request_id = ? AND tier = ?'
        ).run(propertyId, r.id, tier);
        console.error('[pending-aging] emit failed:', err instanceof Error ? err.message : err);
      }
    }
  }
  return result;
}
