import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  amountInWordsArabic,
  buildEtaDocument,
  computeInvoiceTotals,
  etaReadinessWarnings,
  numberToArabicWords,
  roundPiastre
} from '../server/services/eInvoiceService.ts';

test('tax OFF (opt-in rule): no tax anywhere, total = net', () => {
  const t = computeInvoiceTotals([
    { description: 'غرفة 101 × 3 ليالٍ', quantity: 3, unitPrice: 1000 },
    { description: 'بوفيه', quantity: 2, unitPrice: 150.5 }
  ]);
  assert.equal(t.totalSalesAmount, 3301);
  assert.equal(t.totalTaxAmount, 0);
  assert.equal(t.totalAmount, 3301);
  assert.ok(t.lines.every((l) => l.taxAmount === 0));
});

test('VAT 14% on: per-line tax, totals reconcile to piastre', () => {
  const t = computeInvoiceTotals([
    { description: 'غرفة', quantity: 3, unitPrice: 999.99, taxRate: 14 },
    { description: 'خدمة', quantity: 1, unitPrice: 0.01, taxRate: 14 }
  ]);
  // 2999.97 * 14% = 419.9958 -> 420.00 ; 0.01*14% -> 0.00
  assert.equal(t.lines[0].taxAmount, 420);
  assert.equal(t.lines[1].taxAmount, 0);
  assert.equal(t.netAmount, 2999.98);
  assert.equal(t.totalAmount, 3419.98);
  assert.equal(roundPiastre(t.lines.reduce((s, l) => s + l.total, 0)), t.totalAmount);
});

test('discount capped at sales, never negative net', () => {
  const t = computeInvoiceTotals([{ description: 'غرفة', quantity: 1, unitPrice: 500, discountAmount: 9999, taxRate: 14 }]);
  assert.equal(t.totalDiscountAmount, 500);
  assert.equal(t.netAmount, 0);
  assert.equal(t.totalTaxAmount, 0);
  assert.equal(t.totalAmount, 0);
});

test('discount + service + tax breakdown', () => {
  const t = computeInvoiceTotals([
    { description: 'غرفة', quantity: 2, unitPrice: 1000, discountAmount: 200, taxRate: 14 },
    { description: 'رسم خدمة 12%', quantity: 1, unitPrice: 216, serviceAmount: 216, taxRate: 14 }
  ]);
  assert.equal(t.totalSalesAmount, 2216);
  assert.equal(t.totalDiscountAmount, 200);
  assert.equal(t.netAmount, 2016);
  assert.equal(t.totalServiceAmount, 216);
  assert.equal(t.totalTaxAmount, roundPiastre(1800 * 0.14 + 216 * 0.14));
  assert.equal(t.totalAmount, roundPiastre(2016 + t.totalTaxAmount));
});

test('rounding: half-up to piastre, float traps', () => {
  assert.equal(roundPiastre(1.005), 1.01);
  assert.equal(roundPiastre(2.675), 2.68);
  assert.equal(roundPiastre(0.125), 0.13);
  assert.equal(roundPiastre(-1.005), -1.01);
  assert.equal(roundPiastre(Number.NaN), 0);
  const t = computeInvoiceTotals(
    Array.from({ length: 7 }, (_, i) => ({ description: `بند ${i}`, quantity: 1, unitPrice: 33.33, taxRate: 14 }))
  );
  assert.equal(roundPiastre(t.lines.reduce((s, l) => s + l.total, 0)), t.totalAmount);
  assert.equal(t.totalAmount, roundPiastre(t.netAmount + t.totalTaxAmount));
});

test('zero/negative quantity and price are sanitized', () => {
  const t = computeInvoiceTotals([
    { description: 'x', quantity: 0, unitPrice: -50 },
    { description: 'y', quantity: -3, unitPrice: 100 }
  ]);
  assert.equal(t.lines[0].unitPrice, 0);
  assert.equal(t.lines[1].quantity, 1);
  assert.equal(t.totalAmount, 100);
});

test('amount in Arabic words (tafqeet)', () => {
  assert.equal(numberToArabicWords(0), 'صفر');
  assert.equal(numberToArabicWords(1), 'واحد');
  assert.equal(numberToArabicWords(21), 'واحد وعشرون');
  assert.equal(numberToArabicWords(115), 'مائة وخمسة عشر');
  assert.equal(numberToArabicWords(1000), 'ألف');
  assert.equal(numberToArabicWords(2000), 'ألفان');
  assert.equal(numberToArabicWords(3000), 'ثلاثة آلاف');
  assert.equal(numberToArabicWords(15000), 'خمسة عشر ألفًا');
  assert.equal(numberToArabicWords(1_000_000), 'مليون');
  assert.equal(amountInWordsArabic(1234.56, 'EGP'), 'فقط ألف ومائتان وأربعة وثلاثون جنيه مصري وستة وخمسون قرش لا غير');
  assert.equal(amountInWordsArabic(100, 'USD'), 'فقط مائة دولار أمريكي لا غير');
  assert.equal(amountInWordsArabic(0.99, 'EGP'), 'فقط صفر جنيه مصري وتسعة وتسعون قرش لا غير');
});

test('ETA document: shape, T1/V009, multi-currency, NO fake signature/uuid', () => {
  const totals = computeInvoiceTotals([{ description: 'Room night', quantity: 2, unitPrice: 100, taxRate: 14, itemCode: 'EGS-123' }]);
  const doc = buildEtaDocument({
    documentType: 'i',
    internalID: 'INV-2026-0001',
    dateTimeIssued: '2026-12-23T10:00:00Z',
    taxpayerActivityCode: '5510',
    issuer: { type: 'B', id: '123-456-789', name: 'فندق الكيلاني', address: { branchID: '0', governate: 'أسوان' } },
    receiver: { type: 'B', id: '987-654-321', name: 'شركة العميل' },
    currency: 'USD',
    fxRate: 48.5,
    totals,
    localUuid: 'local-uuid-1'
  }) as Record<string, any>;
  assert.equal(doc.documentType, 'i');
  assert.equal(doc.documentTypeVersion, '1.0');
  assert.equal(doc.internalID, 'INV-2026-0001');
  assert.equal(doc.issuer.id, '123-456-789');
  assert.equal(doc.receiver.type, 'B');
  assert.equal(doc.invoiceLines[0].taxableItems[0].taxType, 'T1');
  assert.equal(doc.invoiceLines[0].taxableItems[0].subType, 'V009');
  assert.equal(doc.invoiceLines[0].unitValue.currencySold, 'USD');
  assert.equal(doc.invoiceLines[0].unitValue.amountEGP, 4850);
  assert.equal(doc.invoiceLines[0].unitValue.currencyExchangeRate, 48.5);
  assert.equal(doc.totalAmount, 228);
  assert.equal(doc._kelany.totalAmountBase, 11058);
  assert.equal(doc._kelany.submittedToEta, false);
  assert.equal(doc._kelany.etaUuid, null);
  assert.equal(doc.signatures, undefined);
  assert.equal(doc.uuid, undefined);
  assert.match(doc._kelany.disclaimerAr, /الربط الرسمي/);
});

test('credit note document references original, tax off => no taxTotals', () => {
  const totals = computeInvoiceTotals([{ description: 'غرفة', quantity: 1, unitPrice: 500 }]);
  const doc = buildEtaDocument({
    documentType: 'c',
    internalID: 'CN-2026-0001',
    dateTimeIssued: '2026-12-23T11:00:00Z',
    taxpayerActivityCode: '',
    issuer: { type: 'B', id: '', name: 'فندق' },
    receiver: { type: 'P', id: '', name: 'نزيل' },
    currency: 'EGP',
    fxRate: 1,
    totals,
    references: ['INV-2026-0001'],
    localUuid: 'local-2'
  }) as Record<string, any>;
  assert.equal(doc.documentType, 'c');
  assert.deepEqual(doc.references, ['INV-2026-0001']);
  assert.deepEqual(doc.taxTotals, []);
  assert.deepEqual(doc.invoiceLines[0].taxableItems, []);
});

test('readiness warnings are honest about what is missing', () => {
  const w = etaReadinessWarnings({
    issuerTaxId: '',
    activityCode: '',
    receiverType: 'B',
    receiverTaxId: '',
    lines: [{ itemCode: '', description: 'غرفة' }],
    taxAmount: 0
  });
  assert.ok(w.some((x) => x.includes('الرقم الضريبي للفندق')));
  assert.ok(w.some((x) => x.includes('كود النشاط')));
  assert.ok(w.some((x) => x.includes('شركة بدون رقم')));
  assert.ok(w.some((x) => x.includes('EGS/GS1')));
  assert.ok(w.some((x) => x.includes('توقيع إلكتروني')));
  const ok = etaReadinessWarnings({
    issuerTaxId: '1', activityCode: '5510', receiverType: 'P', receiverTaxId: '',
    lines: [{ itemCode: 'EGS-1', description: 'x' }], taxAmount: 14
  });
  assert.equal(ok.length, 1); // only the signature/submission step remains
});
