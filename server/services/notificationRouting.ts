import type { NotificationType } from './notificationService.ts';

/**
 * Default push-routing matrix (notifications track 038).
 *
 * One row per (role, type): channel 'both' = bell + phone push,
 * 'bell' = in-app bell only, 'push' = phone push only (valid value,
 * no role uses it by default). Any (type, role) pair with no stored
 * row in notification_routing_rules falls back to 'bell' — the
 * DEFAULT_ROUTING array below is the full explicit matrix, used both
 * to seed the table in migration 038 and to resolve the effective
 * channel wherever a stored row is missing.
 *
 * Roles covered: HOTEL_MANAGER / SYSTEM_ADMIN (same matrix),
 * FRONT_DESK_MANAGER, RECEPTIONIST. Other roles have no seeded rows
 * and therefore get 'bell' for every type.
 */

export type RoutingChannel = 'bell' | 'push' | 'both';

export const ROUTING_CHANNELS: RoutingChannel[] = ['bell', 'push', 'both'];

/** Every catalog code, in one place, so routing stays in sync. */
export const NOTIFICATION_TYPES: NotificationType[] = [
  'APPROVAL_PENDING',
  'APPROVAL_DECIDED',
  'EXCHANGE_AWAITING_APPROVAL',
  'EXPENSE_AWAITING_APPROVAL',
  'ARRIVALS_TODAY',
  'DEPARTURES_TODAY',
  'OVERDUE_CHECKOUT',
  'CHECKED_OUT_WITH_BALANCE',
  'CHECKED_OUT_WITH_PENDING',
  'DEPOSIT_UNPAID',
  'COLLECTION_DUE_TODAY',
  'COLLECTION_OVERDUE',
  'LOW_STOCK',
  'PURCHASE_REQUESTED',
  'PURCHASE_DECIDED',
  'CASH_SHORTAGE',
  'SHIFT_HANDOVER_SUBMITTED',
  'SHIFT_OPENED',
  'SHIFT_CLOSED',
  'SHIFT_RECEIVED',
  'FX_STALE',
  'NEW_BOOKING',
  'ROOM_READY_CLEANING',
  'NO_SHOW',
  'MORNING_BRIEFING',
  'ADVANCE_REQUESTED',
  'ADVANCE_DECIDED',
  'PAYROLL_AWAITING_APPROVAL',
  'PAYROLL_APPROVED',
  'PAYROLL_PAID',
  'PAYROLL_REJECTED',
  'PROFIT_DISTRIBUTION_AWAITING_APPROVAL',
  'PROFIT_DISTRIBUTION_DECIDED',
  'PARTNER_WITHDRAWAL_AWAITING_APPROVAL',
  'PARTNER_WITHDRAWAL_DECIDED',
  'LEAVE_REQUESTED',
  'LEAVE_DECIDED',
  'HR_ATTENDANCE_MISSING_CHECKOUT',
  'RATE_OVERRIDE_AWAITING_APPROVAL',
  'PENDING_AGING_TIER1',
  'PENDING_AGING_TIER2',
  'TENTATIVE_DEADLINE_WARNING',
  'TENTATIVE_EXPIRED',
  'GUEST_REVIEW_LOW',
  'GUEST_SERVICE_REQUEST',
  'GUEST_SOS',
  'SYSTEM',
  'APPROVAL',
  'INVENTORY',
  'RESERVATION',
  'HOUSEKEEPING'
];

export interface RoutingRule {
  roleCode: string;
  type: NotificationType;
  channel: RoutingChannel;
}

/** Types that push to the manager's phone (both) — everything else bell. */
const MANAGER_BOTH: NotificationType[] = [
  'COLLECTION_OVERDUE',
  'APPROVAL_PENDING',
  'EXCHANGE_AWAITING_APPROVAL',
  'EXPENSE_AWAITING_APPROVAL',
  'RATE_OVERRIDE_AWAITING_APPROVAL',
  'ADVANCE_REQUESTED',
  'PAYROLL_AWAITING_APPROVAL',
  'PROFIT_DISTRIBUTION_AWAITING_APPROVAL',
  'PARTNER_WITHDRAWAL_AWAITING_APPROVAL',
  'LEAVE_REQUESTED',
  'CASH_SHORTAGE',
  'SHIFT_HANDOVER_SUBMITTED',
  'SHIFT_CLOSED',
  'CHECKED_OUT_WITH_BALANCE',
  'CHECKED_OUT_WITH_PENDING',
  'DEPOSIT_UNPAID',
  'OVERDUE_CHECKOUT',
  // Pending-aging tier 2 (item 17, GAP §17): the 5-day manager
  // escalation pushes to the manager's phone; tier 1 is a bell-only
  // nudge to the requester, never a phone push.
  'PENDING_AGING_TIER2',
  // Tentative deadline (batch C): the warning must reach the manager's
  // phone in time to confirm, and an auto-release / payment-blocked
  // expiry is never a silent event.
  'TENTATIVE_DEADLINE_WARNING',
  'TENTATIVE_EXPIRED',
  // A low guest rating must reach the manager's phone while the guest
  // can still be called back — bell-only would bury it.
  'GUEST_REVIEW_LOW',
  // A guest SOS from the portal QR must reach the manager's phone now.
  'GUEST_SOS'
];

/** Types that push to the front-desk manager's phone. */
const FRONT_DESK_MANAGER_BOTH: NotificationType[] = [
  'GUEST_SOS',
  'GUEST_REVIEW_LOW',
  'TENTATIVE_DEADLINE_WARNING',
  'TENTATIVE_EXPIRED',
  'COLLECTION_DUE_TODAY',
  'COLLECTION_OVERDUE',
  'APPROVAL_PENDING',
  'SHIFT_HANDOVER_SUBMITTED',
  'CHECKED_OUT_WITH_BALANCE',
  'CHECKED_OUT_WITH_PENDING',
  'OVERDUE_CHECKOUT'
];

/** Types that push to the receptionist's phone. */
const RECEPTIONIST_BOTH: NotificationType[] = [
  'GUEST_SOS',
  'TENTATIVE_DEADLINE_WARNING',
  'TENTATIVE_EXPIRED',
  'COLLECTION_DUE_TODAY',
  'CHECKED_OUT_WITH_BALANCE',
  'OVERDUE_CHECKOUT'
];

function buildMatrix(): RoutingRule[] {
  const rules: RoutingRule[] = [];
  const sets: Array<{ roleCode: string; both: NotificationType[] }> = [
    { roleCode: 'SYSTEM_ADMIN', both: MANAGER_BOTH },
    { roleCode: 'HOTEL_MANAGER', both: MANAGER_BOTH },
    { roleCode: 'FRONT_DESK_MANAGER', both: FRONT_DESK_MANAGER_BOTH },
    { roleCode: 'RECEPTIONIST', both: RECEPTIONIST_BOTH }
  ];
  for (const { roleCode, both } of sets) {
    const bothSet = new Set<string>(both);
    for (const type of NOTIFICATION_TYPES) {
      rules.push({ roleCode, type, channel: bothSet.has(type) ? 'both' : 'bell' });
    }
  }
  return rules;
}

/** Full explicit default matrix (4 roles × all catalog types). */
export const DEFAULT_ROUTING: RoutingRule[] = buildMatrix();

/** Default channel for one (role, type) pair — 'bell' when unlisted. */
export function getDefaultChannel(roleCode: string, type: string): RoutingChannel {
  const found = DEFAULT_ROUTING.find((r) => r.roleCode === roleCode && r.type === type);
  return found ? found.channel : 'bell';
}
