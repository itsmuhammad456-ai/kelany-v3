import React, { useCallback, useEffect, useState } from 'react';
import { MessageCircle, Send, SkipForward, RefreshCw, CheckCircle2, Clock3, Ban } from 'lucide-react';
import type { Lang, UserSession } from '../types';
import { apiFetch } from '../lib/api';
import { InfoBang } from '../components/WhatsAppPanel';

interface QueueRow {
  id: number;
  bookingId: number;
  bookingNumber: string;
  guestName: string;
  templateCode: string;
  templateNameAr: string;
  phone: string;
  messageBody: string;
  status: 'PENDING' | 'SENT' | 'SKIPPED';
  skipReason: string;
  scheduledFor: string;
  waLink: string | null;
  sentByName: string;
  sentAt: string | null;
  createdAt: string;
}

const FILTERS = [
  { id: 'PENDING', ar: 'بانتظار الإرسال', en: 'Pending' },
  { id: 'SENT', ar: 'أُرسلت', en: 'Sent' },
  { id: 'SKIPPED', ar: 'متخطاة', en: 'Skipped' },
  { id: '', ar: 'الكل', en: 'All' }
] as const;

/**
 * Guest WhatsApp queue — receptionist one-tap send.
 * Rows generate automatically (booking confirmed / pre-arrival /
 * after departure); tapping «إرسال واتساب» opens WhatsApp with the
 * message prefilled AND logs the row SENT. Nothing sends itself.
 */
export const WhatsAppPage: React.FC<{ lang: Lang; user: UserSession; refreshSignal: number }> = ({
  lang,
  user,
  refreshSignal
}) => {
  const ar = lang === 'ar';
  const canSend = user.permissions?.includes('whatsapp.send');
  const [filter, setFilter] = useState<string>('PENDING');
  const [rows, setRows] = useState<QueueRow[]>([]);
  const [total, setTotal] = useState(0);
  const [pendingDue, setPendingDue] = useState(0);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [rowMsg, setRowMsg] = useState<Record<number, string>>({});
  const PER_PAGE = 25;

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      // Generate any pre-arrival reminders that became due (idempotent
      // server-side) so the desk never waits on the cron cadence.
      await apiFetch('/api/whatsapp/queue/generate-due', { method: 'POST', body: '{}' }).catch(() => undefined);
      const q = new URLSearchParams({
        status: filter,
        limit: String(PER_PAGE),
        offset: String(page * PER_PAGE)
      });
      if (filter === 'PENDING') q.set('dueOnly', '1');
      const r = await apiFetch<{ rows: QueueRow[]; total: number; pendingDue: number }>(
        `/api/whatsapp/queue?${q.toString()}`
      );
      setRows(r.rows || []);
      setTotal(r.total || 0);
      setPendingDue(r.pendingDue || 0);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, [filter, page]);

  useEffect(() => {
    void load();
  }, [load, refreshSignal]);

  const markSent = async (row: QueueRow) => {
    // The wa.me link opens in a new tab from the anchor itself; this
    // only logs SENT. A failure is shown beside the button.
    try {
      await apiFetch(`/api/whatsapp/queue/${row.id}/sent`, { method: 'POST', body: '{}' });
      setRowMsg((m) => ({ ...m, [row.id]: ar ? 'تم تسجيلها مرسلة ✓' : 'Logged as sent ✓' }));
      void load();
    } catch (e) {
      setRowMsg((m) => ({ ...m, [row.id]: (e as Error).message }));
    }
  };

  const skip = async (row: QueueRow) => {
    try {
      await apiFetch(`/api/whatsapp/queue/${row.id}/skip`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'تخطي يدوي من الاستقبال' })
      });
      void load();
    } catch (e) {
      setRowMsg((m) => ({ ...m, [row.id]: (e as Error).message }));
    }
  };

  const statusBadge = (row: QueueRow) =>
    row.status === 'SENT' ? (
      <span className="px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 text-[10px] font-extrabold flex items-center gap-1">
        <CheckCircle2 className="w-3 h-3" /> {ar ? 'أُرسلت' : 'Sent'}
        {row.sentByName ? ` — ${row.sentByName}` : ''}
      </span>
    ) : row.status === 'SKIPPED' ? (
      <span className="px-2 py-0.5 rounded-full bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300 text-[10px] font-extrabold flex items-center gap-1">
        <Ban className="w-3 h-3" /> {ar ? 'متخطاة' : 'Skipped'}
      </span>
    ) : (
      <span className="px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300 text-[10px] font-extrabold flex items-center gap-1">
        <Clock3 className="w-3 h-3" /> {ar ? 'بانتظار الإرسال' : 'Pending'}
      </span>
    );

  return (
    <div className="h-full overflow-y-auto p-3 sm:p-4 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <MessageCircle className="w-6 h-6 text-emerald-600" />
        <h1 className="text-lg font-extrabold">{ar ? 'رسائل واتساب للنزلاء' : 'Guest WhatsApp Messages'}</h1>
        <InfoBang
          text={
            ar
              ? 'الرسائل تتجهز هنا تلقائيًا: تأكيد عند حجز مؤكد، تذكير قبل الوصول بيوم، وشكر بعد المغادرة. الإرسال بضغطة واحدة منك: الزر يفتح واتساب والرسالة مكتوبة جاهزة، وأنت تضغط إرسال داخل واتساب — النظام لا يرسل شيئًا بنفسه ولا توجد خدمة مدفوعة. كل رسالة مسجلة هنا: أُرسلت، أو بانتظار الإرسال، أو متخطاة مع سببها (مثلًا لا يوجد رقم هاتف للنزيل). القوالب تُعدَّل من الإعدادات ← واتساب النزلاء.'
              : 'Messages are prepared here automatically: confirmation on a confirmed booking, a reminder the day before arrival, and thanks after departure. Sending is one tap by you: the button opens WhatsApp prefilled and you press send there — the system sends nothing itself and there is no paid service. Every message is logged: sent, pending, or skipped with its reason. Templates live in Settings.'
          }
        />
        {pendingDue > 0 && (
          <span className="px-2.5 py-1 rounded-full bg-emerald-600 text-white text-[11px] font-extrabold">
            {pendingDue} {ar ? 'رسالة جاهزة للإرسال' : 'ready to send'}
          </span>
        )}
        <button
          onClick={() => void load()}
          className="ms-auto px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs font-bold flex items-center gap-1.5 hover:border-emerald-400"
        >
          <RefreshCw className="w-3.5 h-3.5" /> {ar ? 'تحديث' : 'Refresh'}
        </button>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {FILTERS.map((f) => (
          <button
            key={f.id || 'all'}
            onClick={() => {
              setFilter(f.id);
              setPage(0);
            }}
            className={`px-3 py-1.5 rounded-full text-xs font-bold ${
              filter === f.id
                ? 'bg-slate-900 text-white dark:bg-emerald-500 dark:text-slate-950'
                : 'bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700'
            }`}
          >
            {ar ? f.ar : f.en}
          </button>
        ))}
      </div>

      {error && <div className="rounded-xl bg-rose-50 dark:bg-rose-950 text-rose-700 dark:text-rose-300 text-xs font-bold p-3">{error}</div>}
      {loading && <div className="text-sm text-slate-500 p-4">{ar ? 'جاري التحميل...' : 'Loading...'}</div>}
      {!loading && rows.length === 0 && (
        <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-6 text-center text-sm text-slate-500">
          {filter === 'PENDING'
            ? ar
              ? 'لا توجد رسائل بانتظار الإرسال — كل شيء مرسل أو لا حجوزات جديدة بعد.'
              : 'Nothing pending.'
            : ar
              ? 'لا توجد رسائل هنا بعد.'
              : 'No messages here yet.'}
        </div>
      )}

      <div className="grid gap-3 lg:grid-cols-2">
        {rows.map((row) => (
          <div key={row.id} className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-3 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-extrabold text-sm">{row.templateNameAr}</span>
              {statusBadge(row)}
              <span className="text-[11px] text-slate-500 font-mono" dir="ltr">{row.bookingNumber}</span>
              <span className="text-xs font-bold">{row.guestName}</span>
            </div>
            <pre className="whitespace-pre-wrap text-xs leading-relaxed font-sans rounded-xl bg-emerald-50/70 dark:bg-emerald-950/40 p-2.5">
              {row.messageBody}
            </pre>
            {row.status === 'SKIPPED' && row.skipReason && (
              <div className="text-[11px] font-bold text-rose-600">{row.skipReason}</div>
            )}
            {row.status === 'PENDING' && canSend && (
              <div className="flex flex-wrap items-center gap-2">
                {row.waLink ? (
                  <a
                    href={row.waLink}
                    target="_blank"
                    rel="noreferrer"
                    onClick={() => void markSent(row)}
                    className="px-4 py-2 rounded-xl bg-emerald-600 text-white text-xs font-extrabold flex items-center gap-1.5 hover:bg-emerald-500"
                  >
                    <Send className="w-4 h-4" /> {ar ? 'إرسال واتساب' : 'Send WhatsApp'}
                  </a>
                ) : (
                  <span className="text-[11px] font-bold text-rose-600">
                    {ar ? 'لا يوجد رقم واتساب صالح — راجع رقم النزيل' : 'No valid WhatsApp number'}
                  </span>
                )}
                <button
                  onClick={() => void skip(row)}
                  className="px-3 py-2 rounded-xl bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-xs font-bold flex items-center gap-1 hover:border-rose-400"
                >
                  <SkipForward className="w-3.5 h-3.5" /> {ar ? 'تخطي' : 'Skip'}
                </button>
                {rowMsg[row.id] && (
                  <span className={`text-[11px] font-bold ${rowMsg[row.id].includes('✓') ? 'text-emerald-600' : 'text-rose-600'}`}>
                    {rowMsg[row.id]}
                  </span>
                )}
              </div>
            )}
          </div>
        ))}
      </div>

      {total > PER_PAGE && (
        <div className="flex items-center gap-2 justify-center text-xs font-bold">
          <button
            disabled={page === 0}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
            className="px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border disabled:opacity-40"
          >
            {ar ? 'السابق' : 'Previous'}
          </button>
          <span>
            {page + 1} / {Math.ceil(total / PER_PAGE)}
          </span>
          <button
            disabled={(page + 1) * PER_PAGE >= total}
            onClick={() => setPage((p) => p + 1)}
            className="px-3 py-1.5 rounded-lg bg-white dark:bg-slate-900 border disabled:opacity-40"
          >
            {ar ? 'التالي' : 'Next'}
          </button>
        </div>
      )}
    </div>
  );
};
