// OCR live-failure guards (2026-12-20): Muhammad's phone scan returned
// no national number and an incomplete name. Root causes pinned here:
// 1. The Paddle native library (libonnxruntime.so.1) was not traced by
//    @vercel/nft (the binding dlopens it via $ORIGIN rpath) and was not
//    in vercel.json includeFiles, so Paddle silently died in the
//    function and zones degraded to Tesseract-only.
// 2. Front selected + back photographed silently returned the back's
//    empty name/number with no hint.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sideMismatchWarning } from '../server/services/ocrService.ts';

test('vercel.json ships libonnxruntime.so.1 and stays within the 256-char glob limit', () => {
  const cfg = JSON.parse(fs.readFileSync(path.resolve('vercel.json'), 'utf8'));
  const fn = cfg.functions['api/index.js'];
  assert.ok(
    fn.includeFiles.includes('node_modules/onnxruntime-node/bin/napi-v6/linux/x64/libonnxruntime.so.1'),
    'includeFiles must ship the Paddle native library nft cannot trace'
  );
  assert.ok(fn.includeFiles.length <= 256, `includeFiles ${fn.includeFiles.length} chars > 256`);
  assert.ok(fn.excludeFiles.length <= 256, `excludeFiles ${fn.excludeFiles.length} chars > 256`);
});

test('side mismatch: front selected, back detected warns in Arabic', () => {
  const w = sideMismatchWarning('EGY_ID_FRONT', 'EGY_ID_BACK');
  assert.ok(w && w.includes('ظهر البطاقة'));
});

test('side mismatch: back selected, front detected warns in Arabic', () => {
  const w = sideMismatchWarning('EGY_ID_BACK', 'EGY_ID_FRONT');
  assert.ok(w && w.includes('وجه البطاقة'));
});

test('side mismatch: agreeing sides and other templates stay silent', () => {
  assert.equal(sideMismatchWarning('EGY_ID_FRONT', 'EGY_ID_FRONT'), null);
  assert.equal(sideMismatchWarning('EGY_ID_BACK', 'EGY_ID_BACK'), null);
  assert.equal(sideMismatchWarning('MARRIAGE_CERT', 'EGY_ID_BACK'), null);
  assert.equal(sideMismatchWarning(undefined, 'EGY_ID_BACK'), null);
  assert.equal(sideMismatchWarning('EGY_ID_FRONT', 'GENERIC'), null);
});
