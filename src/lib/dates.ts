/** Timezone-safe date helpers for the client (ISO `YYYY-MM-DD` dates).
 *
 * Rule: never parse a bare date as local midnight (`T00:00:00`) and read
 * it back with `toISOString()` (UTC). In UTC+ zones (Cairo, UTC+2) that
 * returns the SAME date for +1 day, which once froze the booking wizard:
 * the day-by-day while loop never advanced after a room was picked.
 * Parse as UTC noon and step in UTC days instead. */

/** Add `n` days to an ISO date, returning an ISO date. */
export function addDaysISO(iso: string, n: number): string {
  const dt = new Date(`${iso}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

/** Whole nights between two ISO dates (checkOut - checkIn). */
export function diffDaysISO(startStr: string, endStr: string): number {
  const s = new Date(`${startStr}T12:00:00Z`).getTime();
  const e = new Date(`${endStr}T12:00:00Z`).getTime();
  return Math.round((e - s) / 86400000);
}

/**
 * Today in Africa/Cairo as YYYY-MM-DD — the hotel's business date.
 * `new Date().toISOString().slice(0, 10)` is the UTC date: between
 * midnight and 02:00/03:00 Cairo it still says yesterday, which put
 * bookings, shifts and expenses on the wrong day at the night desk.
 */
export function cairoToday(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Cairo today shifted by `n` days (tomorrow = cairoDatePlus(1)). */
export function cairoDatePlus(n: number, now: Date = new Date()): string {
  return addDaysISO(cairoToday(now), n);
}
