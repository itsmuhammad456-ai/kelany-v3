// Server-side perspective correction for OCR scans.
//
// The client sends the ORIGINAL photo + 4 corner points (relative 0–1)
// in the `perspective` form field. The server warps the card quad to a
// straight rectangle and OVERWRITES the uploaded file with the flattened
// JPEG — so the stored image (and therefore the review preview, via
// /api/ocr/image/:id) is the flattened card, and the OCR engine sees
// straight text lines instead of a tilted trapezoid.
//
// Why server-side: sharp already decodes/encodes here, the warp itself
// is dependency-free pixel math (src/lib/perspectiveWarp.ts), and the
// reception PC stays out of the ~1.6M-sample loop. No new dependency:
// sharp cannot do a perspective warp itself, so the warp is implemented
// by hand on the raw RGB buffer (inverse map + bilinear sampling).
import fs from 'node:fs';
import sharp from 'sharp';
import {
  validateRelativeQuad,
  relativeToAbsolute,
  quadOutputSize,
  warpPerspectiveRgb,
  type WarpPoint
} from '../../src/lib/perspectiveWarp.ts';

export class PerspectiveError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Warp the image at `filePath` (in place) so the quad becomes a straight
 * rectangle. `rawCorners` is the parsed `perspective` form field: 4
 * relative {x, y} points, [top-left, top-right, bottom-right, bottom-left].
 * Returns the flattened dimensions. Throws PerspectiveError (400) for a
 * bad quad; any other failure is an unexpected engine error.
 */
export async function applyPerspectiveToFile(filePath: string, rawCorners: unknown): Promise<{ width: number; height: number }> {
  const badQuad = validateRelativeQuad(rawCorners);
  if (badQuad) throw new PerspectiveError('INVALID_PERSPECTIVE', badQuad);
  const corners = rawCorners as WarpPoint[];
  const input = fs.readFileSync(filePath);
  const { data, info } = await sharp(input)
    .rotate() // uploaded files are canvas re-encodes (orientation already baked); no-op in practice, harmless if EXIF survives
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const quad = relativeToAbsolute(corners, info.width, info.height);
  const { width, height } = quadOutputSize(quad);
  const warped = warpPerspectiveRgb(data, info.width, info.height, quad, width, height);
  const jpeg = await sharp(Buffer.from(warped), { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 90 })
    .toBuffer();
  fs.writeFileSync(filePath, jpeg);
  return { width, height };
}
