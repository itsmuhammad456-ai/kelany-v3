// A/B for the orientation classifier (cls): the SAME rotated-fixture
// scan as tests/ocr-paddle.test.ts, but with cls disabled. Run in its
// own process (node --test runs each file separately) so the env flag
// takes effect at engine load. If cls is doing its job, this test FAILS
// (the upside-down ID number is not read) while the cls-on twin passes.
// That failure is the point — it proves cls, not luck, rescues rotated
// cards. Keep this file in sync with the rotated test in ocr-paddle.
process.env.OCR_PADDLE_NO_CLS = '1';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { runDocumentOcr, shutdownOcrPool, shutdownPaddleEngine } from '../server/services/ocrService.ts';

test.after(async () => {
  await shutdownOcrPool();
  await shutdownPaddleEngine();
});

test('180-degree-rotated fixture WITHOUT cls does not read the ID number', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kelany-rot180-nocls-'));
  try {
    const src = '/home/hatch/workspace/ocr/fixtures/01-egypt-id-front-clean.png';
    const rotated = path.join(dir, 'rot180.png');
    await sharp(src).rotate(180).png().toFile(rotated);
    const r = await runDocumentOcr(rotated, { templateId: 'EGY_ID_FRONT', side: 'front', mode: 'fast', engine: 'paddle' });
    // Without cls the upside-down lines are recognised as garbage and
    // the 14-digit number never appears in the text.
    assert.ok(!r.rawText.includes('29205150102316'), `ID number read without cls — cls is not the rescuer:\n${r.rawText}`);
    assert.notEqual(r.fields.idNumber.value, '29205150102316');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
