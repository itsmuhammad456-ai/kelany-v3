import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Lock, MoonStar, RotateCcw, X } from 'lucide-react';
import type { HotelProperty, UserSession } from '../types';
import { apiFetch, ApiError } from '../lib/api';
import { fmtMoney } from '../i18n';

// ===== إقفال اليوم الليلي (Night Audit, migration 071) =====
// Arabic-only page: day review (revenue, dues, pending, cash per
// container, arrivals/departures/no-shows, occupancy), checklist,
// manager sign-off close, manager-only reopen with reason. All
// confirmations are popup modals; «!» explains the page.

interface Check { code: string; labelAr: string; ok: boolean; level: 'hard' | 'soft' | 'warn'; detailAr: string }
interface Review {
  date: string; today: string; baseCurrency: string;
  status: 'OPEN' | 'CLOSED' | 'REOPENED';
  close: { closed_by_name?: string | null; closed_at: string | null; reopened_by_name?: string | null; reopen_reason: string; override_reason: string } | null;
  revenue: {
    roomNightByCurrency: Array<{ currency: string; rooms: number; amount: number }>;
    folioByType: Array<{ chargeType: string; currency: string; count: number; amount: number }>;
    folioTotalByCurrency: Array<{ currency: string; amount: number }>;
  };
  collected: {
    byMethod: Array<{ method: string; direction: string; currency: string; count: number; amount: number }>;
    inboundByCurrency: Array<{ currency: string; amount: number }>;
    refundByCurrency: Array<{ currency: string; amount: number }>;
    expensesBySection: Array<{ section: string; currency: string; count: number; amount: number }>;
  };
  pending: {
    paymentsCount: number; approvalsCount: number;
    byCurrency: Array<{ currency: string; count: number; amount: number }>;
    items: Array<{ paymentNumber: string; direction: string; amount: number; currency: string; method: string; createdAt: string; bookingNumber: string | null }>;
  };
  dues: {
    byCurrency: Array<{ currency: string; bookings: number; balanceDue: number; guestDue: number; pendingCovered: number }>;
    items: Array<{ bookingId: number; bookingNumber: string; roomNumber: string | null; guestName: string | null; currency: string; balanceDue: number; guestDue: number; pendingCovered: number }>;
  };
  containers: Array<{ id: number; code: string; nameAr: string; kind: string; currency: string; currentBalance: number; todayIn: number; todayOut: number; todayNet: number }>;
  movement: {
    arrivals: Array<{ roomNumber: string; guestName: string | null; status: string; bookingNumber: string }>;
    departures: Array<{ roomNumber: string; guestName: string | null; status: string; bookingNumber: string }>;
    noShows: Array<{ roomNumber: string; guestName: string | null; bookingNumber: string }>;
    arrivalsPending: number; departuresPending: number;
  };
  occupancy: { totalRooms: number; occupiedRooms: number; inHouseRooms: number; occupancyPct: number; adr: number; revPar: number };
  checks: Check[];
  canClose: boolean;
  requiresOverride: boolean;
}
interface HistoryRow {
  id: number; audit_date: string; status: string; revenue_total: number; collected_total: number;
  pending_total: number; dues_total: number; occupancy_pct: number;
  closed_by_name?: string | null; closed_at: string | null; reopen_reason: string;
}

const CHARGE_AR: Record<string, string> = {
  ROOM: 'غرف', BUFFET: 'بوفيه', POS: 'نقطة بيع', LAUNDRY: 'لاندري', TOUR: 'رحلات',
  EXTRA: 'إضافي', TAX: 'ضريبة', SERVICE_CHARGE: 'خدمة', DISCOUNT: 'خصم',
  ADJUSTMENT: 'تسوية', CANCELLATION_FEE: 'رسوم إلغاء'
};
const METHOD_AR: Record<string, string> = {
  CASH: 'نقدي', CARD: 'بطاقة', WALLET: 'محفظة', BANK_TRANSFER: 'تحويل بنكي', CHEQUE: 'شيك', CORPORATE_AR: 'حساب شركة'
};
const SECTION_AR: Record<string, string> = { BUFFET: 'بوفيه', OPERATIONS: 'تشغيل', FIXED: 'ثابت' };
const STATUS_AR: Record<string, string> = { OPEN: 'مفتوح', CLOSED: 'مقفول 🔒', REOPENED: 'أُعيد فتحه' };

const CONFIRMATIONS = [
  { key: 'cashCounted', label: 'عدّيت النقدية في الحاويات وطابقتها مع الأرصدة الظاهرة' },
  { key: 'arrivalsReviewed', label: 'راجعت الوصول والمغادرة وعدم الحضور (No-show)' },
  { key: 'duesReviewed', label: 'راجعت المستحقات المفتوحة على النزلاء' }
] as const;

interface Props { user: UserSession; property: HotelProperty | null; refreshSignal: number }

export const NightAuditPage: React.FC<Props> = ({ user, property, refreshSignal }) => {
  const perms = new Set(user.permissions || []);
  const canClose = perms.has('night_audit.close');
  const isManager = user.roleCode === 'HOTEL_MANAGER' || user.roleCode === 'SYSTEM_ADMIN';
  const [date, setDate] = useState('');
  const [review, setReview] = useState<Review | null>(null);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [helpOpen, setHelpOpen] = useState(false);
  const [closeOpen, setCloseOpen] = useState(false);
  const [reopenOpen, setReopenOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmations, setConfirmations] = useState<Record<string, boolean>>({});
  const [overrideReason, setOverrideReason] = useState('');
  const [notes, setNotes] = useState('');
  const [reopenReason, setReopenReason] = useState('');
  const [modalError, setModalError] = useState('');

  const load = useCallback(async (d?: string) => {
    setLoading(true);
    try {
      const [rev, hist] = await Promise.all([
        apiFetch<{ review: Review }>(`/api/night-audit/review${d ? `?date=${d}` : ''}`),
        apiFetch<{ history: HistoryRow[] }>('/api/night-audit/history?limit=14')
      ]);
      setReview(rev.review);
      setDate(rev.review.date);
      setHistory(hist.history || []);
      setError('');
    } catch (e) {
      setError(e instanceof ApiError ? e.message : 'تعذر تحميل مراجعة اليوم — حاول تاني');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(date || undefined); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [refreshSignal]);

  const base = review?.baseCurrency || property?.currency || 'EGP';
  const baseOf = (rows: Array<{ currency: string; amount: number }>) =>
    rows.filter((r) => r.currency === base).reduce((n, r) => n + r.amount, 0);
  const allConfirmed = CONFIRMATIONS.every((c) => confirmations[c.key]);

  const doClose = async () => {
    if (!review) return;
    setBusy(true); setModalError('');
    try {
      await apiFetch('/api/night-audit/close', {
        method: 'POST', idempotent: true,
        body: JSON.stringify({ date: review.date, confirmations, overrideReason: overrideReason.trim(), notes: notes.trim() })
      });
      setCloseOpen(false);
      setNotice(`تم إقفال يوم ${review.date} بتوقيعك — اليوم مقفول الآن، والتصحيح بعكس العملية فقط.`);
      setConfirmations({}); setOverrideReason(''); setNotes('');
      await load(review.date);
    } catch (e) {
      setModalError(e instanceof ApiError ? e.message : 'فشل الإقفال — لم يتم الحفظ');
    } finally { setBusy(false); }
  };

  const doReopen = async () => {
    if (!review) return;
    setBusy(true); setModalError('');
    try {
      await apiFetch('/api/night-audit/reopen', {
        method: 'POST', idempotent: true,
        body: JSON.stringify({ date: review.date, reason: reopenReason.trim() })
      });
      setReopenOpen(false);
      setNotice(`أُعيد فتح يوم ${review.date} — السبب مسجّل في التدقيق. أقفله من جديد بعد التصحيح.`);
      setReopenReason('');
      await load(review.date);
    } catch (e) {
      setModalError(e instanceof ApiError ? e.message : 'فشلت إعادة الفتح — لم يتم الحفظ');
    } finally { setBusy(false); }
  };

  const card = 'rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3';
  const title = 'text-sm font-extrabold mb-2 flex items-center gap-1.5';

  return (
    <div dir="rtl" className="h-full overflow-y-auto p-3 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-lg font-extrabold flex items-center gap-2">
          <MoonStar className="w-5 h-5 text-indigo-600" /> إقفال اليوم الليلي
        </h1>
        <button
          type="button" onClick={() => setHelpOpen(true)} aria-label="شرح الصفحة"
          className="w-6 h-6 rounded-full bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300 font-extrabold text-sm leading-none"
        >!</button>
        <input
          type="date" value={date} max={review?.today}
          onChange={(e) => { setDate(e.target.value); void load(e.target.value); }}
          className="rounded-lg border border-slate-300 dark:border-slate-600 bg-transparent px-2 py-1 text-sm font-bold"
        />
        {review && (
          <span className={`px-2 py-1 rounded-full text-xs font-extrabold ${review.status === 'CLOSED' ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300' : review.status === 'REOPENED' ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300' : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'}`}>
            {STATUS_AR[review.status]}
            {review.status === 'CLOSED' && review.close?.closed_by_name ? ` — ${review.close.closed_by_name}` : ''}
          </span>
        )}
        <div className="ms-auto flex gap-2">
          {review?.status === 'CLOSED' && canClose && isManager && (
            <button type="button" onClick={() => { setModalError(''); setReopenOpen(true); }}
              className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-sm font-bold flex items-center gap-1">
              <RotateCcw className="w-4 h-4" /> إعادة فتح اليوم
            </button>
          )}
          {review && review.status !== 'CLOSED' && canClose && (
            <button type="button" disabled={!review.canClose || !allConfirmed}
              onClick={() => { setModalError(''); setCloseOpen(true); }}
              className="px-3 py-1.5 rounded-lg bg-indigo-700 hover:bg-indigo-600 disabled:opacity-40 text-white text-sm font-bold flex items-center gap-1">
              <Lock className="w-4 h-4" /> إقفال اليوم وتوقيع المدير
            </button>
          )}
        </div>
      </div>

      {notice && <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200 px-3 py-2 text-sm font-bold">{notice}</div>}
      {error && <div className="rounded-xl bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 px-3 py-2 text-sm font-bold">{error}</div>}
      {loading && !review && <div className="text-sm font-bold text-slate-400 py-10 text-center">جاري تحميل مراجعة اليوم…</div>}

      {review && (
        <>
          {/* KPI strip */}
          <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-2">
            {[
              { label: 'إيراد الليلة (غرف)', value: fmtMoney(baseOf(review.revenue.roomNightByCurrency), base) },
              { label: 'رسوم الفواتير اليوم', value: fmtMoney(baseOf(review.revenue.folioTotalByCurrency), base) },
              { label: 'محصّل معتمد اليوم', value: fmtMoney(baseOf(review.collected.inboundByCurrency), base) },
              { label: 'معلّق (لا يُحسب محصّلًا)', value: `${review.pending.paymentsCount} دفعة • ${fmtMoney(baseOf(review.pending.byCurrency), base)}` },
              { label: 'مستحقات مفتوحة', value: fmtMoney(review.dues.byCurrency.filter((d) => d.currency === base).reduce((n, d) => n + d.balanceDue, 0), base) },
              { label: 'الإشغال', value: `${review.occupancy.occupiedRooms}/${review.occupancy.totalRooms} • ${review.occupancy.occupancyPct}٪` }
            ].map((k) => (
              <div key={k.label} className={card}>
                <div className="text-[11px] font-bold text-slate-500">{k.label}</div>
                <div className="text-base font-extrabold mt-0.5">{k.value}</div>
              </div>
            ))}
          </div>

          <div className="grid lg:grid-cols-2 gap-3 items-start">
            {/* Checklist */}
            <div className={card}>
              <div className={title}><CheckCircle2 className="w-4 h-4 text-emerald-600" /> قائمة التحقق قبل الإقفال</div>
              <ul className="space-y-1.5">
                {review.checks.map((c) => (
                  <li key={c.code} className="flex gap-2 text-sm">
                    <span>{c.ok ? '✅' : c.level === 'warn' ? '⚠️' : '❌'}</span>
                    <span><b>{c.labelAr}:</b> <span className="text-slate-600 dark:text-slate-300">{c.detailAr}</span></span>
                  </li>
                ))}
              </ul>
              {review.status !== 'CLOSED' && (
                <div className="mt-3 border-t border-slate-100 dark:border-slate-800 pt-2 space-y-1.5">
                  <div className="text-xs font-extrabold text-slate-500">تأكيدات المدير (لازمة للإقفال):</div>
                  {CONFIRMATIONS.map((c) => (
                    <label key={c.key} className="flex items-center gap-2 text-sm font-bold cursor-pointer">
                      <input type="checkbox" checked={!!confirmations[c.key]}
                        onChange={(e) => setConfirmations((s) => ({ ...s, [c.key]: e.target.checked }))}
                        className="w-4 h-4 accent-indigo-700" />
                      {c.label}
                    </label>
                  ))}
                  {!canClose && <div className="text-xs font-bold text-amber-600">الإقفال نفسه بصلاحية «إقفال اليوم» للمدير — أنت ترى المراجعة فقط.</div>}
                  {canClose && !review.canClose && <div className="text-xs font-bold text-rose-600">فيه مانع صلب فوق (❌) — حِلّه الأول وبعدين أقفِل.</div>}
                  {canClose && review.canClose && !allConfirmed && <div className="text-xs font-bold text-slate-500">علّم على التأكيدات الثلاثة عشان يفعّل زر الإقفال.</div>}
                </div>
              )}
              {review.status === 'CLOSED' && (
                <div className="mt-2 text-xs font-bold text-slate-500">
                  اليوم مقفول: أي تعديل مالي بتاريخه أو قبله مرفوض — التصحيح بعكس العملية فقط، أو إعادة فتح المدير بسبب موثّق.
                  {review.close?.override_reason ? ` سبب تجاوز المعلّقات عند الإقفال: ${review.close.override_reason}` : ''}
                </div>
              )}
              {review.status === 'REOPENED' && review.close?.reopen_reason && (
                <div className="mt-2 text-xs font-bold text-amber-600">أُعيد فتحه بسبب: {review.close.reopen_reason}</div>
              )}
            </div>

            {/* Revenue + collected */}
            <div className={card}>
              <div className={title}>الإيراد والتحصيل</div>
              <div className="text-sm space-y-1">
                {review.revenue.roomNightByCurrency.map((r) => (
                  <div key={r.currency} className="flex justify-between"><span>غرف الليلة ({r.rooms} غرفة)</span><b>{fmtMoney(r.amount, r.currency)}</b></div>
                ))}
                {review.revenue.folioByType.map((r, i) => (
                  <div key={i} className="flex justify-between text-slate-600 dark:text-slate-300">
                    <span>{CHARGE_AR[r.chargeType] || r.chargeType} ×{r.count}</span><span>{fmtMoney(r.amount, r.currency)}</span>
                  </div>
                ))}
                <div className="border-t border-slate-100 dark:border-slate-800 pt-1" />
                {review.collected.byMethod.map((r, i) => (
                  <div key={i} className="flex justify-between">
                    <span>{r.direction === 'REFUND' ? 'استرداد' : r.direction === 'OUTBOUND' ? 'صرف' : 'تحصيل'} {METHOD_AR[r.method] || r.method} ×{r.count}</span>
                    <b>{fmtMoney(r.amount, r.currency)}</b>
                  </div>
                ))}
                {review.collected.expensesBySection.map((r, i) => (
                  <div key={`e${i}`} className="flex justify-between text-slate-600 dark:text-slate-300">
                    <span>مصروفات {SECTION_AR[r.section] || r.section} ×{r.count}</span><span>{fmtMoney(r.amount, r.currency)}</span>
                  </div>
                ))}
                {review.revenue.roomNightByCurrency.length === 0 && review.collected.byMethod.length === 0 && (
                  <div className="text-slate-400 font-bold">لا حركة مسجلة في هذا اليوم بعد.</div>
                )}
              </div>
            </div>

            {/* Pending */}
            <div className={card}>
              <div className={title}><AlertTriangle className="w-4 h-4 text-amber-500" /> المعلّق — بانتظار الاعتماد</div>
              {review.pending.paymentsCount === 0 && review.pending.approvalsCount === 0 ? (
                <div className="text-sm font-bold text-emerald-600">لا شيء معلّق ✅</div>
              ) : (
                <div className="text-sm space-y-1">
                  <div className="font-bold">{review.pending.paymentsCount} دفعة معلّقة • {review.pending.approvalsCount} طلب موافقة معلّق</div>
                  {review.pending.items.map((p) => (
                    <div key={p.paymentNumber} className="flex justify-between text-slate-600 dark:text-slate-300">
                      <span>{p.paymentNumber}{p.bookingNumber ? ` • ${p.bookingNumber}` : ''} • {METHOD_AR[p.method] || p.method}</span>
                      <b>{fmtMoney(p.amount, p.currency)}</b>
                    </div>
                  ))}
                  <div className="text-xs text-slate-500 font-bold">المعلّق لا يدخل المحصّل. الإقفال مع وجوده يحتاج سبب تجاوز مكتوبًا من المدير.</div>
                </div>
              )}
            </div>

            {/* Dues */}
            <div className={card}>
              <div className={title}>المستحقات على النزلاء</div>
              {review.dues.items.length === 0 ? (
                <div className="text-sm font-bold text-emerald-600">لا مستحقات مفتوحة ✅</div>
              ) : (
                <div className="text-sm space-y-1 max-h-56 overflow-y-auto">
                  {review.dues.items.map((d) => (
                    <div key={d.bookingId} className="flex justify-between gap-2">
                      <span>غرفة {d.roomNumber || '—'} • {d.guestName || d.bookingNumber}</span>
                      <span className="text-end">
                        <b>{fmtMoney(d.balanceDue, d.currency)}</b>
                        {d.pendingCovered > 0 && <span className="block text-[11px] text-amber-600 font-bold">منها معلّق {fmtMoney(d.pendingCovered, d.currency)}</span>}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Containers */}
            <div className={card}>
              <div className={title}>النقدية لكل حاوية</div>
              <div className="text-sm space-y-1 max-h-56 overflow-y-auto">
                {review.containers.map((c) => (
                  <div key={c.id} className="flex justify-between gap-2">
                    <span>{c.nameAr} <span className="text-[11px] text-slate-400">({c.code})</span></span>
                    <span className="text-end">
                      <b>{fmtMoney(c.currentBalance, c.currency)}</b>
                      <span className="block text-[11px] text-slate-500 font-bold">اليوم: +{fmtMoney(c.todayIn, c.currency)} / −{fmtMoney(c.todayOut, c.currency)}</span>
                    </span>
                  </div>
                ))}
                {review.containers.length === 0 && <div className="text-slate-400 font-bold">لا حاويات نشطة.</div>}
              </div>
            </div>

            {/* Movement + occupancy */}
            <div className={card}>
              <div className={title}>الحركة والإشغال</div>
              <div className="text-sm space-y-1">
                <div>وصول اليوم: <b>{review.movement.arrivals.length}</b> (لم يسجّل دخول: {review.movement.arrivalsPending})</div>
                <div>مغادرة اليوم: <b>{review.movement.departures.length}</b> (لم يسجّل خروج: {review.movement.departuresPending})</div>
                <div>عدم حضور (No-show): <b>{review.movement.noShows.length}</b>
                  {review.movement.noShows.length > 0 && (
                    <span className="text-slate-500"> — {review.movement.noShows.map((n) => `غرفة ${n.roomNumber}`).join('، ')}</span>
                  )}
                </div>
                <div>داخل الفندق الآن: <b>{review.occupancy.inHouseRooms} غرفة</b> • إشغال الليلة {review.occupancy.occupancyPct}٪</div>
                <div className="text-slate-600 dark:text-slate-300">متوسط سعر الغرفة المباعة: {fmtMoney(review.occupancy.adr, base)} • إيراد الغرفة المتاحة: {fmtMoney(review.occupancy.revPar, base)}</div>
                {review.movement.arrivals.filter((a) => a.status === 'CONFIRMED').map((a, i) => (
                  <div key={i} className="text-amber-600 font-bold">⏳ وصول لم يدخل: غرفة {a.roomNumber} — {a.guestName || a.bookingNumber}</div>
                ))}
                {review.movement.departures.filter((d) => d.status === 'CHECKED_IN').map((d, i) => (
                  <div key={i} className="text-amber-600 font-bold">⏳ مغادرة لم تخرج: غرفة {d.roomNumber} — {d.guestName || d.bookingNumber}</div>
                ))}
              </div>
            </div>
          </div>

          {/* History */}
          <div className={card}>
            <div className={title}>آخر الإقفالات</div>
            {history.length === 0 ? (
              <div className="text-sm font-bold text-slate-400">لسه مفيش أيام مقفولة — أول إقفال هيظهر هنا.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead><tr className="text-slate-500 text-xs">
                    <th className="text-start py-1">اليوم</th><th className="text-start">الحالة</th>
                    <th className="text-start">الإيراد</th><th className="text-start">المحصّل</th>
                    <th className="text-start">المعلّق</th><th className="text-start">المستحقات</th>
                    <th className="text-start">الإشغال</th><th className="text-start">أقفله</th>
                  </tr></thead>
                  <tbody>
                    {history.map((h) => (
                      <tr key={h.id} className="border-t border-slate-100 dark:border-slate-800 cursor-pointer hover:bg-slate-50 dark:hover:bg-slate-800/50"
                        onClick={() => { setDate(h.audit_date); void load(h.audit_date); }}>
                        <td className="py-1 font-bold">{h.audit_date}</td>
                        <td>{STATUS_AR[h.status] || h.status}</td>
                        <td>{fmtMoney(h.revenue_total, base)}</td>
                        <td>{fmtMoney(h.collected_total, base)}</td>
                        <td>{fmtMoney(h.pending_total, base)}</td>
                        <td>{fmtMoney(h.dues_total, base)}</td>
                        <td>{h.occupancy_pct}٪</td>
                        <td>{h.closed_by_name || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {/* «!» help popup */}
      {helpOpen && (
        <Modal title="إقفال اليوم الليلي — يعني إيه؟" onClose={() => setHelpOpen(false)}>
          <div className="text-sm space-y-2 leading-relaxed">
            <p>آخر اليوم، المدير يراجع الصفحة دي: إيراد الليلة، المحصّل المعتمد، المعلّق (اللي لسه مستني اعتماد ومش بيتحسب محصّل)، المستحقات على النزلاء، النقدية في كل حاوية، الوصول والمغادرة وعدم الحضور، ونسبة الإشغال.</p>
            <p>لو فيه وردية استقبال مفتوحة، الإقفال ممنوع لحد ما تتقفل. لو فيه عمليات معلّقة، لازم تعتمدها أو ترفضها — أو المدير يتجاوزها بسبب مكتوب بيتحفظ مع الإقفال.</p>
            <p>بعد الإقفال بتوقيع المدير، اليوم بيبقى <b>مقفول</b>: مفيش تسجيل أو تعديل مالي بتاريخه أو قبله. الغلطة بتتصلح <b>بعكس العملية</b> فقط، وإعادة الفتح للمدير وحده وبسبب موثّق في التدقيق.</p>
          </div>
        </Modal>
      )}

      {/* Close sign-off popup */}
      {closeOpen && review && (
        <Modal title={`توقيع إقفال يوم ${review.date}`} onClose={() => setCloseOpen(false)}>
          <div className="text-sm space-y-3">
            <p>بتوقيعك كمدير، أرقام اليوم هتتجمّد في لقطة محفوظة واليوم هيتقفل على أي تعديل مالي بتاريخه أو قبله.</p>
            {review.requiresOverride && (
              <label className="block">
                <span className="font-extrabold text-amber-600">فيه عمليات معلّقة — سبب التجاوز (إلزامي):</span>
                <textarea value={overrideReason} onChange={(e) => setOverrideReason(e.target.value)} rows={2}
                  placeholder="مثال: دفعة تحويل بانتظار صورة الإثبات من النزيل، تُعتمد غدًا"
                  className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-transparent p-2" />
              </label>
            )}
            <label className="block">
              <span className="font-bold">ملاحظات (اختياري):</span>
              <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2}
                className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-transparent p-2" />
            </label>
            {modalError && <div className="rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 px-3 py-2 font-bold">{modalError}</div>}
            <div className="flex gap-2 justify-end">
              <button type="button" onClick={() => setCloseOpen(false)} className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 font-bold">رجوع</button>
              <button type="button" disabled={busy} onClick={() => void doClose()}
                className="px-4 py-1.5 rounded-lg bg-indigo-700 hover:bg-indigo-600 disabled:opacity-40 text-white font-bold">
                {busy ? 'جاري الإقفال…' : 'أوقّع وأقفل اليوم'}
              </button>
            </div>
          </div>
        </Modal>
      )}

      {/* Reopen popup */}
      {reopenOpen && review && (
        <Modal title={`إعادة فتح يوم ${review.date}`} onClose={() => setReopenOpen(false)}>
          <div className="text-sm space-y-3">
            <p>إعادة الفتح للمدير فقط، والسبب بيتحفظ في سجل التدقيق. بعد التصحيح لازم تقفل اليوم من جديد.</p>
            <label className="block">
              <span className="font-extrabold">سبب إعادة الفتح (إلزامي):</span>
              <textarea value={reopenReason} onChange={(e) => setReopenReason(e.target.value)} rows={2}
                placeholder="مثال: مصروف اتسجّل بتاريخ غلط ولازم يتصحح قبل الاعتماد"
                className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-600 bg-transparent p-2" />
            </label>
            {modalError && <div className="rounded-lg bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 px-3 py-2 font-bold">{modalError}</div>}
            <div className="flex gap-2 justify-end">
              <button type="button" onClick={() => setReopenOpen(false)} className="px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-600 font-bold">رجوع</button>
              <button type="button" disabled={busy || reopenReason.trim().length < 10} onClick={() => void doReopen()}
                className="px-4 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 disabled:opacity-40 text-white font-bold">
                {busy ? 'جاري الفتح…' : 'أعد فتح اليوم'}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
};

const Modal: React.FC<{ title: string; onClose: () => void; children: React.ReactNode }> = ({ title, onClose, children }) => (
  <div dir="rtl" className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3" onClick={onClose}>
    <div className="w-full max-w-lg rounded-2xl bg-white dark:bg-slate-900 p-4 shadow-xl max-h-[90vh] overflow-y-auto" onClick={(e) => e.stopPropagation()}>
      <div className="flex items-center justify-between mb-3">
        <h2 className="font-extrabold">{title}</h2>
        <button type="button" onClick={onClose} aria-label="إغلاق" className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800">
          <X className="w-5 h-5" />
        </button>
      </div>
      {children}
    </div>
  </div>
);
