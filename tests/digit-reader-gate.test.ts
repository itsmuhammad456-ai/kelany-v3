// MSE-gate ablation tests (2026-12-04) — the gate stays at 0.10.
//
// Findings (~/workspace/ocr-focus/gate-ablation-results.json, 9 images:
// 3 synthetic fixtures + 2 real cards x 3 crops each):
// - Outcomes are IDENTICAL at every MSE threshold 0.08 / 0.10 / 0.12 /
//   0.15 / 0.20 (7 MATCH, 1 EMPTY, 1 MISMATCH) — the MSE gate is not
//   the binding constraint, so there is no safe gate that rescues the
//   marginal card, and none is implemented here.
// - The marginal real card (mean MSE 0.0978 on the re-derived crop,
//   0.1002 in the earlier eval) abstains because of agree 11/14 and the
//   unofficial mod-11 checksum — NOT because of MSE. Without a DOB
//   prefix its best candidate is 1 digit off and only the checksum
//   rejects it. The DOB prefix itself is wrong on that crop (month-tens
//   misread), which poisons the beam. The fix belongs in the DOB-box
//   reader / input quality, not in the MSE gate.
// - The one MISMATCH on the set is the LOOSE crop of the same card: a
//   confident wrong number (MSE 0.0614, agree 14/14, checksum pass)
//   that no gate setting catches. It is NOT covered by a passing test
//   here — it is a known open issue, documented in the ablation report.
//   The tight crops of both real cards MATCH with zero false accepts.
//
// Real-card cases below SKIP when the crops are absent (they are
// derived work artifacts under ~/workspace/ocr-focus/work, deleted
// after testing per the privacy rule); the fixture cases are required.
// Privacy: real-card ground truth is compared by SHA-256 (same pattern
// as ~/workspace/ocr-focus/gate-ablation.mts) — no real national number
// appears in this file, in test names, or in test output.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  DIGIT_GATE_MSE,
  decideDigitCandidate,
  gateFailReason,
  readIdStrip,
  type CandidateRecord
} from '../server/services/digitReader.ts';
import { cropIdStripBand } from '../server/services/ocrPreprocess.ts';

// Ground truth is compared by SHA-256: no real national number appears here.
const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex');

const FIXTURES = '/home/hatch/workspace/ocr/fixtures';
const WORK = '/home/hatch/workspace/ocr-focus/work';

const okRecord = (over: Partial<CandidateRecord>): CandidateRecord => ({
  num: '29205150102316',
  meanMse: 0.05,
  top1: '29205150102316',
  agree: 14,
  minMargin: 0.03,
  meanMargin: 0.1,
  checksumOk: true,
  variant: 'otsu',
  ...over
});

test('gate constant is 0.10 (ablation: no gate 0.08-0.20 changes outcomes)', () => {
  assert.equal(DIGIT_GATE_MSE, 0.1);
});

test('gate boundary: 0.1002 fails, 0.0999 passes (other components fine)', () => {
  assert.match(gateFailReason(okRecord({ meanMse: 0.1002 })), /mean_mse 0\.1002 > 0\.10/);
  assert.equal(gateFailReason(okRecord({ meanMse: 0.0999 })), '');
  assert.equal(gateFailReason(okRecord({ meanMse: 0.1 })), '');
});

test('gate still blocks on margin / agree even when MSE is fine', () => {
  assert.match(gateFailReason(okRecord({ minMargin: 0.001 })), /min_margin/);
  assert.match(gateFailReason(okRecord({ agree: 11 })), /agree/);
  // The marginal real card's shape: MSE under the gate but agree 11/14
  // must still abstain — this is what actually blocks it, not MSE.
  assert.match(gateFailReason(okRecord({ meanMse: 0.0978, agree: 11 })), /agree/);
});

// Unconstrained-fallback margin (number-strip track, 2026-12-05): the
// fallback retry in readIdStrip judges its candidate with a relaxed
// min-margin floor (0.0005) because the unofficial checksum, not the
// margin, arbitrates the near-tie. The DEFAULT floor stays 0.002 —
// the relaxation is scoped to the fallback only, never the constrained
// path. Measured on WA0012: unconstrained candidate margin 0.0009,
// correct, checksum passes; WA0003/WA0002 still fail MSE + checksum.
test('gateFailReason minMargin option: 0.0009 fails at default 0.002, passes at 0.0005', () => {
  assert.match(gateFailReason(okRecord({ minMargin: 0.0009 })), /min_margin 0\.0009 < 0\.002/);
  assert.equal(gateFailReason(okRecord({ minMargin: 0.0009 }), 0.0005), '');
  assert.match(gateFailReason(okRecord({ minMargin: 0.0004 }), 0.0005), /min_margin/);
});

test('decideDigitCandidate minMargin option: fallback floor admits 0.0009, default rejects', () => {
  const rec = okRecord({ minMargin: 0.0009 });
  assert.equal(decideDigitCandidate(rec, null).number, null);
  assert.match(decideDigitCandidate(rec, null).gateReason, /min_margin/);
  assert.equal(decideDigitCandidate(rec, null, { minMargin: 0.0005 }).number, '29205150102316');
});

test('per-digit confidence: 14 values in [0,1], high on clean fixtures', async () => {
  for (const [file, expected] of [
    [`${FIXTURES}/01-egypt-id-front-clean.png`, '29205150102316'],
    [`${FIXTURES}/02-egypt-id-front-eastern.png`, '28811302901124'],
    [`${FIXTURES}/03-egypt-id-front-degraded.png`, '29205150102316']
  ] as const) {
    const strip = await cropIdStripBand(fs.readFileSync(file));
    const r = await readIdStrip(strip);
    assert.equal(r.number, expected, file);
    assert.ok(r.digitConfidences, 'digitConfidences present');
    assert.equal(r.digitConfidences!.length, 14);
    for (const v of r.digitConfidences!) assert.ok(v >= 0 && v <= 1, `confidence ${v} out of range`);
    const mean = r.digitConfidences!.reduce((a, b) => a + b, 0) / 14;
    assert.ok(mean >= 0.8, `${file}: mean per-digit confidence ${mean.toFixed(2)} < 0.8`);
    assert.ok(Math.min(...r.digitConfidences!) >= 0.4, `${file}: a digit is near-unconfident`);
  }
});

test('marginal real card abstains safely (MSE 0.0978, agree 11/14, checksum fail)', async (t) => {
  const file = `${WORK}/card1-cropA-1600.png`;
  if (!fs.existsSync(file)) {
    t.skip('missing derived work crop (deleted after ablation)');
    return;
  }
  const strip = await cropIdStripBand(fs.readFileSync(file));
  const r = await readIdStrip(strip);
  // Never a wrong number: null is the only acceptable outcome here.
  assert.equal(r.number, null, 'marginal card must abstain (a wrong number is never acceptable)');
  assert.ok(r.gateReason.length > 0, 'a gate reason must be recorded');
  // A candidate record exists (it was gated out), so per-digit
  // confidences are still reported for diagnostics — the abstention
  // itself is the guarantee, not the absence of confidences.
  assert.ok(r.digitConfidences && r.digitConfidences.length === 14, 'diagnostic per-digit confidences present');
});

test('tight crops of both real cards read exactly, with per-digit confidence', async (t) => {
  const cases: Array<[string, string]> = [
    [`${WORK}/card1-cropC-1600.png`, '823e91197811648172b3720445c196a24f306ef21f55849421bff21dac924f93'],
    [`${WORK}/card2-cropA-1600.png`, '64e2105518f48895881d15ffe8e20495a8f89e4d4b854218b1c3fe3f221e221f']
  ];
  for (const [file, expectedSha] of cases) {
    if (!fs.existsSync(file)) {
      t.skip(`missing derived work crop: ${file}`);
      continue;
    }
    const strip = await cropIdStripBand(fs.readFileSync(file));
    const r = await readIdStrip(strip);
    assert.equal(r.number === null ? '(empty)' : sha(r.number), expectedSha, file);
    assert.ok(r.digitConfidences && r.digitConfidences.length === 14, 'digitConfidences present');
    const mean = r.digitConfidences!.reduce((a, b) => a + b, 0) / 14;
    assert.ok(mean >= 0.7, `${file}: mean per-digit confidence ${mean.toFixed(2)} < 0.7`);
  }
});
