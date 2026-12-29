import React, { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/api';
import type { MethodOptionKey } from './MethodButtons';

// ===== Payment hierarchy (Muhammad, 2026-12-29) =====
// The employee picks a METHOD and a CURRENCY only. He never sees a
// container picker and never sees «النقدية المشتركة»: the containerId
// is resolved internally from GET /api/payment-methods?department=…
// (the method's explicitly linked accounts for that department).
// The ONLY extra choice ever shown is which bank account / which
// e-wallet, and only when the same method+currency has more than one
// linked account — labelled by account/wallet name (or number when
// the name carries one), never by the word «حاوية».
// Order: سداد نقدي first/default, على الفوليو second where it
// applies, تحويل بنكي/إنستاباي ONE method, فوري, محفظة إلكترونية
// (a single linked wallet — e.g. اتصالات — is automatic), بطاقة,
// آجل شركات. No cheque button ever (the server only has one if a
// manager created it explicitly; the till still never offers it).
// Currencies come ONLY from this endpoint: a currency appears for a
// method exactly when a linked active account holds it.

export type PaymentDepartment = 'FRONT_DESK' | 'FB' | 'LAUNDRY' | 'TOURS' | 'GENERAL';

export interface LinkedAccount {
  container_id: number;
  code?: string;
  name_ar?: string;
  name_en?: string;
  kind: string;
  currency: string;
  provider?: string;
  is_default?: boolean | number;
  department?: string;
}

export interface ApiPaymentMethod {
  code: string;
  name_ar?: string;
  sort_order?: number;
  is_default?: boolean | number;
  needs_container?: boolean | number;
  containers: LinkedAccount[];
  currencies: string[];
}

const ORDER: Record<string, number> = {
  CASH: 1, FOLIO: 2, BANK_INSTAPAY: 3, FAWRY: 4, WALLET: 5, CARD: 6, CORPORATE_AR: 7
};

/** Stored payments.payment_method for each UI method key. */
export const STORED_METHOD: Record<string, string> = {
  CASH: 'CASH',
  FOLIO: 'FOLIO',
  BANK_INSTAPAY: 'BANK_TRANSFER',
  FAWRY: 'WALLET',
  WALLET: 'WALLET',
  CARD: 'CARD',
  CORPORATE_AR: 'CORPORATE_AR',
  GUEST_CREDIT: 'GUEST_CREDIT'
};

/** UI method key for a stored method + account kind (legacy rows). */
export function methodKeyFor(stored: string, kind?: string | null): MethodOptionKey {
  const m = String(stored || '').toUpperCase();
  const k = String(kind || '').toUpperCase();
  if (m === 'BANK_TRANSFER') return 'BANK_INSTAPAY';
  if (m === 'WALLET' && k === 'FAWRY') return 'FAWRY';
  if (m === 'WALLET' && (k === 'INSTAPAY' || k === 'BANK')) return 'BANK_INSTAPAY';
  if (m === 'WALLET') return 'WALLET';
  if (m === 'FOLIO') return 'FOLIO';
  if (m === 'CARD') return 'CARD';
  if (m === 'CORPORATE_AR') return 'CORPORATE_AR';
  if (m === 'GUEST_CREDIT') return 'GUEST_CREDIT';
  return 'CASH';
}

const cache = new Map<string, Promise<ApiPaymentMethod[]>>();

export function fetchPaymentMethods(department: PaymentDepartment): Promise<ApiPaymentMethod[]> {
  const hit = cache.get(department);
  if (hit) return hit;
  const p = apiFetch<{ methods: ApiPaymentMethod[] }>(
    `/api/payment-methods?department=${encodeURIComponent(department)}`
  ).then((d) => normalizeMethods(d.methods || []));
  cache.set(department, p);
  // A failed load must not poison the session: next open retries.
  p.catch(() => cache.delete(department));
  return p;
}

export function normalizeMethods(methods: ApiPaymentMethod[]): ApiPaymentMethod[] {
  return (methods || [])
    .filter((m) => m && m.code && String(m.code).toUpperCase() !== 'CHEQUE')
    .map((m) => ({
      ...m,
      code: String(m.code).toUpperCase(),
      containers: (m.containers || []).map((c) => ({
        ...c,
        container_id: Number(c.container_id),
        kind: String(c.kind || '').toUpperCase(),
        currency: String(c.currency || '').toUpperCase()
      })),
      currencies: [...new Set((m.currencies && m.currencies.length
        ? m.currencies
        : (m.containers || []).map((c) => c.currency)
      ).map((c) => String(c).toUpperCase()).filter(Boolean))]
    }))
    .sort((a, b) => (ORDER[a.code] ?? 50) - (ORDER[b.code] ?? 50)
      || Number(a.sort_order || 0) - Number(b.sort_order || 0));
}

export function usePaymentMethods(department: PaymentDepartment) {
  const [methods, setMethods] = useState<ApiPaymentMethod[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    fetchPaymentMethods(department)
      .then((m) => { if (alive) { setMethods(m); setError(''); } })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : 'تعذّر تحميل طرق الدفع');
      });
    return () => { alive = false; };
  }, [department]);
  return { methods, loading: methods === null && !error, error };
}

export const methodOf = (methods: ApiPaymentMethod[] | null, key: string) =>
  (methods || []).find((m) => m.code === key);

/** Currencies this method may collect in — from the endpoint only. */
export function currenciesFor(methods: ApiPaymentMethod[] | null, key: string): string[] {
  return methodOf(methods, key)?.currencies || [];
}

/** Every currency any offered method may collect in (endpoint only). */
export function allCurrencies(methods: ApiPaymentMethod[] | null): string[] {
  return [...new Set((methods || []).flatMap((m) => m.currencies))];
}

export function accountsFor(
  methods: ApiPaymentMethod[] | null, key: string, currency: string
): LinkedAccount[] {
  const cur = String(currency || '').toUpperCase();
  return (methodOf(methods, key)?.containers || []).filter((c) => c.currency === cur);
}

const truthy = (v: unknown) => v === true || Number(v) === 1;
const isEtisalat = (a: LinkedAccount) =>
  /ETISALAT|E&|اتصالات/i.test(`${a.provider || ''} ${a.name_ar || ''} ${a.code || ''}`);

/**
 * Resolve the internal containerId for method+currency. An explicit
 * employee choice (bank account / wallet, when several exist) wins;
 * otherwise the linked default, then — for wallets — اتصالات
 * automatically, then the first linked account. Null = this
 * method+currency cannot collect here (no linked account).
 */
export function resolveContainerId(
  methods: ApiPaymentMethod[] | null,
  key: string,
  currency: string,
  chosenId?: number | null
): number | null {
  const accounts = accountsFor(methods, key, currency);
  if (accounts.length === 0) return null;
  if (chosenId && accounts.some((a) => a.container_id === chosenId)) return chosenId;
  const def = accounts.find((a) => truthy(a.is_default));
  if (def) return def.container_id;
  if (key === 'WALLET') {
    const et = accounts.find(isEtisalat);
    if (et) return et.container_id;
  }
  return accounts[0].container_id;
}

export function accountOf(
  methods: ApiPaymentMethod[] | null, containerId: number | null | undefined
): LinkedAccount | undefined {
  if (!containerId) return undefined;
  for (const m of methods || []) {
    const hit = m.containers.find((c) => c.container_id === containerId);
    if (hit) return hit;
  }
  return undefined;
}

const PROVIDER_AR: Record<string, string> = {
  ETISALAT: 'اتصالات كاش', EAND: 'اتصالات كاش', VODAFONE_CASH: 'فودافون كاش',
  ORANGE_CASH: 'أورانج كاش', WE_PAY: 'وي باي', INSTAPAY: 'إنستاباي', FAWRY: 'فوري'
};

/**
 * Employee-facing account label: the account/wallet NAME (which is
 * where a wallet number lives when the manager named it so), plus
 * the provider when the name does not already say it. Never the
 * word «حاوية», never «مشتركة», never a balance.
 */
export function cleanAccountName(name: string): string {
  return String(name || '')
    .replace(/النقدية المشتركة/g, 'سداد نقدي')
    .replace(/حاوية\s*/g, '')
    .trim();
}

export function accountLabel(a: LinkedAccount, ar: boolean): string {
  let name = (ar ? a.name_ar : a.name_en || a.name_ar) || a.code || '';
  name = cleanAccountName(name);
  const provider = PROVIDER_AR[String(a.provider || '').toUpperCase()];
  if (provider && !name.includes(provider) && !/اتصالات|فودافون|أورانج|إنستا/.test(name)) {
    name = name ? `${name} — ${provider}` : provider;
  }
  return name || (ar ? 'الحساب' : 'Account');
}

/** Only bank accounts and e-wallets ever get an extra choice. */
export const needsAccountChoice = (key: string, accounts: LinkedAccount[]) =>
  (key === 'BANK_INSTAPAY' || key === 'WALLET') && accounts.length > 1;

interface AccountChoiceProps {
  methodKey: string;
  accounts: LinkedAccount[];
  value: number | null;
  onChange: (containerId: number) => void;
  ar: boolean;
  className?: string;
}

/**
 * The one extra choice: which bank account / which wallet — shown
 * ONLY when the same method+currency has several linked accounts.
 * Renders nothing otherwise (cash, Fawry, card and a single wallet
 * are fully automatic).
 */
export const AccountChoice: React.FC<AccountChoiceProps> = ({
  methodKey, accounts, value, onChange, ar, className
}) => {
  if (!needsAccountChoice(methodKey, accounts)) return null;
  const label = methodKey === 'WALLET'
    ? (ar ? 'المحفظة' : 'Wallet')
    : (ar ? 'الحساب' : 'Account');
  return (
    <div className={className}>
      <span className="font-extrabold block mb-1">{label}</span>
      <div className="flex flex-wrap gap-1.5">
        {accounts.map((a) => (
          <button
            key={a.container_id}
            type="button"
            onClick={() => onChange(a.container_id)}
            className={`px-3 py-2 rounded-xl border-2 font-extrabold text-xs md:text-sm cursor-pointer ${
              value === a.container_id
                ? 'border-violet-600 bg-violet-50 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300'
                : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800'
            }`}
          >
            {accountLabel(a, ar)}
          </button>
        ))}
      </div>
    </div>
  );
};

/** Method keys the endpoint actually offers here, in hierarchy order. */
export function offeredKeys(
  methods: ApiPaymentMethod[] | null,
  opts: { folio?: boolean; corporateAr?: boolean; guestCredit?: boolean; currency?: string } = {}
): MethodOptionKey[] {
  const keys: MethodOptionKey[] = [];
  for (const m of methods || []) {
    if (m.code === 'FOLIO' && !opts.folio) continue;
    if (m.code === 'CORPORATE_AR' && !opts.corporateAr) continue;
    // Department + currency + container together (Muhammad,
    // 2026-12-29): with a currency picked, a container method shows
    // only when a linked container in THIS department holds it —
    // USD in the buffet is cash/folio, never bank/InstaPay.
    if (opts.currency && m.needs_container
      && !m.currencies.includes(opts.currency.toUpperCase())) continue;
    if (m.code in ORDER) keys.push(m.code as MethodOptionKey);
  }
  if (opts.guestCredit) keys.push('GUEST_CREDIT');
  return keys;
}
