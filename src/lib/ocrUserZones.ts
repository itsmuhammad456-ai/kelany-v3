/**
 * ocrUserZones — pure manual-zone geometry for the zones track
 * (2026-12-06, the user's idea: "حدّد المناطق بنفسك").
 *
 * The receptionist draws boxes on the photo for the NAME and the
 * NATIONAL NUMBER (front) or the HUSBAND NAME (back), and the server
 * reads ONLY those regions. All coordinates are RELATIVE 0–1 on the
 * uploaded image — never pixels: the modal draws the boxes on a
 * downscaled display, and the server may upscale the image before
 * reading; relative coords survive both. Same shape as the server's
 * UserZone (server/services/ocrService.ts) — the modal sends it as JSON.
 *
 * Defaults are the measured zones the automatic pass already uses, so
 * a receptionist who just presses "scan" gets the standard zones and
 * only drags when the card's layout differs:
 * - name: EGY_ID_FRONT_ZONES.name (x 0.35, y 0.20, w 0.64, h 0.35)
 * - number: the digit-row band (y 0.70–0.98) — the 14-digit row + DOB
 *   box sit in the bottom third of an Egyptian ID front
 * - husbandName: EGY_ID_BACK_ZONES.husbandName (x 0.05, y 0.36, w 0.5,
 *   h 0.26)
 */

export interface UserZone {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface UserZones {
  name?: UserZone;
  number?: UserZone;
  husbandName?: UserZone;
}

/** A zone smaller than this on either side is a slip, not a region. */
export const MIN_ZONE_SIZE = 0.02;

export type ZoneHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export type ZoneKind = 'name' | 'number' | 'husbandName';

export const DEFAULT_FRONT_ZONES: { name: UserZone; number: UserZone } = {
  name: { x: 0.35, y: 0.2, width: 0.64, height: 0.35 },
  number: { x: 0.02, y: 0.7, width: 0.96, height: 0.28 }
};

export const DEFAULT_BACK_ZONE: UserZone = { x: 0.05, y: 0.36, width: 0.5, height: 0.26 };

export function clampZone(z: UserZone, min = MIN_ZONE_SIZE): UserZone {
  const width = Math.min(Math.max(z.width, min), 1);
  const height = Math.min(Math.max(z.height, min), 1);
  const x = Math.min(Math.max(z.x, 0), Math.max(0, 1 - width));
  const y = Math.min(Math.max(z.y, 0), Math.max(0, 1 - height));
  return { x, y, width, height };
}

export function moveZone(z: UserZone, dx: number, dy: number): UserZone {
  return clampZone({ ...z, x: z.x + dx, y: z.y + dy });
}

export function resizeZone(z: UserZone, handle: ZoneHandle, dx: number, dy: number): UserZone {
  let { x, y, width, height } = z;
  if (handle.includes('e')) width += dx;
  if (handle.includes('s')) height += dy;
  if (handle.includes('w')) { x += dx; width -= dx; }
  if (handle.includes('n')) { y += dy; height -= dy; }
  return clampZone({ x, y, width, height });
}

/** Validate a zones payload (same rules as the server's validateUserZones). */
export function validateUserZonesClient(zones: UserZones): string | null {
  const present = (['name', 'number', 'husbandName'] as const).filter((k) => zones[k] !== undefined);
  if (present.length === 0) return 'draw at least one region';
  for (const k of present) {
    const v = zones[k]!;
    if (![v.x, v.y, v.width, v.height].every((n) => typeof n === 'number' && Number.isFinite(n))) {
      return `zone ${k}: coordinates must be numbers`;
    }
    if (v.width < MIN_ZONE_SIZE || v.height < MIN_ZONE_SIZE) return `zone ${k}: too small`;
    if (v.x < 0 || v.y < 0 || v.x + v.width > 1 || v.y + v.height > 1) return `zone ${k}: must stay inside the photo`;
  }
  return null;
}
