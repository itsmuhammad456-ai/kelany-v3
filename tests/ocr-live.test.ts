// Live OCR scan test with a SYNTHETIC passport MRZ fixture (WP-4/WP-9).
// The image is generated from SVG text (no real person's document), run
// through the full pipeline (preprocess -> Tesseract main pass (default)
// -> Tesseract MRZ-crop pass -> MRZ parse), and asserted against ground
// truth. The MRZ band always uses the Tesseract pool (the Arabic rec
// dict has no '<'), so this test also pins the MRZ routing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { runDocumentOcr, shutdownOcrPool, shutdownPaddleEngine } from '../server/services/ocrService.ts';

const TD3_L1 = 'P<EGYMANSOUR<<AHMED<<<<<<<<<<<<<<<<<<<<<<<<<';
const TD3_L2 = 'A123456784EGY8501020M3012316<<<<<<<<<<<<<<06';

async function makeSyntheticMrzPng(filePath: string): Promise<void> {
  // '<' must be XML-escaped inside SVG text.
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

test.after(async () => {
  await shutdownOcrPool();
  await shutdownPaddleEngine();
});

test('Live scan: synthetic TD3 passport MRZ reads end-to-end with all check digits passing', async () => {
  const imgPath = path.resolve('./data/test-synth-mrz.png');
  try {
    await makeSyntheticMrzPng(imgPath);
    const res = await runDocumentOcr(imgPath, { documentType: 'PASSPORT', mode: 'fast' });
    assert.equal(res.documentType, 'PASSPORT');
    assert.equal(res.template, 'PASSPORT_MRZ');
    assert.ok(res.mrz, 'MRZ should be detected from the image');
    assert.equal(res.mrz.format, 'TD3');
    assert.equal(res.mrz.allChecksOk, true, `MRZ checks should pass; raw text was: ${JSON.stringify(res.rawText)}`);
    assert.equal(res.fields.idNumber.value, 'A12345678');
    assert.equal(res.fields.dateOfBirth.value, '1985-01-02');
    assert.equal(res.fields.expiryDate.value, '2030-12-31');
    assert.equal(res.fields.fullName.value, 'AHMED MANSOUR');
    assert.equal(res.fields.nationality.value, 'Egyptian');
    assert.equal(res.fields.idNumber.verified, true);
    assert.ok(res.processingMs > 0);
    assert.ok(res.preprocessingSteps.length > 0);
  } finally {
    if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
  }
});
