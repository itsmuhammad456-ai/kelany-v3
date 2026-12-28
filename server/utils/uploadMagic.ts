import sharp from 'sharp';

/**
 * Magic-bytes sniffing for uploaded proof/receipt files.
 *
 * The client-declared mimetype and filename extension are attacker
 * controlled: an SVG/HTML file (stored XSS when opened inline) can
 * arrive as `image/png` / `receipt.jpg`. The bytes decide — only
 * real JPEG / PNG / WebP (and PDF for expense receipts) pass, and
 * the stored name + content type come from the sniffed kind, never
 * from the client.
 *
 * QA 2026-12-26: sniffing alone is NOT enough. A 12-byte fake header,
 * a truncated file, a dimension bomb (100000x100000 header), a
 * polyglot (real JPEG + appended HTML/script) and EXIF payloads
 * (GPS, comments) all passed the sniff and were stored verbatim on
 * the receipt/proof surfaces. Images are therefore decoded with a
 * pixel cap and RE-ENCODED (sanitizeImageUpload): what is stored is
 * a clean image of the sniffed format — nothing appended, no EXIF.
 * PDFs cannot be re-encoded here, so they must be structurally
 * plain (isSafePdf: EOF at the end, no active content) and are
 * served as attachments.
 */
export interface SniffedUpload {
  kind: 'jpeg' | 'png' | 'webp' | 'pdf';
  ext: string;
  contentType: string;
}

export function sniffUpload(buffer: Buffer, opts: { allowPdf?: boolean } = {}): SniffedUpload | null {
  if (!buffer || buffer.length < 12) return null;
  // Explicit text payloads (SVG / HTML / XML) never pass, whatever
  // the declared type — they are the disguised-XSS case.
  // Only a text payload AT BYTE 0 is the disguised-XSS case. Scanning
  // deeper false-rejects real small images (EXIF JPEG + appended
  // tail, or compressed bytes that happen to contain '<svg') — the
  // magic bytes + decode/re-encode below are the real gate.
  const head = buffer.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<')) {
    return null;
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { kind: 'jpeg', ext: '.jpg', contentType: 'image/jpeg' };
  }
  if (
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47 &&
    buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a
  ) {
    return { kind: 'png', ext: '.png', contentType: 'image/png' };
  }
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { kind: 'webp', ext: '.webp', contentType: 'image/webp' };
  }
  if (opts.allowPdf && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return { kind: 'pdf', ext: '.pdf', contentType: 'application/pdf' };
  }
  return null;
}

/**
 * Decode + re-encode an uploaded image server-side. Returns clean
 * bytes of the same format, or null when the bytes are not a real,
 * decodable image within the pixel cap (fake header, truncated,
 * dimension bomb). EXIF orientation is applied, then all metadata
 * (EXIF/GPS/comments) and any appended polyglot payload are gone —
 * sharp writes only the pixels it decoded.
 */
export async function sanitizeImageUpload(
  buffer: Buffer,
  kind: 'jpeg' | 'png' | 'webp',
  maxPixels = 64_000_000
): Promise<Buffer | null> {
  if (!buffer || buffer.length === 0) return null;
  try {
    const pipeline = sharp(buffer, { limitInputPixels: maxPixels, failOn: 'error' }).rotate();
    const clean = kind === 'jpeg'
      ? await pipeline.jpeg({ quality: 90 }).toBuffer()
      : kind === 'png'
        ? await pipeline.png().toBuffer()
        : await pipeline.webp({ quality: 90 }).toBuffer();
    return clean.length ? clean : null;
  } catch {
    return null;
  }
}

/**
 * A receipt PDF must be a plain document: header at byte 0, %%EOF
 * at the very end (nothing appended after it — the PDF/HTML
 * polyglot case), and no active content (JavaScript, open actions,
 * launch/embedded files). Compressed object streams can hide the
 * markers, which is why PDFs are additionally served as
 * attachments under a sandbox CSP — this check is one layer, not
 * the only one. A scanned/photographed receipt never needs scripts.
 */
export function isSafePdf(buffer: Buffer): boolean {
  if (!buffer || buffer.length < 32) return false;
  if (buffer.subarray(0, 5).toString('ascii') !== '%PDF-') return false;
  const tail = buffer.subarray(Math.max(0, buffer.length - 1024)).toString('latin1');
  const eof = tail.lastIndexOf('%%EOF');
  if (eof < 0) return false;
  if (tail.slice(eof + 5).trim().length > 0) return false;
  // QA 2026-12-28: PDF names accept #xx hex escapes (/Java#53cript is
  // /JavaScript to every reader), so normalise escapes before the
  // marker scan — a plain text search was trivially evaded. /URI,
  // /AcroForm and /XFA join the list: a receipt never needs clickable
  // links or form actions either.
  const text = buffer
    .toString('latin1')
    .replace(/#([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return !/\/(JavaScript|JS|OpenAction|AA|Launch|EmbeddedFile|RichMedia|SubmitForm|ImportData|URI|AcroForm|XFA)\b/.test(text);
}

/**
 * An uploaded filename echoed back in an Arabic error message:
 * strip control chars, bidi overrides/isolates and zero-width
 * marks (visual spoofing of the message) and cap the length.
 * The name is never used as a storage path — stored names are
 * server-generated — this is display safety only.
 */
export function safeUploadDisplayName(name: unknown): string {
  const cleaned = String(name || '')
    .replace(/[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, '')
    .trim()
    .slice(0, 80);
  return cleaned || 'الملف';
}

/**
 * QA 2026-12-26: new receipt/proof keys embed their property
 * (`exp-p<id>-…` / `pay-p<id>-…`). Attaching another property's key to
 * your own expense/payment would launder it past the download proxy's
 * property check, so attach paths refuse a scoped key owned by a
 * different property. Legacy unscoped keys stay attachable (the proxy
 * still requires a same-property DB reference to serve them).
 */
export function uploadKeyBelongsToOtherProperty(path: string | null | undefined, propertyId: number): boolean {
  if (!path) return false;
  const name = String(path).split('/').pop() || '';
  const m = /^(?:exp|pay)-p(\d+)-/.exec(name);
  return m !== null && Number(m[1]) !== propertyId;
}
