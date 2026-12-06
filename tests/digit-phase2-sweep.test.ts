// Phase-2 absolute rotation sweep (OCR segmentation track, 2026-12-05).
//
// Mechanism (measured on real-20): the strip deskew estimate can be
// wrong by ~10deg when the strip's dominant lines are card edges, not
// the digit row. WA0002's estimator returns -5deg, sending the search
// to +5deg, while the row is level at -3..-8deg raw — and the old
// relative +/-3deg phase-2 rotations could never reach it, so the
// number stayed empty (3/5). Phase 2 now sweeps ABSOLUTE rotations of
// the raw strip, outward from 0deg in 2deg steps; the winning windows
// are >=5deg wide, so 2deg steps cannot skip one.
//
// This test pins the mechanism synthetically (committed fixture only,
// no real photos): a strip whose row is tilted -6deg AND whose skew
// estimator is fooled by a long dark decoy band sloping the other way
// (+5deg). The old code abstains on it (verified by stashing the fix:
// null, min_margin 0.0000); the new code reads the true number.
//
// All gates are unchanged (MSE 0.10, agree >= 12, unofficial mod-11
// reject-only checksum, structure, DOB cross-check) — a number the
// reader returns here is still UNVERIFIED until reception review.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import sharp from 'sharp';
import { cropIdStripBand } from '../server/services/ocrPreprocess.ts';
import {
  decodeGrey,
  rotateGrey,
  estimateSkewAngle,
  readIdStrip,
} from '../server/services/digitReader.ts';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const FIXTURE_01 = path.join(HERE, 'fixtures/01-egypt-id-front-clean.png');
const TRUTH_NUMBER = '29205150102316'; // synthetic fixture truth (01 .truth.json)

/** Paint a long dark band (a fake card edge) onto a grey image. */
function paintBand(grey: { data: Uint8Array; width: number; height: number }, angleDeg: number, yTop: number, thick: number, value: number): void {
  const { data, width: w, height: h } = grey;
  const tan = Math.tan((angleDeg * Math.PI) / 180);
  const x0 = Math.floor(w * 0.25);
  const x1 = Math.floor(w * 0.85);
  for (let x = x0; x < x1; x++) {
    const yc = Math.round(yTop + (x - x0) * tan);
    for (let dy = -Math.floor(thick / 2); dy <= Math.floor(thick / 2); dy++) {
      const y = yc + dy;
      if (y >= 0 && y < h) data[y * w + x] = value;
    }
  }
}

async function greyToPng(grey: { data: Uint8Array; width: number; height: number }): Promise<Buffer> {
  return sharp(Buffer.from(grey.data), {
    raw: { width: grey.width, height: grey.height, channels: 1 },
  })
    .png()
    .toBuffer();
}

/**
 * Fixture-01 strip, tilted -6deg (row needs a -6deg correction to
 * level) with a +5deg decoy band near the top (above the digit row, so
 * it cannot touch the row's cells — it only fools the skew estimator).
 */
async function buildFooledStrip(): Promise<Buffer> {
  const fixture = await sharp(FIXTURE_01).png().toBuffer();
  const stripBuf = await cropIdStripBand(fixture);
  const base = await decodeGrey(stripBuf);
  const tilted = rotateGrey(base, -6);
  const decoy = { data: new Uint8Array(tilted.data), width: tilted.width, height: tilted.height };
  paintBand(decoy, 5, 40, 22, 30);
  return greyToPng(decoy);
}

test('phase-2 sweep: skew estimator is fooled to the wrong side by the decoy band', async () => {
  const fixture = await sharp(FIXTURE_01).png().toBuffer();
  const base = await decodeGrey(await cropIdStripBand(fixture));
  assert.ok(Math.abs(estimateSkewAngle(base)) < 1, `level strip skew should be ~0, got ${estimateSkewAngle(base)}`);
  const tilted = rotateGrey(base, -6);
  // Without the decoy the estimator sees the row (boundary -5deg).
  assert.ok(estimateSkewAngle(tilted) < 0, `tilted strip skew should be negative, got ${estimateSkewAngle(tilted)}`);
  const decoy = { data: new Uint8Array(tilted.data), width: tilted.width, height: tilted.height };
  paintBand(decoy, 5, 40, 22, 30);
  const fooled = estimateSkewAngle(decoy);
  assert.ok(fooled > 0, `decoy must flip the estimate to the wrong (positive) side, got ${fooled}`);
});

test('phase-2 sweep: fooled-estimator strip reads the true number', async () => {
  const stripBuf = await buildFooledStrip();
  const read = await readIdStrip(stripBuf);
  assert.equal(read.number, TRUTH_NUMBER, `must read the true number, got ${read.number} (mse ${read.meanMse})`);
  assert.ok(read.meanMse < 0.1, `MSE ${read.meanMse} must pass the 0.10 gate`);
  assert.ok(read.agree >= 12, `agree ${read.agree} must pass the 12/14 gate`);
});
