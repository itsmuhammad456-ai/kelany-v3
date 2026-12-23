import React from 'react';
import { Handshake, X } from 'lucide-react';
import type { Lang } from '../../types';
import { fmtMoney } from '../../i18n';
import type { HandoversTodaySummary } from './types';

/**
 * Today's custody handovers (program item 18, GAP §18) — the list
 * behind the "تسليم العهدة" counter in the front-desk KPI strip.
 *
 * A plain popup modal (the app's management-screen pattern): one row
 * per handover created today — from → to, container, amount, status —
 * newest first, from the same single source as the custody ledger in
 * the Shifts page (custody_handovers, via GET /api/frontdesk/board).
 * The footer links to that ledger; the counter itself never opens a
 * second ledger — there is exactly one custody record.
 *
 * A handover is an OPERATIONAL custody record, never a money move:
 * the modal says so, so nobody reads "تسليم 5,000" as money leaving
 * a box.
 */
export const HandoverTodayModal: React.FC<{
  open: boolean;
  summary: HandoversTodaySummary;
  today: string;
  lang: Lang;
  onClose: () => void;
  onOpenShifts: () => void;
}> = ({ open, summary, today, lang, onClose, onOpenShifts }) => {
  const ar = lang === 'ar';
  if (!open) return null;

  const rows = summary.handovers;
  const timeOf = (createdAt: string) => (createdAt || '').slice(11, 16) || '—';

  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-2xl max-h-[88dvh] flex flex-col shadow-2xl">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[#0d2a45] text-[#c9a227]">
              <Handshake className="h-4 w-4" />
            </span>
            <div>
              <h3 className="font-extrabold text-base text-slate-900 dark:text-white">
                {ar ? `تسليمات العهدة — اليوم (${today})` : `Custody handovers — today (${today})`}
              </h3>
              <p className="text-xs text-slate-500">
                {ar
                  ? `${summary.completed} مكتمل من ${summary.total}${summary.pending > 0 ? ` • ${summary.pending} بانتظار القبول` : ' • لا تسليمات بانتظار القبول'} — سجل تشغيلي، لا يحرّك مالًا`
                  : `${summary.completed} of ${summary.total} completed${summary.pending > 0 ? ` • ${summary.pending} awaiting acceptance` : ' • none awaiting acceptance'} — operational record, moves no money`}
              </p>
            </div>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer" aria-label={ar ? 'إغلاق' : 'Close'}>
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-4 overflow-y-auto flex-1 space-y-2">
          {rows.length === 0 && (
            <div className="p-6 text-center text-sm text-slate-500">
              {ar ? '✓ لا توجد تسليمات عهدة اليوم' : '✓ No custody handovers today'}
            </div>
          )}
          {rows.map((h) => (
            <div
              key={h.id}
              className="flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2.5 text-xs"
            >
              <span className="shrink-0 rounded-lg bg-[#0d2a45]/5 dark:bg-amber-950/30 px-2 py-1 text-sm font-extrabold text-[#0d2a45] dark:text-amber-300">
                {timeOf(h.created_at)}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate font-bold">
                  {ar ? `من ${h.from_user_name} إلى ${h.to_user_name}` : `${h.from_user_name} → ${h.to_user_name}`}
                </div>
                <div className="text-[11px] text-slate-500 truncate">
                  {h.container_name_ar} • {ar ? 'وردية' : 'shift'} {h.shift_number}
                </div>
              </div>
              <span className="shrink-0 font-black text-sm text-slate-900 dark:text-slate-100 whitespace-nowrap">
                {fmtMoney(h.amount, h.currency)}
              </span>
              <span
                className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-extrabold whitespace-nowrap ${
                  h.status === 'COMPLETED'
                    ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
                    : 'bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300'
                }`}
              >
                {h.status === 'COMPLETED' ? (ar ? '✓ مكتمل' : '✓ Completed') : ar ? 'بانتظار القبول' : 'Awaiting acceptance'}
              </span>
            </div>
          ))}
        </div>

        <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
          <span className="text-[11px] text-slate-500 font-semibold">
            {ar ? 'سجل العهدة الكامل في صفحة الورديات' : 'The full custody ledger lives on the Shifts page'}
          </span>
          <button
            type="button"
            onClick={onOpenShifts}
            className="shrink-0 px-3 py-1.5 rounded-lg bg-[#0d2a45] text-white font-bold text-xs cursor-pointer"
          >
            {ar ? 'سجل العهدة في الورديات' : 'Custody ledger in Shifts'}
          </button>
        </div>
      </div>
    </div>
  );
};
