import React, { useEffect, useState } from 'react';
import { Wallet, ArrowLeftRight, Scale } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';

export const CashPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const cur = property?.currency || 'EGP';
  const [boxes, setBoxes] = useState<Array<{ id: number; code: string; name_ar: string; name_en: string; box_type: string; current_balance: number; pending_amount: number }>>([]);
  const [txs, setTxs] = useState<Array<{ id: number; cash_box_name_ar: string; tx_type: string; signed_amount: number; balance_after: number; description: string; created_at: string }>>([]);
  const [recs, setRecs] = useState<Array<{ id: number; cash_box_name_ar: string; reconcile_date: string; reconcile_type: string; system_balance: number; actual_balance: number; variance: number }>>([]);

  const [fromBox, setFromBox] = useState<number>(2);
  const [toBox, setToBox] = useState<number>(1);
  const [trAmt, setTrAmt] = useState('');
  const [trNotes, setTrNotes] = useState('');

  const [recBox, setRecBox] = useState<number>(1);
  const [recType, setRecType] = useState('CASH_COUNT');
  const [recActual, setRecActual] = useState('');
  const [recRef, setRecRef] = useState('');
  const [msg, setMsg] = useState('');

  const load = async () => {
    const res = await apiFetch<{ boxes: typeof boxes; transactions: typeof txs; reconciliations: typeof recs }>('/api/cash/boxes');
    setBoxes(res.boxes);
    setTxs(res.transactions);
    setRecs(res.reconciliations);
    if (res.boxes[0]) setRecBox(res.boxes[0].id);
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const doTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    try {
      await apiFetch('/api/cash/transfer', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ fromBoxId: fromBox, toBoxId: toBox, amount: Number(trAmt), notes: trNotes })
      });
      setTrAmt('');
      setTrNotes('');
      setMsg(lang === 'ar' ? 'تم التحويل بين الخزائن وترحيل القيد بنجاح' : 'Transfer posted');
      load();
    } catch (err) {
      setMsg((err as Error).message);
    }
  };

  const doReconcile = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    try {
      await apiFetch('/api/cash/reconcile', {
        method: 'POST',
        body: JSON.stringify({ cashBoxId: recBox, reconcileType: recType, actualBalance: Number(recActual), statementRef: recRef })
      });
      setRecActual('');
      setRecRef('');
      setMsg(lang === 'ar' ? 'تم تسجيل مطابقة/جرد الخزنة' : 'Reconciliation saved');
      load();
    } catch (err) {
      setMsg((err as Error).message);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Wallet className="w-5 h-5 text-amber-500" />
        <h2 className="text-lg font-extrabold">{lang === 'ar' ? 'الخزائن والبنوك والمطابقة' : 'Cash Boxes, Banks & Reconciliation'}</h2>
      </div>
      {msg && <div className="p-2.5 rounded-lg bg-amber-50 text-amber-900 text-xs font-semibold">{msg}</div>}

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        {boxes.map((cb) => (
          <div key={cb.id} className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 text-xs space-y-1">
            <div className="font-mono text-[11px] text-slate-500">{cb.code} • {cb.box_type}</div>
            <div className="font-bold text-sm">{lang === 'ar' ? cb.name_ar : cb.name_en}</div>
            <div className="text-base font-extrabold text-emerald-600">{fmtMoney(cb.current_balance, cur)}</div>
            <div className="text-[11px] text-amber-600">
              {lang === 'ar' ? 'مبالغ معلقة غير معتمدة:' : 'Pending (Excluded):'} {fmtMoney(cb.pending_amount, cur)}
            </div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <form onSubmit={doTransfer} className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2.5 text-xs">
          <div className="font-bold flex items-center gap-1.5"><ArrowLeftRight className="w-4 h-4 text-amber-500" /> {lang === 'ar' ? 'تحويل بين الخزائن والبنوك' : 'Cash / Bank Transfer'}</div>
          <div className="grid grid-cols-3 gap-2">
            <select value={fromBox} onChange={(e) => setFromBox(Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
              {boxes.map((b) => <option key={b.id} value={b.id}>{lang === 'ar' ? 'من:' : 'From:'} {b.name_ar}</option>)}
            </select>
            <select value={toBox} onChange={(e) => setToBox(Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
              {boxes.map((b) => <option key={b.id} value={b.id}>{lang === 'ar' ? 'إلى:' : 'To:'} {b.name_ar}</option>)}
            </select>
            <input type="number" step="0.01" value={trAmt} onChange={(e) => setTrAmt(e.target.value)} placeholder={lang === 'ar' ? 'المبلغ' : 'Amount'} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" required />
          </div>
          <input type="text" value={trNotes} onChange={(e) => setTrNotes(e.target.value)} placeholder={lang === 'ar' ? 'ملاحظات التحويل...' : 'Notes...'} className="w-full px-2.5 py-1.5 rounded border bg-white dark:bg-slate-800" />
          <button className="px-4 py-1.5 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold">{lang === 'ar' ? 'تنفيذ التحويل' : 'Transfer'}</button>
        </form>

        <form onSubmit={doReconcile} className="bg-white dark:bg-slate-900 rounded-xl border p-4 space-y-2.5 text-xs">
          <div className="font-bold flex items-center gap-1.5"><Scale className="w-4 h-4 text-amber-500" /> {lang === 'ar' ? 'جرد الخزنة والمطابقة البنكية' : 'Cash Count & Bank Reconciliation'}</div>
          <div className="grid grid-cols-3 gap-2">
            <select value={recBox} onChange={(e) => setRecBox(Number(e.target.value))} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
              {boxes.map((b) => <option key={b.id} value={b.id}>{b.name_ar}</option>)}
            </select>
            <select value={recType} onChange={(e) => setRecType(e.target.value)} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800">
              <option value="CASH_COUNT">CASH_COUNT</option>
              <option value="BANK_STATEMENT">BANK_STATEMENT</option>
            </select>
            <input type="number" step="0.01" value={recActual} onChange={(e) => setRecActual(e.target.value)} placeholder={lang === 'ar' ? 'الرصيد الفعلي' : 'Actual Balance'} className="px-2 py-1.5 rounded border bg-white dark:bg-slate-800" required />
          </div>
          <input type="text" value={recRef} onChange={(e) => setRecRef(e.target.value)} placeholder={lang === 'ar' ? 'مرجع كشف البنك / الجرد' : 'Statement Reference'} className="w-full px-2.5 py-1.5 rounded border bg-white dark:bg-slate-800" />
          <button className="px-4 py-1.5 rounded bg-emerald-600 text-white font-bold">{lang === 'ar' ? 'تسجيل المطابقة' : 'Record Reconciliation'}</button>
        </form>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <div className="p-3 border-b font-bold text-xs">{lang === 'ar' ? 'حركات الخزائن والبنوك المعتمدة' : 'Approved Cash Transactions'}</div>
          <table className="w-full text-xs">
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {txs.map((t) => (
                <tr key={t.id}>
                  <td className="p-2 font-semibold">{t.cash_box_name_ar}</td>
                  <td className="p-2">{t.tx_type} — {t.description}</td>
                  <td className={`p-2 text-end font-mono font-bold ${t.signed_amount >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>{fmtMoney(t.signed_amount, cur)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <div className="p-3 border-b font-bold text-xs">{lang === 'ar' ? 'سجل الجرد والمطابقات' : 'Reconciliation History'}</div>
          <table className="w-full text-xs">
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {recs.map((r) => (
                <tr key={r.id}>
                  <td className="p-2 font-semibold">{r.cash_box_name_ar} ({r.reconcile_date})</td>
                  <td className="p-2">{r.reconcile_type}</td>
                  <td className={`p-2 text-end font-bold ${r.variance !== 0 ? 'text-rose-600' : 'text-emerald-600'}`}>Var: {fmtMoney(r.variance, cur)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
