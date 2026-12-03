// Magic-bytes validation for OCR uploads (WP-1 DoS fix).
//
// WHY THIS EXISTS: the baseline run proved a non-image upload kills the
// whole server — `POST /api/ocr/scan` with a .txt file made Tesseract's
// `pixReadStream` throw inside its worker thread, uncaught, and Node
// exited; /api/health went unreachable. The multer MIME filter alone
// cannot prevent this: multer trusts the client-supplied Content-Type,
// so a text file spoofed as image/png sails through. Magic bytes are
// read from the actual file content and cannot be spoofed that way.
//
// RULE: no byte that is not a JPEG/PNG/WebP ever reaches sharp or
// Tesseract. Both the route (before runDocumentOcr) and preprocessImage
// (defense in depth, for any future caller) enforce this.
export type SupportedImageFormat = 'jpeg' | 'png' | 'webp';

/** Detect the image format from the first bytes, or null if not a supported image. */
export function detectImageFormat(buf: Buffer): SupportedImageFormat | null {
  if (!buf || buf.length < 3) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'png';
  }
  // WebP: "RIFF" + 4 size bytes + "WEBP"
  if (
    buf.length >= 12 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

export function isSupportedImage(buf: Buffer): boolean {
  return detectImageFormat(buf) !== null;
}
