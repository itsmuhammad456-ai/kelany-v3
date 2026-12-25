import type { Migration } from '../connection.ts';

/**
 * Migration 078 — direct bookings must not be CHANNEL_COLLECTED
 * (QA 2026-12-25, إدارة الجودة/المنسق).
 *
 * Migration 028 added bookings/stays.collection_mode with default
 * 'CHANNEL_COLLECTED'. Rows created without an explicit mode — the
 * seed's direct bookings BK-2026-0001..0003 among them — therefore
 * look channel-collected, and the double-collection guard
 * (2026-12-22) rightly refuses guest payment of the room value on
 * them. A booking with no channel cannot be collected by a channel:
 * normalise those rows (and their stays) to PROPERTY_COLLECTED.
 * Channel bookings (channel_id set) are untouched, including legacy
 * property-collected channel bookings. Idempotent.
 */
export const migration078: Migration = {
  id: '078',
  name: 'direct_booking_collection_mode',
  up: (db) => {
    db.exec(
      `UPDATE stays SET collection_mode = 'PROPERTY_COLLECTED'
       WHERE collection_mode = 'CHANNEL_COLLECTED'
         AND booking_id IN (SELECT id FROM bookings WHERE channel_id IS NULL)`
    );
    db.exec(
      `UPDATE bookings SET collection_mode = 'PROPERTY_COLLECTED'
       WHERE collection_mode = 'CHANNEL_COLLECTED' AND channel_id IS NULL`
    );
  }
};
