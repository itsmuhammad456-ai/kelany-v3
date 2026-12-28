import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Booking wizard simplification (Muhammad, 2026-12-28: «نموذج الحجز
 * بقى زحمة»): 2 steps instead of 3 (review folded into step 2,
 * confirm in its footer), zero dropdowns (tappable cards), extra
 * options grouped 7 -> 3 folded sections. Source contract — the
 * money/availability/payment rules themselves are covered by the
 * booking flow tests and must not change here.
 */
const src = fs.readFileSync(
  path.resolve('src/components/reservations/BookingWizardModal.tsx'), 'utf8');

test('wizard: two steps, review folded, confirm on step 2', () => {
  assert.match(src, /'التواريخ والغرف', 'النزيل والأسعار والتأكيد'/);
  assert.ok(!src.includes("'المراجعة والتأكيد'"), 'no separate review step');
  assert.ok(!src.includes('step === 3'), 'no third step rendered');
  assert.ok(!src.includes('setStep(3)'), 'nothing advances to a third step');
  assert.match(src, /تفاصيل المراجعة قبل التأكيد/);
  assert.match(src, /Math\.min\(2, d\.step\)/, 'old drafts clamp to step 2');
});

test('wizard: no dropdowns — choice cards everywhere', () => {
  assert.equal((src.match(/<select/g) || []).length, 0);
  assert.ok((src.match(/<ChoiceCards/g) || []).length >= 8,
    'source/collection/currency/rate-plan/discount/half-day/group/corporate are cards');
});

test('wizard: extra options grouped into three folded sections', () => {
  for (const title of ['المرافقون لكل غرفة', 'خيارات السعر', 'خيارات تانية']) {
    assert.ok(src.includes(title), title);
  }
  // Room config + companions + pricing + more + review = 5 folded
  // sections total (was room config + 7 extras = 8).
  assert.equal((src.match(/<Collapsible/g) || []).length, 5);
  // Nothing removed: every former option still exists inside.
  for (const label of ['العملة وخطة السعر', 'الخصم والضريبة', 'نصف يوم',
    'المجموعة', 'حساب شركة وملاحظات', 'تذكير التحصيل والدفع الآجل']) {
    assert.ok(src.includes(label), label);
  }
});
