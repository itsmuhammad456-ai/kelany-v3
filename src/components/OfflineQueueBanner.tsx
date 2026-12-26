import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, RefreshCw, Trash2, WifiOff, X } from 'lucide-react';
import { offlineQueue, type OfflineOp } from '../lib/offlineQueue';
import { discardOfflineOp, syncOfflineQueueNow } from '../lib/api';
import { HelpTip } from './HelpTip';

/**
 * بانر وضع عدم الاتصال + قائمة العمليات المحفوظة (popup modal).
 * Visible when offline OR the queue is non-empty (incl. conflicts
 * waiting for a human decision). Auto-syncs on reconnect and every
 * 20s while ops remain (the queue itself enforces backoff).
 */
export const OfflineQueueBanner: React.FC<{ online: boolean; lang: 'ar' | 'en' }> = ({ online, lang }) => {
  const ar = lang === 'ar';
  const [ops, setOps] = useState<OfflineOp[]>([]);
  const [open, setOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [note, setNote] = useState('');

  const refresh = useCallback(() => { void offlineQueue.list().then(setOps); }, []);
  const sync = useCallback(async () => {
    setSyncing(true);
    try {
      const s = await syncOfflineQueueNow();
      if (s.synced > 0) setNote(ar ? `اتزامنت ${s.synced} عملية بنجاح` : `${s.synced} operation(s) synced`);
      else if (s.conflicts > 0) setNote(ar ? 'في عملية متعارضة محتاجة قرارك — افتح القائمة' : 'A conflict needs your decision');
    } catch { /* queue keeps ops; next tick retries */ }
    finally { setSyncing(false); refresh(); }
  }, [ar, refresh]);

  useEffect(() => {
    refresh();
    const unsub = offlineQueue.subscribe(refresh);
    const onOnline = () => { void sync(); };
    window.addEventListener('online', onOnline);
    const timer = window.setInterval(() => {
      void offlineQueue.list().then((l) => {
        if (l.some((o) => o.status === 'queued') && navigator.onLine) void sync();
      });
    }, 20_000);
    // App opened with a leftover queue and already online: sync now.
    if (navigator.onLine) void sync();
    return () => { unsub(); window.removeEventListener('online', onOnline); window.clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const conflicts = ops.filter((o) => o.status !== 'queued').length;
  if (online && ops.length === 0 && !note) return null;

  const statusAr = (o: OfflineOp) =>
    o.status === 'queued' ? 'محفوظة — مستنية المزامنة'
      : o.status === 'conflict' ? 'تعارض — محتاجة قرار'
        : 'مرفوضة من الخادم — محتاجة قرار';

  return (
    <>
      <div className={`no-print shrink-0 px-4 py-2 text-xs font-semibold flex items-center justify-center gap-2 flex-wrap ${conflicts ? 'bg-amber-500 text-white' : online ? 'bg-sky-700 text-white' : 'bg-rose-600 text-white'}`}>
        <WifiOff className="w-4 h-4 shrink-0" />
        <span>
          {!online
            ? (ar ? 'غير متصل — العمليات محفوظة وهتتزامن' : 'Offline — operations are saved and will sync')
            : conflicts
              ? (ar ? `في ${conflicts} عملية محتاجة قرارك قبل ما تكمل` : `${conflicts} operation(s) need your decision`)
              : (ar ? 'الاتصال رجع — جاري مزامنة العمليات المحفوظة' : 'Back online — syncing saved operations')}
          {ops.length > 0 && (ar ? ` (${ops.length} عملية محفوظة)` : ` (${ops.length} saved)`)}
          {note && ` — ${note}`}
        </span>
        <HelpTip text={ar
          ? 'لو الاتصال قطع، الحجز والدفع بيتحفظوا على الجهاز ده بس، وبيتبعتوا للخادم تلقائيًا أول ما الاتصال يرجع — من غير ما يتكرروا. لو الغرفة اتحجزت في النص، العملية بتفضل هنا كتعارض لحد ما تقرر: إعادة محاولة أو حذف.'
          : 'Offline bookings/payments are saved on this device and sync automatically, never duplicated. Conflicts wait here for your decision.'} />
        {ops.length > 0 && (
          <button onClick={() => setOpen(true)} className="underline font-extrabold cursor-pointer">
            {ar ? 'عرض العمليات المحفوظة' : 'View saved operations'}
          </button>
        )}
        {online && ops.some((o) => o.status === 'queued') && (
          <button onClick={() => void sync()} disabled={syncing} className="underline font-extrabold cursor-pointer disabled:opacity-60">
            {syncing ? (ar ? 'جاري المزامنة…' : 'Syncing…') : (ar ? 'مزامنة الآن' : 'Sync now')}
          </button>
        )}
        {note && ops.length === 0 && (
          <button onClick={() => setNote('')} aria-label={ar ? 'إغلاق' : 'Close'} className="cursor-pointer"><X className="w-4 h-4" /></button>
        )}
      </div>

      {open && (
        <div className="fixed inset-0 bg-black/55 z-[70] flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-700 w-full max-w-lg max-h-[90vh] flex flex-col shadow-2xl text-slate-900 dark:text-slate-100">
            <div className="px-5 py-3 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
              <h3 className="font-extrabold text-base flex items-center gap-2">
                {ar ? 'العمليات المحفوظة دون اتصال' : 'Saved offline operations'}
                <HelpTip text={ar ? 'كل عملية هنا لسه ما اتأكدتش من الخادم. «إعادة المحاولة» تبعتها تاني، و«حذف» يلغيها نهائيًا من الجهاز — الحذف قرارك إنت أو المدير، ومفيش حاجة بتتحذف لوحدها.' : 'Nothing here is server-confirmed yet. Retry resends; delete discards — your decision only.'} />
              </h3>
              <button onClick={() => setOpen(false)} aria-label={ar ? 'إغلاق' : 'Close'} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"><X className="w-5 h-5" /></button>
            </div>
            <div className="p-4 space-y-2 overflow-y-auto">
              {ops.length === 0 && <p className="text-sm text-slate-500">{ar ? 'مفيش عمليات محفوظة — كله اتزامن.' : 'No saved operations — all synced.'}</p>}
              {ops.map((o) => (
                <div key={o.id} className={`rounded-xl border p-3 text-sm ${o.status === 'queued' ? 'border-slate-200 dark:border-slate-700' : 'border-amber-400 bg-amber-50 dark:bg-amber-950/30'}`}>
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="font-bold">{o.labelAr}</span>
                    <span className={`text-[11px] font-extrabold px-2 py-0.5 rounded-full ${o.status === 'queued' ? 'bg-sky-100 text-sky-800 dark:bg-sky-900/50 dark:text-sky-200' : 'bg-amber-200 text-amber-900'}`}>
                      {o.status !== 'queued' && <AlertTriangle className="w-3 h-3 inline me-1" />}{statusAr(o)}
                    </span>
                  </div>
                  <div className="text-[11px] text-slate-500 mt-1">
                    {ar ? 'اتحفظت' : 'Saved'} {new Date(o.createdAt).toLocaleString(ar ? 'ar-EG' : 'en-GB')}
                    {o.attempts > 0 && (ar ? ` — محاولات المزامنة: ${o.attempts}` : ` — attempts: ${o.attempts}`)}
                  </div>
                  {o.errorAr && <div className="text-xs font-semibold text-amber-800 dark:text-amber-200 mt-1">{o.errorAr}</div>}
                  {o.status !== 'queued' && (
                    <div className="flex gap-2 mt-2">
                      <button
                        onClick={() => void offlineQueue.requeue(o.id).then(() => sync())}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-sky-600 text-white text-xs font-bold cursor-pointer"
                      ><RefreshCw className="w-3.5 h-3.5" />{ar ? 'إعادة المحاولة' : 'Retry'}</button>
                      <button
                        onClick={() => {
                          if (window.confirm(ar ? `حذف «${o.labelAr}» نهائيًا من الجهاز؟ العملية دي مش هتوصل الخادم أبدًا.` : `Permanently discard “${o.labelAr}”? It will never reach the server.`)) {
                            void discardOfflineOp(o.id).then(refresh);
                          }
                        }}
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-rose-600 text-white text-xs font-bold cursor-pointer"
                      ><Trash2 className="w-3.5 h-3.5" />{ar ? 'حذف العملية' : 'Discard'}</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
            <div className="px-5 py-3 border-t border-slate-200 dark:border-slate-800 flex justify-end gap-2">
              <button onClick={() => void sync()} disabled={syncing || !online} className="px-4 py-2 rounded-xl bg-emerald-600 text-white text-sm font-bold cursor-pointer disabled:opacity-50">
                {syncing ? (ar ? 'جاري المزامنة…' : 'Syncing…') : (ar ? 'مزامنة الآن' : 'Sync now')}
              </button>
              <button onClick={() => setOpen(false)} className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 text-sm font-bold cursor-pointer">{ar ? 'إغلاق' : 'Close'}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
