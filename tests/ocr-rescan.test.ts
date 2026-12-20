// Re-scan regression (2026-12-20): Muhammad pressed «إعادة المسح» and
// nothing happened although the card photo was visible. Root cause:
// re-opening a stored document loaded the preview image but left
// `file === null`, so the old re-scan button (return to pick step)
// landed on a screen where every scan button was disabled
// (`disabled={!file}`) — a silent dead end. handleScan also returned
// silently with no image. These pins keep the fix in place.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const src = fs.readFileSync(path.resolve('src/components/OcrScanModal.tsx'), 'utf8');

test('stored document image becomes the working file, not preview-only', () => {
  assert.match(src, /setFile\(new File\(\[imgBlob\], 'stored-document\.jpg'/);
});

test('re-scan re-runs extraction on the existing image', () => {
  assert.match(src, /const handleRescan = async/);
  assert.match(src, /onClick=\{\(\) => void handleRescan\(\)\}/);
  // Falls back to the preview blob when file was lost.
  assert.match(src, /fetch\(previewUrl\)/);
});

test('no silent no-op: missing image shows an Arabic message', () => {
  assert.match(src, /لا توجد صورة للمسح/);
  assert.match(src, /الصورة غير متاحة لإعادة المسح/);
  assert.doesNotMatch(src, /if \(!image\) return;/);
});
