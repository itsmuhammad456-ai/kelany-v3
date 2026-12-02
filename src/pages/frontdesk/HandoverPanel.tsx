import React, { useState } from 'react';
import { ClipboardCheck } from 'lucide-react';
import type { Lang } from '../../types';
import type { HandoverRow } from './types';
import { Pagination, paginate, usePagination } from '../../components/Pagination';

export interface HandoverSubmitData {
  shiftName: string;
  cashBoxId: number;
  countedCash: number;
  notes: string;
}

export interface HandoverPanelProps {
  handovers: HandoverRow[];
  boxes: Array<{ id: number; name_ar: string }>;
  defaultCashBoxId: number;
  lang: Lang;
  onSubmit: (data: HandoverSubmitData) => void;
}

const PER_PAGE = 3;

const SHIFT_OPTIONS = ['MORNING', 'EVENING', 'NIGHT'] as const;

/**
 * Compact shift-handover panel — the EXISTING handover form + log from
 * FrontDeskPage.tsx, compacted. Not the new shifts system: no drawer
 * sessions, no envelopes, no ledger matching.
 */
export const HandoverPanel: React.FC<HandoverPanelProps> = ({
  handovers,
  boxes,
  defaultCashBoxId,
  lang,
  onSubmit,
}) => {
  const ar = lang === 'ar';
  const [shiftName, setShiftName] = useState<string>('MORNING');
  const [cashBoxId, setCashBoxId] = useState<number>(defaultCashBoxId);
  const [countedCash, setCountedCash] = useState('');
  const [notes, setNotes] = useState('');

  const { page, setPage, totalPages } = usePagination(handovers.length, PER_PAGE, handovers.length);
  const visible = paginate(handovers, page, PER_PAGE);

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    onSubmit({ shiftName, cashBoxId, countedCash: Number(countedCash), notes });
    setCountedCash('');
    setNotes('');
  };

  const inputCls =
    'px-2 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs w-full';

  return (
    <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
      <div className="px-3 py-2 border-b border-slate-200 dark:border-slate-800 font-bold text-xs flex items-center gap-1.5">
        <ClipboardCheck className="w-4 h-4 text-amber-500" />
        <span>{ar ? 'تسليم الوردية وجرد الدرج' : 'Shift Handover & Cash Drawer Count'}</span>
      </div>

      <div className="grid grid-cols-1 gap-3 p-3">
        <form onSubmit={submit} className="space-y-2">
          <div className="grid grid-cols-3 gap-2">
            <select value={shiftName} onChange={(e) => setShiftName(e.target.value)} className={inputCls} aria-label={ar ? 'الوردية' : 'Shift'}>
              {SHIFT_OPTIONS.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
            <select value={cashBoxId} onChange={(e) => setCashBoxId(Number(e.target.value))} className={inputCls} aria-label={ar ? 'الخزينة' : 'Cash box'}>
              {boxes.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name_ar}
                </option>
              ))}
            </select>
            <input
              type="number"
              step="0.01"
              value={countedCash}
              onChange={(e) => setCountedCash(e.target.value)}
              placeholder={ar ? 'النقد الفعلي' : 'Counted Cash'}
              className={inputCls}
              required
            />
          </div>
          <input
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder={ar ? 'ملاحظات تسليم الوردية...' : 'Handover notes...'}
            className={inputCls}
          />
          <button
            type="submit"
            className="px-4 py-1.5 rounded-lg bg-slate-900 text-white dark:bg-amber-500 dark:text-slate-950 text-xs font-bold cursor-pointer"
          >
            {ar ? 'تسجيل تسليم الوردية' : 'Submit Handover'}
          </button>
        </form>

        <div className="space-y-1.5">
          <div className="font-bold text-xs">{ar ? 'سجل تسليم الورديات' : 'Recent Handovers'}</div>
          {handovers.length === 0 ? (
            <div className="py-2 text-xs text-slate-500 dark:text-slate-400 text-center">
              {ar ? 'لا يوجد' : 'None'}
            </div>
          ) : (
            visible.map((h) => (
              <div
                key={h.id}
                className="px-1.5 py-1 rounded border border-slate-200 dark:border-slate-800 text-xs flex items-center justify-between gap-2"
              >
                <div className="min-w-0 truncate">
                  <strong>
                    {h.shift_date} ({h.shift_name})
                  </strong>{' '}
                  — {h.outgoing_name}
                  {h.notes && <span className="text-[11px] text-slate-500 dark:text-slate-400"> • {h.notes}</span>}
                </div>
                <div className="text-end shrink-0 whitespace-nowrap">
                  <span>
                    {ar ? 'الفعلي:' : 'Counted:'} {h.counted_cash}
                  </span>{' '}
                  <span className={`font-bold ${h.variance !== 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                    {ar ? 'الفرق:' : 'Var:'} {h.variance}
                  </span>
                </div>
              </div>
            ))
          )}
          {handovers.length > PER_PAGE && (
            <Pagination page={page} totalPages={totalPages} onPage={setPage} total={handovers.length} perPage={PER_PAGE} lang={lang} />
          )}
        </div>
      </div>
    </div>
  );
};
