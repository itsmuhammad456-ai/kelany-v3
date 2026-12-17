import test from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeAttempts,
  IMAGE_UPLOAD_ERRORS,
  isHeicLike,
  isImageLike,
  isPdfLike,
  OCR_PROFILE,
  PLATFORM_BODY_CAP_BYTES,
  RECEIPT_PROFILE,
  scaledDimensions,
  UPLOAD_TARGET_BYTES,
  uploadDecision
} from '../src/lib/imageUploadPlan.ts';

/**
 * Vercel batch 3: client-side image compression decision logic.
 * The browser encoder (canvas) cannot run in Node, so these tests
 * pin the pure plan it follows: byte target under the 4.5 MB
 * platform cap, dimension scaling, attempt ladder order, and
 * pass-through / reject decisions per file kind.
 */

test('upload target leaves headroom under the 4.5 MB platform cap', () => {
  assert.equal(PLATFORM_BODY_CAP_BYTES, 4.5 * 1024 * 1024);
  assert.equal(UPLOAD_TARGET_BYTES, 3.5 * 1024 * 1024);
  assert.ok(UPLOAD_TARGET_BYTES < PLATFORM_BODY_CAP_BYTES - 512 * 1024);
});

test('profiles keep measured OCR input and house receipt rule', () => {
  assert.deepEqual(OCR_PROFILE, { maxEdge: 2000, quality: 0.85 });
  assert.deepEqual(RECEIPT_PROFILE, { maxEdge: 1280, quality: 0.7 });
});

test('scaledDimensions caps the long edge, preserves aspect, never upscales', () => {
  // Typical phone photo 4032x3024 -> 2000px long edge.
  assert.deepEqual(scaledDimensions(4032, 3024, 2000), { width: 2000, height: 1500, downscaled: true });
  // Portrait card shot.
  assert.deepEqual(scaledDimensions(3024, 4032, 2000), { width: 1500, height: 2000, downscaled: true });
  // Already within limits: unchanged.
  assert.deepEqual(scaledDimensions(1600, 1200, 2000), { width: 1600, height: 1200, downscaled: false });
  assert.deepEqual(scaledDimensions(2000, 1500, 2000), { width: 2000, height: 1500, downscaled: false });
  // Receipt profile.
  assert.deepEqual(scaledDimensions(4032, 3024, 1280), { width: 1280, height: 960, downscaled: true });
  // Extreme aspect stays at least 1px.
  const thin = scaledDimensions(10000, 10, 2000);
  assert.equal(thin.width, 2000);
  assert.ok(thin.height >= 1);
});

test('encode ladder: quality steps before dimension steps, monotonic shrink', () => {
  const ocr = encodeAttempts(OCR_PROFILE);
  assert.deepEqual(ocr[0], { maxEdge: 2000, quality: 0.85 });
  // Same edge, lower quality first (legibility-cheaper per byte).
  assert.deepEqual(ocr[1], { maxEdge: 2000, quality: 0.75 });
  assert.deepEqual(ocr[2], { maxEdge: 2000, quality: 0.65 });
  // Dimensions only as last resort.
  assert.ok(ocr[3].maxEdge < 2000);
  assert.ok(ocr[4].maxEdge < ocr[3].maxEdge);
  for (let i = 1; i < ocr.length; i++) {
    assert.ok(ocr[i].maxEdge <= ocr[i - 1].maxEdge, 'edges never grow');
    assert.ok(ocr[i].quality <= ocr[i - 1].quality + 0.05, 'quality roughly non-increasing');
    assert.ok(ocr[i].quality >= 0.5, 'quality floor');
  }
  const receipt = encodeAttempts(RECEIPT_PROFILE);
  assert.deepEqual(receipt[0], { maxEdge: 1280, quality: 0.7 });
  assert.ok(receipt.every((a) => a.maxEdge <= 1280));
  // Camera frame-check override (1280 edge at OCR quality).
  const frame = encodeAttempts({ maxEdge: 1280, quality: OCR_PROFILE.quality });
  assert.deepEqual(frame[0], { maxEdge: 1280, quality: 0.85 });
});

test('uploadDecision: images compress, small non-images pass, big non-images reject', () => {
  const MB = 1024 * 1024;
  assert.equal(uploadDecision({ name: 'card.jpg', type: 'image/jpeg', size: 8 * MB }), 'compress');
  assert.equal(uploadDecision({ name: 'card.jpg', type: 'image/jpeg', size: 200 * 1024 }), 'compress');
  assert.equal(uploadDecision({ name: 'IMG_1.HEIC', type: 'image/heic', size: 3 * MB }), 'compress');
  assert.equal(uploadDecision({ name: 'receipt.pdf', type: 'application/pdf', size: 1 * MB }), 'passthrough');
  assert.equal(uploadDecision({ name: 'receipt.pdf', type: 'application/pdf', size: 6 * MB }), 'reject-oversize');
  assert.equal(uploadDecision({ name: 'scan', type: '', size: 100 }), 'passthrough');
  // Extension-only detection when the browser sends no MIME type.
  assert.equal(uploadDecision({ name: 'photo.PNG', type: '', size: 5 * MB }), 'compress');
});

test('file-kind detection (HEIC / PDF / image)', () => {
  assert.ok(isHeicLike('IMG_0001.HEIC', ''));
  assert.ok(isHeicLike('photo', 'image/heif'));
  assert.ok(!isHeicLike('photo.jpg', 'image/jpeg'));
  assert.ok(isPdfLike('receipt.pdf', ''));
  assert.ok(isPdfLike('receipt', 'application/pdf'));
  assert.ok(!isPdfLike('receipt.jpg', 'image/jpeg'));
  assert.ok(isImageLike('a.webp', ''));
  assert.ok(!isImageLike('a.pdf', 'application/pdf'));
});

test('every error code has Arabic + English retake guidance', () => {
  for (const code of ['HEIC_UNSUPPORTED', 'IMAGE_TOO_LARGE', 'IMAGE_DECODE_FAILED', 'FILE_TOO_LARGE'] as const) {
    assert.ok(IMAGE_UPLOAD_ERRORS[code].ar.length > 10, `${code} ar`);
    assert.ok(IMAGE_UPLOAD_ERRORS[code].en.length > 10, `${code} en`);
    assert.match(IMAGE_UPLOAD_ERRORS[code].ar, /[\u0600-\u06FF]/, `${code} ar is Arabic`);
  }
});
