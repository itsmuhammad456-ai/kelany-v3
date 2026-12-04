// OCR scan diagnostics + empty-first-pass retry (2026-12-04 zero-read
// investigation). A perfect photo of a real card returned 0% confidence
// with all fields empty on the user's machine while the same card reads
// (partially) in the VM — and the old code gave us NO visibility into
// where the scan broke: the worker logger was silenced, the language
// path was never logged, and a corrupt cached language pack could
// silently override the bundled files. These tests pin the fixes:
//  - describeLangPath reports the bundled source + exact pack sizes.
//  - A scan returns diagnostics (version, lang source, preprocessed
//    image stats, per-pass text lengths) and logs them.
//  - An ~empty first pass retries once on the near-original image
//    instead of returning a 0% result.
//  - The tesseract.js disk cache is bypassed (cacheMethod 'none') when
//    a local langPath is set, so a stale cache can never override it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import {
  BUNDLED_FAST_SIZES,
  bundledTessdataDir,
  describeLangPath,
  langPathForLangs
} from '../server/services/ocrLanguages.ts';
import { runDocumentOcr, shutdownOcrPool, shutdownPaddleEngine } from '../server/services/ocrService.ts';
import { resizeOnlyImage } from '../server/services/ocrPreprocess.ts';
import { APP_VERSION } from '../server/version.ts';

// Empty stand-in for a fresh machine's data/tessdata/ (nothing cached,
// nothing downloaded — the bundled packs must carry the scan alone).
const emptyCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-empty-tessdata-'));
process.env.KELANY_TESSDATA_DIR = emptyCacheDir;

test.after(async () => {
  await shutdownOcrPool();
  await shutdownPaddleEngine();
  delete process.env.KELANY_TESSDATA_DIR;
  fs.rmSync(emptyCacheDir, { recursive: true, force: true });
});

test('bundled fast packs have the pinned exact sizes', () => {
  const dir = bundledTessdataDir('fast');
  for (const [lang, size] of Object.entries(BUNDLED_FAST_SIZES)) {
    const actual = fs.statSync(path.join(dir, `${lang}.traineddata`)).size;
    assert.equal(actual, size, `${lang}.traineddata size ${actual} !== pinned ${size}`);
  }
});

test('describeLangPath reports bundled source + exact sizes when cache is empty', () => {
  const desc = describeLangPath(['eng', 'ara'], 'fast');
  assert.equal(desc.source, 'bundled');
  assert.equal(desc.langPath, bundledTessdataDir('fast'));
  assert.deepEqual(
    desc.files.map((f) => `${f.lang}=${f.size}:ok=${f.ok}`),
    ['eng=4113088:ok=true', 'ara=1432056:ok=true']
  );
  assert.equal(langPathForLangs(['eng', 'ara'], 'fast'), bundledTessdataDir('fast'));
});

test('resizeOnlyImage returns a resized PNG without the full pipeline', async () => {
  const fixture = '/home/hatch/workspace/ocr/fixtures/01-egypt-id-front-clean.png';
  const buf = fs.readFileSync(fixture);
  const out = await resizeOnlyImage(buf, 'fast');
  assert.equal(out.subarray(1, 4).toString('latin1'), 'PNG');
  const meta = await sharp(out).metadata();
  assert.ok(Math.max(meta.width || 0, meta.height || 0) <= 1600);
});

test('scan of a clean fixture returns diagnostics with real text', async () => {
  const fixture = '/home/hatch/workspace/ocr/fixtures/01-egypt-id-front-clean.png';
  const r = await runDocumentOcr(fixture, { documentType: 'NATIONAL_ID', side: 'front', mode: 'fast' });
  assert.ok(r.diagnostics, 'diagnostics missing');
  assert.equal(r.diagnostics.version, APP_VERSION);
  assert.equal(r.diagnostics.langPathSource, 'bundled');
  assert.ok(r.diagnostics.rawTextLen > 50, `rawTextLen ${r.diagnostics.rawTextLen}`);
  assert.ok(r.diagnostics.firstPassChars > 20, `firstPassChars ${r.diagnostics.firstPassChars}`);
  assert.equal(r.diagnostics.retry, 'none');
  assert.ok(r.diagnostics.fieldsFilled >= 1, `fieldsFilled ${r.diagnostics.fieldsFilled}`);
  assert.ok(r.diagnostics.preprocessed.stddev > 5, `preprocessed stddev ${r.diagnostics.preprocessed.stddev} — image looks blank`);
  assert.ok(r.diagnostics.preprocessed.mean < 250, `preprocessed mean ${r.diagnostics.preprocessed.mean} — image looks blank`);
});

test('scan of a blank image retries on the near-original and stays honest (0%)', async () => {
  const blank = await sharp({ create: { width: 1600, height: 1200, channels: 3, background: '#ffffff' } })
    .png()
    .toBuffer();
  const tmp = path.join(os.tmpdir(), `kelany-blank-${Date.now()}.png`);
  fs.writeFileSync(tmp, blank);
  try {
    const r = await runDocumentOcr(tmp, { documentType: 'NATIONAL_ID', side: 'front', mode: 'fast' });
    assert.ok(r.diagnostics, 'diagnostics missing');
    // First pass reads ~nothing from a blank page, so the retry must fire.
    assert.equal(r.diagnostics.retry, 'raw-resize');
    assert.ok(r.diagnostics.firstPassChars < 20, `firstPassChars ${r.diagnostics.firstPassChars}`);
    // The retry also reads ~nothing (the page really is blank) — the
    // scan stays honest at 0% instead of inventing fields.
    assert.equal(r.diagnostics.retryChars, 0);
    assert.equal(r.overallConfidence, 0);
    assert.equal(r.diagnostics.fieldsFilled, 0);
    // The blank preprocessed image is visible in the stats (mean 255).
    assert.equal(r.diagnostics.preprocessed.mean, 255);
    assert.equal(r.diagnostics.preprocessed.stddev, 0);
    // The retry is logged as a warning, not hidden.
    assert.ok(r.warnings.some((w) => w.includes('also read almost nothing')));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});
