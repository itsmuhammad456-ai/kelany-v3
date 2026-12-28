import type { AuthUser } from '../middleware/auth.ts';
import { deferAfterCommit, type Db } from '../db/database.ts';
import { broadcastNotification } from '../ws.ts';
import { processPushOutbox } from './pushService.ts';
import { nowSql } from './hrService.ts';

/**
 * Notification service (notifications v2) — the ONE emit API other
 * pages/services call. Wraps the original createNotification (kept as
 * a thin alias in server/middleware/auth.ts) with:
 * - typed catalog codes in `category` (no free-text categories),
 * - severity validated against the catalog (SQLite cannot add a CHECK
 *   with ALTER TABLE, so this is the enforcement point),
 * - multi-role audiences (one row per role),
 * - dedup keys: a re-fire while the row is still unread updates it in
 *   place; a re-fire after it was read releases the old row's key and
 *   inserts a fresh row (the user dismissed it, the problem persists),
 * - full-row WebSocket payload, audience-scoped (see ws.ts).
 *
 * Rules: emit at the service layer, never in a route handler; emit
 * inside the same DB transaction as the business write where the
 * event is transactional; never emit inside a read/GET; never put PII
 * beyond guest name + room in a body.
 */

export type NotificationType =
  | 'APPROVAL_PENDING'
  | 'APPROVAL_DECIDED'
  | 'EXCHANGE_AWAITING_APPROVAL'
  | 'EXPENSE_AWAITING_APPROVAL'
  | 'ARRIVALS_TODAY'
  | 'DEPARTURES_TODAY'
  | 'OVERDUE_CHECKOUT'
  | 'CHECKED_OUT_WITH_BALANCE'
  | 'CHECKED_OUT_WITH_PENDING'
  | 'DEPOSIT_UNPAID'
  | 'COLLECTION_DUE_TODAY'
  | 'COLLECTION_OVERDUE'
  | 'LOW_STOCK'
  | 'PURCHASE_REQUESTED'
  | 'PURCHASE_DECIDED'
  | 'CASH_SHORTAGE'
  | 'SHIFT_HANDOVER_SUBMITTED'
  | 'SHIFT_OPENED'
  | 'SHIFT_CLOSED'
  | 'SHIFT_RECEIVED'
  | 'FX_STALE'
  | 'NEW_BOOKING'
  | 'ROOM_READY_CLEANING'
  | 'NO_SHOW'
  | 'MORNING_BRIEFING'
  | 'ADVANCE_REQUESTED'
  | 'ADVANCE_DECIDED'
  | 'PAYROLL_AWAITING_APPROVAL'
  | 'PAYROLL_APPROVED'
  | 'PAYROLL_PAID'
  | 'PAYROLL_REJECTED'
  | 'PROFIT_DISTRIBUTION_AWAITING_APPROVAL'
  | 'PROFIT_DISTRIBUTION_DECIDED'
  | 'PARTNER_WITHDRAWAL_AWAITING_APPROVAL'
  | 'PARTNER_WITHDRAWAL_DECIDED'
  | 'LEAVE_REQUESTED'
  | 'LEAVE_DECIDED'
  | 'HR_ATTENDANCE_MISSING_CHECKOUT'
  | 'RATE_OVERRIDE_AWAITING_APPROVAL'
  | 'PENDING_AGING_TIER1'
  | 'PENDING_AGING_TIER2'
  | 'TENTATIVE_DEADLINE_WARNING'
  | 'TENTATIVE_EXPIRED'
  | 'GUEST_REVIEW_LOW'
  | 'GUEST_SERVICE_REQUEST'
  | 'GUEST_SOS'
  | 'GUEST_CALL'
  | 'SYSTEM'
  // Legacy codes still present in old rows / old call sites.
  | 'APPROVAL'
  | 'INVENTORY'
  | 'RESERVATION'
  | 'HOUSEKEEPING';

export type NotificationSeverity = 'info' | 'warning' | 'error' | 'success';

const SEVERITIES: NotificationSeverity[] = ['info', 'warning', 'error', 'success'];

/** Default severity per catalog type (error = money/guest at risk). */
const DEFAULT_SEVERITY: Record<string, NotificationSeverity> = {
  APPROVAL_PENDING: 'warning',
  APPROVAL_DECIDED: 'success',
  EXCHANGE_AWAITING_APPROVAL: 'warning',
  EXPENSE_AWAITING_APPROVAL: 'warning',
  ARRIVALS_TODAY: 'info',
  DEPARTURES_TODAY: 'info',
  OVERDUE_CHECKOUT: 'warning',
  CHECKED_OUT_WITH_BALANCE: 'error',
  CHECKED_OUT_WITH_PENDING: 'warning',
  DEPOSIT_UNPAID: 'warning',
  COLLECTION_DUE_TODAY: 'warning',
  COLLECTION_OVERDUE: 'error',
  LOW_STOCK: 'warning',
  PURCHASE_REQUESTED: 'warning',
  PURCHASE_DECIDED: 'success',
  CASH_SHORTAGE: 'error',
  SHIFT_HANDOVER_SUBMITTED: 'warning',
  SHIFT_OPENED: 'info',
  SHIFT_CLOSED: 'warning',
  SHIFT_RECEIVED: 'success',
  ADVANCE_REQUESTED: 'warning',
  ADVANCE_DECIDED: 'success',
  RATE_OVERRIDE_AWAITING_APPROVAL: 'warning',
  PAYROLL_AWAITING_APPROVAL: 'warning',
  PAYROLL_APPROVED: 'success',
  PAYROLL_PAID: 'success',
  PAYROLL_REJECTED: 'error',
  PROFIT_DISTRIBUTION_AWAITING_APPROVAL: 'warning',
  PROFIT_DISTRIBUTION_DECIDED: 'success',
  PARTNER_WITHDRAWAL_AWAITING_APPROVAL: 'warning',
  PARTNER_WITHDRAWAL_DECIDED: 'success',
  LEAVE_REQUESTED: 'warning',
  LEAVE_DECIDED: 'success',
  HR_ATTENDANCE_MISSING_CHECKOUT: 'warning',
  PENDING_AGING_TIER1: 'warning',
  PENDING_AGING_TIER2: 'error',
  TENTATIVE_DEADLINE_WARNING: 'warning',
  TENTATIVE_EXPIRED: 'error',
  GUEST_REVIEW_LOW: 'warning',
  GUEST_SERVICE_REQUEST: 'info',
  GUEST_SOS: 'error',
  FX_STALE: 'warning',
  NEW_BOOKING: 'info',
  ROOM_READY_CLEANING: 'info',
  NO_SHOW: 'warning',
  MORNING_BRIEFING: 'info',
  SYSTEM: 'info',
  APPROVAL: 'warning',
  INVENTORY: 'warning',
  RESERVATION: 'info',
  HOUSEKEEPING: 'info'
};

export type NotificationAudience =
  | { userId: number }
  | { roleCode: string }
  | { roleCodes: string[] }
  | { broadcast: true };

export interface EmitNotificationParams {
  propertyId: number;
  /** Catalog code (§2.2), not free text. */
  type: NotificationType;
  severity?: NotificationSeverity;
  audience: NotificationAudience;
  titleAr: string;
  titleEn: string;
  bodyAr: string;
  bodyEn: string;
  linkRoute?: string;
  entityType?: string;
  entityId?: string | number;
  /** Deep-link payload, stored as data_json. */
  data?: Record<string, unknown>;
  /** Required for repeatable triggers (low stock, digests). */
  dedupKey?: string;
  /** Digest rows: +48h. NULL = keep. */
  expiresAt?: string;
  actionLabelAr?: string;
  actionLabelEn?: string;
}

interface AudienceTarget {
  userId: number | null;
  roleCode: string | null;
}

function resolveAudience(audience: NotificationAudience): AudienceTarget[] {
  if ('userId' in audience) return [{ userId: audience.userId, roleCode: null }];
  if ('roleCode' in audience) return [{ userId: null, roleCode: audience.roleCode }];
  if ('roleCodes' in audience) {
    return audience.roleCodes.map((roleCode) => ({ userId: null, roleCode }));
  }
  return [{ userId: null, roleCode: null }];
}

export interface NotificationRow {
  id: number;
  property_id: number;
  user_id: number | null;
  target_role_code: string | null;
  category: string;
  severity: string;
  title_ar: string;
  title_en: string;
  body_ar: string;
  body_en: string;
  link_route: string;
  entity_type: string;
  entity_id: string;
  is_read: number;
  read_at: string | null;
  dedup_key: string | null;
  data_json: string;
  expires_at: string | null;
  action_label_ar: string;
  action_label_en: string;
  created_at: string;
}

/**
 * Enqueue one push_outbox row for a notification, inside the same
 * (possibly outer) transaction as the notification write — if the
 * business write rolls back, the outbox row rolls back with it.
 * Guarded: if the push tables are missing (pre-038 DB), the bell
 * notification still stands and push is silently skipped.
 */
async function enqueuePush(
  db: Db, propertyId: number, notificationId: number, opts: { refresh?: boolean } = {}
): Promise<void> {
  try {
    if (opts.refresh) {
      // Dedup refresh of an already-open notification updates the bell
      // in place — it must not re-push the phone on every re-emit
      // (digest-on-login would otherwise flood the manager).
      const existing = await db
        .prepare('SELECT id FROM push_outbox WHERE notification_id = ? LIMIT 1')
        .get(notificationId);
      if (existing) return;
    }
    await db.prepare('INSERT INTO push_outbox (property_id, notification_id) VALUES (?, ?)').run(
      propertyId,
      notificationId
    );
  } catch {
    // Push is an add-on: never break the bell notification.
  }
}

/**
 * Schedule one non-blocking outbox drain per emit call (not per row).
 * Disabled when KELANY_DISABLE_PUSH_DRAIN=1 (tests drain manually
 * with a fake sender so the real web-push sender never races them).
 */
function schedulePushDrain(db: Db): void {
  if (process.env.KELANY_DISABLE_PUSH_DRAIN === '1') return;
  // QA 2026-12-26: drain only after COMMIT — inside the transaction
  // the outbox row is invisible to the pool connection on Postgres
  // (push silently delayed to the next drain) and a rollback must
  // never push. Outside a transaction this runs immediately.
  deferAfterCommit(() => setImmediate(async () => {
    await processPushOutbox(db).catch((err) => {
      console.error('[push] outbox drain failed:', err instanceof Error ? err.message : err);
    });
  }));
}
export async function emitNotification(db: Db, params: EmitNotificationParams): Promise<number[]> {
  const severity: NotificationSeverity =
    params.severity && SEVERITIES.includes(params.severity)
      ? params.severity
      : DEFAULT_SEVERITY[params.type] || 'info';
  const dataJson = JSON.stringify(params.data || {});
  const ids: number[] = [];

  for (const target of resolveAudience(params.audience)) {
    // The stored dedup key is scoped per audience target: the same
    // logical event (e.g. LOW_STOCK:42) is one open row per role, and
    // the unique index is (property_id, dedup_key).
    const storedKey = params.dedupKey
      ? `${params.dedupKey}:${target.userId != null ? `U${target.userId}` : target.roleCode ? `R${target.roleCode}` : 'ALL'}`
      : null;

    if (storedKey) {
      const existing = await db
        .prepare(
          'SELECT id, is_read, read_at FROM notifications WHERE property_id = ? AND dedup_key = ?'
        )
        .get(params.propertyId, storedKey) as { id: number; is_read: number; read_at: string | null } | undefined;
      if (existing && !existing.is_read) {
        // Still open: refresh the row in place (newest numbers, newest
        // timestamp) instead of stacking a duplicate.
        await db.prepare(
          `UPDATE notifications
           SET title_ar = ?, title_en = ?, body_ar = ?, body_en = ?,
               severity = ?, link_route = ?, entity_type = ?, entity_id = ?,
               data_json = ?, expires_at = ?, action_label_ar = ?, action_label_en = ?,
               created_at = ?
           WHERE id = ?`
        ).run(
          params.titleAr,
          params.titleEn,
          params.bodyAr,
          params.bodyEn,
          severity,
          params.linkRoute || '',
          params.entityType || '',
          params.entityId !== undefined ? String(params.entityId) : '',
          dataJson,
          params.expiresAt ?? null,
          params.actionLabelAr || '',
          params.actionLabelEn || '',
          nowSql(),
          existing.id
        );
        const row = await db.prepare('SELECT * FROM notifications WHERE id = ?').get(existing.id) as unknown as NotificationRow;
        broadcastNotification(params.propertyId, target, row as unknown as Record<string, unknown>);
        await enqueuePush(db, params.propertyId, existing.id, { refresh: true });
        ids.push(existing.id);
        continue;
      }
      if (existing && existing.is_read) {
        // The user already dismissed it and the problem persists: free
        // the key on the old (kept for history) row so a fresh row can
        // take the same logical key.
        await db.prepare('UPDATE notifications SET dedup_key = NULL WHERE id = ?').run(existing.id);
      }
    }

    const res = await db
      .prepare(
        `INSERT INTO notifications (
          property_id, user_id, target_role_code, category, severity, title_ar, title_en,
          body_ar, body_en, link_route, entity_type, entity_id,
          dedup_key, data_json, expires_at, action_label_ar, action_label_en
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        params.propertyId,
        target.userId,
        target.roleCode,
        params.type,
        severity,
        params.titleAr,
        params.titleEn,
        params.bodyAr,
        params.bodyEn,
        params.linkRoute || '',
        params.entityType || '',
        params.entityId !== undefined ? String(params.entityId) : '',
        storedKey,
        dataJson,
        params.expiresAt ?? null,
        params.actionLabelAr || '',
        params.actionLabelEn || ''
      );
    const id = Number(res.lastInsertRowid);
    const row = await db.prepare('SELECT * FROM notifications WHERE id = ?').get(id) as unknown as NotificationRow;
    broadcastNotification(params.propertyId, target, row as unknown as Record<string, unknown>);
    await enqueuePush(db, params.propertyId, id);
    ids.push(id);
  }

  if (ids.length > 0) schedulePushDrain(db);
  return ids;
}

/** Categories that are approval-pending rows (role-targeted, user_id NULL). */
const APPROVAL_PENDING_CATEGORIES = [
  'APPROVAL',
  'APPROVAL_PENDING',
  'EXCHANGE_AWAITING_APPROVAL',
  'EXPENSE_AWAITING_APPROVAL',
  'ADVANCE_REQUESTED',
  'PAYROLL_AWAITING_APPROVAL',
  'LEAVE_REQUESTED',
  'PURCHASE_REQUESTED'
];

/**
 * Routing rules (§2.3) as one SQL fragment for the read endpoints.
 * A user sees a row when it targets them, their role, a hotel-wide
 * broadcast, OR:
 * - the row targets HOTEL_MANAGER/SYSTEM_ADMIN and the viewer is a
 *   HOTEL_MANAGER/SYSTEM_ADMIN (they see each other's rows), OR
 * - the row is a pending-approval row and the viewer holds
 *   `approvals.decide` (a FRONT_DESK_MANAGER who can decide approvals
 *   sees them even when the rule names HOTEL_MANAGER).
 * Every clause keeps `property_id = ?` first; nothing leaks across
 * properties. Decided rows (user_id set) are never exposed by the
 * permission clause — only the requester sees their own decision.
 */
export function notificationVisibilityClause(user: AuthUser): { clause: string; params: (string | number)[] } {
  const canDecide = user.permissions.includes('approvals.decide') ? 1 : 0;
  const clause = `(user_id = ? OR target_role_code = ? OR (user_id IS NULL AND target_role_code IS NULL)
    OR (target_role_code IN ('HOTEL_MANAGER', 'SYSTEM_ADMIN') AND ? IN ('HOTEL_MANAGER', 'SYSTEM_ADMIN'))
    OR (user_id IS NULL AND category IN (${APPROVAL_PENDING_CATEGORIES.map(() => '?').join(', ')}) AND ? = 1))`;
  return {
    clause,
    params: [user.id, user.roleCode, user.roleCode, ...APPROVAL_PENDING_CATEGORIES, canDecide]
  };
}

/** Same visibility, as a full WHERE fragment (property first). */
export function notificationVisibilityWhere(user: AuthUser): { where: string; params: (string | number)[] } {
  const { clause, params } = notificationVisibilityClause(user);
  return { where: `property_id = ? AND ${clause}`, params: [user.propertyId, ...params] };
}
