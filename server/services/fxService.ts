import { roundMoney } from '../utils/crypto.ts';
import type { Db } from '../db/database.ts';

/**
 * Foreign-exchange helpers + half-day pricing.
 *
 * Live rates are fetched from free, keyless providers (no account, no
 * payment): open.er-api.com first, frankfurter.dev as fallback. Every
 * fetched rate is cached in `exchange_rates` so a later offline request can
 * still price a payment — flagged stale — instead of failing outright.
 * No FX conversion ever touches the base-currency accounting amounts
 * except through `convertAmount` on a single payment's original amount.
 */

export const ACTIVE_CURRENCIES = ['EGP', 'USD', 'EUR', 'SAR', 'AED', 'GBP'] as const;

export type FxRateResult = {
  rate: number | null;
  source: string;
  fetchedAt: string | null;
  stale: boolean;
  staleHours?: number;
  unknown?: boolean;
};

export async function getSetting(db: Db, propertyId: number, key: string, defaultValue: string): Promise<string> {
  const row = await db
    .prepare('SELECT setting_value FROM hotel_settings WHERE property_id = ? AND setting_key = ?')
    .get(propertyId, key) as { setting_value: string } | undefined;
  return row ? row.setting_value : defaultValue;
}

export async function setSetting(db: Db, propertyId: number, key: string, value: string, userId?: number): Promise<void> {
  await db.prepare(
    `INSERT INTO hotel_settings (property_id, setting_key, setting_value, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(property_id, setting_key) DO UPDATE
       SET setting_value = excluded.setting_value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`
  ).run(propertyId, key, value, userId ?? null, new Date().toISOString());
}

export async function getBaseCurrency(db: Db, propertyId: number): Promise<string> {
  const row = await db.prepare('SELECT currency FROM properties WHERE id = ?').get(propertyId) as
    | { currency: string }
    | undefined;
  return (row?.currency || 'EGP').toUpperCase();
}

export async function getActiveCurrencies(db: Db, propertyId: number): Promise<string[]> {
  const raw = await getSetting(db, propertyId, 'active_currencies', '');
  const list = raw
    .split(',')
    .map((c) => c.trim().toUpperCase())
    .filter(Boolean);
  const active = list.length > 0 ? list : [...ACTIVE_CURRENCIES];
  const base = await getBaseCurrency(db, propertyId);
  if (!active.includes(base)) active.unshift(base);
  return [...new Set(active)];
}

export async function getFxStaleHours(db: Db, propertyId: number): Promise<number> {
  const raw = Number(await getSetting(db, propertyId, 'fx_stale_hours', '24'));
  return Number.isFinite(raw) && raw > 0 ? raw : 24;
}

export async function getStoredRate(
  db: Db,
  propertyId: number,
  from: string,
  to: string
): Promise<{ rate: number; source: string; fetchedAt: string } | null> {
  const row = await db
    .prepare(
      `SELECT rate, source, fetched_at FROM exchange_rates
       WHERE property_id = ? AND currency_from = ? AND currency_to = ?
       ORDER BY fetched_at DESC, id DESC LIMIT 1`
    )
    .get(propertyId, from.toUpperCase(), to.toUpperCase()) as
    | { rate: number; source: string; fetched_at: string }
    | undefined;
  if (row) return { rate: row.rate, source: row.source, fetchedAt: row.fetched_at };
  // No direct row: a stored reverse rate implies this direction exactly
  // (1 / rate). Rates are only ever fetched/stored in the direction
  // someone asked for — a USD booking stores EGP→USD — so without this
  // every USD→EGP conversion on a fresh install silently fell back to
  // `?? 1` at the call sites and added dollars 1:1 to pounds. The
  // inverted rate is the same rate, not an estimate.
  const reverse = await db
    .prepare(
      `SELECT rate, source, fetched_at FROM exchange_rates
       WHERE property_id = ? AND currency_from = ? AND currency_to = ?
       ORDER BY fetched_at DESC, id DESC LIMIT 1`
    )
    .get(propertyId, to.toUpperCase(), from.toUpperCase()) as
    | { rate: number; source: string; fetched_at: string }
    | undefined;
  if (reverse && Number(reverse.rate) > 0) {
    return { rate: 1 / Number(reverse.rate), source: `${reverse.source} (inverted)`, fetchedAt: reverse.fetched_at };
  }
  return null;
}

/**
 * Stored rate, or null when NO rate is known. Returns 1 ONLY when the
 * two currencies are the same — never 1 as a guess for different
 * currencies. Callers must refuse / flag the conversion when this is
 * null instead of silently converting 1:1 (the audit leftover: every
 * `getStoredRate(...)?.rate ?? 1` call site did exactly that).
 */
export async function storedRateOrNull(
  db: Db,
  propertyId: number,
  from: string,
  to: string
): Promise<number | null> {
  const f = String(from || '').toUpperCase();
  const t = String(to || '').toUpperCase();
  if (!f || !t) return null;
  if (f === t) return 1;
  return (await getStoredRate(db, propertyId, f, t))?.rate ?? null;
}

export type BaseTotal = { total: number; unconvertedCurrencies: string[] };

/**
 * Sum amounts expressed in mixed currencies into the hotel base
 * currency, at the latest STORED rate. Amounts in a currency with no
 * stored rate are EXCLUDED from the total (never added 1:1) and their
 * currency is reported in `unconvertedCurrencies`, so the caller can
 * show a "no rate" warning instead of a wrong total.
 */
export async function sumInBaseCurrency(
  db: Db,
  propertyId: number,
  items: Array<{ amount: number; currency: string }>
): Promise<BaseTotal> {
  const base = await getBaseCurrency(db, propertyId);
  let total = 0;
  const unconverted = new Set<string>();
  // Speed batch B: one stored-rate lookup per distinct currency, not
  // per item (the board called this per payment).
  const rateCache = new Map<string, number | null>();
  for (const it of items) {
    const cur = String(it.currency || base).toUpperCase();
    const amount = Number(it.amount || 0);
    if (amount === 0) continue;
    if (!rateCache.has(cur)) rateCache.set(cur, await storedRateOrNull(db, propertyId, cur, base));
    const rate = rateCache.get(cur) ?? null;
    if (rate === null) {
      unconverted.add(cur);
      continue;
    }
    total = roundMoney(total + amount * rate);
  }
  return { total, unconvertedCurrencies: [...unconverted].sort() };
}

async function storeRate(
  db: Db,
  propertyId: number,
  from: string,
  to: string,
  rate: number,
  source: string,
  fetchedAt: string
): Promise<void> {
  await db.prepare(
    `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual)
     VALUES (?, ?, ?, ?, ?, ?, false)`
  ).run(propertyId, from.toUpperCase(), to.toUpperCase(), rate, source, fetchedAt);
}

/**
 * Store a manually entered rate (Cash page FX edit). Manual rows are
 * marked is_manual=1 / source MANUAL so they are distinguishable from
 * live-fetched rates; later live refreshes append new rows and the
 * latest row wins, so a manual rate never silently rewrites history.
 */
export async function storeManualRate(
  db: Db,
  propertyId: number,
  from: string,
  to: string,
  rate: number,
  userId?: number
): Promise<{ rate: number; source: string; fetchedAt: string }> {
  const fetchedAt = new Date().toISOString();
  await db.prepare(
    `INSERT INTO exchange_rates (property_id, currency_from, currency_to, rate, source, fetched_at, is_manual, updated_by)
     VALUES (?, ?, ?, ?, 'MANUAL', ?, true, ?)`
  ).run(propertyId, from.toUpperCase(), to.toUpperCase(), rate, fetchedAt, userId ?? null);
  return { rate, source: 'MANUAL', fetchedAt };
}

/**
 * Latest stored rate row (direct, then inverted reverse row) with its
 * manual flag — the Cash page FX strip reads stored rates only, so it
 * never triggers a live fetch just by opening the page.
 */
export async function getStoredRateDetail(
  db: Db,
  propertyId: number,
  from: string,
  to: string
): Promise<{ rate: number; source: string; fetchedAt: string; isManual: boolean } | null> {
  const row = await db
    .prepare(
      `SELECT rate, source, fetched_at, is_manual FROM exchange_rates
       WHERE property_id = ? AND currency_from = ? AND currency_to = ?
       ORDER BY fetched_at DESC, id DESC LIMIT 1`
    )
    .get(propertyId, from.toUpperCase(), to.toUpperCase()) as
    | { rate: number; source: string; fetched_at: string; is_manual: number }
    | undefined;
  if (row) return { rate: row.rate, source: row.source, fetchedAt: row.fetched_at, isManual: Boolean(row.is_manual) };
  const reverse = await db
    .prepare(
      `SELECT rate, source, fetched_at, is_manual FROM exchange_rates
       WHERE property_id = ? AND currency_from = ? AND currency_to = ?
       ORDER BY fetched_at DESC, id DESC LIMIT 1`
    )
    .get(propertyId, to.toUpperCase(), from.toUpperCase()) as
    | { rate: number; source: string; fetched_at: string; is_manual: number }
    | undefined;
  if (reverse && Number(reverse.rate) > 0) {
    return { rate: 1 / Number(reverse.rate), source: `${reverse.source} (inverted)`, fetchedAt: reverse.fetched_at, isManual: Boolean(reverse.is_manual) };
  }
  return null;
}

export function rateAgeHours(fetchedAt: string): number {
  // Timestamps arrive in two shapes: ISO with a zone ('...T17:45:22.224Z')
  // from live fetches, and SQLite 'YYYY-MM-DD HH:MM:SS' from older rows.
  // The old code blindly appended 'Z', which made ISO timestamps invalid
  // ('...Z' + 'Z') — new Date() returned NaN, the age came out 0, and
  // NO stored rate was ever stale, so the 24h threshold never fired.
  let s = fetchedAt.trim();
  if (!s.includes('T')) s = s.replace(' ', 'T');
  if (!/[Zz]$/.test(s) && !/[+-]\d{2}:?\d{2}$/.test(s)) s += 'Z';
  const ageMs = Date.now() - new Date(s).getTime();
  if (!Number.isFinite(ageMs) || ageMs < 0) return 0;
  return Math.round((ageMs / 3600000) * 10) / 10;
}

const FX_PROVIDERS: Record<string, { url: (from: string, to: string) => string; source: string; parse: (json: Record<string, unknown>, to: string) => number | undefined }> = {
  'open.er-api.com': {
    url: (from) => `https://open.er-api.com/v6/latest/${encodeURIComponent(from)}`,
    source: 'open.er-api.com',
    parse: (json, to) => {
      const rates = json.rates as Record<string, number> | undefined;
      return rates ? rates[to] : undefined;
    }
  },
  frankfurter: {
    url: (from, to) => `https://api.frankfurter.dev/v1/latest?base=${encodeURIComponent(from)}&symbols=${encodeURIComponent(to)}`,
    source: 'frankfurter',
    parse: (json, to) => {
      const rates = json.rates as Record<string, number> | undefined;
      return rates ? rates[to] : undefined;
    }
  }
};

/**
 * Fetch a live rate. Provider order comes from the hotel's Settings
 * (fx_source_primary / fx_source_fallback; default open.er-api.com then
 * frankfurter.dev — both free, keyless). Returns null when both providers
 * fail — the caller falls back to the last stored rate instead of throwing.
 */
export async function fetchLiveRate(
  from: string,
  to: string,
  db?: Db,
  propertyId?: number
): Promise<{ rate: number; source: string; fetchedAt: string } | null> {
  const fromU = from.toUpperCase();
  const toU = to.toUpperCase();
  const fetchedAt = new Date().toISOString();
  let order = ['open.er-api.com', 'frankfurter'];
  if (db && propertyId !== undefined) {
    try {
      const row = await db.prepare('SELECT fx_source_primary, fx_source_fallback FROM properties WHERE id = ?').get(propertyId) as
        | { fx_source_primary: string; fx_source_fallback: string }
        | undefined;
      const wanted = [row?.fx_source_primary, row?.fx_source_fallback].filter((s): s is string => !!s && !!FX_PROVIDERS[s]);
      if (wanted.length > 0) order = [...new Set([...wanted, ...order])];
    } catch {
      // Settings read must never break pricing; keep the default order.
    }
  }
  const attempts = order.map((name) => {
    const p = FX_PROVIDERS[name];
    return { url: p.url(fromU, toU), source: p.source, parse: (json: Record<string, unknown>) => p.parse(json, toU) };
  });

  for (const attempt of attempts) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      let res: Response;
      try {
        res = await fetch(attempt.url, { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) continue;
      const json = (await res.json()) as Record<string, unknown>;
      const rate = attempt.parse(json);
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) continue;
      if (db && propertyId !== undefined) {
        try {
          await storeRate(db, propertyId, fromU, toU, rate, attempt.source, fetchedAt);
        } catch {
          // Caching must never break pricing.
        }
      }
      return { rate, source: attempt.source, fetchedAt };
    } catch {
      // Provider unreachable / timed out — try the next one.
      continue;
    }
  }
  return null;
}

/** Speed batch B: a stored rate younger than this is served from the
 *  DB cache without a live network fetch (payment pricing used to
 *  fetch live on EVERY call, 600ms+). Older than the TTL we refresh
 *  live; if the refresh fails the stored rate is the stale fallback
 *  (flagged by fx_stale_hours, as before). Manual refresh
 *  (POST /fx/refresh) still forces a live fetch. */
export const FX_CACHE_TTL_MINUTES = 60;
const fxInFlight = new Map<string, Promise<{ rate: number; source: string; fetchedAt: string } | null>>();

export async function getExchangeRate(
  db: Db,
  propertyId: number,
  from: string,
  to: string,
  options?: { allowFetch?: boolean }
): Promise<FxRateResult> {
  const fromU = from.toUpperCase();
  const toU = to.toUpperCase();
  if (fromU === toU) {
    return { rate: 1, source: '—', fetchedAt: null, stale: false };
  }
  const allowFetch = options?.allowFetch !== false;
  const storedFirst = await getStoredRate(db, propertyId, fromU, toU);
  if (storedFirst && rateAgeHours(storedFirst.fetchedAt) * 60 <= FX_CACHE_TTL_MINUTES) {
    return { rate: storedFirst.rate, source: storedFirst.source, fetchedAt: storedFirst.fetchedAt, stale: false, staleHours: rateAgeHours(storedFirst.fetchedAt) };
  }
  if (allowFetch) {
    // Concurrent callers for the same pair share one live fetch.
    const key = `${propertyId}|${fromU}|${toU}`;
    let pending = fxInFlight.get(key);
    if (!pending) {
      pending = fetchLiveRate(fromU, toU, db, propertyId).finally(() => fxInFlight.delete(key));
      fxInFlight.set(key, pending);
    }
    const live = await pending;
    if (live) return { rate: live.rate, source: live.source, fetchedAt: live.fetchedAt, stale: false };
  }
  const stored = storedFirst;
  if (stored) {
    // Stale means OLDER than the configured threshold (fx_stale_hours,
    // default 24) — a rate fetched 5 minutes ago is NOT stale just because
    // the live fetch failed. Previously this returned stale: true
    // unconditionally, so every offline payment was blocked and the error
    // message misstated the rule actually applied.
    const ageHours = rateAgeHours(stored.fetchedAt);
    return {
      rate: stored.rate,
      source: stored.source,
      fetchedAt: stored.fetchedAt,
      stale: ageHours > await getFxStaleHours(db, propertyId),
      staleHours: ageHours
    };
  }
  return { rate: null, source: '', fetchedAt: null, stale: true, unknown: true };
}

export function convertAmount(amount: number, rate: number): number {
  return roundMoney(amount * rate);
}

export type ConversionResult = {
  amount: number;
  rate: number;
  source: string;
  fetchedAt: string;
  stale: boolean;
  staleHours?: number;
  unknown?: boolean;
};

/**
 * Convert an amount from one currency to another. Tries a direct rate
 * first, then crosses via the hotel base currency (from -> base, then
 * base -> to). Returns unknown when no rate is known for either leg.
 * This is what keeps a payment in EGP from ever being subtracted 1:1
 * from a USD due: every conversion goes through a real rate.
 */
export async function convertAmountToCurrency(
  db: Db,
  propertyId: number,
  amount: number,
  from: string,
  to: string
): Promise<ConversionResult> {
  const fromU = from.toUpperCase();
  const toU = to.toUpperCase();
  if (fromU === toU) {
    return { amount: roundMoney(amount), rate: 1, source: '—', fetchedAt: '', stale: false };
  }
  const direct = await getExchangeRate(db, propertyId, fromU, toU);
  if (direct.rate !== null && direct.rate !== undefined) {
    return {
      amount: convertAmount(amount, direct.rate),
      rate: direct.rate,
      source: direct.source,
      fetchedAt: direct.fetchedAt || '',
      stale: direct.stale,
      staleHours: direct.staleHours
    };
  }
  const base = await getBaseCurrency(db, propertyId);
  if (fromU !== base && toU !== base) {
    const leg1 = await getExchangeRate(db, propertyId, fromU, base);
    const leg2 = await getExchangeRate(db, propertyId, base, toU);
    if (leg1.rate !== null && leg1.rate !== undefined && leg2.rate !== null && leg2.rate !== undefined) {
      const crossRate = leg1.rate * leg2.rate;
      return {
        amount: convertAmount(amount, crossRate),
        rate: crossRate,
        source: `${leg1.source} + ${leg2.source} (عبر ${base})`,
        fetchedAt: leg1.fetchedAt || leg2.fetchedAt || '',
        stale: leg1.stale || leg2.stale,
        staleHours: Math.max(leg1.staleHours ?? 0, leg2.staleHours ?? 0)
      };
    }
  }
  return { amount: 0, rate: 0, source: '', fetchedAt: '', stale: true, unknown: true };
}

// ===== Half-day =====

export async function getHalfDayPercent(db: Db, propertyId: number): Promise<number> {
  const raw = Number(await getSetting(db, propertyId, 'half_day_percent', '50'));
  if (!Number.isFinite(raw)) return 50;
  return Math.min(100, Math.max(0, raw));
}

/** Amount charged for `halfDayCount` half-days at the stay's nightly rate. */
export function halfDayAmount(nightlyRate: number, percent: number, halfDayCount = 1): number {
  return roundMoney(nightlyRate * (percent / 100) * halfDayCount);
}
