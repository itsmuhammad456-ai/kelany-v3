import React, { useEffect, useState } from 'react';
import { Star, Languages, CheckCircle2 } from 'lucide-react';
import type { Lang } from '../types';
import { apiFetch, ApiError } from '../lib/api';
import { REVIEW_CATEGORY_LABELS, type ReviewCategoryKey } from '../lib/reviews';

/**
 * Public guest review page — /review?token=…
 * No login required: the
 * unguessable, expiring, single-use token is the credential.
 *
 * Contract (migration 076, server/routes/reviewRoutes.ts):
 *   GET  /api/public/reviews?token=…  → hotel, guest first name, dates
 *        404 invalid / 410 expired / 409 already submitted
 *   POST /api/public/reviews/submit   → 201, or the same errors + 429
 * The token is never logged; it lives only in the URL and requests.
 */

interface InviteInfo {
  hotelNameAr: string;
  hotelNameEn: string;
  guestFirstName: string;
  checkInDate: string;
  checkOutDate: string;
}

const Stars: React.FC<{
  value: number;
  onChange: (v: number) => void;
  size?: string;
  label: string;
}> = ({ value, onChange, size = 'w-9 h-9', label }) => (
  <div className="flex items-center gap-1" role="radiogroup" aria-label={label}>
    {[1, 2, 3, 4, 5].map((n) => (
      <button
        key={n}
        type="button"
        role="radio"
        aria-checked={value === n}
        aria-label={`${n}`}
        onClick={() => onChange(value === n ? 0 : n)}
        className="p-0.5"
      >
        <Star
          className={`${size} ${n <= value ? 'text-amber-500 fill-amber-500' : 'text-slate-300 dark:text-slate-600'}`}
        />
      </button>
    ))}
  </div>
);

export const GuestReviewPage: React.FC<{
  lang: Lang;
  setLang: (l: Lang) => void;
}> = ({ lang, setLang }) => {
  const ar = lang === 'ar';
  const [token] = useState(() => new URLSearchParams(window.location.search).get('token') || '');
  const [info, setInfo] = useState<InviteInfo | null>(null);
  const [state, setState] = useState<'checking' | 'ready' | 'done' | 'already' | 'expired' | 'bad'>('checking');
  const [overall, setOverall] = useState(0);
  const [categories, setCategories] = useState<Partial<Record<ReviewCategoryKey, number>>>({});
  const [comment, setComment] = useState('');
  const [website, setWebsite] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  useEffect(() => {
    if (!token) {
      setState('bad');
      return;
    }
    let cancelled = false;
    apiFetch<InviteInfo & { ok: boolean }>(`/api/public/reviews?token=${encodeURIComponent(token)}`)
      .then((r) => {
        if (cancelled) return;
        setInfo(r);
        setState('ready');
      })
      .catch((e) => {
        if (cancelled) return;
        const err = e as ApiError;
        if (err.code === 'REVIEW_ALREADY_SUBMITTED') setState('already');
        else if (err.code === 'REVIEW_LINK_EXPIRED') setState('expired');
        else setState('bad');
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const submit = async () => {
    setMsg('');
    if (overall < 1) {
      setMsg(ar ? 'اختر تقييمك العام بالنجوم الأول' : 'Please pick your overall star rating first');
      return;
    }
    setBusy(true);
    try {
      await apiFetch('/api/public/reviews/submit', {
        method: 'POST',
        body: JSON.stringify({ token, overallRating: overall, categories, comment, website })
      });
      setState('done');
    } catch (e) {
      const err = e as ApiError;
      if (err.code === 'REVIEW_ALREADY_SUBMITTED') setState('already');
      else if (err.code === 'REVIEW_LINK_EXPIRED') setState('expired');
      else setMsg(err.message || (ar ? 'تعذّر إرسال التقييم — حاول مجددًا' : 'Could not send — please retry'));
    } finally {
      setBusy(false);
    }
  };

  const hotel = ar ? info?.hotelNameAr || info?.hotelNameEn : info?.hotelNameEn || info?.hotelNameAr;

  return (
    <div
      className="min-h-screen flex items-center justify-center bg-gradient-to-br from-slate-950 via-slate-900 to-slate-800 p-4"
      dir={ar ? 'rtl' : 'ltr'}
    >
      <div className="w-full max-w-md bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
        <div className="p-5 bg-[#0d2a45] text-white flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-amber-500 text-slate-950 font-black text-xl flex items-center justify-center">
              K
            </div>
            <div>
              <h1 className="font-bold text-base">{hotel || (ar ? 'تقييم الإقامة' : 'Rate your stay')}</h1>
              <p className="text-xs text-slate-400">{ar ? 'رأيك يهمنا — دقيقة واحدة بس' : 'Your opinion matters — one minute only'}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setLang(ar ? 'en' : 'ar')}
            className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs flex items-center gap-1 text-white"
          >
            <Languages className="w-4 h-4" />
            <span>{ar ? 'EN' : 'AR'}</span>
          </button>
        </div>

        <div className="p-6 space-y-4">
          {state === 'checking' && (
            <p className="text-sm text-slate-500 text-center">{ar ? 'جارٍ التحقق من الرابط…' : 'Verifying the link…'}</p>
          )}
          {state === 'bad' && (
            <div className="p-3 rounded-lg bg-rose-50 text-rose-700 text-sm font-bold">
              {ar
                ? 'رابط التقييم غير صالح — تأكد من الرابط أو اطلب رابطًا جديدًا من الاستقبال.'
                : 'This review link is invalid — check the link or ask reception for a new one.'}
            </div>
          )}
          {state === 'expired' && (
            <div className="p-3 rounded-lg bg-amber-50 text-amber-800 text-sm font-bold">
              {ar
                ? 'انتهت صلاحية رابط التقييم — اطلب رابطًا جديدًا من الاستقبال لو حابب تقيّم.'
                : 'This review link has expired — ask reception for a new one.'}
            </div>
          )}
          {(state === 'done' || state === 'already') && (
            <div className="text-center space-y-2">
              <CheckCircle2 className="w-12 h-12 text-emerald-600 mx-auto" />
              <div className="font-extrabold text-lg">
                {state === 'done'
                  ? ar
                    ? 'شكرًا! وصلنا تقييمك'
                    : 'Thank you! We received your rating'
                  : ar
                    ? 'شكرًا! تم استلام تقييمك لهذه الإقامة بالفعل'
                    : 'Thank you! Your rating for this stay was already received'}
              </div>
              <p className="text-sm text-slate-500">
                {ar ? 'نتمنى نشوفك تاني قريب.' : 'We hope to see you again soon.'}
              </p>
            </div>
          )}
          {state === 'ready' && info && (
            <>
              <div className="text-center">
                <div className="font-extrabold text-lg">
                  {info.guestFirstName
                    ? ar
                      ? `أهلاً ${info.guestFirstName}`
                      : `Hello ${info.guestFirstName}`
                    : ar
                      ? 'أهلاً بيك'
                      : 'Hello'}
                </div>
                <p className="text-xs text-slate-500">
                  {ar ? 'إزاي كانت إقامتك معانا؟' : 'How was your stay with us?'}
                  {info.checkOutDate ? ` (${info.checkInDate} ← ${info.checkOutDate})` : ''}
                </p>
              </div>

              <div className="flex flex-col items-center gap-1">
                <span className="text-sm font-bold">{ar ? 'التقييم العام' : 'Overall rating'}</span>
                <Stars value={overall} onChange={setOverall} label={ar ? 'التقييم العام' : 'Overall rating'} />
              </div>

              <div className="space-y-2">
                <p className="text-xs font-bold text-slate-500">
                  {ar ? 'تفاصيل اختيارية — قيّم اللي يهمك بس:' : 'Optional details — rate only what matters to you:'}
                </p>
                {REVIEW_CATEGORY_LABELS.map((c) => (
                  <div key={c.key} className="flex items-center justify-between gap-2">
                    <span className="text-sm">{ar ? c.ar : c.en}</span>
                    <Stars
                      value={categories[c.key] || 0}
                      onChange={(v) =>
                        setCategories((prev) => {
                          const next = { ...prev };
                          if (v === 0) delete next[c.key];
                          else next[c.key] = v;
                          return next;
                        })
                      }
                      size="w-6 h-6"
                      label={ar ? c.ar : c.en}
                    />
                  </div>
                ))}
              </div>

              <textarea
                value={comment}
                onChange={(e) => setComment(e.target.value.slice(0, 1000))}
                rows={3}
                placeholder={ar ? 'اكتب تعليقك (اختياري)…' : 'Write your comment (optional)…'}
                className="w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-transparent p-3 text-sm"
              />
              {/* Honeypot: hidden from guests, bots fill it. */}
              <input
                type="text"
                value={website}
                onChange={(e) => setWebsite(e.target.value)}
                tabIndex={-1}
                autoComplete="off"
                aria-hidden="true"
                className="hidden"
              />
              {msg && <div className="p-3 rounded-lg bg-rose-50 text-rose-700 text-sm font-bold text-center">{msg}</div>}
              <button
                type="button"
                onClick={submit}
                disabled={busy}
                className="w-full py-3.5 rounded-xl bg-amber-500 hover:bg-amber-600 disabled:opacity-50 text-slate-950 font-extrabold text-base"
              >
                {busy ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : ar ? 'ابعت التقييم' : 'Send rating'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
