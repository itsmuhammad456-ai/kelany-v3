import React, { useEffect, useMemo, useState } from 'react';
import { X, Delete, Clock, Printer, Save } from 'lucide-react';
import { fmtMoney } from '../i18n';
import { containerLabel, containersForCurrency, type ContainerOption } from '../lib/containers';
import { MethodButtons, needsProof, type MethodChoice } from './payments/MethodButtons';
import { ProofCapture } from './payments/ProofCapture';
import { FxCurrencyPicker, usePosFx } from './payments/FxCurrencyPicker';

// ===== Sof-style payment window, adapted to Kelany =====
// Look & ease from the Sof POS payment popup Muhammad sent (big amounts,
// tendered / change / remaining, method buttons, quick amounts, keypad,
// big green confirm + save-without-print). Rules & flow from Kelany:
// - Methods map to Kelany CONTAINERS (never a cash box): cash -> CASH
//   containers, card -> BANK containers, wallet -> WALLET/INSTAPAY
//   containers, credit (آجل) -> no container, stays on the account.
//   The container must be in the payment currency (Kelany rule).
// - The payment itself follows the normal Kelany flow: recorded pending
//   manager approval (order/card payments) or posted directly (credit /
//   staff collections). Card payments await gateway settlement, like
//   every CARD payment in Kelany.
// - Partial payment is allowed; anything tendered above the due is
//   shown as change for the customer, and only the due is collected
//   (the server refuses more than the remaining anyway).
// - Print/save follow Kelany: "confirm & print" opens the Kelany
//   receipt (PrintModal) after the payment is recorded; "save without
//   print" just records it.
//
// ===== Designed through the cashier's eyes =====
// A cashier faces a hurried customer with cash in hand. He must NOT
// think — he must SEE. So the window is ordered by what matters in
// that second:
// 1. The amount DUE — huge, on top, impossible to miss.
// 2. What the guest ordered — so the cashier never leaves the window
//    to check the card (summary prop).
// 3. The amount TENDERED — a big field, focused on open, keypad +
//    Egyptian denominations, Enter = confirm.
// 4. The CHANGE — the single most important number in that moment:
//    when the customer overpays it becomes a huge gold banner with
//    "give it back before he leaves", and the confirm button itself
//    says the change out loud ("Confirm — change 10") so the cashier
//    reads it while pressing it.
// 5. The REMAINING — visible when the payment is partial, so a
//    second payment is never a surprise.
//
// The change is MOMENTARY ONLY: it lives in this window's state, in
// the instant success message and on the printed receipt (built from
// in-memory data) — it is never sent to the server and never stored
// anywhere (migration 020 dropped the change_amount column 019 added).
//
// ===== Fits every screen, no inner scroll =====
// The window is too tall for short screens as one column, so on md+
// (768px and up) it splits into two columns — amounts + summary +
// change + quick amounts on one side, methods + container + keypad +
// confirm on the other — and the confirm button lives in the keypad
// column so it is always visible. On mobile it is one compact column:
// due and tendered sit side by side, the order summary is a collapsed
// one-liner, secondary text shrinks, and the confirm/save labels get
// a short mobile version — while DUE and CHANGE stay big and clear.

export type SofPayMethod = 'CASH' | 'CARD' | 'WALLET' | 'CREDIT' | 'GUEST_CREDIT';

/** One tender line of a split payment (part cash + part card, ...). */
export interface SofPayTender {
  method: SofPayMethod;
  containerId: number | null;
  /** Amount actually collected on this line, BASE currency (capped at the remaining due). */
  amount: number;
  /** Payment currency of this line (enabled currencies, migration 092). */
  currency: string;
  /** Collected amount in the payment currency. */
  originalAmount: number;
  /** What the guest handed over, in the payment currency (change = tendered − collected). */
  tenderedAmount: number;
  /** Cashier confirmed using a stale rate (server policy). */
  staleRateConfirmed?: boolean;
  /** Transaction reference (mandatory for electronic methods — D6). */
  reference?: string;
  /** Stored proof-photo path (mandatory for electronic methods — D6). */
  proofPhotoPath?: string;
}

export interface SofPayResult {
  method: SofPayMethod;
  containerId: number | null;
  /** Amount actually collected, BASE currency (capped at the due). */
  amount: number;
  /** Single-tender payment currency + amounts (split: see tenders). */
  currency: string;
  originalAmount: number;
  tenderedAmount: number;
  staleRateConfirmed?: boolean;
  /** Cash handed back to the customer — in-memory only, never stored. */
  change: number;
  print: boolean;
  /** Split tender: every line collected, in order. When present the
      caller posts one payment per line (same due, same approval flow);
      `amount` above is their sum. Absent = the old single payment. */
  tenders?: SofPayTender[];
}

interface SofPaymentModalProps {
  title: string;
  subtitle?: string;
  /** Amount owed (base currency). */
  totalDue: number;
  currency: string;
  containers: ContainerOption[];
  /** The container the page already defaults to (e.g. buffet cash) — pre-selected when its kind matches the chosen method. */
  defaultContainerId?: number | null;
  /** Order summary (items + totals) so the cashier sees what the
      guest ordered without leaving the window. */
  summary?: Array<{ label: string; value: string }>;
  ar: boolean;
  /** Extra note under the summary (e.g. pending-approval notice). */
  note?: string;
  /** Guest credit (migration 041): spendable balance of the staying
   *  guest. Only when `enableGuestCredit` is set does the modal offer
   *  the "من رصيد العميل" method, capped at this amount. */
  guestCreditAvailable?: number;
  enableGuestCredit?: boolean;
  onClose: () => void;
  onConfirm: (r: SofPayResult) => void;
}

const METHOD_KINDS: Record<Exclude<SofPayMethod, 'CREDIT'>, string[]> = {
  CASH: ['CASH'],
  CARD: ['BANK'],
  // WALLET covers every e-wallet app: Vodafone Cash, InstaPay, Fawry —
  // the container kind is what tells them apart (D6).
  WALLET: ['WALLET', 'INSTAPAY', 'FAWRY'],
  // Guest credit moves no cash and takes no container — an internal
  // journal only (Dr 2304 / Cr revenue), capped at the balance.
  GUEST_CREDIT: []
};

// Egyptian cash denominations the cashier actually holds.
const QUICK_AMOUNTS = [5, 10, 20, 50, 100, 200, 500];

export const SofPaymentModal: React.FC<SofPaymentModalProps> = ({
  title, subtitle, totalDue, currency, containers, defaultContainerId, summary, ar, note, guestCreditAvailable = 0, enableGuestCredit = false, onClose, onConfirm
}) => {
  // ===== Split tender (P1-1, Track 2) =====
  // A guest paying part cash + part card used to need two separate
  // payments started from scratch. The window now holds up to 4
  // tender lines (method + container + amount each), collected in
  // order against the due; the keypad / quick amounts edit the ACTIVE
  // line. Only the LAST line may overpay — and only when it is cash,
  // in which case the excess is change (in-memory only, never
  // stored); a card/wallet line is capped at the remaining due, so a
  // card is never charged more than the bill. CREDIT (defer) stays a
  // single whole-deferral, never mixed with collected lines.
  type TenderLine = {
    method: SofPayMethod;
    containerId: string;
    tendered: string;
    /** Payment currency of this line (base unless the cashier picks another enabled currency). */
    currency: string;
    staleConfirmed: boolean;
    /** Container kind the cashier picked via the app button (InstaPay
     *  vs Vodafone Cash vs Fawry — all method WALLET). Drives which
     *  containers the picker offers. */
    kindHint?: string;
    /** D6: reference + proof photo, mandatory on electronic lines. */
    reference?: string;
    proofPhotoPath?: string;
  };
  const [tenders, setTenders] = useState<TenderLine[]>([{ method: 'CASH', containerId: '', tendered: '', currency, staleConfirmed: false }]);
  // Enabled currencies + rate preview (migration 092). `currency`
  // prop is the BASE currency the due is priced in.
  const posFx = usePosFx(currency);
  const [activeIdx, setActiveIdx] = useState(0);
  const active = tenders[Math.min(activeIdx, tenders.length - 1)];
  const method = active.method;
  const tendered = active.tendered;
  const containerId = active.containerId;

  const due = Math.max(0, Number(totalDue.toFixed(2)));
  // Collected per line, in order: each line takes at most what is
  // still due after the earlier lines. A guest-credit line is capped
  // additionally at the guest's remaining spendable balance (never
  // above it — the server refuses overspend with 409 too).
  const lineCollected: number[] = [];
  const lineCollectedOriginal: number[] = [];
  const lineTenderedBase: number[] = [];
  {
    let left = due;
    let creditLeft = Math.max(0, guestCreditAvailable);
    for (const t of tenders) {
      const rate = posFx.rateFor(t.currency);
      const tenderedOriginal = Math.max(0, Number(t.tendered || 0));
      const tenderedBase = rate === null ? 0 : Number((tenderedOriginal * rate).toFixed(2));
      lineTenderedBase.push(tenderedBase);
      const cap = t.method === 'GUEST_CREDIT' ? Math.min(left, creditLeft) : left;
      const c = Math.min(tenderedBase, cap);
      lineCollected.push(Number(c.toFixed(2)));
      // Collected in the payment currency: the tender itself when
      // partial, the due's equivalent when the tender covers it
      // (mirrors the server's exact settlement).
      lineCollectedOriginal.push(
        rate === null ? 0
          : tenderedBase >= cap && cap > 0
            ? Number((cap / rate).toFixed(2))
            : tenderedOriginal
      );
      if (t.method === 'GUEST_CREDIT') creditLeft = Number((creditLeft - c).toFixed(2));
      left = Number((left - c).toFixed(2));
    }
  }
  const creditSpent = Number(tenders.reduce((s, t, i) => s + (t.method === 'GUEST_CREDIT' ? lineCollected[i] : 0), 0).toFixed(2));
  const creditLeftAfter = Math.max(0, Number((guestCreditAvailable - creditSpent).toFixed(2)));
  const totalTenderedBase = Number(lineTenderedBase.reduce((s, v) => s + v, 0).toFixed(2));
  const collected = Number(lineCollected.reduce((s, c) => s + c, 0).toFixed(2));
  const tenderedNum = Math.max(0, Number(tendered || 0));
  const activeCurrency = active.currency || currency;
  const activeRate = posFx.rateFor(activeCurrency);
  // Change exists only on an overpaying last CASH line (base value;
  // the original-currency equivalent rides along for the banner).
  const change = tenders.length > 0 && tenders[tenders.length - 1].method === 'CASH'
    ? Math.max(0, Number((totalTenderedBase - due).toFixed(2)))
    : 0;
  const lastLine = tenders[tenders.length - 1];
  const changeOriginal = change > 0 && lastLine
    ? Math.max(0, Number((Math.max(0, Number(lastLine.tendered || 0)) - (lineCollectedOriginal[lineCollectedOriginal.length - 1] || 0)).toFixed(2)))
    : 0;
  const remainingAfter = Math.max(0, Number((due - collected).toFixed(2)));

  const methodContainers = useMemo(() => {
    if (method === 'CREDIT') return [];
    const kinds = METHOD_KINDS[method];
    const list = containersForCurrency(containers, activeCurrency).filter((c) => kinds.includes(c.kind));
    // The cashier tapped an app button (e.g. إنستا باي): offer only
    // containers of that app's kind — this is what stops an InstaPay
    // payment landing in the Vodafone Cash container.
    const hint = active.kindHint;
    return hint ? list.filter((c) => c.kind === hint) : list;
  }, [method, containers, activeCurrency, active.kindHint]);

  // Kind of the container currently picked on the active line (keeps
  // the app button truthful when the cashier changes containers).
  const activeContainerKind = useMemo(() => {
    if (!containerId) return null;
    return containers.find((c) => c.id === Number(containerId))?.kind ?? null;
  }, [containerId, containers]);

  /** The MethodButtons value for the active line. */
  const activeChoice: MethodChoice | null = method === 'CREDIT'
    ? null
    : {
        method: method as MethodChoice['method'],
        containerKind: activeContainerKind ?? active.kindHint ?? (method === 'CASH' ? 'CASH' : method === 'CARD' ? 'BANK' : null)
      };

  const updateLine = (idx: number, patch: Partial<TenderLine>) =>
    setTenders((prev) => prev.map((t, i) => (i === idx ? { ...t, ...patch } : t)));

  // الحاوية الافتراضية: حاوية الصفحة إن كانت من نوع طريقة الدفع المختارة
  // (مثلاً خزينة البوفيه للنقدي)، وإلا الحاوية الوحيدة من النوع ده إن وُجدت.
  // لو فيه أكتر من حاوية، الكاشير يختار بنفسه.
  useEffect(() => {
    if (method === 'CREDIT' || method === 'GUEST_CREDIT') return;
    const def = defaultContainerId != null ? methodContainers.find((c) => c.id === defaultContainerId) : undefined;
    if (def) { updateLine(activeIdx, { containerId: String(def.id) }); return; }
    if (methodContainers.length === 1) updateLine(activeIdx, { containerId: String(methodContainers[0].id) });
    else updateLine(activeIdx, { containerId: '' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [method, methodContainers, defaultContainerId]);

  const pickMethod = (c: MethodChoice) => {
    // Cash/card/wallet-app buttons all land here: the method is the
    // Kelany payment_method, the kind hint pre-selects the right
    // container (InstaPay vs Vodafone Cash vs Fawry).
    updateLine(activeIdx, {
      method: c.method as SofPayMethod,
      kindHint: c.containerKind ?? undefined,
      containerId: '',
      // Guest credit is a base-currency balance — never foreign.
      ...(c.method === 'GUEST_CREDIT' ? { currency, staleConfirmed: false } : {})
    });
  };

  const pickCredit = () => {
    updateLine(activeIdx, { method: 'CREDIT', kindHint: undefined, containerId: '' });
  };

  const setTendered = (v: string) => updateLine(activeIdx, { tendered: v });

  const pressKey = (k: string) => {
    setTendered(((prev: string) => {
      if (k === 'back') return prev.slice(0, -1);
      if (k === '.') return prev.includes('.') ? prev : (prev === '' ? '0.' : prev + '.');
      if (/^\d$/.test(k)) {
        const next = prev === '0' ? k : prev + k;
        const [, dec] = next.split('.');
        if (dec && dec.length > 2) return prev;
        return next;
      }
      return prev;
    })(tendered));
  };

  const addLine = () => {
    if (tenders.length >= 4 || method === 'CREDIT') return;
    setTenders([...tenders, { method: 'CARD', containerId: '', tendered: '', currency, staleConfirmed: false }]);
    setActiveIdx(tenders.length);
  };

  const removeLine = (idx: number) => {
    if (tenders.length <= 1) return;
    setTenders(tenders.filter((_, i) => i !== idx));
    setActiveIdx(Math.max(0, Math.min(activeIdx, tenders.length - 2)));
  };

  // D6: an electronic line is only confirmable with its transaction
  // reference + proof photo; the server refuses it otherwise (400).
  const lineProofOk = (t: TenderLine) => {
    if (t.method === 'CREDIT') return true;
    const need = needsProof(t.method, t.containerId ? containers.find((c) => c.id === Number(t.containerId))?.kind ?? t.kindHint ?? null : t.kindHint ?? null);
    if (need.reference && !(t.reference || '').trim()) return false;
    if (need.photo && !(t.proofPhotoPath || '').trim()) return false;
    return true;
  };

  const canConfirm =
    method === 'CREDIT'
      ? tenders.length === 1
      : collected > 0 &&
        tenders.every((t, i) => lineCollected[i] > 0 && (t.containerId !== '' || t.method === 'GUEST_CREDIT') && t.method !== 'CREDIT') &&
        tenders.every((t) => t.method !== 'CREDIT') &&
        tenders.every((t) => lineProofOk(t)) &&
        tenders.every((t) => posFx.rateBlockAr(t.currency, t.staleConfirmed) === null);

  const confirm = (print: boolean) => {
    if (method === 'CREDIT') {
      onConfirm({ method: 'CREDIT', containerId: null, amount: 0, currency, originalAmount: 0, tenderedAmount: 0, change: 0, print: false });
      return;
    }
    if (!canConfirm) return;
    const split: SofPayTender[] = tenders
      .map((t, i) => ({
        method: t.method,
        containerId: t.containerId ? Number(t.containerId) : null,
        amount: lineCollected[i],
        currency: t.currency,
        originalAmount: lineCollectedOriginal[i],
        tenderedAmount: Math.max(0, Number(t.tendered || 0)),
        staleRateConfirmed: t.staleConfirmed || undefined,
        reference: t.reference || '',
        proofPhotoPath: t.proofPhotoPath || ''
      }))
      .filter((t) => t.amount > 0 && (t.containerId !== null || t.method === 'GUEST_CREDIT'));
    onConfirm({
      method: split[0]?.method ?? 'CASH',
      containerId: split[0]?.containerId ?? null,
      amount: collected,
      currency: split[0]?.currency ?? currency,
      originalAmount: split[0]?.originalAmount ?? collected,
      tenderedAmount: split[0]?.tenderedAmount ?? collected,
      staleRateConfirmed: split[0]?.staleRateConfirmed,
      change,
      print,
      tenders: split.length > 1 ? split : undefined
    });
  };

  // The old per-method button helper is gone — the row below is the
  // shared MethodButtons (D6: big app-coloured buttons, InstaPay /
  // Vodafone Cash / Fawry as separate taps, all method WALLET).

  const summaryRows = summary && summary.length > 0 && (
    <>
      {summary.map((s, i) => (
        <div key={i} className="flex justify-between gap-2">
          <span className="text-slate-600 dark:text-slate-300">{s.label}</span>
          <b className="shrink-0">{s.value}</b>
        </div>
      ))}
    </>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-2 sm:p-3" onClick={onClose}>
      <div
        className="w-full max-w-3xl bg-white dark:bg-slate-900 rounded-2xl shadow-2xl overflow-hidden max-h-[97dvh] md:max-h-[92dvh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
        dir={ar ? 'rtl' : 'ltr'}
      >
        {/* Green header, like Sof POS */}
        <div className="bg-emerald-700 text-white px-3 md:px-4 py-1.5 md:py-2 flex items-center justify-between">
          <div className="font-extrabold text-sm md:text-base flex items-center gap-2">
            <Printer className="w-4 h-4 md:w-5 md:h-5" />
            {title}
            <span className="text-xs font-normal opacity-80">(F10)</span>
          </div>
          <button onClick={onClose} className="w-7 h-7 md:w-8 md:h-8 rounded-full bg-white/20 hover:bg-white/30 flex items-center justify-center shrink-0" aria-label="close">
            <X className="w-4 h-4 md:w-5 md:h-5" />
          </button>
        </div>

        <div className="p-2 md:p-3 space-y-2 md:space-y-2 text-xs">
          {subtitle && <div className="hidden md:block text-slate-500 font-bold">{subtitle}</div>}

          <div className="md:grid md:grid-cols-2 md:gap-4">
            {/* ===== Amounts column: due, tendered, summary, change, quick ===== */}
            <div className="space-y-2 md:space-y-2">
              {/* 1+3. Due and tendered: side by side on mobile, stacked on md+ */}
              <div className="grid grid-cols-2 gap-2 md:contents">
                {/* 1. Amount due — huge, impossible to miss */}
                <div className="p-2 md:p-3 rounded-2xl bg-emerald-50 dark:bg-emerald-900/20 border-2 border-emerald-500 text-center">
                  <div className="text-slate-500 font-extrabold text-xs md:text-sm">{ar ? 'المبلغ المستحق' : 'Amount due'}</div>
                  <div className="text-2xl md:text-4xl font-black text-emerald-700 dark:text-emerald-300 leading-tight">{fmtMoney(due, currency)}</div>
                </div>

                {/* 3. Amount tendered — big field, focused on open */}
                <div className="p-2 md:p-3 rounded-2xl bg-blue-50 dark:bg-blue-900/20 border-2 border-blue-400">
                  <div className="text-slate-500 font-extrabold text-xs md:text-sm">{ar ? `المبلغ المستلم من العميل (${activeCurrency})` : `Amount tendered (${activeCurrency})`}</div>
                  <input
                    type="text"
                    inputMode="decimal"
                    autoFocus
                    value={tendered}
                    onChange={(e) => {
                      const v = e.target.value.replace(/[^0-9.]/g, '');
                      const [, dec] = v.split('.');
                      if (dec && dec.length > 2) return;
                      setTendered(v);
                    }}
                    onKeyDown={(e) => {
                      // Enter = confirm & print (the big green button).
                      if (e.key === 'Enter' && canConfirm) { e.preventDefault(); confirm(true); }
                    }}
                    placeholder="0.00"
                    className="w-full bg-transparent text-2xl md:text-3xl font-black text-blue-700 dark:text-blue-300 outline-none"
                  />
                  {activeCurrency !== currency && tenderedNum > 0 && activeRate !== null && (
                    <div className="font-bold text-[11px] md:text-xs text-blue-600">
                      {ar ? `= ${fmtMoney(Number((tenderedNum * activeRate).toFixed(2)), currency)} بسعر ${activeRate}` : `= ${fmtMoney(Number((tenderedNum * activeRate).toFixed(2)), currency)} at ${activeRate}`}
                    </div>
                  )}
                  <div className="mt-0.5 font-bold text-[11px] md:text-xs">
                    {remainingAfter > 0
                      ? <span className="text-red-600">{ar ? `المتبقي على العميل: ${fmtMoney(remainingAfter, currency)}` : `Remaining due: ${fmtMoney(remainingAfter, currency)}`}</span>
                      : tenderedNum > 0
                        ? <span className="text-emerald-600">{ar ? 'مدفوع بالكامل ✓' : 'Paid in full ✓'}</span>
                        : <span className="text-slate-400">{ar ? 'اكتب المبلغ أو اختر من المبالغ السريعة' : 'Type the amount or pick a quick amount'}</span>}
                  </div>
                </div>
              </div>

              {/* 2. What the guest ordered — collapsed one-liner on mobile, full on md+ */}
              {summary && summary.length > 0 && (
                <>
                  <details className="md:hidden p-2 rounded-xl bg-slate-50 dark:bg-slate-800">
                    <summary className="font-extrabold cursor-pointer">{ar ? 'تفاصيل الطلب' : 'Order details'} ({summary.length})</summary>
                    <div className="mt-1 space-y-1">{summaryRows}</div>
                  </details>
                  <div className="hidden md:block p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 space-y-1">
                    <div className="font-extrabold">{ar ? 'تفاصيل الطلب:' : 'Order details:'}</div>
                    {summaryRows}
                  </div>
                </>
              )}

              {/* 4. THE CHANGE — the number that matters most right now.
                  Huge gold banner the moment the customer overpays, so the
                  cashier hands it back before the customer walks away.
                  Momentary only: never stored anywhere. */}
              {change > 0 && (
                <div className="p-2 md:p-3 rounded-2xl bg-amber-400 dark:bg-amber-400 text-slate-950 ring-4 ring-amber-600/60 text-center">
                  <div className="font-black text-sm md:text-base">⚠ {ar ? 'الباقي للعميل — رجّعه قبل ما يمشي' : 'Change to customer — hand it back before he leaves'}</div>
                  <div className="text-4xl md:text-5xl font-black leading-tight">{fmtMoney(change, currency)}</div>
                  {lastLine && lastLine.currency !== currency && changeOriginal > 0 && (
                    <div className="font-black text-sm md:text-base">
                      {ar ? `أو ما يعادلها ${fmtMoney(changeOriginal, lastLine.currency)}` : `or ${fmtMoney(changeOriginal, lastLine.currency)}`}
                    </div>
                  )}
                  <div className="hidden md:block font-bold text-xs md:text-sm opacity-80">
                    {ar ? `الحساب ${fmtMoney(due, currency)}` : `Bill is ${fmtMoney(due, currency)}`}
                  </div>
                </div>
              )}

              {/* Quick amounts — Egyptian cash denominations */}
              <div>
                <div className="flex flex-wrap gap-1 md:gap-2">
                  {(activeCurrency === currency ? QUICK_AMOUNTS : [1, 5, 10, 20, 50, 100]).map((q) => (
                    <button
                      key={q}
                      onClick={() => setTendered(String(q))}
                      className="px-3 py-1.5 md:px-4 md:py-2.5 rounded-xl bg-sky-100 dark:bg-sky-900/30 text-sky-700 dark:text-sky-300 font-extrabold text-sm md:text-base"
                    >
                      {q}
                    </button>
                  ))}
                  <button
                    onClick={() => {
                      const prior = lineCollected.slice(0, activeIdx).reduce((s, c) => s + c, 0);
                      const remaining = Math.max(0, Number((due - prior).toFixed(2)));
                      const creditBefore = Math.max(0, Number((guestCreditAvailable - tenders.slice(0, activeIdx).reduce((s, t, i) => s + (t.method === 'GUEST_CREDIT' ? lineCollected[i] : 0), 0)).toFixed(2)));
                      const fullBase = method === 'GUEST_CREDIT' ? Math.min(remaining, creditBefore) : remaining;
                      // Foreign line: tender the due's equivalent,
                      // rounded UP to the minor unit so it covers.
                      setTendered(String(activeCurrency === currency || !activeRate ? fullBase : Math.ceil((fullBase / activeRate) * 100) / 100));
                    }}
                    className="px-4 py-1.5 md:px-5 md:py-2.5 rounded-xl bg-emerald-600 text-white font-black text-sm md:text-base"
                  >
                    {ar ? 'المبلغ كاملاً' : 'Full amount'}
                  </button>
                  <button
                    onClick={() => setTendered('')}
                    className="px-3 py-1.5 md:px-4 md:py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 font-extrabold text-sm md:text-base"
                  >
                    {ar ? 'تصفير المدفوع' : 'Clear'}
                  </button>
                </div>
              </div>

              {note && <p className="text-[10px] md:text-[11px] text-slate-500 font-bold leading-tight">{note}</p>}
            </div>

            {/* ===== Actions column: methods, container, keypad, confirm ===== */}
            <div className="space-y-2 md:space-y-2 mt-2 md:mt-0">
              {/* Split tender lines (P1-1): tap a line to edit it with the
                  keypad / quick amounts; each line shows what it collects. */}
              {tenders.length > 1 && (
                <div className="space-y-1">
                  {tenders.map((t, i) => (
                    <button
                      key={i}
                      onClick={() => setActiveIdx(i)}
                      className={`w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl border-2 font-bold text-xs md:text-sm ${i === activeIdx ? 'border-emerald-600 bg-emerald-50 dark:bg-emerald-900/20' : 'border-slate-200 dark:border-slate-700'}`}
                    >
                      <span>{ar ? `طريقة ${i + 1}` : `Method ${i + 1}`}: {t.method === 'CASH' ? (ar ? 'نقدي' : 'Cash') : t.method === 'CARD' ? (ar ? 'بطاقة' : 'Card') : t.method === 'WALLET' ? (t.kindHint === 'INSTAPAY' ? 'إنستا باي' : t.kindHint === 'FAWRY' ? (ar ? 'فوري' : 'Fawry') : (ar ? 'محفظة' : 'Wallet')) : t.method === 'GUEST_CREDIT' ? (ar ? 'من رصيد العميل' : 'Guest credit') : (ar ? 'آجل' : 'Credit')}</span>
                      <span className="flex items-center gap-2">
                        <span>{t.currency !== currency ? `${fmtMoney(lineCollectedOriginal[i], t.currency)} = ` : ''}{fmtMoney(lineCollected[i], currency)}</span>
                        <span onClick={(e) => { e.stopPropagation(); removeLine(i); }} className="text-red-600 font-black px-1" aria-label="remove">×</span>
                      </span>
                    </button>
                  ))}
                </div>
              )}
              {/* Payment methods -> Kelany containers. Big app-coloured
                  buttons (D6): the cashier taps what he sees on the
                  guest's screen — InstaPay, Vodafone Cash and Fawry
                  are separate taps, all method WALLET, told apart by
                  the container kind they pre-select. */}
              {method !== 'CREDIT' && method !== 'GUEST_CREDIT' && posFx.currencies.length > 1 && (
                <FxCurrencyPicker
                  baseCurrency={currency}
                  currencies={posFx.currencies}
                  value={activeCurrency}
                  onChange={(c) => { posFx.ensureRate(c); updateLine(activeIdx, { currency: c, staleConfirmed: false, containerId: '' }); }}
                  rateInfo={posFx.rates[activeCurrency]}
                  staleConfirmed={active.staleConfirmed}
                  onStaleConfirmed={(v) => updateLine(activeIdx, { staleConfirmed: v })}
                  ar={ar}
                />
              )}
              <div>
                <div className="font-extrabold mb-1 md:mb-1.5">{ar ? 'طريقة الدفع:' : 'Payment method:'}</div>
                <MethodButtons value={activeChoice} onPick={pickMethod} ar={ar} options={['CASH', 'BANK_INSTAPAY', 'FAWRY', 'WALLET', 'CARD', ...(enableGuestCredit && guestCreditAvailable > 0 ? ['GUEST_CREDIT' as const] : [])]} />
                {tenders.length === 1 && (
                  <button
                    onClick={pickCredit}
                    className={`mt-1.5 w-full py-2 rounded-xl border-2 font-extrabold flex items-center justify-center gap-1.5 text-xs md:text-sm cursor-pointer ${
                      method === 'CREDIT' ? 'border-amber-600 bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300' : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800'
                    }`}
                  >
                    <Clock className="w-5 h-5" />
                    {ar ? 'آجل (ذمم)' : 'Credit'}
                  </button>
                )}
              </div>

              {method === 'CREDIT' ? (
                <div className="p-2.5 md:p-3 rounded-xl bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200 font-bold">
                  {ar
                    ? 'آجل — المبلغ يبقى على الحساب بدون تحصيل نقدي الآن، ويمكن دفعه لاحقاً من زر «ادفع».'
                    : 'Credit — the amount stays on the account with no cash collected now, and can be paid later from the Pay button.'}
                </div>
              ) : method === 'GUEST_CREDIT' ? (
                <div className="p-2.5 md:p-3 rounded-xl bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200 font-bold space-y-1">
                  <div>{ar ? `من رصيد العميل — متاح ${fmtMoney(guestCreditAvailable, currency)}` : `From guest credit — available ${fmtMoney(guestCreditAvailable, currency)}`}</div>
                  <div>{ar ? `المتبقي في رصيده بعد هذه الدفعة: ${fmtMoney(creditLeftAfter, currency)}` : `Credit left after this payment: ${fmtMoney(creditLeftAfter, currency)}`}</div>
                  <div className="text-[10px] md:text-xs opacity-80">{ar ? 'قيد داخلي فقط (مدين 2304 / دائن إيراد البوفيه) — لا يحرّك نقدية، ويُسجَّل بانتظار اعتماد المدير.' : 'Internal journal only (Dr 2304 / Cr buffet revenue) — moves no cash, recorded pending manager approval.'}</div>
                </div>
              ) : (
                <label className="block">
                  <span className="font-extrabold block mb-1">
                    {ar
                      ? method === 'CASH' ? 'حاوية النقدي' : method === 'CARD' ? 'حاوية البطاقات / البنك' : 'حاوية المحفظة'
                      : method === 'CASH' ? 'Cash container' : method === 'CARD' ? 'Card / bank container' : 'Wallet container'}
                  </span>
                  <select
                    value={containerId}
                    onChange={(e) => {
                      const id = e.target.value;
                      // Keep the app button truthful: a hand-picked
                      // container of another kind re-points the hint.
                      const kind = id ? containers.find((c) => c.id === Number(id))?.kind : undefined;
                      updateLine(activeIdx, { containerId: id, ...(method === 'WALLET' && kind ? { kindHint: kind } : {}) });
                    }}
                    className="w-full px-2.5 py-2 md:py-2.5 rounded-xl border bg-white dark:bg-slate-800 font-bold"
                  >
                    <option value="">{ar ? 'اختر الحاوية' : 'Choose container'}</option>
                    {methodContainers.length === 0 && (
                      <option value="" disabled>
                        {ar
                          ? `لا توجد حاوية ${method === 'CASH' ? 'نقدي' : method === 'CARD' ? 'بطاقات/بنك' : 'محفظة'} بعملة ${activeCurrency} — أنشئ حاوية ${activeCurrency} من صفحة الخزينة أولاً`
                          : `No ${method === 'CASH' ? 'cash' : method === 'CARD' ? 'card/bank' : 'wallet'} container in ${activeCurrency} — create one from the Cash page first`}
                      </option>
                    )}
                    {methodContainers.map((c) => (
                      <option key={c.id} value={c.id}>{containerLabel(c, ar)}</option>
                    ))}
                  </select>
                </label>
              )}

              {/* D6 — electronic lines need a transaction reference +
                  a proof photo (the server refuses the payment without
                  them). Cash needs neither: the counted cash is the
                  proof. Card is the gateway flow: no photo. */}
              {method !== 'CREDIT' && method === 'CASH' && (
                <div className="p-2 rounded-lg bg-emerald-50 dark:bg-emerald-900/20 text-emerald-800 dark:text-emerald-200 font-bold text-[10px] md:text-xs leading-tight">
                  {ar ? 'النقدي لا يحتاج صورة — العدّ هو الإثبات.' : 'Cash needs no photo — the count is the proof.'}
                </div>
              )}
              {method !== 'CREDIT' && method === 'WALLET' && (
                <div className="space-y-2">
                  <label className="block">
                    <span className="font-extrabold block mb-1">{ar ? 'رقم العملية / المرجع *' : 'Transaction reference *'}</span>
                    <input
                      type="text"
                      value={active.reference || ''}
                      onChange={(e) => updateLine(activeIdx, { reference: e.target.value })}
                      placeholder={ar ? 'مثال: INST-123456' : 'e.g. INST-123456'}
                      className="w-full px-2.5 py-2 rounded-xl border bg-white dark:bg-slate-800 font-bold"
                    />
                    {!(active.reference || '').trim() && (
                      <span className="text-[11px] font-bold text-rose-600">{ar ? 'المرجع إجباري للمدفوعات الإلكترونية — بدونه يرفض الخادم الدفعة' : 'Reference is mandatory for electronic payments — the server refuses the payment without it'}</span>
                    )}
                  </label>
                  <ProofCapture ar={ar} value={active.proofPhotoPath || ''} onChange={(p) => updateLine(activeIdx, { proofPhotoPath: p })} />
                  {!(active.proofPhotoPath || '').trim() && (
                    <span className="text-[11px] font-bold text-rose-600">{ar ? 'صورة الإثبات إجبارية — الصق لقطة واتساب (Ctrl+V)' : 'Proof photo is mandatory — paste the WhatsApp screenshot (Ctrl+V)'}</span>
                  )}
                </div>
              )}

              {method === 'CARD' && (
                <div className="p-2 md:p-2.5 rounded-lg bg-blue-50 dark:bg-blue-900/20 text-blue-800 dark:text-blue-200 font-bold text-[10px] md:text-xs leading-tight">
                  {ar
                    ? 'الدفع بالبطاقة بانتظار تسوية البوابة في كيلاني — يُحتسب مدفوعاً بعد التسوية، مثل كل دفعات البطاقات في النظام.'
                    : 'Card payments await gateway settlement in Kelany — counted as paid after settlement, like every card payment in the system.'}
                </div>
              )}

              {method !== 'CREDIT' && tenders.length < 4 && (
                <button
                  onClick={addLine}
                  className="w-full py-2 rounded-xl border-2 border-dashed font-extrabold text-xs md:text-sm text-emerald-700 dark:text-emerald-300"
                >
                  {ar ? `＋ إضافة طريقة دفع أخرى (تقسيم المبلغ — نقدي + بطاقة…)` : '+ Add another payment method (split tender — cash + card…)'}
                </button>
              )}
              {tenders.length > 1 && (
                <div className="text-center font-extrabold text-xs md:text-sm">
                  {ar ? `المجموع المحصَّل: ${fmtMoney(collected, currency)} من ${fmtMoney(due, currency)}` : `Total collected: ${fmtMoney(collected, currency)} of ${fmtMoney(due, currency)}`}
                  {remainingAfter > 0 && <span className="text-red-600"> • {ar ? `متبقٍ ${fmtMoney(remainingAfter, currency)}` : `remaining ${fmtMoney(remainingAfter, currency)}`}</span>}
                </div>
              )}

              {/* Keypad — big buttons for fast thumbs */}
              <div className="grid grid-cols-3 gap-1 md:gap-2 max-w-xs mx-auto w-full">
                {['7', '8', '9', '4', '5', '6', '1', '2', '3'].map((k) => (
                  <button key={k} onClick={() => pressKey(k)} className="py-1.5 md:py-2 rounded-xl bg-slate-100 dark:bg-slate-800 font-extrabold text-base md:text-xl">{k}</button>
                ))}
                <button onClick={() => pressKey('.')} className="py-1.5 md:py-2 rounded-xl bg-slate-100 dark:bg-slate-800 font-extrabold text-base md:text-xl">.</button>
                <button onClick={() => pressKey('0')} className="py-1.5 md:py-2 rounded-xl bg-slate-100 dark:bg-slate-800 font-extrabold text-base md:text-xl">0</button>
                <button onClick={() => pressKey('back')} className="py-1.5 md:py-2 rounded-xl bg-slate-100 dark:bg-slate-800 font-extrabold text-base md:text-xl flex items-center justify-center">
                  <Delete className="w-5 h-5 md:w-6 md:h-6" />
                </button>
              </div>

              {/* Confirm / save — the confirm button says the change out
                  loud, so the cashier reads it while pressing it. */}
              {method === 'CREDIT' ? (
                <button
                  onClick={() => confirm(false)}
                  className="w-full py-3 md:py-3.5 rounded-xl bg-amber-500 text-slate-950 font-extrabold text-sm md:text-base"
                >
                  {ar ? 'تأجيل — يبقى على الحساب' : 'Defer — stays on the account'}
                </button>
              ) : (
                <>
                  <button
                    onClick={() => confirm(true)}
                    disabled={!canConfirm}
                    className="w-full py-3 rounded-xl bg-lime-400 hover:bg-lime-300 text-slate-950 font-black text-sm md:text-lg flex items-center justify-center gap-2 disabled:opacity-40"
                  >
                    <Printer className="w-5 h-5 md:w-6 md:h-6 shrink-0" />
                    <span className="md:hidden">
                      {change > 0
                        ? (ar ? `تأكيد وطباعة — الباقي ${fmtMoney(change, currency)}` : `Confirm & print — change ${fmtMoney(change, currency)}`)
                        : (ar ? `تأكيد وطباعة الفاتورة — ${fmtMoney(collected, currency)}` : `Confirm & print invoice — ${fmtMoney(collected, currency)}`)}
                    </span>
                    <span className="hidden md:inline">
                      {change > 0
                        ? (ar ? `تأكيد وطباعة الفاتورة — الباقي للعميل ${fmtMoney(change, currency)}` : `Confirm & print invoice — change ${fmtMoney(change, currency)}`)
                        : (ar ? `تأكيد وطباعة الفاتورة — ${fmtMoney(collected, currency)}` : `Confirm & print invoice — ${fmtMoney(collected, currency)}`)}
                    </span>
                  </button>
                  <button
                    onClick={() => confirm(false)}
                    disabled={!canConfirm}
                    className="w-full py-2.5 rounded-xl border-2 font-extrabold text-xs md:text-sm flex items-center justify-center gap-2 disabled:opacity-40"
                  >
                    <Save className="w-4 h-4 shrink-0" />
                    <span className="md:hidden">
                      {change > 0
                        ? (ar ? `حفظ بدون طباعة — الباقي ${fmtMoney(change, currency)}` : `Save without printing — change ${fmtMoney(change, currency)}`)
                        : (ar ? 'حفظ الفاتورة بدون طباعة' : 'Save invoice without printing')}
                    </span>
                    <span className="hidden md:inline">
                      {change > 0
                        ? (ar ? `حفظ بدون طباعة — الباقي للعميل ${fmtMoney(change, currency)}` : `Save without printing — change ${fmtMoney(change, currency)}`)
                        : (ar ? 'حفظ الفاتورة بدون طباعة' : 'Save invoice without printing')}
                    </span>
                  </button>
                  <div className="hidden md:block text-center text-[11px] text-slate-400 font-bold">
                    {ar ? 'Enter = تأكيد وطباعة' : 'Enter = Confirm & print'}
                  </div>
                </>
              )}
              <button onClick={onClose} className="hidden md:block w-full py-2 rounded-xl font-bold text-slate-500">
                {ar ? 'إلغاء' : 'Cancel'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
