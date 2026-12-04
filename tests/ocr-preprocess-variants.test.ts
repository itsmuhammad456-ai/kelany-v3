// Variants of the OCR preprocess pipeline (2026-12-04): a step is kept
// only if it beats the minimal variant on measured OCR output.
//  - preprocessMinimal(): EXIF rotate + resize + greyscale only.
//  - preprocessImage() opt-outs: { skipMedian, skipNormalise }, recorded
//    in stepsApplied as `median-skipped(opt-out)` / `normalise-skipped(opt-out)`.
//  - preprocessedLooksBlank(): degenerate-output detector (pure function).
// Default behaviour is pinned exactly: with no opts the stepsApplied
// list must be identical to the pre-change pipeline.
// Synthetic images only (sharp-generated); no fixtures, no OCR engines.
import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  preprocessImage,
  preprocessMinimal,
  preprocessedLooksBlank,
  PreprocessError
} from '../server/services/ocrPreprocess.ts';

/** White page with black "text bars" + a few mid-grey bars: a healthy
 *  high-contrast card-like image (probe stddev ~70, so normalise is
 *  skipped by the probe, not by an opt-out). */
async function makeTextBars(width = 2000, height = 1500): Promise<Buffer> {
  const bars: string[] = [];
  for (let i = 0; i < 12; i++) {
    const y = 80 + i * 110;
    const w = 900 + ((i * 173) % 900);
    bars.push(`<rect x="100" y="${y}" width="${w}" height="18" fill="#111111"/>`);
  }
  bars.push('<rect x="100" y="200" width="600" height="40" fill="#888888"/>');
  bars.push('<rect x="100" y="1450" width="1200" height="24" fill="#555555"/>');
  const svg =
    `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">` +
    `<rect width="${width}" height="${height}" fill="#ffffff"/>` +
    bars.join('') +
    '</svg>';
  return sharp(Buffer.from(svg)).png().toBuffer();
}

/** Washed-out low-contrast image: light-grey page, slightly darker bars.
 *  Probe stddev lands in the 5–25 band, so the full pipeline DOES apply
 *  normalise by default — the image that proves skipNormalise changes
 *  behaviour, not just the label. */
async function makeWashedOut(width = 2000, height = 1500): Promise<Buffer> {
  const bars: string[] = [];
  for (let i = 0; i < 12; i++) {
    const y = 80 + i * 110;
    bars.push(`<rect x="100" y="${y}" width="1500" height="18" fill="#c8c8c8"/>`);
  }
  const svg =
    `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">` +
    `<rect width="${width}" height="${height}" fill="#e8e8e8"/>` +
    bars.join('') +
    '</svg>';
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function makeWhite(width = 1000, height = 800): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 255, g: 255, b: 255 } }
  })
    .png()
    .toBuffer();
}

async function pngInfo(buf: Buffer) {
  const meta = await sharp(buf).metadata();
  const raw = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
  return { format: meta.format, width: meta.width, height: meta.height, raw: raw.data, rawChannels: raw.info.channels };
}

/** sharp writes a greyscale PNG as RGB(A) with R==G==B (metadata reports
 *  4 channels, sRGB) — so "grey" is proven by sampling pixels, not by
 *  counting channels. */
function assertGreyscale(raw: Buffer, channels: number, label: string) {
  assert.ok(channels === 3 || channels === 4, `${label}: expected 3-4 raw channels, got ${channels}`);
  for (let i = 0; i < raw.length; i += channels * 997) {
    assert.equal(raw[i], raw[i + 1], `${label}: pixel ${i / channels} not grey (R=${raw[i]} G=${raw[i + 1]})`);
    assert.equal(raw[i + 1], raw[i + 2], `${label}: pixel ${i / channels} not grey`);
  }
}

// --- 1. preprocessMinimal -------------------------------------------------

test('preprocessMinimal (fast): greyscale PNG, long edge 1600, no border', async () => {
  const img = await makeTextBars();
  const out = await preprocessMinimal(img, 'fast');
  const info = await pngInfo(out);
  assert.equal(info.format, 'png');
  assert.equal(info.width, 1600);
  assert.equal(info.height, 1200);
  assertGreyscale(info.raw, info.rawChannels, 'minimal fast');
  // No border: the full pipeline on the same image is 40 px wider/taller.
  const full = await preprocessImage(img, 'fast');
  assert.equal(full.width, 1640);
  assert.equal(full.height, 1240);
});

test('preprocessMinimal (accurate): long edge 2400, still greyscale PNG', async () => {
  // Input must be LARGER than 2400: the pipeline never upscales.
  const img = await makeTextBars(3000, 2250);
  const out = await preprocessMinimal(img, 'accurate');
  const info = await pngInfo(out);
  assert.equal(info.format, 'png');
  assert.equal(info.width, 2400);
  assert.equal(info.height, 1800);
  assertGreyscale(info.raw, info.rawChannels, 'minimal accurate');
});

test('preprocessMinimal: never upscales a smaller source', async () => {
  const img = await makeTextBars(1000, 800);
  const out = await preprocessMinimal(img, 'fast');
  const info = await pngInfo(out);
  assert.equal(info.width, 1000);
  assert.equal(info.height, 800);
});

test('preprocessMinimal: keeps mid-grey values (no threshold, no normalise)', async () => {
  const img = await makeTextBars();
  const out = await preprocessMinimal(img, 'fast');
  const { data } = await sharp(out).raw().toBuffer({ resolveWithObject: true });
  const values = new Set<number>(data);
  // White (255), black-ish bars (~17) and the mid-grey bars (~85/136)
  // must all survive: a thresholded/normalised output would be binary.
  const mid = [...values].filter((v) => v > 30 && v < 240);
  assert.ok(mid.length > 0, `expected mid-grey pixels, got values ${[...values].slice(0, 10)}`);
});

test('preprocessMinimal: non-image input is a typed 400, like the full pipeline', async () => {
  await assert.rejects(preprocessMinimal(Buffer.from('not an image'), 'fast'), (err: unknown) => {
    assert.ok(err instanceof PreprocessError);
    assert.equal((err as PreprocessError).code, 'UNSUPPORTED_FILE_TYPE');
    return true;
  });
});

// --- 2. skip opt-outs ------------------------------------------------------

test('skipMedian: recorded in stepsApplied, median step gone', async () => {
  const img = await makeTextBars();
  const res = await preprocessImage(img, 'fast', { skipMedian: true });
  assert.ok(res.stepsApplied.includes('median-skipped(opt-out)'), res.stepsApplied.join(','));
  assert.ok(!res.stepsApplied.includes('median(3x3)'), res.stepsApplied.join(','));
  assert.equal(res.width, 1640, 'border still applied with the opt-out');
});

test('skipNormalise: recorded, and actually suppresses normalise on a washed-out image', async () => {
  const img = await makeWashedOut();
  const def = await preprocessImage(img, 'fast');
  assert.ok(def.stepsApplied.includes('normalise'), `default must normalise a washed-out image: ${def.stepsApplied}`);
  const skipped = await preprocessImage(img, 'fast', { skipNormalise: true });
  assert.ok(skipped.stepsApplied.includes('normalise-skipped(opt-out)'), skipped.stepsApplied.join(','));
  assert.ok(!skipped.stepsApplied.includes('normalise'), skipped.stepsApplied.join(','));
});

test('both opt-outs together (accurate): both recorded, sharpen/threshold/border untouched', async () => {
  const img = await makeWashedOut();
  const res = await preprocessImage(img, 'accurate', { skipMedian: true, skipNormalise: true });
  assert.deepEqual(res.stepsApplied, [
    'grayscale',
    'resize(long-edge<=2400)',
    'normalise-skipped(opt-out)',
    'median-skipped(opt-out)',
    'sharpen',
    'adaptive-threshold(blur12,C15)',
    'border(20px)'
  ]);
});

// --- 3. preprocessedLooksBlank thresholds -----------------------------------

test('preprocessedLooksBlank: synthetic threshold table', () => {
  const cases: Array<[{ mean: number; stddev: number }, boolean, string]> = [
    [{ mean: 255, stddev: 0 }, true, 'pure white'],
    [{ mean: 200, stddev: 1.5 }, true, 'flat grey, stddev < 2'],
    [{ mean: 252, stddev: 4 }, true, 'near-white with faint noise'],
    [{ mean: 252, stddev: 5 }, false, 'boundary: stddev 5 is NOT < 5'],
    [{ mean: 200, stddev: 2 }, false, 'boundary: stddev 2 is NOT < 2, mean not > 250'],
    [{ mean: 251, stddev: 4.9 }, true, 'just inside the near-white band'],
    [{ mean: 250, stddev: 4.9 }, false, 'boundary: mean 250 is NOT > 250'],
    [{ mean: 180, stddev: 40 }, false, 'healthy card photo'],
    [{ mean: 255, stddev: 10 }, false, 'bright but textured — not blank'],
    [{ mean: 0, stddev: 0 }, true, 'pure black is flat too']
  ];
  for (const [stats, expected, label] of cases) {
    assert.equal(preprocessedLooksBlank(stats), expected, `${label}: ${JSON.stringify(stats)}`);
  }
});

test('preprocessedLooksBlank: a real white image through the full pipeline is blank', async () => {
  const img = await makeWhite();
  const res = await preprocessImage(img, 'fast');
  assert.equal(res.stats.mean, 255);
  assert.equal(res.stats.stddev, 0);
  assert.equal(preprocessedLooksBlank(res.stats), true);
});

test('preprocessedLooksBlank: a real text-bars image through the full pipeline is NOT blank', async () => {
  const img = await makeTextBars();
  const res = await preprocessImage(img, 'fast');
  assert.ok(res.stats.stddev > 20, `expected healthy stddev, got ${JSON.stringify(res.stats)}`);
  assert.equal(preprocessedLooksBlank(res.stats), false);
  // The minimal variant of the same image is not blank either.
  const minimal = await preprocessMinimal(img, 'fast');
  const { channels } = await sharp(minimal).stats();
  const ch0 = channels[0] || { mean: 0, stdev: 0 };
  assert.equal(preprocessedLooksBlank({ mean: ch0.mean, stddev: ch0.stdev }), false);
});

// --- 4. default behaviour unchanged -----------------------------------------

test('default fast pipeline steps are exactly the pre-change list', async () => {
  const img = await makeTextBars();
  const res = await preprocessImage(img, 'fast');
  assert.equal(res.stepsApplied.length, 5, res.stepsApplied.join(','));
  assert.equal(res.stepsApplied[0], 'grayscale');
  assert.equal(res.stepsApplied[1], 'resize(long-edge<=1600)');
  assert.match(res.stepsApplied[2], /^normalise-skipped\(stddev=[0-9.]+\)$/);
  assert.equal(res.stepsApplied[3], 'median(3x3)');
  assert.equal(res.stepsApplied[4], 'border(20px)');
  assert.equal(res.angleCorrected, 0, 'straight bars must not be deskewed');
});

test('default accurate pipeline steps are exactly the pre-change list', async () => {
  const img = await makeTextBars();
  const res = await preprocessImage(img, 'accurate');
  assert.equal(res.stepsApplied.length, 7, res.stepsApplied.join(','));
  assert.equal(res.stepsApplied[0], 'grayscale');
  assert.equal(res.stepsApplied[1], 'resize(long-edge<=2400)');
  assert.match(res.stepsApplied[2], /^normalise-skipped\(stddev=[0-9.]+\)$/);
  assert.equal(res.stepsApplied[3], 'median(3x3)');
  assert.equal(res.stepsApplied[4], 'sharpen');
  assert.equal(res.stepsApplied[5], 'adaptive-threshold(blur12,C15)');
  assert.equal(res.stepsApplied[6], 'border(20px)');
});

test('default washed-out image still gets normalise (probe-gated, unchanged)', async () => {
  const img = await makeWashedOut();
  const res = await preprocessImage(img, 'fast');
  assert.ok(res.stepsApplied.includes('normalise'), res.stepsApplied.join(','));
  assert.ok(res.stepsApplied.includes('median(3x3)'), res.stepsApplied.join(','));
});

test('explicit empty opts {} behave identically to no opts', async () => {
  const img = await makeTextBars();
  const a = await preprocessImage(img, 'fast');
  const b = await preprocessImage(img, 'fast', {});
  assert.deepEqual(b.stepsApplied, a.stepsApplied);
  assert.deepEqual(b.stats, a.stats);
  assert.equal(b.buffer.equals(a.buffer), true, 'identical opts must give byte-identical output');
});

// --- 5. deskew phantom guard (real-20 depth-2 track) ----------------------
// On real phone photos the skew estimator's variance curve is U-shaped
// (minimum at ~0 deg, rising to BOTH edges) because the probe is
// dominated by non-text structure — and the argmax lands exactly on the
// ±5 deg search boundary with a ratio up to 18x. Rotating by that
// phantom angle erases ALL text (0 chars in 15/20 first passes). A
// genuine skew curve is unimodal, so its MINIMUM sits at a search edge.
// The guard therefore trusts a peak only when the curve minimum is at
// (within one 0.5-deg step of) an edge. Vertical stripes are the pure
// synthetic phantom: every row crosses the same bars, so the 0-deg
// variance is ~0 and the curve rises to both edges.

async function makeVerticalStripes(width = 2000, height = 1500): Promise<Buffer> {
  const bars: string[] = [];
  for (let x = 0; x < width; x += 80) {
    bars.push(`<rect x="${x}" y="0" width="30" height="${height}" fill="#111111"/>`);
  }
  const svg =
    `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">` +
    `<rect width="${width}" height="${height}" fill="#ffffff"/>` +
    bars.join('') +
    '</svg>';
  return sharp(Buffer.from(svg)).png().toBuffer();
}

test('deskew phantom (U-curve): vertical stripes are NOT deskewed, skip recorded', async () => {
  const img = await makeVerticalStripes();
  const res = await preprocessImage(img, 'fast');
  assert.equal(res.angleCorrected, 0, `phantom must not rotate: ${res.stepsApplied}`);
  assert.ok(
    res.stepsApplied.includes('deskew-skipped(u-shaped-curve)'),
    `expected the skip marker, got: ${res.stepsApplied}`
  );
  assert.ok(
    !res.stepsApplied.some((s) => /^deskew\(/.test(s)),
    `no deskew step may fire on a phantom: ${res.stepsApplied}`
  );
});

test('genuine skew still deskews: fixture 03 (+3deg)', async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const p = '/home/hatch/workspace/ocr/fixtures/03-egypt-id-front-degraded.png';
  if (!existsSync(p)) {
    console.log('skip: fixture 03 missing');
    return;
  }
  const res = await preprocessImage(readFileSync(p), 'fast');
  assert.equal(res.angleCorrected, 3, `expected +3 correction, got ${res.angleCorrected}: ${res.stepsApplied}`);
  assert.ok(res.stepsApplied.includes('deskew(-3.0deg)'), res.stepsApplied.join(','));
});

test('genuine skew still deskews: fixture 04 (-5deg, boundary peak)', async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const p = '/home/hatch/workspace/ocr/fixtures/04-passport-td3-degraded.png';
  if (!existsSync(p)) {
    console.log('skip: fixture 04 missing');
    return;
  }
  const res = await preprocessImage(readFileSync(p), 'fast');
  assert.equal(res.angleCorrected, -5, `expected -5 correction, got ${res.angleCorrected}: ${res.stepsApplied}`);
  assert.ok(res.stepsApplied.includes('deskew(5.0deg)'), res.stepsApplied.join(','));
});
