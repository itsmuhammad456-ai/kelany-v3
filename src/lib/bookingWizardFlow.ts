// Booking-wizard flow helpers (Muhammad, 2026-12-19): payment belongs
// AFTER the booking is created, never as a step that blocks or crowds
// creation. These pure helpers decide what the success screen offers
// and validate the few numbers a busy receptionist can mistype.

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Hotel-default deposit suggestion, offered only on the post-booking
 *  success screen as a prefilled (editable) collection amount. */
export function suggestedDepositAmount(total: number, depositPercent: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  if (!Number.isFinite(depositPercent) || depositPercent <= 0) return 0;
  return Math.min(round2(total), round2((total * Math.min(depositPercent, 100)) / 100));
}

/** Offer «تحصيل دفعة الآن» after creation only when money is actually
 *  collectable at the desk: a real guest due, the desk may record
 *  payments, and the channel is not the one collecting (a
 *  channel-collected booking is a receivable from the channel, never
 *  guest debt — collecting it at the desk would double-count). */
export function shouldOfferCollection(args: {
  guestDue: number;
  channelCollected: boolean;
  canRecordPayment: boolean;
}): boolean {
  return args.guestDue > 0.005 && !args.channelCollected && args.canRecordPayment;
}

/** Total selected-room capacity vs the requested guest count.
 *  Returns the shortfall (0 when the selection fits). Undersized
 *  selections stay bookable (reception may add a bed / split guests),
 *  but never silently. */
export function capacityShortfall(guestCount: number, selectedCapacities: number[]): number {
  const wanted = Math.max(1, Math.floor(guestCount) || 1);
  const capacity = selectedCapacities.reduce((acc, c) => acc + Math.max(0, Math.floor(c) || 0), 0);
  return Math.max(0, wanted - capacity);
}

/** Clamp per-room occupancy typed under pressure: at least 1 adult,
 *  children never negative, both whole numbers with sane ceilings. */
export function clampOccupancy(adults: number, children: number): { adults: number; children: number } {
  return {
    adults: Math.min(20, Math.max(1, Math.floor(adults) || 1)),
    children: Math.min(20, Math.max(0, Math.floor(children) || 0)),
  };
}

export type DiscountProblem = 'PERCENT_OVER_100' | 'FIXED_OVER_TOTAL' | 'NEGATIVE' | null;

/** A mistyped discount must be caught in the wizard, not discovered
 *  as a zero-total booking afterwards. */
export function discountProblem(
  discountType: 'NONE' | 'PERCENT' | 'FIXED',
  discountValue: number,
  grossTotal: number,
): DiscountProblem {
  if (discountType === 'NONE') return null;
  if (!Number.isFinite(discountValue) || discountValue < 0) return 'NEGATIVE';
  if (discountType === 'PERCENT' && discountValue > 100) return 'PERCENT_OVER_100';
  if (discountType === 'FIXED' && discountValue > grossTotal + 0.005) return 'FIXED_OVER_TOTAL';
  return null;
}
