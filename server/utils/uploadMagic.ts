/**
 * Magic-bytes sniffing for uploaded proof/receipt files.
 *
 * The client-declared mimetype and filename extension are attacker
 * controlled: an SVG/HTML file (stored XSS when opened inline) can
 * arrive as `image/png` / `receipt.jpg`. The bytes decide — only
 * real JPEG / PNG / WebP (and PDF for expense receipts) pass, and
 * the stored name + content type come from the sniffed kind, never
 * from the client.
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
  const head = buffer.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
  if (head.startsWith('<') || head.includes('<svg') || head.includes('<html') || head.includes('<!doctype')) {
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
