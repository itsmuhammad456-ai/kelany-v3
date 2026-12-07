// "يحتاج انتباه" — Needs Attention (program item 14, GAP §14).
//
// Pure derivation of the unified attention list for the front desk.
// One stay appears AT MOST once, however many reasons apply to it.
// The list is derived live from the board payload (the single source
// for every front-desk list) at read time — nothing is stored.
//
// Reasons (all from the board's own stay rows):
//   note       — the booking carries special requests / notes
//                (bookings.notes, the "الطلبات الخاصة والملاحظات" field)
//                or the stay itself carries notes (stays.notes).
//   guest_note — the guest's file carries at least one guest note
//                (guest_notes; server sends has_guest_note as 0/1).
//   balance    — the guest still owes a collectable amount
//                (guest_due, falling back to balance_due on older
//                payloads that do not carry guest_due; pending-only
//                cover is NOT a balance — it is already surfaced by
//                the exceptions panel and the "awaiting confirmation"
//                chip, and the manager confirms it in approvals).
import type { FrontDeskStay } from '../pages/frontdesk/types';

export type AttentionReason = 'note' | 'guest_note' | 'balance';

export const ATTENTION_REASON_META: Record<
  AttentionReason,
  { labelAr: string; labelEn: string }
> = {
  note: { labelAr: 'ملاحظة / طلب خاص', labelEn: 'Note / special request' },
  guest_note: { labelAr: 'ملاحظة على ملف النزيل', labelEn: 'Note on guest file' },
  balance: { labelAr: 'متبقٍّ عليه مبلغ', labelEn: 'Balance outstanding' },
};

/** The note text to show for a stay: booking note first, stay note second. */
export function attentionNoteText(stay: FrontDeskStay): string {
  const bookingNote = (stay.booking_notes ?? '').trim();
  if (bookingNote) return bookingNote;
  return (stay.notes ?? '').trim();
}

/** The reasons a single stay needs attention, in display order. */
export function attentionReasonsFor(stay: FrontDeskStay): AttentionReason[] {
  const reasons: AttentionReason[] = [];
  if (attentionNoteText(stay)) reasons.push('note');
  if (stay.has_guest_note === 1 || stay.has_guest_note === true) reasons.push('guest_note');
  const due = stay.guest_due ?? stay.balance_due ?? 0;
  if (Number(due) > 0) reasons.push('balance');
  return reasons;
}

export interface AttentionItem {
  stay: FrontDeskStay;
  reasons: AttentionReason[];
}

/**
 * Build the unified attention list from the board's stay lists.
 * The caller passes the union of the board lists (arrivals, departures,
 * in-house, overdue, tomorrow's arrivals); a stay present in several
 * lists (e.g. in-house AND overdue) appears once, with all its reasons.
 * Sorted by check-in date, then room number — the order the receptionist
 * works in. Stays with no reason are left out entirely.
 */
export function buildNeedsAttention(stays: FrontDeskStay[]): AttentionItem[] {
  const seen = new Map<number, AttentionItem>();
  for (const stay of stays) {
    if (seen.has(stay.id)) continue;
    const reasons = attentionReasonsFor(stay);
    if (reasons.length === 0) continue;
    seen.set(stay.id, { stay, reasons });
  }
  return [...seen.values()].sort((a, b) => {
    if (a.stay.check_in_date !== b.stay.check_in_date) {
      return a.stay.check_in_date < b.stay.check_in_date ? -1 : 1;
    }
    return a.stay.room_number.localeCompare(b.stay.room_number, 'en', { numeric: true });
  });
}
