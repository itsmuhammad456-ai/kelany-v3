import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ConciergeBell, Siren, AlarmClockCheck, ClipboardList, QrCode, Copy, MessageCircle,
  Printer, Ban, RefreshCw, CheckCircle2, Play, Inbox, XCircle, Settings2, BedDouble
} from 'lucide-react';
import type { Lang, UserSession } from '../types';
import { apiFetch, ApiError } from '../lib/api';
import { HelpTip } from '../components/HelpTip';
import {
  departmentLabel, isOpenStatus, statusLabel, statusTone,
  GUEST_PORTAL_HELP_AR, GUEST_PORTAL_HELP_EN,
  type IssuedPortalLink, type PortalGuide, type PortalStay, type StaffGuestRequest
} from '../lib/guestPortal';

/**
 * Staff board for the guest services portal (طلبات النزلاء).
 * - guest_portal.view: live request board + counters + filters.
 * - guest_portal.issue: per-stay QR links (issue / WhatsApp / print / revoke).
 * - admin.settings: guide settings (Wi-Fi, buffet times, phone, info)
 *   shown and saved only for managers.
 * Guest-typed text renders as text nodes only — never markup.
 */

const EMPTY_GUIDE: PortalGuide = {
  wifiName: '', wifiPassword: '', buffetTimes: '', frontDeskPhone: '', infoAr: '', infoEn: ''
};

const fmtWhen = (iso: string | null, ar: boolean): string => {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(ar ? 'ar-EG' : 'en-GB', {
    weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
  });
};

const fmtAge = (minutes: number, ar: boolean): string => {
  const m = Math.max(0, Math.round(minutes || 0));
  if (m < 60) return ar ? `منذ ${m} دقيقة` : `${m} min ago`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return ar
    ? `منذ ${h} ساعة${rest ? ` و${rest} دقيقة` : ''}`
    : `${h}h${rest ? ` ${rest}m` : ''} ago`;
};

export const GuestRequestsPage: React.FC<{
  lang: Lang;
  user: UserSession;
  refreshSignal: number;
}> = ({ lang, user, refreshSignal }) => {
  const ar = lang === 'ar';
  const perms = new Set(user.permissions || []);
  const canView = perms.has('guest_portal.view');
  const canIssue = perms.has('guest_portal.issue');
  const canSettings = perms.has('admin.settings');

  const [requests, setRequests] = useState<StaffGuestRequest[]>([]);
  const [counts, setCounts] = useState({ open: 0, sos: 0, overdue: 0 });
  const [statusFilter, setStatusFilter] = useState<'open' | 'all'>('open');
  const [deptFilter, setDeptFilter] = useState('');
  const [departments, setDepartments] = useState<string[]>([]);
  const [notes, setNotes] = useState<Record<number, string>>({});
  const [stays, setStays] = useState<PortalStay[]>([]);
  const [share, setShare] = useState<IssuedPortalLink | null>(null);
  const [guide, setGuide] = useState<PortalGuide>(EMPTY_GUIDE);
  const [guideOpen, setGuideOpen] = useState(false);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState('');
  const [okMsg, setOkMsg] = useState('');
  const [copied, setCopied] = useState(false);
  const firstLoad = useRef(true);

  const loadRequests = useCallback(async () => {
    if (!canView) return;
    const qs = new URLSearchParams({ status: statusFilter });
    if (deptFilter) qs.set('department', deptFilter);
    try {
      const r = await apiFetch<{ requests: StaffGuestRequest[]; counts: { open: number; sos: number; overdue: number } }>(
        `/api/guest-portal/requests?${qs.toString()}`
      );
      setRequests(r.requests || []);
      if (r.counts) setCounts(r.counts);
      // Department filter cards come from the unfiltered board, so the
      // server's own department keys are what get sent back as filters.
      if (!deptFilter) {
        setDepartments((prev) => {
          const seen = new Set(prev);
          (r.requests || []).forEach((x) => { if (x.department) seen.add(x.department); });
          return [...seen];
        });
      }
      if (firstLoad.current) setMsg('');
    } catch (e) {
      setMsg((e as ApiError).message || (ar ? 'تعذّر تحميل طلبات النزلاء' : 'Could not load guest requests'));
    } finally {
      firstLoad.current = false;
    }
  }, [canView, statusFilter, deptFilter, ar]);

  const loadStays = useCallback(async () => {
    if (!canIssue) return;
    try {
      const r = await apiFetch<{ stays: PortalStay[] }>('/api/guest-portal/stays');
      setStays(r.stays || []);
    } catch (e) {
      setMsg((e as ApiError).message || (ar ? 'تعذّر تحميل الإقامات الحالية' : 'Could not load current stays'));
    }
  }, [canIssue, ar]);

  useEffect(() => { loadRequests(); }, [loadRequests, refreshSignal]);
  useEffect(() => { loadStays(); }, [loadStays, refreshSignal]);

  // Light polling: a guest SOS must surface even without a live event.
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') loadRequests();
    }, 30000);
    return () => window.clearInterval(timer);
  }, [loadRequests]);

  const setStatus = async (id: number, status: 'RECEIVED' | 'IN_PROGRESS' | 'DONE' | 'REJECTED') => {
    setBusy(`status-${id}`);
    setMsg('');
    setOkMsg('');
    try {
      const note = (notes[id] || '').trim();
      await apiFetch(`/api/guest-portal/requests/${id}/status`, {
        method: 'POST',
        body: JSON.stringify(note ? { status, note } : { status })
      });
      setNotes((n) => ({ ...n, [id]: '' }));
      setOkMsg(ar ? 'اتحدّثت حالة الطلب — النزيل شايفها على موبايله' : 'Request updated — the guest sees it on their phone');
      loadRequests();
    } catch (e) {
      setMsg((e as ApiError).message || (ar ? 'تعذّر تحديث حالة الطلب' : 'Could not update the request'));
    } finally {
      setBusy('');
    }
  };

  const issueLink = async (stayId: number) => {
    setBusy(`issue-${stayId}`);
    setMsg('');
    setOkMsg('');
    setCopied(false);
    try {
      const r = await apiFetch<IssuedPortalLink>('/api/guest-portal/tokens', {
        method: 'POST',
        body: JSON.stringify({ stayId, origin: window.location.origin })
      });
      setShare(r);
      loadStays();
    } catch (e) {
      setMsg((e as ApiError).message || (ar ? 'تعذّر توليد رابط الخدمات' : 'Could not issue the services link'));
    } finally {
      setBusy('');
    }
  };

  const revokeLink = async (stayId: number) => {
    setBusy(`revoke-${stayId}`);
    setMsg('');
    setOkMsg('');
    try {
      await apiFetch(`/api/guest-portal/tokens/${stayId}/revoke`, { method: 'POST', body: '{}' });
      setShare(null);
      setOkMsg(ar ? 'اتلغى رابط الخدمات — الـ QR القديم مش هيشتغل' : 'Services link revoked — the old QR no longer works');
      loadStays();
    } catch (e) {
      setMsg((e as ApiError).message || (ar ? 'تعذّر إلغاء الرابط' : 'Could not revoke the link'));
    } finally {
      setBusy('');
    }
  };

  const copyLink = async () => {
    if (!share) return;
    try {
      await navigator.clipboard.writeText(share.link);
      setCopied(true);
    } catch {
      setMsg(ar ? 'تعذّر النسخ التلقائي — انسخ الرابط يدويًا من الخانة' : 'Auto-copy failed — copy the link manually');
    }
  };

  const printQr = () => {
    if (!share) return;
    const w = window.open('', '_blank', 'width=480,height=640');
    if (!w) {
      setMsg(ar ? 'المتصفح منع نافذة الطباعة — اسمح بالنوافذ المنبثقة وحاول تاني' : 'Popup blocked — allow popups and retry printing');
      return;
    }
    const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    w.document.write(
      `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><title>خدمات النزيل — غرفة ${esc(share.roomNumber)}</title>` +
      `<style>body{font-family:sans-serif;text-align:center;padding:24px}img{width:320px;height:320px}h1{font-size:22px}p{font-size:14px;word-break:break-all}</style></head><body>` +
      `<h1>خدمات النزيل — غرفة ${esc(share.roomNumber)}</h1>` +
      `<p>امسح الرمز لطلب أي خدمة من موبايلك<br>Scan for guest services</p>` +
      `<img src="${esc(share.qrDataUrl)}" alt="QR"><p dir="ltr">${esc(share.link)}</p>` +
      `<script>window.onload=function(){window.print()}<\/script></body></html>`
    );
    w.document.close();
  };

  const openGuide = async () => {
    setGuideOpen(true);
    setMsg('');
    try {
      const r = await apiFetch<{ settings: PortalGuide }>('/api/guest-portal/guide-settings');
      setGuide({ ...EMPTY_GUIDE, ...(r.settings || {}) });
    } catch (e) {
      setMsg((e as ApiError).message || (ar ? 'تعذّر تحميل إعدادات الدليل' : 'Could not load guide settings'));
    }
  };

  const saveGuide = async () => {
    setBusy('guide');
    setMsg('');
    setOkMsg('');
    try {
      const r = await apiFetch<{ settings: PortalGuide }>('/api/guest-portal/guide-settings', {
        method: 'PUT',
        body: JSON.stringify(guide)
      });
      if (r.settings) setGuide({ ...EMPTY_GUIDE, ...r.settings });
      setOkMsg(ar ? 'اتحفظت إعدادات الدليل — النزلاء شايفينها دلوقتي' : 'Guide settings saved — guests see them now');
    } catch (e) {
      setMsg((e as ApiError).message || (ar ? 'تعذّر حفظ إعدادات الدليل' : 'Could not save guide settings'));
    } finally {
      setBusy('');
    }
  };

  const filterCard = (active: boolean) =>
    `px-3 py-2 rounded-xl border-2 text-sm font-extrabold transition ${
      active
        ? 'border-[#0d2a45] bg-[#0d2a45] text-white'
        : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:border-amber-400'
    }`;
  const inputCls = 'w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-transparent p-2.5 text-sm';

  const actionBtn = (tone: string) =>
    `flex items-center gap-1 px-3 py-2 rounded-lg text-sm font-extrabold disabled:opacity-50 ${tone}`;

  return (
    <div className="h-full flex flex-col gap-3 overflow-y-auto p-1">
      <div className="flex flex-wrap items-center gap-2 shrink-0">
        <h1 className="text-lg font-extrabold flex items-center gap-2">
          <ConciergeBell className="w-5 h-5 text-amber-600" />
          {ar ? 'طلبات النزلاء' : 'Guest Requests'}
        </h1>
        <HelpTip text={ar ? GUEST_PORTAL_HELP_AR : GUEST_PORTAL_HELP_EN} label={ar ? 'شرح: طلبات النزلاء' : 'About guest requests'} />
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => { loadRequests(); loadStays(); }}
          className="px-3 py-1.5 rounded-lg border text-xs font-bold flex items-center gap-1"
        >
          <RefreshCw className="w-4 h-4" /> {ar ? 'تحديث' : 'Refresh'}
        </button>
        {canSettings && (
          <button type="button" onClick={() => (guideOpen ? setGuideOpen(false) : openGuide())} className="px-3 py-1.5 rounded-lg border text-xs font-bold flex items-center gap-1">
            <Settings2 className="w-4 h-4" /> {ar ? 'إعدادات الدليل' : 'Guide settings'}
          </button>
        )}
      </div>

      {msg && <div className="p-2.5 rounded-lg bg-rose-50 dark:bg-rose-950 text-rose-700 dark:text-rose-300 text-sm font-bold shrink-0">{msg}</div>}
      {okMsg && <div className="p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 text-sm font-bold shrink-0">{okMsg}</div>}

      {!canView && !canIssue && (
        <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950 text-amber-800 dark:text-amber-300 text-sm font-bold">
          {ar ? 'معندكش صلاحية بوابة خدمات النزيل — اطلبها من المدير.' : 'You do not have guest-portal permission — ask your manager.'}
        </div>
      )}

      {/* Guide settings — managers only (admin.settings) */}
      {canSettings && guideOpen && (
        <section className="rounded-2xl border bg-white dark:bg-slate-900 p-3 shrink-0">
          <h2 className="font-extrabold mb-1">{ar ? 'دليل الإقامة اللي بيشوفه النزيل' : 'Stay guide guests see'}</h2>
          <p className="text-xs text-slate-500 mb-3">
            {ar ? 'سيب أي خانة فاضية وهتختفي من صفحة النزيل.' : 'Leave a field empty and it disappears from the guest page.'}
          </p>
          <div className="grid sm:grid-cols-2 gap-2">
            <label className="block">
              <span className="text-xs font-bold">{ar ? 'اسم شبكة الواي فاي' : 'Wi-Fi network name'}</span>
              <input value={guide.wifiName} onChange={(e) => setGuide({ ...guide, wifiName: e.target.value })} className={inputCls} dir="ltr" />
            </label>
            <label className="block">
              <span className="text-xs font-bold">{ar ? 'كلمة سر الواي فاي' : 'Wi-Fi password'}</span>
              <input value={guide.wifiPassword} onChange={(e) => setGuide({ ...guide, wifiPassword: e.target.value })} className={inputCls} dir="ltr" />
            </label>
            <label className="block">
              <span className="text-xs font-bold">{ar ? 'تليفون الاستقبال' : 'Front-desk phone'}</span>
              <input value={guide.frontDeskPhone} onChange={(e) => setGuide({ ...guide, frontDeskPhone: e.target.value })} className={inputCls} dir="ltr" />
            </label>
            <label className="block">
              <span className="text-xs font-bold">{ar ? 'مواعيد البوفيه' : 'Buffet times'}</span>
              <input value={guide.buffetTimes} onChange={(e) => setGuide({ ...guide, buffetTimes: e.target.value })} className={inputCls} placeholder={ar ? 'فطار 7–10، عشا 7–10' : 'Breakfast 7–10, dinner 7–10'} />
            </label>
            <label className="block">
              <span className="text-xs font-bold">{ar ? 'معلومات إضافية (عربي)' : 'Extra info (Arabic)'}</span>
              <textarea value={guide.infoAr} onChange={(e) => setGuide({ ...guide, infoAr: e.target.value })} rows={3} className={inputCls} />
            </label>
            <label className="block">
              <span className="text-xs font-bold">{ar ? 'معلومات إضافية (إنجليزي)' : 'Extra info (English)'}</span>
              <textarea value={guide.infoEn} onChange={(e) => setGuide({ ...guide, infoEn: e.target.value })} rows={3} className={inputCls} dir="ltr" />
            </label>
          </div>
          <button
            type="button" disabled={busy === 'guide'} onClick={saveGuide}
            className="mt-3 px-5 py-2.5 rounded-xl bg-[#0d2a45] hover:bg-[#123a5e] disabled:opacity-50 text-white font-extrabold"
          >
            {busy === 'guide' ? (ar ? 'جارٍ الحفظ…' : 'Saving…') : ar ? 'حفظ الدليل' : 'Save guide'}
          </button>
        </section>
      )}

      {canView && (
        <>
          {/* Counters */}
          <div className="grid grid-cols-3 gap-2 shrink-0">
            <div className="rounded-xl border bg-white dark:bg-slate-900 p-3 text-center">
              <ClipboardList className="w-5 h-5 mx-auto text-amber-600" />
              <div className="text-2xl font-black">{counts.open}</div>
              <div className="text-xs font-bold text-slate-500">{ar ? 'طلبات مفتوحة' : 'Open requests'}</div>
            </div>
            <div className={`rounded-xl border p-3 text-center ${counts.sos > 0 ? 'bg-rose-600 text-white border-rose-600' : 'bg-white dark:bg-slate-900'}`}>
              <Siren className={`w-5 h-5 mx-auto ${counts.sos > 0 ? 'text-white' : 'text-rose-600'}`} />
              <div className="text-2xl font-black">{counts.sos}</div>
              <div className={`text-xs font-bold ${counts.sos > 0 ? 'text-rose-100' : 'text-slate-500'}`}>SOS</div>
            </div>
            <div className="rounded-xl border bg-white dark:bg-slate-900 p-3 text-center">
              <AlarmClockCheck className="w-5 h-5 mx-auto text-orange-600" />
              <div className="text-2xl font-black">{counts.overdue}</div>
              <div className="text-xs font-bold text-slate-500">{ar ? 'متأخرة' : 'Overdue'}</div>
            </div>
          </div>

          {/* Filters — cards, no dropdowns */}
          <div className="flex flex-wrap gap-2 shrink-0">
            <button type="button" onClick={() => setStatusFilter('open')} className={filterCard(statusFilter === 'open')}>
              {ar ? 'المفتوحة' : 'Open'}
            </button>
            <button type="button" onClick={() => setStatusFilter('all')} className={filterCard(statusFilter === 'all')}>
              {ar ? 'الكل' : 'All'}
            </button>
            <span className="w-px bg-slate-300 dark:bg-slate-700 mx-1" aria-hidden="true" />
            <button type="button" onClick={() => setDeptFilter('')} className={filterCard(deptFilter === '')}>
              {ar ? 'كل الأقسام' : 'All departments'}
            </button>
            {departments.map((d) => (
              <button key={d} type="button" onClick={() => setDeptFilter(d)} className={filterCard(deptFilter === d)}>
                {departmentLabel(d, ar)}
              </button>
            ))}
          </div>

          {/* Requests */}
          {requests.length === 0 ? (
            <div className="p-4 rounded-xl border bg-white dark:bg-slate-900 text-sm font-bold text-slate-500 text-center">
              {statusFilter === 'open'
                ? ar ? 'مفيش طلبات مفتوحة — كله تمام.' : 'No open requests — all clear.'
                : ar ? 'مفيش طلبات لسه.' : 'No requests yet.'}
            </div>
          ) : (
            <div className="space-y-2">
              {requests.map((r) => {
                const open = isOpenStatus(r.status);
                const sos = r.type === 'SOS';
                return (
                  <article
                    key={r.id}
                    className={`rounded-2xl border-2 bg-white dark:bg-slate-900 p-3 ${
                      sos && open ? 'border-rose-500' : r.overdue && open ? 'border-orange-400' : 'border-slate-200 dark:border-slate-800'
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="px-2.5 py-1 rounded-lg bg-[#0d2a45] text-white font-black text-sm">
                        {ar ? `غرفة ${r.roomNumber}` : `Room ${r.roomNumber}`}
                      </span>
                      <span className="font-bold text-sm">{r.guestName}</span>
                      <span className={`font-extrabold ${sos ? 'text-rose-600' : ''}`}>
                        {sos && <Siren className="w-4 h-4 inline-block me-1 -mt-0.5" />}
                        {r.titleAr}
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-xs font-bold">
                        {departmentLabel(r.department, ar)}
                      </span>
                      <span className={`px-2 py-0.5 rounded-full text-xs font-extrabold ${statusTone(r.status)}`}>
                        {statusLabel(r.status, ar)}
                      </span>
                      {r.overdue && open && (
                        <span className="px-2 py-0.5 rounded-full bg-orange-100 text-orange-800 dark:bg-orange-950 dark:text-orange-300 text-xs font-extrabold">
                          {ar ? 'متأخر' : 'Overdue'}
                        </span>
                      )}
                      <span className="flex-1" />
                      <span className="text-xs font-bold text-slate-500" title={fmtWhen(r.createdAt, ar)}>
                        {fmtAge(r.ageMinutes, ar)}
                      </span>
                    </div>
                    {r.scheduledAt && (
                      <div className="text-sm font-bold mt-1.5">
                        {ar ? 'الميعاد المطلوب' : 'Requested time'}: {fmtWhen(r.scheduledAt, ar)}
                      </div>
                    )}
                    {r.details && <p className="text-sm text-slate-700 dark:text-slate-200 mt-1 whitespace-pre-line">{r.details}</p>}
                    {r.amount != null && Number(r.amount) > 0 && (
                      <div className="text-sm font-extrabold mt-1">
                        {ar ? 'على حساب الغرفة' : 'On room account'}: {Number(r.amount).toLocaleString(ar ? 'ar-EG' : 'en-US')}
                      </div>
                    )}
                    {open && (
                      <div className="mt-2.5 flex flex-wrap items-center gap-2">
                        <input
                          value={notes[r.id] || ''}
                          onChange={(e) => setNotes((n) => ({ ...n, [r.id]: e.target.value.slice(0, 300) }))}
                          placeholder={ar ? 'ملحوظة للنزيل (اختياري)…' : 'Note to guest (optional)…'}
                          className="flex-1 min-w-[180px] rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent px-2.5 py-2 text-sm"
                        />
                        {(r.status === 'NEW' || r.status === 'PENDING') && (
                          <button type="button" disabled={busy === `status-${r.id}`} onClick={() => setStatus(r.id, 'RECEIVED')}
                            className={actionBtn('bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200')}>
                            <Inbox className="w-4 h-4" /> {ar ? 'استلام' : 'Receive'}
                          </button>
                        )}
                        {r.status !== 'IN_PROGRESS' && (
                          <button type="button" disabled={busy === `status-${r.id}`} onClick={() => setStatus(r.id, 'IN_PROGRESS')}
                            className={actionBtn('bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200')}>
                            <Play className="w-4 h-4" /> {ar ? 'بدء التنفيذ' : 'Start'}
                          </button>
                        )}
                        <button type="button" disabled={busy === `status-${r.id}`} onClick={() => setStatus(r.id, 'DONE')}
                          className={actionBtn('bg-emerald-600 text-white hover:bg-emerald-700')}>
                          <CheckCircle2 className="w-4 h-4" /> {ar ? 'إتمام' : 'Done'}
                        </button>
                        <button type="button" disabled={busy === `status-${r.id}`} onClick={() => setStatus(r.id, 'REJECTED')}
                          className={actionBtn('bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300 border border-rose-200 dark:border-rose-800')}>
                          <XCircle className="w-4 h-4" /> {ar ? 'رفض' : 'Decline'}
                        </button>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* Current stays → QR issuing */}
      {canIssue && (
        <section className="rounded-2xl border bg-white dark:bg-slate-900 p-3 shrink-0">
          <h2 className="font-extrabold flex items-center gap-2 mb-1">
            <QrCode className="w-5 h-5 text-amber-600" />
            {ar ? 'الإقامات الحالية — رابط خدمات لكل نزيل' : 'Current stays — a services link per guest'}
          </h2>
          <p className="text-xs text-slate-500 mb-3">
            {ar
              ? 'ولّد الرابط وابعه واتساب للنزيل أو اطبع الـ QR وحطه في الغرفة. توليد رابط جديد بيلغي القديم.'
              : 'Issue the link and WhatsApp it to the guest, or print the QR for the room. Issuing a new link cancels the old one.'}
          </p>

          {share && (
            <div className="mb-3 rounded-2xl border-2 border-amber-400 bg-amber-50 dark:bg-amber-950/40 p-3 flex flex-col sm:flex-row items-center gap-3">
              <img src={share.qrDataUrl} alt={ar ? 'رمز QR لخدمات النزيل' : 'Guest services QR'} className="w-40 h-40 rounded-xl bg-white p-1" />
              <div className="flex-1 w-full space-y-2">
                <div className="font-extrabold">
                  {ar ? `غرفة ${share.roomNumber}` : `Room ${share.roomNumber}`} — {share.guestName}
                </div>
                <input readOnly value={share.link} dir="ltr" onFocus={(e) => e.target.select()} className={inputCls} />
                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={copyLink} className={actionBtn('bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-600')}>
                    <Copy className="w-4 h-4" /> {copied ? (ar ? 'اتنسخ ✓' : 'Copied ✓') : ar ? 'نسخ الرابط' : 'Copy link'}
                  </button>
                  {share.whatsappUrl && (
                    <a href={share.whatsappUrl} target="_blank" rel="noreferrer" className={actionBtn('bg-emerald-600 text-white hover:bg-emerald-700')}>
                      <MessageCircle className="w-4 h-4" /> {ar ? 'ابعت واتساب' : 'Send WhatsApp'}
                    </a>
                  )}
                  <button type="button" onClick={printQr} className={actionBtn('bg-[#0d2a45] text-white hover:bg-[#123a5e]')}>
                    <Printer className="w-4 h-4" /> {ar ? 'طباعة QR' : 'Print QR'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {stays.length === 0 ? (
            <p className="text-sm font-bold text-slate-500">{ar ? 'مفيش إقامات حالية.' : 'No current stays.'}</p>
          ) : (
            <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {stays.map((s) => (
                <div key={s.stayId} className="rounded-xl border border-slate-200 dark:border-slate-700 p-3">
                  <div className="flex items-center gap-2">
                    <BedDouble className="w-5 h-5 text-sky-600 shrink-0" />
                    <span className="font-black">{ar ? `غرفة ${s.roomNumber}` : `Room ${s.roomNumber}`}</span>
                    {s.hasToken && (
                      <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 text-xs font-extrabold">
                        {ar ? 'الرابط شغّال' : 'Link active'}
                      </span>
                    )}
                  </div>
                  <div className="text-sm font-bold mt-1 truncate">{s.guestName}</div>
                  <div className="text-xs text-slate-500">
                    {ar ? 'المغادرة' : 'Check-out'}: {s.checkOutDate}
                  </div>
                  <div className="flex flex-wrap gap-2 mt-2.5">
                    <button
                      type="button" disabled={busy === `issue-${s.stayId}`} onClick={() => issueLink(s.stayId)}
                      className={actionBtn('bg-amber-500 text-slate-950 hover:bg-amber-600')}
                    >
                      <QrCode className="w-4 h-4" />
                      {busy === `issue-${s.stayId}`
                        ? ar ? 'جارٍ التوليد…' : 'Issuing…'
                        : s.hasToken ? (ar ? 'رابط جديد' : 'New link') : ar ? 'توليد QR' : 'Issue QR'}
                    </button>
                    {s.hasToken && (
                      <button
                        type="button" disabled={busy === `revoke-${s.stayId}`} onClick={() => revokeLink(s.stayId)}
                        className={actionBtn('bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300 border border-rose-200 dark:border-rose-800')}
                      >
                        <Ban className="w-4 h-4" />
                        {busy === `revoke-${s.stayId}` ? (ar ? 'جارٍ الإلغاء…' : 'Revoking…') : ar ? 'إلغاء الرابط' : 'Revoke'}
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
};
