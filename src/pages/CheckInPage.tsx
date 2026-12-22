import React, { useEffect, useState } from 'react';
import { LogIn, LogOut, Languages, MapPin, ShieldCheck } from 'lucide-react';
import type { Lang } from '../types';
import { apiFetch, ApiError } from '../lib/api';
import { getCurrentPosition, geoErrorMessage, boardRejectionMessage, readBoardRejection, deviceLabel, fmtClock, friendlyErrorMessage } from '../lib/board';

/**
 * Public check-in page — /check-in?token=...
 * No login required (same public-route treatment as the login page).
 *
 * Real backend contract (migration 039, server/routes/myBoardRoutes.ts):
 *   GET  /api/board/check-in/verify?token=...
 *     → { employee: { name, code } } or 401 { error: 'INVALID_QR' }
 *     (read-only: verifies the kel1 token, never marks it used).
 *   POST /api/board/me/check-in | /api/board/me/check-out
 *     { token, latitude, longitude, deviceLabel }
 *     → 200 { event: { event_type, event_at, ... }, employee: { fullName, employeeCode },
 *             eventType, isDuplicate, distanceM, geofence: { allowed, distanceM, radiusM } }
 *     (NO `ok` wrapper, NO `type` field — two separate endpoints;
 *     rejections are HTTP errors: GEOFENCE_DENIED / INVALID_QR /
 *     ALREADY_CHECKED_IN / NO_OPEN_SESSION / TOKEN_USER_MISMATCH.)
 *
 * The token is NEVER written to any log or console. It lives only in
 * the page URL (as issued) and in the requests above.
 */

export const CheckInPage: React.FC<{
  lang: Lang;
  setLang: (l: Lang) => void;
}> = ({ lang, setLang }) => {
  const ar = lang === 'ar';
  const [token] = useState(() => new URLSearchParams(window.location.search).get('token') || '');
  const [empName, setEmpName] = useState('');
  const [empCode, setEmpCode] = useState('');
  const [verifyState, setVerifyState] = useState<'checking' | 'ok' | 'bad' | 'unknown'>('checking');
  const [busy, setBusy] = useState<'idle' | 'locating' | 'sending'>('idle');
  const [msg, setMsg] = useState('');
  const [isOk, setIsOk] = useState(false);

  useEffect(() => {
    if (!token) {
      setVerifyState('bad');
      return;
    }
    let cancelled = false;
    apiFetch<{ employee?: { name?: string; code?: string } }>(
      `/api/board/check-in/verify?token=${encodeURIComponent(token)}`
    )
      .then((r) => {
        if (cancelled) return;
        const name = r.employee?.name || '';
        if (name) {
          setEmpName(name);
          setEmpCode(r.employee?.code || '');
          setVerifyState('ok');
        } else {
          setVerifyState('unknown');
        }
      })
      .catch((e) => {
        if (cancelled) return;
        const err = e as ApiError;
        if (err.status === 404) setVerifyState('unknown');
        else setVerifyState('bad');
      });
    return () => { cancelled = true; };
  }, [token]);

  const doCheck = async (type: 'IN' | 'OUT') => {
    setMsg('');
    setIsOk(false);
    setBusy('locating');
    let pos: GeolocationPosition;
    try {
      pos = await getCurrentPosition(15000);
    } catch (e) {
      setBusy('idle');
      setMsg(geoErrorMessage(e));
      return;
    }
    setBusy('sending');
    try {
      const path = type === 'IN' ? '/api/board/me/check-in' : '/api/board/me/check-out';
      const res = await apiFetch<{
        event?: { event_type?: string; event_at?: string };
        employee?: { fullName?: string; employeeCode?: string };
        eventType?: string;
        distanceM?: number;
      }>(path, {
        method: 'POST',
        idempotent: true,
        body: JSON.stringify({ token, latitude: pos.coords.latitude, longitude: pos.coords.longitude, deviceLabel: deviceLabel() })
      });
      const name = res.employee?.fullName || empName;
      if (name) setEmpName(name);
      if (res.employee?.employeeCode) setEmpCode(res.employee.employeeCode);
      const at = res.event?.event_at ? fmtClock(res.event.event_at) : new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      setIsOk(true);
      setMsg(type === 'IN'
        ? (ar ? `تم تسجيل دخول${name ? ` ${name}` : ''} الساعة ${at} — يوم موفق!` : `Checked in${name ? ` — ${name}` : ''} at ${at} — have a good day!`)
        : (ar ? `تم تسجيل انصراف${name ? ` ${name}` : ''} الساعة ${at} — شكرًا لك.` : `Checked out${name ? ` — ${name}` : ''} at ${at} — thank you.`));
    } catch (e) {
      const rej = readBoardRejection(e);
      setMsg(boardRejectionMessage(
        rej.code,
        rej.message || friendlyErrorMessage(e, ar ? 'تعذّر التسجيل — حاول مجددًا.' : 'Could not record — retry.'),
        rej.distanceM,
        rej.reason
      ));
    } finally {
      setBusy('idle');
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-slate-950 via-slate-900 to-slate-800 p-4" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      <div className="w-full max-w-md bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
        <div className="p-5 bg-[#0d2a45] text-white flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-amber-500 text-slate-950 font-black text-xl flex items-center justify-center">K</div>
            <div>
              <h1 className="font-bold text-base">{ar ? 'تسجيل الحضور والانصراف' : 'Attendance check-in / check-out'}</h1>
              <p className="text-xs text-slate-400">{ar ? 'نظام كيلاني لإدارة الفنادق' : 'Kelany Hotel Management System'}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')}
            className="p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs flex items-center gap-1 text-white"
          >
            <Languages className="w-4 h-4" />
            <span>{lang === 'ar' ? 'EN' : 'AR'}</span>
          </button>
        </div>

        <div className="p-6 space-y-4">
          {!token ? (
            <div className="p-3 rounded-lg bg-rose-50 text-rose-700 text-sm font-bold">
              {ar ? 'رابط التسجيل غير صالح — لا يوجد رمز في الرابط. اطلب رابطًا جديدًا من الاستقبال.' : 'This check-in link is invalid — no token in the link. Ask reception for a new link.'}
            </div>
          ) : verifyState === 'checking' ? (
            <p className="text-sm text-slate-500 text-center">{ar ? 'جارٍ التحقق من الرابط…' : 'Verifying the link…'}</p>
          ) : verifyState === 'bad' ? (
            <div className="p-3 rounded-lg bg-rose-50 text-rose-700 text-sm font-bold">
              {ar ? 'رابط التسجيل منتهي أو ملغى — اطلب رابطًا جديدًا من الاستقبال.' : 'This check-in link is expired or revoked — ask reception for a new link.'}
            </div>
          ) : (
            <>
              <div className="text-center">
                <ShieldCheck className="w-8 h-8 text-emerald-600 mx-auto mb-1" />
                {empName ? (
                  <>
                    <div className="font-extrabold text-lg">{empName}</div>
                    <div className="text-xs text-slate-500">{empCode}</div>
                  </>
                ) : (
                  <div className="text-sm text-slate-500">{ar ? 'تسجيل حضور موظف — سيظهر اسمك بعد أول تسجيل ناجح.' : 'Employee check-in — your name will appear after the first successful record.'}</div>
                )}
              </div>
              <p className="text-[11px] text-slate-500 text-center flex items-center justify-center gap-1">
                <MapPin className="w-3.5 h-3.5" />
                {ar ? 'سيُطلب موقعك لحظة التسجيل فقط للتأكد أنك داخل الفندق — ولا يُخزَّن.' : 'Your location is requested only at the moment of check-in/out to confirm you are inside the hotel — and never stored.'}
              </p>
              <div className="grid grid-cols-2 gap-3">
                <button
                  onClick={() => doCheck('IN')}
                  disabled={busy !== 'idle'}
                  className="py-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-extrabold text-base flex items-center justify-center gap-2"
                >
                  <LogIn className="w-5 h-5" /> {ar ? 'دخول' : 'Check in'}
                </button>
                <button
                  onClick={() => doCheck('OUT')}
                  disabled={busy !== 'idle'}
                  className="py-4 rounded-xl bg-[#0d2a45] hover:bg-[#0a1e32] disabled:opacity-50 text-white font-extrabold text-base flex items-center gap-2"
                >
                  <LogOut className="w-5 h-5" /> {ar ? 'انصراف' : 'Check out'}
                </button>
              </div>
              {busy === 'locating' && <div className="text-xs font-bold text-amber-700 text-center">{ar ? 'جارٍ تحديد موقعك…' : 'Locating you…'}</div>}
              {busy === 'sending' && <div className="text-xs font-bold text-amber-700 text-center">{ar ? 'جارٍ إرسال التسجيل…' : 'Sending…'}</div>}
              {msg && (
                <div className={`p-3 rounded-lg text-sm font-bold text-center ${isOk ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                  {msg}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
