import type { Migration } from '../connection.ts';

/**
 * Migration 022 — resync every booking's status from its stays.
 *
 * Two suite-sync bugs were fixed in reservationService.ts and this
 * migration repairs the drift they already left in existing data:
 * - checkInStay / checkOutStay used to move ONE stay of a WHOLE-suite
 *   booking, leaving the other rooms CONFIRMED / CHECKED_IN and the
 *   booking stuck on PARTIAL_IN / PARTIAL_OUT with rooms RESERVED
 *   instead of OCCUPIED.
 * - syncBookingStatus had no NO_SHOW branch, so a booking whose stays
 *   were all NO_SHOW fell through to the CONFIRMED default (e.g.
 *   BK-2026-0009 stayed CONFIRMED after being marked no-show).
 *
 * This migration re-runs the fixed sync logic over every booking, so
 * a booking like BK-2026-0009 corrects itself to NO_SHOW on the next
 * pull. It mirrors syncBookingStatus exactly (same precedence,
 * including the new NO_SHOW branch) — the logic is inlined here
 * rather than imported, because migrations must not import services.
 *
 * Safe: status-only updates (no money, no stays, no rooms touched).
 * Idempotent: re-running recomputes the same statuses — rows already
 * correct are not even touched (the UPDATE skips them, so updated_at
 * is preserved).
 */
export const migration022: Migration = {
  id: '022',
  name: 'resync_booking_statuses',
  up: (db) => {
    const bookings = db.prepare('SELECT id FROM bookings').all() as { id: number }[];
    const staysOf = db.prepare('SELECT status FROM stays WHERE booking_id = ?');
    const update = db.prepare(
      "UPDATE bookings SET status = ?, updated_at = datetime('now') WHERE id = ? AND status != ?"
    );
    for (const booking of bookings) {
      const stays = staysOf.all(booking.id) as { status: string }[];
      if (stays.length === 0) continue;
      const statuses = stays.map((s) => s.status);
      let nextStatus = 'CONFIRMED';
      if (statuses.every((s) => s === 'CANCELLED')) nextStatus = 'CANCELLED';
      else if (statuses.every((s) => s === 'NO_SHOW' || s === 'CANCELLED')) nextStatus = 'NO_SHOW';
      else if (statuses.every((s) => s === 'CHECKED_OUT' || s === 'CANCELLED')) nextStatus = 'CHECKED_OUT';
      else if (statuses.every((s) => s === 'CHECKED_IN')) nextStatus = 'CHECKED_IN';
      else if (statuses.some((s) => s === 'CHECKED_OUT') && statuses.some((s) => s === 'CHECKED_IN'))
        nextStatus = 'PARTIAL_OUT';
      else if (statuses.some((s) => s === 'CHECKED_IN')) nextStatus = 'PARTIAL_IN';
      update.run(nextStatus, booking.id, nextStatus);
    }
  }
};
