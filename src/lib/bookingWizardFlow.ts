// Booking-wizard flow helpers (Muhammad, 2026-12-19): payment belongs
// AFTER the booking is created, never as a step that blocks or crowds
// creation. These pure helpers decide what the success screen offers
// and validate the few numbers a busy receptionist can mistype.

import { addDaysISO, diffDaysISO } from './dates.ts';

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

/** Quick-nights shortcuts on step 1 (ليلة / ليلتين / 3 ليالي / أسبوع):
 *  one tap sets check-out = check-in + N nights, timezone-safe. */
export const QUICK_NIGHT_OPTIONS = [1, 2, 3, 7] as const;

export function quickNightsCheckout(checkIn: string, nights: number): string {
  return addDaysISO(checkIn, Math.max(1, Math.floor(nights) || 1));
}

/** Which quick-nights button (if any) matches the current range. */
export function activeQuickNights(checkIn: string, checkOut: string): number | null {
  const n = diffDaysISO(checkIn, checkOut);
  return (QUICK_NIGHT_OPTIONS as readonly number[]).includes(n) ? n : null;
}

/** Extra beds per stay: whole number 0–10, the same bounds the server
 *  enforces (normalizeExtraBeds) — clamped here so the stepper can
 *  never send an invalid count. */
export function clampExtraBeds(beds: number): number {
  if (!Number.isFinite(beds)) return 0;
  return Math.min(10, Math.max(0, Math.floor(beds)));
}

/** Extra-bed line total for one stay: beds × price/night × nights,
 *  rounded to the piastre — the same formula the server snapshots
 *  (resolveExtraBed), so the wizard preview matches the saved folio. */
export function extraBedTotalFor(beds: number, pricePerNight: number, nights: number): number {
  const b = clampExtraBeds(beds);
  if (b === 0 || !Number.isFinite(pricePerNight) || pricePerNight <= 0 || nights <= 0) return 0;
  return round2(b * round2(pricePerNight) * Math.floor(nights));
}

/** Effective sleeping capacity with extra beds: +1 per bed. */
export function capacityWithExtraBeds(baseCapacity: number, beds: number): number {
  return Math.max(0, Math.floor(baseCapacity) || 0) + clampExtraBeds(beds);
}

export type WizardBookingStatus = 'CONFIRMED' | 'TENTATIVE';

/** Booking status chosen in the wizard: مؤكد (default) or قيد الانتظار.
 *  Anything unrecognised falls back to CONFIRMED — a tentative booking
 *  is only ever created by an explicit tap. */
export function normalizeBookingStatus(raw: unknown): WizardBookingStatus {
  return raw === 'TENTATIVE' ? 'TENTATIVE' : 'CONFIRMED';
}

/** Page slice for long companion/guest lists: the receptionist pages
 *  through search results instead of a first-12 cut-off. Page is
 *  clamped into range so a shrinking result set never strands them. */
export function paginateList<T>(items: T[], page: number, perPage: number): { pageItems: T[]; page: number; pages: number } {
  const size = Math.max(1, Math.floor(perPage) || 1);
  const pages = Math.max(1, Math.ceil(items.length / size));
  const p = Math.min(pages, Math.max(1, Math.floor(page) || 1));
  return { pageItems: items.slice((p - 1) * size, p * size), page: p, pages };
}
