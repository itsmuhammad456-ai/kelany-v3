// PWA update-flow regression tests (2026-12-20).
//
// Muhammad re-tested the camera crop fix (5200984) on his phone a day
// after it deployed and still got the full uncropped frame. The live
// bundle already contained the crop code; his tab was running a stale
// precached bundle. Root cause: registerType 'autoUpdate' +
// injectManifest — the generated register code never sends
// SKIP_WAITING in auto mode (it only reloads on 'activated'), and the
// custom src/sw.ts did not skipWaiting on install, so a new deploy's
// worker waited forever while any tab stayed open. A long-open tab
// also never re-checked for updates.
//
// These source assertions pin the three parts of the fix so a future
// edit cannot silently reintroduce indefinite stale bundles. They are
// intentionally textual: SW lifecycle cannot run under node:test.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureCropRect, guideAspectForTemplate } from '../src/lib/ocrCameraCheck.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const sw = fs.readFileSync(path.join(ROOT, 'src/sw.ts'), 'utf8');
const main = fs.readFileSync(path.join(ROOT, 'src/main.tsx'), 'utf8');
const capture = fs.readFileSync(path.join(ROOT, 'src/components/OcrCameraCapture.tsx'), 'utf8');

test('sw.ts activates a new deploy immediately (skipWaiting on install)', () => {
  assert.match(sw, /addEventListener\('install'[\s\S]{0,200}skipWaiting/);
});

test('sw.ts claims open clients on activate', () => {
  assert.match(sw, /addEventListener\('activate'[\s\S]{0,200}clients\.claim/);
});

test('main.tsx polls for SW updates and re-checks on tab visibility', () => {
  assert.match(main, /registration\.update\(\)/);
  assert.match(main, /visibilitychange/);
  assert.match(main, /setInterval\(checkForUpdate/);
});

test('camera preview shows the exact OCR blob, not the check snapshot', () => {
  assert.match(capture, /createObjectURL\(ocrBlob\)/);
  assert.doesNotMatch(capture, /createObjectURL\(checkBlob\)/);
});

// Screenshot case 2026-12-20: portrait phone, guide tightly around the
// card, preview showed the whole scene. With the crop code the capture
// rect for a 1080x1920 stream displayed at 390x693 CSS px must be the
// landscape guide box (~86% of stream width), never the full frame.
test('captureCropRect: portrait phone screenshot case is guide box, not full frame', () => {
  const aspect = guideAspectForTemplate('EGY_ID_FRONT');
  const c = captureCropRect(1080, 1920, aspect, 390, 693);
  assert.ok(Math.abs(c.w - 1080 * 0.86) <= 2, `w=${c.w}`);
  assert.ok(Math.abs(c.w / c.h - aspect) < 0.01, `aspect=${c.w / c.h}`);
  assert.ok(c.w < 1080 && c.h < 1920 / 2, 'strictly smaller than the full frame');
  assert.ok(Math.abs(c.x + c.w / 2 - 540) <= 2, 'horizontally centered');
  assert.ok(Math.abs(c.y + c.h / 2 - 960) <= 2, 'vertically centered');
});
