import React, { useEffect, useState } from 'react';
import { BellRing, X } from 'lucide-react';
import type { Lang } from '../../types';
import { apiFetch } from '../../lib/api';
import { fmtMoney } from '../../i18n';
import { fetchContainers, type ContainerOption } from '../../lib/containers';
import type { CollectionRow, CollectionsMonitorData } from '../../lib/collections';
import { guestDisplayName } from '../../lib/collections';
import { MultiCurrencyPaymentModal } from './MultiCurrencyPaymentModal';

/**
 * The openable collection list (migration 034) — a normal popup modal
 * the receptionist opens himself from the badge (or from the reminder
 * window's "عرض الكل"). Same rows as the window, all of them, plus the
 * manager's trusted follow-ups when the viewer is a manager.
 *
 * Pay opens the NORMAL payment modal prefilled with exactly the row's
 * uncovered due (today + overdue, pending-covered part excluded). The
 * payment goes pending approval as usual; a pending payment already
 * counts as collected on the guest — it is never charged twice.
 */
export const CollectionListModal: React.FC<{
  open: boolean;
  lang: Lang;
  baseCurrency: string;
  onClose: () => void;
  onPaid: () => void;
  /** Manager-only: the trusted / pay-later follow-up section is a
      manager follow-up, never a receptionist collection list — trusted
      bookings must NOT appear in the receptionist's list at all. */
  isManager?: boolean;
}> = ({ open, lang, baseCurrency, onClose, onPaid, isManager = false }) => {
  const ar = lang === 'ar';
  const [data, setData] = useState<CollectionsMonitorData | null>(null);
  const [payRow, setPayRow] = useState<CollectionRow | null>(null);
  const [containers, setContainers] = useState<ContainerOption[]>([]);

  const load = async () => {
    try {
      const d = await apiFetch<CollectionsMonitorData>('/api/collections/monitor');
      setData(d);
    } catch {
      setData(null);
    }
  };

  useEffect(() => {
    if (!open) return;
    load();
    fetchContainers().then(setContainers).catch(() => setContainers([]));
  }, [open ]);

  if (!open) return null;

  const rows = data?.rows || [];
  const pendingRows = data?.pendingRows || [];
  const followUps = data?.followUpRows || [];
  const m = data?.monitor;

  return (
    <div className="fixed inset-0 bg-black/55 backdrop-blur-xs z-50 flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-2xl max-h-[88dvh] flex flex-col shadow-2xl">
        <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-[#0d2a45] text-[#c9a227]">
              <BellRing className="h-4 w-4" />
            </span>
            <div>
              <h3 className="font-extrabold text-base text-slate-900 dark:text-white">
                {ar ? 'غرف عليها تحصيل النهاردة' : 'Rooms with collection due today'}
              </h3>
              <p className="text-xs text-slate-500">
                {data
                  ? ar
                    ? `مستحق اليوم ${fmtMoney(m?.expectedToday || 0, baseCurrency)} • متأخر ${fmtMoney(m?.overdueTotal || 0, baseCurrency)} — تظهر نافذة التذكير ${data.frequencyLabelAr} (يحددها المدير من الإعدادات)`
                    : `Due today ${fmtMoney(m?.expectedToday || 0, baseCurrency)} • overdue ${fmtMoney(m?.overdueTotal || 0, baseCurrency)} — reminder window appears ${data.frequencyLabelEn} (set by management in Settings)`
                  : ar
                    ? 'جاري التحميل...'
                    : 'Loading...'}
              </p>
            </div>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-4 overflow-y-auto flex-1 space-y-2">
          {rows.length === 0 && (
            <div className="p-6 text-center text-sm text-slate-500">
              {ar ? '✓ لا توجد غرف عليها تحصيل اليوم' : '✓ No rooms with collection due today'}
            </div>
          )}
          {rows.map((row) => (
            <div
              key={row.stayId}
              className="flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-700 px-3 py-2.5 text-xs"
            >
              <span className="shrink-0 rounded-lg bg-[#0d2a45]/5 dark:bg-amber-950/30 px-2 py-1 text-sm font-extrabold text-[#0d2a45] dark:text-amber-300">
                #{row.roomNumber}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate font-bold">{guestDisplayName(row, ar)}</div>
                <div className="text-[11px] text-slate-500">
                  {row.bookingNumber} • {row.checkInDate} → {row.checkOutDate}
                  {row.overdue > 0.005 && (
                    <span className="text-rose-600 font-bold">
                      {' • '}
                      {ar ? `متأخر ${row.daysLate} ${row.daysLate === 1 ? 'يوم' : 'أيام'}` : `${row.daysLate}d late`}
                    </span>
                  )}
                </div>
              </div>
              <div className="shrink-0 text-end">
                <div className="font-extrabold text-slate-900 dark:text-white">{fmtMoney(row.totalDue, row.currency)}</div>
                <div className="text-[11px] text-slate-500">
                  {row.dueToday > 0.005
                    ? ar
                      ? `اليوم ${fmtMoney(row.dueToday, row.currency)}`
                      : `Today ${fmtMoney(row.dueToday, row.currency)}`
                    : ar
                      ? `متأخر ${fmtMoney(row.overdue, row.currency)}`
                      : `Overdue ${fmtMoney(row.overdue, row.currency)}`}
                </div>
                {(row.pendingAmount || 0) > 0.005 && (
                  <div className="text-[11px] font-bold text-amber-600 dark:text-amber-400">
                    {ar ? `معلّق ${fmtMoney(row.pendingAmount || 0, row.currency)}` : `Pending ${fmtMoney(row.pendingAmount || 0, row.currency)}`}
                  </div>
                )}
              </div>
              <button
                type="button"
                onClick={() => setPayRow(row)}
                className="shrink-0 cursor-pointer rounded-lg px-3.5 py-2 text-xs font-extrabold text-slate-950"
                style={{ background: '#c9a227' }}
              >
                {ar ? 'ادفع' : 'Pay'}
              </button>
            </div>
          ))}

          {/* Awaiting confirmation — visible, NOT a collection list, NO
              pay button: these guests already paid; the money waits for
              the manager's confirmation. */}
          {pendingRows.length > 0 && (
            <div className="pt-2">
              <div className="text-xs font-extrabold text-amber-700 dark:text-amber-300 mb-1.5">
                {ar ? `بانتظار التأكيد (${pendingRows.length}) — تم التحصيل، ولا يُحصَّل مرة ثانية` : `Awaiting confirmation (${pendingRows.length}) — already collected, never charged twice`}
              </div>
              {pendingRows.map((row) => (
                <div
                  key={row.stayId}
                  className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/60 dark:border-amber-800 dark:bg-amber-950/20 px-3 py-2.5 text-xs mb-1.5"
                >
                  <span className="shrink-0 rounded-lg bg-amber-100 dark:bg-amber-900/40 px-2 py-1 text-sm font-extrabold text-amber-800 dark:text-amber-300">
                    #{row.roomNumber}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-bold">{guestDisplayName(row, ar)}</div>
                    <div className="text-[11px] text-slate-500">
                      {row.bookingNumber} • {row.checkInDate} → {row.checkOutDate}
                    </div>
                  </div>
                  <div className="shrink-0 text-end">
                    <div className="font-extrabold text-amber-700 dark:text-amber-300">{fmtMoney(row.pendingAmount ?? row.totalDue, row.currency)}</div>
                    <div className="text-[11px] font-bold text-amber-600 dark:text-amber-400">
                      {ar ? 'بانتظار التأكيد' : 'Awaiting confirmation'}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Manager follow-up — trusted / pay-later guests (never a
              collection nag; their balance stays due and visible).
              Manager-only: the receptionist never sees trusted bookings
              in his collection list. */}
          {isManager && followUps.length > 0 && (
            <div className="pt-2">
              <div className="text-xs font-extrabold text-slate-700 dark:text-slate-300 mb-1.5">
                {ar ? 'متابعة المدير — دفع آجل / ضيوف موثوقون' : 'Manager follow-up — pay later / trusted guests'}
              </div>
              {followUps.map((f) => (
                <div
                  key={f.bookingId}
                  className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/60 dark:border-amber-800 dark:bg-amber-950/20 px-3 py-2.5 text-xs mb-1.5"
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
                  <div className="shrink-0 text-end font-extrabold text-slate-900 dark:text-white">
                    {fmtMoney(Math.max(0, f.balanceDue - (f.pendingAmount || 0)), f.currency)}
                  </div>
                  {(f.pendingAmount || 0) > 0.005 && (
                    <span className="shrink-0 rounded-full bg-amber-100 dark:bg-amber-900/40 px-2 py-0.5 text-[10px] font-extrabold text-amber-700 dark:text-amber-300">
                      {ar ? `معلّق ${fmtMoney(f.pendingAmount || 0, f.currency)}` : `Pending ${fmtMoney(f.pendingAmount || 0, f.currency)}`}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 flex items-center justify-between">
          <span className="text-[11px] text-slate-500">
            {ar
              ? 'الدفعة المعلّقة تُحسب مدفوعة على حساب النزيل — التأكيد خطوة داخلية، ولا تُحصَّل مرتين.'
              : 'A pending payment already counts as collected on the guest — confirmation is an internal step, never charged twice.'}
          </span>
          <button onClick={onClose} className="btn-secondary text-xs cursor-pointer">
            {ar ? 'إغلاق' : 'Close'}
          </button>
        </div>
      </div>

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
            onPaid();
          }}
        />
      )}
    </div>
  );
};
