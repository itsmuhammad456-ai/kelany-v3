import React from 'react';
import { Banknote, Building2, Clock, CreditCard, Landmark, ReceiptText, Smartphone, Wallet } from 'lucide-react';

// ===== Big visual payment-method buttons (shifts D6) =====
// The receptionist must SEE the app the guest paid with — a small
// dropdown is how InstaPay gets recorded as Vodafone Cash and vice
// versa. Every button carries the app's colour, so the cashier taps
// what he sees on the guest's screen.
//
// There is NO `INSTAPAY` payment_method in Kelany: InstaPay vs
// Vodafone Cash vs Fawry is distinguished by CONTAINER KIND, so the
// app-level buttons all record method `WALLET` and only differ in
// the container kind they pre-select. The server's D6 rule then
// demands a transaction reference + a proof photo for every one of
// them (a screenshot alone is NOT proof of arrival); cash needs
// neither (the counted cash is the proof).

export interface MethodChoice {
  /** Hierarchy key (CASH/FOLIO/BANK_INSTAPAY/FAWRY/WALLET/…) — the
   *  employee-facing method. Preferred identity when present. */
  key?: MethodOptionKey;
  /** Kelany payment_method to record. */
  method: 'CASH' | 'CARD' | 'WALLET' | 'BANK_TRANSFER' | 'CORPORATE_AR' | 'GUEST_CREDIT' | 'FOLIO';
  /** Container kind to pre-select (what tells InstaPay apart from
   *  Vodafone Cash). Null when the method has no container. */
  containerKind: string | null;
}

export type MethodOptionKey =
  | 'CASH' | 'FOLIO' | 'BANK_INSTAPAY' | 'FAWRY' | 'WALLET' | 'CARD'
  | 'CORPORATE_AR' | 'GUEST_CREDIT';

export interface MethodOptionDef {
  key: MethodOptionKey;
  method: MethodChoice['method'];
  containerKind: string | null;
  labelAr: string;
  labelEn: string;
  /** Active-state classes (the app's colour). */
  activeCls: string;
  icon: React.ReactNode;
  needsReference: boolean;
  needsPhoto: boolean;
}

export const METHOD_OPTIONS: MethodOptionDef[] = [
  // Muhammad 2026-12-29: «سداد نقدي» always first/default, then
  // «على الفوليو» where it applies, bank transfer + InstaPay are ONE
  // method, Fawry is its own (he has the machine), the e-wallet is
  // one method (choose the linked wallet inside it), and there is
  // NO cheque unless a manager creates it explicitly in settings.
  { key: 'CASH', method: 'CASH', containerKind: 'CASH', labelAr: 'سداد نقدي', labelEn: 'Cash', activeCls: 'border-emerald-600 bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300', icon: <Banknote className="w-5 h-5 md:w-6 md:h-6" />, needsReference: false, needsPhoto: false },
  { key: 'FOLIO', method: 'FOLIO', containerKind: null, labelAr: 'على الفوليو', labelEn: 'On folio', activeCls: 'border-[#c9a227] bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300', icon: <ReceiptText className="w-5 h-5 md:w-6 md:h-6" />, needsReference: false, needsPhoto: false },
  { key: 'BANK_INSTAPAY', method: 'BANK_TRANSFER', containerKind: 'BANK', labelAr: 'تحويل بنكي / إنستاباي', labelEn: 'Bank / InstaPay', activeCls: 'border-violet-600 bg-violet-50 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300', icon: <Smartphone className="w-5 h-5 md:w-6 md:h-6" />, needsReference: true, needsPhoto: true },
  { key: 'FAWRY', method: 'WALLET', containerKind: 'FAWRY', labelAr: 'فوري', labelEn: 'Fawry', activeCls: 'border-amber-600 bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300', icon: <Landmark className="w-5 h-5 md:w-6 md:h-6" />, needsReference: true, needsPhoto: true },
  { key: 'WALLET', method: 'WALLET', containerKind: 'WALLET', labelAr: 'محفظة إلكترونية', labelEn: 'E-wallet', activeCls: 'border-red-600 bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300', icon: <Wallet className="w-5 h-5 md:w-6 md:h-6" />, needsReference: true, needsPhoto: true },
  { key: 'CARD', method: 'CARD', containerKind: 'BANK', labelAr: 'بطاقة', labelEn: 'Card', activeCls: 'border-blue-600 bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300', icon: <CreditCard className="w-5 h-5 md:w-6 md:h-6" />, needsReference: false, needsPhoto: false },
  { key: 'CORPORATE_AR', method: 'CORPORATE_AR', containerKind: null, labelAr: 'آجل شركات', labelEn: 'Corporate AR', activeCls: 'border-slate-600 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200', icon: <Clock className="w-5 h-5 md:w-6 md:h-6" />, needsReference: false, needsPhoto: false },
  { key: 'GUEST_CREDIT', method: 'GUEST_CREDIT', containerKind: null, labelAr: 'من رصيد العميل', labelEn: 'Guest credit', activeCls: 'border-[#c9a227] bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300', icon: <Wallet className="w-5 h-5 md:w-6 md:h-6" />, needsReference: false, needsPhoto: false }
];

/** The option a recorded (method, containerKind) pair belongs to. */
export function optionFor(method: string, containerKind: string | null): MethodOptionDef | undefined {
  const m = String(method || '').toUpperCase();
  const k = containerKind ? String(containerKind).toUpperCase() : null;
  return METHOD_OPTIONS.find((o) => o.method === m && (o.containerKind ?? null) === (k ?? null))
    || METHOD_OPTIONS.find((o) => o.method === m);
}

/** What D6 demands for a (method, containerKind) pair. */
export function needsProof(method: string, containerKind: string | null): { reference: boolean; photo: boolean } {
  const opt = optionFor(method, containerKind);
  if (opt) return { reference: opt.needsReference, photo: opt.needsPhoto };
  const m = String(method || '').toUpperCase();
  if (m === 'WALLET' || m === 'BANK_TRANSFER') return { reference: true, photo: true };
  return { reference: false, photo: false };
}

interface MethodButtonsProps {
  /** Currently chosen method + container kind (null = none). */
  value: MethodChoice | null;
  onPick: (c: MethodChoice) => void;
  ar: boolean;
  /** Which buttons to show (default: all). */
  options?: MethodOptionKey[];
  disabled?: boolean;
  /** Payment currency: InstaPay is EGP-only, so with USD the bank
   *  button reads «تحويل بنكي» alone (Muhammad, 2026-12-29). */
  currency?: string;
}

export const MethodButtons: React.FC<MethodButtonsProps> = ({ value, onPick, ar, options, disabled, currency }) => {
  const shown = options
    ? options.map((k) => METHOD_OPTIONS.find((o) => o.key === k)).filter((o): o is MethodOptionDef => Boolean(o))
    : METHOD_OPTIONS.filter((o) => ['CASH', 'BANK_INSTAPAY', 'FAWRY', 'WALLET', 'CARD'].includes(o.key));
  return (
    <div className="flex flex-wrap gap-1.5 md:gap-2">
      {shown.map((o) => {
        const active = value !== null && (value.key
          ? value.key === o.key
          : value.method === o.method
            && (value.containerKind ?? null) === (o.containerKind ?? null));
        return (
          <button
            key={o.key}
            type="button"
            disabled={disabled}
            onClick={() => onPick({ key: o.key, method: o.method, containerKind: o.containerKind })}
            className={`flex-1 min-w-[72px] py-2 md:py-2.5 px-1 rounded-xl border-2 font-extrabold flex flex-col items-center gap-0.5 md:gap-1 text-[11px] md:text-sm cursor-pointer disabled:opacity-40 ${
              active ? o.activeCls : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800'
            }`}
          >
            {o.icon}
            {o.key === 'BANK_INSTAPAY' && currency && currency.toUpperCase() !== 'EGP'
              ? (ar ? 'تحويل بنكي' : 'Bank transfer')
              : (ar ? o.labelAr : o.labelEn)}
          </button>
        );
      })}
    </div>
  );
};
