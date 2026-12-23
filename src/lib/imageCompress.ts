import { apiFetch } from './api';
import {
  encodeAttempts,
  IMAGE_UPLOAD_ERRORS,
  isHeicLike,
  OCR_PROFILE,
  RECEIPT_PROFILE,
  ROOM_PHOTO_PROFILE,
  ROOM_PHOTO_TARGET_BYTES,
  scaledDimensions,
  UPLOAD_TARGET_BYTES,
  uploadDecision,
  type ImageUploadErrorCode,
  type ImageUploadProfile
} from './imageUploadPlan';

export { OCR_PROFILE, RECEIPT_PROFILE, ROOM_PHOTO_PROFILE, ROOM_PHOTO_TARGET_BYTES, UPLOAD_TARGET_BYTES };
export type { ImageUploadErrorCode, ImageUploadProfile };

/** Typed upload-preparation failure; message is Arabic (house
 *  default), `code` lets bilingual screens show the English text
 *  from IMAGE_UPLOAD_ERRORS instead. */
export class ImageUploadError extends Error {
  code: ImageUploadErrorCode;
  constructor(code: ImageUploadErrorCode) {
    super(IMAGE_UPLOAD_ERRORS[code].ar);
    this.code = code;
  }
}

export interface PreparedUpload {
  blob: Blob;
  width: number;
  height: number;
  /** True when the image was resized down from its original size. */
  downscaled: boolean;
  /** True when the file is sent byte-for-byte (non-image only). */
  passthrough: boolean;
}

type UploadSource = Blob & { name?: string };

/**
 * Decode an image blob honouring EXIF orientation, so a card
 * photographed in portrait is never uploaded rotated.
 * createImageBitmap with imageOrientation 'from-image' is the
 * deterministic path; the <img> fallback covers old Safari
 * (which applies EXIF to img rendering itself).
 */
async function decodeImage(file: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() };
    } catch {
      /* fall through to the img path / decode-failure handling */
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('image decode failed'));
      el.src = url;
    });
    return { source: img, width: img.naturalWidth, height: img.naturalHeight, close: () => URL.revokeObjectURL(url) };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

function encodeJpeg(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
}

/**
 * Make a picked file upload-ready under the Vercel 4.5 MB
 * request-body cap (target 3.5 MB — see imageUploadPlan.ts).
 *
 * - Images: decoded (EXIF orientation baked in) and re-encoded
 *   as JPEG following the profile's attempt ladder until the
 *   result fits the target. All steps are async (bitmap decode,
 *   canvas.toBlob) and the ladder yields to the UI between
 *   attempts, so a weak reception PC never freezes the tab;
 *   callers keep showing their existing progress state.
 * - Non-images (PDF receipts): passed through unchanged within
 *   the target, clear Arabic error above it.
 * - HEIC: Chrome/Android canvas cannot decode it — clear Arabic
 *   message (iPhone "Most Compatible" setting). Safari can
 *   decode it, in which case it simply becomes a JPEG here.
 *   No HEIC library is bundled (it would add ~1 MB+ to the
 *   reception bundle for an iPhone-only edge case).
 * - Decode failure on a small JPEG/PNG/WebP: the original is
 *   uploaded as-is (the server validates content anyway);
 *   anything else gets a clear retake message instead of a
 *   platform 413 surprise.
 */
export async function prepareImageForUpload(
  file: UploadSource,
  profile: ImageUploadProfile = RECEIPT_PROFILE,
  targetBytes: number = UPLOAD_TARGET_BYTES
): Promise<PreparedUpload> {
  const decision = uploadDecision({ name: file.name, type: file.type, size: file.size }, targetBytes);
  if (decision === 'passthrough') {
    return { blob: file, width: 0, height: 0, downscaled: false, passthrough: true };
  }
  if (decision === 'reject-oversize') {
    throw new ImageUploadError('FILE_TOO_LARGE');
  }

  let decoded: Awaited<ReturnType<typeof decodeImage>>;
  try {
    decoded = await decodeImage(file);
  } catch {
    if (isHeicLike(file.name, file.type)) throw new ImageUploadError('HEIC_UNSUPPORTED');
    const serverReadable = ['image/jpeg', 'image/png', 'image/webp'].includes((file.type || '').toLowerCase());
    if (serverReadable && file.size <= targetBytes) {
      return { blob: file, width: 0, height: 0, downscaled: false, passthrough: true };
    }
    throw new ImageUploadError(file.size > targetBytes ? 'IMAGE_TOO_LARGE' : 'IMAGE_DECODE_FAILED');
  }

  try {
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new ImageUploadError('IMAGE_DECODE_FAILED');

    let last: PreparedUpload | null = null;
    for (const attempt of encodeAttempts(profile)) {
      const { width, height, downscaled } = scaledDimensions(decoded.width, decoded.height, attempt.maxEdge);
      canvas.width = width;
      canvas.height = height;
      ctx.drawImage(decoded.source, 0, 0, width, height);
      const blob = await encodeJpeg(canvas, attempt.quality);
      if (!blob) continue;
      last = { blob, width, height, downscaled, passthrough: false };
      if (blob.size <= targetBytes) return last;
      // Yield so progress UI paints between attempts on slow PCs.
      await new Promise((r) => setTimeout(r, 0));
    }
    // Even the smallest ladder step is over target (extreme noise):
    // a clear retake message beats a platform 413.
    void last;
    throw new ImageUploadError('IMAGE_TOO_LARGE');
  } finally {
    decoded.close();
  }
}

/**
 * Compress a receipt/proof photo client-side (1280px, JPEG ~70%,
 * ~200 KB typical) before upload. Kept as the shared entry point
 * for expense receipts and payment proofs.
 */
export async function compressImage(file: File): Promise<Blob> {
  const { blob } = await prepareImageForUpload(file, RECEIPT_PROFILE);
  return blob;
}

/** Compress one room photo (1600px, JPEG q0.82, ≤1.5 MB target).
 *  Callers compress sequentially — one decode at a time keeps the
 *  weak reception device responsive. */
export async function compressRoomPhoto(file: File): Promise<Blob> {
  const { blob } = await prepareImageForUpload(file, ROOM_PHOTO_PROFILE, ROOM_PHOTO_TARGET_BYTES);
  return blob;
}

/** Compress + upload a payment-proof photo; returns the stored
 *  storage key (e.g. `payment-proofs/pay-….jpg`) and a local
 *  preview URL for the thumbnail. */
export async function uploadProofPhoto(file: File): Promise<{ path: string; previewUrl: string }> {
  const blob = await compressImage(file);
  const fd = new FormData();
  fd.append('file', blob, 'proof.jpg');
  const out = await apiFetch<{ path: string }>('/api/payments/proofs', { method: 'POST', body: fd });
  return { path: out.path, previewUrl: URL.createObjectURL(blob) };
}

/** Served URL for a stored proof path (auth-gated file endpoint). */
export function proofFileUrl(path: string): string {
  return `/api/files/${path}`;
}
