import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';

export function hashPassword(password: string): string {
  return bcrypt.hashSync(password, 10);
}

export function verifyPassword(password: string, hash: string): boolean {
  return bcrypt.compareSync(password, hash);
}

export function generateToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function roundMoney(val: number): number {
  // Sign-symmetric half-up to the piastre: roundMoney(-1.005) must be
  // -1.01, not -1.00 (the old val+EPSILON shrank negative magnitudes,
  // so a refund/reversal rounded differently from the original charge
  // and a piastre appeared or vanished between the two legs).
  const sign = val < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(val) + Number.EPSILON) * 100)) / 100;
}

/**
 * Minor-unit decimals per currency (QA 2026-12-28). KWD/BHD/OMR/JOD
 * are 3-decimal currencies (fils) and are in the supported list —
 * treating 10.125 KWD as sub-piastre noise refused real money and
 * ROUND(...,2) on portions silently ate the fils. Every other
 * supported currency is 2-decimal. (0-decimal currencies like JPY
 * are not in the supported list at all.)
 */
const THREE_DECIMAL_CURRENCIES = new Set(['KWD', 'BHD', 'OMR', 'JOD']);
export function currencyDecimals(currency: string | null | undefined): number {
  return THREE_DECIMAL_CURRENCIES.has(String(currency || '').toUpperCase()) ? 3 : 2;
}

/** Sign-symmetric half-up rounding to a currency's minor unit. */
export function roundMoneyDecimals(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  const sign = val < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(val) + Number.EPSILON) * factor)) / factor;
}

/**
 * Impossibility bound for any single money amount: beyond this the
 * piastre minor units exceed Number.MAX_SAFE_INTEGER and amounts stop
 * being exactly representable — money would silently change value.
 * This is NOT a commercial cap (Muhammad has not set one); it only
 * refuses what cannot be represented without corrupting the ledger.
 */
export const MAX_MONEY_AMOUNT = 90_000_000_000_000; // 9e13, minor units 9e15 < 2^53

const PLAIN_DECIMAL = /^[+-]?\d+(\.\d+)?$/;

function normalizeNumericText(raw: string): string {
  return raw
    .trim()
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace('٫', '.');
}

/**
 * Strict money parsing for client-supplied amounts (QA 2026-12-25).
 * Only a JSON number or a plain decimal string is money. Booleans,
 * arrays, objects, null, 'NaN'/'Infinity'/'1e9'/'0x10' strings used
 * to coerce through Number(...) into real amounts (true -> 1,
 * [100] -> 100) on transfer/deposit/expense/advance surfaces, and
 * sub-piastre fractions were silently rounded into a different
 * amount. Returns the piastre-exact amount, or null when the input
 * is not valid money — the caller throws its Arabic error.
 */
export function parseStrictMoney(
  raw: unknown,
  options: { allowZero?: boolean; max?: number; decimals?: number } = {}
): number | null {
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const text = normalizeNumericText(raw);
    if (!PLAIN_DECIMAL.test(text)) return null;
    n = Number(text);
  } else {
    return null;
  }
  if (!Number.isFinite(n)) return null;
  if (options.allowZero ? n < 0 : n <= 0) return null;
  if (n > (options.max ?? MAX_MONEY_AMOUNT)) return null;
  // Minor-unit-exact: refuse fractions smaller than the currency's
  // smallest unit (piastre, or fils for 3-decimal currencies) instead
  // of silently rounding them into money that was never entered.
  const decimals = options.decimals ?? 2;
  const factor = 10 ** decimals;
  if (Math.abs(n * factor - Math.round(n * factor)) > 1e-6) return null;
  return roundMoneyDecimals(n, decimals);
}

/**
 * Strict FX-rate parsing: a positive plain decimal number/string.
 * Rates legitimately carry more than 2 decimals, so no piastre rule;
 * the 1e9 ceiling only stops overflow products (amount × rate).
 */
export function parseStrictRate(raw: unknown): number | null {
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const text = normalizeNumericText(raw);
    if (!PLAIN_DECIMAL.test(text)) return null;
    n = Number(text);
  } else {
    return null;
  }
  if (!Number.isFinite(n) || n <= 0 || n > 1_000_000_000) return null;
  return n;
}

/**
 * Strict whole-count parsing for quantities that multiply money
 * (laundry pieces, tour participants — QA 2026-12-26). Same rule as
 * money: only a JSON integer or a plain decimal string; true/[2]/
 * '0x2'/'1e2' used to coerce through Number(...) into counts.
 */
export function parseStrictInteger(
  raw: unknown,
  options: { min?: number; max?: number } = {}
): number | null {
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const text = normalizeNumericText(raw);
    if (!/^[+-]?\d+$/.test(text)) return null;
    n = Number(text);
  } else {
    return null;
  }
  if (!Number.isSafeInteger(n)) return null;
  if (n < (options.min ?? 0) || n > (options.max ?? Number.MAX_SAFE_INTEGER)) return null;
  return n;
}

/**
 * Strict plain-decimal parsing for quantities/unit costs that may
 * carry sub-piastre precision (QA 2026-12-26). Same type rule as
 * money — no true/[5]/'0x5'/'1e9' — without the piastre rule.
 */
export function parseStrictDecimal(
  raw: unknown,
  options: { allowZero?: boolean; allowNegative?: boolean; max?: number } = {}
): number | null {
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const text = normalizeNumericText(raw);
    if (!PLAIN_DECIMAL.test(text)) return null;
    n = Number(text);
  } else {
    return null;
  }
  if (!Number.isFinite(n)) return null;
  if (n === 0 && !options.allowZero) return null;
  if (n < 0 && !options.allowNegative) return null;
  if (Math.abs(n) > (options.max ?? 1_000_000_000)) return null;
  return n;
}

export function toMinorUnits(val: number): number {
  return Math.round(val * 100);
}

/**
 * Hotel-local calendar date (YYYY-MM-DD) for an instant — Africa/Cairo,
 * the property timezone default. QA 2026-12-27: this used to be the UTC
 * date, so every «today» derived from it (169 call sites, including the
 * journal entry_date default in postJournalEntry and ~40 explicit
 * entryDate: formatDateISO() postings) landed on the PREVIOUS day for
 * the first 2–3 hours of every Cairo day: a payment taken 00:30 Cairo
 * on 1 Jan posted its GL entry dated 31 Dec — wrong month, wrong fiscal
 * period, invisible to that day's revenue reports. Date-string
 * arithmetic (addDaysISO/diffDaysISO) stays UTC-based: it operates on
 * YYYY-MM-DD values, not instants, and is exact.
 * Residual: a property configured to a non-Cairo timezone still gets
 * Cairo here (this helper has no db access); paths that already use
 * todayInPropertyTimezone keep honouring the property setting.
 */
const cairoDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit'
});

export function formatDateISO(date: Date = new Date()): string {
  return cairoDateFmt.format(date);
}

export function addDaysISO(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export function diffDaysISO(startStr: string, endStr: string): number {
  const s = new Date(`${startStr}T00:00:00Z`).getTime();
  const e = new Date(`${endStr}T00:00:00Z`).getTime();
  return Math.round((e - s) / 86400000);
}
