/* ------------------------------------------------------------------ */
/* Room photos — shared limits + pure validation (no DOM, no imports) */
/* so the Rooms-page uploader, the server routes and the Node tests   */
/* all enforce exactly the same rules with the same Arabic wording.   */
/*                                                                    */
/* Storage contract (unchanged): rooms.images_json is an ordered     */
/* JSON array of storage keys (`room-photos/<name>` for uploads;     */
/* legacy relative paths keep resolving). Index 0 is the cover —     */
/* the photo the assistant / availability list shows first.          */
/* ------------------------------------------------------------------ */

/** Hard cap per room. 12 is plenty for a room gallery and keeps the
 *  popup, the assistant answer and the storage bill bounded. */
export const MAX_ROOM_PHOTOS = 12;

/** Server cap for one uploaded file AFTER client compression.
 *  The uploader compresses to ROOM_PHOTO_PROFILE (1600px, q0.82,
 *  target 1.5 MB), so 2 MB leaves headroom while a raw 8 MB phone
 *  photo that somehow bypassed compression is refused with a clear
 *  Arabic message instead of a platform 413. */
export const MAX_ROOM_PHOTO_BYTES = 2 * 1024 * 1024;

/** Client-side guard BEFORE decoding: decoding a 60 MB image on the
 *  weak reception PC can freeze the tab, so anything over 25 MB is
 *  refused up front (a phone photo is 3–15 MB). */
export const MAX_ROOM_PHOTO_ORIGINAL_BYTES = 25 * 1024 * 1024;

export const ROOM_PHOTO_ACCEPT = 'image/jpeg,image/png,image/webp,image/heic,image/heif';

export function roomPhotoCountError(existing: number, adding: number): string | null {
  if (adding <= 0) return 'اختر صورة واحدة على الأقل للرفع';
  if (existing + adding > MAX_ROOM_PHOTOS) {
    const room = Math.max(0, MAX_ROOM_PHOTOS - existing);
    return room === 0
      ? `الغرفة وصلت للحد الأقصى (${MAX_ROOM_PHOTOS} صورة) — احذف صورة أولاً ثم ارفع الجديدة`
      : `الحد الأقصى ${MAX_ROOM_PHOTOS} صورة للغرفة — الموجود ${existing}، وتقدر ترفع ${room} بس دلوقتي (اخترت ${adding})`;
  }
  return null;
}

export interface PhotoFileMeta {
  name?: string;
  type?: string;
  size: number;
}

/** Per-file client check before compression. Returns an Arabic error
 *  naming the file, or null when the file may proceed. HEIC passes
 *  here: Safari can decode it, and imageCompress gives the clear
 *  HEIC message where the browser cannot. */
export function roomPhotoFileError(meta: PhotoFileMeta): string | null {
  const name = meta.name || 'الصورة';
  if (!meta.size || meta.size <= 0) return `«${name}» ملف فاضي — اختر صورة سليمة`;
  if (meta.size > MAX_ROOM_PHOTO_ORIGINAL_BYTES) {
    return `«${name}» حجمها ${(meta.size / 1024 / 1024).toFixed(1)} ميجا — أكبر من الحد المسموح ${MAX_ROOM_PHOTO_ORIGINAL_BYTES / 1024 / 1024} ميجا قبل الضغط. صغّر الصورة أو صوّر بدقة أقل وحاول تاني`;
  }
  const type = (meta.type || '').toLowerCase();
  const imageLike = type.startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(name);
  if (!imageLike) {
    return `«${name}» مش صورة — الصيغ المسموحة JPEG أو PNG أو WebP بس`;
  }
  return null;
}

/** True when `order` is an exact permutation of 0..count-1. */
export function isPhotoOrderPermutation(order: unknown, count: number): order is number[] {
  if (!Array.isArray(order) || order.length !== count) return false;
  const seen = new Set<number>();
  for (const v of order) {
    if (!Number.isInteger(v) || (v as number) < 0 || (v as number) >= count || seen.has(v as number)) return false;
    seen.add(v as number);
  }
  return true;
}

/** Move the item at `from` to position `to` (clamped). Pure. */
export function movePhoto<T>(list: readonly T[], from: number, to: number): T[] {
  const out = [...list];
  if (from < 0 || from >= out.length) return out;
  const target = Math.max(0, Math.min(out.length - 1, to));
  const [item] = out.splice(from, 1);
  out.splice(target, 0, item);
  return out;
}

/** Photo count from a room row's images_json (string or parsed). */
export function roomPhotoCount(imagesJson: unknown): number {
  let parsed: unknown = imagesJson;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return 0;
    }
  }
  if (!Array.isArray(parsed)) return 0;
  return parsed.filter((e) => typeof e === 'string' && e.trim()).length;
}
