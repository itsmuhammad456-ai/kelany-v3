// Speed / adversarial guards (2026-12-23): dimension bound, header
// sniffing, blank probe. Synthetic inputs only — no real documents.
// Measured before the fix (local, synthetic): 12000x9000 white JPEG
// 61.7 s / 737 MB peak RSS, 20000x200 strip 71.9 s, 200x20000 strip
// OOM-killed the process, white/black 1600x1000 burned 16.7-17.7 s of
// engine time to return 0%.
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import sharp from 'sharp';
import {
  boundOcrInputSize,
  probeBlankImage,
  sniffImageDimensions,
  PreprocessError
} from '../server/services/ocrPreprocess.ts';

function pngHeaderOnly(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

test('sniffImageDimensions reads PNG IHDR and JPEG SOF headers', async () => {
  assert.deepEqual(sniffImageDimensions(pngHeaderOnly(20000, 20000)), { width: 20000, height: 20000 });
  const jpeg = await sharp({ create: { width: 1600, height: 1000, channels: 3, background: '#888888' } })
    .jpeg()
    .toBuffer();
  assert.deepEqual(sniffImageDimensions(jpeg), { width: 1600, height: 1000 });
  assert.equal(sniffImageDimensions(Buffer.from('not an image at all, really')), null);
});

test('boundOcrInputSize rejects a decompression-bomb header before decode', async () => {
  await assert.rejects(
    () => boundOcrInputSize(pngHeaderOnly(20000, 20000)),
    (err: unknown) => err instanceof PreprocessError && err.code === 'IMAGE_TOO_LARGE'
  );
});

test('boundOcrInputSize rejects tiny and too-thin images with Arabic messages', async () => {
  const tiny = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#888888' } })
    .jpeg()
    .toBuffer();
  await assert.rejects(
    () => boundOcrInputSize(tiny),
    (err: unknown) =>
      err instanceof PreprocessError && err.code === 'LOW_RESOLUTION_IMAGE' && /صغيرة/.test(err.message)
  );
  const thin = await sharp({ create: { width: 2000, height: 20, channels: 3, background: '#888888' } })
    .jpeg()
    .toBuffer();
  await assert.rejects(
    () => boundOcrInputSize(thin),
    (err: unknown) => err instanceof PreprocessError && err.code === 'LOW_RESOLUTION_IMAGE'
  );
});

test('boundOcrInputSize downscales an oversized upload once to the bound', async () => {
  const big = await sharp({ create: { width: 6000, height: 4000, channels: 3, background: '#777777' } })
    .jpeg({ quality: 80 })
    .toBuffer();
  const bounded = await boundOcrInputSize(big);
  assert.equal(bounded.resized, true);
  assert.equal(Math.max(bounded.width, bounded.height), 4000);
  const normal = await sharp({ create: { width: 1600, height: 1000, channels: 3, background: '#777777' } })
    .jpeg()
    .toBuffer();
  const untouched = await boundOcrInputSize(normal);
  assert.equal(untouched.resized, false);
  assert.equal(untouched.buffer, normal);
});

test('probeBlankImage flags solid frames, not textured ones', async () => {
  const white = await sharp({ create: { width: 1600, height: 1000, channels: 3, background: '#ffffff' } })
    .jpeg()
    .toBuffer();
  assert.equal((await probeBlankImage(white)).blank, true);
  const black = await sharp({ create: { width: 1600, height: 1000, channels: 3, background: '#000000' } })
    .jpeg()
    .toBuffer();
  assert.equal((await probeBlankImage(black)).blank, true);
  // Half black / half white: high stddev, never blank.
  const half = await sharp({
    create: { width: 1600, height: 1000, channels: 3, background: '#000000' }
  })
    .composite([
      {
        input: await sharp({ create: { width: 800, height: 1000, channels: 3, background: '#ffffff' } })
          .png()
          .toBuffer(),
        left: 800,
        top: 0
      }
    ])
    .jpeg()
    .toBuffer();
  assert.equal((await probeBlankImage(half)).blank, false);
});
