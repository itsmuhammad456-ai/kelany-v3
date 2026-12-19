// Weekly color calendar (program item 9, GAP §9) — pure logic for the
// "أسبوعي ملون" view of the occupancy calendar. Same data source as the
// existing Gantt calendar (GET /api/reservations/calendar): rooms, stays
// (with effectiveCheckInDate / effectiveCheckOutDate for half-day stays)
// and channel blocks. No new source, no server change.
//
// One cell per room × day, colored by what happens that day:
//   arrival   — a stay checks IN that day (وصول)
//   departure — a stay checks OUT that day, guest still in-house (مغادرة)
//   handover  — a stay already checked OUT that day, room handed back (تسليم)
//   staying   — in-house night, status CHECKED_IN (مقيم)
//   booked    — future night, status CONFIRMED (محجوز)
//   tentative — future night, status TENTATIVE (قيد الانتظار، الغرفة محجوزة مؤقتًا)
//   turnover  — one stay leaves AND another arrives the same day
//   blocked   — channel (iCal) block, no Kelany stay that day (محظور)
//   free      — nothing that day (متاح)
// Cancelled / no-show stays never color a cell. A CHECKED_OUT stay colors
// its whole range (arrival on check-in day, staying nights, handover on the
// checkout day) — the cell describes what happened THAT day, not now.
// Half-day stays use the effective range for the staying/booked nights,
// but arrival/departure stay on the real check-in/out dates.

export type WeeklyCellState =
  | 'arrival'
  | 'departure'
  | 'handover'
  | 'staying'
  | 'booked'
  | 'tentative'
  | 'turnover'
  | 'blocked'
  | 'free';

export interface WeeklyStay {
  id: number;
  booking_id: number;
  booking_number: string;
  room_id: number;
  check_in_date: string;
  check_out_date: string;
  status: string;
  full_name: string;
  full_name_ar: string;
  half_day_before?: number;
  half_day_after?: number;
  effectiveCheckInDate?: string;
  effectiveCheckOutDate?: string;
}

export interface WeeklyBlock {
  id: number;
  room_id: number;
  start_date: string;
  end_date: string;
  channel_name_ar: string;
  status: string;
}

export interface WeeklyRoom {
  id: number;
  room_number: string;
  status: string;
  building_name_ar: string;
  floor_name_ar: string;
  room_type_name_ar: string;
}

export interface WeeklyCell<S extends WeeklyStay = WeeklyStay, B extends WeeklyBlock = WeeklyBlock> {
  state: WeeklyCellState;
  /** The stay behind the cell (arrival stay on a turnover day). */
  stay?: S;
  /** The departing stay on a turnover day (arrival is in `stay`). */
  secondStay?: S;
  block?: B;
}

export const WEEKLY_STATE_META: Record<
  WeeklyCellState,
  { ar: string; en: string; cellClass: string }
> = {
  staying: {
    ar: 'مقيم', en: 'In-house',
    cellClass: 'bg-green-600 hover:bg-green-700 text-white',
  },
  booked: {
    ar: 'محجوز', en: 'Booked',
    cellClass: 'bg-blue-500 hover:bg-blue-600 text-white',
  },
  tentative: {
    ar: 'قيد الانتظار', en: 'Tentative',
    cellClass: 'bg-amber-400 hover:bg-amber-500 text-slate-950',
  },
  arrival: {
    ar: 'وصول', en: 'Arrival',
    cellClass: 'bg-teal-500 hover:bg-teal-600 text-white',
  },
  departure: {
    ar: 'مغادرة', en: 'Departure',
    cellClass: 'bg-orange-500 hover:bg-orange-600 text-white',
  },
  handover: {
    ar: 'تسليم', en: 'Handover',
    cellClass: 'bg-rose-500 hover:bg-rose-600 text-white',
  },
  turnover: {
    ar: 'مغادرة + وصول', en: 'Turnover',
    cellClass: 'bg-orange-500 text-white',
  },
  blocked: {
    ar: 'محظور', en: 'Blocked',
    cellClass: 'bg-slate-400 hover:bg-slate-500 text-white',
  },
  free: {
    ar: 'متاح', en: 'Free',
    cellClass: 'bg-slate-50 dark:bg-slate-800/40 text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800',
  },
};

/** Priority when several stays touch the same room-day (lower wins). */
const STATE_PRIORITY: Record<string, number> = {
  arrival: 0, departure: 1, handover: 2, staying: 3, booked: 4, tentative: 5,
};

export function addDaysISO(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Saturday start of the week containing `dateISO` (Egyptian week). */
export function weekStartISO(dateISO: string): string {
  const d = new Date(`${dateISO}T00:00:00Z`);
  const daysSinceSaturday = (d.getUTCDay() + 1) % 7;
  return addDaysISO(dateISO, -daysSinceSaturday);
}

/** The 7 dates of the week starting on `weekStart` (a Saturday). */
export function buildWeeklyWeek(weekStart: string): string[] {
  return Array.from({ length: 7 }, (_, i) => addDaysISO(weekStart, i));
}

function effectiveRange(stay: WeeklyStay): { effIn: string; effOut: string } {
  return {
    effIn:
      stay.effectiveCheckInDate ||
      (stay.half_day_before ? addDaysISO(stay.check_in_date, -1) : stay.check_in_date),
    effOut:
      stay.effectiveCheckOutDate ||
      (stay.half_day_after ? addDaysISO(stay.check_out_date, 1) : stay.check_out_date),
  };
}

/** The state one stay contributes on one day, or null when it does not. */
export function stayStateOnDay(
  stay: WeeklyStay,
  day: string,
): 'arrival' | 'departure' | 'handover' | 'staying' | 'booked' | 'tentative' | null {
  if (stay.status === 'CANCELLED' || stay.status === 'NO_SHOW') return null;
  if (day === stay.check_out_date && stay.status === 'CHECKED_OUT') return 'handover';
  if (day === stay.check_in_date) return 'arrival';
  if (day === stay.check_out_date) return 'departure';
  const { effIn, effOut } = effectiveRange(stay);
  if (effIn <= day && day < effOut) {
    if (stay.status === 'CHECKED_IN' || stay.status === 'CHECKED_OUT') return 'staying';
    if (stay.status === 'CONFIRMED') return 'booked';
    if (stay.status === 'TENTATIVE') return 'tentative';
  }
  return null;
}

/** The cell for one room on one day, from the same stays/blocks feed.
 * Generic so the caller's richer stay/block types (e.g. the calendar page's
 * CalStay / CalBlock) flow through untouched. */
export function computeWeeklyCell<S extends WeeklyStay, B extends WeeklyBlock>(
  roomId: number,
  day: string,
  stays: S[],
  blocks: B[],
): WeeklyCell<S, B> {
  const hits: Array<{ state: 'arrival' | 'departure' | 'handover' | 'staying' | 'booked' | 'tentative'; stay: S }> = [];
  for (const stay of stays) {
    if (stay.room_id !== roomId) continue;
    const state = stayStateOnDay(stay, day);
    if (state) hits.push({ state, stay });
  }
  if (hits.length > 0) {
    const arrival = hits.find((h) => h.state === 'arrival');
    const leaving = hits.find((h) => h.state === 'departure' || h.state === 'handover');
    if (arrival && leaving) {
      return { state: 'turnover', stay: arrival.stay, secondStay: leaving.stay };
    }
    hits.sort((a, b) => STATE_PRIORITY[a.state] - STATE_PRIORITY[b.state]);
    return { state: hits[0].state, stay: hits[0].stay };
  }
  const block = blocks.find((b) => b.room_id === roomId && b.start_date <= day && day < b.end_date);
  if (block) return { state: 'blocked', block };
  return { state: 'free' };
}

export interface RoomFilters {
  building: string;
  floor: string;
  type: string;
  status: string;
  search: string;
}

export const EMPTY_ROOM_FILTERS: RoomFilters = {
  building: '', floor: '', type: '', status: '', search: '',
};

/** The calendar's room filters, shared by the Gantt and weekly views.
 * Generic so the caller's richer room type flows through untouched. */
export function applyRoomFilters<R extends WeeklyRoom>(rooms: R[], f: RoomFilters): R[] {
  return rooms.filter((r) => {
    if (f.building && r.building_name_ar !== f.building) return false;
    if (f.floor && r.floor_name_ar !== f.floor) return false;
    if (f.type && r.room_type_name_ar !== f.type) return false;
    if (f.status && r.status !== f.status) return false;
    if (f.search) {
      const q = f.search.toLowerCase();
      if (!r.room_number.toLowerCase().includes(q) && !r.room_type_name_ar.includes(q)) return false;
    }
    return true;
  });
}

/** Arrivals / departures per day of the week, for the day headers. */
export function countWeekMovements(
  week: string[],
  stays: WeeklyStay[],
): Record<string, { arrivals: number; departures: number }> {
  const out: Record<string, { arrivals: number; departures: number }> = {};
  for (const day of week) out[day] = { arrivals: 0, departures: 0 };
  for (const stay of stays) {
    if (stay.status === 'CANCELLED' || stay.status === 'NO_SHOW') continue;
    if (out[stay.check_in_date]) out[stay.check_in_date].arrivals += 1;
    if (out[stay.check_out_date]) out[stay.check_out_date].departures += 1;
  }
  return out;
}
