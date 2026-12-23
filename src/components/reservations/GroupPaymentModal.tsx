import React, { useState } from 'react';
import { X, CreditCard, CheckCircle2, AlertTriangle } from 'lucide-react';
import type { Lang } from '../../types';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import type { ContainerOption } from '../../lib/containers';
import { needsProof } from '../payments/MethodButtons';
import { ProofCapture } from '../payments/ProofCapture';
import { errMessage } from '../../lib/errors';

export interface GroupPaymentAllocation {
  bookingNumber: string;
  paymentNumber: string;
  amountBase: number;
  amountBookingCurrency: number;
  bookingCurrency: string;
}

interface GroupPaymentModalProps {
  lang: Lang;
  /** Base currency — the group folio is base-denominated. */
  currency: string;
  groupId: number;
  groupCode: string;
  groupName: string;
  /** Group balance due in the base currency. */
  due: number;
  containers: ContainerOption[];
  onClose: () => void;
  onPaid: () => void;
}

/**
 * Group payment (settle the master): ONE payment that the server splits
 * across the group's bookings, oldest arrival first. Each split is a
 * normal per-booking payment (same approval flow, same container rule,
 * same frozen FX), so the receptionist makes one action and the money
 * trail stays per-booking. The amount is in the BASE currency; a booking
 * in another currency is converted at the STORED rate, never 1:1, and
 * skipped (reported) when no rate exists. Overpaying the group due is
 * refused by the server, naming the due.
 */
export const GroupPaymentModal: React.FC<GroupPaymentModalProps> = ({
  lang, currency, groupId, groupCode, groupName, due, containers, onClose, onPaid
}) => {
  const ar = lang === 'ar';
  const [amount, setAmount] = useState(String(Math.round(due * 100) / 100));
  const [method, setMethod] = useState('CASH');
  // Group pay is base-denominated: only base-currency containers can
  // take it (the server asserts the same rule per split).
  const baseContainers = containers.filter(c => (c.currency || '').toUpperCase() === currency.toUpperCase());
  const [containerId, setContainerId] = useState<number | ''>(baseContainers[0]?.id ?? '');
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');
  const [proofPhotoPath, setProofPhotoPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  // D6: there is no INSTAPAY payment_method — the InstaPay button
  // records method WALLET and pre-selects the InstaPay container.
  const serverMethod = method === 'INSTAPAY' ? 'WALLET' : method;
  const need = needsProof(serverMethod, baseContainers.find((c) => c.id === containerId)?.kind ?? null);

  /** Pick an app button: set the method and pre-select the first
   *  container of that app's kind. */
  const pickMethod = (m: string) => {
    setMethod(m);
    const kindForButton: Record<string, string> = { CASH: 'CASH', CARD: 'BANK', BANK_TRANSFER: 'BANK', WALLET: 'WALLET', INSTAPAY: 'INSTAPAY' };
    const kind = kindForButton[m];
    if (kind) {
      const first = baseContainers.find((c) => c.kind === kind);
      if (first) setContainerId(first.id);
    }
  };
  const [result, setResult] = useState<{
    paymentNumber: string;
    totalBase: number;
    allocations: GroupPaymentAllocation[];
    skipped: Array<{ bookingNumber: string; currency: string; reason: string }>;
    dueAfter: number;
    pendingAfter: number;
  } | null>(null);

  const submit = async () => {
    setErr('');
    const amt = Number(amount);
    if (!(amt > 0)) { setErr(ar ? 'أدخل مبلغاً أكبر من صفر' : 'Enter an amount greater than zero'); return; }
    if (!containerId) { setErr(ar ? 'اختر الحاوية التي سيُودع فيها المبلغ' : 'Pick the container the money goes into'); return; }
    // D6: the server refuses electronic payments without reference +
    // proof photo — block here with the same Arabic message.
    if (need.reference && !reference.trim()) { setErr(ar ? 'رقم المرجع إجباري للمدفوعات الإلكترونية — بدونه يرفض الخادم الدفعة' : 'Reference is mandatory for electronic payments'); return; }
    if (need.photo && !proofPhotoPath) { setErr(ar ? 'صورة إثبات التحويل إجبارية — الصق لقطة واتساب (Ctrl+V) في خانة الصورة' : 'Transfer proof photo is mandatory — paste the WhatsApp screenshot (Ctrl+V)'); return; }
    setBusy(true);
    try {
      const r = await apiFetch<{
        paymentNumber: string; totalBase: number; allocations: GroupPaymentAllocation[];
        skipped: Array<{ bookingNumber: string; currency: string; reason: string }>;
        dueAfter: number; pendingAfter: number;
      }>(`/api/reservations/groups/${groupId}/pay`, {
        method: 'POST',
        body: JSON.stringify({ amountBase: amt, containerId, paymentMethod: serverMethod, gatewayReference: reference, proofPhotoPath: proofPhotoPath || undefined, notes })
      });
      setResult(r);
      onPaid();
    } catch (e: unknown) {
      setErr(errMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-md p-5 space-y-4 shadow-xl text-xs max-h-[92dvh] overflow-y-auto">
        <div className="flex items-center justify-between">
          <h3 className="font-bold text-sm">
            {ar ? `دفعة جماعية — ${groupName}` : `Group Payment — ${groupName}`}
            <span className="block text-[11px] font-mono font-normal text-slate-500 mt-0.5">{groupCode}</span>
          </h3>
          <button onClick={onClose} className="p-1 rounded hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-4 h-4" /></button>
        </div>

        {result ? (
          <div className="space-y-3">
            <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-900/30 border border-emerald-200 dark:border-emerald-800 flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
              <div>
                <div className="font-bold text-emerald-700 dark:text-emerald-300">
                  {ar ? `تم تسجيل الدفعة ${result.paymentNumber} بقيمة ${fmtMoney(result.totalBase, currency)} — بانتظار اعتماد المدير` : `Payment ${result.paymentNumber} recorded for ${fmtMoney(result.totalBase, currency)} — pending manager approval`}
                </div>
                <div className="text-emerald-700 dark:text-emerald-300 mt-1">
                  {ar ? `المتبقي بعد الاعتماد: ${fmtMoney(result.dueAfter, currency)} (بانتظار موافقة: ${fmtMoney(result.pendingAfter, currency)})` : `Due after approval: ${fmtMoney(result.dueAfter, currency)} (pending approval: ${fmtMoney(result.pendingAfter, currency)})`}
                </div>
              </div>
            </div>
            <div className="space-y-1.5">
              <div className="font-bold text-slate-700 dark:text-slate-200">{ar ? 'توزيع الدفعة على الحجوزات' : 'How the payment was split'}</div>
              {result.allocations.map(a => (
                <div key={a.paymentNumber} className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 dark:bg-slate-800/60 px-2.5 py-2">
                  <span className="font-mono font-bold">{a.bookingNumber}</span>
                  <span className="text-slate-500">{a.paymentNumber}</span>
                  <span className="font-bold">{fmtMoney(a.amountBookingCurrency, a.bookingCurrency)}{a.bookingCurrency !== currency ? ` (${fmtMoney(a.amountBase, currency)})` : ''}</span>
                </div>
              ))}
              {result.skipped.length > 0 && (
                <div className="p-2.5 rounded-lg bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300 font-semibold">
                  {ar ? 'لم تُوزَّع على: ' : 'Not allocated to: '}
                  {result.skipped.map(s => `${s.bookingNumber} (${s.currency} — ${ar ? 'لا يوجد سعر صرف' : 'no FX rate'})`).join('، ')}
                </div>
              )}
            </div>
            <div className="flex justify-end">
              <button onClick={onClose} className="btn-primary text-xs">{ar ? 'تم' : 'Done'}</button>
            </div>
          </div>
        ) : (
          <>
            <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700">
              <div className="text-slate-500">{ar ? 'رصيد المجموعة المستحق' : 'Group balance due'}</div>
              <div className="text-xl font-black text-rose-600 dark:text-rose-400 mt-0.5">{fmtMoney(due, currency)}</div>
              <div className="text-[11px] text-slate-500 mt-1">
                {ar ? 'دفعة واحدة تُوزَّع على حجوزات المجموعة حسب تاريخ الوصول — كل حجز يستلم دفعة مستقلة بانتظار الاعتماد.' : 'One payment split across the group bookings by arrival date — each booking gets its own payment, pending approval.'}
              </div>
            </div>

            {err && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 font-semibold flex items-start gap-1.5"><AlertTriangle className="w-4 h-4 shrink-0" />{err}</div>}

            <div>
              <label className="label">{ar ? `المبلغ (${currency})` : `Amount (${currency})`}</label>
              <input type="number" min={0} step="0.01" value={amount} onChange={e => setAmount(e.target.value)} className="input font-bold" />
              <button onClick={() => setAmount(String(Math.round(due * 100) / 100))} className="text-[11px] font-bold text-blue-600 hover:underline mt-1 cursor-pointer">
                {ar ? 'دفع كامل المتبقي' : 'Pay the full due'}
              </button>
            </div>

            <div>
              <label className="label">{ar ? 'طريقة الدفع' : 'Payment method'}</label>
              <div className="flex flex-wrap gap-1.5">
                {['CASH', 'CARD', 'BANK_TRANSFER', 'WALLET', 'INSTAPAY'].map(m => (
                  <button key={m} onClick={() => pickMethod(m)}
                    className={`px-3 py-1.5 rounded-lg border text-xs font-bold cursor-pointer ${method === m ? 'bg-[#0d2a45] text-white border-[#0d2a45]' : 'border-slate-200 dark:border-slate-700 hover:border-blue-300'}`}>
                    {m === 'CASH' ? (ar ? 'نقدي' : 'Cash') : m === 'CARD' ? (ar ? 'بطاقة' : 'Card') : m === 'BANK_TRANSFER' ? (ar ? 'تحويل بنكي' : 'Bank') : m === 'WALLET' ? (ar ? 'محفظة' : 'Wallet') : 'InstaPay'}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="label">{ar ? 'الحاوية (بالعملة الأساسية فقط)' : 'Container (base currency only)'}</label>
              {baseContainers.length === 0 ? (
                <div className="p-2.5 rounded-lg bg-amber-50 text-amber-700 font-semibold">{ar ? 'لا توجد حاوية بالعملة الأساسية — أنشئ حاوية أولاً من صفحة النقدية' : 'No base-currency container — create one from the Cash page first'}</div>
              ) : (
                <select value={containerId} onChange={e => setContainerId(Number(e.target.value))} className="input">
                  {baseContainers.map(c => (
                    <option key={c.id} value={c.id}>{ar ? c.name_ar : c.name_en} ({c.currency}) — {fmtMoney(c.balance, c.currency)}</option>
                  ))}
                </select>
              )}
            </div>

            <div>
              <label className="label">{ar ? 'مرجع التحويل' : 'Transfer reference'}{need.reference ? ' *' : ''}</label>
              <input type="text" value={reference} onChange={e => setReference(e.target.value)} className="input" placeholder={ar ? 'رقم العملية / الإيصال' : 'Transaction / receipt number'} />
              {need.reference && !reference.trim() && (
                <div className="text-[11px] text-rose-600 mt-1 font-semibold">{ar ? 'المرجع إجباري لهذه الطريقة — بدونه يرفض الخادم الدفعة' : 'Reference is mandatory for this method'}</div>
              )}
            </div>
            {method === 'CASH' && (
              <div className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                {ar ? 'النقدي لا يحتاج صورة — العدّ هو الإثبات.' : 'Cash needs no photo — the count is the proof.'}
              </div>
            )}
            {need.photo && (
              <ProofCapture ar={ar} value={proofPhotoPath} onChange={setProofPhotoPath} />
            )}
            <div>
              <label className="label">{ar ? 'ملاحظات (اختياري)' : 'Notes (optional)'}</label>
              <input type="text" value={notes} onChange={e => setNotes(e.target.value)} className="input" />
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button onClick={onClose} className="btn-secondary text-xs">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button onClick={submit} disabled={busy || baseContainers.length === 0} className="btn-primary text-xs flex items-center gap-1.5">
                <CreditCard className="w-4 h-4" /> {busy ? '…' : (ar ? 'تسجيل الدفعة الجماعية' : 'Record Group Payment')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};
