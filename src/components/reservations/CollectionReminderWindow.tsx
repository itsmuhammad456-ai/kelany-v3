import React, { useEffect, useRef, useState } from 'react';
import { BellRing, X } from 'lucide-react';
import type { Lang } from '../../types';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import { fetchContainers, type ContainerOption } from '../../lib/containers';
import type { CollectionRow, CollectionsToday } from '../../lib/collections';
import { guestDisplayName } from '../../lib/collections';
import { MultiCurrencyPaymentModal } from './MultiCurrencyPaymentModal';

/**
 * Daily collection reminder WINDOW (migration 034).
 *
 * A neat, organized window — NOT a modal: there is NO backdrop, it
 * never traps focus, and the page behind stays fully usable. The
 * receptionist glances at it and closes it himself; closing returns
 * him to exactly what he was doing, nothing forced.
 *
 * It appears only while the management-set count for the current
 * day/shift is not yet reached (server answers `window.show`). When it
 * renders, one showing is recorded (POST /mark-shown) — once the count
 * is reached it does not pop again until the next day/shift. The badge
 * + openable list stay available in between.
 *
 * One row per room: room / guest / amount due today / ONE pay button.
 * Overdue rows show the aging ("متأخر يومان"). Max 5 rows here — the
 * full list opens from "عرض الكل".
 */
export const CollectionReminderWindow: React.FC<{
  lang: Lang;
  baseCurrency: string;
  refreshSignal: number;
  onOpenList: () => void;
}> = ({ lang, baseCurrency, refreshSignal, onOpenList }) => {
  const ar = lang === 'ar';
  const [data, setData] = useState<CollectionsToday | null>(null);
  const [dismissed, setDismissed] = useState(false);
  // Appearance latch for this mount: the server count gates FUTURE
  // appearances, not the current one. Once this mount has shown, a
  // background refetch that now reports show=false (count reached by
  // this very showing) must NOT make the window vanish under the
  // receptionist before he has seen / closed it himself.
  const [latchedShow, setLatchedShow] = useState(false);
  const [payRow, setPayRow] = useState<CollectionRow | null>(null);
  const [containers, setContainers] = useState<ContainerOption[]>([]);
  const markedRef = useRef('');

  const load = async () => {
    try {
      const d = await apiFetch<CollectionsToday>('/api/collections/today');
      setData(d);
    } catch {
      setData(null);
    }
  };

  useEffect(() => {
    load();
    fetchContainers().then(setContainers).catch(() => setContainers([]));
  }, [refreshSignal]);

  const shouldShow = latchedShow && !!data && data.rows.length > 0 && !dismissed;

  // Latch the appearance once, on the first load that says "show".
  useEffect(() => {
    if (data && data.window.show && data.rows.length > 0) setLatchedShow(true);
  }, [data]);

  // Record the showing once, when the window actually renders.
  // Guarded by periodKey only (per mount): the count is the server's
  // job. Keying on shownCount too would re-mark every time the data
  // refetches after a mark (fresh shownCount = a new key) and burn the
  // next daily showing on the same page load.
  useEffect(() => {
    if (!shouldShow || !data) return;
    const key = data.window.periodKey;
    if (markedRef.current === key) return;
    markedRef.current = key;
    apiFetch('/api/collections/mark-shown', {
      method: 'POST',
      body: JSON.stringify({ bookingIds: data.rows.map((r) => r.bookingId) })
    }).catch(() => undefined);
  }, [shouldShow, data]);

  if (!shouldShow || !data) return null;

  const shownRows = data.rows.slice(0, 5);
  const extra = data.rows.length - shownRows.length;
  // Fully covered by a pending payment (server contract `pendingRows`):
  // shown in a separate, NON-alerting section below — never in the
  // reminder rows, never counted, and with NO pay button (charging the
  // guest again is exactly the bug this track fixes).
  const pendingRows = data.pendingRows || [];

  return (
    <>
      <div
        role="region"
        aria-label={ar ? 'تذكير التحصيل اليومي' : 'Daily collection reminder'}
        className="fixed bottom-4 left-1/2 z-40 w-[min(96vw,620px)] -translate-x-1/2 rounded-2xl border border-[#c9a227]/50 bg-white shadow-2xl dark:bg-slate-900 dark:border-amber-500/40"
      >
        {/* Header — title + count + close. One X, nothing else. */}
        <div className="flex items-center gap-2 px-4 py-2.5 border-b border-slate-200 dark:border-slate-800">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#0d2a45] text-[#c9a227]">
            <BellRing className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-sm font-extrabold text-[#0d2a45] dark:text-white">
              {ar ? 'غرف عليها تحصيل النهاردة' : 'Rooms with collection due today'}
            </div>
            <div className="text-[11px] text-slate-500">
              {ar
                ? `${data.rows.length} ${data.rows.length === 1 ? 'غرفة' : 'غرف'} • ${data.frequencyLabelAr}${pendingRows.length > 0 ? ` • بانتظار التأكيد ${pendingRows.length}` : ''}`
                : `${data.rows.length} room(s) • ${data.frequencyLabelEn}${pendingRows.length > 0 ? ` • awaiting confirmation ${pendingRows.length}` : ''}`}
            </div>
          </div>
          <button
            type="button"
            onClick={() => setDismissed(true)}
            aria-label={ar ? 'إغلاق التذكير' : 'Close reminder'}
            className="cursor-pointer rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="h-4.5 w-4.5" />
          </button>
        </div>

        {/* Rows — room / guest / amount / ONE pay button. The amount is
            the UNCOVERED remainder only (server contract): pending money
            already collected is not in it, so paying here can never
            charge the guest twice. */}
        <div className="divide-y divide-slate-100 dark:divide-slate-800">
          {shownRows.map((row) => (
            <div key={row.stayId} className="flex items-center gap-2 px-4 py-2 text-xs">
              <span className="shrink-0 rounded-lg bg-[#0d2a45]/5 dark:bg-amber-950/30 px-2 py-1 text-sm font-extrabold text-[#0d2a45] dark:text-amber-300">
                #{row.roomNumber}
              </span>
              <span className="min-w-0 flex-1 truncate font-bold">{guestDisplayName(row, ar)}</span>
              {row.overdue > 0.005 && (
                <span className="shrink-0 rounded-full bg-rose-100 dark:bg-rose-900/40 px-2 py-0.5 text-[10px] font-extrabold text-rose-700 dark:text-rose-300">
                  {ar ? `متأخر ${row.daysLate} ${row.daysLate === 1 ? 'يوم' : 'أيام'}` : `${row.daysLate}d late`}
                </span>
              )}
              {(row.pendingAmount || 0) > 0.005 && (
                <span className="shrink-0 rounded-full bg-amber-100 dark:bg-amber-900/40 px-2 py-0.5 text-[10px] font-extrabold text-amber-700 dark:text-amber-300">
                  {ar ? `معلّق ${fmtMoney(row.pendingAmount || 0, row.currency)}` : `Pending ${fmtMoney(row.pendingAmount || 0, row.currency)}`}
                </span>
              )}
              <span className="shrink-0 font-extrabold text-slate-900 dark:text-white">
                {fmtMoney(row.totalDue, row.currency)}
              </span>
              <button
                type="button"
                onClick={() => setPayRow(row)}
                className="shrink-0 cursor-pointer rounded-lg px-3 py-1.5 text-xs font-extrabold text-slate-950"
                style={{ background: '#c9a227' }}
              >
                {ar ? 'ادفع' : 'Pay'}
              </button>
            </div>
          ))}
        </div>

        {/* Awaiting confirmation — visible, NOT alerting, NO pay button:
            these guests already paid; their money waits for the manager. */}
        {pendingRows.length > 0 && (
          <div className="border-t border-amber-200 dark:border-amber-800 bg-amber-50/50 dark:bg-amber-950/20">
            <div className="px-4 pt-2 pb-1 text-[11px] font-extrabold text-amber-700 dark:text-amber-300">
              {ar ? `بانتظار التأكيد (${pendingRows.length}) — تم التحصيل، ولا يُحصَّل مرة ثانية` : `Awaiting confirmation (${pendingRows.length}) — already collected, never charged twice`}
            </div>
            <div className="divide-y divide-amber-100 dark:divide-amber-900/50">
              {pendingRows.slice(0, 5).map((row) => (
                <div key={row.stayId} className="flex items-center gap-2 px-4 py-2 text-xs">
                  <span className="shrink-0 rounded-lg bg-amber-100 dark:bg-amber-900/40 px-2 py-1 text-sm font-extrabold text-amber-800 dark:text-amber-300">
                    #{row.roomNumber}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-bold">{guestDisplayName(row, ar)}</span>
                  <span className="shrink-0 rounded-full bg-amber-100 dark:bg-amber-900/40 px-2 py-0.5 text-[10px] font-extrabold text-amber-700 dark:text-amber-300">
                    {ar ? 'بانتظار التأكيد' : 'Awaiting confirmation'}
                  </span>
                  <span className="shrink-0 font-extrabold text-amber-700 dark:text-amber-300">
                    {fmtMoney(row.pendingAmount ?? row.totalDue, row.currency)}
                  </span>
                </div>
              ))}
              {pendingRows.length > 5 && (
                <div className="px-4 py-1.5 text-[11px] text-amber-700 dark:text-amber-300">
                  {ar ? `+${pendingRows.length - 5} آخرون — اعرض الكل من القائمة` : `+${pendingRows.length - 5} more — see all in the list`}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Footer — view all + calm note (the window never nags). */}
        <div className="flex items-center justify-between gap-2 px-4 py-2 border-t border-slate-200 dark:border-slate-800">
          <span className="text-[11px] text-slate-500">
            {ar ? 'أغلقها متى شئت — تظهر مجدداً حسب إعداد الإدارة.' : 'Close it anytime — it returns per the management setting.'}
          </span>
          {extra > 0 && (
            <button type="button" onClick={onOpenList} className="cursor-pointer text-xs font-bold text-amber-600 hover:underline">
              {ar ? `عرض الكل (+${extra})` : `View all (+${extra})`}
            </button>
          )}
          {extra <= 0 && pendingRows.length > 0 && (
            <button type="button" onClick={onOpenList} className="cursor-pointer text-xs font-bold text-amber-600 hover:underline">
              {ar ? 'عرض الكل' : 'View all'}
            </button>
          )}
        </div>
      </div>

      {/* Pay — the NORMAL payment modal, prefilled with exactly the
          UNCOVERED remainder (row.totalDue per the server contract).
          The modal caps at the guest's remaining, so a partially
          pending guest can only ever pay what is still uncovered. */}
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
    </>
  );
};
