// Regression: ID/passport OCR must work on a fresh pull with an EMPTY
// data/tessdata/ and no download — the fast eng+ara packs ship bundled in
// the repo at server/assets/tessdata/fast/ and are the first langPath
// priority. Simulates the user's machine after pull+restart: cache dir
// empty (via KELANY_TESSDATA_DIR), no language download attempted.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { bundledTessdataDir, langPathForLangs, langPathForSet } from '../server/services/ocrLanguages.ts';
import { runDocumentOcr, shutdownOcrPool, shutdownPaddleEngine } from '../server/services/ocrService.ts';

const TD3_L1 = 'P<EGYMANSOUR<<AHMED<<<<<<<<<<<<<<<<<<<<<<<<<';
const TD3_L2 = 'A123456784EGY8501020M3012316<<<<<<<<<<<<<<06';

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

test('bundled fast eng+ara is the langPath when the cache dir is empty', () => {
  const bundled = bundledTessdataDir('fast');
  assert.ok(fs.existsSync(path.join(bundled, 'eng.traineddata')), 'bundled eng.traineddata must exist');
  assert.ok(fs.existsSync(path.join(bundled, 'ara.traineddata')), 'bundled ara.traineddata must exist');
  assert.equal(langPathForSet('core'), bundled, 'core set must resolve to the bundled dir');
  assert.equal(langPathForLangs(['eng'], 'fast'), bundled, 'eng-only MRZ pass must resolve to the bundled dir');
});

test('a set the bundle does not fully cover still resolves to undefined (no false positive)', () => {
  // chi_sim is NOT bundled: with an empty cache dir the cjk-sim set must
  // not claim a langPath — it still needs the cache/download path.
  assert.equal(langPathForLangs(['eng', 'chi_sim'], 'fast'), undefined);
  assert.equal(langPathForSet('cjk-sim'), undefined);
});

async function makeSyntheticMrzPng(filePath: string): Promise<void> {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1800" height="1000">
<rect width="100%" height="100%" fill="white"/>
<text x="80" y="120" font-family="monospace" font-size="42" fill="black">PASSPORT - TEST DOCUMENT</text>
<text x="80" y="220" font-family="monospace" font-size="42" fill="black">MANSOUR AHMED</text>
<text x="80" y="760" font-family="monospace" font-size="54" fill="black">${esc(TD3_L1)}</text>
<text x="80" y="860" font-family="monospace" font-size="54" fill="black">${esc(TD3_L2)}</text>
</svg>`;
  await sharp(Buffer.from(svg)).png().toFile(filePath);
}

test('Live scan: synthetic TD3 passport reads end-to-end from the bundled packs alone', async () => {
  const imgPath = path.resolve('./data/test-synth-mrz-bundled.png');
  try {
    await makeSyntheticMrzPng(imgPath);
    const res = await runDocumentOcr(imgPath, { documentType: 'PASSPORT', mode: 'fast' });
    assert.equal(res.documentType, 'PASSPORT');
    assert.equal(res.template, 'PASSPORT_MRZ');
    assert.ok(res.mrz, 'MRZ should be detected from the image');
    assert.equal(res.mrz.format, 'TD3');
    assert.equal(res.mrz.allChecksOk, true, `MRZ checks should pass; raw text was: ${JSON.stringify(res.rawText)}`);
    assert.equal(res.fields.idNumber.value, 'A12345678');
    assert.equal(res.fields.fullName.value, 'AHMED MANSOUR');
    // No download happened: the stand-in cache dir is still empty, so the
    // worker could only have loaded eng+ara from the bundled repo packs.
    assert.deepEqual(fs.readdirSync(emptyCacheDir), [], 'cache dir must stay empty — no download was needed');
  } finally {
    if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
  }
});
