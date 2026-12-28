import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Languages, Sparkles, CalendarClock, MoonStar, Layers, Droplets, Bath, PlugZap,
  BedDouble, Wrench, Clock3, CarTaxiFront, AlarmClock, Luggage, CalendarPlus,
  UtensilsCrossed, MessageSquareText, Siren, Wifi, Phone, Info, Plus, Minus,
  CheckCircle2, XCircle, ClipboardList, ConciergeBell
} from 'lucide-react';
import type { Lang } from '../types';
import { apiFetch, ApiError } from '../lib/api';
import {
  isOpenStatus, statusLabel, statusTone,
  type GuestRequestType, type PortalData, type PortalMyRequest
} from '../lib/guestPortal';

/**
 * Public guest services portal — /guest?token=… (بوابة خدمات النزيل).
 * No guest login: the per-stay QR token is the credential. Arabic
 * first + English toggle, big tappable cards, no dropdowns, and no
 * room controls (lights/curtains/AC) by design.
 *
 * Contract:
 *   GET  /api/public/guest-portal?token=…          → portal data
 *        404 PORTAL_LINK_INVALID / 410 PORTAL_LINK_EXPIRED
 *   POST /api/public/guest-portal/requests          → 201 { request }
 *   POST /api/public/guest-portal/requests/:id/cancel
 * Every failure shows a clear message beside its button — never silent.
 */

type LoadState = 'checking' | 'ready' | 'bad' | 'expired';
interface Feedback { key: string; ok: boolean; text: string }

const fmtWhen = (iso: string | null, ar: boolean): string => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(ar ? 'ar-EG' : 'en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
  });
};

export const GuestPortalPage: React.FC<{
  lang: Lang;
  setLang: (l: Lang) => void;
}> = ({ lang, setLang }) => {
  const ar = lang === 'ar';
  const [token] = useState(() => new URLSearchParams(window.location.search).get('token') || '');
  const [data, setData] = useState<PortalData | null>(null);
  const [state, setState] = useState<LoadState>('checking');
  const [loadMsg, setLoadMsg] = useState('');
  const [busyKey, setBusyKey] = useState('');
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const [panel, setPanel] = useState<string>('');
  const [when, setWhen] = useState('');
  const [details, setDetails] = useState('');
  const [cart, setCart] = useState<Record<number, number>>({});
  const [sosConfirm, setSosConfirm] = useState(false);
  const firstLoad = useRef(true);

  const load = useCallback(async (silent: boolean) => {
    if (!token) { setState('bad'); return; }
    try {
      const r = await apiFetch<PortalData>(`/api/public/guest-portal?token=${encodeURIComponent(token)}`);
      setData(r);
      setState('ready');
    } catch (e) {
      const err = e as ApiError;
      if (err.code === 'PORTAL_LINK_EXPIRED') { setState('expired'); setLoadMsg(err.message || ''); }
      else if (err.code === 'PORTAL_LINK_INVALID') { setState('bad'); setLoadMsg(err.message || ''); }
      else if (!silent || firstLoad.current) {
        // Network/server hiccup on first load: say so, with a retry.
        setState('bad');
        setLoadMsg(err.message || '');
      }
      // A silent refresh failure keeps the last good screen; the next
      // 30 s tick retries — the guest is never thrown off the page.
    } finally {
      firstLoad.current = false;
    }
  }, [token]);

  useEffect(() => { load(false); }, [load]);

  // Light polling so request statuses stay fresh on the guest's phone.
  useEffect(() => {
    if (state !== 'ready') return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') load(true);
    }, 30000);
    return () => window.clearInterval(timer);
  }, [state, load]);

  const fail = (key: string, e: unknown) => {
    const err = e as ApiError;
    if (err.code === 'PORTAL_LINK_EXPIRED') { setState('expired'); setLoadMsg(err.message || ''); return; }
    if (err.code === 'PORTAL_LINK_INVALID') { setState('bad'); setLoadMsg(err.message || ''); return; }
    setFeedback({
      key, ok: false,
      text: err.message || (ar ? 'تعذّر إرسال الطلب — تأكد من الاتصال وحاول تاني' : 'Could not send — check your connection and retry')
    });
  };

  const send = async (
    key: string,
    type: GuestRequestType,
    opts?: { details?: string; scheduledAt?: string; items?: Array<{ menuItemId: number; quantity: number }> }
  ): Promise<boolean> => {
    setBusyKey(key);
    setFeedback(null);
    try {
      const r = await apiFetch<{ ok: boolean; request: PortalMyRequest }>('/api/public/guest-portal/requests', {
        method: 'POST',
        body: JSON.stringify({ token, type, ...opts })
      });
      setData((prev) => prev ? {
        ...prev,
        dndActive: type === 'DND_ON' ? true : type === 'DND_OFF' ? false : prev.dndActive,
        requests: [r.request, ...prev.requests.filter((x) => x.id !== r.request.id)]
      } : prev);
      setFeedback({
        key, ok: true,
        text: type === 'SOS'
          ? (ar ? 'وصلنا نداء الاستغاثة — جايين لك حالًا' : 'SOS received — help is on the way')
          : (ar ? 'وصلنا طلبك — هنتابع معاك من «طلباتي» تحت' : 'Request received — track it under “My requests” below')
      });
      load(true);
      return true;
    } catch (e) {
      fail(key, e);
      return false;
    } finally {
      setBusyKey('');
    }
  };

  const cancelRequest = async (id: number) => {
    const key = `cancel-${id}`;
    setBusyKey(key);
    setFeedback(null);
    try {
      await apiFetch(`/api/public/guest-portal/requests/${id}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ token })
      });
      setData((prev) => prev ? {
        ...prev,
        requests: prev.requests.map((x) => (x.id === id ? { ...x, status: 'CANCELLED' } : x))
      } : prev);
      setFeedback({ key, ok: true, text: ar ? 'اتلغى الطلب' : 'Request cancelled' });
      load(true);
    } catch (e) {
      fail(key, e);
    } finally {
      setBusyKey('');
    }
  };

  const openPanel = (name: string) => {
    setPanel((p) => (p === name ? '' : name));
    setWhen('');
    setDetails('');
    setFeedback(null);
  };

  const needWhen = (key: string): string | null => {
    if (!when) {
      setFeedback({ key, ok: false, text: ar ? 'اختار الوقت الأول' : 'Pick a time first' });
      return null;
    }
    const d = new Date(when);
    if (Number.isNaN(d.getTime())) {
      setFeedback({ key, ok: false, text: ar ? 'الوقت مش مظبوط — اختاره تاني' : 'That time is not valid — pick again' });
      return null;
    }
    return d.toISOString();
  };

  const cartItems = useMemo(
    () => (data?.menu || []).filter((m) => (cart[m.id] || 0) > 0),
    [data, cart]
  );
  const cartTotal = cartItems.reduce((sum, m) => sum + m.price * (cart[m.id] || 0), 0);

  const hotel = ar ? data?.hotelNameAr || data?.hotelNameEn : data?.hotelNameEn || data?.hotelNameAr;
  const guide = data?.guide;
  const guideInfo = ar ? guide?.infoAr || guide?.infoEn : guide?.infoEn || guide?.infoAr;
  const hasGuide = !!(guide && (guide.wifiName || guide.buffetTimes || guide.frontDeskPhone || guideInfo));

  const cardBtn = (active = false) =>
    `flex flex-col items-center justify-center gap-1.5 rounded-2xl border-2 px-2 py-4 text-sm font-extrabold text-center transition active:scale-[0.98] disabled:opacity-50 ${
      active
        ? 'border-amber-500 bg-amber-50 text-amber-900 dark:bg-amber-950/60 dark:text-amber-200'
        : 'border-slate-200 bg-white text-slate-800 hover:border-amber-400 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100'
    }`;
  const inputCls =
    'w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 text-base';
  const sendBtnCls =
    'w-full py-3.5 rounded-xl bg-[#0d2a45] hover:bg-[#123a5e] disabled:opacity-50 text-white font-extrabold text-base';

  const FeedbackLine: React.FC<{ k: string }> = ({ k }) =>
    feedback && feedback.key === k ? (
      <div
        role="status"
        className={`mt-2 flex items-start gap-1.5 rounded-lg p-2.5 text-sm font-bold ${
          feedback.ok
            ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
            : 'bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300'
        }`}
      >
        {feedback.ok ? <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" /> : <XCircle className="w-4 h-4 mt-0.5 shrink-0" />}
        <span>{feedback.text}</span>
      </div>
    ) : null;

  const Section: React.FC<{ title: string; icon: React.ReactNode; children: React.ReactNode }> = ({ title, icon, children }) => (
    <section className="rounded-2xl bg-slate-100/80 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-800 p-3">
      <h2 className="flex items-center gap-2 font-extrabold text-base mb-3 px-1">{icon}{title}</h2>
      {children}
    </section>
  );

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-950 via-slate-900 to-slate-800 p-3 sm:p-4" dir={ar ? 'rtl' : 'ltr'}>
      <div className="w-full max-w-xl mx-auto bg-white dark:bg-slate-950 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden text-slate-900 dark:text-slate-100">
        {/* Header: hotel + room + language toggle */}
        <div className="p-4 bg-[#0d2a45] text-white flex items-center justify-between gap-2">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-11 h-11 shrink-0 rounded-xl bg-amber-500 text-slate-950 font-black text-xl flex items-center justify-center">K</div>
            <div className="min-w-0">
              <h1 className="font-bold text-base truncate">{hotel || (ar ? 'خدمات النزيل' : 'Guest Services')}</h1>
              <p className="text-xs text-slate-300">
                {state === 'ready' && data
                  ? [
                      data.guestFirstName ? (ar ? `أهلاً ${data.guestFirstName}` : `Hello ${data.guestFirstName}`) : '',
                      data.roomNumber ? (ar ? `غرفة ${data.roomNumber}` : `Room ${data.roomNumber}`) : '',
                      data.checkOutDate ? (ar ? `المغادرة ${data.checkOutDate}` : `Check-out ${data.checkOutDate}`) : ''
                    ].filter(Boolean).join(' • ')
                  : ar ? 'كل خدمات إقامتك من موبايلك' : 'All your stay services from your phone'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setLang(ar ? 'en' : 'ar')}
            className="shrink-0 p-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs flex items-center gap-1 text-white font-bold"
          >
            <Languages className="w-4 h-4" />
            <span>{ar ? 'EN' : 'عربي'}</span>
          </button>
        </div>

        <div className="p-3 sm:p-4 space-y-3">
          {state === 'checking' && (
            <p className="text-sm text-slate-500 text-center py-8">{ar ? 'جارٍ فتح بوابة الخدمات…' : 'Opening guest services…'}</p>
          )}
          {state === 'bad' && (
            <div className="space-y-3 py-4">
              <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950 text-rose-700 dark:text-rose-300 text-sm font-bold">
                {loadMsg || (ar
                  ? 'رابط الخدمات غير صالح — امسح رمز QR اللي في غرفتك تاني، أو اطلب رابطًا جديدًا من الاستقبال.'
                  : 'This services link is invalid — scan the QR code in your room again, or ask reception for a new link.')}
              </div>
              <button type="button" onClick={() => { setState('checking'); load(false); }} className={sendBtnCls}>
                {ar ? 'حاول تاني' : 'Try again'}
              </button>
            </div>
          )}
          {state === 'expired' && (
            <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-300 text-sm font-bold py-4">
              {loadMsg || (ar
                ? 'انتهت صلاحية رابط الخدمات — لو لسه مقيم معانا اطلب رابطًا جديدًا من الاستقبال.'
                : 'This services link has expired — if you are still staying with us, ask reception for a new one.')}
            </div>
          )}

          {state === 'ready' && data && (
            <>
              {/* ===== Room service ===== */}
              <Section title={ar ? 'خدمة الغرفة' : 'Room Service'} icon={<ConciergeBell className="w-5 h-5 text-amber-600" />}>
                <div className="grid grid-cols-3 gap-2">
                  <button type="button" disabled={!!busyKey} onClick={() => send('clean-now', 'CLEANING_NOW')} className={cardBtn()}>
                    <Sparkles className="w-7 h-7 text-violet-600" />
                    {busyKey === 'clean-now' ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : ar ? 'تنظيف الآن' : 'Clean now'}
                  </button>
                  <button type="button" onClick={() => openPanel('clean-scheduled')} className={cardBtn(panel === 'clean-scheduled')}>
                    <CalendarClock className="w-7 h-7 text-violet-600" />
                    {ar ? 'تنظيف في وقت' : 'Clean at…'}
                  </button>
                  <button
                    type="button"
                    disabled={!!busyKey}
                    onClick={() => send('dnd', data.dndActive ? 'DND_OFF' : 'DND_ON')}
                    className={cardBtn(data.dndActive)}
                    aria-pressed={data.dndActive}
                  >
                    <MoonStar className="w-7 h-7 text-indigo-600" />
                    {data.dndActive
                      ? ar ? 'عدم الإزعاج شغّال — إيقاف' : 'Do not disturb ON — turn off'
                      : ar ? 'عدم إزعاج' : 'Do not disturb'}
                  </button>
                  <button type="button" disabled={!!busyKey} onClick={() => send('towels', 'TOWELS')} className={cardBtn()}>
                    <Layers className="w-7 h-7 text-sky-600" />{ar ? 'فوط' : 'Towels'}
                  </button>
                  <button type="button" disabled={!!busyKey} onClick={() => send('water', 'WATER')} className={cardBtn()}>
                    <Droplets className="w-7 h-7 text-sky-600" />{ar ? 'مياه' : 'Water'}
                  </button>
                  <button type="button" disabled={!!busyKey} onClick={() => send('toiletries', 'TOILETRIES')} className={cardBtn()}>
                    <Bath className="w-7 h-7 text-teal-600" />{ar ? 'أدوات حمام' : 'Toiletries'}
                  </button>
                  <button type="button" disabled={!!busyKey} onClick={() => send('charger', 'CHARGER')} className={cardBtn()}>
                    <PlugZap className="w-7 h-7 text-amber-600" />{ar ? 'شاحن' : 'Charger'}
                  </button>
                  <button type="button" disabled={!!busyKey} onClick={() => send('pillow', 'PILLOW_BLANKET')} className={cardBtn()}>
                    <BedDouble className="w-7 h-7 text-indigo-600" />{ar ? 'مخدة / بطانية' : 'Pillow / blanket'}
                  </button>
                  <button type="button" onClick={() => openPanel('maintenance')} className={cardBtn(panel === 'maintenance')}>
                    <Wrench className="w-7 h-7 text-rose-600" />{ar ? 'صيانة' : 'Maintenance'}
                  </button>
                </div>
                <FeedbackLine k="clean-now" />
                <FeedbackLine k="dnd" />
                <FeedbackLine k="towels" />
                <FeedbackLine k="water" />
                <FeedbackLine k="toiletries" />
                <FeedbackLine k="charger" />
                <FeedbackLine k="pillow" />

                {panel === 'clean-scheduled' && (
                  <div className="mt-3 space-y-2">
                    <label className="block text-sm font-bold">{ar ? 'ننظّف الغرفة إمتى؟' : 'When should we clean?'}</label>
                    <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} className={inputCls} />
                    <button
                      type="button"
                      disabled={!!busyKey}
                      className={sendBtnCls}
                      onClick={async () => {
                        const at = needWhen('clean-scheduled');
                        if (at && await send('clean-scheduled', 'CLEANING_SCHEDULED', { scheduledAt: at })) setPanel('');
                      }}
                    >
                      {busyKey === 'clean-scheduled' ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : ar ? 'ابعت طلب التنظيف' : 'Send cleaning request'}
                    </button>
                    <FeedbackLine k="clean-scheduled" />
                  </div>
                )}
                {panel === 'maintenance' && (
                  <div className="mt-3 space-y-2">
                    <label className="block text-sm font-bold">{ar ? 'إيه المشكلة؟' : 'What is the problem?'}</label>
                    <textarea
                      value={details}
                      onChange={(e) => setDetails(e.target.value.slice(0, 500))}
                      rows={3}
                      placeholder={ar ? 'مثال: التكييف مش بيبرّد، أو الحنفية بتنقّط…' : 'e.g. AC is not cooling, tap is dripping…'}
                      className={inputCls}
                    />
                    <button
                      type="button"
                      disabled={!!busyKey}
                      className={sendBtnCls}
                      onClick={async () => {
                        if (!details.trim()) {
                          setFeedback({ key: 'maintenance', ok: false, text: ar ? 'اكتب وصف المشكلة الأول عشان الفني ييجي جاهز' : 'Describe the problem first so the technician comes prepared' });
                          return;
                        }
                        if (await send('maintenance', 'MAINTENANCE', { details: details.trim() })) setPanel('');
                      }}
                    >
                      {busyKey === 'maintenance' ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : ar ? 'ابعت طلب الصيانة' : 'Send maintenance request'}
                    </button>
                    <FeedbackLine k="maintenance" />
                  </div>
                )}
              </Section>

              {/* ===== Front desk ===== */}
              <Section title={ar ? 'الاستقبال' : 'Front Desk'} icon={<Clock3 className="w-5 h-5 text-emerald-600" />}>
                <div className="grid grid-cols-3 gap-2">
                  <button type="button" onClick={() => openPanel('late-checkout')} className={cardBtn(panel === 'late-checkout')}>
                    <Clock3 className="w-7 h-7 text-emerald-600" />{ar ? 'مغادرة متأخرة' : 'Late check-out'}
                  </button>
                  <button type="button" onClick={() => openPanel('taxi')} className={cardBtn(panel === 'taxi')}>
                    <CarTaxiFront className="w-7 h-7 text-amber-600" />{ar ? 'تاكسي' : 'Taxi'}
                  </button>
                  <button type="button" onClick={() => openPanel('wakeup')} className={cardBtn(panel === 'wakeup')}>
                    <AlarmClock className="w-7 h-7 text-rose-600" />{ar ? 'إيقاظ' : 'Wake-up call'}
                  </button>
                  <button type="button" disabled={!!busyKey} onClick={() => send('luggage', 'LUGGAGE')} className={cardBtn()}>
                    <Luggage className="w-7 h-7 text-sky-600" />{ar ? 'مساعدة في الشنط' : 'Luggage help'}
                  </button>
                  <button type="button" onClick={() => openPanel('extend')} className={cardBtn(panel === 'extend')}>
                    <CalendarPlus className="w-7 h-7 text-violet-600" />{ar ? 'تمديد الإقامة / السعر' : 'Extend stay / price'}
                  </button>
                </div>
                <FeedbackLine k="luggage" />

                {panel === 'late-checkout' && (
                  <div className="mt-3 space-y-2">
                    <label className="block text-sm font-bold">{ar ? 'عايز تغادر الساعة كام؟' : 'What time would you like to leave?'}</label>
                    <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} className={inputCls} />
                    <button
                      type="button" disabled={!!busyKey} className={sendBtnCls}
                      onClick={async () => {
                        const at = needWhen('late-checkout');
                        if (at && await send('late-checkout', 'LATE_CHECKOUT', { scheduledAt: at })) setPanel('');
                      }}
                    >
                      {busyKey === 'late-checkout' ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : ar ? 'ابعت الطلب' : 'Send request'}
                    </button>
                    <FeedbackLine k="late-checkout" />
                  </div>
                )}
                {panel === 'taxi' && (
                  <div className="mt-3 space-y-2">
                    <label className="block text-sm font-bold">{ar ? 'التاكسي إمتى؟' : 'When do you need the taxi?'}</label>
                    <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} className={inputCls} />
                    <label className="block text-sm font-bold">{ar ? 'رايح فين؟' : 'Where to?'}</label>
                    <input
                      type="text" value={details} maxLength={300}
                      onChange={(e) => setDetails(e.target.value)}
                      placeholder={ar ? 'المكان اللي رايحه…' : 'Destination…'}
                      className={inputCls}
                    />
                    <button
                      type="button" disabled={!!busyKey} className={sendBtnCls}
                      onClick={async () => {
                        const at = needWhen('taxi');
                        if (!at) return;
                        if (!details.trim()) {
                          setFeedback({ key: 'taxi', ok: false, text: ar ? 'اكتب المكان اللي رايحه الأول' : 'Write your destination first' });
                          return;
                        }
                        if (await send('taxi', 'TAXI', { scheduledAt: at, details: details.trim() })) setPanel('');
                      }}
                    >
                      {busyKey === 'taxi' ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : ar ? 'احجز التاكسي' : 'Book taxi'}
                    </button>
                    <FeedbackLine k="taxi" />
                  </div>
                )}
                {panel === 'wakeup' && (
                  <div className="mt-3 space-y-2">
                    <label className="block text-sm font-bold">{ar ? 'نصحّيك إمتى؟' : 'When should we wake you?'}</label>
                    <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} className={inputCls} />
                    <button
                      type="button" disabled={!!busyKey} className={sendBtnCls}
                      onClick={async () => {
                        const at = needWhen('wakeup');
                        if (at && await send('wakeup', 'WAKEUP', { scheduledAt: at })) setPanel('');
                      }}
                    >
                      {busyKey === 'wakeup' ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : ar ? 'ابعت طلب الإيقاظ' : 'Send wake-up request'}
                    </button>
                    <FeedbackLine k="wakeup" />
                  </div>
                )}
                {panel === 'extend' && (
                  <div className="mt-3 space-y-2">
                    <label className="block text-sm font-bold">
                      {ar ? 'عايز تمدّد لحد إمتى؟ أو اسأل عن السعر' : 'Extend until when? Or ask about the price'}
                    </label>
                    <textarea
                      value={details}
                      onChange={(e) => setDetails(e.target.value.slice(0, 500))}
                      rows={2}
                      placeholder={ar ? 'مثال: عايز أمدّد ليلتين كمان، السعر كام؟' : 'e.g. I would like two more nights — what is the price?'}
                      className={inputCls}
                    />
                    <button
                      type="button" disabled={!!busyKey} className={sendBtnCls}
                      onClick={async () => {
                        if (!details.trim()) {
                          setFeedback({ key: 'extend', ok: false, text: ar ? 'اكتب طلبك الأول' : 'Write your request first' });
                          return;
                        }
                        if (await send('extend', 'EXTEND_STAY', { details: details.trim() })) setPanel('');
                      }}
                    >
                      {busyKey === 'extend' ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : ar ? 'ابعت للاستقبال' : 'Send to front desk'}
                    </button>
                    <FeedbackLine k="extend" />
                  </div>
                )}
              </Section>

              {/* ===== Buffet ===== */}
              {data.menu.length > 0 && (
                <Section title={ar ? 'البوفيه' : 'Buffet'} icon={<UtensilsCrossed className="w-5 h-5 text-orange-600" />}>
                  <div className="mb-3 flex items-start gap-1.5 rounded-lg bg-amber-50 dark:bg-amber-950 p-2.5 text-sm font-bold text-amber-800 dark:text-amber-300">
                    <Info className="w-4 h-4 mt-0.5 shrink-0" />
                    <span>{ar ? 'طلب البوفيه بيضاف على حساب غرفتك وتدفعه مع المغادرة.' : 'Buffet orders are added to your room account, payable at check-out.'}</span>
                  </div>
                  <div className="space-y-2">
                    {data.menu.map((item) => {
                      const qty = cart[item.id] || 0;
                      return (
                        <div key={item.id} className="flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3">
                          <div className="flex-1 min-w-0">
                            <div className="font-extrabold text-sm truncate">{ar ? item.nameAr || item.nameEn : item.nameEn || item.nameAr}</div>
                            {item.category ? <div className="text-xs text-slate-500">{item.category}</div> : null}
                          </div>
                          <div className="font-extrabold text-sm whitespace-nowrap">{item.price.toLocaleString(ar ? 'ar-EG' : 'en-US')}</div>
                          <div className="flex items-center gap-1">
                            <button
                              type="button" aria-label={ar ? 'نقص' : 'Less'} disabled={qty === 0}
                              onClick={() => setCart((c) => ({ ...c, [item.id]: Math.max(0, qty - 1) }))}
                              className="w-9 h-9 rounded-lg border-2 border-slate-200 dark:border-slate-700 flex items-center justify-center disabled:opacity-30 font-black"
                            >
                              <Minus className="w-4 h-4" />
                            </button>
                            <span className="w-7 text-center font-black">{qty}</span>
                            <button
                              type="button" aria-label={ar ? 'زود' : 'More'}
                              onClick={() => setCart((c) => ({ ...c, [item.id]: Math.min(20, qty + 1) }))}
                              className="w-9 h-9 rounded-lg bg-amber-500 text-slate-950 flex items-center justify-center font-black"
                            >
                              <Plus className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  <div className="mt-3 flex items-center justify-between font-extrabold">
                    <span>{ar ? 'الإجمالي' : 'Total'}</span>
                    <span>{cartTotal.toLocaleString(ar ? 'ar-EG' : 'en-US')}</span>
                  </div>
                  <button
                    type="button" disabled={!!busyKey || cartItems.length === 0}
                    className={`${sendBtnCls} mt-2`}
                    onClick={async () => {
                      const ok = await send('buffet', 'BUFFET_ORDER', {
                        items: cartItems.map((m) => ({ menuItemId: m.id, quantity: cart[m.id] }))
                      });
                      if (ok) setCart({});
                    }}
                  >
                    {busyKey === 'buffet'
                      ? ar ? 'جارٍ الإرسال…' : 'Sending…'
                      : cartItems.length === 0
                        ? ar ? 'اختر صنفًا الأول' : 'Pick an item first'
                        : ar ? 'ابعت طلب البوفيه' : 'Send buffet order'}
                  </button>
                  <FeedbackLine k="buffet" />
                </Section>
              )}

              {/* ===== Guide ===== */}
              {hasGuide && guide && (
                <Section title={ar ? 'دليل الإقامة' : 'Stay Guide'} icon={<Info className="w-5 h-5 text-sky-600" />}>
                  <div className="space-y-2 text-sm">
                    {guide.wifiName && (
                      <div className="flex items-start gap-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 p-3">
                        <Wifi className="w-5 h-5 text-sky-600 shrink-0" />
                        <div>
                          <div className="font-extrabold">{ar ? 'الواي فاي' : 'Wi-Fi'}: <span dir="ltr">{guide.wifiName}</span></div>
                          {guide.wifiPassword && (
                            <div className="text-slate-600 dark:text-slate-300">
                              {ar ? 'كلمة السر' : 'Password'}: <span dir="ltr" className="font-bold select-all">{guide.wifiPassword}</span>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                    {guide.buffetTimes && (
                      <div className="flex items-start gap-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 p-3">
                        <UtensilsCrossed className="w-5 h-5 text-orange-600 shrink-0" />
                        <div>
                          <div className="font-extrabold">{ar ? 'مواعيد البوفيه' : 'Buffet times'}</div>
                          <div className="whitespace-pre-line text-slate-600 dark:text-slate-300">{guide.buffetTimes}</div>
                        </div>
                      </div>
                    )}
                    {guide.frontDeskPhone && (
                      <a
                        href={`tel:${guide.frontDeskPhone}`}
                        className="flex items-center gap-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 p-3 font-extrabold"
                      >
                        <Phone className="w-5 h-5 text-emerald-600 shrink-0" />
                        <span>{ar ? 'الاستقبال' : 'Front desk'}: <span dir="ltr">{guide.frontDeskPhone}</span></span>
                      </a>
                    )}
                    {guideInfo && (
                      <div className="rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 p-3 whitespace-pre-line text-slate-700 dark:text-slate-200">
                        {guideInfo}
                      </div>
                    )}
                  </div>
                </Section>
              )}

              {/* ===== Message to management ===== */}
              <Section title={ar ? 'رسالة للإدارة' : 'Message to Management'} icon={<MessageSquareText className="w-5 h-5 text-violet-600" />}>
                {panel !== 'manager' ? (
                  <button type="button" onClick={() => openPanel('manager')} className={`${cardBtn()} w-full`}>
                    <MessageSquareText className="w-7 h-7 text-violet-600" />
                    {ar ? 'اكتب رسالة للإدارة' : 'Write to management'}
                  </button>
                ) : (
                  <div className="space-y-2">
                    <textarea
                      value={details}
                      onChange={(e) => setDetails(e.target.value.slice(0, 1000))}
                      rows={3}
                      placeholder={ar ? 'رسالتك هتوصل للإدارة مباشرة…' : 'Your message goes straight to management…'}
                      className={inputCls}
                    />
                    <button
                      type="button" disabled={!!busyKey} className={sendBtnCls}
                      onClick={async () => {
                        if (!details.trim()) {
                          setFeedback({ key: 'manager', ok: false, text: ar ? 'اكتب الرسالة الأول' : 'Write your message first' });
                          return;
                        }
                        if (await send('manager', 'MANAGER_MESSAGE', { details: details.trim() })) setPanel('');
                      }}
                    >
                      {busyKey === 'manager' ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : ar ? 'ابعت الرسالة' : 'Send message'}
                    </button>
                    <FeedbackLine k="manager" />
                  </div>
                )}
                {panel !== 'manager' && <FeedbackLine k="manager" />}
              </Section>

              {/* ===== SOS ===== */}
              <section className="rounded-2xl border-2 border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 p-3">
                {!sosConfirm ? (
                  <button
                    type="button"
                    onClick={() => { setSosConfirm(true); setFeedback(null); }}
                    className="w-full flex items-center justify-center gap-2 rounded-2xl bg-rose-600 hover:bg-rose-700 text-white font-black text-lg py-4 active:scale-[0.99]"
                  >
                    <Siren className="w-7 h-7" />
                    {ar ? 'SOS — محتاج مساعدة عاجلة' : 'SOS — I need urgent help'}
                  </button>
                ) : (
                  <div className="space-y-2">
                    <p className="font-extrabold text-rose-800 dark:text-rose-200 text-center">
                      {ar ? 'متأكد؟ هنبعت نداء استغاثة للاستقبال والإدارة حالًا.' : 'Are you sure? We will alert front desk and management right now.'}
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button" disabled={!!busyKey}
                        onClick={async () => { if (await send('sos', 'SOS')) setSosConfirm(false); }}
                        className="rounded-2xl bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white font-black text-base py-4"
                      >
                        {busyKey === 'sos' ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : ar ? 'أيوه، ابعت SOS' : 'Yes, send SOS'}
                      </button>
                      <button
                        type="button" disabled={!!busyKey}
                        onClick={() => setSosConfirm(false)}
                        className="rounded-2xl border-2 border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 font-extrabold text-base py-4"
                      >
                        {ar ? 'لا، إلغاء' : 'No, cancel'}
                      </button>
                    </div>
                  </div>
                )}
                <FeedbackLine k="sos" />
              </section>

              {/* ===== My requests ===== */}
              <Section title={ar ? 'طلباتي' : 'My Requests'} icon={<ClipboardList className="w-5 h-5 text-slate-600" />}>
                {data.requests.length === 0 ? (
                  <p className="text-sm text-slate-500 px-1">
                    {ar ? 'لسه ما طلبتش حاجة — أي طلب تبعته هيظهر هنا بحالته.' : 'No requests yet — anything you send will appear here with its status.'}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {data.requests.map((r) => (
                      <div key={r.id} className="rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className={`font-extrabold text-sm ${r.type === 'SOS' ? 'text-rose-600' : ''}`}>
                            {ar ? r.titleAr || r.titleEn : r.titleEn || r.titleAr}
                          </span>
                          <span className={`px-2 py-0.5 rounded-full text-xs font-extrabold ${statusTone(r.status)}`}>
                            {statusLabel(r.status, ar)}
                          </span>
                          <span className="flex-1" />
                          <span className="text-xs text-slate-500">{fmtWhen(r.createdAt, ar)}</span>
                        </div>
                        {r.scheduledAt && (
                          <div className="text-xs text-slate-600 dark:text-slate-300 mt-1">
                            {ar ? 'الميعاد' : 'Scheduled'}: {fmtWhen(r.scheduledAt, ar)}
                          </div>
                        )}
                        {r.details && <div className="text-sm text-slate-600 dark:text-slate-300 mt-1 whitespace-pre-line">{r.details}</div>}
                        {r.amount != null && Number(r.amount) > 0 && (
                          <div className="text-sm font-bold mt-1">
                            {ar ? 'على حساب الغرفة' : 'On room account'}: {Number(r.amount).toLocaleString(ar ? 'ar-EG' : 'en-US')}
                          </div>
                        )}
                        {r.staffNote && (
                          <div className="text-sm mt-1 rounded-lg bg-sky-50 dark:bg-sky-950 text-sky-800 dark:text-sky-200 p-2">
                            {ar ? 'رد الفندق' : 'Hotel reply'}: {r.staffNote}
                          </div>
                        )}
                        {isOpenStatus(r.status) && (
                          <button
                            type="button"
                            disabled={!!busyKey}
                            onClick={() => cancelRequest(r.id)}
                            className="mt-2 px-3 py-2 rounded-lg border-2 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300 text-sm font-extrabold disabled:opacity-50"
                          >
                            {busyKey === `cancel-${r.id}` ? (ar ? 'جارٍ الإلغاء…' : 'Cancelling…') : ar ? 'إلغاء الطلب' : 'Cancel request'}
                          </button>
                        )}
                        <FeedbackLine k={`cancel-${r.id}`} />
                      </div>
                    ))}
                  </div>
                )}
              </Section>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
