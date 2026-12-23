import React, { useCallback, useEffect, useState } from 'react';
import { Star, Send, QrCode, Copy, MessageCircle, Ban, Settings2, X, Search } from 'lucide-react';
import type { Lang, UserSession } from '../types';
import { apiFetch, ApiError } from '../lib/api';
import {
  REVIEW_CATEGORY_LABELS,
  REVIEWS_HELP_AR,
  REVIEWS_HELP_EN,
  type GuestReviewRow,
  type IssuedReviewShare,
  type PendingReviewInvite,
  type ReviewSettings,
  type ReviewsSummary
} from '../lib/reviews';

/**
 * Guest reviews manager page (تقييمات النزلاء, migration 076).
 * - reviews.view: average, distribution, category averages, list
 *   (paginated, rating filter + search). Comments render as text
 *   nodes only — markup a guest typed can never execute here.
 * - reviews.invite: pending departure links; issuing one rotates the
 *   token and shows link + QR + WhatsApp share in a popup modal.
 * - admin.settings: settings popup (enable, link days, low threshold,
 *   WhatsApp template).
 */

const StarsRow: React.FC<{ value: number; size?: string }> = ({ value, size = 'w-4 h-4' }) => (
  <span className="inline-flex items-center gap-0.5" aria-label={`${value}/5`}>
    {[1, 2, 3, 4, 5].map((n) => (
      <Star key={n} className={`${size} ${n <= value ? 'text-amber-500 fill-amber-500' : 'text-slate-300 dark:text-slate-600'}`} />
    ))}
  </span>
);

export const ReviewsPage: React.FC<{
  lang: Lang;
  user: UserSession;
  refreshSignal: number;
}> = ({ lang, user, refreshSignal }) => {
  const ar = lang === 'ar';
  const perms = new Set(user.permissions || []);
  const canView = perms.has('reviews.view');
  const canInvite = perms.has('reviews.invite');
  const canSettings = perms.has('admin.settings');

  const [tab, setTab] = useState<'reviews' | 'pending'>(canView ? 'reviews' : 'pending');
  const [summary, setSummary] = useState<ReviewsSummary | null>(null);
  const [reviews, setReviews] = useState<GuestReviewRow[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [ratingFilter, setRatingFilter] = useState(0);
  const [search, setSearch] = useState('');
  const [pending, setPending] = useState<PendingReviewInvite[]>([]);
  const [share, setShare] = useState<IssuedReviewShare | null>(null);
  const [settings, setSettings] = useState<ReviewSettings | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [busyStay, setBusyStay] = useState<number | null>(null);
  const [msg, setMsg] = useState('');
  const [copied, setCopied] = useState(false);
  const pageSize = 15;

  const loadReviews = useCallback(() => {
    if (!canView) return;
    const qs = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
    if (ratingFilter) qs.set('rating', String(ratingFilter));
    if (search.trim()) qs.set('q', search.trim());
    apiFetch<{ summary: ReviewsSummary; reviews: GuestReviewRow[]; total: number }>(`/api/reviews?${qs}`)
      .then((r) => {
        setSummary(r.summary);
        setReviews(r.reviews);
        setTotal(r.total);
      })
      .catch((e) => setMsg((e as ApiError).message || ''));
  }, [canView, page, ratingFilter, search]);

  const loadPending = useCallback(() => {
    if (!canInvite) return;
    apiFetch<{ pending: PendingReviewInvite[] }>('/api/reviews/pending?limit=100')
      .then((r) => setPending(r.pending))
      .catch((e) => setMsg((e as ApiError).message || ''));
  }, [canInvite]);

  useEffect(() => {
    loadReviews();
    loadPending();
  }, [loadReviews, loadPending, refreshSignal]);

  const issueLink = async (stayId: number) => {
    setBusyStay(stayId);
    setMsg('');
    setCopied(false);
    try {
      const r = await apiFetch<IssuedReviewShare & { ok: boolean }>('/api/reviews/invites', {
        method: 'POST',
        body: JSON.stringify({ stayId, origin: window.location.origin })
      });
      setShare(r);
      loadPending();
    } catch (e) {
      setMsg((e as ApiError).message || (ar ? 'تعذّر إصدار الرابط' : 'Could not issue the link'));
    } finally {
      setBusyStay(null);
    }
  };

  const revokeLink = async (stayId: number) => {
    setBusyStay(stayId);
    setMsg('');
    try {
      await apiFetch(`/api/reviews/invites/${stayId}/revoke`, { method: 'POST', body: '{}' });
      loadPending();
    } catch (e) {
      setMsg((e as ApiError).message || '');
    } finally {
      setBusyStay(null);
    }
  };

  const openSettings = async () => {
    try {
      const r = await apiFetch<{ settings: ReviewSettings }>('/api/reviews/settings');
      setSettings(r.settings);
      setSettingsOpen(true);
    } catch (e) {
      setMsg((e as ApiError).message || '');
    }
  };

  const saveSettings = async () => {
    if (!settings) return;
    try {
      const r = await apiFetch<{ settings: ReviewSettings }>('/api/reviews/settings', {
        method: 'PUT',
        body: JSON.stringify(settings)
      });
      setSettings(r.settings);
      setSettingsOpen(false);
      loadReviews();
      loadPending();
    } catch (e) {
      setMsg((e as ApiError).message || '');
    }
  };

  const pages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="h-full flex flex-col gap-3 overflow-hidden p-1">
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <h1 className="text-lg font-extrabold flex items-center gap-2">
          <Star className="w-5 h-5 text-amber-500 fill-amber-500" />
          {ar ? 'تقييمات النزلاء' : 'Guest Reviews'}
        </h1>
        <span className="relative">
          <button
            type="button"
            aria-label={ar ? 'شرح الصفحة' : 'About this page'}
            onClick={() => setHelpOpen((v) => !v)}
            onMouseEnter={() => setHelpOpen(true)}
            onMouseLeave={() => setHelpOpen(false)}
            className="w-6 h-6 rounded-full bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-400 font-black text-sm"
          >
            !
          </button>
          {helpOpen && (
            <span className="absolute z-30 top-8 start-0 w-80 max-w-[85vw] rounded-xl border bg-white dark:bg-slate-900 shadow-xl p-3 text-xs leading-5 font-normal">
              {ar ? REVIEWS_HELP_AR : REVIEWS_HELP_EN}
            </span>
          )}
        </span>
        <span className="flex-1" />
        {canView && (
          <button
            type="button"
            onClick={() => setTab('reviews')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold ${tab === 'reviews' ? 'bg-[#0d2a45] text-white' : 'border'}`}
          >
            {ar ? 'التقييمات' : 'Reviews'}
            {summary ? ` (${summary.totalReviews})` : ''}
          </button>
        )}
        {canInvite && (
          <button
            type="button"
            onClick={() => setTab('pending')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold ${tab === 'pending' ? 'bg-[#0d2a45] text-white' : 'border'}`}
          >
            {ar ? 'روابط معلّقة' : 'Pending links'} ({pending.length})
          </button>
        )}
        {canSettings && (
          <button type="button" onClick={openSettings} className="px-3 py-1.5 rounded-lg border text-xs font-bold flex items-center gap-1">
            <Settings2 className="w-4 h-4" /> {ar ? 'الإعدادات' : 'Settings'}
          </button>
        )}
      </div>

      {msg && <div className="p-2.5 rounded-lg bg-rose-50 text-rose-700 text-sm font-bold shrink-0">{msg}</div>}

      {tab === 'reviews' && canView && (
        <>
          {summary && (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2 shrink-0">
              <div className="rounded-xl border bg-white dark:bg-slate-900 p-3 text-center">
                <div className="text-2xl font-black text-amber-600">
                  {summary.average !== null ? summary.average.toFixed(2) : '—'}
                </div>
                <div className="text-[11px] text-slate-500">
                  {ar ? `المتوسط العام من ${summary.totalReviews} تقييم` : `Average of ${summary.totalReviews} reviews`}
                </div>
                {summary.average !== null && <StarsRow value={Math.round(summary.average)} />}
              </div>
              <div className="rounded-xl border bg-white dark:bg-slate-900 p-3">
                {[5, 4, 3, 2, 1].map((n) => (
                  <div key={n} className="flex items-center gap-1 text-[11px]">
                    <span className="w-3 font-bold">{n}</span>
                    <Star className="w-3 h-3 text-amber-500 fill-amber-500" />
                    <span className="flex-1 h-2 rounded bg-slate-100 dark:bg-slate-800 overflow-hidden">
                      <span
                        className="block h-full bg-amber-500"
                        style={{
                          width: summary.totalReviews
                            ? `${((summary.distribution[String(n)] || 0) / summary.totalReviews) * 100}%`
                            : '0%'
                        }}
                      />
                    </span>
                    <span className="w-6 text-slate-500">{summary.distribution[String(n)] || 0}</span>
                  </div>
                ))}
              </div>
              <div className="rounded-xl border bg-white dark:bg-slate-900 p-3 text-xs space-y-1">
                {REVIEW_CATEGORY_LABELS.map((c) => (
                  <div key={c.key} className="flex justify-between">
                    <span>{ar ? c.ar : c.en}</span>
                    <b>{summary.categoryAverages[c.key] !== null ? summary.categoryAverages[c.key]!.toFixed(2) : '—'}</b>
                  </div>
                ))}
              </div>
              <div className="rounded-xl border bg-white dark:bg-slate-900 p-3 text-center">
                <div className="text-2xl font-black text-rose-600">{summary.lowCount}</div>
                <div className="text-[11px] text-slate-500">
                  {ar
                    ? `تقييم منخفض (${summary.lowThreshold} نجوم أو أقل) — بيوصلك تنبيه فورًا`
                    : `Low ratings (≤ ${summary.lowThreshold} stars) — instant alert`}
                </div>
                <div className="text-[11px] text-slate-500 mt-1">
                  {ar
                    ? `روابط معلّقة: ${summary.invites.pending} • تم التقييم: ${summary.invites.submitted}`
                    : `Pending links: ${summary.invites.pending} • Submitted: ${summary.invites.submitted}`}
                </div>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <span className="relative">
              <Search className="w-4 h-4 absolute top-2 start-2 text-slate-400" />
              <input
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setPage(1);
                }}
                placeholder={ar ? 'ابحث باسم النزيل أو التعليق أو رقم الحجز…' : 'Search guest, comment, booking…'}
                className="rounded-lg border ps-8 pe-3 py-1.5 text-sm w-72 max-w-[80vw] bg-white dark:bg-slate-900"
              />
            </span>
            {[0, 5, 4, 3, 2, 1].map((n) => (
              <button
                key={n}
                type="button"
                onClick={() => {
                  setRatingFilter(n);
                  setPage(1);
                }}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-bold ${ratingFilter === n ? 'bg-amber-500 text-slate-950' : 'border'}`}
              >
                {n === 0 ? (ar ? 'الكل' : 'All') : `${n} ★`}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-y-auto space-y-2 min-h-0">
            {reviews.length === 0 && (
              <p className="text-sm text-slate-500 text-center py-8">
                {ar ? 'لا توجد تقييمات بعد — ابعت رابط التقييم للنزلاء بعد المغادرة من «روابط معلّقة».' : 'No reviews yet — send the link after checkout from “Pending links”.'}
              </p>
            )}
            {reviews.map((r) => (
              <div
                key={r.id}
                className={`rounded-xl border bg-white dark:bg-slate-900 p-3 ${
                  summary && r.overallRating <= summary.lowThreshold ? 'border-rose-300 dark:border-rose-800' : ''
                }`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <StarsRow value={r.overallRating} />
                  <b className="text-sm">{r.guestName || (ar ? 'نزيل' : 'Guest')}</b>
                  <span className="text-[11px] text-slate-500">
                    {ar ? 'غرفة' : 'Room'} {r.roomNumber} • {r.bookingNumber} • {r.submittedAt.slice(0, 10)}
                  </span>
                  {summary && r.overallRating <= summary.lowThreshold && (
                    <span className="text-[11px] font-bold text-rose-600 bg-rose-50 dark:bg-rose-950 px-2 py-0.5 rounded-full">
                      {ar ? 'تقييم منخفض — يحتاج متابعة' : 'Low — needs follow-up'}
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] text-slate-500 mt-1">
                  {REVIEW_CATEGORY_LABELS.filter((c) => r.categories[c.key] !== null).map((c) => (
                    <span key={c.key}>
                      {ar ? c.ar : c.en}: <b>{r.categories[c.key]}</b> ★
                    </span>
                  ))}
                </div>
                {/* Comment is plain text — rendered as a text node, never HTML. */}
                {r.comment && <p className="text-sm mt-1.5 whitespace-pre-wrap break-words">{r.comment}</p>}
              </div>
            ))}
          </div>

          {pages > 1 && (
            <div className="flex items-center justify-center gap-2 shrink-0 text-xs font-bold">
              <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)} className="px-3 py-1.5 rounded-lg border disabled:opacity-40">
                {ar ? 'السابق' : 'Prev'}
              </button>
              <span>
                {page} / {pages}
              </span>
              <button type="button" disabled={page >= pages} onClick={() => setPage(page + 1)} className="px-3 py-1.5 rounded-lg border disabled:opacity-40">
                {ar ? 'التالي' : 'Next'}
              </button>
            </div>
          )}
        </>
      )}

      {tab === 'pending' && canInvite && (
        <div className="flex-1 overflow-y-auto space-y-2 min-h-0">
          {pending.length === 0 && (
            <p className="text-sm text-slate-500 text-center py-8">
              {ar
                ? 'لا توجد روابط معلّقة — الرابط بيتنشأ تلقائيًا عند تسجيل مغادرة النزيل.'
                : 'No pending links — one is created automatically at checkout.'}
            </p>
          )}
          {pending.map((p) => (
            <div key={p.inviteId} className="rounded-xl border bg-white dark:bg-slate-900 p-3 flex flex-wrap items-center gap-2">
              <div className="flex-1 min-w-52">
                <b className="text-sm">{p.guestName || (ar ? 'نزيل' : 'Guest')}</b>
                <div className="text-[11px] text-slate-500">
                  {ar ? 'غرفة' : 'Room'} {p.roomNumber} • {p.bookingNumber} • {ar ? 'غادر' : 'Left'} {p.checkOutDate}
                  {p.guestPhone ? ` • ${p.guestPhone}` : ar ? ' • لا يوجد رقم هاتف' : ' • No phone'}
                </div>
                <div className={`text-[11px] font-bold ${p.expired ? 'text-rose-600' : 'text-slate-500'}`}>
                  {p.expired
                    ? ar
                      ? 'الرابط منتهي — ابعت رابط جديد'
                      : 'Link expired — send a new one'
                    : `${ar ? 'صالح حتى' : 'Valid until'} ${p.expiresAt.slice(0, 10)}`}
                </div>
              </div>
              <button
                type="button"
                disabled={busyStay === p.stayId}
                onClick={() => issueLink(p.stayId)}
                className="px-3 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-1"
              >
                <Send className="w-4 h-4" /> {ar ? 'ابعت رابط التقييم' : 'Send review link'}
              </button>
              <button
                type="button"
                disabled={busyStay === p.stayId}
                onClick={() => revokeLink(p.stayId)}
                className="px-3 py-2 rounded-lg border text-rose-600 text-xs font-bold flex items-center gap-1 disabled:opacity-50"
              >
                <Ban className="w-4 h-4" /> {ar ? 'إلغاء الرابط' : 'Revoke'}
              </button>
            </div>
          ))}
        </div>
      )}

      {share && (
        <div className="fixed inset-0 z-40 bg-black/50 flex items-center justify-center p-4" onClick={() => setShare(null)}>
          <div
            className="w-full max-w-sm rounded-2xl bg-white dark:bg-slate-900 p-5 space-y-3 text-center"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <b className="text-sm">
                {ar ? 'رابط تقييم' : 'Review link'} — {share.invite.guestName} ({ar ? 'غرفة' : 'Room'} {share.invite.roomNumber})
              </b>
              <button type="button" aria-label="close" onClick={() => setShare(null)} className="p-1">
                <X className="w-5 h-5" />
              </button>
            </div>
            <img src={share.qrDataUrl} alt={ar ? 'رمز QR لرابط التقييم' : 'Review link QR code'} className="w-48 h-48 mx-auto rounded-xl border" />
            <p className="text-[11px] text-slate-500 flex items-center justify-center gap-1">
              <QrCode className="w-3.5 h-3.5" />
              {ar
                ? `النزيل يمسح الكود أو يفتح الرابط — صالح حتى ${share.invite.expiresAt.slice(0, 10)} وبيشتغل مرة واحدة. أي رابط قديم اتبعت قبل كده بقى ملغي.`
                : `Guest scans the code or opens the link — valid until ${share.invite.expiresAt.slice(0, 10)}, single use. Any previously sent link is now dead.`}
            </p>
            <div className="flex gap-2">
              <input readOnly value={share.url} dir="ltr" className="flex-1 rounded-lg border px-2 py-2 text-[11px] bg-slate-50 dark:bg-slate-800" />
              <button
                type="button"
                onClick={() => {
                  navigator.clipboard?.writeText(share.url).catch(() => undefined);
                  setCopied(true);
                }}
                className="px-3 py-2 rounded-lg border text-xs font-bold flex items-center gap-1"
              >
                <Copy className="w-4 h-4" /> {copied ? (ar ? 'اتنسخ ✓' : 'Copied ✓') : ar ? 'نسخ' : 'Copy'}
              </button>
            </div>
            {share.whatsappUrl ? (
              <a
                href={share.whatsappUrl}
                target="_blank"
                rel="noreferrer"
                className="block w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-sm"
              >
                <MessageCircle className="w-4 h-4 inline me-1" />
                {ar ? 'ابعت واتساب للنزيل' : 'Send by WhatsApp'}
              </a>
            ) : (
              <p className="text-xs font-bold text-amber-700 bg-amber-50 rounded-lg p-2">
                {ar ? 'لا يوجد رقم هاتف للنزيل — انسخ الرابط أو اعرض الـQR.' : 'No guest phone — copy the link or show the QR.'}
              </p>
            )}
          </div>
        </div>
      )}

      {settingsOpen && settings && (
        <div className="fixed inset-0 z-40 bg-black/50 flex items-center justify-center p-4" onClick={() => setSettingsOpen(false)}>
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 p-5 space-y-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <b>{ar ? 'إعدادات تقييمات النزلاء' : 'Guest review settings'}</b>
              <button type="button" aria-label="close" onClick={() => setSettingsOpen(false)} className="p-1">
                <X className="w-5 h-5" />
              </button>
            </div>
            <label className="flex items-center gap-2 text-sm font-bold">
              <input
                type="checkbox"
                checked={settings.enabled}
                onChange={(e) => setSettings({ ...settings, enabled: e.target.checked })}
              />
              {ar ? 'تفعيل تقييمات النزلاء بعد المغادرة' : 'Enable guest reviews after checkout'}
            </label>
            <label className="block text-sm">
              {ar ? 'صلاحية رابط التقييم (أيام)' : 'Review link validity (days)'}
              <input
                type="number"
                min={1}
                max={90}
                value={settings.inviteDays}
                onChange={(e) => setSettings({ ...settings, inviteDays: Number(e.target.value) })}
                className="mt-1 w-full rounded-lg border px-3 py-2 bg-transparent"
              />
            </label>
            <label className="block text-sm">
              {ar ? 'تنبيه فوري للمدير عند تقييم (نجوم أو أقل)' : 'Instant manager alert at rating (stars or less)'}
              <input
                type="number"
                min={1}
                max={5}
                value={settings.lowThreshold}
                onChange={(e) => setSettings({ ...settings, lowThreshold: Number(e.target.value) })}
                className="mt-1 w-full rounded-lg border px-3 py-2 bg-transparent"
              />
            </label>
            <label className="block text-sm">
              {ar ? 'نص رسالة الواتساب — {name} اسم النزيل، {hotel} اسم الفندق، {link} رابط التقييم' : 'WhatsApp text — {name}, {hotel}, {link}'}
              <textarea
                rows={3}
                value={settings.whatsappTemplate}
                onChange={(e) => setSettings({ ...settings, whatsappTemplate: e.target.value })}
                className="mt-1 w-full rounded-lg border px-3 py-2 bg-transparent text-sm"
              />
            </label>
            <button type="button" onClick={saveSettings} className="w-full py-3 rounded-xl bg-[#0d2a45] text-white font-extrabold text-sm">
              {ar ? 'حفظ الإعدادات' : 'Save settings'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
