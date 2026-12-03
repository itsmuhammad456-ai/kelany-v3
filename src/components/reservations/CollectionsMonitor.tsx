import React, { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { Lang } from '../../types';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import { fetchContainers, type ContainerOption } from '../../lib/containers';
import type { CollectionRow, CollectionsMonitorData } from '../../lib/collections';
import { guestDisplayName } from '../../lib/collections';
import { MultiCurrencyPaymentModal } from './MultiCurrencyPaymentModal';

/**
 * Manager collections monitor (migration 034) — a tab on the reception
 * dashboard: expected today / collected today / remaining / OVERDUE
 * (per room/guest, with AGING: 1 day late, 2 days late…), plus the
 * trusted / pay-later follow-up list. All amounts from the same
 * computation as the window — pending payments already count as
 * collected on the guest (see src/lib/guestDue.ts), so rows carry the
 * uncovered remainder only, and "remaining" excludes the pending-covered
 * part. Collected today = approved payments recorded today on
 * in-scope bookings (cash totals stay approved-only).
 */
export const CollectionsMonitor: React.FC<{
  lang: Lang;
  baseCurrency: string;
  refreshSignal: number;
  /** Manager sees the money strip + trusted follow-ups; the receptionist
   *  sees the same rows as a plain collection list (no follow-ups — a
   *  trusted guest is never a receptionist nag). */
  isManager: boolean;
}> = ({ lang, baseCurrency, refreshSignal, isManager }) => {
  const ar = lang === 'ar';
  const [data, setData] = useState<CollectionsMonitorData | null>(null);
  const [payRow, setPayRow] = useState<CollectionRow | null>(null);
  const [containers, setContainers] = useState<ContainerOption[]>([]);
  const [overduePage, setOverduePage] = useState(0);
  const [duePage, setDuePage] = useState(0);

  const load = async () => {
    try {
      const d = await apiFetch<CollectionsMonitorData>('/api/collections/monitor');
      setData(d);
    } catch {
      setData(null);
    }
  };

  useEffect(() => {
    load();
    fetchContainers().then(setContainers).catch(() => setContainers([]));
  }, [refreshSignal]);

  if (!data) return <div className="p-4 text-xs text-slate-500">{ar ? 'جاري تحميل التحصيل...' : 'Loading collections...'}</div>;

  const m = data.monitor;
  const overdue = data.overdueRows;
  const dueToday = data.rows.filter((r) => r.dueToday > 0.005);
  // Fully covered by pending payments (server contract `pendingRows`):
  // visible to the manager, never a collection row, never in "remaining".
  const pendingRows = data.pendingRows || [];
  const pendingTotal = m.pendingAwaitingConfirmation ?? pendingRows.reduce((s, r) => s + (r.pendingAmount ?? r.totalDue), 0);
  const pendingCount = m.pendingCount ?? pendingRows.length;
  const perPage = 5;

  const pageSlice = <T,>(list: T[], page: number) => list.slice(page * perPage, page * perPage + perPage);

  const summary: Array<{ labelAr: string; labelEn: string; value: number; tone: string; sub?: string }> = [
    { labelAr: 'متوقع اليوم', labelEn: 'Expected today', value: m.expectedToday, tone: 'text-[#0d2a45] dark:text-amber-300' },
    { labelAr: 'تم تحصيله اليوم', labelEn: 'Collected today', value: m.collectedToday, tone: 'text-emerald-600' },
    { labelAr: 'المتبقي', labelEn: 'Remaining', value: m.remaining, tone: 'text-slate-900 dark:text-white' },
    { labelAr: 'متأخر', labelEn: 'Overdue', value: m.overdueTotal, tone: 'text-rose-600' },
    // Pending counts as collected on the guest, so "remaining" above
    // already excludes it — this card is the manager's view of money
    // collected but not yet confirmed (server contract).
    { labelAr: 'بانتظار التأكيد', labelEn: 'Awaiting confirmation', value: pendingTotal, tone: 'text-amber-600', sub: `(${pendingCount})` }
  ];

  const pager = (count: number, page: number, setPage: (n: number) => void) => {
    const pages = Math.max(1, Math.ceil(count / perPage));
    if (pages <= 1) return null;
    return (
      <div className="flex items-center gap-1 text-[11px]">
        <button
          type="button"
          disabled={page === 0}
          onClick={() => setPage(page - 1)}
          className="cursor-pointer rounded p-1 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
          aria-label={ar ? 'السابق' : 'Previous'}
        >
          <ChevronRight className="h-3.5 w-3.5" />
        </button>
        <span className="font-bold">
          {page + 1} / {pages}
        </span>
        <button
          type="button"
          disabled={page >= pages - 1}
          onClick={() => setPage(page + 1)}
          className="cursor-pointer rounded p-1 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
          aria-label={ar ? 'التالي' : 'Next'}
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  };

  const rowLine = (row: CollectionRow, showAging: boolean) => (
    <div
      key={row.stayId}
      className="flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs"
    >
      <span className="shrink-0 rounded-lg bg-[#0d2a45]/5 dark:bg-amber-950/30 px-2 py-1 text-sm font-extrabold text-[#0d2a45] dark:text-amber-300">
        #{row.roomNumber}
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate font-bold">{guestDisplayName(row, ar)}</div>
        <div className="text-[11px] text-slate-500">
          {row.bookingNumber}
          {showAging && row.daysLate > 0 && (
            <span className="text-rose-600 font-bold">
              {' • '}
              {ar ? `متأخر ${row.daysLate} ${row.daysLate === 1 ? 'يوم' : 'أيام'}` : `${row.daysLate}d late`}
            </span>
          )}
        </div>
      </div>
      <div className="shrink-0 text-end">
        <div className="font-extrabold text-slate-900 dark:text-white">
          {fmtMoney(showAging ? row.overdue : row.dueToday, row.currency)}
        </div>
        <div className="text-[11px] text-slate-500">
          {ar ? `المتبقي على النزيل ${fmtMoney(Math.max(0, row.balanceDue - (row.pendingAmount || 0)), row.currency)}` : `Guest due ${fmtMoney(Math.max(0, row.balanceDue - (row.pendingAmount || 0)), row.currency)}`}
        </div>
        {(row.pendingAmount || 0) > 0.005 && (
          <div className="text-[11px] font-bold text-amber-600 dark:text-amber-400">
            {ar ? `معلّق — بانتظار التأكيد ${fmtMoney(row.pendingAmount || 0, row.currency)}` : `Pending — awaiting confirmation ${fmtMoney(row.pendingAmount || 0, row.currency)}`}
          </div>
        )}
      </div>
      <button
        type="button"
        onClick={() => setPayRow(row)}
        className="shrink-0 cursor-pointer rounded-lg px-3 py-1.5 text-xs font-extrabold text-slate-950"
        style={{ background: '#c9a227' }}
      >
        {ar ? 'ادفع' : 'Pay'}
      </button>
    </div>
  );

  return (
    <div className="flex h-full flex-col gap-2 overflow-y-auto">
      {/* Summary strip — manager only (base currency, stored rates only). */}
      {isManager && (
        <div className="grid shrink-0 grid-cols-2 gap-2 sm:grid-cols-5">
          {summary.map((s) => (
            <div key={s.labelEn} className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-2">
              <div className="text-[11px] text-slate-500 font-semibold">{ar ? s.labelAr : s.labelEn}{s.sub ? ` ${s.sub}` : ''}</div>
              <div className={`text-base font-extrabold ${s.tone}`}>{fmtMoney(s.value, baseCurrency)}</div>
            </div>
          ))}
        </div>
      )}
      {isManager && m.unconvertedCurrencies.length > 0 && (
        <div className="shrink-0 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-bold text-amber-800 dark:border-amber-600 dark:bg-amber-950/40 dark:text-amber-300">
          {ar
            ? `⚠ عملات بلا سعر صرف مخزّن: ${m.unconvertedCurrencies.join('، ')} — إجمالياتها غير محسوبة`
            : `⚠ Currencies with no stored FX rate: ${m.unconvertedCurrencies.join(', ')} — their totals are excluded`}
        </div>
      )}

      {/* Overdue — aging first, always visible to the manager. */}
      <div className="shrink-0">
        <div className="mb-1.5 flex items-center justify-between">
          <div className="text-xs font-extrabold text-rose-700 dark:text-rose-300">
            {ar ? `متأخر (${overdue.length})` : `Overdue (${overdue.length})`}
          </div>
          {pager(overdue.length, overduePage, setOverduePage)}
        </div>
        {overdue.length === 0 ? (
          <div className="rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs text-slate-500">
            {ar ? '✓ لا يوجد تحصيل متأخر' : '✓ No overdue collections'}
          </div>
        ) : (
          <div className="space-y-1.5">{pageSlice(overdue, overduePage).map((r) => rowLine(r, true))}</div>
        )}
      </div>

      {/* Due today. */}
      <div className="shrink-0">
        <div className="mb-1.5 flex items-center justify-between">
          <div className="text-xs font-extrabold text-slate-700 dark:text-slate-300">
            {ar ? `مستحق اليوم (${dueToday.length})` : `Due today (${dueToday.length})`}
          </div>
          {pager(dueToday.length, duePage, setDuePage)}
        </div>
        {dueToday.length === 0 ? (
          <div className="rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2 text-xs text-slate-500">
            {ar ? 'لا يوجد مستحق اليوم' : 'Nothing due today'}
          </div>
        ) : (
          <div className="space-y-1.5">{pageSlice(dueToday, duePage).map((r) => rowLine(r, false))}</div>
        )}
      </div>

      {/* Awaiting confirmation — manager view of money already collected
          from guests, waiting for confirmation. No pay button: charging
          these guests again is exactly the bug this track fixes. */}
      {isManager && pendingRows.length > 0 && (
        <div className="shrink-0">
          <div className="mb-1.5 text-xs font-extrabold text-amber-700 dark:text-amber-300">
            {ar ? `بانتظار التأكيد (${pendingRows.length}) — ${fmtMoney(pendingTotal, baseCurrency)}` : `Awaiting confirmation (${pendingRows.length}) — ${fmtMoney(pendingTotal, baseCurrency)}`}
          </div>
          <div className="space-y-1.5">
            {pendingRows.map((row) => (
              <div
                key={row.stayId}
                className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/60 dark:border-amber-800 dark:bg-amber-950/20 px-3 py-2 text-xs"
              >
                <span className="shrink-0 rounded-lg bg-amber-100 dark:bg-amber-900/40 px-2 py-1 text-sm font-extrabold text-amber-800 dark:text-amber-300">
                  #{row.roomNumber}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate font-bold">{guestDisplayName(row, ar)}</div>
                  <div className="text-[11px] text-slate-500">{row.bookingNumber}</div>
                </div>
                <div className="shrink-0 text-end">
                  <div className="font-extrabold text-amber-700 dark:text-amber-300">{fmtMoney(row.pendingAmount ?? row.totalDue, row.currency)}</div>
                  <div className="text-[11px] font-bold text-amber-600 dark:text-amber-400">{ar ? 'بانتظار التأكيد' : 'Awaiting confirmation'}</div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Trusted / pay-later follow-up — manager only; balance stays real, never hidden. */}
      {isManager && data.followUpRows.length > 0 && (
        <div className="shrink-0">
          <div className="mb-1.5 text-xs font-extrabold text-amber-700 dark:text-amber-300">
            {ar ? `متابعة المدير — دفع آجل (${data.followUpRows.length})` : `Manager follow-up — pay later (${data.followUpRows.length})`}
          </div>
          <div className="space-y-1.5">
            {data.followUpRows.map((f) => (
              <div
                key={f.bookingId}
                className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/60 dark:border-amber-800 dark:bg-amber-950/20 px-3 py-2 text-xs"
              >
                <span className="shrink-0 rounded-lg bg-amber-100 dark:bg-amber-900/40 px-2 py-1 text-sm font-extrabold text-amber-800 dark:text-amber-300">
                  #{f.roomNumber}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="truncate font-bold">{guestDisplayName(f, ar)}</div>
                  <div className="text-[11px] text-slate-500">
                    {f.bookingNumber} • {f.payLaterNote || (ar ? 'الدافع غير محدد بعد' : 'Payer not specified yet')}
                  </div>
                </div>
                <div className="shrink-0 text-end">
                  <div className="font-extrabold text-slate-900 dark:text-white">{fmtMoney(Math.max(0, f.balanceDue - (f.pendingAmount || 0)), f.currency)}</div>
                  {(f.pendingAmount || 0) > 0.005 && (
                    <div className="text-[11px] font-bold text-amber-600 dark:text-amber-400">
                      {ar ? `معلّق — بانتظار التأكيد ${fmtMoney(f.pendingAmount || 0, f.currency)}` : `Pending — awaiting confirmation ${fmtMoney(f.pendingAmount || 0, f.currency)}`}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {isManager && (
        <div className="shrink-0 text-[11px] text-slate-500">
          {ar
            ? `تظهر نافذة التذكير ${data.frequencyLabelAr} — تُضبط من الإعدادات (الحجز والإلغاء).`
            : `The reminder window appears ${data.frequencyLabelEn} — set in Settings (Booking).`}
        </div>
      )}

      {payRow && (
        <MultiCurrencyPaymentModal
          open
          lang={lang}
          baseCurrency={baseCurrency}
          bookingId={payRow.bookingId}
          bookingNumber={payRow.bookingNumber}
          stayId={payRow.stayId}
          balanceDue={payRow.totalDue}
          defaultAmount={payRow.totalDue}
          containers={containers}
          onClose={() => setPayRow(null)}
          onSuccess={() => {
            setPayRow(null);
            load();
          }}
        />
      )}
    </div>
  );
};
