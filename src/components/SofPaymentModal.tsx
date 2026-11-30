import React, { useEffect, useMemo, useState } from 'react';
import { X, Delete, Banknote, CreditCard, Wallet, Clock, Printer, Save } from 'lucide-react';
import { fmtMoney } from '../i18n';
import { containerLabel, containersForCurrency, type ContainerOption } from '../lib/containers';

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

export type SofPayMethod = 'CASH' | 'CARD' | 'WALLET' | 'CREDIT';

export interface SofPayResult {
  method: SofPayMethod;
  containerId: number | null;
  /** Amount actually collected (capped at the due). */
  amount: number;
  /** Cash handed back to the customer. */
  change: number;
  print: boolean;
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
  ar: boolean;
  /** Extra note under the summary (e.g. pending-approval notice). */
  note?: string;
  onClose: () => void;
  onConfirm: (r: SofPayResult) => void;
}

const METHOD_KINDS: Record<Exclude<SofPayMethod, 'CREDIT'>, string[]> = {
  CASH: ['CASH'],
  CARD: ['BANK'],
  WALLET: ['WALLET', 'INSTAPAY']
};

const QUICK_AMOUNTS = [50, 100, 200, 500, 1000];

export const SofPaymentModal: React.FC<SofPaymentModalProps> = ({
  title, subtitle, totalDue, currency, containers, defaultContainerId, ar, note, onClose, onConfirm
}) => {
  const [method, setMethod] = useState<SofPayMethod>('CASH');
  const [tendered, setTendered] = useState('');
  const [containerId, setContainerId] = useState('');

  const due = Math.max(0, Number(totalDue.toFixed(2)));
  const tenderedNum = Math.max(0, Number(tendered || 0));
  const collected = Math.min(tenderedNum, due);
  const change = Math.max(0, Number((tenderedNum - due).toFixed(2)));
  const remainingAfter = Math.max(0, Number((due - collected).toFixed(2)));

  const methodContainers = useMemo(() => {
    if (method === 'CREDIT') return [];
    const kinds = METHOD_KINDS[method];
    return containersForCurrency(containers, currency).filter((c) => kinds.includes(c.kind));
  }, [method, containers, currency]);

  // الحاوية الافتراضية: حاوية الصفحة إن كانت من نوع طريقة الدفع المختارة
  // (مثلاً خزينة البوفيه للنقدي)، وإلا الحاوية الوحيدة من النوع ده إن وُجدت.
  // لو فيه أكتر من حاوية، الكاشير يختار بنفسه.
  useEffect(() => {
    if (method === 'CREDIT') return;
    const def = defaultContainerId != null ? methodContainers.find((c) => c.id === defaultContainerId) : undefined;
    if (def) { setContainerId(String(def.id)); return; }
    if (methodContainers.length === 1) setContainerId(String(methodContainers[0].id));
    else setContainerId('');
  }, [method, methodContainers, defaultContainerId]);

  const pickMethod = (m: SofPayMethod) => {
    setMethod(m);
    setContainerId('');
  };

  const pressKey = (k: string) => {
    setTendered((prev) => {
      if (k === 'back') return prev.slice(0, -1);
      if (k === '.') return prev.includes('.') ? prev : (prev === '' ? '0.' : prev + '.');
      if (/^\d$/.test(k)) {
        const next = prev === '0' ? k : prev + k;
        const [, dec] = next.split('.');
        if (dec && dec.length > 2) return prev;
        return next;
      }
      return prev;
    });
  };

  const canConfirm =
    method === 'CREDIT' ? true : collected > 0 && containerId !== '' && methodContainers.length > 0;

  const confirm = (print: boolean) => {
    if (method === 'CREDIT') {
      onConfirm({ method: 'CREDIT', containerId: null, amount: 0, change: 0, print: false });
      return;
    }
    if (!canConfirm) return;
    onConfirm({ method, containerId: Number(containerId), amount: collected, change, print });
  };

  const methodBtn = (m: SofPayMethod, icon: React.ReactNode, labelAr: string, labelEn: string, activeCls: string) => (
    <button
      key={m}
      onClick={() => pickMethod(m)}
      className={`flex-1 py-2.5 rounded-xl border-2 font-extrabold flex flex-col items-center gap-1 text-xs ${
        method === m ? activeCls : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800'
      }`}
    >
      {icon}
      {ar ? labelAr : labelEn}
    </button>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3" onClick={onClose}>
      <div
        className="w-full max-w-xl bg-white dark:bg-slate-900 rounded-2xl shadow-2xl overflow-hidden max-h-[92vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
        dir={ar ? 'rtl' : 'ltr'}
      >
        {/* Green header, like Sof POS */}
        <div className="bg-emerald-700 text-white px-4 py-3 flex items-center justify-between">
          <div className="font-extrabold text-base flex items-center gap-2">
            <Printer className="w-5 h-5" />
            {title}
            <span className="text-xs font-normal opacity-80">(F10)</span>
          </div>
          <button onClick={onClose} className="w-8 h-8 rounded-full bg-white/20 hover:bg-white/30 flex items-center justify-center" aria-label="close">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-4 space-y-3 text-xs">
          {subtitle && <div className="text-slate-500 font-bold">{subtitle}</div>}

          {/* Amounts: due / tendered / change / remaining */}
          <div className="grid grid-cols-2 gap-2">
            <div className="p-3 rounded-xl bg-slate-100 dark:bg-slate-800">
              <div className="text-slate-500 font-bold">{ar ? 'الإجمالي المطلوب سداده' : 'Total due'}</div>
              <div className="text-xl font-extrabold">{fmtMoney(due, currency)}</div>
            </div>
            <div className="p-3 rounded-xl bg-blue-50 dark:bg-blue-900/20 border-2 border-blue-400">
              <div className="text-slate-500 font-bold">{ar ? 'المبلغ المدفوع من العميل' : 'Amount tendered'}</div>
              <input
                type="text"
                inputMode="decimal"
                value={tendered}
                onChange={(e) => {
                  const v = e.target.value.replace(/[^0-9.]/g, '');
                  const [, dec] = v.split('.');
                  if (dec && dec.length > 2) return;
                  setTendered(v);
                }}
                placeholder="0.00"
                className="w-full bg-transparent text-xl font-extrabold text-blue-700 dark:text-blue-300 outline-none"
              />
            </div>
            <div className={`p-3 rounded-xl ${change > 0 ? 'bg-amber-50 dark:bg-amber-900/20' : 'bg-slate-50 dark:bg-slate-800'}`}>
              <div className="text-slate-500 font-bold">{ar ? 'الباقي للعميل' : 'Change'}</div>
              <div className={`text-lg font-extrabold ${change > 0 ? 'text-amber-700 dark:text-amber-300' : ''}`}>{fmtMoney(change, currency)}</div>
            </div>
            <div className={`p-3 rounded-xl ${remainingAfter > 0 ? 'bg-red-50 dark:bg-red-900/20' : 'bg-emerald-50 dark:bg-emerald-900/20'}`}>
              <div className="text-slate-500 font-bold">{ar ? 'المتبقي على العميل' : 'Remaining due'}</div>
              <div className={`text-lg font-extrabold ${remainingAfter > 0 ? 'text-red-600' : 'text-emerald-600'}`}>
                {remainingAfter > 0 ? fmtMoney(remainingAfter, currency) : (ar ? 'مدفوع ✓' : 'Paid ✓')}
              </div>
            </div>
          </div>

          {/* Payment methods -> Kelany containers */}
          <div>
            <div className="font-extrabold mb-1.5">{ar ? 'طريقة الدفع:' : 'Payment method:'}</div>
            <div className="flex gap-2">
              {methodBtn('CASH', <Banknote className="w-5 h-5" />, 'نقدي', 'Cash', 'border-emerald-600 bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300')}
              {methodBtn('CARD', <CreditCard className="w-5 h-5" />, 'بطاقة', 'Card', 'border-blue-600 bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300')}
              {methodBtn('WALLET', <Wallet className="w-5 h-5" />, 'محفظة', 'Wallet', 'border-violet-600 bg-violet-50 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300')}
              {methodBtn('CREDIT', <Clock className="w-5 h-5" />, 'آجل (ذمم)', 'Credit', 'border-amber-600 bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300')}
            </div>
          </div>

          {method === 'CREDIT' ? (
            <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200 font-bold">
              {ar
                ? 'آجل — المبلغ يبقى على الحساب بدون تحصيل نقدي الآن، ويمكن دفعه لاحقاً من زر «ادفع».'
                : 'Credit — the amount stays on the account with no cash collected now, and can be paid later from the Pay button.'}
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
                onChange={(e) => setContainerId(e.target.value)}
                className="w-full px-2.5 py-2.5 rounded-xl border bg-white dark:bg-slate-800 font-bold"
              >
                <option value="">{ar ? 'اختر الحاوية' : 'Choose container'}</option>
                {methodContainers.length === 0 && (
                  <option value="" disabled>
                    {ar
                      ? `لا توجد حاوية ${method === 'CASH' ? 'نقدي' : method === 'CARD' ? 'بطاقات/بنك' : 'محفظة'} بعملة ${currency} — أنشئ حاوية من صفحة الخزينة أولاً`
                      : `No ${method === 'CASH' ? 'cash' : method === 'CARD' ? 'card/bank' : 'wallet'} container in ${currency} — create one from the Cash page first`}
                  </option>
                )}
                {methodContainers.map((c) => (
                  <option key={c.id} value={c.id}>{containerLabel(c, ar)}</option>
                ))}
              </select>
            </label>
          )}

          {method === 'CARD' && (
            <div className="p-2.5 rounded-lg bg-blue-50 dark:bg-blue-900/20 text-blue-800 dark:text-blue-200 font-bold">
              {ar
                ? 'الدفع بالبطاقة بانتظار تسوية البوابة في كيلاني — يُحتسب مدفوعاً بعد التسوية، مثل كل دفعات البطاقات في النظام.'
                : 'Card payments await gateway settlement in Kelany — counted as paid after settlement, like every card payment in the system.'}
            </div>
          )}

          {/* Quick amounts */}
          <div>
            <div className="flex flex-wrap gap-2">
              {QUICK_AMOUNTS.map((q) => (
                <button
                  key={q}
                  onClick={() => setTendered(String(Math.min(q, 100000000)))}
                  className="px-4 py-2 rounded-xl bg-sky-100 dark:bg-sky-900/30 text-sky-700 dark:text-sky-300 font-extrabold text-sm"
                >
                  {q}
                </button>
              ))}
              <button
                onClick={() => setTendered(String(due))}
                className="px-4 py-2 rounded-xl bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 font-extrabold text-sm"
              >
                {ar ? 'المبلغ كاملاً' : 'Full amount'}
              </button>
              <button
                onClick={() => setTendered('')}
                className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 font-extrabold text-sm"
              >
                {ar ? 'تصفير المدفوع' : 'Clear'}
              </button>
            </div>
          </div>

          {/* Keypad */}
          <div className="grid grid-cols-3 gap-2 max-w-xs mx-auto">
            {['7', '8', '9', '4', '5', '6', '1', '2', '3'].map((k) => (
              <button key={k} onClick={() => pressKey(k)} className="py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 font-extrabold text-lg">{k}</button>
            ))}
            <button onClick={() => pressKey('.')} className="py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 font-extrabold text-lg">.</button>
            <button onClick={() => pressKey('0')} className="py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 font-extrabold text-lg">0</button>
            <button onClick={() => pressKey('back')} className="py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 font-extrabold text-lg flex items-center justify-center">
              <Delete className="w-5 h-5" />
            </button>
          </div>

          {note && <p className="text-[11px] text-slate-500 font-bold">{note}</p>}

          {/* Confirm / save */}
          {method === 'CREDIT' ? (
            <button
              onClick={() => confirm(false)}
              className="w-full py-3.5 rounded-xl bg-amber-500 text-slate-950 font-extrabold text-base"
            >
              {ar ? 'تأجيل — يبقى على الحساب' : 'Defer — stays on the account'}
            </button>
          ) : (
            <>
              <button
                onClick={() => confirm(true)}
                disabled={!canConfirm}
                className="w-full py-3.5 rounded-xl bg-lime-400 hover:bg-lime-300 text-slate-950 font-extrabold text-base flex items-center justify-center gap-2 disabled:opacity-40"
              >
                <Printer className="w-5 h-5" />
                {ar ? `تأكيد وطباعة الفاتورة — ${fmtMoney(collected, currency)}` : `Confirm & print invoice — ${fmtMoney(collected, currency)}`}
              </button>
              <button
                onClick={() => confirm(false)}
                disabled={!canConfirm}
                className="w-full py-3 rounded-xl border-2 font-extrabold text-sm flex items-center justify-center gap-2 disabled:opacity-40"
              >
                <Save className="w-4 h-4" />
                {ar ? 'حفظ الفاتورة بدون طباعة' : 'Save invoice without printing'}
              </button>
            </>
          )}
          <button onClick={onClose} className="w-full py-2 rounded-xl font-bold text-slate-500">
            {ar ? 'إلغاء' : 'Cancel'}
          </button>
        </div>
      </div>
    </div>
  );
};
