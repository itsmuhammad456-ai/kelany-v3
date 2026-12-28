import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Languages, ConciergeBell, Clock3, UtensilsCrossed, MessageSquareText, Siren,
  Wifi, Phone, Info, Plus, Minus, CheckCircle2, XCircle, ClipboardList
} from 'lucide-react';
import type { Lang } from '../types';
import { apiFetch, ApiError } from '../lib/api';
import { GuestCallPanel } from '../components/GuestCallPanel';
import {
  isOpenStatus, statusLabel, statusTone, portalServiceIcon, portalServiceColor,
  formatPortalMoney,
  type PortalData, type PortalMyRequest, type PortalService
} from '../lib/guestPortal';

/**
 * Public guest services portal — /guest?token=… (بوابة خدمات النزيل).
 * No guest login: the per-stay QR token is the credential. Arabic
 * first + English toggle, big tappable cards, no dropdowns, and no
 * room controls (lights/curtains/AC) by design.
 *
 * Services are dynamic: the manager owns the catalog (staff page,
 * guest_portal.catalog) and this page renders data.services in sort
 * order, grouped by department. A free service with no needs sends
 * in one tap; time/location/note/quantity/paid opens a panel with
 * only the fields that service asks for. Special kinds keep their
 * behaviour: DND is a toggle, BUFFET_MENU shows the buffet menu,
 * MANAGER_MESSAGE is a message panel, SOS asks to confirm.
 *
 * Contract:
 *   GET  /api/public/guest-portal?token=…          → portal data
 *        404 PORTAL_LINK_INVALID / 410 PORTAL_LINK_EXPIRED
 *   POST /api/public/guest-portal/requests          → 201 { request }
 *        { token, serviceId, type, details, location, quantity,
 *          scheduledAt, items } — type DND_OFF returns { dndActive }
 *   POST /api/public/guest-portal/requests/:id/cancel
 * Every failure shows a clear message beside its button — never silent.
 */

type LoadState = 'checking' | 'ready' | 'bad' | 'expired';
interface Feedback { key: string; ok: boolean; text: string }
interface SendResult { ok: boolean; request?: PortalMyRequest; dndActive?: boolean }

const fmtWhen = (iso: string | null, ar: boolean): string => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(ar ? 'ar-EG' : 'en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
  });
};

const svcKey = (s: PortalService) => `svc-${s.id}`;
const hasQuantity = (s: PortalService) => s.maxQuantity != null && s.maxQuantity > 1;
const needsPanel = (s: PortalService) =>
  s.kind === 'MANAGER_MESSAGE' || s.needsTime || s.needsLocation || s.needsNote ||
  hasQuantity(s) || s.isPaid;

/** Module-scope components: stable types, so panel inputs keep focus. */
const FeedbackLine: React.FC<{ feedback: Feedback | null; k: string }> = ({ feedback, k }) =>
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
  const [panelId, setPanelId] = useState<number | null>(null);
  const [when, setWhen] = useState('');
  const [location, setLocation] = useState('');
  const [details, setDetails] = useState('');
  const [quantity, setQuantity] = useState(1);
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

  /** One POST for every service kind; success text is the caller's. */
  const send = async (
    key: string,
    body: Record<string, unknown>,
    successText: (r: SendResult) => string
  ): Promise<boolean> => {
    setBusyKey(key);
    setFeedback(null);
    try {
      const r = await apiFetch<SendResult>('/api/public/guest-portal/requests', {
        method: 'POST',
        body: JSON.stringify({ token, ...body })
      });
      setData((prev) => {
        if (!prev) return prev;
        const next = { ...prev };
        if (typeof r.dndActive === 'boolean') next.dndActive = r.dndActive;
        else if (body.type === 'DND_ON') next.dndActive = true;
        if (r.request) {
          next.requests = [r.request, ...prev.requests.filter((x) => x.id !== r.request!.id)];
        }
        return next;
      });
      setFeedback({ key, ok: true, text: successText(r) });
      load(true);
      return true;
    } catch (e) {
      fail(key, e);
      return false;
    } finally {
      setBusyKey('');
    }
  };

  const receivedText = (svc: PortalService) => (r: SendResult): string => {
    if (svc.kind === 'SOS') {
      return ar ? 'وصلنا نداء الاستغاثة — جايين لك حالًا' : 'SOS received — help is on the way';
    }
    const amount = Number(r.request?.amount || 0);
    if (amount > 0) {
      const money = formatPortalMoney(amount, data?.baseCurrency, ar);
      return ar
        ? `وصلنا طلبك واتضاف ${money} على حساب الغرفة — تابع حالته من «طلباتي» تحت`
        : `Request received — ${money} added to your room account. Track it under “My requests” below`;
    }
    return ar
      ? 'وصلنا طلبك — هنتابع معاك من «طلباتي» تحت'
      : 'Request received — track it under “My requests” below';
  };

  /** One-tap services (free, no needs) and the DND toggle. */
  const tapService = async (svc: PortalService) => {
    const key = svcKey(svc);
    if (svc.kind === 'DND' && data?.dndActive) {
      await send(key, { type: 'DND_OFF' }, () =>
        ar ? 'اتلغى عدم الإزعاج — تقدر تطلب أي خدمة في أي وقت' : 'Do not disturb is off — order any service any time');
      return;
    }
    if (needsPanel(svc)) {
      setPanelId((p) => (p === svc.id ? null : svc.id));
      setWhen('');
      setLocation('');
      setDetails('');
      setQuantity(1);
      setFeedback(null);
      return;
    }
    const ok = await send(key, { serviceId: svc.id, type: svc.code },
      svc.kind === 'DND'
        ? () => (ar ? 'عدم الإزعاج شغّال — مش هنزعجك لحد ما توقفه من هنا' : 'Do not disturb is on — we will not disturb you until you turn it off here')
        : receivedText(svc));
    if (ok && panelId === svc.id) setPanelId(null);
  };

  /** Panel submit: only the fields this service asks for are sent. */
  const submitPanel = async (svc: PortalService) => {
    const key = svcKey(svc);
    const body: Record<string, unknown> = { serviceId: svc.id, type: svc.code };
    if (svc.needsTime) {
      if (!when) {
        setFeedback({ key, ok: false, text: ar ? 'اختار الوقت الأول' : 'Pick a time first' });
        return;
      }
      const d = new Date(when);
      if (Number.isNaN(d.getTime())) {
        setFeedback({ key, ok: false, text: ar ? 'الوقت مش مظبوط — اختاره تاني' : 'That time is not valid — pick again' });
        return;
      }
      body.scheduledAt = d.toISOString();
    }
    if (svc.needsLocation) {
      if (!location.trim()) {
        setFeedback({ key, ok: false, text: ar ? 'اكتب المكان الأول عشان نقدر ننفذ الطلب' : 'Write the location first so we can do it' });
        return;
      }
      body.location = location.trim();
    }
    if (svc.needsNote || svc.kind === 'MANAGER_MESSAGE') {
      if (!details.trim()) {
        setFeedback({
          key, ok: false,
          text: svc.kind === 'MANAGER_MESSAGE'
            ? (ar ? 'اكتب الرسالة الأول' : 'Write your message first')
            : (ar ? 'اكتب تفاصيل الطلب الأول عشان نقدر ننفذه' : 'Write the details first so we can do it')
        });
        return;
      }
      body.details = details.trim();
    } else if (details.trim()) {
      body.details = details.trim();
    }
    if (hasQuantity(svc)) body.quantity = quantity;
    if (await send(key, body, receivedText(svc))) setPanelId(null);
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

  const cartItems = useMemo(
    () => (data?.menu || []).filter((m) => m.available !== false && (cart[m.id] || 0) > 0),
    [data, cart]
  );
  const cartQty = (id: number, maxQty?: number | null) =>
    Math.min(cart[id] || 0, Math.min(20, maxQty == null ? 20 : maxQty));
  const cartTotal = cartItems.reduce((sum, m) => sum + m.price * cartQty(m.id, m.availableQty), 0);

  const hotel = ar ? data?.hotelNameAr || data?.hotelNameEn : data?.hotelNameEn || data?.hotelNameAr;
  const guide = data?.guide;
  const guideInfo = ar ? guide?.infoAr || guide?.infoEn : guide?.infoEn || guide?.infoAr;
  const hasGuide = !!(guide && (guide.wifiName || guide.buffetTimes || guide.frontDeskPhone || guideInfo));
  const currency = data?.baseCurrency;

  // Dynamic catalog, grouped; sort order inside each group is the
  // server's. SOS sits at the bottom, the buffet menu in its section.
  const services = data?.services || [];
  const roomServices = services.filter(
    (s) => (s.kind === 'STANDARD' || s.kind === 'DND') &&
      (s.department === 'HOUSEKEEPING' || s.department === 'MAINTENANCE'));
  const frontServices = services.filter(
    (s) => s.kind === 'STANDARD' && s.department === 'FRONT_DESK');
  const buffetCards = services.filter(
    (s) => s.kind === 'STANDARD' && s.department === 'BUFFET');
  const buffetService = services.find((s) => s.kind === 'BUFFET_MENU');
  const managementServices = services.filter(
    (s) => s.kind === 'MANAGER_MESSAGE' || (s.kind === 'STANDARD' && s.department === 'MANAGEMENT'));
  const sosService = services.find((s) => s.kind === 'SOS');

  const inputCls =
    'w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 text-base';
  const sendBtnCls =
    'w-full py-3.5 rounded-xl bg-[#0d2a45] hover:bg-[#123a5e] disabled:opacity-50 text-white font-extrabold text-base';

  const svcName = (s: PortalService) => (ar ? s.nameAr || s.nameEn : s.nameEn || s.nameAr);
  const svcDesc = (s: PortalService) => (ar ? s.descriptionAr || s.descriptionEn : s.descriptionEn || s.descriptionAr);

  const renderServiceCard = (svc: PortalService) => {
    const Icon = portalServiceIcon(svc.icon);
    const color = portalServiceColor(svc.color);
    const isDnd = svc.kind === 'DND';
    const dndOn = isDnd && !!data?.dndActive;
    const active = panelId === svc.id || dndOn;
    const busy = busyKey === svcKey(svc);
    const desc = svcDesc(svc);
    return (
      <button
        key={svc.id}
        type="button"
        disabled={!!busyKey && !needsPanel(svc)}
        onClick={() => tapService(svc)}
        aria-pressed={isDnd ? dndOn : undefined}
        className={`flex flex-col items-center justify-center gap-1.5 rounded-2xl border-2 px-2 py-4 text-sm font-extrabold text-center transition active:scale-[0.98] disabled:opacity-50 ${
          svc.kind === 'MANAGER_MESSAGE' ? 'col-span-3' : ''
        } ${
          active
            ? `${color.border} ${color.softBg} text-slate-900 dark:text-slate-100`
            : 'border-slate-200 bg-white text-slate-800 hover:border-amber-400 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100'
        }`}
      >
        <Icon className={`w-7 h-7 ${color.text}`} />
        <span>{busy ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : svcName(svc)}</span>
        {isDnd && (
          <span className={`text-[11px] font-bold ${dndOn ? 'text-emerald-700 dark:text-emerald-300' : 'text-slate-500'}`}>
            {dndOn
              ? ar ? 'شغّال — اضغط للإيقاف' : 'On — tap to turn off'
              : ar ? 'اضغط للتفعيل' : 'Tap to turn on'}
          </span>
        )}
        {desc && !isDnd && (
          <span className="text-[11px] leading-snug font-semibold text-slate-500 dark:text-slate-400 line-clamp-2">{desc}</span>
        )}
        {svc.isPaid && (
          <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 text-xs font-extrabold">
            {formatPortalMoney(svc.price, currency, ar)}
          </span>
        )}
      </button>
    );
  };

  /** Panel with only the fields this service needs (+ price confirm). */
  const renderServicePanel = (svc: PortalService) => {
    const key = svcKey(svc);
    const total = svc.isPaid ? svc.price * (hasQuantity(svc) ? quantity : 1) : 0;
    const name = svcName(svc);
    return (
      <div key={`panel-${svc.id}`} className="mt-3 space-y-2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3">
        <div className="font-extrabold">{name}</div>
        {svcDesc(svc) && <p className="text-sm text-slate-500">{svcDesc(svc)}</p>}

        {hasQuantity(svc) && (
          <div>
            <label className="block text-sm font-bold mb-1">{ar ? 'الكمية' : 'Quantity'}</label>
            <div className="flex items-center gap-2">
              <button
                type="button" aria-label={ar ? 'نقص' : 'Less'} disabled={quantity <= 1}
                onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                className="w-11 h-11 rounded-xl border-2 border-slate-200 dark:border-slate-700 flex items-center justify-center disabled:opacity-30 font-black"
              >
                <Minus className="w-5 h-5" />
              </button>
              <span className="w-10 text-center text-lg font-black">{quantity}</span>
              <button
                type="button" aria-label={ar ? 'زود' : 'More'}
                disabled={quantity >= (svc.maxQuantity || 1)}
                onClick={() => setQuantity((q) => Math.min(svc.maxQuantity || 1, q + 1))}
                className="w-11 h-11 rounded-xl bg-amber-500 text-slate-950 flex items-center justify-center disabled:opacity-30 font-black"
              >
                <Plus className="w-5 h-5" />
              </button>
              <span className="text-xs font-bold text-slate-500">
                {ar ? `الحد الأقصى ${svc.maxQuantity}` : `Max ${svc.maxQuantity}`}
              </span>
            </div>
          </div>
        )}

        {svc.needsTime && (
          <div>
            <label className="block text-sm font-bold mb-1">
              {ar ? `إمتى تحب ننفذ «${name}»؟` : `When would you like “${name}”?`}
            </label>
            <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} className={inputCls} />
          </div>
        )}

        {svc.needsLocation && (
          <div>
            <label className="block text-sm font-bold mb-1">{ar ? 'المكان' : 'Location'}</label>
            <input
              type="text" value={location} maxLength={200}
              onChange={(e) => setLocation(e.target.value)}
              placeholder={ar ? 'اكتب المكان…' : 'Write the location…'}
              className={inputCls}
            />
          </div>
        )}

        {(svc.needsNote || svc.kind === 'MANAGER_MESSAGE') && (
          <div>
            <label className="block text-sm font-bold mb-1">
              {svc.kind === 'MANAGER_MESSAGE'
                ? ar ? 'رسالتك للإدارة' : 'Your message to management'
                : ar ? 'تفاصيل الطلب' : 'Request details'}
            </label>
            <textarea
              value={details}
              onChange={(e) => setDetails(e.target.value.slice(0, svc.kind === 'MANAGER_MESSAGE' ? 1000 : 500))}
              rows={3}
              placeholder={svc.kind === 'MANAGER_MESSAGE'
                ? ar ? 'رسالتك هتوصل للإدارة مباشرة…' : 'Your message goes straight to management…'
                : ar ? 'اكتب التفاصيل عشان ننفذها صح…' : 'Write the details so we get it right…'}
              className={inputCls}
            />
          </div>
        )}

        {svc.isPaid && (
          <div className="rounded-xl bg-amber-50 dark:bg-amber-950 p-3 text-sm font-bold text-amber-800 dark:text-amber-300 space-y-1">
            <div className="flex items-center justify-between">
              <span>
                {formatPortalMoney(svc.price, currency, ar)}
                {hasQuantity(svc) ? ` × ${quantity}` : ''}
              </span>
              <span className="text-base font-black">= {formatPortalMoney(total, currency, ar)}</span>
            </div>
            <p>
              {ar
                ? 'المبلغ هيتضاف على حساب غرفتك وتدفعه مع المغادرة — التأكيد بالضغط على زر الإرسال تحت.'
                : 'This is added to your room account, payable at check-out — confirm with the send button below.'}
            </p>
          </div>
        )}

        <button
          type="button" disabled={!!busyKey} className={sendBtnCls}
          onClick={() => submitPanel(svc)}
        >
          {busyKey === key
            ? ar ? 'جارٍ الإرسال…' : 'Sending…'
            : svc.isPaid
              ? ar ? `تأكيد الطلب بـ ${formatPortalMoney(total, currency, ar)}` : `Confirm for ${formatPortalMoney(total, currency, ar)}`
              : svc.kind === 'MANAGER_MESSAGE'
                ? ar ? 'ابعت الرسالة' : 'Send message'
                : ar ? 'ابعت الطلب' : 'Send request'}
        </button>
        <FeedbackLine feedback={feedback} k={key} />
      </div>
    );
  };

  /** A group of service cards + its open panel + per-card feedback. */
  const renderServiceGroup = (list: PortalService[]) => (
    <>
      <div className="grid grid-cols-3 gap-2">
        {list.map((svc) => renderServiceCard(svc))}
      </div>
      {list.map((svc) => (panelId === svc.id ? renderServicePanel(svc) : null))}
      {list.map((svc) => (panelId !== svc.id ? <FeedbackLine key={`fb-${svc.id}`} feedback={feedback} k={svcKey(svc)} /> : null))}
    </>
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
              {services.length === 0 && (
                <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-300 text-sm font-bold">
                  {ar
                    ? 'مفيش خدمات متاحة من هنا حاليًا — كلم الاستقبال وهنساعدك على طول.'
                    : 'No services are available here right now — call the front desk and we will help right away.'}
                </div>
              )}

              {/* ===== Voice call to reception (WebRTC, no number) ===== */}
              <GuestCallPanel token={token} ar={ar} />

              {/* ===== Room service (housekeeping + maintenance) ===== */}
              {roomServices.length > 0 && (
                <Section title={ar ? 'خدمة الغرفة' : 'Room Service'} icon={<ConciergeBell className="w-5 h-5 text-amber-600" />}>
                  {renderServiceGroup(roomServices)}
                </Section>
              )}

              {/* ===== Front desk ===== */}
              {frontServices.length > 0 && (
                <Section title={ar ? 'الاستقبال' : 'Front Desk'} icon={<Clock3 className="w-5 h-5 text-emerald-600" />}>
                  {renderServiceGroup(frontServices)}
                </Section>
              )}

              {/* ===== Buffet: buffet-department cards + the menu ===== */}
              {(buffetService || buffetCards.length > 0) && (
                <Section
                  title={buffetService ? svcName(buffetService) : ar ? 'البوفيه' : 'Buffet'}
                  icon={<UtensilsCrossed className="w-5 h-5 text-orange-600" />}
                >
                  {buffetCards.length > 0 && (
                    <div className={buffetService ? 'mb-3' : ''}>
                      {renderServiceGroup(buffetCards)}
                    </div>
                  )}
                  {buffetService && (
                    data.menu.length === 0 ? (
                      <p className="text-sm font-bold text-slate-500 px-1">
                        {ar
                          ? 'قائمة البوفيه مش متاحة حاليًا — كلم الاستقبال لطلبك.'
                          : 'The buffet menu is not available right now — call the front desk for your order.'}
                      </p>
                    ) : (
                      <>
                        <div className="mb-3 flex items-start gap-1.5 rounded-lg bg-amber-50 dark:bg-amber-950 p-2.5 text-sm font-bold text-amber-800 dark:text-amber-300">
                          <Info className="w-4 h-4 mt-0.5 shrink-0" />
                          <span>{ar ? 'طلب البوفيه بيضاف على حساب غرفتك وتدفعه مع المغادرة.' : 'Buffet orders are added to your room account, payable at check-out.'}</span>
                        </div>
                        <div className="space-y-2">
                          {data.menu.map((item) => {
                            const soldOut = item.available === false;
                            const maxQty = Math.min(20, item.availableQty == null ? 20 : item.availableQty);
                            const qty = soldOut ? 0 : Math.min(cart[item.id] || 0, maxQty);
                            return (
                              <div key={item.id} className={`flex items-center gap-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-3 ${soldOut ? 'opacity-60' : ''}`}>
                                <div className="flex-1 min-w-0">
                                  <div className="font-extrabold text-sm truncate">{ar ? item.nameAr || item.nameEn : item.nameEn || item.nameAr}</div>
                                  {item.category ? <div className="text-xs text-slate-500">{item.category}</div> : null}
                                  {soldOut ? (
                                    <div className="text-xs font-extrabold text-rose-600">{ar ? 'نفد — مش متاح دلوقتي' : 'Sold out — not available now'}</div>
                                  ) : item.availableQty != null && item.availableQty <= 5 ? (
                                    <div className="text-xs font-bold text-amber-600">{ar ? `باقي ${item.availableQty} بس` : `Only ${item.availableQty} left`}</div>
                                  ) : null}
                                </div>
                                <div className="font-extrabold text-sm whitespace-nowrap">{formatPortalMoney(item.price, currency, ar)}</div>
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
                                    type="button" aria-label={ar ? 'زود' : 'More'} disabled={soldOut || qty >= maxQty}
                                    onClick={() => setCart((c) => ({ ...c, [item.id]: Math.min(maxQty, qty + 1) }))}
                                    className="w-9 h-9 rounded-lg bg-amber-500 text-slate-950 flex items-center justify-center font-black disabled:opacity-30"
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
                          <span>{formatPortalMoney(cartTotal, currency, ar)}</span>
                        </div>
                        <button
                          type="button" disabled={!!busyKey || cartItems.length === 0}
                          className={`${sendBtnCls} mt-2`}
                          onClick={async () => {
                            const ok = await send(svcKey(buffetService), {
                              serviceId: buffetService.id,
                              type: buffetService.code,
                              items: cartItems.map((m) => ({ menuItemId: m.id, quantity: cartQty(m.id, m.availableQty) }))
                            }, receivedText(buffetService));
                            if (ok) setCart({});
                          }}
                        >
                          {busyKey === svcKey(buffetService)
                            ? ar ? 'جارٍ الإرسال…' : 'Sending…'
                            : cartItems.length === 0
                              ? ar ? 'اختر صنفًا الأول' : 'Pick an item first'
                              : ar ? 'ابعت طلب البوفيه' : 'Send buffet order'}
                        </button>
                        <FeedbackLine feedback={feedback} k={svcKey(buffetService)} />
                      </>
                    )
                  )}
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

              {/* ===== Message to management (+ management services) ===== */}
              {managementServices.length > 0 && (
                <Section title={ar ? 'رسالة للإدارة' : 'Message to Management'} icon={<MessageSquareText className="w-5 h-5 text-violet-600" />}>
                  {renderServiceGroup(managementServices)}
                </Section>
              )}

              {/* ===== SOS — always at the bottom ===== */}
              {sosService && (
                <section className="rounded-2xl border-2 border-rose-300 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 p-3">
                  {!sosConfirm ? (
                    <button
                      type="button"
                      onClick={() => { setSosConfirm(true); setFeedback(null); }}
                      className="w-full flex items-center justify-center gap-2 rounded-2xl bg-rose-600 hover:bg-rose-700 text-white font-black text-lg py-4 active:scale-[0.99]"
                    >
                      <Siren className="w-7 h-7" />
                      {svcName(sosService).includes('SOS') ? svcName(sosService) : `SOS — ${svcName(sosService)}`}
                    </button>
                  ) : (
                    <div className="space-y-2">
                      <p className="font-extrabold text-rose-800 dark:text-rose-200 text-center">
                        {ar ? 'متأكد؟ هنبعت نداء استغاثة للاستقبال والإدارة حالًا.' : 'Are you sure? We will alert front desk and management right now.'}
                      </p>
                      <div className="grid grid-cols-2 gap-2">
                        <button
                          type="button" disabled={!!busyKey}
                          onClick={async () => {
                            const ok = await send(svcKey(sosService),
                              { serviceId: sosService.id, type: sosService.code },
                              receivedText(sosService));
                            if (ok) setSosConfirm(false);
                          }}
                          className="rounded-2xl bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white font-black text-base py-4"
                        >
                          {busyKey === svcKey(sosService) ? (ar ? 'جارٍ الإرسال…' : 'Sending…') : ar ? 'أيوه، ابعت SOS' : 'Yes, send SOS'}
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
                  <FeedbackLine feedback={feedback} k={svcKey(sosService)} />
                </section>
              )}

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
                          {r.quantity != null && r.quantity > 1 && (
                            <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-xs font-extrabold">
                              × {r.quantity}
                            </span>
                          )}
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
                            {ar ? 'على حساب الغرفة' : 'On room account'}: {formatPortalMoney(Number(r.amount), currency, ar)}
                            {r.quantity != null && r.quantity > 1 && r.unitPrice
                              ? ` (${formatPortalMoney(Number(r.unitPrice), currency, ar)} × ${r.quantity})`
                              : ''}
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
                        <FeedbackLine feedback={feedback} k={`cancel-${r.id}`} />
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
