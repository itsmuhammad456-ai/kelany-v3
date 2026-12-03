import React from 'react';
import { AlertTriangle } from 'lucide-react';
import type { Lang } from '../../types';
import { fmtMoney } from '../../i18n';
import type { CheckedOutBalance } from './types';
import { Pagination, paginate, usePagination } from '../../components/Pagination';

export interface ExceptionsPanelProps {
  checkedOut: CheckedOutBalance[];
  pendingApprovalsCount: number;
  pendingAmount: number;
  overdueCount: number;
  baseCurrency: string;
  lang: Lang;
}

const PER_PAGE = 4;

/**
 * Read-only morning exceptions panel: checked-out guests who still owe
 * money, pending approvals and overdue items. No actions — viewing only.
 */
export const ExceptionsPanel: React.FC<ExceptionsPanelProps> = ({
  checkedOut,
  pendingApprovalsCount,
  pendingAmount,
  overdueCount,
  baseCurrency,
  lang,
}) => {
  const ar = lang === 'ar';
  const { page, setPage, totalPages } = usePagination(checkedOut.length, PER_PAGE, checkedOut.length);
  const visible = paginate(checkedOut, page, PER_PAGE);

  const totalIssues = checkedOut.length + pendingApprovalsCount + overdueCount;

  const chip = (label: string, n: number, tone: 'rose' | 'amber') =>
    n > 0 ? (
      <span
        className={`px-2 py-1 rounded-full text-[11px] font-bold ${
          tone === 'rose'
            ? 'bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300'
            : 'bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300'
        }`}
      >
        {label}: {n}
      </span>
    ) : (
      <span className="px-2 py-1 rounded-full text-[11px] font-bold bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400">
        {label}: 0
      </span>
    );

  return (
    <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 overflow-hidden">
      <div className="px-3 py-2 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
        <div className="font-bold text-xs flex items-center gap-1.5">
          <AlertTriangle className="w-4 h-4 text-amber-500" />
          <span>{ar ? 'تنبيهات الصباح' : 'Morning Exceptions'}</span>
        </div>
        <span
          className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
            totalIssues > 0
              ? 'bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300'
              : 'bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300'
          }`}
        >
          {totalIssues}
        </span>
      </div>

      <div className="px-3 pt-2 flex flex-wrap items-center gap-1.5">
        {chip(ar ? 'نزلاء غادروا وعليهم رصيد' : 'Checked-out with balance', checkedOut.length, 'rose')}
        {chip(ar ? 'موافقات معلقة' : 'Pending approvals', pendingApprovalsCount, 'amber')}
        {chip(ar ? 'متأخرات' : 'Overdue', overdueCount, 'amber')}
        {pendingApprovalsCount > 0 && (
          <span className="text-[11px] font-semibold text-slate-500 dark:text-slate-400">
            {fmtMoney(pendingAmount, baseCurrency)}
          </span>
        )}
      </div>

      <div className="divide-y divide-slate-100 dark:divide-slate-800 px-3">
        {checkedOut.length === 0 ? (
          totalIssues === 0 ? (
            <div className="py-3 text-xs font-bold text-emerald-600 dark:text-emerald-400 text-center">
              {ar ? 'لا توجد استثناءات — كل شيء نظيف' : 'No exceptions — everything is clean'}
            </div>
          ) : (
            <div className="py-3 text-xs text-slate-500 dark:text-slate-400 text-center">
              {ar ? 'لا توجد نزلاء غادروا وعليهم رصيد — راجع الموافقات المعلقة أعلاه' : 'No checked-out guests with balance — see the pending approvals above'}
            </div>
          )
        ) : (
          visible.map((c) => {
            // Guest-account rule: a guest whose due is covered by pending
            // payments is NOT "unpaid" — his money was collected and only
            // awaits confirmation (amber). Truly unpaid (guestDue > 0)
            // stays red. The board sends snake_case (guest_due /
            // pending_amount); camelCase is accepted as a fallback.
            const pendingTotal = c.pending_amount ?? c.pendingAmount ?? 0;
            const guestDue = typeof (c.guest_due ?? c.guestDue) === 'number'
              ? Math.max(0, (c.guest_due ?? c.guestDue) as number)
              : Math.max(0, c.balance_due - pendingTotal);
            // What awaits confirmation is the COVERED part (what was
            // already deducted from the guest's due), not the raw pending
            // total — prefer pending_covered_due when the server sends it.
            const pending = (c.pending_covered_due ?? pendingTotal) > 0
              ? (c.pending_covered_due ?? pendingTotal)
              : Math.max(0, c.balance_due - guestDue);
            const pendingOnly = guestDue <= 0.01 && (c.balance_due > 0.01 || pending > 0);
            return (
              <div key={c.booking_id} className="py-1.5 flex items-center justify-between gap-2 text-xs">
                <div className="min-w-0">
                  <div className="font-bold truncate">
                    {c.guest_name} — {ar ? 'غرفة' : 'Room'} {c.room_number}
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    {c.booking_number} • {c.check_out_date}
                  </div>
                </div>
                <div className="shrink-0 flex flex-col items-end gap-0.5">
                  <span className={`rounded-full px-2 py-0.5 text-[10px] font-extrabold ${
                    pendingOnly
                      ? 'bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300'
                      : 'bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300'
                  }`}>
                    {pendingOnly ? (ar ? 'معلّق بانتظار التأكيد' : 'Pending confirmation') : (ar ? 'غير مدفوع' : 'Unpaid')}
                  </span>
                  <span className={`font-extrabold ${pendingOnly ? 'text-amber-600 dark:text-amber-400' : 'text-rose-600 dark:text-rose-400'}`}>
                    {fmtMoney(pendingOnly ? pending : guestDue, c.currency)}
                  </span>
                </div>
              </div>
            );
          })
        )}
      </div>

      {checkedOut.length > PER_PAGE && (
        <div className="px-3 pb-2">
          <Pagination page={page} totalPages={totalPages} onPage={setPage} total={checkedOut.length} perPage={PER_PAGE} lang={lang} />
        </div>
      )}
    </div>
  );
};
