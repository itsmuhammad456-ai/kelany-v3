import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  applyPosKey, validatePosAmount, addQuickAmount, categoryLook, containerLook,
  POS_MAX_AMOUNT, type PosKey
} from '../src/lib/expensePos.ts';

// Muhammad 2026-12-23: expense entry POS-easy, cards instead of dropdowns,
// professional level. Extreme cases: double-tap safety is UI-guarded +
// idempotent API; here the keypad/validation core is hammered.

const type = (keys: PosKey[]) => keys.reduce((cur, k) => applyPosKey(cur, k), '');

test('keypad: normal amount with decimals', () => {
  assert.equal(type(['4', '5', '0', '.', '5', '0']), '450.50');
  assert.equal(validatePosAmount('450.50').ok, true);
});

test('keypad: leading zeros collapse, double dot ignored, 3rd decimal ignored', () => {
  assert.equal(type(['0', '0', '5']), '5');
  assert.equal(type(['1', '.', '.', '2', '3', '4']), '1.23');
  assert.equal(type(['.', '5']), '0.5');
});

test('keypad: back and clear are always safe', () => {
  assert.equal(type(['1', '2', 'back']), '1');
  assert.equal(type(['back', 'back']), '');
  assert.equal(type(['9', '9', 'clear', '7']), '7');
});

test('keypad: huge amount can never exceed the ceiling', () => {
  const v = type(['9', '9', '9', '9', '9', '9', '9', '9', '9', '9', '00', '00']);
  assert.ok(Number(v) <= POS_MAX_AMOUNT, v);
  assert.equal(validatePosAmount('99999999999').ok, false);
  assert.equal(validatePosAmount('10000000').ok, false);
});

test('validation: zero, negative, empty, garbage rejected in Arabic', () => {
  for (const bad of ['', '0', '0.00', '-50', 'abc', 'NaN', 'Infinity']) {
    const r = validatePosAmount(bad);
    assert.equal(r.ok, false, bad);
    if (!r.ok) assert.match(r.errorAr, /[\u0600-\u06FF]/);
  }
  const ok = validatePosAmount('0.01');
  assert.equal(ok.ok, true);
});

test('quick chips add and respect ceiling', () => {
  assert.equal(addQuickAmount('', 500), '500');
  assert.equal(addQuickAmount('450.50', 50), '500.5');
  assert.equal(addQuickAmount('9999999', 1000), '9999999');
});

test('category/container card looks are stable for his chart names', () => {
  assert.equal(categoryLook('كهرباء').icon, 'zap');
  assert.equal(categoryLook('مرتبات').icon, 'users');
  assert.equal(categoryLook('صيانة سباكة').icon, 'wrench');
  assert.equal(categoryLook('حاجة غريبة').icon, 'receipt');
  assert.equal(containerLook('إنستاباي').icon, 'card');
  assert.equal(containerLook('محفظة إلكترونية').icon, 'wallet');
  assert.equal(containerLook('فوري').icon, 'zap');
  assert.equal(containerLook('نقدي').icon, 'banknote');
});

test('POS flow has no dropdowns and keeps manager/approval wording honest', () => {
  const modal = fs.readFileSync(path.resolve('src/components/ExpensePosModal.tsx'), 'utf8');
  const page = fs.readFileSync(path.resolve('src/pages/ExpensesPage.tsx'), 'utf8');
  assert.ok(!modal.includes('<select'), 'POS modal must not contain a dropdown');
  assert.ok(!page.includes('<select'), 'Expenses page must not contain a dropdown');
  assert.match(modal, /اتسجل واترحّل فورًا/);
  assert.match(modal, /بانتظار اعتماد المدير/);
  assert.match(modal, /submitGuard/); // double-tap guard
  assert.match(modal, /idempotent: true/);
  assert.match(modal, /HelpTip/);
});
