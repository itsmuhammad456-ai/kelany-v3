// POS expense entry helpers (Muhammad 2026-12-23: «عايزها سهل كنظام POS»
// + «اختيار كارت بدل قائمة منسدلة» + «حاجة احترافية»).
// Pure functions so the keypad/validation can be extreme-tested without UI.

/** Hard ceiling for one POS expense — guards fat-finger billions. */
export const POS_MAX_AMOUNT = 9_999_999.99;

export type PosKey = '0'|'1'|'2'|'3'|'4'|'5'|'6'|'7'|'8'|'9'|'.'|'back'|'clear'|'00';

/**
 * Apply one keypad press to the amount string.
 * Rules: max 2 decimals, no leading-zero pile-up, integer part capped so
 * the value can never exceed POS_MAX_AMOUNT, back/clear always safe.
 */
export function applyPosKey(current: string, key: PosKey): string {
  const cur = typeof current === 'string' ? current : '';
  if (key === 'clear') return '';
  if (key === 'back') return cur.slice(0, -1);
  if (key === '.') {
    if (cur.includes('.')) return cur;
    return cur === '' ? '0.' : `${cur}.`;
  }
  const digits = key === '00' ? '00' : key;
  let next = cur + digits;
  // Collapse leading zeros: "0" + "5" -> "5", "0" + "0" -> "0"
  if (!next.includes('.')) next = next.replace(/^0+(?=\d)/, '');
  const [intPart, decPart] = next.split('.');
  if (decPart !== undefined && decPart.length > 2) return cur;
  if (intPart.replace(/^0+/, '').length > 7) return cur; // > 9,999,999
  const value = Number(next);
  if (Number.isFinite(value) && value > POS_MAX_AMOUNT) return cur;
  return next;
}

export type PosValidation =
  | { ok: true; amount: number }
  | { ok: false; errorAr: string };

/** Validate the keypad amount. Zero/negative/huge/NaN all rejected in Arabic. */
export function validatePosAmount(raw: string): PosValidation {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, errorAr: 'اكتب المبلغ من لوحة الأرقام' };
  const amount = Number(text);
  if (!Number.isFinite(amount)) return { ok: false, errorAr: 'المبلغ غير صحيح — اكتبه أرقامًا فقط' };
  if (amount <= 0) return { ok: false, errorAr: 'المبلغ لازم يكون أكبر من صفر' };
  if (amount > POS_MAX_AMOUNT) {
    return { ok: false, errorAr: `المبلغ أكبر من الحد الأقصى للمصروف الواحد (${POS_MAX_AMOUNT.toLocaleString('en-US')}) — راجع الرقم` };
  }
  return { ok: true, amount: Math.round(amount * 100) / 100 };
}

/** Quick-add chips under the keypad. */
export const POS_QUICK_AMOUNTS = [50, 100, 200, 500, 1000] as const;

export function addQuickAmount(current: string, add: number): string {
  const base = Number(current) || 0;
  const next = Math.round((base + add) * 100) / 100;
  if (next > POS_MAX_AMOUNT) return current;
  return String(next);
}

/**
 * Category card look: icon key + color by Arabic keyword, so his chart
 * names get a stable visual identity without any server change.
 */
export type CategoryLook = { icon: string; bg: string; fg: string; ring: string };
const LOOKS: Array<{ match: RegExp; look: CategoryLook }> = [
  { match: /كهرب|مياه|ماء|غاز/, look: { icon: 'zap', bg: '#fef9c3', fg: '#a16207', ring: '#eab308' } },
  { match: /صيان|سباك|نجار|دهان|تكييف/, look: { icon: 'wrench', bg: '#ffedd5', fg: '#c2410c', ring: '#f97316' } },
  { match: /مرتب|رواتب|أجور|اجور/, look: { icon: 'users', bg: '#dbeafe', fg: '#1d4ed8', ring: '#3b82f6' } },
  { match: /إيجار|ايجار/, look: { icon: 'home', bg: '#ede9fe', fg: '#6d28d9', ring: '#8b5cf6' } },
  { match: /بوفيه|طعام|أكل|اكل|مشروب|قهوة|شاي/, look: { icon: 'utensils', bg: '#dcfce7', fg: '#15803d', ring: '#22c55e' } },
  { match: /نظاف|منظف|غسيل|لاندري/, look: { icon: 'sparkles', bg: '#cffafe', fg: '#0e7490', ring: '#06b6d4' } },
  { match: /وقود|بنزين|سيار|نقل|مواصلات/, look: { icon: 'car', bg: '#fee2e2', fg: '#b91c1c', ring: '#ef4444' } },
  { match: /إنترنت|انترنت|اتصال|هاتف|تليفون/, look: { icon: 'wifi', bg: '#e0e7ff', fg: '#4338ca', ring: '#6366f1' } },
  { match: /تسويق|إعلان|اعلان/, look: { icon: 'megaphone', bg: '#fce7f3', fg: '#be185d', ring: '#ec4899' } },
  { match: /ضرائب|رسوم|تراخيص|حكوم/, look: { icon: 'landmark', bg: '#f1f5f9', fg: '#334155', ring: '#64748b' } },
  { match: /مستلزم|أدوات|ادوات|قرطاس|مكتب/, look: { icon: 'package', bg: '#fef3c7', fg: '#b45309', ring: '#f59e0b' } },
];
const DEFAULT_LOOK: CategoryLook = { icon: 'receipt', bg: '#f8fafc', fg: '#0d2a45', ring: '#c9a227' };

export function categoryLook(nameAr: string): CategoryLook {
  const name = String(nameAr || '');
  return LOOKS.find((l) => l.match.test(name))?.look ?? DEFAULT_LOOK;
}

/** Payment-source card look by container name (نقدي/إنستاباي/محفظة/فوري…). */
export function containerLook(nameAr: string): CategoryLook {
  const name = String(nameAr || '');
  if (/إنستاباي|انستاباي|بطاق|فيزا|ماستر/.test(name)) return { icon: 'card', bg: '#dbeafe', fg: '#1d4ed8', ring: '#3b82f6' };
  if (/محفظ/.test(name)) return { icon: 'wallet', bg: '#ede9fe', fg: '#6d28d9', ring: '#8b5cf6' };
  if (/فوري/.test(name)) return { icon: 'zap', bg: '#dcfce7', fg: '#15803d', ring: '#22c55e' };
  if (/بنك|تحويل/.test(name)) return { icon: 'landmark', bg: '#f1f5f9', fg: '#334155', ring: '#64748b' };
  return { icon: 'banknote', bg: '#fef3c7', fg: '#b45309', ring: '#c9a227' };
}
