import React, { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../lib/api';

// ===== Enabled-currency picker for buffet / laundry POS =====
// Muhammad (2026-12-28): «دفع البوفية ممكن زبون يدفع بدولار ليه
// حكمها بالجنية مصري بس وكمان لاندري» — the till takes the hotel's
// ENABLED currencies (Settings → active_currencies) as tappable
// cards, never a dropdown, with the exchange rate shown BEFORE the
// cashier confirms. The server resolves/freezes the real rate at
// payment time (same pattern as booking payments); this picker only
// previews it and collects the stale-rate confirmation the server
// policy requires. A missing rate blocks confirmation in Arabic —
// a foreign amount is never collected 1:1.

export interface PosRateInfo {
  rate: number | null;
  source: string;
  fetchedAt: string | null;
  stale: boolean;
  staleHours: number | null;
  unknown: boolean;
  loading: boolean;
}

const CURRENCY_NAMES_AR: Record<string, string> = {
  EGP: 'جنيه مصري',
  USD: 'دولار',
  EUR: 'يورو',
  SAR: 'ريال سعودي',
  AED: 'درهم إماراتي',
  GBP: 'جنيه إسترليني',
  KWD: 'دينار كويتي',
  QAR: 'ريال قطري',
  JOD: 'دينار أردني',
  BHD: 'دينار بحريني',
  OMR: 'ريال عماني'
};

export const currencyNameAr = (code: string) => CURRENCY_NAMES_AR[code] || code;

/**
 * Enabled currencies + per-currency rate preview. Currencies come
 * from /api/fx/rates/all?stored=1 (no live fetch just to open the
 * window); the rate for a picked foreign currency is fetched from
 * /api/fx/rates, which also warms the server cache the payment
 * itself will freeze from.
 */
export function usePosFx(baseCurrency: string) {
  const [currencies, setCurrencies] = useState<string[]>([baseCurrency]);
  const [rates, setRates] = useState<Record<string, PosRateInfo>>({});
  const ratesRef = useRef<Record<string, PosRateInfo>>({});
  ratesRef.current = rates;

  useEffect(() => {
    let alive = true;
    apiFetch<{ baseCurrency: string; rates: Array<{ from: string }> }>('/api/fx/rates/all?stored=1')
      .then((res) => {
        if (!alive) return;
        const list = [res.baseCurrency || baseCurrency, ...(res.rates || []).map((r) => r.from)].filter(Boolean);
        if (list.length > 0) setCurrencies([...new Set(list.map((c) => c.toUpperCase()))]);
      })
      .catch(() => { /* keep base only — server still validates */ });
    return () => { alive = false; };
  }, [baseCurrency]);

  const ensureRate = useCallback((currency: string) => {
    const cur = currency.toUpperCase();
    if (cur === baseCurrency.toUpperCase()) return;
    const existing = ratesRef.current[cur];
    if (existing && (existing.loading || existing.rate !== null)) return;
    setRates((prev) => ({
      ...prev,
      [cur]: { rate: null, source: '', fetchedAt: null, stale: false, staleHours: null, unknown: false, loading: true }
    }));
    apiFetch<{ rate: number | null; source: string; fetchedAt: string | null; stale: boolean; staleHours: number | null; unknown: boolean }>(
      `/api/fx/rates?from=${encodeURIComponent(cur)}&to=${encodeURIComponent(baseCurrency)}`
    )
      .then((r) => {
        setRates((prev) => ({
          ...prev,
          [cur]: {
            rate: r.rate ?? null,
            source: r.source || '',
            fetchedAt: r.fetchedAt || null,
            stale: Boolean(r.stale),
            staleHours: r.staleHours ?? null,
            unknown: Boolean(r.unknown) || r.rate === null || r.rate === undefined,
            loading: false
          }
        }));
      })
      .catch(() => {
        setRates((prev) => ({
          ...prev,
          [cur]: { rate: null, source: '', fetchedAt: null, stale: false, staleHours: null, unknown: true, loading: false }
        }));
      });
  }, [baseCurrency]);

  /** Rate to base for preview math: 1 for base, null when unknown/loading. */
  const rateFor = useCallback((currency: string): number | null => {
    const cur = currency.toUpperCase();
    if (cur === baseCurrency.toUpperCase()) return 1;
    return rates[cur]?.rate ?? null;
  }, [baseCurrency, rates]);

  /** Why a foreign line cannot confirm yet (Arabic), or null when fine. */
  const rateBlockAr = useCallback((currency: string, staleConfirmed: boolean): string | null => {
    const cur = currency.toUpperCase();
    if (cur === baseCurrency.toUpperCase()) return null;
    const info = rates[cur];
    if (!info || info.loading) return `جاري جلب سعر صرف ${cur}…`;
    if (info.unknown || info.rate === null) {
      return `لا يوجد سعر صرف ${cur} إلى ${baseCurrency} — حدّث أسعار الصرف من صفحة الخزينة أولاً، أو اختر عملة تانية`;
    }
    if (info.stale && !staleConfirmed) {
      return `سعر صرف ${cur} قديم${info.staleHours !== null ? ` (منذ ${info.staleHours} ساعة)` : ''} — أكّد استخدام السعر القديم أو حدّثه قبل التأكيد`;
    }
    return null;
  }, [baseCurrency, rates]);

  return { currencies, rates, ensureRate, rateFor, rateBlockAr };
}

interface FxCurrencyPickerProps {
  baseCurrency: string;
  currencies: string[];
  value: string;
  onChange: (currency: string) => void;
  rateInfo?: PosRateInfo;
  staleConfirmed: boolean;
  onStaleConfirmed: (v: boolean) => void;
  ar: boolean;
  disabled?: boolean;
}

/** Currency cards + rate line (source/time) + stale confirmation. */
export const FxCurrencyPicker: React.FC<FxCurrencyPickerProps> = ({
  baseCurrency, currencies, value, onChange, rateInfo, staleConfirmed, onStaleConfirmed, ar, disabled
}) => {
  const cur = value.toUpperCase();
  const foreign = cur !== baseCurrency.toUpperCase();
  return (
    <div>
      <div className="font-extrabold mb-1">{ar ? 'عملة الدفع:' : 'Payment currency:'}</div>
      <div className="flex flex-wrap gap-1.5">
        {currencies.map((c) => (
          <button
            key={c}
            type="button"
            disabled={disabled}
            onClick={() => onChange(c)}
            className={`px-3 py-2 rounded-xl border-2 font-extrabold text-xs md:text-sm disabled:opacity-40 ${
              c === cur
                ? 'border-emerald-600 bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300'
                : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800'
            }`}
          >
            {ar ? currencyNameAr(c) : c} <span className="opacity-60">{c}</span>
          </button>
        ))}
      </div>
      {foreign && (
        <div className="mt-1.5 text-[11px] md:text-xs font-bold leading-relaxed">
          {!rateInfo || rateInfo.loading ? (
            <span className="text-slate-500">{ar ? `جاري جلب سعر صرف ${cur}…` : `Loading ${cur} rate…`}</span>
          ) : rateInfo.unknown || rateInfo.rate === null ? (
            <span className="text-rose-600">
              {ar
                ? `لا يوجد سعر صرف ${cur} إلى ${baseCurrency} — حدّث أسعار الصرف من صفحة الخزينة أولاً، أو اختر عملة تانية`
                : `No ${cur} → ${baseCurrency} rate — refresh FX rates first, or pick another currency`}
            </span>
          ) : (
            <>
              <span className="text-blue-700 dark:text-blue-300">
                {ar
                  ? `سعر الصرف: 1 ${cur} = ${rateInfo.rate} ${baseCurrency}`
                  : `Rate: 1 ${cur} = ${rateInfo.rate} ${baseCurrency}`}
                {rateInfo.source ? ` (${rateInfo.source}${rateInfo.fetchedAt ? ` — ${new Date(rateInfo.fetchedAt).toLocaleString(ar ? 'ar-EG' : 'en-GB')}` : ''})` : ''}
              </span>
              {rateInfo.stale && (
                <label className="flex items-center gap-2 mt-1 text-amber-700 dark:text-amber-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={staleConfirmed}
                    onChange={(e) => onStaleConfirmed(e.target.checked)}
                    className="w-4 h-4"
                  />
                  <span>
                    {ar
                      ? `السعر قديم${rateInfo.staleHours !== null ? ` (منذ ${rateInfo.staleHours} ساعة)` : ''} — أؤكد استخدام السعر القديم`
                      : `Rate is stale${rateInfo.staleHours !== null ? ` (${rateInfo.staleHours}h old)` : ''} — I confirm using it`}
                  </span>
                </label>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};
