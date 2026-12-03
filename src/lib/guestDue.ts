/**
 * "محصّل بانتظار التأكيد" — the guest-account rule.
 *
 * A payment recorded for a guest COUNTS as collected on the guest's
 * account the moment it is recorded; manager approval is a separate
 * internal step and never blocks the guest's balance, the pay button,
 * or check-out. The OFFICIAL / accounting due (`balanceDue`) still
 * counts approved payments only and stays untouched wherever money is
 * reported (cash totals, manager money strip, shift envelope).
 *
 * Contract fields (`guestDue`, `pendingCoveredDue`) are optional here:
 * the server track lands them in parallel, so every helper falls back
 * to deriving the same numbers from `balanceDue - pendingApprovalAmount`
 * until the server sends them. Never compute a guest due from
 * `balanceDue` directly in a component — use `guestDueOf`.
 */

export interface GuestDueFinancials {
  balanceDue: number;
  pendingApprovalAmount?: number;
  /** Server contract: remaining on the guest = total − approved − pending. */
  guestDue?: number;
  /** Server contract: the part of the due covered by pending payments. */
  pendingCoveredDue?: number;
  /** Confirmed collected (approved − refunded). Falls back to approvedCollected. */
  netCollected?: number;
  approvedCollected?: number;
}

export const DUE_EPS = 0.01;

/** What the guest still owes — pending payments already count as collected. */
export function guestDueOf(f: GuestDueFinancials | null | undefined): number {
  if (!f) return 0;
  if (typeof f.guestDue === 'number') return Math.max(0, f.guestDue);
  return Math.max(0, (f.balanceDue || 0) - (f.pendingApprovalAmount || 0));
}

/** The part of the guest's due already covered by pending payments. */
export function pendingCoveredOf(f: GuestDueFinancials | null | undefined): number {
  if (!f) return 0;
  if (typeof f.pendingCoveredDue === 'number') return Math.max(0, f.pendingCoveredDue);
  return Math.max(0, Math.min(f.pendingApprovalAmount || 0, f.balanceDue || 0));
}

/** Confirmed money (approved − refunded) — the "مؤكد" line. */
export function confirmedCollectedOf(f: GuestDueFinancials | null | undefined): number {
  if (!f) return 0;
  if (typeof f.netCollected === 'number') return f.netCollected;
  return f.approvedCollected || 0;
}

/** True when the guest owes nothing more (pending may still await confirmation). */
export function isGuestSettled(f: GuestDueFinancials | null | undefined): boolean {
  return guestDueOf(f) <= DUE_EPS;
}

/** Check-out response warning (server contract): the stay checked out
 *  while its due was covered by pending payments only. */
export interface PendingWarning {
  amount: number;
  currency: string;
  count: number;
}
