import React, { useEffect, useMemo, useState } from 'react';
import { Wallet, ArrowLeftRight, Scale, X, Plus, Eye, Download, Printer, Landmark, Banknote, CreditCard } from 'lucide-react';
import type { HotelProperty, Lang } from '../types';
import { apiFetch } from '../lib/api';
import { fmtMoney } from '../i18n';
import { downloadCsv } from '../lib/csv';

type CashBox = {
  id: number;
  code: string;
  name_ar: string;
  name_en: string;
  box_type: 'CASH' | 'BANK' | 'POS_SETTLEMENT';
  currency: string;
  account_id: number;
  account_code: string;
  account_name_ar: string;
  opening_balance: number;
  current_balance: number;
  pending_amount: number;
  is_active: number;
};

type CashTx = {
  id: number;
  cash_box_id: number;
  cash_box_name_ar: string;
  tx_type: string;
  amount: number;
  signed_amount: number;
  balance_after: number;
  payment_method: string;
  reference_type: string;
  reference_id: string;
  description: string;
  journal_entry_id: number | null;
  user_name: string;
  created_at: string;
};

type Reconciliation = {
  id: number;
  cash_box_id: number;
  cash_box_name_ar: string;
  reconcile_date: string;
  reconcile_type: string;
  system_balance: number;
  actual_balance: number;
  variance: number;
  statement_ref: string;
  notes: string;
  status: string;
  performed_by_name: string;
  created_at: string;
};

const inputCls = 'w-full px-2.5 py-1.5 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800';
const labelCls = 'block font-bold mb-1 text-slate-600 dark:text-slate-300';

function ModalShell({ title, onClose, children, wide }: { title: string; onClose: () => void; children: React.ReactNode; wide?: boolean }) {
  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className={`bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full ${wide ? 'max-w-2xl' : 'max-w-lg'} max-h-[90vh] flex flex-col shadow-2xl`}>
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <h3 className="font-extrabold text-base text-slate-900 dark:text-white">{title}</h3>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-5 h-5" /></button>
        </div>
        <div className="p-5 overflow-y-auto space-y-3 text-xs flex-1">{children}</div>
      </div>
    </div>
  );
}

export const CashPage: React.FC<{ lang: Lang; property: HotelProperty | null; refreshSignal: number }> = ({
  lang,
  property,
  refreshSignal
}) => {
  const ar = lang === 'ar';
  const cur = property?.currency || 'EGP';
  const [boxes, setBoxes] = useState<CashBox[]>([]);
  const [txs, setTxs] = useState<CashTx[]>([]);
  const [recs, setRecs] = useState<Reconciliation[]>([]);
  const [msg, setMsg] = useState('');
  const [msgKind, setMsgKind] = useState<'ok' | 'err'>('ok');

  const [txBoxFilter, setTxBoxFilter] = useState('');
  const [txTypeFilter, setTxTypeFilter] = useState('');

  // Popups
  const [boxDetail, setBoxDetail] = useState<CashBox | null>(null);
  const [transferModal, setTransferModal] = useState<{ fromBox: string; toBox: string; amount: string; notes: string } | null>(null);
  const [recModal, setRecModal] = useState<{ boxId: string; type: string; actual: string; ref: string; notes: string } | null>(null);
  const [recDetail, setRecDetail] = useState<Reconciliation | null>(null);

  const flash = (text: string, kind: 'ok' | 'err' = 'ok') => {
    setMsg(text);
    setMsgKind(kind);
  };

  const load = async () => {
    const res = await apiFetch<{ boxes: CashBox[]; transactions: CashTx[]; reconciliations: Reconciliation[] }>('/api/cash/boxes');
    setBoxes(res.boxes);
    setTxs(res.transactions);
    setRecs(res.reconciliations);
  };

  useEffect(() => {
    load();
  }, [refreshSignal]);

  const cashBoxes = useMemo(() => boxes.filter((b) => b.box_type === 'CASH'), [boxes]);
  const bankBoxes = useMemo(() => boxes.filter((b) => b.box_type === 'BANK'), [boxes]);
  const posBoxes = useMemo(() => boxes.filter((b) => b.box_type === 'POS_SETTLEMENT'), [boxes]);
  const sum = (list: CashBox[]) => list.reduce((s, b) => s + b.current_balance, 0);
  const totalPending = useMemo(() => boxes.reduce((s, b) => s + b.pending_amount, 0), [boxes]);

  const filteredTxs = useMemo(
    () => txs.filter((t) => (!txBoxFilter || t.cash_box_id === Number(txBoxFilter)) && (!txTypeFilter || t.tx_type === txTypeFilter)),
    [txs, txBoxFilter, txTypeFilter]
  );

  const txTypes = useMemo(() => [...new Set(txs.map((t) => t.tx_type))].sort(), [txs]);

  const boxTxs = (boxId: number) => txs.filter((t) => t.cash_box_id === boxId).slice(0, 20);

  const doTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transferModal) return;
    const amt = Number(transferModal.amount);
    const from = boxes.find((b) => b.id === Number(transferModal.fromBox));
    if (!from || amt <= 0) return;
    if (amt > from.current_balance) {
      flash(ar ? `المبلغ أكبر من رصيد ${from.name_ar} (${fmtMoney(from.current_balance, cur)})` : 'Amount exceeds source balance', 'err');
      return;
    }
    try {
      const out = await apiFetch<{ fromBalance: number; toBalance: number; journalEntryId: number }>('/api/cash/transfer', {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ fromBoxId: Number(transferModal.fromBox), toBoxId: Number(transferModal.toBox), amount: amt, notes: transferModal.notes })
      });
      flash(ar ? `تم التحويل وترحيل القيد رقم ${out.journalEntryId} بنجاح` : `Transfer posted (journal ${out.journalEntryId})`);
      setTransferModal(null);
      load();
    } catch (err) {
      flash((err as Error).message, 'err');
    }
  };

  const recBox = recModal ? boxes.find((b) => b.id === Number(recModal.boxId)) : undefined;
  const recVariance = recModal && recBox ? Math.round((Number(recModal.actual || 0) - recBox.current_balance) * 100) / 100 : 0;

  const doReconcile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!recModal) return;
    try {
      const out = await apiFetch<{ id: number; systemBalance: number; actualBalance: number; variance: number }>('/api/cash/reconcile', {
        method: 'POST',
        body: JSON.stringify({
          cashBoxId: Number(recModal.boxId),
          reconcileType: recModal.type,
          actualBalance: Number(recModal.actual),
          statementRef: recModal.ref,
          notes: recModal.notes
        })
      });
      flash(
        out.variance === 0
          ? (ar ? 'تم تسجيل المطابقة — الرصيد مطابق تمامًا ✓' : 'Reconciliation saved — balances match ✓')
          : (ar ? `تم تسجيل المطابقة — فرق ${fmtMoney(out.variance, cur)} (${out.variance > 0 ? 'زيادة' : 'عجز'})` : `Reconciliation saved — variance ${fmtMoney(out.variance, cur)}`),
        out.variance === 0 ? 'ok' : 'err'
      );
      setRecModal(null);
      load();
    } catch (err) {
      flash((err as Error).message, 'err');
    }
  };

  const exportTxsCsv = () => {
    downloadCsv('cash-transactions.csv', ['Date', 'Box', 'Type', 'Description', 'Amount', 'Balance After'],
      filteredTxs.map((t) => [t.created_at, t.cash_box_name_ar, t.tx_type, t.description, t.signed_amount, t.balance_after]));
  };

  const exportRecsCsv = () => {
    downloadCsv('reconciliations.csv', ['Date', 'Box', 'Type', 'System Balance', 'Actual Balance', 'Variance', 'Reference', 'Performed By'],
      recs.map((r) => [r.reconcile_date, r.cash_box_name_ar, r.reconcile_type, r.system_balance, r.actual_balance, r.variance, r.statement_ref, r.performed_by_name]));
  };

  const boxCard = (cb: CashBox) => (
    <button
      key={cb.id}
      onClick={() => setBoxDetail(cb)}
      className="text-start bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-3.5 text-xs space-y-1 hover:border-amber-400 w-full"
    >
      <div className="flex justify-between items-center">
        <span className="font-mono text-[11px] text-slate-500">{cb.code} • {cb.box_type}</span>
        <Eye className="w-3.5 h-3.5 text-slate-400" />
      </div>
      <div className="font-bold text-sm">{ar ? cb.name_ar : cb.name_en}</div>
      <div className="text-base font-extrabold text-emerald-600">{fmtMoney(cb.current_balance, cb.currency)}</div>
      <div className="text-[11px] text-slate-500">{ar ? 'الحساب المحاسبي: ' : 'GL account: '}{cb.account_code} — {cb.account_name_ar}</div>
      <div className="text-[11px] text-amber-600">
        {ar ? 'مبالغ معلقة غير معتمدة:' : 'Pending (Excluded):'} {fmtMoney(cb.pending_amount, cur)}
      </div>
    </button>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Wallet className="w-5 h-5 text-amber-500" />
          <h2 className="text-lg font-extrabold">{ar ? 'الخزائن والبنوك والمطابقة' : 'Cash Boxes, Banks & Reconciliation'}</h2>
        </div>
        <div className="flex gap-2 text-xs">
          <button
            onClick={() => setTransferModal({ fromBox: boxes[0] ? String(boxes[0].id) : '', toBox: boxes[1] ? String(boxes[1].id) : '', amount: '', notes: '' })}
            className="px-3 py-1.5 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center gap-1"
          >
            <ArrowLeftRight className="w-3.5 h-3.5" /> {ar ? 'تحويل بين الخزائن' : 'Transfer'}
          </button>
          <button
            onClick={() => setRecModal({ boxId: boxes[0] ? String(boxes[0].id) : '', type: 'CASH_COUNT', actual: '', ref: '', notes: '' })}
            className="px-3 py-1.5 rounded bg-emerald-600 text-white font-bold flex items-center gap-1"
          >
            <Scale className="w-3.5 h-3.5" /> {ar ? 'جرد / مطابقة' : 'Count / Reconcile'}
          </button>
        </div>
      </div>

      {msg && (
        <div className={`p-2.5 rounded-lg text-xs font-semibold ${msgKind === 'ok' ? 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200' : 'bg-rose-50 text-rose-900 dark:bg-rose-950 dark:text-rose-200'}`}>{msg}</div>
      )}

      {/* Summary strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-3.5">
          <div className="flex items-center gap-1.5 text-slate-500 font-bold"><Banknote className="w-4 h-4 text-emerald-500" /> {ar ? 'إجمالي النقدية' : 'Total Cash'}</div>
          <div className="text-lg font-extrabold mt-1">{fmtMoney(sum(cashBoxes), cur)}</div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-3.5">
          <div className="flex items-center gap-1.5 text-slate-500 font-bold"><Landmark className="w-4 h-4 text-sky-500" /> {ar ? 'إجمالي البنوك' : 'Total Banks'}</div>
          <div className="text-lg font-extrabold mt-1">{fmtMoney(sum(bankBoxes), cur)}</div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-3.5">
          <div className="flex items-center gap-1.5 text-slate-500 font-bold"><CreditCard className="w-4 h-4 text-violet-500" /> {ar ? 'تسوية البطاقات' : 'Card Clearing'}</div>
          <div className="text-lg font-extrabold mt-1">{fmtMoney(sum(posBoxes), cur)}</div>
        </div>
        <div className="bg-white dark:bg-slate-900 rounded-xl border p-3.5">
          <div className="flex items-center gap-1.5 text-slate-500 font-bold"><Wallet className="w-4 h-4 text-amber-500" /> {ar ? 'الإجمالي العام (معتمد)' : 'Grand Total (approved)'}</div>
          <div className="text-lg font-extrabold mt-1">{fmtMoney(sum(boxes), cur)}</div>
          <div className="text-[11px] text-amber-600 mt-0.5">{ar ? 'معلق غير معتمد:' : 'Pending:'} {fmtMoney(totalPending, cur)}</div>
        </div>
      </div>

      {/* Cash boxes */}
      <div>
        <h3 className="font-extrabold text-sm mb-2 flex items-center gap-1.5"><Banknote className="w-4 h-4 text-emerald-500" /> {ar ? 'الخزائن النقدية' : 'Cash Boxes'}</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">{cashBoxes.map(boxCard)}</div>
      </div>
      <div>
        <h3 className="font-extrabold text-sm mb-2 flex items-center gap-1.5"><Landmark className="w-4 h-4 text-sky-500" /> {ar ? 'الحسابات البنكية' : 'Bank Accounts'}</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">{bankBoxes.map(boxCard)}</div>
      </div>
      {posBoxes.length > 0 && (
        <div>
          <h3 className="font-extrabold text-sm mb-2 flex items-center gap-1.5"><CreditCard className="w-4 h-4 text-violet-500" /> {ar ? 'حسابات التسوية' : 'Settlement Accounts'}</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">{posBoxes.map(boxCard)}</div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Transactions */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <div className="p-3 border-b flex flex-wrap items-center gap-2">
            <span className="font-bold text-xs">{ar ? 'حركات الخزائن والبنوك المعتمدة' : 'Approved Cash Transactions'}</span>
            <select value={txBoxFilter} onChange={(e) => setTxBoxFilter(e.target.value)} className="px-2 py-1 rounded border bg-white dark:bg-slate-800 text-xs">
              <option value="">{ar ? 'كل الخزائن' : 'All boxes'}</option>
              {boxes.map((b) => <option key={b.id} value={b.id}>{b.name_ar}</option>)}
            </select>
            <select value={txTypeFilter} onChange={(e) => setTxTypeFilter(e.target.value)} className="px-2 py-1 rounded border bg-white dark:bg-slate-800 text-xs">
              <option value="">{ar ? 'كل الأنواع' : 'All types'}</option>
              {txTypes.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            <button onClick={exportTxsCsv} className="ms-auto px-2.5 py-1 rounded border text-xs font-bold flex items-center gap-1"><Download className="w-3 h-3" /> CSV</button>
          </div>
          <table className="w-full text-xs">
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {filteredTxs.slice(0, 50).map((t) => (
                <tr key={t.id}>
                  <td className="p-2 font-semibold">{t.cash_box_name_ar}</td>
                  <td className="p-2">{t.tx_type} — {t.description}<div className="text-[10px] text-slate-400">{t.created_at}{t.user_name ? ` • ${t.user_name}` : ''}</div></td>
                  <td className={`p-2 text-end font-mono font-bold ${t.signed_amount >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>{fmtMoney(t.signed_amount, cur)}</td>
                </tr>
              ))}
              {filteredTxs.length === 0 && (
                <tr><td className="p-4 text-center text-slate-500" colSpan={3}>{ar ? 'لا توجد حركات مطابقة' : 'No matching transactions'}</td></tr>
              )}
            </tbody>
          </table>
        </div>

        {/* Reconciliation history */}
        <div className="bg-white dark:bg-slate-900 rounded-xl border overflow-x-auto">
          <div className="p-3 border-b flex flex-wrap items-center gap-2">
            <span className="font-bold text-xs">{ar ? 'سجل الجرد والمطابقات' : 'Reconciliation History'}</span>
            <button onClick={exportRecsCsv} className="ms-auto px-2.5 py-1 rounded border text-xs font-bold flex items-center gap-1"><Download className="w-3 h-3" /> CSV</button>
            <button onClick={() => window.print()} className="px-2.5 py-1 rounded border text-xs font-bold flex items-center gap-1"><Printer className="w-3 h-3" /> {ar ? 'طباعة' : 'Print'}</button>
          </div>
          <table className="w-full text-xs">
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {recs.map((r) => (
                <tr key={r.id} onClick={() => setRecDetail(r)} className="cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50">
                  <td className="p-2 font-semibold">{r.cash_box_name_ar} <span className="text-slate-400 font-normal">({r.reconcile_date})</span><div className="text-[10px] text-slate-400">{r.reconcile_type === 'BANK_STATEMENT' ? (ar ? 'مطابقة بنكية' : 'Bank statement') : (ar ? 'جرد نقدي' : 'Cash count')} • {r.performed_by_name || ''}</div></td>
                  <td className="p-2 text-end">
                    <div className="text-[11px] text-slate-500">{ar ? 'نظامي' : 'System'} {fmtMoney(r.system_balance, '')} / {ar ? 'فعلي' : 'Actual'} {fmtMoney(r.actual_balance, '')}</div>
                    <span className={`font-bold ${r.variance !== 0 ? 'text-rose-600' : 'text-emerald-600'}`}>
                      {ar ? 'الفرق' : 'Var'}: {fmtMoney(r.variance, cur)} {r.variance === 0 ? '✓' : r.variance > 0 ? (ar ? '(زيادة)' : '(surplus)') : (ar ? '(عجز)' : '(shortage)')}
                    </span>
                  </td>
                </tr>
              ))}
              {recs.length === 0 && (
                <tr><td className="p-4 text-center text-slate-500">{ar ? 'لا توجد مطابقات مسجلة بعد' : 'No reconciliations recorded yet'}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* --- Box detail popup --- */}
      {boxDetail && (
        <ModalShell title={`${boxDetail.code} — ${ar ? boxDetail.name_ar : boxDetail.name_en}`} onClose={() => setBoxDetail(null)} wide>
          <div className="grid grid-cols-2 gap-2">
            <div><span className="text-slate-500">{ar ? 'النوع: ' : 'Type: '}</span><strong>{boxDetail.box_type}</strong></div>
            <div><span className="text-slate-500">{ar ? 'العملة: ' : 'Currency: '}</span><strong>{boxDetail.currency}</strong></div>
            <div><span className="text-slate-500">{ar ? 'الحساب المحاسبي: ' : 'GL account: '}</span><strong>{boxDetail.account_code} — {boxDetail.account_name_ar}</strong></div>
            <div><span className="text-slate-500">{ar ? 'الرصيد الافتتاحي: ' : 'Opening balance: '}</span><strong>{fmtMoney(boxDetail.opening_balance, boxDetail.currency)}</strong></div>
            <div><span className="text-slate-500">{ar ? 'الرصيد الحالي: ' : 'Current balance: '}</span><strong className="text-emerald-600">{fmtMoney(boxDetail.current_balance, boxDetail.currency)}</strong></div>
            <div><span className="text-slate-500">{ar ? 'معلق غير معتمد: ' : 'Pending: '}</span><strong className="text-amber-600">{fmtMoney(boxDetail.pending_amount, cur)}</strong></div>
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => { setBoxDetail(null); setTransferModal({ fromBox: String(boxDetail.id), toBox: boxes.find((b) => b.id !== boxDetail.id) ? String(boxes.find((b) => b.id !== boxDetail.id)!.id) : '', amount: '', notes: '' }); }}
              className="px-3 py-1.5 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold flex items-center gap-1"
            >
              <ArrowLeftRight className="w-3.5 h-3.5" /> {ar ? 'تحويل من هذه الخزينة' : 'Transfer from this box'}
            </button>
            <button
              onClick={() => { setBoxDetail(null); setRecModal({ boxId: String(boxDetail.id), type: boxDetail.box_type === 'BANK' ? 'BANK_STATEMENT' : 'CASH_COUNT', actual: '', ref: '', notes: '' }); }}
              className="px-3 py-1.5 rounded bg-emerald-600 text-white font-bold flex items-center gap-1"
            >
              <Scale className="w-3.5 h-3.5" /> {ar ? 'جرد / مطابقة هذه الخزينة' : 'Count / reconcile this box'}
            </button>
          </div>
          <h4 className="font-extrabold text-sm border-t pt-3">{ar ? 'أحدث الحركات (20)' : 'Recent Transactions (20)'}</h4>
          <table className="w-full text-xs">
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {boxTxs(boxDetail.id).map((t) => (
                <tr key={t.id}>
                  <td className="p-2">{t.tx_type} — {t.description}<div className="text-[10px] text-slate-400">{t.created_at}</div></td>
                  <td className={`p-2 text-end font-mono font-bold ${t.signed_amount >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>{fmtMoney(t.signed_amount, cur)}</td>
                  <td className="p-2 text-end font-mono text-slate-500">{fmtMoney(t.balance_after, '')}</td>
                </tr>
              ))}
              {boxTxs(boxDetail.id).length === 0 && (
                <tr><td className="p-3 text-center text-slate-500">{ar ? 'لا توجد حركات بعد' : 'No transactions yet'}</td></tr>
              )}
            </tbody>
          </table>
        </ModalShell>
      )}

      {/* --- Transfer popup --- */}
      {transferModal && (
        <ModalShell title={ar ? 'تحويل بين الخزائن والبنوك' : 'Cash / Bank Transfer'} onClose={() => setTransferModal(null)}>
          <form onSubmit={doTransfer} className="space-y-3">
            <div>
              <label className={labelCls}>{ar ? 'من' : 'From'}</label>
              <select value={transferModal.fromBox} onChange={(e) => setTransferModal({ ...transferModal, fromBox: e.target.value })} className={inputCls}>
                {boxes.map((b) => <option key={b.id} value={b.id}>{b.name_ar} — {fmtMoney(b.current_balance, b.currency)}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'إلى' : 'To'}</label>
              <select value={transferModal.toBox} onChange={(e) => setTransferModal({ ...transferModal, toBox: e.target.value })} className={inputCls}>
                {boxes.map((b) => <option key={b.id} value={b.id}>{b.name_ar} — {fmtMoney(b.current_balance, b.currency)}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'المبلغ' : 'Amount'}</label>
              <input type="number" step="0.01" min="0.01" value={transferModal.amount} onChange={(e) => setTransferModal({ ...transferModal, amount: e.target.value })} className={inputCls} required />
              {transferModal.fromBox && Number(transferModal.amount) > 0 && (
                <p className={`text-[11px] mt-1 font-bold ${Number(transferModal.amount) > (boxes.find((b) => b.id === Number(transferModal.fromBox))?.current_balance || 0) ? 'text-rose-600' : 'text-emerald-600'}`}>
                  {Number(transferModal.amount) > (boxes.find((b) => b.id === Number(transferModal.fromBox))?.current_balance || 0)
                    ? (ar ? 'المبلغ أكبر من الرصيد المتاح — لن يتم تنفيذ التحويل' : 'Amount exceeds available balance — transfer will be refused')
                    : (ar ? 'الرصيد بعد التحويل: ' : 'Balance after transfer: ') + fmtMoney((boxes.find((b) => b.id === Number(transferModal.fromBox))?.current_balance || 0) - Number(transferModal.amount), cur)}
                </p>
              )}
            </div>
            <div>
              <label className={labelCls}>{ar ? 'ملاحظات' : 'Notes'}</label>
              <input value={transferModal.notes} onChange={(e) => setTransferModal({ ...transferModal, notes: e.target.value })} className={inputCls} placeholder={ar ? 'ملاحظات التحويل...' : 'Notes...'} />
            </div>
            <p className="text-[11px] text-slate-500">{ar ? 'يتم ترحيل قيد يومية متوازن تلقائيًا (مدين الخزينة المستلمة / دائن الخزينة المحوِّلة) وتسجيل حركتي تحويل في سجل الخزائن.' : 'A balanced journal entry is posted automatically (debit receiving box / credit source box) and both transfer movements are recorded.'}</p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setTransferModal(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button disabled={!transferModal.amount || Number(transferModal.amount) <= 0 || transferModal.fromBox === transferModal.toBox} className="px-4 py-2 rounded bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 font-bold disabled:opacity-40">{ar ? 'تنفيذ التحويل' : 'Transfer'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Reconciliation popup --- */}
      {recModal && (
        <ModalShell title={ar ? 'جرد الخزنة والمطابقة البنكية' : 'Cash Count & Bank Reconciliation'} onClose={() => setRecModal(null)}>
          <form onSubmit={doReconcile} className="space-y-3">
            <div>
              <label className={labelCls}>{ar ? 'الخزينة / الحساب البنكي' : 'Cash box / bank account'}</label>
              <select value={recModal.boxId} onChange={(e) => setRecModal({ ...recModal, boxId: e.target.value })} className={inputCls}>
                {boxes.map((b) => <option key={b.id} value={b.id}>{b.name_ar} — {fmtMoney(b.current_balance, b.currency)}</option>)}
              </select>
            </div>
            <div>
              <label className={labelCls}>{ar ? 'نوع المطابقة' : 'Reconciliation type'}</label>
              <select value={recModal.type} onChange={(e) => setRecModal({ ...recModal, type: e.target.value })} className={inputCls}>
                <option value="CASH_COUNT">{ar ? 'جرد نقدي (عدّ النقدية الفعلية)' : 'Cash count'}</option>
                <option value="BANK_STATEMENT">{ar ? 'مطابقة كشف بنكي' : 'Bank statement'}</option>
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>{ar ? 'الرصيد النظامي' : 'System balance'}</label>
                <input value={recBox ? fmtMoney(recBox.current_balance, '') : ''} disabled className={`${inputCls} bg-slate-100 dark:bg-slate-800/60`} />
              </div>
              <div>
                <label className={labelCls}>{ar ? 'الرصيد الفعلي (المعدود / بالكشف)' : 'Actual balance (counted / per statement)'}</label>
                <input type="number" step="0.01" min="0" value={recModal.actual} onChange={(e) => setRecModal({ ...recModal, actual: e.target.value })} className={inputCls} required />
              </div>
            </div>
            {recModal.actual !== '' && recBox && (
              <div className={`p-3 rounded-lg font-extrabold flex justify-between ${recVariance === 0 ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950' : 'bg-rose-50 text-rose-700 dark:bg-rose-950'}`}>
                <span>{ar ? 'الفرق (فعلي − نظامي)' : 'Variance (actual − system)'}</span>
                <span>{fmtMoney(recVariance, cur)} {recVariance === 0 ? '✓ ' + (ar ? 'مطابق' : 'match') : recVariance > 0 ? (ar ? '(زيادة)' : '(surplus)') : (ar ? '(عجز)' : '(shortage)')}</span>
              </div>
            )}
            <div>
              <label className={labelCls}>{ar ? 'مرجع كشف البنك / الجرد' : 'Statement / count reference'}</label>
              <input value={recModal.ref} onChange={(e) => setRecModal({ ...recModal, ref: e.target.value })} className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>{ar ? 'ملاحظات' : 'Notes'}</label>
              <input value={recModal.notes} onChange={(e) => setRecModal({ ...recModal, notes: e.target.value })} className={inputCls} />
            </div>
            <p className="text-[11px] text-slate-500">{ar ? 'يتم حفظ المطابقة بسجلها (الرصيد النظامي والفعلي والفرق) في سجل المطابقات — ولا يتم تعديل رصيد الخزينة تلقائيًا؛ أي فرق يُعالج بقيد تسوية من المحاسب.' : 'The reconciliation is saved with system/actual/variance in the history — the box balance is not changed automatically; any variance is handled by an accountant adjustment entry.'}</p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setRecModal(null)} className="px-4 py-2 rounded border font-bold">{ar ? 'إلغاء' : 'Cancel'}</button>
              <button className="px-4 py-2 rounded bg-emerald-600 text-white font-bold">{ar ? 'تسجيل المطابقة' : 'Record Reconciliation'}</button>
            </div>
          </form>
        </ModalShell>
      )}

      {/* --- Reconciliation detail popup --- */}
      {recDetail && (
        <ModalShell title={`${ar ? 'مطابقة' : 'Reconciliation'} #${recDetail.id} — ${recDetail.cash_box_name_ar}`} onClose={() => setRecDetail(null)}>
          <div className="grid grid-cols-2 gap-2">
            <div><span className="text-slate-500">{ar ? 'التاريخ: ' : 'Date: '}</span><strong>{recDetail.reconcile_date}</strong></div>
            <div><span className="text-slate-500">{ar ? 'النوع: ' : 'Type: '}</span><strong>{recDetail.reconcile_type === 'BANK_STATEMENT' ? (ar ? 'مطابقة بنكية' : 'Bank statement') : (ar ? 'جرد نقدي' : 'Cash count')}</strong></div>
            <div><span className="text-slate-500">{ar ? 'الرصيد النظامي: ' : 'System balance: '}</span><strong>{fmtMoney(recDetail.system_balance, cur)}</strong></div>
            <div><span className="text-slate-500">{ar ? 'الرصيد الفعلي: ' : 'Actual balance: '}</span><strong>{fmtMoney(recDetail.actual_balance, cur)}</strong></div>
            <div>
              <span className="text-slate-500">{ar ? 'الفرق: ' : 'Variance: '}</span>
              <strong className={recDetail.variance !== 0 ? 'text-rose-600' : 'text-emerald-600'}>
                {fmtMoney(recDetail.variance, cur)} {recDetail.variance === 0 ? '✓' : recDetail.variance > 0 ? (ar ? '(زيادة)' : '(surplus)') : (ar ? '(عجز)' : '(shortage)')}
              </strong>
            </div>
            <div><span className="text-slate-500">{ar ? 'الحالة: ' : 'Status: '}</span><strong>{recDetail.status}</strong></div>
            <div><span className="text-slate-500">{ar ? 'المرجع: ' : 'Reference: '}</span><strong>{recDetail.statement_ref || '—'}</strong></div>
            <div><span className="text-slate-500">{ar ? 'نفذها: ' : 'Performed by: '}</span><strong>{recDetail.performed_by_name || '—'}</strong></div>
            <div className="col-span-2"><span className="text-slate-500">{ar ? 'ملاحظات: ' : 'Notes: '}</span><strong>{recDetail.notes || '—'}</strong></div>
            <div className="col-span-2 text-[11px] text-slate-400">{ar ? 'سُجلت في: ' : 'Recorded at: '}{recDetail.created_at}</div>
          </div>
        </ModalShell>
      )}

      {/* --- Floating action (matches the user's popup-first habit) --- */}
      <div className="fixed bottom-5 end-5 z-40 flex flex-col gap-2">
        <button
          onClick={() => setRecModal({ boxId: boxes[0] ? String(boxes[0].id) : '', type: 'CASH_COUNT', actual: '', ref: '', notes: '' })}
          className="w-12 h-12 rounded-full bg-emerald-600 text-white shadow-lg flex items-center justify-center"
          title={ar ? 'جرد / مطابقة سريعة' : 'Quick count / reconcile'}
        >
          <Scale className="w-5 h-5" />
        </button>
        <button
          onClick={() => setTransferModal({ fromBox: boxes[0] ? String(boxes[0].id) : '', toBox: boxes[1] ? String(boxes[1].id) : '', amount: '', notes: '' })}
          className="w-12 h-12 rounded-full bg-slate-900 dark:bg-amber-500 dark:text-slate-950 text-white shadow-lg flex items-center justify-center"
          title={ar ? 'تحويل سريع' : 'Quick transfer'}
        >
          <Plus className="w-5 h-5" />
        </button>
      </div>
    </div>
  );
};
