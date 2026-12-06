// tests/ocr-user-zones.test.ts — manual region selection geometry (zones track, 2026-12-06).
// Pure client geometry (src/lib/ocrUserZones.ts): relative 0–1
// coordinates, no DOM, no server. (tests/ocr-zones.test.ts covers the
// server-side zone merge in server/services/ocrZones.ts.)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clampZone, moveZone, resizeZone, validateUserZonesClient,
  DEFAULT_FRONT_ZONES, DEFAULT_BACK_ZONE, MIN_ZONE_SIZE
} from '../src/lib/ocrUserZones.ts';

describe('ocrUserZones — defaults match the measured automatic zones', () => {
  it('name default = EGY_ID_FRONT_ZONES.name (x 0.35, y 0.20, w 0.64, h 0.35)', () => {
    assert.deepEqual(DEFAULT_FRONT_ZONES.name, { x: 0.35, y: 0.2, width: 0.64, height: 0.35 });
  });
  it('number default covers the digit-row band (y 0.70–0.98)', () => {
    assert.equal(DEFAULT_FRONT_ZONES.number.y, 0.7);
    assert.equal(DEFAULT_FRONT_ZONES.number.y + DEFAULT_FRONT_ZONES.number.height, 0.98);
    assert.equal(DEFAULT_FRONT_ZONES.number.x, 0.02);
    assert.equal(DEFAULT_FRONT_ZONES.number.width, 0.96);
  });
  it('husband-name default = EGY_ID_BACK_ZONES.husbandName (x 0.05, y 0.36, w 0.5, h 0.26)', () => {
    assert.deepEqual(DEFAULT_BACK_ZONE, { x: 0.05, y: 0.36, width: 0.5, height: 0.26 });
  });
});

describe('clampZone', () => {
  it('keeps a valid zone unchanged', () => {
    const z = { x: 0.1, y: 0.2, width: 0.5, height: 0.4 };
    assert.deepEqual(clampZone(z), z);
  });
  it('pins an overflowing zone inside the photo', () => {
    const z = clampZone({ x: 0.8, y: 0.9, width: 0.5, height: 0.5 });
    assert.ok(z.x + z.width <= 1 && z.y + z.height <= 1);
    assert.ok(z.x >= 0 && z.y >= 0);
  });
  it('enforces the minimum size', () => {
    const z = clampZone({ x: 0.5, y: 0.5, width: 0.001, height: 0.001 });
    assert.ok(z.width >= MIN_ZONE_SIZE && z.height >= MIN_ZONE_SIZE);
  });
});

describe('moveZone / resizeZone', () => {
  it('moves by relative deltas and clamps at the edge', () => {
    const z = moveZone({ x: 0.8, y: 0.8, width: 0.2, height: 0.2 }, 0.5, 0.5);
    assert.equal(z.x + z.width, 1);
    assert.equal(z.y + z.height, 1);
  });
  it('SE resize grows width/height', () => {
    const z = resizeZone({ x: 0.1, y: 0.1, width: 0.5, height: 0.4 }, 'se', 0.1, 0.1);
    assert.equal(z.width, 0.6);
    assert.equal(z.height, 0.5);
  });
  it('NW resize moves the origin and shrinks', () => {
    // Binary-exact fractions (0.2+0.1 is 0.30000000000000004 in IEEE-754).
    const z = resizeZone({ x: 0.25, y: 0.25, width: 0.5, height: 0.5 }, 'nw', 0.125, 0.125);
    assert.equal(z.x, 0.375);
    assert.equal(z.y, 0.375);
    assert.equal(z.width, 0.375);
    assert.equal(z.height, 0.375);
  });
  it('resize never goes below the minimum size', () => {
    const z = resizeZone({ x: 0.5, y: 0.5, width: 0.1, height: 0.1 }, 'se', -1, -1);
    assert.ok(z.width >= MIN_ZONE_SIZE && z.height >= MIN_ZONE_SIZE);
  });
});

describe('validateUserZonesClient', () => {
  it('accepts the front defaults', () => {
    assert.equal(validateUserZonesClient({ ...DEFAULT_FRONT_ZONES }), null);
  });
  it('accepts the back default', () => {
    assert.equal(validateUserZonesClient({ husbandName: { ...DEFAULT_BACK_ZONE } }), null);
  });
  it('rejects empty zones', () => {
    assert.ok(validateUserZonesClient({}));
  });
  it('rejects an out-of-frame zone', () => {
    assert.ok(validateUserZonesClient({ name: { x: 0.9, y: 0.1, width: 0.5, height: 0.3 } }));
  });
  it('rejects a too-small zone', () => {
    assert.ok(validateUserZonesClient({ number: { x: 0.1, y: 0.7, width: 0.01, height: 0.2 } }));
  });
});
