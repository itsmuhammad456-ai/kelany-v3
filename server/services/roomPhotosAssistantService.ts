/**
 * Room photos in chat — AI assistant (wave-3 item 22).
 *
 * Read-only answers showing a room's stored photos in the chat — the
 * same room data the Rooms page uses (GET /api/rooms): rooms +
 * room_types + floors, effective nightly rate = COALESCE(
 * base_rate_override, room_types.base_rate). The assistant never
 * uploads, changes or deletes a photo; never posts, approves or
 * moves money.
 *
 * What EXISTS (verified from the code, not assumed):
 * - `rooms.images_json` TEXT NOT NULL DEFAULT '[]' (migration 002;
 *   Postgres: jsonb, schema-a). The Rooms-page uploader (feature 8,
 *   server/routes/roomPhotosRoutes.ts) writes it: ordered storage
 *   keys `room-photos/<name>`, index 0 = cover, max 12. Legacy
 *   relative paths (direct DB update) keep resolving. The assistant
 *   answers «لسه مفيش صور مسجلة» honestly for rooms without any.
 * - `GET /api/rooms` returns `r.*`, so images_json already flows
 *   with the room rows the availability code reads
 *   (getAvailableRooms selects `r.*`).
 * - Authenticated image serving already exists for OCR documents
 *   (GET /api/ocr/image/:id — requireAuth + permission, magic-bytes
 *   format detection, inline Content-Disposition). The room-image
 *   route (GET /api/rooms/:id/image/:index, in pmsRoutes.ts) is the
 *   same pattern under the rooms.view gate.
 *
 * Photo-path format (the contract):
 * - images_json is a JSON array of strings, each a path RELATIVE to
 *   the uploads dir (KELANY_UPLOAD_DIR, default data/uploads), e.g.
 *   ["rooms/102-1.jpg", "rooms/102-2.jpg"].
 * - parseRoomImagePaths enforces it: absolute paths, `..` segments
 *   and anything escaping the uploads dir are dropped (never served,
 *   never listed); non-string entries, non-array JSON and corrupt
 *   JSON are treated as "no photos", never an error. A stored path
 *   whose file is missing from disk still lists its URL — the panel
 *   shows a «تعذر تحميل الصورة» placeholder for it — because the
 *   record says the photo exists; the route 404s it.
 * - URLs are `/api/rooms/{roomId}/image/{index}` (index into the
 *   parsed path array). The panel fetches each with the Bearer token
 *   and turns it into an object URL (same pattern as
 *   StayDocumentsModal) — an <img> tag alone cannot send the
 *   Authorization header.
 *
 * Intents:
 * - room_photos — «وريني صور غرفة 102» / «شكل غرفة 102 عامل
 *   إزاي؟» — one room's photos (gallery) + type, floor, capacity,
 *   nightly rate, status. «وريني صور الغرفة» (no number) asks which
 *   room. «وريني صور الغرف الفاضية يوم 20» is NOT this intent — it
 *   falls through to 0d availability, whose free-rooms list already
 *   carries photo thumbnails.
 *
 * What is NOT built here:
 * - The room-photo UPLOAD itself — feature 8 (roomPhotosRoutes.ts +
 *   RoomPhotosModal); this service stays read-only.
 * - Guest / document photos («صورة بطاقة غرفة 101») — document
 *   words (مستند/بطاقة/هوية/جواز/إثبات) and guest words (ضيف/نزيل/
 *   عميل) exclude a question from this detector; 0c18 owns them.
 * - Bare «سعر غرفة 101 كام؟» stays 0c7 price_suggest; «غرفة 101
 *   فاضية يوم 20؟» stays 0d availability (its single-room answer
 *   now carries the room's photos in the rich payload too).
 *
 * PRIVACY (binding):
 * - NO salaries ever — the service touches rooms / room_types /
 *   floors only (never employees / payroll).
 * - NO national IDs — the service never selects id_number.
 * - Gate: rooms.view — the same gate as GET /api/rooms (the Rooms
 *   page) and the new image route. Seed holders: SYSTEM_ADMIN,
 *   HOTEL_MANAGER, FRONT_DESK_MANAGER, RECEPTIONIST, LAUNDRY_STAFF,
 *   MAINTENANCE_STAFF, HOUSEKEEPING_STAFF. Accountant, accounting
 *   manager, treasurer, storekeeper, restaurant manager, buffet
 *   staff, tours staff and HR staff do NOT hold it and are refused
 *   with no figures and no photos.
 */

import type { Db } from '../db/database.ts';
import type { AuthUser } from '../middleware/auth.ts';
import { getBaseCurrency } from './fxService.ts';

/* ------------------------------------------------------------------ */
/* Normalisation (local copy — assistantService.ts must not be        */
/* imported here: it imports this service, so that would cycle).      */
/* ------------------------------------------------------------------ */

const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';
function toWesternDigits(s: string): string {
  return s.replace(/[٠-٩]/g, (d) => String(ARABIC_DIGITS.indexOf(d)));
}

function normalizeArabic(s: string): string {
  return toWesternDigits(s)
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function tokensOf(normalized: string): string[] {
  return normalized.split(/[^a-z0-9\u0600-\u06FF]+/).filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* Photo paths                                                         */
/* ------------------------------------------------------------------ */

/**
 * Validated photo paths from a room's images_json: a JSON array of
 * strings, each relative to the uploads dir. Anything else — corrupt
 * JSON, a non-array, a non-string entry, an absolute path, a `..`
 * segment — is dropped. Never throws.
 */
export function parseRoomImagePaths(imagesJson: unknown): string[] {
  let parsed: unknown = imagesJson;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of parsed) {
    if (typeof entry !== 'string') continue;
    const p = entry.trim().replace(/\\/g, '/');
    if (!p || p.length > 300) continue;
    // Relative only: no absolute path, no drive letter, no `..`.
    if (p.startsWith('/') || /^[a-zA-Z]:/.test(p)) continue;
    if (p.split('/').includes('..')) continue;
    // QA 2026-12-27: a planted entry must not point outside the
    // room-photos bucket — `ocr-documents/…` is a guest ID scan,
    // `backups/…` a backup snapshot, a URL is not a stored photo.
    // Legacy relative paths (rooms/102-1.jpg) stay valid.
    if (p.includes('://') || p.startsWith('//')) continue;
    const first = p.split('/')[0];
    if (['ocr-documents', 'expense-receipts', 'payment-proofs', 'backups'].includes(first)) continue;
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/.test(p)) continue;
    if (seen.has(p)) continue;
    seen.add(p);
    out.push(p);
    // The feature caps a room at 12 photos; a planted giant list
    // must not flood listings/answers.
    if (out.length >= 12) break;
  }
  return out;
}

/** Public URLs for a room's photos (index into the parsed path array). */
export function roomPhotoUrls(roomId: number, imagesJson: unknown): string[] {
  return parseRoomImagePaths(imagesJson).map((_, i) => `/api/rooms/${roomId}/image/${i}`);
}

/* ------------------------------------------------------------------ */
/* Room card                                                           */
/* ------------------------------------------------------------------ */

export const ROOM_STATUS_AR: Record<string, string> = {
  AVAILABLE: 'متاحة',
  OCCUPIED: 'مشغولة',
  RESERVED: 'محجوزة',
  DIRTY: 'متسخة',
  CLEANING: 'قيد التنظيف',
  MAINTENANCE: 'صيانة',
  OUT_OF_SERVICE: 'خارج الخدمة'
};

export function roomStatusAr(status: string): string {
  return ROOM_STATUS_AR[status] ?? status;
}

export interface RoomPhotoCard {
  roomId: number;
  roomNumber: string;
  typeName: string;
  floorName: string;
  capacity: number;
  nightlyRate: number;
  status: string;
  /** Arabic status label. */
  statusAr: string;
  photos: string[];
}

/**
 * One room with its stored photos — the same JOIN as GET /api/rooms
 * (rooms + room_types + floors, effective rate). Null when the room
 * does not exist for this property (or is inactive).
 */
export async function getRoomPhotoCard(
  db: Db,
  propertyId: number,
  roomNumber: string
): Promise<RoomPhotoCard | null> {
  const row = await db
    .prepare(
      `SELECT r.id, r.room_number, r.status, r.images_json,
              rt.name_ar AS type_name,
              COALESCE(r.base_rate_override, rt.base_rate) AS nightly_rate,
              rt.max_adults, rt.max_children,
              f.name_ar AS floor_name
       FROM rooms r
       JOIN room_types rt ON rt.id = r.room_type_id
       JOIN floors f ON f.id = r.floor_id
       WHERE r.property_id = ? AND r.room_number = ? AND r.is_active`
    )
    .get(propertyId, roomNumber) as
    | {
        id: number;
        room_number: string;
        status: string;
        images_json: unknown;
        type_name: string;
        nightly_rate: number;
        max_adults: number;
        max_children: number;
        floor_name: string;
      }
    | undefined;
  if (!row) return null;
  return {
    roomId: Number(row.id),
    roomNumber: String(row.room_number),
    typeName: String(row.type_name ?? ''),
    floorName: String(row.floor_name ?? ''),
    capacity: Number(row.max_adults ?? 0) + Number(row.max_children ?? 0),
    nightlyRate: Number(row.nightly_rate ?? 0),
    status: String(row.status),
    statusAr: roomStatusAr(String(row.status)),
    photos: roomPhotoUrls(Number(row.id), row.images_json)
  };
}

/* ------------------------------------------------------------------ */
/* Detection                                                           */
/* ------------------------------------------------------------------ */

export interface RoomPhotosDetected {
  intent: 'room_photos';
  roomNumber?: string;
}

/**
 * «وريني صور غرفة 102» / «شكل غرفة 102 عامل إزاي؟» / «وريني صور
 * الغرفة». A photo word + a room word is required; a specific room
 * number makes it a one-room question, without one the handler asks
 * which room. Document words and guest words exclude the question
 * (ID-card photos are 0c18, not room photos); a photo question
 * about the FREE rooms («وريني صور الغرف الفاضية يوم 20») returns
 * null so it stays a 0d availability question — its free-rooms list
 * already carries the photos.
 */
export function detectRoomPhotosIntent(rawQuestion: string): RoomPhotosDetected | null {
  const q = normalizeArabic(rawQuestion);
  const tokens = tokensOf(q);
  const photoWord =
    tokens.some((t) => t.startsWith('صور')) ||
    tokens.includes('شكل') ||
    tokens.includes('وريني') ||
    tokens.includes('ارني') ||
    tokens.includes('شوف');
  if (!photoWord) return null;
  // Document / guest photos are not room photos.
  if (
    q.includes('مستند') ||
    q.includes('بطاق') ||
    q.includes('هوي') ||
    q.includes('جواز') ||
    q.includes('اثبات') ||
    q.includes('ضيف') ||
    q.includes('نزيل') ||
    q.includes('عميل')
  ) {
    return null;
  }
  const roomMatch = q.match(/غرفه?\s*(\d{1,4})/) || rawQuestion.match(/room\s*(\d{1,4})/i);
  // Substring, not a token: «الغرفة» tokenises as «الغرفه» (the ال
  // prefix rides along), so tokens.includes('غرفه') would miss it.
  const roomWord = q.includes('غرف');
  if (!roomMatch && !roomWord) return null;
  // Photos of the FREE rooms = an availability question (0d), whose
  // free-rooms list carries the photos.
  if (!roomMatch && (q.includes('متاح') || q.includes('فاضي') || q.includes('متوفر'))) return null;
  return { intent: 'room_photos', roomNumber: roomMatch ? roomMatch[1] : undefined };
}

/* ------------------------------------------------------------------ */
/* Gate + answer                                                       */
/* ------------------------------------------------------------------ */

/** Same gate as GET /api/rooms (the Rooms page). */
export function canSeeRoomPhotos(user: AuthUser): boolean {
  return user.permissions.includes('rooms.view');
}

/** Same output format as assistantService fmtMoney (2 decimals + currency). */
function fmtMoney(n: number, currency: string): string {
  const v = Number(n || 0);
  return `${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

export interface RoomPhotosRich {
  kind: 'room_photos';
  roomId: number;
  roomNumber: string;
  typeName: string;
  floorName: string;
  capacity: number;
  nightlyRate: number;
  status: string;
  currency: string;
  photos: Array<{ url: string }>;
  hasPhotos: boolean;
}

export interface RoomPhotosAnswer {
  answer: string;
  sources: string[];
  rich: RoomPhotosRich | null;
}

export async function getRoomPhotosAnswer(
  db: Db,
  propertyId: number,
  roomNumber?: string
): Promise<RoomPhotosAnswer> {
  const sources = ['صور الغرف'];
  const base = await getBaseCurrency(db, propertyId);
  if (!roomNumber) {
    return {
      answer: 'أنهي غرفة؟ قولي رقمها — مثلًا «وريني صور غرفة 102».',
      sources,
      rich: null
    };
  }
  const card = await getRoomPhotoCard(db, propertyId, roomNumber);
  if (!card) {
    return {
      answer: `لم أجد غرفة برقم ${roomNumber}.`,
      sources,
      rich: null
    };
  }
  const facts = `غرفة ${card.roomNumber} — ${card.typeName}، ${card.floorName}، تسع ${card.capacity} ${card.capacity === 1 ? 'فرد' : 'أفراد'}، ${fmtMoney(card.nightlyRate, base)} الليلة، ${card.statusAr}`;
  const rich: RoomPhotosRich = {
    kind: 'room_photos',
    roomId: card.roomId,
    roomNumber: card.roomNumber,
    typeName: card.typeName,
    floorName: card.floorName,
    capacity: card.capacity,
    nightlyRate: card.nightlyRate,
    status: card.statusAr,
    currency: base,
    photos: card.photos.map((url) => ({ url })),
    hasPhotos: card.photos.length > 0
  };
  if (card.photos.length === 0) {
    return {
      answer: `${facts}. لسه مفيش صور مسجلة للغرفة دي.`,
      sources,
      rich
    };
  }
  return {
    answer: `${facts}. دي صورها (${card.photos.length} ${card.photos.length === 1 ? 'صورة' : 'صور'}):`,
    sources,
    rich
  };
}
