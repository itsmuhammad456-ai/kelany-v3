// Unit tests for the OCR crop geometry (OcrCropper) — pure functions,
// no canvas / DOM needed, so they run under plain node --test.
// The canvas crop itself (cropImageBlob) is exercised in the browser
// verification (Playwright): upload a far-away card photo, drag the
// frame, crop & scan, and compare against the no-crop scan.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampCropRect,
  moveCropRect,
  resizeCropRect,
  computeCropOutputSize,
  defaultCropRect,
  ID_CARD_RATIO,
  CROP_MIN_SIZE
} from '../src/lib/ocrCrop.ts';

const IMG_W = 1600;
const IMG_H = 1200;

test('clamp: rect fully inside stays untouched', () => {
  assert.deepEqual(clampCropRect({ x: 100, y: 100, w: 400, h: 300 }, IMG_W, IMG_H), { x: 100, y: 100, w: 400, h: 300 });
});

test('clamp: rect hanging off the right/bottom edge is pulled back inside', () => {
  assert.deepEqual(clampCropRect({ x: 1500, y: 1100, w: 400, h: 300 }, IMG_W, IMG_H), { x: 1200, y: 900, w: 400, h: 300 });
});

test('clamp: negative origin is pinned to 0', () => {
  assert.deepEqual(clampCropRect({ x: -50, y: -20, w: 400, h: 300 }, IMG_W, IMG_H), { x: 0, y: 0, w: 400, h: 300 });
});

test('clamp: oversized rect is shrunk to the image, never larger', () => {
  assert.deepEqual(clampCropRect({ x: 0, y: 0, w: 5000, h: 5000 }, IMG_W, IMG_H), { x: 0, y: 0, w: 1600, h: 1200 });
});

test('clamp: tiny rect is grown to the minimum side', () => {
  assert.deepEqual(clampCropRect({ x: 100, y: 100, w: 5, h: 5 }, IMG_W, IMG_H), { x: 100, y: 100, w: CROP_MIN_SIZE, h: CROP_MIN_SIZE });
});

test('move: dragging the frame moves it and stops at the image edge', () => {
  assert.deepEqual(moveCropRect({ x: 100, y: 100, w: 400, h: 300 }, 50, -30, IMG_W, IMG_H), { x: 150, y: 70, w: 400, h: 300 });
  assert.deepEqual(moveCropRect({ x: 100, y: 100, w: 400, h: 300 }, 5000, 5000, IMG_W, IMG_H), { x: 1200, y: 900, w: 400, h: 300 });
});

test('resize: SE corner grows width and height', () => {
  assert.deepEqual(resizeCropRect({ x: 100, y: 100, w: 400, h: 300 }, 'se', 100, 50, IMG_W, IMG_H, null), { x: 100, y: 100, w: 500, h: 350 });
});

test('resize: NW corner shrinks from the top-left, opposite corner stays put', () => {
  // Drag NW +100/+50: origin moves in, size shrinks, SE corner (500,400) fixed.
  assert.deepEqual(resizeCropRect({ x: 100, y: 100, w: 400, h: 300 }, 'nw', 100, 50, IMG_W, IMG_H, null), { x: 200, y: 150, w: 300, h: 250 });
});

test('resize: E edge only changes width, N edge only changes height', () => {
  assert.deepEqual(resizeCropRect({ x: 100, y: 100, w: 400, h: 300 }, 'e', 100, 999, IMG_W, IMG_H, null), { x: 100, y: 100, w: 500, h: 300 });
  assert.deepEqual(resizeCropRect({ x: 100, y: 100, w: 400, h: 300 }, 'n', 999, 50, IMG_W, IMG_H, null), { x: 100, y: 150, w: 400, h: 250 });
});

test('resize: locked card ratio — E drag derives height from width', () => {
  const r = resizeCropRect({ x: 100, y: 100, w: 400, h: 300 }, 'e', 200, 0, IMG_W, IMG_H, ID_CARD_RATIO);
  assert.equal(r.w, 600);
  assert.ok(Math.abs(r.w / r.h - ID_CARD_RATIO) < 0.01, `ratio ${r.w / r.h} should be ~${ID_CARD_RATIO}`);
  assert.equal(r.x, 100);
});

test('resize: locked card ratio — SE corner keeps the ratio too', () => {
  const r = resizeCropRect({ x: 100, y: 100, w: 400, h: 300 }, 'se', 200, 0, IMG_W, IMG_H, ID_CARD_RATIO);
  assert.ok(Math.abs(r.w / r.h - ID_CARD_RATIO) < 0.01, `ratio ${r.w / r.h} should be ~${ID_CARD_RATIO}`);
});

test('resize: never shrinks below the minimum side', () => {
  const r = resizeCropRect({ x: 100, y: 100, w: 400, h: 300 }, 'se', -5000, -5000, IMG_W, IMG_H, null);
  assert.equal(r.w, CROP_MIN_SIZE);
  assert.equal(r.h, CROP_MIN_SIZE);
});

test('output size: long side capped at 1600, aspect kept, small crops never upscaled', () => {
  assert.deepEqual(computeCropOutputSize({ x: 0, y: 0, w: 3200, h: 2000 }), { width: 1600, height: 1000 });
  assert.deepEqual(computeCropOutputSize({ x: 0, y: 0, w: 1000, h: 2000 }), { width: 800, height: 1600 });
  assert.deepEqual(computeCropOutputSize({ x: 0, y: 0, w: 700, h: 440 }), { width: 700, height: 440 });
  assert.deepEqual(computeCropOutputSize({ x: 0, y: 0, w: 1600, h: 1000 }), { width: 1600, height: 1000 });
});

// Crop-fix track (2026-12-06): the default frame is the WHOLE photo —
// the old 8% inset clipped the card's own edges on frame-filling photos
// (photo 21: 1000×631, the inset frame was 840×530 and cut the name's
// right edge and the number row's margin).
test('default frame: whole photo, never an inset', () => {
  assert.deepEqual(defaultCropRect(1000, 631), { x: 0, y: 0, w: 1000, h: 631 });
  assert.deepEqual(defaultCropRect(1600, 1200), { x: 0, y: 0, w: 1600, h: 1200 });
  assert.deepEqual(defaultCropRect(640, 480), { x: 0, y: 0, w: 640, h: 480 });
});
