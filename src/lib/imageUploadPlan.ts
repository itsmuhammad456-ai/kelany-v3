/* ------------------------------------------------------------------ */
/* Image upload planning — pure decision logic (no DOM, no imports)   */
/* so it is unit-testable in Node. The browser-side encoder lives in  */
/* imageCompress.ts and follows the plan produced here.               */
/*                                                                    */
/* Why: Vercel Functions reject request bodies over 4.5 MB before     */
/* the server ever sees them (platform 413, unclear to reception).    */
/* Full-res phone photos of ID cards are 3–8 MB, so every image is    */
/* re-encoded in the browser to a target safely under the cap,       */
/* without shrinking more than needed — name + national number        */
/* legibility is the priority for OCR uploads.                        */
/* ------------------------------------------------------------------ */

/** Hard platform cap for one request body on Vercel Functions. */
export const PLATFORM_BODY_CAP_BYTES = 4.5 * 1024 * 1024;

/**
 * Upload target: 3.5 MB leaves ~1 MB of headroom for multipart
 * framing and the other form fields, so a compressed image can
 * never trip the platform cap.
 */
export const UPLOAD_TARGET_BYTES = 3.5 * 1024 * 1024;

export interface ImageUploadProfile {
  /** Long-edge ceiling in px. Images are never upscaled. */
  maxEdge: number;
  /** First JPEG quality to try (0–1). */
  quality: number;
}

/**
 * OCR scans (ID front/back, marriage certificate, passport):
 * 2000 px long edge at q0.85 — the exact input the OCR pipeline
 * has been measured with on real card photos, so this batch does
 * not change extraction behaviour. A card filling most of a
 * 2000 px frame keeps the printed name/number strokes well above
 * what Tesseract/Paddle need; going smaller is what kills small
 * print, so the ladder below only shrinks further when the byte
 * target forces it (noisy high-ISO shots).
 */
export const OCR_PROFILE: ImageUploadProfile = { maxEdge: 2000, quality: 0.85 };

/**
 * Expense receipts + payment proofs: 1280 px at q0.7 (~200 KB
 * typical) — the long-standing house rule; these are read by
 * humans in approvals, not by OCR.
 */
export const RECEIPT_PROFILE: ImageUploadProfile = { maxEdge: 1280, quality: 0.7 };

/**
 * Room photos: 1600 px at q0.82 — sharp enough to sell the room in
 * the assistant gallery / booking screens, small enough (~300–600 KB
 * typical) that the weak reception PC compresses and uploads several
 * in a row without stalling. The uploader sends them one request at
 * a time with a 1.5 MB target, far under the platform body cap.
 */
export const ROOM_PHOTO_PROFILE: ImageUploadProfile = { maxEdge: 1600, quality: 0.82 };
export const ROOM_PHOTO_TARGET_BYTES = 1.5 * 1024 * 1024;

export interface EncodeAttempt {
  maxEdge: number;
  quality: number;
}

/**
 * Ordered encode attempts for a profile. The encoder tries them
 * in order and stops at the first result at/under the byte
 * target. Quality steps down before dimensions do (cheaper in
 * legibility per byte saved), dimensions only as a last resort.
 * In practice the first attempt passes for almost every photo;
 * the rest exist so an extreme-noise shot degrades gracefully
 * instead of dying on the platform cap.
 */
export function encodeAttempts(profile: ImageUploadProfile): EncodeAttempt[] {
  const q = (v: number) => Math.max(0.5, Math.round(v * 100) / 100);
  const raw: EncodeAttempt[] = [
    { maxEdge: profile.maxEdge, quality: q(profile.quality) },
    { maxEdge: profile.maxEdge, quality: q(profile.quality - 0.1) },
    { maxEdge: profile.maxEdge, quality: q(profile.quality - 0.2) },
    { maxEdge: Math.round(profile.maxEdge * 0.8), quality: q(profile.quality - 0.15) },
    { maxEdge: Math.round(profile.maxEdge * 0.64), quality: q(profile.quality - 0.2) }
  ];
  const seen = new Set<string>();
  return raw.filter((a) => {
    const key = `${a.maxEdge}@${a.quality}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Scale (w,h) so the long edge is at most maxEdge; never upscale. */
export function scaledDimensions(
  width: number,
  height: number,
  maxEdge: number
): { width: number; height: number; downscaled: boolean } {
  const longEdge = Math.max(width, height);
  if (longEdge <= maxEdge) return { width, height, downscaled: false };
  const scale = maxEdge / longEdge;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    downscaled: true
  };
}

export function isHeicLike(name: string | undefined, type: string | undefined): boolean {
  const t = (type || '').toLowerCase();
  if (t === 'image/heic' || t === 'image/heif' || t === 'image/heic-sequence' || t === 'image/heif-sequence') return true;
  return /\.(heic|heif)$/i.test(name || '');
}

export function isPdfLike(name: string | undefined, type: string | undefined): boolean {
  if ((type || '').toLowerCase() === 'application/pdf') return true;
  return /\.pdf$/i.test(name || '');
}

export function isImageLike(name: string | undefined, type: string | undefined): boolean {
  if ((type || '').toLowerCase().startsWith('image/')) return true;
  return /\.(jpe?g|png|webp|gif|bmp|heic|heif)$/i.test(name || '');
}

export type UploadDecision =
  /** Non-image (e.g. PDF receipt) within target: send unchanged. */
  | 'passthrough'
  /** Image: decode + re-encode in the browser, then send. */
  | 'compress'
  /** Non-image over target: cannot shrink it here — clear error. */
  | 'reject-oversize';

/**
 * Decide what to do with a picked file before any decoding.
 * Images always go through the encoder (predictable JPEG +
 * EXIF orientation baked in + guaranteed byte target); only
 * non-images pass through, and only within the target.
 */
export function uploadDecision(
  meta: { name?: string; type?: string; size: number },
  targetBytes: number = UPLOAD_TARGET_BYTES
): UploadDecision {
  if (isImageLike(meta.name, meta.type)) return 'compress';
  return meta.size <= targetBytes ? 'passthrough' : 'reject-oversize';
}

export type ImageUploadErrorCode =
  | 'HEIC_UNSUPPORTED'
  | 'IMAGE_TOO_LARGE'
  | 'IMAGE_DECODE_FAILED'
  | 'FILE_TOO_LARGE';

export const IMAGE_UPLOAD_ERRORS: Record<ImageUploadErrorCode, { ar: string; en: string }> = {
  HEIC_UNSUPPORTED: {
    ar: 'صيغة الصورة HEIC (آيفون) غير مدعومة هنا — غيّر إعدادات كاميرا الآيفون إلى «الأكثر توافقًا» (Most Compatible) أو صوّر بصيغة JPEG وحاول تاني',
    en: 'HEIC (iPhone) photos are not supported here — set the iPhone camera to “Most Compatible” or retake as JPEG and try again'
  },
  IMAGE_TOO_LARGE: {
    ar: 'الصورة كبيرة جدًا حتى بعد الضغط — صوّر البطاقة من أقرب بحيث تملأ الشاشة، أو قلّل دقة الكاميرا، وحاول تاني',
    en: 'The photo is still too large after compression — retake it closer so the card fills the frame, or lower the camera resolution, and try again'
  },
  IMAGE_DECODE_FAILED: {
    ar: 'تعذّرت قراءة الصورة — صوّر البطاقة تاني بصيغة JPEG وحاول مرة أخرى',
    en: 'Could not read the photo — retake it as JPEG and try again'
  },
  FILE_TOO_LARGE: {
    ar: 'حجم الملف كبير جدًا للرفع — اختر ملفًا أصغر من 3.5 ميجا وحاول تاني',
    en: 'The file is too large to upload — choose a file under 3.5 MB and try again'
  }
};
