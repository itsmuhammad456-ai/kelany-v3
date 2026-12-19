// Room suggestions by guest count (Muhammad, 2026-12-19): the booking
// wizard asks for the guest count next to the dates and suggests rooms
// that fit — exact capacity first, then the next size up (2 guests and
// no double free → triples, then quads...). Undersized rooms are never
// presented as suitable: they rank last and are badged «لا تناسب العدد».
//
// Capacity convention matches the availability assistant service:
// max_adults + max_children of the room type (or suite).

export interface CapacityLike {
  max_adults?: number | null;
  max_children?: number | null;
}

export type RoomFit = 'exact' | 'larger' | 'undersized';

export function roomCapacity(r: CapacityLike): number {
  return Math.max(0, Number(r.max_adults ?? 0)) + Math.max(0, Number(r.max_children ?? 0));
}

export function roomFit(capacity: number, guestCount: number): RoomFit {
  if (capacity === guestCount) return 'exact';
  return capacity > guestCount ? 'larger' : 'undersized';
}

export interface RankedRoom<T> {
  room: T;
  capacity: number;
  fit: RoomFit;
}

interface RankableRoom extends CapacityLike {
  base_rate?: number | null;
  room_number?: string | null;
}

const FIT_ORDER: Record<RoomFit, number> = { exact: 0, larger: 1, undersized: 2 };

/**
 * Rank available rooms for a guest count:
 *  1. exact capacity fit,
 *  2. larger rooms, smallest sufficient first (double request → triple → quad),
 *  3. undersized rooms last, closest capacity first (never hidden, but
 *     clearly marked by the caller via `fit`).
 * Ties break by nightly rate (cheaper first), then room number.
 * Availability itself is NOT decided here — callers pass only rooms the
 * server already reported available for the dates.
 */
export function rankRoomsForGuests<T extends RankableRoom>(rooms: T[], guestCount: number): RankedRoom<T>[] {
  const guests = Math.max(1, Math.floor(guestCount) || 1);
  return rooms
    .map((room) => {
      const capacity = roomCapacity(room);
      return { room, capacity, fit: roomFit(capacity, guests) };
    })
    .sort((a, b) => {
      const byFit = FIT_ORDER[a.fit] - FIT_ORDER[b.fit];
      if (byFit !== 0) return byFit;
      // Larger: ascending (next size up first). Undersized: descending
      // (closest to fitting first). Exact: same capacity, skip.
      if (a.fit === 'larger' && a.capacity !== b.capacity) return a.capacity - b.capacity;
      if (a.fit === 'undersized' && a.capacity !== b.capacity) return b.capacity - a.capacity;
      const byRate = Number(a.room.base_rate ?? 0) - Number(b.room.base_rate ?? 0);
      if (byRate !== 0) return byRate;
      return String(a.room.room_number ?? '').localeCompare(String(b.room.room_number ?? ''), undefined, { numeric: true });
    });
}

/** Summary for the wizard header: is there an exact fit / any fit at all? */
export function suggestionSummary<T extends RankableRoom>(rooms: T[], guestCount: number): {
  exact: number;
  larger: number;
  undersized: number;
} {
  const guests = Math.max(1, Math.floor(guestCount) || 1);
  const summary = { exact: 0, larger: 0, undersized: 0 };
  for (const r of rooms) summary[roomFit(roomCapacity(r), guests)] += 1;
  return summary;
}
