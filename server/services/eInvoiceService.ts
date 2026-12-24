/**
 * E-invoice (فاتورة إلكترونية) — ETA-aligned FORMAT/EXPORT only.
 *
 * HONEST LIMIT (Muhammad's tax position is sensitive): this builds a
 * document in the shape of the Egyptian Tax Authority (ETA) e-invoice
 * v1.0 schema (issuer/receiver, documentType i/c/d, internalID,
 * dateTimeIssued UTC, taxpayerActivityCode, invoiceLines with
 * itemCode/itemType/unitType/taxableItems T1, totals, currency +
 * exchange rate) so the data is ready and exportable as JSON.
 * It does NOT submit to ETA, does NOT sign with a CAdES-BES
 * certificate/token, and the local UUID is NOT an ETA UUID — the
 * official UUID/long ID are issued by ETA only after real submission.
 * «تنسيق متوافق للتصدير، الربط الرسمي بمنظومة الفاتورة الإلكترونية خطوة منفصلة»
 *
 * Sources (researched 2026-12-23): ETA SDK invoice v1.0
 * (sdk.invoicing.eta.gov.eg/documents/invoice-v1-0), ETA field guides.
 *
 * Money rules inherited from Kelany: tax is opt-in — when tax is off
 * (or 0) no tax line appears anywhere; base currency comes from
 * settings, never assumed EGP; rounding is to the piastre (2dp),
 * half-up, and line totals always reconcile to the invoice total
 * (the last line absorbs a ≤1-piastre rounding remainder).
 */

export const ETA_DISCLAIMER_AR =
  'تنسيق متوافق للتصدير، الربط الرسمي بمنظومة الفاتورة الإلكترونية خطوة منفصلة — هذه الفاتورة لم تُرسل لمصلحة الضرائب ولم تحصل على رقم UUID رسمي منها.';

/** Round to piastre (2 decimals), half-up, float-safe. */
export function roundPiastre(v: number): number {
  if (!Number.isFinite(v)) return 0;
  const sign = v < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(v) + Number.EPSILON) * 100)) / 100;
}

export interface EInvoiceLineInput {
  description: string;
  quantity: number;
  unitPrice: number; // net of tax, before line discount
  discountAmount?: number; // >= 0
  taxRate?: number; // percent, e.g. 14; 0/undefined = no tax on this line
  serviceAmount?: number; // informational breakdown (already inside unitPrice*qty when from folio)
  itemCode?: string;
  itemType?: string; // EGS | GS1
  unitType?: string; // EA = each (ETA unit code)
  internalCode?: string;
}

export interface EInvoiceLine extends Required<Omit<EInvoiceLineInput, 'serviceAmount'>> {
  serviceAmount: number;
  salesTotal: number; // qty * unitPrice
  netTotal: number; // salesTotal - discount
  taxAmount: number;
  total: number; // netTotal + taxAmount
}

export interface EInvoiceTotals {
  lines: EInvoiceLine[];
  totalSalesAmount: number;
  totalDiscountAmount: number;
  netAmount: number;
  totalTaxAmount: number;
  totalServiceAmount: number;
  totalAmount: number;
}

/**
 * Compute totals from lines. Invariants (extreme-tested):
 * totalAmount === netAmount + totalTaxAmount (to the piastre),
 * sum(line.total) === totalAmount, discount never exceeds sales.
 */
export function computeInvoiceTotals(inputs: EInvoiceLineInput[]): EInvoiceTotals {
  const lines: EInvoiceLine[] = inputs.map((l) => {
    // QA 2026-12-24: caps keep totals finite and sane under garbage
    // input (qty/price 1e12, taxRate 10000% all flowed through).
    const quantity = Number.isFinite(l.quantity) && l.quantity > 0 ? Math.min(l.quantity, 1_000_000) : 1;
    const unitPrice = roundPiastre(Math.min(10_000_000, Math.max(0, Number(l.unitPrice) || 0)));
    const salesTotal = roundPiastre(quantity * unitPrice);
    const discountAmount = roundPiastre(Math.min(salesTotal, Math.max(0, Number(l.discountAmount) || 0)));
    const netTotal = roundPiastre(salesTotal - discountAmount);
    const taxRate = Math.min(100, Math.max(0, Number(l.taxRate) || 0));
    const taxAmount = taxRate > 0 ? roundPiastre((netTotal * taxRate) / 100) : 0;
    return {
      description: String(l.description || '').slice(0, 500),
      quantity,
      unitPrice,
      discountAmount,
      taxRate,
      serviceAmount: roundPiastre(Math.max(0, Number(l.serviceAmount) || 0)),
      itemCode: String(l.itemCode || ''),
      itemType: String(l.itemType || 'EGS'),
      unitType: String(l.unitType || 'EA'),
      internalCode: String(l.internalCode || ''),
      salesTotal,
      netTotal,
      taxAmount,
      total: roundPiastre(netTotal + taxAmount)
    };
  });
  const totalSalesAmount = roundPiastre(lines.reduce((s, l) => s + l.salesTotal, 0));
  const totalDiscountAmount = roundPiastre(lines.reduce((s, l) => s + l.discountAmount, 0));
  const netAmount = roundPiastre(totalSalesAmount - totalDiscountAmount);
  const totalTaxAmount = roundPiastre(lines.reduce((s, l) => s + l.taxAmount, 0));
  const totalServiceAmount = roundPiastre(lines.reduce((s, l) => s + l.serviceAmount, 0));
  const totalAmount = roundPiastre(netAmount + totalTaxAmount);
  // Reconcile line sum to total (rounding remainder onto last line's total only).
  const lineSum = roundPiastre(lines.reduce((s, l) => s + l.total, 0));
  const diff = roundPiastre(totalAmount - lineSum);
  if (diff !== 0 && lines.length > 0 && Math.abs(diff) <= 0.05) {
    lines[lines.length - 1].total = roundPiastre(lines[lines.length - 1].total + diff);
  }
  return { lines, totalSalesAmount, totalDiscountAmount, netAmount, totalTaxAmount, totalServiceAmount, totalAmount };
}

/* ---------------- Amount in Arabic words (تفقيط) ---------------- */

const ONES = ['', 'واحد', 'اثنان', 'ثلاثة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة', 'عشرة', 'أحد عشر', 'اثنا عشر', 'ثلاثة عشر', 'أربعة عشر', 'خمسة عشر', 'ستة عشر', 'سبعة عشر', 'ثمانية عشر', 'تسعة عشر'];
const TENS = ['', '', 'عشرون', 'ثلاثون', 'أربعون', 'خمسون', 'ستون', 'سبعون', 'ثمانون', 'تسعون'];
const HUNDREDS = ['', 'مائة', 'مائتان', 'ثلاثمائة', 'أربعمائة', 'خمسمائة', 'ستمائة', 'سبعمائة', 'ثمانمائة', 'تسعمائة'];

function under1000(n: number): string {
  const parts: string[] = [];
  const h = Math.floor(n / 100);
  const rest = n % 100;
  if (h) parts.push(HUNDREDS[h]);
  if (rest) {
    if (rest < 20) parts.push(ONES[rest]);
    else {
      const o = rest % 10;
      const t = Math.floor(rest / 10);
      parts.push(o ? `${ONES[o]} و${TENS[t]}` : TENS[t]);
    }
  }
  return parts.join(' و');
}

function scaleWord(n: number, one: string, two: string, few: string, many: string): string {
  if (n === 1) return one;
  if (n === 2) return two;
  if (n >= 3 && n <= 10) return `${under1000(n)} ${few}`;
  return `${under1000(n)} ${many}`;
}

export function numberToArabicWords(value: number): string {
  const n = Math.floor(Math.abs(value));
  if (n === 0) return 'صفر';
  if (n >= 1_000_000_000_000) {
    const trillions = Math.floor(n / 1_000_000_000_000);
    const rest = n % 1_000_000_000_000;
    const head = trillions === 1 ? 'تريليون' : trillions === 2 ? 'تريليونان' : `${numberToArabicWords(trillions)} تريليون`;
    return rest ? `${head} و${numberToArabicWords(rest)}` : head;
  }
  const parts: string[] = [];
  const billions = Math.floor(n / 1_000_000_000);
  const millions = Math.floor((n % 1_000_000_000) / 1_000_000);
  const thousands = Math.floor((n % 1_000_000) / 1000);
  const rest = n % 1000;
  if (billions) parts.push(scaleWord(billions, 'مليار', 'ملياران', 'مليارات', 'مليارًا'));
  if (millions) parts.push(scaleWord(millions, 'مليون', 'مليونان', 'ملايين', 'مليونًا'));
  if (thousands) parts.push(scaleWord(thousands, 'ألف', 'ألفان', 'آلاف', 'ألفًا'));
  if (rest) parts.push(under1000(rest));
  return parts.join(' و');
}

const CURRENCY_WORDS: Record<string, { major: string; minor: string }> = {
  EGP: { major: 'جنيه مصري', minor: 'قرش' },
  USD: { major: 'دولار أمريكي', minor: 'سنت' },
  EUR: { major: 'يورو', minor: 'سنت' },
  GBP: { major: 'جنيه إسترليني', minor: 'بنس' },
  SAR: { major: 'ريال سعودي', minor: 'هللة' },
  AED: { major: 'درهم إماراتي', minor: 'فلس' }
};

export function amountInWordsArabic(amount: number, currency: string): string {
  const negative = Number.isFinite(amount) && amount < 0;
  const total = roundPiastre(Math.abs(amount));
  const major = Math.floor(total);
  const minor = Math.round((total - major) * 100);
  const words = CURRENCY_WORDS[String(currency || '').toUpperCase()] || { major: String(currency || ''), minor: 'جزء' };
  let out = `${numberToArabicWords(major)} ${words.major}`;
  if (minor > 0) out += ` و${numberToArabicWords(minor)} ${words.minor}`;
  return `فقط ${negative ? 'سالب ' : ''}${out} لا غير`;
}

/* ---------------- ETA v1.0-shaped document ---------------- */

export interface EInvoiceParty {
  type: 'B' | 'P' | 'F';
  id: string; // tax registration no. (B) / national id (P) / '' 
  name: string;
  address?: {
    branchID?: string;
    country?: string;
    governate?: string;
    regionCity?: string;
    street?: string;
    buildingNumber?: string;
    postalCode?: string;
  };
}

export interface EInvoiceDocumentInput {
  documentType: 'i' | 'c' | 'd';
  internalID: string;
  dateTimeIssued: string; // ISO UTC
  taxpayerActivityCode: string;
  issuer: EInvoiceParty;
  receiver: EInvoiceParty;
  currency: string;
  fxRate: number; // to base/EGP; 1 when same
  totals: EInvoiceTotals;
  references?: string[]; // internal UUID/number of original (credit/debit note)
  localUuid: string;
}

/**
 * Build the ETA v1.0-shaped JSON. Deliberately NO `signatures` block
 * and NO ETA `uuid` — those exist only after real ETA submission with
 * a certificate. `_kelany` carries the honest local metadata.
 */
export function buildEtaDocument(input: EInvoiceDocumentInput): Record<string, unknown> {
  const { totals } = input;
  // QA 2026-12-24: a negative/garbage fxRate produced negative
  // amountEGP in the exported document. Invalid rate = 1 (no-op),
  // never a sign flip on tax money.
  const fxRate = Number.isFinite(input.fxRate) && input.fxRate > 0 ? input.fxRate : 1;
  const taxTotals =
    totals.totalTaxAmount > 0 ? [{ taxType: 'T1', amount: totals.totalTaxAmount }] : [];
  const doc: Record<string, unknown> = {
    documentType: input.documentType,
    documentTypeVersion: '1.0',
    dateTimeIssued: input.dateTimeIssued,
    taxpayerActivityCode: input.taxpayerActivityCode || '',
    internalID: input.internalID,
    issuer: {
      type: input.issuer.type,
      id: input.issuer.id || '',
      name: input.issuer.name || '',
      address: {
        branchID: input.issuer.address?.branchID || '0',
        country: input.issuer.address?.country || 'EG',
        governate: input.issuer.address?.governate || '',
        regionCity: input.issuer.address?.regionCity || '',
        street: input.issuer.address?.street || '',
        buildingNumber: input.issuer.address?.buildingNumber || '',
        postalCode: input.issuer.address?.postalCode || ''
      }
    },
    receiver: {
      type: input.receiver.type,
      id: input.receiver.id || '',
      name: input.receiver.name || '',
      address: {
        country: input.receiver.address?.country || 'EG',
        governate: input.receiver.address?.governate || '',
        regionCity: input.receiver.address?.regionCity || '',
        street: input.receiver.address?.street || '',
        buildingNumber: input.receiver.address?.buildingNumber || '',
        postalCode: input.receiver.address?.postalCode || ''
      }
    },
    invoiceLines: totals.lines.map((l) => ({
      description: l.description,
      itemType: l.itemType,
      itemCode: l.itemCode,
      unitType: l.unitType,
      quantity: l.quantity,
      internalCode: l.internalCode,
      salesTotal: l.salesTotal,
      total: l.total,
      valueDifference: 0,
      totalTaxableFees: 0,
      netTotal: l.netTotal,
      itemsDiscount: 0,
      unitValue: {
        currencySold: input.currency,
        amountEGP: roundPiastre(l.unitPrice * fxRate),
        amountSold: l.unitPrice,
        currencyExchangeRate: fxRate
      },
      discount: { rate: l.salesTotal > 0 ? roundPiastre((l.discountAmount / l.salesTotal) * 100) : 0, amount: l.discountAmount },
      taxableItems:
        l.taxRate > 0
          ? [{ taxType: 'T1', amount: l.taxAmount, subType: l.taxRate === 14 ? 'V009' : '', rate: l.taxRate }]
          : []
    })),
    totalDiscountAmount: totals.totalDiscountAmount,
    totalSalesAmount: totals.totalSalesAmount,
    netAmount: totals.netAmount,
    taxTotals,
    totalAmount: totals.totalAmount,
    extraDiscountAmount: 0,
    totalItemsDiscountAmount: 0,
    _kelany: {
      disclaimerAr: ETA_DISCLAIMER_AR,
      localUuid: input.localUuid,
      etaUuid: null,
      submittedToEta: false,
      currency: input.currency,
      currencyExchangeRate: fxRate,
      totalAmountBase: roundPiastre(totals.totalAmount * fxRate),
      serviceChargeAmount: totals.totalServiceAmount,
      referencesInternal: input.references || []
    }
  };
  if ((input.documentType === 'c' || input.documentType === 'd') && input.references?.length) {
    // ETA expects the original document's ETA UUID here; until real
    // submission exists we reference the internal number and say so.
    doc.references = input.references;
  }
  return doc;
}

/** What is still missing before this could be submitted to ETA for real. */
export function etaReadinessWarnings(input: {
  issuerTaxId: string;
  activityCode: string;
  receiverType: string;
  receiverTaxId: string;
  lines: Array<{ itemCode: string; description: string }>;
  taxAmount: number;
}): string[] {
  const w: string[] = [];
  if (!String(input.issuerTaxId || '').trim()) w.push('الرقم الضريبي للفندق (المُصدِر) غير مسجل في الإعدادات');
  if (!String(input.activityCode || '').trim()) w.push('كود النشاط الضريبي غير مسجل في الإعدادات');
  if (input.receiverType === 'B' && !String(input.receiverTaxId || '').trim())
    w.push('المستلم شركة بدون رقم تسجيل ضريبي');
  if (input.lines.some((l) => !String(l.itemCode || '').trim()))
    w.push('بعض البنود بدون كود صنف معتمد (EGS/GS1) — يلزم تسجيل أكواد الخدمات على بوابة المصلحة');
  w.push('يلزم توقيع إلكتروني معتمد (شهادة/توكن) وإرسال فعلي لمنظومة المصلحة للحصول على UUID رسمي');
  return w;
}
